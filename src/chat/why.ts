import { redact } from '../security/policy.ts';
import type { JournalEvent } from './journal.ts';
import { WIRE_PREFIX_CAUSES } from './types.ts';

export const isTurnId = (value: unknown): value is string => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const code = <T extends string>(value: unknown, ...allowed: T[]) => allowed.find(item => item === value) ?? null;
const numeric = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const id = (value: unknown) => isTurnId(value) ? value : null;
const at = (value: unknown) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) ? value : null;
const agent = (value: unknown) => value === 'main' ? value : id(value);
function model(value: unknown) {
  return typeof value === 'string' && value.length <= 120 && /^[\w.-]+(?:[/:][\w.-]+)*$/.test(value)
    && redact(value) === value && !/(?:^|[/:])(?:sk[-_]|gh[pousr]_|xox[baprs]-)/i.test(value) ? value : null;
}
const limit = 12;
const entries = {
  memory: ['pinned'], rules: ['.harness/rules.md', 'AGENTS.md', 'CLAUDE.md'],
  hook: ['PreCompact', 'SessionStart', 'UserPromptSubmit', 'Stop', 'PostToolUse'],
  skills: ['activation', 'index'], ledger: ['requirements'], compaction: ['current-state'],
  extension: [], automation: ['approved-profile'], followup: ['typecheck', 'extension', 'completion', 'coverage', 'ledger', 'action'],
};

type Tokens = { input: number; cacheRead: number; cacheWrite: number; output: number };
/** The adapter supplies only scalar columns from the turn. */
export type TurnFacts = {
  id: string; conversationId: string; originKind: unknown; status: unknown; startedAt: unknown; endedAt: unknown;
  wirePrefixes?: readonly Record<string, unknown>[];
  legacy: (Tokens & { costUSD: number | null }) | null;
};
export type WhyStep = Tokens & {
  cacheReported?: unknown;
  conversationId: string; turnId: string; id: string; step: number; stage: unknown; modelId: unknown; at: unknown;
  llmMs: number | null; toolMs: number | null; ttftMs: number | null; decodeMs: number | null;
  cost: number | null; currency: unknown; costSource: unknown;
};
type EventRef = { eventId: string; seq: number; at: string | null };
/** Backend-only M5 input derived from a committed session-visible launch record. */
export type LaunchEvidence = {
  conversationId: string; turnId: string; runId: string | null; triggerKind: 'manual' | 'cron' | 'bot' | 'automation';
  ruleVersion: string | number | null; event: Pick<JournalEvent, 'event_id' | 'seq' | 'ts' | 'session_id' | 'visibility'>;
};

/** 09: the routing decision a turn recorded. The event type lands in the kernel payload contract. */
const EXPERT_ROUTED = 'expert_routed';
export type ExpertRouteEntry = {
  event: EventRef;
  agentId: string | null;
  mode: 'off' | 'shadow' | 'auto' | null;
  complexity: 'simple' | 'complex' | null;
  expert: string | null;
  /** sha256 of the role body the operator can compare with the role file. */
  fingerprint: string | null;
  reason: string | null;
  rejected: Array<{ name: string; reason: string }>;
  calls: number | null;
  dispatched: boolean;
};

function ref(row: Pick<JournalEvent, 'event_id' | 'seq' | 'ts'>): EventRef | null {
  const eventId = id(row.event_id);
  return eventId && Number.isSafeInteger(row.seq) && row.seq > 0 ? { eventId, seq: row.seq, at: at(row.ts) } : null;
}
function ruleVersion(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value) ? value : null;
}
function recent<T>() {
  const items: T[] = [];
  let omitted = 0;
  return {
    add(item: T) {
      if (items.length === limit) { items.shift(); omitted++; }
      items.push(item);
    },
    view: () => ({ availability: items.length ? 'recorded' as const : 'unavailable' as const, items, omitted }),
  };
}
function route(p: JournalEvent['payload'], recipient: unknown, event: EventRef) {
  return { event, agentId: agent(recipient), modelId: model(p.actualModel), selectedModel: model(p.selectedModel), tier: code(p.tier, 'legacy', 'T1', 'T2', 'T3', 'thinking'),
    triggerCode: code(p.trigger, 'wire-main', 'wire-child', 'wire-review', 'turn', 'resume', 'compaction', 'fallback', 'skill-router', 'child', 'review', 'supervisor', 'supervisor-response', 'turn-response', 'child-response', 'automation-rule', 'automation-response'),
    reason: code(p.reason, 'explicit tier', 'approved automation rule'), modelEvidence: code(p.reason, 'provider-reported'), catalogSource: code(p.reason, 'magpie', 'custom') };
}
function dispatch(p: JournalEvent['payload'], runId: string, event: EventRef) {
  return { event, runId, status: code(p.status, 'allocated', 'running', 'interrupted', 'settled'),
    modelId: model(p.actualModel), tier: code(p.tier, 'T1', 'T2', 'T3') };
}
function injection(p: JournalEvent['payload'], recipient: unknown, event: EventRef) {
  const source = code(p.source, 'memory', 'rules', 'hook', 'skills', 'ledger', 'compaction', 'extension', 'followup', 'automation');
  return { event, source, entry: source ? code(p.entry, ...entries[source]) : null, agentId: agent(recipient),
    ruleVersion: source === 'rules' ? ruleVersion(p.ruleVersion) : null, tokens: numeric(p.tokens), bytes: numeric(p.bytes), entries: numeric(p.entries) };
}
/** The steer id is a client message id (a UUID); anything else is not a steer this view can name. */
const steerId = (value: unknown) => isTurnId(value) ? value : null;
/**
 * D3: one steer of this turn. The operator's text is never projected — this view explains why the turn
 * changed course, it is not a transcript. `while` is the latest state recorded for the steer.
 */
function steer(p: JournalEvent['payload'], event: EventRef) {
  return { event, steerId: steerId(p.steerId), mode: code(p.mode, 'steer', 'followUp'),
    while: code(p.while, 'idle', 'model_stream', 'tool_gap', 'approval', 'compaction', 'retry_backoff', 'turn_end'),
    wastedTokensEstimate: numeric(p.wastedTokensEstimate), preservedToolResults: numeric(p.preservedToolResults) };
}
/** The rejected roles travel as one JSON string: the journal only carries scalar payload fields. */
function parseRejected(value: unknown): Array<{ name: string; reason: string }> {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is { name: string; reason: string } => Boolean(item)
      && typeof (item as { name?: unknown }).name === 'string' && typeof (item as { reason?: unknown }).reason === 'string')
      .slice(0, 20).map(item => ({ name: item.name.slice(0, 120), reason: item.reason.slice(0, 300) }));
  } catch {
    return [];
  }
}
function expertRoute(p: JournalEvent['payload'], recipient: unknown, event: EventRef): ExpertRouteEntry {
  const fingerprint = typeof p.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(p.fingerprint) ? p.fingerprint : null;
  return { event, agentId: agent(recipient), mode: code(p.mode, 'off', 'shadow', 'auto'), complexity: code(p.complexity, 'simple', 'complex'),
    expert: typeof p.expert === 'string' && p.expert.length <= 120 ? p.expert : null, fingerprint,
    reason: typeof p.reason === 'string' ? p.reason.slice(0, 200) : null, rejected: parseRejected(p.rejected),
    calls: numeric(p.calls), dispatched: p.dispatched === true };
}
/** D3: the approvals one steer voided, with the steer that voided them. */
function voidedApproval(p: JournalEvent['payload'], event: EventRef) {
  const approvalIds = Array.isArray(p.approvalIds) ? p.approvalIds.filter((x): x is string => typeof x === 'string' && x.length <= 120).slice(0, 50) : [];
  return { event, steerId: steerId(p.steerId), approvalIds };
}
/** Only a matching main step can explain a prefix. Separate structural evidence from billed tokens. */
function wireEvidence(turn: TurnFacts, row: WhyStep) {
  if (turn.originKind !== 'user' || row.stage !== 'main' || !isTurnId(row.id)) return {};
  const counts = [row.input, row.cacheRead, row.cacheWrite];
  const billed = row.input + row.cacheRead + row.cacheWrite;
  const reportedCacheRead = row.cacheReported === 1 && counts.every(n => Number.isSafeInteger(n) && n >= 0) &&
    Number.isSafeInteger(billed) && billed > 0 ? row.cacheRead : null;
  const prefix = turn.wirePrefixes?.find(item => item.stepId === row.id);
  const cause = code(prefix?.cause, ...WIRE_PREFIX_CAUSES);
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (!prefix || !cause || !valid(prefix.toolBytes) || !valid(prefix.systemBytes) || !valid(prefix.messageBytes)) {
    return { reportedCacheRead };
  }
  return { reportedCacheRead, wirePrefix: { cause, toolBytes: prefix.toolBytes, systemBytes: prefix.systemBytes,
    messageBytes: prefix.messageBytes } };
}

function step(row: WhyStep, turn: TurnFacts) {
  const currency = typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency) ? row.currency : null;
  const amount = numeric(row.cost);
  return { usageId: id(row.id), index: numeric(row.step), stage: code(row.stage, 'main', 'child', 'review'), modelId: model(row.modelId), at: at(row.at),
    ...wireEvidence(turn, row),
    input: numeric(row.input), cacheRead: numeric(row.cacheRead), cacheWrite: numeric(row.cacheWrite), output: numeric(row.output),
    llmMs: numeric(row.llmMs), toolMs: numeric(row.toolMs), ttftMs: numeric(row.ttftMs), decodeMs: numeric(row.decodeMs),
    cost: currency && amount !== null ? { amount, currency, source: code(row.costSource, 'gateway', 'provider', 'catalog') } : null };
}

function usageFor(turn: TurnFacts, rows: Iterable<WhyStep>) {
  const steps = recent<ReturnType<typeof step>>();
  const amounts = new Map<string, { currency: string; amount: number; estimated: boolean }>();
  const tokens: Tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let recordedSteps = 0, unpricedSteps = 0, missingLlm = 0, missingTool = 0;
  let llmMs = 0, toolMs = 0, hasMain = false;
  const addCost = (currency: string, amount: number, estimated: boolean) => {
    const total = amounts.get(currency) ?? { currency, amount: 0, estimated: false };
    total.amount += amount;
    total.estimated ||= estimated;
    amounts.set(currency, total);
  };
  for (const row of rows) {
    if (row.conversationId !== turn.conversationId || row.turnId !== turn.id) continue;
    const item = step(row, turn);
    steps.add(item);
    recordedSteps++;
    hasMain ||= item.stage === 'main';
    for (const key of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) tokens[key] += item[key] ?? 0;
    if (item.llmMs === null) missingLlm++; else llmMs += item.llmMs;
    if (item.toolMs === null) missingTool++; else toolMs += item.toolMs;
    if (item.cost) addCost(item.cost.currency, item.cost.amount, item.cost.source === 'catalog'); else unpricedSteps++;
  }
  const legacy = turn.legacy;
  const legacyCost = numeric(legacy?.costUSD);
  if (legacy) {
    for (const key of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) tokens[key] += legacy[key];
    if (legacyCost !== null && legacyCost > 0) addCost('USD', legacyCost, false);
  }
  const unpricedLegacyTurns = legacy && (legacyCost === null || legacyCost === 0) ? 1 : 0;
  return {
    steps: steps.view(), recordedSteps, mainUsageAvailable: hasMain || legacy !== null,
    totals: recordedSteps || legacy ? { ...tokens, totalTokens: tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output,
      llmMs: !legacy && hasMain && !missingLlm ? llmMs : null, toolMs: !legacy && hasMain && !missingTool ? toolMs : null,
      costs: [...amounts.values()].sort((a, b) => a.currency.localeCompare(b.currency)), unpricedSteps, unpricedLegacyTurns } : null,
    provenance: { measured: recordedSteps ? 'usage_steps' as const : null, legacy: legacy ? 'turn_store_usage' as const : null },
  };
}

/** Shared M4/M5 projection. Pass committed events in increasing sequence and steps in ledger order. */
export function projectWhy(turn: TurnFacts, readEvents: (visit: (row: JournalEvent) => void) => void,
  steps: Iterable<WhyStep>, launch?: LaunchEvidence) {
  const routes = recent<ReturnType<typeof route>>();
  const dispatches = recent<ReturnType<typeof dispatch>>();
  const injections = recent<ReturnType<typeof injection>>();
  const expertRoutes = recent<ExpertRouteEntry>();
  // D3: one entry per steer id, updated in place as later events describe the same steer (submitted -> delivered).
  const steers = recent<ReturnType<typeof steer>>();
  const bySteer = new Map<string, ReturnType<typeof steer>>();
  const voidedApprovals = recent<ReturnType<typeof voidedApproval>>();
  const evidence: {
    projectRules: ReturnType<typeof injection> | null;
    resultEvent: EventRef | null;
    launchRef: EventRef | null;
    recordedLaunch?: { event: EventRef; trigger: 'manual' | 'cron' | 'bot' | 'automation'; runId: string | null; ruleVersion?: number };
  } = { projectRules: null, resultEvent: null, launchRef: null };
  const status = code(turn.status, 'running', 'done', 'error', 'aborted', 'incomplete');
  const launchClaim = launch?.event.visibility === 'session' && launch.event.session_id === turn.conversationId
    && launch.conversationId === turn.conversationId && launch.turnId === turn.id && (launch.runId === null || id(launch.runId)) ? ref(launch.event) : null;
  readEvents(row => {
    if (row.visibility !== 'session' || row.session_id !== turn.conversationId || row.payload.turnId !== turn.id) return;
    const event = ref(row);
    if (!event) return;
    if (launchClaim?.eventId === event.eventId && launchClaim.seq === event.seq) evidence.launchRef = event;
    const p = row.payload;
    if (row.type === 'turn_launched' && row.agent_id === 'main' && !evidence.recordedLaunch) {
      const trigger = code(p.triggerKind, 'manual', 'cron', 'bot');
      const runId = trigger === 'cron' ? id(p.runId) : null;
      if (trigger && (trigger !== 'cron' || runId)) evidence.recordedLaunch = { event, trigger, runId };
      const revision = ruleVersion(p.ruleVersion);
      if (p.triggerKind === 'automation' && turn.originKind === 'automation' && typeof revision === 'number'
        && typeof p.runId === 'string' && /^[a-f0-9]{64}$/.test(p.runId)) {
        evidence.recordedLaunch = { event, trigger: 'automation', runId: p.runId, ruleVersion: revision };
      }
    }
    if (row.type === 'turn') evidence.resultEvent = p.status === status ? event : null;
    if (row.type === 'model_routed') routes.add(route(p, row.agent_id, event));
    if (row.type === 'steer_submitted' || row.type === 'steer_delivered' || row.type === 'steer_acknowledged'
      || row.type === 'steer_preempt_started' || row.type === 'steer_preempt_ended') {
      const entry = steer(p, event);
      if (entry.steerId) {
        const seen = bySteer.get(entry.steerId);
        if (seen) {
          // A later event for the same steer describes its newest state; keep the first journal ref.
          if (entry.mode) seen.mode = entry.mode;
          if (entry.while) seen.while = entry.while;
          if (entry.wastedTokensEstimate !== null) seen.wastedTokensEstimate = entry.wastedTokensEstimate;
          if (entry.preservedToolResults !== null) seen.preservedToolResults = entry.preservedToolResults;
        } else { bySteer.set(entry.steerId, entry); steers.add(entry); }
      }
    }
    if (row.type === 'steer_approval_voided') {
      const entry = voidedApproval(p, event);
      if (entry.steerId) voidedApprovals.add(entry);
    }
    if (row.type === 'supervisor_run' && p.operation === 'dispatch' && isTurnId(p.runId)) dispatches.add(dispatch(p, p.runId, event));
    if ((row.type as string) === EXPERT_ROUTED) expertRoutes.add(expertRoute(p, row.agent_id, event));
    if (row.type === 'injection') {
      const receipt = injection(p, row.agent_id, event);
      injections.add(receipt);
      if (receipt.source === 'rules' && receipt.agentId === 'main') evidence.projectRules = receipt;
    }
  });
  const startedAt = at(turn.startedAt), endedAt = at(turn.endedAt);
  const elapsedMs = status && status !== 'running' && startedAt && endedAt ? numeric(Date.parse(endedAt) - Date.parse(startedAt)) : null;

  const { projectRules, resultEvent, launchRef, recordedLaunch } = evidence;
  const launchRecord = launchRef && launch ? {
    runId: launch.runId, trigger: code(launch.triggerKind, 'manual', 'cron', 'bot', 'automation'), event: launchRef,
  } : recordedLaunch;
  return { schemaVersion: 1 as const, turnId: turn.id, conversationId: turn.conversationId,
    launch: { sessionOrigin: code(turn.originKind, 'user', 'cron', 'bot', 'automation'), runId: launchRecord?.runId ?? null,
      trigger: launchRecord?.trigger ?? null, ruleVersion: launchRef && launch ? ruleVersion(launch.ruleVersion) : recordedLaunch?.ruleVersion ?? null,
      event: launchRecord?.event ?? null },
    projectRules, dispatches: dispatches.view(), routes: routes.view(), injections: injections.view(),
    steers: steers.view(), voidedApprovals: voidedApprovals.view(),
    expertRoutes: expertRoutes.view(),
    usage: usageFor(turn, steps),
    result: { status, startedAt, endedAt, elapsedMs, provenance: { store: 'turn_store' as const, journal: resultEvent } },
  };
}

export type WhyTurn = ReturnType<typeof projectWhy>;
