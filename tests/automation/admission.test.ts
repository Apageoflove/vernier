import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { dryRunHistory, openRuleAdmission, type Admission } from '../../src/automation/admission.ts';
import { eventDigest, matchRules, normalizeEvent, normalizeRuleSet, parseRuleFile } from '../../src/automation/rules.ts';
import { tmpRoot } from '../helpers/platform.ts';

const template = {
  id: 'review', version: 1, enabled: true,
  trigger: { source: 'local', type: 'change', equals: { ready: true } },
  target: { project: 'main', role: 'reviewer', tier: 'T2', skill: 'review' },
  coalesceSeconds: 30, approvalActions: ['write', 'publish'], hopLimit: 2,
};
const rules = (...items: unknown[]) => ({ schemaVersion: 1, rules: items });
const event = (id: string, patch: Record<string, unknown> = {}) => ({
  id, source: 'local', type: 'change', subject: 'shared', occurredAt: 42, hop: 0,
  attributes: { ready: true }, ...patch,
});

function filePath(t: TestContext) {
  const dir = mkdtempSync(join(tmpRoot, 'sqlite-test-'));
  const path = join(dir, 'admission.sqlite');
  t.after(() => {
    unlinkSync(path);
    rmdirSync(dir);
  });
  return path;
}

function memory(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, ...openRuleAdmission(db) };
}

function count(db: DatabaseSync, table: 'automation_input_events' | 'automation_rule_versions' | 'automation_windows') {
  return db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count;
}

function anchor(result: Admission) {
  const outcome = result.decision.outcomes[0];
  if (!outcome || outcome.status === 'filtered') throw new Error('Expected run anchor');
  return outcome.anchor;
}

test('canonical digests, immutable normalization, scalar matching, and bounded inputs', () => {
  const payload = { ref: 'payload.1', sha256: 'a'.repeat(64) };
  const first = normalizeEvent(event('one', { attributes: { ready: true, value: 3 }, payload }));
  const reordered = normalizeEvent(event('one', { attributes: { value: 3, ready: true }, payload }));
  assert.equal(eventDigest(first), eventDigest(reordered));
  assert.notEqual(eventDigest(first), eventDigest(normalizeEvent(event('one', { attributes: first.attributes, payload: { ...payload, sha256: 'b'.repeat(64) } }))));
  assert.ok(Object.isFrozen(first.attributes));
  assert.ok(Object.isFrozen(first.payload));

  const config = parseRuleFile(JSON.stringify(rules(template)));
  const normalized = normalizeRuleSet(config);
  const equivalent = normalizeRuleSet(rules({ ...template, approvalActions: ['publish', 'write'] }));
  assert.equal(normalized[0]!.hash, equivalent[0]!.hash);
  assert.match(normalized[0]!.hash, /^[a-f0-9]{64}$/u);
  assert.ok(Object.isFrozen(normalized[0]!.target));
  assert.equal(matchRules(normalized, first)[0]?.filter, null);
  assert.equal(matchRules(normalized, normalizeEvent(event('nested', { attributes: { ready: 'true' } })))[0]?.filter, 'condition-mismatch');
  assert.equal(matchRules(normalized, normalizeEvent(event('empty', { attributes: {} })))[0]?.filter, 'condition-mismatch');
  assert.throws(() => normalizeEvent(event('nested', { attributes: { ready: { value: true } } })), /event.attributes value/u);
  assert.throws(() => normalizeEvent(event('large', { attributes: { ready: '\u2665'.repeat(400) } })), /event.attributes value/u);
  assert.throws(() => normalizeEvent(event('wrong-owner', { approved: true })), /Invalid event/u);
  assert.throws(() => normalizeEvent(event('bad\n')), /event.id/u);
  assert.throws(() => normalizeEvent(event('raw', { body: 'already approved' })), /Invalid event/u);
  assert.throws(() => normalizeRuleSet(rules(template, template)), /duplicate rule IDs/u);
  assert.throws(() => normalizeRuleSet(rules(...Array(129).fill(template))), /rule count/u);
  assert.throws(() => normalizeRuleSet(rules({ ...template, coalesceSeconds: Infinity })), /coalesceSeconds/u);
  assert.throws(() => normalizeRuleSet(rules({ ...template, target: { ...template.target, prompt: 'ambiguous' } })), /skill or prompt/u);
  assert.throws(() => parseRuleFile(' '.repeat(256 * 1024 + 1)), /byte limit/u);
});

test('identity replays the original durable outcomes after reopen, including filtered and unmatched', t => {
  const path = filePath(t);
  const config = rules(template, { ...template, id: 'disabled', enabled: false });
  const input = event('a', { attributes: { ready: true, approved: true } });
  const filteredInput = event('f', { hop: 3 });
  const unmatchedInput = event('u', { type: 'unknown' });
  const db = new DatabaseSync(path);
  let stored: Admission[];
  try {
    const writer = openRuleAdmission(db);
    stored = [writer.admit(input, config, 1000), writer.admit(filteredInput, config, 1200), writer.admit(unmatchedInput, config, 1300)];
    assert.deepEqual(stored.map(item => item.decision.status), ['matched', 'filtered', 'unmatched']);
    assert.deepEqual(stored[1]!.decision.outcomes.map(item => item.status === 'filtered' && item.reason), ['disabled', 'hop-limit']);
    assert.match(stored[0]!.decision.replayDigest, /^[a-f0-9]{64}$/u);
    const saved = JSON.parse(String(db.prepare('SELECT rule_json FROM automation_rule_versions WHERE rule_id = ?').get('review')?.rule_json));
    assert.deepEqual(saved.approvalActions, ['publish', 'write']);
  } finally {
    db.close();
  }
  const reopened = new DatabaseSync(path);
  try {
    const writer = openRuleAdmission(reopened);
    [input, filteredInput, unmatchedInput].forEach((value, i) => {
      assert.deepEqual(writer.admit(value, rules(), 90_000), { ...stored[i], replayed: true });
    });
    assert.throws(() => writer.admit(event('a', { type: 'other' }), config, 1000), /Event identity conflict/u);
    assert.equal(count(reopened, 'automation_input_events'), 3);
    assert.equal(count(reopened, 'automation_windows'), 1);
    assert.equal(writer.admit(event('later'), config, 1600).decision.effectiveAt, 1600);
  } finally {
    reopened.close();
  }
});

test('five events coalesce against a fixed anchor, with an exclusive end and clock rollback', t => {
  const { db, admit } = memory(t);
  const config = rules(template);
  const arrivals = [1000, 2000, 3000, 15_000, 30_999];
  const burst = arrivals.map((at, i) => admit(event(`burst-${i}`, { occurredAt: 100 - i }), config, at));
  assert.deepEqual(burst.map(item => item.decision.outcomes[0]?.status), ['admitted', 'coalesced', 'coalesced', 'coalesced', 'coalesced']);
  for (const result of burst) assert.deepEqual(anchor(result), anchor(burst[0]!));
  const next = admit(event('end'), config, 31_000);
  assert.equal(next.decision.outcomes[0]?.status, 'admitted');
  assert.notEqual(anchor(next).runId, anchor(burst[0]!).runId);
  const rollback = admit(event('rollback'), config, 30_000);
  assert.equal(rollback.decision.receivedAt, 30_000);
  assert.equal(rollback.decision.effectiveAt, 31_000);
  assert.deepEqual(anchor(rollback), anchor(next));
  assert.equal(count(db, 'automation_windows'), 1);
  assert.equal(admit(event('other-subject', { subject: 'other' }), config, 31_001).decision.outcomes[0]?.status, 'admitted');
  const zero = rules({ ...template, version: 2, coalesceSeconds: 0 });
  assert.equal(admit(event('zero-1'), zero, 31_002).decision.outcomes[0]?.status, 'admitted');
  assert.equal(admit(event('zero-2'), zero, 31_002).decision.outcomes[0]?.status, 'admitted');
});

test('rule versions are immutable and a storage fault rolls back versions, inputs, and windows', t => {
  const { db, admit } = memory(t);
  const original = admit(event('original'), rules(template), 1);
  assert.throws(() => dryRunHistory(db, rules({ ...template, enabled: false })), /Rule version conflict/u);
  assert.throws(() => db.exec('UPDATE automation_rule_versions SET rule_hash = \'wrong\''), /immutable/u);
  assert.throws(() => db.exec('DELETE FROM automation_rule_versions'), /immutable/u);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO automation_rule_versions SELECT * FROM automation_rule_versions'), /immutable/u);
  assert.throws(() => admit(event('conflict'), rules({ ...template, id: 'first' }, { ...template, enabled: false }), 2), /Rule version conflict/u);
  assert.equal(count(db, 'automation_rule_versions'), 1);
  assert.equal(count(db, 'automation_input_events'), 1);
  assert.equal(count(db, 'automation_windows'), 1);

  db.exec(`CREATE TRIGGER reject_second_window BEFORE INSERT ON automation_windows
    WHEN NEW.rule_id = 'second' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
  const versionTwo = rules({ ...template, version: 2 }, { ...template, id: 'second' });
  assert.throws(() => admit(event('retry'), versionTwo, 3), /injected failure/u);
  assert.equal(count(db, 'automation_rule_versions'), 1);
  assert.equal(count(db, 'automation_input_events'), 1);
  assert.equal(count(db, 'automation_windows'), 1);
  db.exec('DROP TRIGGER reject_second_window');
  const retried = admit(event('retry'), versionTwo, 3);
  assert.equal(retried.replayed, false);
  assert.deepEqual(retried.decision.outcomes.map(item => item.status), ['admitted', 'admitted']);
  assert.notEqual(anchor(retried).runId, anchor(original).runId);
  assert.equal(count(db, 'automation_rule_versions'), 3);
  assert.equal(count(db, 'automation_windows'), 3);
});

test('read-only historical preview matches live candidate decisions and signals truncation', t => {
  const path = filePath(t);
  const source = new DatabaseSync(path);
  const candidate = rules(template);
  const inputs = [event('a'), event('b'), event('c', { hop: 3 }), event('d', { type: 'other' }), event('e')];
  const times = [1000, 2000, 5000, 6000, 31_000];
  try {
    const { admit } = openRuleAdmission(source);
    inputs.forEach((item, i) => admit(item, rules(), times[i]!));
    assert.equal(admit(inputs[0], rules(), 90_000).replayed, true);
  } finally {
    source.close();
  }
  const before = readFileSync(path);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    const preview = dryRunHistory(reader, candidate);
    const { admit } = memory(t);
    const live = inputs.map((item, i) => admit(item, candidate, times[i]!).decision);
    assert.deepEqual(preview.decisions, live);
    assert.deepEqual(preview.counts, { matched: 3, filtered: 1, unmatched: 1, ruleHits: 3, admitted: 2, coalesced: 1 });
    assert.equal(preview.truncated, false);
    const tail = dryRunHistory(reader, candidate, 4);
    assert.equal(tail.truncated, true);
    assert.equal(tail.decisions[0]?.eventId, 'b');
    assert.equal(tail.decisions[0]?.outcomes[0]?.status, 'admitted');
    assert.throws(() => dryRunHistory(reader, candidate, 501), /history limit/u);
    assert.equal(count(reader, 'automation_rule_versions'), 0);
    assert.equal(count(reader, 'automation_windows'), 0);
  } finally {
    reader.close();
  }
  assert.deepEqual(readFileSync(path), before);
});

test('two SQLite writers serialize identical inputs and coalesce distinct concurrent inputs', async t => {
  const path = filePath(t);
  const db = new DatabaseSync(path, { timeout: 4000 });
  try {
    openRuleAdmission(db);
    async function runWriters(ids: string[], at: number) {
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const workers = ids.map(id => new Worker(new URL('./admission-writer.ts', import.meta.url), {
        workerData: { path, gate: gate.buffer, event: event(id), rules: rules(template), at },
      }));
      try {
        const ready = await Promise.all(workers.map(worker => once(worker, 'message')));
        assert.deepEqual(ready.flat(), ['ready', 'ready']);
        const results = workers.map(worker => once(worker, 'message'));
        const exits = workers.map(worker => once(worker, 'exit'));
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        const admissions = (await Promise.all(results)).map(([result]) => result as Admission);
        assert.deepEqual((await Promise.all(exits)).flat(), [0, 0]);
        return admissions;
      } finally {
        await Promise.all(workers.map(worker => worker.terminate()));
      }
    }
    const duplicates = await runWriters(['same', 'same'], 1000);
    assert.deepEqual(duplicates.map(item => item.replayed).sort(), [false, true]);
    assert.deepEqual(duplicates[0]?.decision, duplicates[1]?.decision);
    const next = await runWriters(['second', 'third'], 31_000);
    assert.deepEqual(next.map(item => item.decision.outcomes[0]?.status).sort(), ['admitted', 'coalesced']);
    assert.deepEqual(anchor(next[0]!), anchor(next[1]!));
    assert.equal(count(db, 'automation_input_events'), 3);
    assert.equal(count(db, 'automation_windows'), 1);
  } finally {
    db.close();
  }
});

test('automation kernel architecture guard rejects side-effect calls and hardcoded products', () => {
  const allowed = new Set(['node:crypto', 'node:sqlite', './rules.ts', './execution-schema.ts', './execution-types.ts']);
  function guard(code: string) {
    assert.doesNotMatch(code, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|navigator|process|require|eval|Function)\b/u);
    assert.doesNotMatch(code, /\bimport\s*\(/u);
    assert.doesNotMatch(code, /(?:deepseek|minimax|claude|openai|gpt|gemini)/iu);
    for (const specifier of code.matchAll(/\b(?:from\s*|import\s*)['"]([^'"]+)['"]/gu)) {
      assert.ok(allowed.has(specifier[1]!), `Unexpected kernel import ${specifier[1]}`);
    }
  }
  const kernel = fileURLToPath(new URL('../../src/automation/', import.meta.url));
  for (const path of readdirSync(kernel, { recursive: true, encoding: 'utf8' })) {
    if (/\.[cm]?[jt]sx?$/u.test(path)) guard(readFileSync(join(kernel, path), 'utf8'));
  }
  assert.throws(() => guard('fetch(endpoint)'), assert.AssertionError);
  assert.throws(() => guard('const product = "claude";'), assert.AssertionError);
  assert.throws(() => guard('import "node:child_process";'), assert.AssertionError);
});

test('replay rejects a damaged persisted decision and preview rejects a damaged input', t => {
  const { db, admit } = memory(t);
  const input = event('damaged');
  const config = rules(template);
  admit(input, config, 1);
  db.exec(`UPDATE automation_input_events SET decision_json = json_set(decision_json, '$.status', 'filtered')`);
  assert.throws(() => admit(input, config, 2), /Stored decision digest mismatch/u);
  db.exec(`UPDATE automation_input_events SET event_json = json_set(event_json, '$.subject', 'other')`);
  assert.throws(() => dryRunHistory(db, config), /Stored event digest mismatch/u);
});
