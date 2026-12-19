import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { visitSessionEvents } from './journal.ts';
import { canonicalFile } from '../security/policy.ts';
import { isTurnId, projectWhy, type LaunchEvidence, type TurnFacts, type WhyStep } from './why.ts';

const hasTable = (db: DatabaseSync, table: string) => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
).get(table));
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

/** Read-only alternative to openChatStore/usageLedger, which initialize and migrate SQLite. */
export function readWhy(runtime: string, turnId: string, conversationId?: string, launch?: LaunchEvidence) {
  if (!isTurnId(turnId)) throw new TypeError('Expected a stable turn UUID');
  if (!existsSync(runtime)) return null;
  const path = canonicalFile(runtime, 'chat/chat.sqlite');
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    db.exec('BEGIN');
    if (!hasTable(db, 'turns') || !hasTable(db, 'conversations')) return null;
    const hasSteps = hasTable(db, 'usage_steps');
    const columns = new Set(hasSteps ? db.prepare('PRAGMA table_info(usage_steps)').all().map(column => column.name) : []);
    const hasStage = columns.has('stage');
    const mainExists = hasSteps ? `EXISTS (SELECT 1 FROM usage_steps s WHERE s.turn_id = t.id
      AND s.conversation_id = t.conversation_id ${hasStage ? "AND s.stage = 'main'" : ''})` : '0';
    const legacy = `CASE WHEN json_type(t.json, '$.legacyMainUsage') = 'object' THEN json_extract(t.json, '$.legacyMainUsage')
      WHEN NOT ${mainExists} AND json_type(t.json, '$.usage') = 'object' THEN json_extract(t.json, '$.usage') END`;
    const row = db.prepare(`WITH facts AS (
      SELECT t.id, t.conversation_id AS conversationId, t.started_at AS startedAt,
        json_extract(t.json, '$.endedAt') AS endedAt, json_extract(t.json, '$.status') AS status,
        CASE WHEN json_extract(c.json, '$.origin') = 'user' THEN 'user'
             WHEN json_extract(c.json, '$.origin') GLOB 'cron:*' THEN 'cron'
             WHEN json_extract(c.json, '$.origin') GLOB 'bot:*' THEN 'bot'
             WHEN json_extract(c.json, '$.origin') GLOB 'automation:*' THEN 'automation' END AS originKind,
        ${legacy} AS legacy
      FROM turns t JOIN conversations c ON c.id = t.conversation_id
      WHERE t.id = ? AND (? IS NULL OR t.conversation_id = ?) AND NOT coalesce(json_extract(t.json, '$.hidden'), 0)
    ) SELECT id, conversationId, startedAt, endedAt, status, originKind, legacy IS NOT NULL AS hasLegacy,
      json_extract(legacy, '$.input') AS input, json_extract(legacy, '$.output') AS output,
      json_extract(legacy, '$.cacheRead') AS cacheRead, json_extract(legacy, '$.cacheWrite') AS cacheWrite,
      json_extract(legacy, '$.costUSD') AS costUSD FROM facts`).get(turnId, conversationId ?? null, conversationId ?? null);
    if (!row || typeof row.id !== 'string' || typeof row.conversationId !== 'string') return null;
    // Never select the turn JSON or an arbitrary receipt object into the explanation. Reject duplicate IDs.
    const wirePrefixes = hasStage && row.originKind === 'user' ? db.prepare(`
      WITH entries AS (
        SELECT CASE WHEN p.type = 'object' THEN p.value ELSE '{}' END AS item
        FROM turns t, json_each(t.json, '$.wirePrefixes') p
        WHERE t.id = ? AND t.conversation_id = ? AND json_type(t.json, '$.wirePrefixes') = 'array'
          AND json_array_length(t.json, '$.wirePrefixes') BETWEEN 1 AND 32
      )
      SELECT json_extract(item, '$.stepId') AS stepId, json_extract(item, '$.cause') AS cause,
        CASE WHEN json_type(item, '$.toolBytes') = 'integer' THEN CAST(json_extract(item, '$.toolBytes') AS REAL) END AS toolBytes,
        CASE WHEN json_type(item, '$.systemBytes') = 'integer' THEN CAST(json_extract(item, '$.systemBytes') AS REAL) END AS systemBytes,
        CASE WHEN json_type(item, '$.messageBytes') = 'integer' THEN CAST(json_extract(item, '$.messageBytes') AS REAL) END AS messageBytes
      FROM entries WHERE json_type(item, '$.stepId') = 'text' AND length(json_extract(item, '$.stepId')) = 36
      GROUP BY stepId HAVING count(*) = 1`).all(row.id, row.conversationId) : [];
    const facts: TurnFacts = {
      id: row.id, conversationId: row.conversationId, originKind: row.originKind, status: row.status,
      wirePrefixes,
      startedAt: row.startedAt, endedAt: row.endedAt,
      legacy: row.hasLegacy ? { input: count(row.input), output: count(row.output), cacheRead: count(row.cacheRead),
        cacheWrite: count(row.cacheWrite), costUSD: typeof row.costUSD === 'number' ? row.costUSD : null } : null,
    };
    const steps = hasSteps ? db.prepare(`SELECT id, turn_id AS turnId, conversation_id AS conversationId, step,
      ${hasStage && columns.has('cache_reported') ? 'cache_reported' : 'NULL'} AS cacheReported,
      ${hasStage ? 'stage' : "'main' AS stage"}, model_id AS modelId, at, input, output, cache_read AS cacheRead, cache_write AS cacheWrite,
      llm_ms AS llmMs, tool_ms AS toolMs, ttft_ms AS ttftMs, decode_ms AS decodeMs, cost, currency, cost_source AS costSource
      FROM usage_steps WHERE turn_id = ? AND conversation_id = ? ORDER BY step, rowid`).iterate(facts.id, facts.conversationId) as unknown as Iterable<WhyStep> : [];
    return projectWhy(facts, visit => visitSessionEvents(runtime, visit), steps, launch);
  } finally {
    db.close();
  }
}
