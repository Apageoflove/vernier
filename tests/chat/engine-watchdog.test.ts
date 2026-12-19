/**
 * Phase A / B2: the idle watchdog must not fire while the turn is legitimately waiting on the operator.
 *
 * Red before Phase A lands, green after. Nothing here may be weakened or skipped.
 *
 * Today `arm()` (engine.ts:636-645) suspends the watchdog for exactly three conditions:
 * `pendingApprovals > 0`, `turn.status !== 'running'`, and `activeTools > 0`. `engine-retry.ts:62`
 * additionally lifts `activeTools` during a retry countdown (S3 T11 depends on that).
 *
 * Two waits are NOT covered and will therefore trip the watchdog and kill a healthy turn:
 *   - waiting for a steer to be delivered: `deliverSteer()` / `preempt()` run with the watchdog still
 *     armed, and nothing marks the run as waiting;
 *   - waiting for the operator to answer a question. There was no structured ask mechanism when this file
 *     was written (whole-repo `ask_user` / `awaiting_answer` were ABSENT), so C2 had to land before that wait
 *     existed; this file asserted the predicate already accounted for it so the wait was covered the moment
 *     it did. Phase C2 landed `ask_user`; the live wiring (open question outlasts the idle budget without a
 *     watchdog error) is asserted by C2-09 in tests/chat/ask-user.test.ts.
 *
 * The predicate is asserted directly so the behaviour is pinned without waiting idleMs in a test.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

type WatchdogState = {
  pendingApprovals?: number;
  turnStatus?: string;
  activeTools?: number;
  /** Waiting for a queued steer to reach the session (preempt + deliverSteer). */
  deliveringSteer?: boolean;
  /** Waiting for the operator to answer a structured question (C2 `ask_user`). */
  awaitingAnswer?: boolean;
  retrying?: boolean;
};

async function load(): Promise<Record<string, unknown>> {
  return await import('../../src/chat/engine.ts') as Record<string, unknown>;
}

test('B2-01 engine.ts exports shouldSuspendWatchdog as a pure predicate', async () => {
  const mod = await load();
  const suspend = mod.shouldSuspendWatchdog as ((state: WatchdogState) => boolean) | undefined;
  assert.equal(typeof suspend, 'function', 'engine.ts must export shouldSuspendWatchdog');
});

test('B2-02 a pending approval still suspends the watchdog', async () => {
  const { shouldSuspendWatchdog } = await load() as { shouldSuspendWatchdog: (s: WatchdogState) => boolean };
  assert.equal(shouldSuspendWatchdog({ pendingApprovals: 1, turnStatus: 'running', activeTools: 0 }), true);
});

test('B2-03 a running tool still suspends the watchdog', async () => {
  const { shouldSuspendWatchdog } = await load() as { shouldSuspendWatchdog: (s: WatchdogState) => boolean };
  assert.equal(shouldSuspendWatchdog({ pendingApprovals: 0, turnStatus: 'running', activeTools: 1 }), true);
});

test('B2-04 waiting for a steer to be delivered suspends the watchdog', async () => {
  const { shouldSuspendWatchdog } = await load() as { shouldSuspendWatchdog: (s: WatchdogState) => boolean };
  // This is the uncovered case: nothing else is pending, the model is simply not generating because the
  // turn is being redirected. Killing it here would abort a healthy turn.
  assert.equal(shouldSuspendWatchdog({ pendingApprovals: 0, turnStatus: 'running', activeTools: 0, deliveringSteer: true }), true,
    'a steer being delivered is not model silence');
});

test('B2-05 waiting for the operator to answer suspends the watchdog', async () => {
  const { shouldSuspendWatchdog } = await load() as { shouldSuspendWatchdog: (s: WatchdogState) => boolean };
  assert.equal(shouldSuspendWatchdog({ pendingApprovals: 0, turnStatus: 'running', activeTools: 0, awaitingAnswer: true }), true,
    'waiting for the operator to answer is not model silence');
});

test('B2-06 a retry backoff suspends the watchdog', async () => {
  const { shouldSuspendWatchdog } = await load() as { shouldSuspendWatchdog: (s: WatchdogState) => boolean };
  assert.equal(shouldSuspendWatchdog({ pendingApprovals: 0, turnStatus: 'running', activeTools: 0, retrying: true }), true);
});

test('B2-07 genuine model silence does NOT suspend the watchdog', async () => {
  const { shouldSuspendWatchdog } = await load() as { shouldSuspendWatchdog: (s: WatchdogState) => boolean };
  // The guard against over-suspension: if everything returned true the watchdog would never fire and a
  // hung model would hang the session forever.
  assert.equal(shouldSuspendWatchdog({ pendingApprovals: 0, turnStatus: 'running', activeTools: 0 }), false,
    'a running turn with nothing pending must still be watchable');
});

test('B2-08 a turn that is not running does not arm the watchdog at all', async () => {
  const { shouldSuspendWatchdog } = await load() as { shouldSuspendWatchdog: (s: WatchdogState) => boolean };
  for (const turnStatus of ['done', 'error', 'aborted', 'incomplete']) {
    assert.equal(shouldSuspendWatchdog({ pendingApprovals: 0, turnStatus, activeTools: 0 }), true, turnStatus);
  }
});
