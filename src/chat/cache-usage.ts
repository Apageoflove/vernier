import { createHmac, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CacheObservation, CompactionCacheReceipt, PrefixCacheUsage } from './types.ts';

type CacheStep = {
  id: string; response_model: string | null; cache_domain: string | null; cache_reported: number;
  input: number; cache_read: number; cache_write: number; stage: string;
};

type ReceiptRow = {
  before_step_id: string | null; after_step_id: string | null; compaction_id: string;
  previous_seq: number | null; previous_boundary: string | null; boundary_step_id: string | null;
};

export type CacheBoundary = {
  compactionId: string; cacheBeforeStepId?: string | null; cacheBoundaryStepId?: string | null;
};

/** Compaction boundaries come from the journal; observations refer to immutable usage rows. */
export function cacheUsage(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS compaction_cache_receipts (
    conversation_id TEXT NOT NULL, compaction_id TEXT NOT NULL, seq INTEGER NOT NULL,
    ordered INTEGER NOT NULL, boundary_step_id TEXT, before_step_id TEXT, after_step_id TEXT,
    PRIMARY KEY (conversation_id, compaction_id)
  );
  CREATE INDEX IF NOT EXISTS compaction_cache_order ON compaction_cache_receipts(conversation_id, seq);`);
  db.exec(`CREATE INDEX IF NOT EXISTS usage_steps_cache_order ON usage_steps(conversation_id)`);
  const latest = db.prepare(`SELECT id FROM usage_steps WHERE conversation_id = ? AND stage = 'main' ORDER BY rowid DESC LIMIT 1`);
  const insert = db.prepare(`INSERT OR IGNORE INTO compaction_cache_receipts
    (conversation_id, compaction_id, seq, ordered, boundary_step_id, before_step_id) VALUES (?, ?, ?, ?, ?, ?)`);
  const find = db.prepare(`SELECT R.before_step_id, R.after_step_id, R.compaction_id,
    lag(R.seq) OVER by_seq AS previous_seq, lag(R.boundary_step_id) OVER by_seq AS previous_boundary,
    R.boundary_step_id FROM compaction_cache_receipts R WHERE R.conversation_id = ? WINDOW by_seq AS (ORDER BY R.seq)`);
  // Journal seq orders compactions. The IDs anchor comparisons to usage insertion order, even on equal timestamps.
  // A subsequent compaction closes the window for finding the previous compaction's first response.
  const refresh = db.prepare(`UPDATE compaction_cache_receipts AS R SET after_step_id = (
    SELECT S.id FROM usage_steps S
    WHERE S.conversation_id = R.conversation_id AND S.stage = 'main'
      AND S.rowid > CASE WHEN R.boundary_step_id IS NULL THEN 0 ELSE B.rowid END
      AND (N.seq IS NULL OR (N.ordered = 1 AND S.rowid <= E.rowid))
    ORDER BY S.rowid LIMIT 1
  ) FROM compaction_cache_receipts C
  LEFT JOIN usage_steps B ON B.id = C.boundary_step_id
  LEFT JOIN compaction_cache_receipts N ON N.conversation_id = C.conversation_id AND N.seq = (
    SELECT min(L.seq) FROM compaction_cache_receipts L WHERE L.conversation_id = C.conversation_id AND L.seq > C.seq
  )
  LEFT JOIN usage_steps E ON E.id = N.boundary_step_id
  WHERE R.conversation_id = ? AND R.conversation_id = C.conversation_id AND R.compaction_id = C.compaction_id
    AND R.ordered = 1 AND (? = 1 OR (R.after_step_id IS NULL AND N.seq IS NULL))`);
  const successes = db.prepare(`SELECT json_extract(json, '$.compaction.successes') AS count FROM conversations WHERE id = ?`);
  const remove = db.prepare('DELETE FROM compaction_cache_receipts WHERE conversation_id = ?');
  return {
    latestMainStep: (id: string) => (latest.get(id)?.id as string | undefined) ?? null,
    recordBoundary(id: string, seq: number, boundary: CacheBoundary) {
      insert.run(id, boundary.compactionId, seq, Number(boundary.cacheBoundaryStepId !== undefined),
        boundary.cacheBoundaryStepId ?? null, boundary.cacheBeforeStepId ?? null);
    },
    refresh: (id: string, replay = false) => refresh.run(id, Number(replay)),
    forget: (id: string) => remove.run(id),
    summary(id: string, steps: CacheStep[]): PrefixCacheUsage {
      const main = steps.filter(step => step.stage === 'main' && step.cache_reported);
      const byId = new Map(main.map(step => [step.id, step]));
      const input = main.reduce((sum, step) => sum + billedInput(step), 0);
      const read = main.reduce((sum, step) => sum + step.cache_read, 0);
      const compactions: CompactionCacheReceipt[] = [];
      const drops = new Set<string>();
      let unknownCompactions = 0;
      for (const receipt of find.iterate(id) as Iterable<ReceiptRow>) {
        const before = byId.get(receipt.before_step_id ?? '');
        const after = byId.get(receipt.after_step_id ?? '');
        const comparable = before && after && before.response_model && before.response_model === after.response_model &&
          before.cache_domain && before.cache_domain === after.cache_domain &&
          (receipt.previous_seq === null || receipt.previous_boundary !== receipt.boundary_step_id);
        let outcome: CompactionCacheReceipt['outcome'] = 'unknown';
        if (comparable && before && after) {
          // A shorter request can be fully cached even if the absolute read count falls.
          outcome = after.cache_read < Math.min(before.cache_read, billedInput(after)) ? 'observed-drop' : 'no-observed-drop';
          if (outcome === 'observed-drop') drops.add(`${before.id}/${after.id}`);
        } else unknownCompactions++;
        compactions.push({ compactionId: receipt.compaction_id, before: observation(before), after: observation(after), outcome });
      }
      // Legacy snapshots can have a success count without journal IDs for those attempts.
      unknownCompactions += Math.max(0, Number(successes.get(id)?.count ?? 0) - compactions.length);
      return { hitRate: input > 0 ? read / input : null, observedSteps: main.length, observedDrops: drops.size, unknownCompactions, compactions };
    },
  };
}

function billedInput(step: CacheStep) { return step.input + step.cache_read + step.cache_write; }

function observation(step: CacheStep | undefined): CacheObservation | null {
  return step ? { stepId: step.id, responseModel: step.response_model, cacheRead: step.cache_read, billedInput: billedInput(step) } : null;
}

type AnthropicUsage = { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };

type WireUsage = {
  message?: { usage?: AnthropicUsage };
  usage?: AnthropicUsage & { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?:number; cached_tokens?: number; input_tokens_details?:{cached_tokens?:number} };
  response?: { usage?: { input_tokens?: number; input_tokens_details?: { cached_tokens?: number } } };
};

export type ProviderCacheUsage = { cacheRead: number; billedInput: number; domain: string | null };

/** Pi normalizes omitted cache counters to zero. Require a counter from the provider stream. */
export function providerCacheUsage(api: string, raw: unknown): Omit<ProviderCacheUsage, 'domain'> | undefined {
  if (!raw || typeof raw !== 'object') return;
  const event = raw as WireUsage;
  const usage = api === 'openai-completions' ? event.usage : undefined;
  // Some gateways defer the real counters until message_delta. The ledger
  // checks them against the final Pi usage before accepting the observation.
  const messages = api === 'anthropic-messages' ? event.message?.usage ?? event.usage : undefined;
  const responses = api === 'openai-responses' ? event.response?.usage ?? event.usage : undefined;
  const cacheRead = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ??
    usage?.cached_tokens ?? responses?.input_tokens_details?.cached_tokens ?? messages?.cache_read_input_tokens;
  const write = messages?.cache_creation_input_tokens ?? 0;
  const anthropicInput = typeof messages?.input_tokens === 'number' && Number.isSafeInteger(messages.input_tokens) &&
    messages.input_tokens >= 0 && typeof messages.cache_read_input_tokens === 'number' && Number.isSafeInteger(write) && write >= 0
    ? messages.input_tokens + messages.cache_read_input_tokens + write : undefined;
  // A miss count is only meaningful together with the same request's hit count.
  const hit=usage?.prompt_cache_hit_tokens, miss=usage?.prompt_cache_miss_tokens;
  const sum=typeof hit==='number' && typeof miss==='number' && Number.isSafeInteger(hit) && hit>=0 &&
    Number.isSafeInteger(miss) && miss>=0 && hit===cacheRead ? hit+miss : undefined;
  const billedInput = usage?.prompt_tokens ?? responses?.input_tokens ?? anthropicInput ?? sum;
  if (typeof cacheRead !== 'number' || !Number.isSafeInteger(cacheRead) || cacheRead < 0 ||
      typeof billedInput !== 'number' || !Number.isSafeInteger(billedInput) || billedInput <= 0 || cacheRead > billedInput) return;
  return { cacheRead, billedInput };
}

/** Keep credentials and provider cache keys out of both the SQLite receipt and the journal. */
export function requestCacheDomain() {
  const generation = randomUUID();
  return (source: { api: string; id: string; provider: string; baseUrl: string }, payload: unknown, config: unknown) => {
    if (!payload || typeof payload !== 'object') return null;
    const p = payload as Record<string, unknown>;
    if (typeof p.prompt_cache_key !== 'string' || !p.prompt_cache_key || p.previous_response_id) return null;
    try {
      return createHmac('sha256', generation).update(JSON.stringify([
        source.api, source.id, source.provider, source.baseUrl, p.prompt_cache_key,
        p.prompt_cache_retention, p.prompt_cache_options, p.service_tier, p.reasoning, p.reasoning_effort,
        p.tools, p.tool_choice, config,
      ])).digest('hex');
    } catch { return null; }
  };
}
