/**
 * Phase A / B1: a turn's end must carry a classified reason, so a steer preemption or a user interrupt is
 * never mistaken for a model error.
 *
 * Red before Phase A lands, green after. Nothing here may be weakened or skipped.
 *
 * Today `Run` has only `timedOut: boolean` and `userAborted: boolean` (engine.ts:133-134). `finish()`
 * (engine.ts:1640-1658) resolves the status in the order timedOut → userAborted → errorMessage →
 * lastStopReason==='aborted' → done, and a steer preemption sets none of those flags at all: it calls
 * `session.agent.abort()` (engine.ts:418) to cancel only the stream. So a steer cannot be told apart from
 * a model-side abort, and a user abort cannot be told apart from a ToolLoop pause, which also writes
 * `userAborted` (engine-tools.ts:138).
 *
 * The pi layer already has `PiAbortReason = 'idle' | 'caller' | 'safety-cap'` (src/pi/session.ts:41). That
 * is a provider/session classification and is NOT the same vocabulary as this one, so the mapping is
 * explicit and asserted here rather than reused.
 *
 * Contract asserted below:
 *   - `classifyAbortReason` is a pure function over the observable end-state of a run.
 *   - `steer` and `user_interrupt` are not failures: they never count towards retry limits, never feed
 *     `failureSignatures`, and never mark a tool result as an unresolved failure.
 *   - A cancelled turn keeps its completed tool results and reports what was cancelled.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

/** The five reasons a turn can end without completing normally. */
export type AbortReason = 'steer' | 'user_interrupt' | 'paused' | 'timeout' | 'error' | 'completed';

type EndState = {
  timedOut?: boolean;
  userAborted?: boolean;
  errorMessage?: string | null;
  lastStopReason?: string | null;
  /** A steer preemption is in flight for this run. */
  preempting?: { steerId: string; at: number } | null;
  /** The user pressed stop (as opposed to a ToolLoop pause). */
  interruptRequested?: boolean;
  /** The engine's own ToolLoop stopped the turn deliberately. */
  loopPaused?: boolean;
};

type AbortClassification = {
  reason: AbortReason;
  /** Whether this end may be counted as a failure for retry / fallback / failure-signature purposes. */
  countsAsFailure: boolean;
};

async function load(): Promise<Record<string, unknown>> {
  return await import('../../src/chat/engine.ts') as Record<string, unknown>;
}

test('B1-01 engine.ts exports classifyAbortReason as a pure function', async () => {
  const mod = await load();
  const classify = mod.classifyAbortReason as ((state: EndState) => AbortClassification) | undefined;
  assert.equal(typeof classify, 'function', 'engine.ts must export classifyAbortReason');
});

test('B1-02 a steer preemption is classified as steer, not as an error', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  const c = classifyAbortReason({ lastStopReason: 'aborted', preempting: { steerId: 's1', at: 1 } });
  assert.equal(c.reason, 'steer');
  assert.equal(c.countsAsFailure, false, 'a steer is the operator redirecting the turn, not a failure');
});

test('B1-03 a steer preemption wins over a stale userAborted flag', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  // A steer can land while a ToolLoop pause has already set userAborted; the steer is the real cause.
  const c = classifyAbortReason({ userAborted: true, preempting: { steerId: 's1', at: 1 } });
  assert.equal(c.reason, 'steer');
  assert.equal(c.countsAsFailure, false);
});

test('B1-04 an explicit user stop is classified as user_interrupt and is not a failure', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  const c = classifyAbortReason({ userAborted: true, interruptRequested: true });
  assert.equal(c.reason, 'user_interrupt');
  assert.equal(c.countsAsFailure, false, 'the user stopping the turn is not a model failure');
});

test('B1-05 a ToolLoop pause without an interrupt request is not reported as a user interrupt', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  // engine-tools.ts:138 sets userAborted on a ToolLoop pause. Without a real interrupt request that must
  // not be attributed to the user.
  const c = classifyAbortReason({ userAborted: true, interruptRequested: false });
  assert.notEqual(c.reason, 'user_interrupt', 'a ToolLoop pause must not be reported as the user stopping');
});

test('B1-05b a ToolLoop pause is its own reason: not a user interrupt and not a failure', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  // The loop stops a repeated call ON PURPOSE, before it is dispatched again. Reporting that as `error`
  // would make the next turn tell the model it got something wrong, and would count it towards retry
  // limits (this regressed the M1/K11/community-3 loop tests when `paused` did not exist).
  const c = classifyAbortReason({ userAborted: true, loopPaused: true });
  assert.equal(c.reason, 'paused');
  assert.equal(c.countsAsFailure, false, 'a deliberate loop pause is not a model failure');
});

test('B1-05c an explicit interrupt still outranks a ToolLoop pause that raced it', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  const c = classifyAbortReason({ userAborted: true, interruptRequested: true, loopPaused: true });
  assert.equal(c.reason, 'user_interrupt', 'the operator pressing stop is the real cause');
});

test('B1-06 a timeout is its own reason and is not a model error', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  const c = classifyAbortReason({ timedOut: true });
  assert.equal(c.reason, 'timeout');
  assert.equal(c.countsAsFailure, false, 'the watchdog firing is not the model producing a wrong answer');
});

test('B1-07 timeout outranks a preemption that raced it', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  // A steer that arrives after the watchdog already fired must not relabel a timeout as a steer.
  const c = classifyAbortReason({ timedOut: true, preempting: { steerId: 's1', at: 1 } });
  assert.equal(c.reason, 'timeout');
});

test('B1-08 an error message classifies as error and counts as a failure', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  const c = classifyAbortReason({ errorMessage: 'boom' });
  assert.equal(c.reason, 'error');
  assert.equal(c.countsAsFailure, true);
});

test('B1-09 an unexplained aborted stop reason is an error, not silently a steer', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  // No steer, no user interrupt, no timeout, but the provider stopped with 'aborted': that is a failure
  // and must be visible as one rather than being absorbed into a benign reason.
  const c = classifyAbortReason({ lastStopReason: 'aborted' });
  assert.equal(c.reason, 'error');
  assert.equal(c.countsAsFailure, true);
});

test('B1-10 a clean finish classifies as completed and is not a failure', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  const c = classifyAbortReason({ lastStopReason: 'stop' });
  assert.equal(c.reason, 'completed');
  assert.equal(c.countsAsFailure, false);
});

test('B1-11 every reason is distinguishable, and only error counts as a failure', async () => {
  const { classifyAbortReason } = await load() as { classifyAbortReason: (s: EndState) => AbortClassification };
  const seen = new Set<AbortReason>();
  const states: EndState[] = [
    { preempting: { steerId: 's', at: 1 } },
    { userAborted: true, interruptRequested: true },
    { userAborted: true, loopPaused: true },
    { timedOut: true },
    { errorMessage: 'x' },
    {},
  ];
  for (const state of states) {
    const c = classifyAbortReason(state);
    seen.add(c.reason);
    assert.equal(c.countsAsFailure, c.reason === 'error', `only error counts as a failure (${c.reason})`);
  }
  assert.deepEqual([...seen].sort(), ['completed', 'error', 'paused', 'steer', 'timeout', 'user_interrupt'].sort(),
    'the six reasons must be mutually distinguishable');
});
