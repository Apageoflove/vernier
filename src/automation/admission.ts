import type { DatabaseSync } from 'node:sqlite';
import { digest, eventDigest, matchRules, normalizeEvent, normalizeRuleSet, timestamp } from './rules.ts';
import type { Filter, InputEvent, Rule } from './rules.ts';

type RuleRef = Readonly<Pick<Rule, 'id' | 'version' | 'hash'>>;
type Anchor = Readonly<{ at: number; eventId: string; runId: string }>;
type RuleOutcome = Readonly<{ rule: RuleRef } & (
  { status: 'filtered'; reason: Filter } |
  { status: 'admitted' | 'coalesced'; anchor: Anchor }
)>;

type DecisionContent = Readonly<{
  source: string;
  eventId: string;
  eventDigest: string;
  receivedAt: number;
  effectiveAt: number;
  status: 'matched' | 'filtered' | 'unmatched';
  outcomes: readonly RuleOutcome[];
}>;

export type Decision = DecisionContent & Readonly<{ replayDigest: string }>;
export type Admission = Readonly<{ replayed: boolean; decision: Decision }>;

const MAX_HISTORY = 500;

function decide(
  event: InputEvent,
  inputDigest: string,
  rules: readonly Rule[],
  receivedAt: number,
  effectiveAt: number,
  findAnchor: (rule: Rule) => Anchor | undefined,
): Decision {
  const outcomes = matchRules(rules, event).map(({ rule, filter }): RuleOutcome => {
    const ref = { id: rule.id, version: rule.version, hash: rule.hash };
    if (filter) return { rule: ref, status: 'filtered', reason: filter };
    const prior = rule.coalesceSeconds > 0 ? findAnchor(rule) : undefined;
    if (prior && effectiveAt - prior.at < rule.coalesceSeconds * 1000) {
      return { rule: ref, status: 'coalesced', anchor: prior };
    }
    const runId = digest('automation-run/v1', [rule.hash, event.source, event.id]);
    return { rule: ref, status: 'admitted', anchor: { at: effectiveAt, eventId: event.id, runId } };
  });
  const content: DecisionContent = {
    source: event.source,
    eventId: event.id,
    eventDigest: inputDigest,
    receivedAt,
    effectiveAt,
    status: outcomes.length === 0 ? 'unmatched' : outcomes.some(item => item.status !== 'filtered') ? 'matched' : 'filtered',
    outcomes,
  };
  return { ...content, replayDigest: digest('automation-decision/v1', content) };
}

function transaction<T>(db: DatabaseSync, begin: 'BEGIN' | 'BEGIN IMMEDIATE', work: () => T): T {
  db.exec(begin);
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function assertRuleHash(rule: Rule, stored: unknown) {
  if (stored !== undefined && stored !== rule.hash) {
    throw new Error(`Rule version conflict for ${rule.id}@${rule.version}`);
  }
}

export function openRuleAdmission(db: DatabaseSync) {
  transaction(db, 'BEGIN IMMEDIATE', () => db.exec(`
    CREATE TABLE IF NOT EXISTS automation_rule_versions (
      rule_id TEXT NOT NULL,
      rule_version INTEGER NOT NULL,
      rule_hash TEXT NOT NULL,
      rule_json TEXT NOT NULL,
      PRIMARY KEY (rule_id, rule_version)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS automation_rule_version_no_replace
      BEFORE INSERT ON automation_rule_versions WHEN EXISTS (
        SELECT 1 FROM automation_rule_versions WHERE rule_id = NEW.rule_id AND rule_version = NEW.rule_version
      ) BEGIN SELECT RAISE(ABORT, 'Automation rule version is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS automation_rule_version_no_update
      BEFORE UPDATE ON automation_rule_versions BEGIN SELECT RAISE(ABORT, 'Automation rule version is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS automation_rule_version_no_delete
      BEFORE DELETE ON automation_rule_versions BEGIN SELECT RAISE(ABORT, 'Automation rule version is immutable'); END;
    CREATE TABLE IF NOT EXISTS automation_input_events (
      seq INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_digest TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      effective_at INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      decision_json TEXT NOT NULL,
      UNIQUE (source, event_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS automation_windows (
      rule_id TEXT NOT NULL,
      rule_version INTEGER NOT NULL,
      source TEXT NOT NULL,
      event_type TEXT NOT NULL,
      subject TEXT NOT NULL,
      anchor_at INTEGER NOT NULL,
      anchor_event_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      PRIMARY KEY (rule_id, rule_version, source, event_type, subject),
      FOREIGN KEY (rule_id, rule_version) REFERENCES automation_rule_versions (rule_id, rule_version),
      FOREIGN KEY (source, anchor_event_id) REFERENCES automation_input_events (source, event_id)
    ) STRICT;
  `));

  const previous = db.prepare('SELECT event_digest, decision_json FROM automation_input_events WHERE source = ? AND event_id = ?');
  const findVersion = db.prepare('SELECT rule_hash FROM automation_rule_versions WHERE rule_id = ? AND rule_version = ?');
  const insertVersion = db.prepare('INSERT INTO automation_rule_versions VALUES (?, ?, ?, ?)');
  const latest = db.prepare('SELECT effective_at FROM automation_input_events ORDER BY seq DESC LIMIT 1');
  const findWindow = db.prepare(`SELECT anchor_at, anchor_event_id, run_id FROM automation_windows
    WHERE rule_id = ? AND rule_version = ? AND source = ? AND event_type = ? AND subject = ?`);
  const insertEvent = db.prepare(`INSERT INTO automation_input_events
    (source, event_id, event_digest, received_at, effective_at, event_json, decision_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const writeWindow = db.prepare(`INSERT INTO automation_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (rule_id, rule_version, source, event_type, subject) DO UPDATE SET
      anchor_at = excluded.anchor_at, anchor_event_id = excluded.anchor_event_id, run_id = excluded.run_id`);

  function admit(input: unknown, ruleFile: unknown, receivedAt: number): Admission {
    const event = normalizeEvent(input);
    const inputDigest = eventDigest(event);
    const arrival = timestamp(receivedAt, 'receivedAt');
    return transaction(db, 'BEGIN IMMEDIATE', () => {
      const found = previous.get(event.source, event.id);
      if (found) {
        if (found.event_digest !== inputDigest) throw new Error(`Event identity conflict for ${event.source}/${event.id}`);
        const decision = JSON.parse(String(found.decision_json)) as Decision;
        const { replayDigest, ...content } = decision;
        if (content.eventDigest !== inputDigest || replayDigest !== digest('automation-decision/v1', content)) {
          throw new Error(`Stored decision digest mismatch for ${event.source}/${event.id}`);
        }
        return { replayed: true, decision };
      }

      const rules = normalizeRuleSet(ruleFile);
      for (const rule of rules) {
        const stored = findVersion.get(rule.id, rule.version);
        assertRuleHash(rule, stored?.rule_hash);
        if (!stored) insertVersion.run(rule.id, rule.version, rule.hash, JSON.stringify(rule));
      }
      const effectiveAt = Math.max(arrival, Number(latest.get()?.effective_at ?? 0));
      const decision = decide(event, inputDigest, rules, arrival, effectiveAt, rule => {
        const row = findWindow.get(rule.id, rule.version, event.source, event.type, event.subject);
        return row && { at: Number(row.anchor_at), eventId: String(row.anchor_event_id), runId: String(row.run_id) };
      });
      insertEvent.run(event.source, event.id, inputDigest, arrival, effectiveAt, JSON.stringify(event), JSON.stringify(decision));
      for (const item of decision.outcomes) {
        if (item.status !== 'admitted') continue;
        const { at, eventId, runId } = item.anchor;
        writeWindow.run(item.rule.id, item.rule.version, event.source, event.type, event.subject, at, eventId, runId);
      }
      return { replayed: false, decision };
    });
  }

  return { admit };
}

export function dryRunHistory(db: DatabaseSync, ruleFile: unknown, limit = 100) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY) throw new TypeError('Invalid history limit');
  const rules = normalizeRuleSet(ruleFile);
  // The caller can pass a read-only SQLite connection. Use one read snapshot for versions and history.
  const rows = transaction(db, 'BEGIN', () => {
    const findVersion = db.prepare('SELECT rule_hash FROM automation_rule_versions WHERE rule_id = ? AND rule_version = ?');
    for (const rule of rules) assertRuleHash(rule, findVersion.get(rule.id, rule.version)?.rule_hash);
    return db.prepare(`SELECT seq, event_json, event_digest, received_at, effective_at FROM automation_input_events
      ORDER BY seq DESC LIMIT ?`).all(limit + 1);
  });
  const truncated = rows.length > limit;
  if (truncated) rows.pop();
  rows.reverse();

  const windows = new Map<string, Anchor>();
  const counts = { matched: 0, filtered: 0, unmatched: 0, ruleHits: 0, admitted: 0, coalesced: 0 };
  const decisions = rows.map(row => {
    const event = normalizeEvent(JSON.parse(String(row.event_json)));
    const inputDigest = eventDigest(event);
    if (inputDigest !== row.event_digest) throw new Error(`Stored event digest mismatch at sequence ${row.seq}`);
    const key = (rule: RuleRef) => JSON.stringify([rule.hash, event.source, event.type, event.subject]);
    const decision = decide(event, inputDigest, rules, Number(row.received_at), Number(row.effective_at), rule => windows.get(key(rule)));
    counts[decision.status]++;
    for (const item of decision.outcomes) {
      if (item.status === 'filtered') continue;
      counts.ruleHits++;
      counts[item.status]++;
      if (item.status === 'admitted') windows.set(key(item.rule), item.anchor);
    }
    return decision;
  });
  // A truncated sample starts with empty hypothetical windows; earlier events may change its counts.
  return { truncated, counts, decisions };
}
