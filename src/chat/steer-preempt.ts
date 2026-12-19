/**
 * S2: preemption — a steer that arrives while the model is still streaming cancels that uncommitted
 * generation and re-requests immediately, instead of waiting for the answer to finish.
 *
 * Two facts about pi decide how this is built, both verified against the installed package:
 *
 *  1. `AgentSession.abort()` sets `_agentRunAbortRequested`, which ends the whole run: the session's
 *     `_startRun` loop stops and never issues another request. That is an interrupt, not a preemption.
 *  2. `AgentSession.agent.abort()` aborts only the active run's `AbortController`. pi's loop then sees
 *     `stopReason === 'aborted'`, emits `agent_end` and returns, while the session's loop calls
 *     `agent.continue()`, which drains the steering queue and issues the next request. That is exactly
 *     "cancel the stream, inject the steer, re-request".
 *
 * The second is what this module uses. It also has a hazard the plan names as invariant I2: a generation
 * cancelled while it was assembling a tool call leaves an assistant message carrying a `toolCall` with no
 * matching `toolResult`, and a request built from that history is rejected by the provider. `repairHistory`
 * closes every such gap with a synthetic "skipped" result before the next request goes out.
 *
 * Nothing here re-runs a completed tool or rolls back a committed result: only uncommitted output is lost.
 */

/** A tool call recorded on an assistant message, as pi stores it. */
type ToolCallPart = { type: 'toolCall'; id: string; name?: string };
/** One transcript entry, narrowed to the fields the legality check needs. */
/** The slice of a transcript message the I2 check reads. Exported so a reader can name what it hands in. */
export type TranscriptMessage = {
  role: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Tool-call ids an assistant message declares, in order. */
function toolCallsOf(message: TranscriptMessage): string[] {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return [];
  return message.content.flatMap((part) => {
    const row = isRecord(part) ? part : null;
    return row?.type === 'toolCall' && typeof row.id === 'string' ? [row.id] : [];
  });
}

/** Tool-call ids the transcript already answers, counting a repeated id once per result message. */
function toolResultsOf(messages: readonly TranscriptMessage[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const message of messages) {
    if (message.role !== 'toolResult' || typeof message.toolCallId !== 'string') continue;
    counts.set(message.toolCallId, (counts.get(message.toolCallId) ?? 0) + 1);
  }
  return counts;
}

export type HistoryProblem = {
  /** Tool calls declared by an assistant message with no result anywhere after it. */
  unpaired: string[];
  /** Tool calls answered more than once. */
  duplicated: string[];
  /** Results that answer no tool call. */
  orphaned: string[];
};

/**
 * I2: report every way the transcript breaks the "each tool call has exactly one result" rule.
 * Pure, so it can be asserted on directly as well as used before a request.
 */
export function validateHistory(messages: readonly TranscriptMessage[]): HistoryProblem {
  const declared = new Set<string>();
  for (const message of messages) for (const id of toolCallsOf(message)) declared.add(id);
  const results = toolResultsOf(messages);
  const unpaired: string[] = [];
  for (const id of declared) if (!results.has(id)) unpaired.push(id);
  const duplicated = [...results].filter(([, count]) => count > 1).map(([id]) => id);
  const orphaned = [...results.keys()].filter((id) => !declared.has(id));
  return { unpaired, duplicated, orphaned };
}

/** The synthetic result recorded for a tool call that never ran because a steer preempted it. */
function skippedResult(toolCallId: string, toolName: string | undefined, at: number): TranscriptMessage {
  return {
    role: 'toolResult',
    toolCallId,
    ...(toolName ? { toolName } : {}),
    content: [{ type: 'text', text: '未执行：用户在你生成这条工具调用时发来了新的指示，这条调用已被取消。请按新指示继续，不要重做已完成的工作。' }],
    isError: true,
    timestamp: at,
  };
}

export type RepairResult = {
  /** The transcript with every unpaired tool call answered. */
  messages: TranscriptMessage[];
  /** Ids that were answered with a synthetic skipped result. */
  repaired: string[];
};

/**
 * Close every unpaired tool call by appending a synthetic "skipped" result right after the assistant message
 * that declared it, so the request that follows is legal. A completed result is never touched, and nothing is
 * re-run: the repair only records that the call did not happen.
 *
 * `committed` lists ids already executed elsewhere (a tool result the sink saw finish). Those are never
 * re-declared as skipped, so a result that exists stays the single result for its call.
 */
export function repairHistory(messages: readonly TranscriptMessage[], committed: ReadonlySet<string> = new Set()): RepairResult {
  const results = toolResultsOf(messages);
  const repaired: string[] = [];
  const out: TranscriptMessage[] = [];
  for (const message of messages) {
    out.push(message);
    const missing = toolCallsOf(message).filter((id) => !results.has(id) && !committed.has(id));
    for (const id of missing) {
      const name = Array.isArray(message.content)
        ? message.content.flatMap((part) => { const row = isRecord(part) ? part : null; return row?.type === 'toolCall' && row.id === id && typeof row.name === 'string' ? [row.name] : []; })[0]
        : undefined;
      out.push(skippedResult(id, name, Date.now()));
      repaired.push(id);
    }
  }
  return { messages: out, repaired };
}

/** True when the transcript is legal as it stands (I2). */
export function historyIsLegal(messages: readonly TranscriptMessage[]): boolean {
  const { unpaired, duplicated, orphaned } = validateHistory(messages);
  return unpaired.length === 0 && duplicated.length === 0 && orphaned.length === 0;
}

export type PreemptDecision = { preempt: true } | { preempt: false; reason: string };

/**
 * Decide whether a steer that arrived now may preempt the generation.
 *
 * Preemption is only for an uncommitted generation: a stream in flight with no tool executing, no approval
 * pending, no compaction and no retry backoff. Everything else waits for its boundary, which is what the
 * delivery matrix in the plan asks for. A steer sent while a tool runs is delivered when the tool finishes,
 * so no completed work is ever thrown away.
 */
export function decidePreempt(state: {
  enabled: boolean;
  streaming: boolean;
  activeTools: number;
  pendingApprovals: number;
  compacting: boolean;
  retrying: boolean;
  alreadyPreempting: boolean;
}): PreemptDecision {
  if (!state.enabled) return { preempt: false, reason: '配置为边界投递（steer.preempt=boundary）' };
  if (state.alreadyPreempting) return { preempt: false, reason: '已有一次抢占正在进行' };
  if (state.pendingApprovals > 0) return { preempt: false, reason: '正在等待审批' };
  if (state.compacting) return { preempt: false, reason: '正在压缩上下文' };
  if (state.retrying) return { preempt: false, reason: '正在等待模型重试' };
  if (state.activeTools > 0) return { preempt: false, reason: '有工具正在执行' };
  if (!state.streaming) return { preempt: false, reason: '模型当前没有在生成' };
  return { preempt: true };
}
