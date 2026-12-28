import { kernelFor } from './native-kernel.ts';

/**
 * C5: the 50% handoff nudge.
 *
 * A turn that ends at or above HANDOFF_AT of the context window marks the conversation; the next turn's
 * before_agent_start delivers the nudge once and clears the mark. The mark is also cleared when a
 * compaction succeeds, because the context is no longer near the limit.
 */
export const HANDOFF_AT = 0.5;
/** After a nudge is delivered, the context must grow by this share of the window before it nudges again. */
export const HANDOFF_REARM_STEP = 0.25;

export function HANDOFF_STATE_KEY(conversationId: string): string { return `chat:handoff-due:${conversationId}`; }

/** The last reading a nudge was delivered for; kept so the next nudge waits for real growth. */
export function HANDOFF_LAST_KEY(conversationId: string): string { return `chat:handoff-last:${conversationId}`; }

/** What is stored at the state key: the reading that armed the nudge, so the prompt can quote it. */
export type HandoffMark = {contextTokens: number; contextWindow: number};

/**
 * Decide whether a finished turn arms the nudge. Armed when at or above HANDOFF_AT, unless a nudge was already
 * delivered for this level: then only when the context has grown by HANDOFF_REARM_STEP since. A compaction
 * clears the last-delivered reading, so the next crossing nudges afresh.
 */
export function decideHandoff(usage: {contextTokens: number | null; contextWindow: number | null} | undefined,
  lastDelivered: HandoffMark | null | undefined): HandoffMark | null {
  if (!usage) return null;
  const {contextTokens, contextWindow} = usage;
  const native=kernelFor('context');
  if (native && typeof contextTokens==='number' && typeof contextWindow==='number') {
    return native.handoffDue(contextTokens,contextWindow,lastDelivered?.contextTokens,lastDelivered?.contextWindow)
      ? {contextTokens,contextWindow} : null;
  }
  if (contextTokens === null || contextWindow === null || !(contextWindow > 0) || !(contextTokens >= 0)) return null;
  if (contextTokens / contextWindow < HANDOFF_AT) return null;
  if (lastDelivered && lastDelivered.contextWindow === contextWindow
    && contextTokens - lastDelivered.contextTokens < HANDOFF_REARM_STEP * contextWindow) return null;
  return {contextTokens, contextWindow};
}

/** The hidden message the next turn receives. `percent` is how full the context was when the mark was set. */
export function handoffPrompt(contextTokens: number, contextWindow: number): string {
  const percent = Math.round((contextTokens / contextWindow) * 100);
  return [
    `【上下文已过半：${percent}%】本会话的上下文已用到 ${percent}%，接近压缩阈值。为防压缩或溢出丢失工作状态，请先用 todo_write 或一段简短文字写一份交接单，再继续当前任务。`,
    '交接单必须包含五项：目标（本轮要达成什么）、已完成（有证据的）、未完成、关键文件（路径与作用）、下一步（第一条可执行动作）。',
    '写完交接单后继续执行，不必等待确认。',
  ].join('\n');
}
