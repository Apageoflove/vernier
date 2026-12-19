/** Settings usage report. Every chart and the export share one immutable selection of ledger records. */
import type { DatabaseSync } from 'node:sqlite';
import { usageLedger, type UsageLedger } from './usage.ts';
import type { UsageCost, UsageCostSource } from './types.ts';

const DAY = 86_400_000;
const SHANGHAI = 8 * 3_600_000;
const WINDOW = 53 * 7;
const dimensions = ['channel', 'agent', 'model'] as const;
type Dimension = typeof dimensions[number];
type Step = {
  id: string; turn_id: string; at: string; stage: string; model_id: string; response_model: string | null;
  agent_id: string | null; channel: string | null; input: number; output: number; tokens_reported: number | null;
  cache_read: number; cache_write: number; cache_reported: number; reasoning_tokens: number | null;
  cost: number | null; currency: string | null; cost_source: UsageCostSource | null;
};
type History = ReturnType<UsageLedger['historicalBetween']>[number];

/** Shift to Shanghai calendar days before bucketing, independent of the server's own time zone. */
function dateKey(ms: number): string {
  return new Date(ms + SHANGHAI).toISOString().slice(0, 10);
}

/** Preserve the ledger's local request id, never gateway response ids, prompts or cache domain keys. */
function project(s: Step) {
  const total = s.input + s.output + s.cache_read + s.cache_write;
  const reported = s.tokens_reported === 1 || total > 0;
  const priced = s.cost !== null && Number.isFinite(s.cost) && s.cost >= 0 && /^[A-Z]{3}$/.test(s.currency ?? '');
  return {
    requestId: s.id, turnId: s.turn_id, at: s.at, date: dateKey(Date.parse(s.at)), stage: s.stage,
    agent: s.agent_id || (s.stage === 'main' ? '主助手' : s.stage === 'review' ? '复核（未上报 ID）' : '子代理（未上报 ID）'),
    model: s.model_id, responseModel: s.response_model, channel: s.channel || '未上报',
    input: reported ? s.input : null, output: reported ? s.output : null, cacheWrite: reported ? s.cache_write : null,
    tokens: reported ? total : null, cacheRead: s.cache_reported || s.cache_read > 0 ? s.cache_read : null,
    reasoningTokens: s.reasoning_tokens, cost: priced ? s.cost : null, currency: priced ? s.currency : null,
    costSource: priced ? s.cost_source : null,
  };
}

/** A pre-ledger aggregate is one turn of unknown request count. Its zero cost may be a placeholder. */
function historical(h: History) {
  const tokens = h.input + h.output + h.cacheRead + h.cacheWrite;
  return {
    requestId: null, turnId: h.turnId, at: h.at, date: dateKey(Date.parse(h.at)), stage: 'main',
    agent: '主助手', channel: '未上报', model: h.modelId || '未知模型', responseModel: null,
    input: tokens ? h.input : null, output: tokens ? h.output : null, cacheWrite: tokens ? h.cacheWrite : null,
    tokens: tokens || null, cacheRead: h.cacheRead || null, reasoningTokens: null,
    cost: h.cost, currency: h.cost === null ? null : 'USD', costSource: h.cost === null ? null : 'legacy',
  };
}

type RecordRow = ReturnType<typeof project> | ReturnType<typeof historical>;

/** Omitted counters and explicit zeroes have separate coverage counts, including in partial totals. */
function totals(rows: RecordRow[]) {
  let tokens = 0, cacheRead = 0, reasoningTokens = 0, missingTokens = 0, missingCacheRead = 0, missingReasoningTokens = 0;
  let zeroTokens = 0, zeroCacheRead = 0, zeroReasoningTokens = 0, legacyTurns = 0, unpriced = 0, zeroCost = 0;
  const costs = new Map<string, UsageCost>();
  for (const row of rows) {
    if (row.requestId === null) legacyTurns++;
    if (row.tokens === null) missingTokens++;
    else { tokens += row.tokens; if (row.tokens === 0) zeroTokens++; }
    if (row.cacheRead === null) missingCacheRead++;
    else { cacheRead += row.cacheRead; if (row.cacheRead === 0) zeroCacheRead++; }
    if (row.reasoningTokens === null) missingReasoningTokens++;
    else { reasoningTokens += row.reasoningTokens; if (row.reasoningTokens === 0) zeroReasoningTokens++; }
    if (row.cost === null || !row.currency) { unpriced++; continue; }
    const estimate = row.costSource === 'catalog';
    if (row.cost === 0 && !estimate) zeroCost++;
    const prior = costs.get(row.currency);
    costs.set(row.currency, { currency: row.currency, amount: (prior?.amount ?? 0) + row.cost, estimated: estimate || !!prior?.estimated });
  }
  return {
    requests: rows.length - legacyTurns, legacyTurns, unpriced, zeroCost,
    costs: [...costs.values()].sort((a,b) => a.currency.localeCompare(b.currency)),
    tokens: missingTokens === rows.length ? null : tokens, missingTokens, zeroTokens,
    cacheRead: missingCacheRead === rows.length ? null : cacheRead, missingCacheRead, zeroCacheRead,
    reasoningTokens: missingReasoningTokens === rows.length ? null : reasoningTokens, missingReasoningTokens, zeroReasoningTokens,
  };
}

/** Keep grouping compatible with the repository's ES2023 target. */
function partition(rows: RecordRow[], field: Dimension | 'date') {
  const buckets = new Map<string, RecordRow[]>();
  for (const row of rows) {
    const key = row[field];
    const prior = buckets.get(key);
    if (prior) prior.push(row);
    else buckets.set(key, [row]);
  }
  return buckets;
}

/** Use Maps so arbitrary model/provider names, including "__proto__", stay plain data. */
function groups(rows: RecordRow[], field: Dimension) {
  return Array.from(partition(rows, field), ([key, items]) => ({ key, items, ...totals(items) }))
    .sort((a,b) => (b.tokens ?? 0) - (a.tokens ?? 0) || b.requests - a.requests || a.key.localeCompare(b.key));
}

/** Only the top-level selection needs request detail for CSV. */
function summarizeBy(rows: RecordRow[], field: Dimension) {
  return groups(rows, field).map(({ items, ...summary }) => summary);
}

/** Register as the GET-only insights section "usage-center". No rate requests, price lookup or model calls. */
export function createUsageCenterSection({ store }: { store: { db: DatabaseSync } }, clock: () => Date = () => new Date()) {
  const db = store.db;
  const ledger = usageLedger(db);
  const steps = db.prepare(`SELECT id, turn_id, at, stage, model_id, response_model, agent_id, channel,
      input, output, tokens_reported, cache_read, cache_write, cache_reported, reasoning_tokens, cost, currency, cost_source
    FROM usage_steps WHERE at >= ? AND at < ? ORDER BY at, rowid`);
  return {
    /** Filter once before deriving all five cards, day cells, and nested breakdowns. */
    get(query: URLSearchParams) {
      const now = clock();
      const today = Math.floor((now.getTime() + SHANGHAI) / DAY) * DAY - SHANGHAI;
      const requested = Number(query.get('days'));
      const days = [7, 30, 90, WINDOW].includes(requested) ? requested : WINDOW;
      const start = today - (days - 1) * DAY;
      const end = today + DAY;
      // Pad the indexed ISO scan for legacy date-only timestamps and non-UTC offsets, then compare instants.
      const since = new Date(start - DAY).toISOString(), until = new Date(end + DAY).toISOString();
      const inside = (row: { at: string }) => Date.parse(row.at) >= start && Date.parse(row.at) < end;
      const current = steps.all(since, until) as unknown as Step[];
      const all: RecordRow[] = current.filter(inside).map(project);
      for (const row of ledger.historicalBetween(since, until)) if (inside(row)) all.push(historical(row));
      all.sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
      const filters = { days, channel: query.get('channel') || '', agent: query.get('agent') || '', model: query.get('model') || '' };
      const options = Object.fromEntries(dimensions.map(field => [field, [...new Set(all.map(row => row[field]))].sort()]));
      const rows = all.filter(row => dimensions.every(field => !filters[field] || filters[field] === row[field]));
      const daily = partition(rows, 'date');
      const cells = Array.from({ length: WINDOW }, (_, i) => {
        const date = dateKey(today - (WINDOW - 1 - i) * DAY);
        const items = daily.get(date) ?? [];
        const { tokens, requests, legacyTurns, missingTokens } = totals(items);
        return { date, selected: i >= WINDOW - days, tokens, requests, legacyTurns, missingTokens };
      });
      const weeks = Array.from({ length: 53 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
      const agents = groups(rows, 'agent').map(({ items, ...summary }) => ({ ...summary, models: summarizeBy(items, 'model') }));
      return {
        timeZone: 'Asia/Shanghai', generatedAt: now.toISOString(), from: dateKey(start), to: dateKey(today),
        filters, options, summary: totals(rows), trend: cells.slice(-days), weeks,
        channels: summarizeBy(rows, 'channel'), agents, rows,
      };
    },
  };
}
