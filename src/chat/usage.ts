/**
 * Usage ledger behind the composer stats dock: a module-owned `usage_steps` table, one timing clock per live pi session,
 * and the whole-conversation rollup (turns, steps, billed input, first-token and decode timing, per-currency cost, context sample).
 *
 * Every number is derived from rows this module persists plus the step timings it measures itself:
 * billed input = uncached input + cache read + cache write; decode throughput only counts steps that recorded both a
 * decode span and output tokens; a step without a usable price is counted as unpriced rather than treated as zero.
 */
import { randomUUID } from 'node:crypto';
import { kernelFor } from './native-kernel.ts';
import { redact } from '../security/policy.ts';
import type { DatabaseSync } from 'node:sqlite';
import { cacheUsage, type CacheBoundary, type ProviderCacheUsage } from './cache-usage.ts';
import { observeWirePrefix, type WirePrefixObservation } from './prompt-cache.ts';
import { WIRE_PREFIX_CAUSES, type Turn } from './types.ts';
import { gatewayCost } from '../provider/magpie.ts';
import type { ConversationUsage, EventBus, ModelInfo, StepUsage, TurnUsage, TurnUsageSummary, UsageCost, UsageCostSource } from './types.ts';

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;
/** Latin text averages four characters per token; CJK glyphs carry far more meaning each and average about 1.5 characters. */
const LATIN_CHARS_PER_TOKEN = 4;
const CJK_CHARS_PER_TOKEN = 1.5;

/**
 * Character-based token approximation for streaming estimates and the context breakdown split.
 * It exists because a stream has no token counter until the response ends, and because the split between
 * system prompt, tool schemas and messages is never reported by a provider. Display only: no price is derived from it.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const native = kernelFor('context');
  if (native && text.length >= 256) return native.estimateTokens(text);
  const wide = text.match(CJK)?.length ?? 0;
  return Math.ceil((text.length - wide) / LATIN_CHARS_PER_TOKEN + wide / CJK_CHARS_PER_TOKEN);
}

type WindowInfo = { id?: string; contextWindow: number; contextWindowKnown?: boolean; contextWindowSource?: string };

/** The context window worth showing, or null when the catalog only holds a fallback guess. */
export function knownWindow(model: WindowInfo | null | undefined): number | null {
  if (!model || !(model.contextWindow > 0)) return null;
  if (model.contextWindowKnown === false || model.contextWindowSource === 'default') return null;
  return model.contextWindow;
}

type Tokens = { input: number; cacheRead: number; cacheWrite: number; output: number };

/** Catalog estimate in the catalog's currency (USD per token). Magpie lists a single prompt price, so cached input is charged at it too: an upper bound. */
export function catalogCost(pricing: { prompt: number; completion: number }, u: Tokens): number {
  return (u.input + u.cacheRead + u.cacheWrite) * pricing.prompt + u.output * pricing.completion;
}

export type ContextSample = { usedTokens: number | null; contextWindow: number | null; windowKnown: boolean; systemTokens: number; toolsTokens: number };

export type StepInput = Omit<StepUsage, 'id' | 'step' | 'at'> & {
  at?: string; responseId?: string | null; context?: ContextSample | null; providerCache?: ProviderCacheUsage;
  /** Output is inclusive at the ledger boundary. These fields describe it, never an additional bill. */
  agentId?: string; channel?: string; reasoningTokens?: number; tokensReported?: boolean;
};

export type UsageLedger = {
  record(input: StepInput): StepUsage;
  setCost(id: string, cost: number, currency: string, source: UsageCostSource): StepUsage | null;
  hasResponse(turnId: string, modelId: string, stage: NonNullable<StepUsage['stage']>, responseId: string): boolean;
  periodTokens(since: Date, stage?: StepUsage['stage']): number;
  steps(conversationId: string,turnId?:string): StepUsage[];
  historicalBetween(since: string, until: string): HistoricalUsage[];
  /** The current model supplies the initial window until a response has been recorded. */
  summary(conversationId: string, model?: WindowInfo | null): ConversationUsage;
  latestMainStep(conversationId: string): string | null;
  cacheBoundary(conversationId: string, seq: number, boundary: CacheBoundary): void;
  recoverCacheBoundaries(conversationId: string): void;
  forget(conversationId: string): void;
};

type Row = {
  reasoning_tokens: number | null; tokens_reported: number | null;
  response_model: string | null;
  cache_domain: string | null; cache_reported: number;
  stage: NonNullable<StepUsage['stage']>;
  id: string; conversation_id: string; turn_id: string; step: number; model_id: string; at: string;
  input: number; cache_read: number; cache_write: number; output: number;
  ttft_ms: number | null; decode_ms: number | null; llm_ms: number | null; tool_ms: number;
  cost: number | null; currency: string | null; cost_source: string | null;
  context_tokens: number | null; context_window: number | null; window_known: number; system_tokens: number; tools_tokens: number;
};

type HistoricalTurn = { id: string; started_at: string; model_id: string | null; usage: string };

type HistoricalUsage = Pick<StepUsage, 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'at' | 'conversationId' | 'turnId' | 'cost'> & { modelId: string | null };

function historicalTokens(usage: TurnUsage) {
  return { input: int(usage.input), cacheRead: int(usage.cacheRead), cacheWrite: int(usage.cacheWrite), output: int(usage.output) };
}

function historicalCost(usage: TurnUsage): number | null {
  // Older engines also stored zero when a catalog price existed but no amount was reported.
  return isCharge(usage.costUSD) && usage.costUSD > 0 ? usage.costUSD : null;
}

const ledgers = new WeakMap<DatabaseSync, UsageLedger>();

/** One ledger per database handle. With a bus, rows of a deleted conversation are removed with it. */
export function usageLedger(db: DatabaseSync, bus?: EventBus): UsageLedger {
  const cached = ledgers.get(db);
  if (cached) {
    subscribeUsage(cached, bus);
    return cached;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_steps (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL, step INTEGER NOT NULL, model_id TEXT NOT NULL, at TEXT NOT NULL,
      input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL,
      ttft_ms REAL, decode_ms REAL, llm_ms REAL, tool_ms REAL NOT NULL DEFAULT 0,
      cost REAL, currency TEXT, cost_source TEXT,
      context_tokens INTEGER, context_window INTEGER, window_known INTEGER NOT NULL DEFAULT 0, system_tokens INTEGER NOT NULL DEFAULT 0, tools_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS usage_steps_by_turn ON usage_steps(turn_id, conversation_id);
    CREATE INDEX IF NOT EXISTS usage_steps_by_conversation ON usage_steps(conversation_id, at);
  `);
  if (!db.prepare('PRAGMA table_info(usage_steps)').all().some(column => column.name === 'stage')) {
    db.exec("ALTER TABLE usage_steps ADD COLUMN stage TEXT NOT NULL DEFAULT 'main'");
  }
  if (!db.prepare('PRAGMA table_info(usage_steps)').all().some(column => column.name === 'response_id')) {
    db.exec('ALTER TABLE usage_steps ADD COLUMN response_id TEXT');
  }
  if (!db.prepare('PRAGMA table_info(usage_steps)').all().some(column => column.name === 'response_model')) {
    db.exec('ALTER TABLE usage_steps ADD COLUMN response_model TEXT');
  }
  if (!db.prepare('PRAGMA table_info(usage_steps)').all().some(column => column.name === 'cache_reported')) {
    db.exec('ALTER TABLE usage_steps ADD COLUMN cache_reported INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(usage_steps)').all().some(column => column.name === 'cache_domain')) {
    db.exec('ALTER TABLE usage_steps ADD COLUMN cache_domain TEXT');
  }
  // Leave legacy evidence nullable. A backfilled zero would turn an unknown counter into a measured one.
  const columns = new Set(db.prepare('PRAGMA table_info(usage_steps)').all().map(column => column.name));
  for (const [name, type] of Object.entries({ agent_id: 'TEXT', channel: 'TEXT', reasoning_tokens: 'INTEGER', tokens_reported: 'INTEGER' })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE usage_steps ADD COLUMN ${name} ${type}`);
  }
  const cache = cacheUsage(db);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS usage_step_response ON usage_steps(turn_id, model_id, stage, response_id) WHERE response_id IS NOT NULL');
  const response = db.prepare('SELECT * FROM usage_steps WHERE turn_id = ? AND model_id = ? AND stage = ? AND response_id = ?');
  db.exec('CREATE INDEX IF NOT EXISTS usage_steps_by_time ON usage_steps(at)');
  const period = db.prepare(`SELECT SUM(input + cache_read + cache_write + output) AS tokens FROM usage_steps WHERE at >= ? AND (? IS NULL OR stage = ?)`);
  const legacyUsage = `CASE WHEN json_type(t.json, '$.legacyMainUsage') = 'object' THEN json_extract(t.json, '$.legacyMainUsage')
    WHEN json_type(t.json, '$.usage') = 'object' AND NOT EXISTS (
      SELECT 1 FROM usage_steps s WHERE s.turn_id = t.id AND s.conversation_id = t.conversation_id AND s.stage = 'main'
    ) THEN json_extract(t.json, '$.usage') END`;
  const historicalPeriod = db.prepare(`SELECT SUM(json_extract(${legacyUsage}, '$.totalTokens')) AS tokens FROM turns t WHERE t.started_at >= ?`);
  const insert = db.prepare(`INSERT OR IGNORE INTO usage_steps (id, conversation_id, turn_id, step, model_id, at, input, cache_read, cache_write, output, ttft_ms, decode_ms, llm_ms, tool_ms,
    cost, currency, cost_source, context_tokens, context_window, window_known, system_tokens, tools_tokens, stage, response_id, response_model, cache_reported, cache_domain,
    agent_id, channel, reasoning_tokens, tokens_reported) VALUES (?, ?, ?, (SELECT COUNT(*) + 1 FROM usage_steps WHERE turn_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const byId = db.prepare('SELECT * FROM usage_steps WHERE id = ?');
  const byTurn = db.prepare('SELECT * FROM usage_steps WHERE conversation_id = ? AND turn_id = ? ORDER BY at, rowid');
  const byConversation = db.prepare('SELECT * FROM usage_steps WHERE conversation_id = ? ORDER BY at, rowid');
  const historicalTurns = db.prepare(`SELECT t.id, t.started_at, json_extract(t.json, '$.modelId') AS model_id, ${legacyUsage} AS usage
    FROM turns t WHERE t.conversation_id = ? AND usage IS NOT NULL ORDER BY t.started_at, t.rowid`);
  const historicalBetween = db.prepare(`SELECT t.id, t.started_at, t.conversation_id, json_extract(t.json, '$.modelId') AS model_id, ${legacyUsage} AS usage
    FROM turns t WHERE t.started_at >= ? AND t.started_at < ? AND usage IS NOT NULL ORDER BY t.started_at, t.rowid`);
  const updateCost = db.prepare('UPDATE usage_steps SET cost = ?, currency = ?, cost_source = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM usage_steps WHERE conversation_id = ?');
  const rows = (conversationId: string) => byConversation.all(conversationId) as unknown as Row[];
  const ledger: UsageLedger = {
    record(input) {
      const id = randomUUID();
      const at = input.at ?? new Date().toISOString();
      const c = input.context ?? null;
      const evidence = input.providerCache;
      const billedInput = int(input.input) + int(input.cacheRead) + int(input.cacheWrite);
      const cacheReported = evidence !== undefined && billedInput > 0 &&
        evidence.cacheRead === int(input.cacheRead) && evidence.billedInput === billedInput;
      const inserted = insert.run(id, input.conversationId, input.turnId, input.turnId, input.modelId, at, int(input.input), int(input.cacheRead), int(input.cacheWrite), int(input.output),
        input.ttftMs, input.decodeMs, input.llmMs, input.toolMs, input.cost, input.currency, input.costSource,
        c?.usedTokens ?? null, c?.contextWindow ?? null, c?.windowKnown ? 1 : 0, c?.systemTokens ?? 0, c?.toolsTokens ?? 0, input.stage ?? 'main', input.responseId ?? null, input.responseModel ?? null, Number(cacheReported), cacheReported ? evidence.domain : null,
        input.agentId ?? null, input.channel ?? null, counter(input.reasoningTokens) ?? null, Number(input.tokensReported ?? true));
      if (!inserted.changes && input.responseId) return toStep(response.get(input.turnId, input.modelId, input.stage ?? 'main', input.responseId) as unknown as Row);
      if (!input.stage || input.stage === 'main') cache.refresh(input.conversationId);
      return toStep(byId.get(id) as unknown as Row);
    },
    setCost(id, cost, currency, source) {
      updateCost.run(cost, currency, source, id);
      const row = byId.get(id) as unknown as Row | undefined;
      return row ? toStep(row) : null;
    },
    hasResponse: (turnId, modelId, stage, responseId) => Boolean(response.get(turnId, modelId, stage, responseId)),
    periodTokens(since, stage) {
      const at = since.toISOString();
      return Number(period.get(at, stage ?? null, stage ?? null)?.tokens ?? 0) + (stage ? 0 : Number(historicalPeriod.get(at)?.tokens ?? 0));
    },
    steps: (conversationId,turnId) => (turnId===undefined ? rows(conversationId) : byTurn.all(conversationId,turnId) as unknown as Row[]).map(toStep),
    historicalBetween(since, until) {
      const history = historicalBetween.all(since, until) as unknown as (HistoricalTurn & { conversation_id: string })[];
      return history.map(row => {
        const usage: TurnUsage = JSON.parse(row.usage);
        return { ...historicalTokens(usage), cost: historicalCost(usage), at: row.started_at,
          conversationId: row.conversation_id, turnId: row.id, modelId: row.model_id };
      });
    },
    summary(conversationId, model) {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const steps = rows(conversationId);
      return { ...summarize(conversationId, steps, historicalTurns.all(conversationId) as unknown as HistoricalTurn[], model),
        todayTokens: ledger.periodTokens(today), prefixCache: cache.summary(conversationId, steps) };
    },
    latestMainStep: cache.latestMainStep,
    cacheBoundary: cache.recordBoundary,
    recoverCacheBoundaries: (id) => cache.refresh(id, true),
    forget(conversationId) { cache.forget(conversationId); remove.run(conversationId); },
  };
  subscribeUsage(ledger, bus);
  ledgers.set(db, ledger);
  return ledger;
}

const subscribed = new WeakMap<UsageLedger, WeakSet<EventBus>>();
function subscribeUsage(ledger: UsageLedger, bus: EventBus | undefined) {
  if (!bus) return;
  const buses = subscribed.get(ledger) ?? new WeakSet<EventBus>();
  if (buses.has(bus)) return;
  buses.add(bus);
  subscribed.set(ledger, buses);
  bus.subscribe(event => {
    if (event.type === 'conversation_deleted') ledger.forget(event.conversationId);
    if (event.type === 'compaction_end' && event.payload.status === 'success' && event.payload.compactionId && event.seq !== undefined) {
      ledger.cacheBoundary(event.conversationId, event.seq, { ...event.payload, compactionId: event.payload.compactionId });
    }
  });
}

function int(n: number): number { return Number.isFinite(n) && n > 0 ? Math.round(n) : 0; }

function isCharge(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0;
}

function toStep(row: Row): StepUsage {
  const priced = isCharge(row.cost) && typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency);
  return {
    ...(row.reasoning_tokens == null ? {} : {reasoningTokens:row.reasoning_tokens}),
    ...(row.tokens_reported == null ? {} : {tokensReported:row.tokens_reported===1}),
    cacheReported:row.cache_reported===1,
    ...(row.response_model ? { responseModel: row.response_model } : {}),
    stage: row.stage, id: row.id, conversationId: row.conversation_id, turnId: row.turn_id, step: Number(row.step), modelId: row.model_id, at: row.at,
    input: Number(row.input), cacheRead: Number(row.cache_read), cacheWrite: Number(row.cache_write), output: Number(row.output),
    ttftMs: row.ttft_ms, decodeMs: row.decode_ms, llmMs: row.llm_ms, toolMs: Number(row.tool_ms) || 0,
    cost: priced ? row.cost : null, currency: priced ? row.currency : null,
    costSource: priced ? (row.cost_source as UsageCostSource | null) ?? null : null,
  };
}

type Stage = NonNullable<StepUsage['stage']>;

/**
 * Running totals for one scope (the conversation, or a single turn). Steps are added in ledger order, so
 * per-currency cost keeps first-seen order and every figure can be recomputed from the persisted rows alone.
 */
class Tally {
  steps = 0;
  input = 0; cacheRead = 0; cacheWrite = 0; output = 0;
  /** First-token latency only averages over the steps that reported one. */
  ttftMs = 0; ttftSteps = 0;
  /** Decode throughput needs a decode span and output tokens on the same step; a step missing either contributes nothing. */
  decodeMs = 0; decodeTokens = 0;
  llmMs = 0; toolMs = 0;
  unpricedSteps = 0; unpricedTurns = 0;
  readonly costs = new Map<string, UsageCost>();

  add(step: StepUsage): void {
    this.steps += 1;
    this.input += step.input; this.cacheRead += step.cacheRead; this.cacheWrite += step.cacheWrite; this.output += step.output;
    this.llmMs += step.llmMs ?? 0; this.toolMs += step.toolMs;
    if (step.ttftMs !== null) { this.ttftMs += step.ttftMs; this.ttftSteps += 1; }
    if (step.decodeMs !== null && step.decodeMs > 0 && step.output > 0) { this.decodeMs += step.decodeMs; this.decodeTokens += step.output; }
    if (step.cost === null || !step.currency) this.unpricedSteps += 1;
    else this.charge(step.cost, step.currency, step.costSource === 'catalog');
  }

  /** Merge one priced amount. A missing amount is never folded in as zero; callers count it as unpriced instead. */
  charge(amount: number, currency: string, estimated: boolean): void {
    const prior = this.costs.get(currency);
    this.costs.set(currency, { currency, amount: (prior?.amount ?? 0) + amount, estimated: estimated || (prior?.estimated ?? false) });
  }

  totals() {
    return { steps: this.steps, input: this.input, cacheRead: this.cacheRead, cacheWrite: this.cacheWrite, output: this.output,
      ttftMs: this.ttftMs, ttftSteps: this.ttftSteps, decodeMs: this.decodeMs, decodeTokens: this.decodeTokens,
      llmMs: this.llmMs, toolMs: this.toolMs, unpricedSteps: this.unpricedSteps, unpricedTurns: this.unpricedTurns };
  }
}

type TurnRollup = { id: string; startedAt: string; modelIds: string[]; observedModels?: Array<{ modelId: string; responseModel: string }>; tally: Tally };
type StageRollup = { tokens: number; costs: Map<string, UsageCost>; unpriced: boolean };

/** Steps are immutable rows, so the rollup reads them once and derives conversation, stage and turn views from the same pass. */
function summarize(conversationId: string, rows: Row[], historical: HistoricalTurn[], model: WindowInfo | null | undefined): ConversationUsage {
  const total = new Tally();
  const stages = new Map<Stage, StageRollup>();
  const turns = new Map<string, TurnRollup>();
  const chargeStage = (stage: Stage, tokens: number, cost: number | null, currency: string | null, estimated: boolean) => {
    let entry = stages.get(stage);
    if (!entry) { entry = { tokens: 0, costs: new Map(), unpriced: false }; stages.set(stage, entry); }
    entry.tokens += tokens;
    if (cost === null || !currency) { entry.unpriced = true; return; }
    const prior = entry.costs.get(currency);
    entry.costs.set(currency, { currency, amount: (prior?.amount ?? 0) + cost, estimated: estimated || Boolean(prior?.estimated) });
  };
  for (const row of rows) {
    const step = toStep(row);
    chargeStage(row.stage, step.input + step.cacheRead + step.cacheWrite + step.output, step.cost, step.currency, step.costSource === 'catalog');
    total.add(step);
    let turn = turns.get(step.turnId);
    if (!turn) { turn = { id: step.turnId, startedAt: step.at, modelIds: [], tally: new Tally() }; turns.set(step.turnId, turn); }
    turn.tally.add(step);
    if (!turn.modelIds.includes(step.modelId)) turn.modelIds.push(step.modelId);
    // The requested model and the model the provider answered with are both kept: they can differ after a silent route.
    if (step.responseModel && !turn.observedModels?.some(m => m.modelId === step.modelId && m.responseModel === step.responseModel)) {
      (turn.observedModels ??= []).push({ modelId: step.modelId, responseModel: step.responseModel });
    }
  }

  // The newest main request that carried a context sample decides the ring; later steps without one do not reset it.
  let sample: Row | undefined;
  for (let i = rows.length - 1; i >= 0 && !sample; i--) {
    const row = rows[i]!;
    if (row.stage === 'main' && (row.context_tokens !== null || row.context_window !== null)) sample = row;
  }
  const window = sample ? (sample.window_known ? sample.context_window : null) : knownWindow(model);
  const used = sample?.context_tokens ?? null;
  const systemTokens = sample?.system_tokens ?? 0, toolsTokens = sample?.tools_tokens ?? 0;
  let context: ConversationUsage['context'] = sample || model
    ? { usedTokens: used, contextWindow: window, windowKnown: window !== null, systemTokens, toolsTokens, messageTokens: used === null ? 0 : Math.max(0, used - systemTokens - toolsTokens) }
    : null;

  const byTurn: TurnUsageSummary[] = [];
  const unknownTiming = { steps: null, llmMs: null, toolMs: null };
  for (const row of historical) {
    const usage: TurnUsage = JSON.parse(row.usage);
    const tokens = historicalTokens(usage);
    const price = historicalCost(usage);
    total.input += tokens.input; total.cacheRead += tokens.cacheRead; total.cacheWrite += tokens.cacheWrite; total.output += tokens.output;
    if (price === null) total.unpricedTurns += 1;
    else total.charge(price, 'USD', false);
    chargeStage('main', tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output, price, 'USD', false);

    // A turn recorded before step rows existed keeps its stored tokens; any step rows of the same turn add to them.
    const measured = turns.get(row.id);
    const tally = measured?.tally ?? new Tally();
    if (price !== null) tally.charge(price, 'USD', false);
    byTurn.push({
      turnId: row.id, startedAt: row.started_at,
      modelIds: [...new Set([...(row.model_id ? [row.model_id] : []), ...(measured?.modelIds ?? [])])],
      ...(measured?.observedModels ? { observedModels: [...measured.observedModels] } : {}),
      ...tally.totals(),
      input: tally.input + tokens.input, output: tally.output + tokens.output,
      cacheRead: tally.cacheRead + tokens.cacheRead, cacheWrite: tally.cacheWrite + tokens.cacheWrite,
      ...unknownTiming,
      costs: [...tally.costs.values()],
      unpricedTurns: price === null ? 1 : 0,
    });
    turns.delete(row.id);
    if ((!sample || row.started_at > sample.at) && usage.contextTokens != null) {
      // Stored turn usage may carry a guessed window; only the current catalog can vouch for one.
      const known = row.model_id === model?.id ? knownWindow(model) : null;
      context = { usedTokens: usage.contextTokens, contextWindow: known, windowKnown: known !== null, systemTokens: null, toolsTokens: null, messageTokens: null };
    }
  }
  for (const turn of turns.values()) {
    byTurn.push({
      turnId: turn.id, startedAt: turn.startedAt, modelIds: [...turn.modelIds],
      ...(turn.observedModels ? { observedModels: [...turn.observedModels] } : {}),
      ...turn.tally.totals(), costs: [...turn.tally.costs.values()],
    });
  }
  if (historical.length) byTurn.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return { conversationId, turns: byTurn.length, ...total.totals(), ...(historical.length ? unknownTiming : {}),
    costs: [...total.costs.values()], context, byTurn,
    stages: [...stages].map(([stage, entry]) => ({ stage, tokens: entry.tokens, costs: [...entry.costs.values()], unpriced: entry.unpriced })) };
}

/** The pi session members the tracker reads; kept structural so tests can pass a stub. */
export type SessionProbe = {
  getContextUsage(): { tokens: number | null; contextWindow: number } | undefined;
  readonly systemPrompt?: string;
  readonly state?: { readonly tools?: ReadonlyArray<{ name?: string; description?: string; parameters?: unknown }> };
};

type AssistantMessage = { role?: string; usage?: AssistantUsage; stopReason?: string; responseId?: string; responseModel?: unknown };

type AssistantUsage = {
  input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number };
  reasoningTokens?: number; reasoning_tokens?: number; reasoning?: number; reasoningIncludedInOutput?: boolean;
  output_tokens_details?: { reasoning_tokens?: number; thinking_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number; thinking_tokens?: number }; thinking_tokens?: number;
};

/** Keep real zeroes, reject invalid or unavailable provider measurements. */
function counter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Read only counters from a gateway event, never the model's reasoning text. */
export function providerReasoningTokens(raw: unknown): number | undefined {
  const event = raw as { usage?: AssistantUsage; response?: { usage?: AssistantUsage }; message?:{usage?:AssistantUsage} } | null;
  const u = event?.response?.usage ?? event?.usage ?? event?.message?.usage;
  return counter(u?.output_tokens_details?.reasoning_tokens ?? u?.output_tokens_details?.thinking_tokens ??
    u?.completion_tokens_details?.reasoning_tokens ?? u?.completion_tokens_details?.thinking_tokens ?? u?.thinking_tokens ?? u?.reasoningTokens ?? u?.reasoning_tokens ?? u?.reasoning);
}

export type UsageTracker = { handle(event: unknown): void | false; dispose(): void };

/** One tracker per live main session. Only a committed message can advance its comparison baseline. */
export function wirePrefixTracker(current: () => Turn | undefined) {
  let previous: WirePrefixObservation | undefined;
  let generation = 0;
  const pending = new WeakMap<object, { turn: Turn; serial: number; sample: WirePrefixObservation }>();
  const active = () => {
    try { return current(); } catch { return undefined; }
  };
  return {
    begin() {
      const serial = ++generation;
      const turn = active(), modelId = turn?.modelId;
      if (!turn || !modelId) return;
      let sample: WirePrefixObservation | null = null;
      let attempts = 0;
      return {
        payload(api: ModelInfo['api'] | undefined, prepared: unknown) {
          // An internal retry or continuation makes the final response ambiguous.
          if (++attempts !== 1 || !api || serial !== generation) return;
          try { sample = observeWirePrefix(api, modelId, prepared, previous); }
          catch { sample = null; }
        },
        complete(message: object) {
          if (sample && attempts === 1 && serial === generation) pending.set(message, { turn, serial, sample });
        },
      };
    },
    recorded(message: object, step: StepUsage) {
      const entry = pending.get(message);
      pending.delete(message);
      if (!entry || entry.serial !== generation || step.stage !== 'main') return;
      const { turn, sample } = entry;
      if (turn !== active() || step.turnId !== turn.id || step.conversationId !== turn.conversationId ||
          step.modelId !== turn.modelId || sample.modelId !== step.modelId) return;
      const cause = WIRE_PREFIX_CAUSES.find(key => key === (sample.cause ?? 'unchanged'));
      if (!cause) return;
      const { toolBytes, systemBytes, messageBytes } = sample;
      const receipts = Array.isArray(turn.wirePrefixes) ? turn.wirePrefixes.slice(-31) : [];
      turn.wirePrefixes = [...receipts, { stepId: step.id, cause, toolBytes, systemBytes, messageBytes }];
      previous = sample;
    },
  };
}

const COST_RETRY_MS = [600, 2000, 5000];

/**
 * Watch one pi session's events: time each model request (turn_start to first and last streamed delta to message_end),
 * emit throttled `usage_live` estimates while it streams, and record a step row plus `usage_step` at each assistant message_end.
 * Magpie bills asynchronously, so a Magpie step looks up its exact cost by response id and re-emits when it lands.
 */
export function usageTracker(options: {
  ledger: UsageLedger; bus: EventBus; conversationId: string; model: ModelInfo; session: SessionProbe; turnId: () => string | null;
  stage?: StepUsage['stage']; shutdown?: AbortSignal;
  providerCache?: (message: object) => ProviderCacheUsage | undefined;
  onMainRecorded?: (message: object, step: StepUsage) => void;
  providerReasoning?: (message: object) => number | undefined;
  route?: { tier: string; trigger: string; agentId?: string };
  onResponseModel?(model: string): void;
  now?: () => number; liveEveryMs?: number; lookupCost?: ((responseId: string) => Promise<number | null>) | null;
}): UsageTracker {
  const { ledger, bus, conversationId, session } = options;
  const now = options.now ?? Date.now;
  const liveEveryMs = options.liveEveryMs ?? 1000;
  const lookupCost = options.lookupCost === undefined
    ? (id:string,step:StepUsage)=>gatewayCost([id],{expected:step})
    : options.lookupCost;
  let stepStart: number | null = null, firstOut: number | null = null, lastOut: number | null = null;
  let chars = 0, cjk = 0, lastLive = 0, lastTps: number | null = null, toolMs = 0, disposed = false;
  let prompt: { systemTokens: number; toolsTokens: number } | null = null;
  const toolStarts = new Map<string, number>();

  const resetStep = () => { stepStart = null; firstOut = null; lastOut = null; chars = 0; cjk = 0; lastLive = 0; };
  const estimate = () => Math.ceil((chars - cjk) / 4 + cjk / 1.5);
  const promptTokens = () => {
    if (prompt) return prompt;
    const tools = session.state?.tools ?? [];
    let toolsText = '';
    try { toolsText = JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))); } catch { toolsText = ''; }
    prompt = { systemTokens: estimateTokens(session.systemPrompt ?? ''), toolsTokens: tools.length ? estimateTokens(toolsText) : 0 };
    return prompt;
  };
  const emitStep = (turnId: string, step: StepUsage) => {
    if (!disposed) bus.emit({ type: 'usage_step', conversationId, turnId, step, summary: ledger.summary(conversationId, options.model) });
  };

  function onDelta(delta: string) {
    const t = now();
    if (stepStart === null) stepStart = t;
    if (firstOut === null) firstOut = t;
    lastOut = t;
    chars += delta.length;
    cjk += delta.match(CJK)?.length ?? 0;
    if (lastLive !== 0 && t - lastLive < liveEveryMs) return;
    const turnId = options.turnId();
    if (!turnId) return;
    lastLive = t;
    const span = lastOut - firstOut;
    const outputTokens = estimate();
    const tokensPerSecond = span >= 250 && outputTokens > 0 ? outputTokens / (span / 1000) : lastTps;
    if (options.stage && options.stage !== 'main') return;
    bus.emit({ type: 'usage_live', conversationId, turnId, outputTokens, tokensPerSecond, ttftMs: firstOut - stepStart });
  }

  function onMessageEnd(message: AssistantMessage) {
    const t = now();
    const model = options.model;
    const u = message.usage ?? {};
    const reasoningTokens = counter(options.providerReasoning?.(message)) ?? providerReasoningTokens(message);
    // Provider detail counters normally partition output. Include extra tokens only on explicit exclusion.
    const output = (u.output ?? 0) + (u.reasoningIncludedInOutput === false ? reasoningTokens ?? 0 : 0);
    const tokens = { input: u.input ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, output };
    const turnId = options.turnId();
    const start = stepStart, first = firstOut, lastChunk = lastOut;
    resetStep();
    if (!turnId) return;
    const responseId = typeof message.responseId === 'string' && message.responseId ? message.responseId : null;
    if (responseId && ledger.hasResponse(turnId, model.id, options.stage ?? 'main', responseId)) return false;
    const reportedTokens = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
    const usageMissing = ![u.input, u.output, u.cacheRead, u.cacheWrite].some(n => counter(n) !== undefined) ||
      (reportedTokens === 0 && message.stopReason === 'error');
    const decodeMs = first !== null && lastChunk !== null && lastChunk > first ? lastChunk - first : null;
    if (decodeMs !== null && tokens.output > 0) lastTps = tokens.output / (decodeMs / 1000);
    let cost: number | null = null, currency: string | null = null, costSource: UsageCostSource | null = null;
    const reported = u.cost?.total;
    if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) { cost = reported; currency = 'USD'; costSource = 'provider'; }
    else if (model.pricing && !usageMissing) { cost = catalogCost(model.pricing, tokens); currency = 'USD'; costSource = 'catalog'; }
    let usedTokens = usageMissing ? null : reportedTokens;
    if (!usageMissing) {
      try { usedTokens = session.getContextUsage()?.tokens ?? reportedTokens; } catch { /* use reported tokens */ }
    }
    const window = knownWindow(model);
    const context = { usedTokens, contextWindow: window, windowKnown: window !== null, ...promptTokens() };
    // Pi's message.model is the requested model. Only responseModel comes from the response.
    const alias = message.responseModel;
    const responseModel = typeof alias === 'string' && /^[\w./:@+-]{1,256}$/.test(alias) && redact(alias) === alias ? alias : undefined;
    const step = ledger.record({
      conversationId, turnId, modelId: model.id, stage: options.stage, responseId, responseModel, ...tokens,
      agentId: options.route?.agentId, channel: model.providerId, reasoningTokens, tokensReported: !usageMissing,
      ttftMs: start !== null && first !== null ? first - start : null, decodeMs, llmMs: start !== null ? t - start : null, toolMs,
      cost, currency, costSource, context, providerCache: options.providerCache?.(message),
    });
    if (step.stage === 'main' && message.stopReason !== 'error' && message.stopReason !== 'aborted') {
      try { options.onMainRecorded?.(message, step); } catch { /* Observation must not interrupt accounting. */ }
    }
    if (responseModel) options.onResponseModel?.(responseModel);
    if (responseModel && options.route) bus.emit({ type: 'model_routed', conversationId, agent_id: options.route.agentId,
      payload: { tier: options.route.tier, actualModel: responseModel, selectedModel: model.id,
        reason: 'provider-reported', trigger: options.route.trigger, turnId } });
    toolMs = 0;
    emitStep(turnId, step);
    // Magpie's billed record takes precedence over any provisional amount in the stream.
    if (model.source === 'magpie' && lookupCost && responseId) void resolveCost(step, responseId, 0);
  }

  async function resolveCost(step: StepUsage, responseId: string, attempt: number): Promise<void> {
    const delay = COST_RETRY_MS[attempt];
    if (delay === undefined || disposed) return;
    await new Promise<void>((resolve) => { const timer = setTimeout(resolve, delay); timer.unref?.(); });
    if (disposed || options.shutdown?.aborted) return;
    const amount = await lookupCost!(responseId,step).catch(() => null);
    if (disposed || options.shutdown?.aborted) return;
    if (!isCharge(amount)) return resolveCost(step, responseId, attempt + 1);
    const updated = ledger.setCost(step.id, amount, 'USD', 'gateway');
    if (updated) emitStep(step.turnId, updated);
  }

  return {
    handle(raw) {
      if (disposed || typeof raw !== 'object' || raw === null) return;
      const event = raw as Record<string, unknown>;
      const type = event.type;
      if (type === 'turn_start') { resetStep(); stepStart = now(); return; }
      if (type === 'message_start') {
        const role = (event.message as { role?: string } | undefined)?.role;
        if (role === 'assistant' && stepStart === null) stepStart = now();
        return;
      }
      if (type === 'message_update') {
        const d = event.assistantMessageEvent as { type?: string; delta?: unknown } | undefined;
        if (d && (d.type === 'text_delta' || d.type === 'thinking_delta' || d.type === 'toolcall_delta') && typeof d.delta === 'string' && d.delta) onDelta(d.delta);
        return;
      }
      if (type === 'message_end') {
        const message = event.message as AssistantMessage | undefined;
        if (message?.role === 'assistant') return onMessageEnd(message);
        return;
      }
      if (type === 'tool_execution_start' && typeof event.toolCallId === 'string') { toolStarts.set(event.toolCallId, now()); return; }
      if (type === 'tool_execution_end' && typeof event.toolCallId === 'string') {
        const started = toolStarts.get(event.toolCallId);
        toolStarts.delete(event.toolCallId);
        if (started !== undefined) toolMs += Math.max(0, now() - started);
      }
    },
    dispose() { disposed = true; },
  };
}
