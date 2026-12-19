/**
 * Phase A / B3: one InputRouter that classifies every input by what the session is doing right now.
 *
 * Red before Phase A lands, green after. Nothing here may be weakened or skipped.
 *
 * Today there is no router: `InputRouter` / `inputRouter` / `input-router` are ABSENT across the whole
 * repository. Routing is spread over `steerWhile()` (engine.ts:345-352, six classifications), `deliver()`
 * (engine.ts:2117-2190, four branches), `queueTurn()` (engine.ts:2320), `queueDuringCompaction()`
 * (engine.ts:2279) and the steer queue itself.
 *
 * The four target states are idle / running / awaiting approval / awaiting answer. The fourth did not
 * exist on the chat side when this file was written (B3-06 then pinned `answerStateProducers()` to `[]`);
 * Phase C2 landed `ask_user`, so B3-06 now pins that the state has a real producer. The placeholder
 * assertion was tightened, not relaxed: an empty list would again make `awaiting_answer` unreachable.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

/** What the session is doing when an input arrives. */
export type SessionState = 'idle' | 'running' | 'awaiting_approval' | 'awaiting_answer';

/** Where the input is routed. */
export type Route = 'start_turn' | 'steer' | 'follow_up' | 'queue' | 'answer' | 'reject';

type RouterInput = {
  state: SessionState;
  /** The operator asked to interrupt rather than append. */
  interrupt?: boolean;
  /** The operator asked to queue behind the current turn. */
  queue?: boolean;
};

type RouteDecision = {
  route: Route;
  /** Why this route was chosen, so the UI can explain it. */
  reason: string;
};

async function load(): Promise<Record<string, unknown>> {
  return await import('../../src/chat/input-router.ts') as Record<string, unknown>;
}

test('B3-01 src/chat/input-router.ts exists and exports routeInput', async () => {
  const mod = await load();
  const route = mod.routeInput as ((input: RouterInput) => RouteDecision) | undefined;
  assert.equal(typeof route, 'function', 'input-router.ts must export routeInput');
});

test('B3-02 an idle session starts a turn', async () => {
  const { routeInput } = await load() as { routeInput: (i: RouterInput) => RouteDecision };
  const d = routeInput({ state: 'idle' });
  assert.equal(d.route, 'start_turn');
  assert.ok(d.reason.length > 0, 'every decision must carry a reason');
});

test('B3-03 a running session steers by default and queues on request', async () => {
  const { routeInput } = await load() as { routeInput: (i: RouterInput) => RouteDecision };
  assert.equal(routeInput({ state: 'running' }).route, 'steer');
  assert.equal(routeInput({ state: 'running', queue: true }).route, 'queue');
});

test('B3-04 a running session follows up when the operator appends instead of interrupting', async () => {
  const { routeInput } = await load() as { routeInput: (i: RouterInput) => RouteDecision };
  assert.equal(routeInput({ state: 'running', interrupt: false }).route, 'follow_up');
});

test('B3-05 an awaiting-approval session queues rather than silently replacing the approval', async () => {
  const { routeInput } = await load() as { routeInput: (i: RouterInput) => RouteDecision };
  // Sending text while an approval is pending must not cancel the approval and must not start a second
  // turn; the input waits behind the decision.
  const d = routeInput({ state: 'awaiting_approval' });
  assert.equal(d.route, 'queue');
  assert.match(d.reason, /审批|approval/i);
});

test('B3-06 awaiting_answer is routed to answer, and the state has a real producer (C2 ask_user)', async () => {
  const { routeInput } = await load() as { routeInput: (i: RouterInput) => RouteDecision };
  const mod = await load();
  const d = routeInput({ state: 'awaiting_answer' });
  assert.equal(d.route, 'answer', 'an answer must be delivered as an answer, not as a new turn');
  // The state must not be fabricated: only code that can actually put a session into awaiting_answer may be
  // named here. C2 landed `ask_user` (src/chat/ask-user.ts); an empty list would make the state unreachable again.
  const producers = mod.answerStateProducers as (() => string[]) | undefined;
  assert.equal(typeof producers, 'function', 'input-router.ts must export answerStateProducers');
  if (!producers) throw new Error('input-router.ts must export answerStateProducers');
  const named = producers();
  assert.ok(named.includes('ask_user'), `answerStateProducers() must name ask_user: ${JSON.stringify(named)}`);
  for (const name of named) {
    assert.equal(typeof name, 'string');
    assert.ok(name.length > 0, 'a producer name must be non-empty');
  }
});

test('B3-07 every state maps to exactly one route, and none of them is reject by default', async () => {
  const { routeInput } = await load() as { routeInput: (i: RouterInput) => RouteDecision };
  const states: SessionState[] = ['idle', 'running', 'awaiting_approval', 'awaiting_answer'];
  for (const state of states) {
    const d = routeInput({ state });
    assert.notEqual(d.route, 'reject', `${state} must not reject an ordinary message`);
    assert.equal(typeof d.reason, 'string');
    assert.ok(d.reason.length > 0, `${state} must explain its route`);
  }
});
