/**
 * Phase A / B3: one place that decides where an input goes, given what the session is doing right now.
 *
 * Before this existed there was no router at all — `InputRouter` / `inputRouter` / `input-router` were
 * ABSENT across the whole repository. Routing was spread over `steerWhile()` (engine.ts:345-352, six
 * classifications), `deliver()` (engine.ts:2117-2190, four branches), `queueTurn()` (engine.ts:2320),
 * `queueDuringCompaction()` (engine.ts:2279) and the steer queue, so "what happens if I send this now"
 * had no single answer.
 *
 * The four session states are idle / running / awaiting approval / awaiting answer. The last one does not
 * exist on the chat side yet — the structured ask mechanism lands with C2 — so `answerStateProducers()`
 * reports honestly that nothing can produce it today, rather than fabricating a state that would make the
 * router look complete while the engine could never enter it.
 */

/** What the session is doing when an input arrives. */
import { intentChange } from './intent-revision.ts';

export type SessionState = 'idle' | 'running' | 'awaiting_approval' | 'awaiting_answer';

/** Where the input is routed. */
export type Route = 'start_turn' | 'steer' | 'follow_up' | 'queue' | 'answer' | 'reject';

export type RouterInput = {
  state: SessionState;
  text?: string;
  /** The operator asked to interrupt the current generation rather than append to it. */
  interrupt?: boolean;
  /** The operator asked to queue behind the current turn instead of redirecting it. */
  queue?: boolean;
};

export type RouteDecision = {
  route: Route;
  /** Why this route was chosen, so the UI can explain it instead of silently dropping the message. */
  reason: string;
};

/**
 * Decide where an input goes. Pure, so the decision can be asserted without an engine.
 *
 * `interrupt` defaults to true for a running session: that is the behaviour the composer ships (Enter
 * steers, Tab queues), so an unspecified intent redirects rather than appends.
 */
export function routeInput(input: RouterInput): RouteDecision {
  if (input.state!=='idle' && input.text && !input.queue && intentChange(input.text)!=='append') {
    return {route:'steer',reason:'当前用户更正优先，旧授权须重新核对'};
  }
  switch (input.state) {
    case 'idle':
      return { route: 'start_turn', reason: '会话空闲，开始新一轮' };
    case 'running':
      if (input.queue) return { route: 'queue', reason: '已按要求排队，等当前这一轮结束后再处理' };
      if (input.interrupt === false) return { route: 'follow_up', reason: '追加到当前这一轮，不打断正在生成的回答' };
      return { route: 'steer', reason: '打断正在生成的回答，按新指示继续' };
    case 'awaiting_approval':
      // Sending text must not cancel the pending approval and must not open a second turn; the input
      // waits behind the decision the operator still owes.
      return { route: 'queue', reason: '有待处理的审批，这条消息先排队，不会顶替审批' };
    case 'awaiting_answer':
      return { route: 'answer', reason: '这是对当前提问的回答，直接送达，不新开一轮' };
  }
}

/**
 * The chat-side code paths that can put a session into `awaiting_answer`.
 *
 * C2 landed `ask_user` (src/chat/ask-user.ts): its tool execution suspends until the operator's next message
 * is delivered as the answer, or the turn is aborted. Asserted by B3-06 and C2-01.
 */
export function answerStateProducers(): string[] {
  return ['ask_user'];
}
