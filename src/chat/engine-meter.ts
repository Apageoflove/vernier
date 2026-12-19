import type { AgentSession } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { knownWindow } from './usage.ts';
import type { AssistantLike } from './engine-stream.ts';
import type { ModelInfo, TurnUsage } from './types.ts';

export function emptyUsage(): TurnUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUSD: null, contextTokens: null, contextWindow: null };
}

export function addUsage(total: TurnUsage, usage: AssistantLike['usage']) {
  if (!usage) return;
  total.input += usage.input ?? 0;
  total.output += usage.output ?? 0;
  total.cacheRead += usage.cacheRead ?? 0;
  total.cacheWrite += usage.cacheWrite ?? 0;
  total.totalTokens += usage.totalTokens ?? ((usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0));
  const cost = usage.cost?.total;
  if (typeof cost === 'number' && cost > 0) total.costUSD = (total.costUSD ?? 0) + cost;
}

export function completeChildUsage(msg: Pick<AssistantLike, 'stopReason' | 'usage'>): msg is AssistantLike & { usage: NonNullable<AssistantLike['usage']> } {
  // Failed streams can retain input and partial output counters without a final provider total.
  const total = msg.usage?.totalTokens;
  return (msg.stopReason === 'stop' || msg.stopReason === 'length' || msg.stopReason === 'toolUse')
    && typeof total === 'number' && Number.isSafeInteger(total) && total > 0;
}

export function finalUsage(total: TurnUsage, session: Pick<AgentSession, 'getContextUsage'>, model: ModelInfo): TurnUsage {
  let context: { tokens: number | null; contextWindow: number } | undefined;
  try { context = session.getContextUsage(); } catch { context = undefined; }
  return { ...total, contextTokens: context?.tokens ?? null, contextWindow: knownWindow(model) };
}

export function assistantText(message: AssistantLike): string {
  return (message.content ?? []).filter((p) => p.type === 'text').map((p) => p.text ?? '').join('');
}
