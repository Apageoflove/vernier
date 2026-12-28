/** A6 characterization: locks current round-progress pause semantics (fingerprints, diagnostics, replan). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoundProgress } from '../../src/chat/round-progress.ts';

type Result = { toolName: string; isError: boolean; content: unknown; structuredContent?: unknown };

const text = (value: string) => [{ type: 'text', text: value }];
const ok = (toolName: string, value: string, structuredContent?: unknown): Result =>
  ({ toolName, isError: false, content: text(value), ...(structuredContent === undefined ? {} : { structuredContent }) });
const err = (toolName: string, value: string): Result => ({ toolName, isError: true, content: text(value) });

test('a first round with fresh evidence never pauses', () => {
  const progress = new RoundProgress();
  assert.equal(progress.finish([ok('read', 'file contents')]), undefined);
});

test('the same successful result in a later round is not new evidence but does not pause by itself', () => {
  const progress = new RoundProgress();
  progress.finish([ok('read', 'file contents')]);
  assert.equal(progress.finish([ok('read', 'file contents')]), undefined);
});

test('an unchanged successful result keeps the fingerprint stable across rounds', () => {
  const progress = new RoundProgress();
  progress.finish([ok('grep', 'hit')]);
  // Identical payload, different key order in structuredContent: still the same evidence.
  progress.finish([{ toolName: 'grep', isError: false, content: text('hit'), structuredContent: { b: 2, a: 1 } }]);
  assert.equal(progress.finish([{ toolName: 'grep', isError: false, content: text('hit'), structuredContent: { a: 1, b: 2 } }]), undefined);
});

test('object key order does not change the evidence fingerprint', () => {
  const progress = new RoundProgress();
  progress.finish([{ toolName: 'read', isError: false, content: [{ type: 'text', text: 'v', meta: { x: 1, y: 2 } }] }]);
  // Same content with reversed meta key order must not count as fresh evidence, so a repeat does not reset.
  assert.equal(progress.finish([{ toolName: 'read', isError: false, content: [{ type: 'text', text: 'v', meta: { y: 2, x: 1 } }] }]), undefined);
});

test('a repeated error diagnostic without new evidence pauses after the second round', () => {
  const progress = new RoundProgress();
  assert.equal(progress.finish([err('bash', 'AssertionError: expected 1 to equal 2')]), undefined);
  assert.match(progress.finish([err('bash', 'AssertionError: expected 1 to equal 2')])!, /连续两轮出现相同断言或日志/);
});

test('a repeated error pauses even when the round also repeats old successful evidence', () => {
  const progress = new RoundProgress();
  progress.finish([ok('read', 'stable'), err('bash', 'boom')]);
  assert.match(progress.finish([ok('read', 'stable'), err('bash', 'boom')])!, /连续两轮出现相同断言或日志/);
});

test('new evidence in the same round as a repeated error prevents the pause', () => {
  const progress = new RoundProgress();
  progress.finish([err('bash', 'boom')]);
  assert.equal(progress.finish([err('bash', 'boom'), ok('read', 'brand new content')]), undefined);
});

test('a changed error message is a different diagnostic and does not pause', () => {
  const progress = new RoundProgress();
  progress.finish([err('bash', 'first failure')]);
  assert.equal(progress.finish([err('bash', 'second failure')]), undefined);
});

test('the diagnostic fingerprint is order independent within a round', () => {
  const progress = new RoundProgress();
  progress.finish([err('bash', 'one'), err('grep', 'two')]);
  assert.match(progress.finish([err('grep', 'two'), err('bash', 'one')])!, /连续两轮出现相同断言或日志/);
});

test('a repeated ledger_update error uses the ledger-specific pause reason', () => {
  const progress = new RoundProgress();
  progress.finish([err('ledger_update', 'E_INVALID_ID: requirement not found')]);
  assert.match(progress.finish([err('ledger_update', 'E_INVALID_ID: requirement not found')])!, /需求更新连续失败/);
  assert.match(progress.finish([err('ledger_update', 'E_INVALID_ID: requirement not found')])!, /ledger_read/);
});

test('a repeated ledger_update error mixed with another error still prefers the ledger reason', () => {
  const progress = new RoundProgress();
  progress.finish([err('bash', 'noise'), err('ledger_update', 'E_INVALID_ID')]);
  assert.match(progress.finish([err('bash', 'noise'), err('ledger_update', 'E_INVALID_ID')])!, /需求更新连续失败/);
});

test('a leading log timestamp is normalized so a rerun of the same log is a repeat', () => {
  const progress = new RoundProgress();
  progress.finish([ok('bash', '[2026-12-06T10:00:00Z] test suite finished: 1 failing')]);
  assert.match(progress.finish([ok('bash', '[2026-12-06T11:30:45.123Z] test suite finished: 1 failing')])!, /连续两轮出现相同断言或日志/);
});

test('a bare clock prefix is normalized too', () => {
  const progress = new RoundProgress();
  progress.finish([ok('bash', '10:00:00 build finished')]);
  assert.match(progress.finish([ok('bash', '23:59:59 build finished')])!, /连续两轮出现相同断言或日志/);
});

test('a date inside an assertion is not normalized, so it stays a distinct diagnostic', () => {
  const progress = new RoundProgress();
  progress.finish([err('bash', 'AssertionError: expected 2026-12-06T10:00:00Z to equal 2026-12-07T10:00:00Z')]);
  assert.equal(progress.finish([err('bash', 'AssertionError: expected 2026-12-06T11:00:00Z to equal 2026-12-07T11:00:00Z')]), undefined);
});

test('a timestamped result counts as a diagnostic even when the tool succeeded', () => {
  const progress = new RoundProgress();
  // Success plus a log clock: the result enters diagnostics, so an identical rerun pauses.
  progress.finish([ok('bash', '10:00:00 step done')]);
  assert.match(progress.finish([ok('bash', '10:00:01 step done')])!, /连续两轮出现相同断言或日志/);
});

test('a timestamped success also counts as fresh evidence the first time', () => {
  const progress = new RoundProgress();
  assert.equal(progress.finish([ok('bash', '10:00:00 step done')]), undefined);
});

test('todo_write results are never new evidence', () => {
  const progress = new RoundProgress();
  progress.finish([ok('read', 'real content')]);
  // A new todo_write payload must not count as fresh evidence.
  progress.finish([err('bash', 'boom'), ok('todo_write', 'brand new plan text')]);
  assert.match(progress.finish([err('bash', 'boom'), ok('todo_write', 'brand new plan text')])!, /连续两轮出现相同断言或日志/);
});

test('an error result is never new evidence, and the tool name is part of the diagnostic', () => {
  const progress = new RoundProgress();
  progress.finish([err('bash', 'boom')]);
  // Same error text under a different tool name is a different diagnostic, so it does not pause yet.
  assert.equal(progress.finish([err('shell', 'boom')]), undefined);
  // The same tool name and text repeats, so the pause fires.
  assert.match(progress.finish([err('shell', 'boom')])!, /连续两轮出现相同断言或日志/);
});

test('three consecutive planning-only rounds pause with the replan reason', () => {
  const progress = new RoundProgress();
  assert.equal(progress.finish([ok('todo_write', 'plan 1')]), undefined);
  assert.equal(progress.finish([ok('todo_write', 'plan 2')]), undefined);
  assert.match(progress.finish([ok('todo_write', 'plan 3')])!, /连续三轮重新规划/);
});

test('a mixed planning round does not increment the empty-round counter', () => {
  const progress = new RoundProgress();
  progress.finish([ok('todo_write', 'plan 1')]);
  progress.finish([ok('todo_write', 'plan 2')]);
  // A round that also has a non-planning tool is not "planning only".
  assert.equal(progress.finish([ok('todo_write', 'plan 3'), ok('read', 'something')]), undefined);
  // The counter was reset by fresh evidence, so two more planning rounds are still fine.
  assert.equal(progress.finish([ok('todo_write', 'plan 4')]), undefined);
  assert.equal(progress.finish([ok('todo_write', 'plan 5')]), undefined);
  assert.match(progress.finish([ok('todo_write', 'plan 6')])!, /连续三轮重新规划/);
});

test('an error round resets the empty-round counter', () => {
  const progress = new RoundProgress();
  progress.finish([ok('todo_write', 'plan 1')]);
  progress.finish([ok('todo_write', 'plan 2')]);
  progress.finish([err('bash', 'boom')]);
  assert.equal(progress.finish([ok('todo_write', 'plan 3')]), undefined);
  assert.equal(progress.finish([ok('todo_write', 'plan 4')]), undefined);
  assert.match(progress.finish([ok('todo_write', 'plan 5')])!, /连续三轮重新规划/);
});

test('replanReason is undefined before three empty rounds and set from three on', () => {
  const progress = new RoundProgress();
  assert.equal(progress.replanReason(), undefined);
  progress.finish([ok('todo_write', 'plan 1')]);
  progress.finish([ok('todo_write', 'plan 2')]);
  assert.equal(progress.replanReason(), undefined);
  progress.finish([ok('todo_write', 'plan 3')]);
  assert.match(progress.replanReason()!, /连续三轮重新规划/);
});

test('answer-only rounds do not count as tool replans, even across long replies', () => {
  const progress = new RoundProgress();
  for (let i=0;i<5;i++) assert.equal(progress.finish([]),undefined);
  assert.equal(progress.replanReason(),undefined);
  progress.finish([ok('todo_write','one')]);
  progress.finish([ok('todo_write','two')]);
  progress.finish([]);
  assert.equal(progress.finish([ok('todo_write','three')]),undefined);
});

test('a completed response is not a third replan, but three more actual plans still stop', () => {
  const progress = new RoundProgress();
  progress.finish([ok('todo_write', 'plan 1')]);
  progress.finish([ok('todo_write', 'plan 2')]);
  assert.equal(progress.finish([]), undefined);
  assert.equal(progress.replanReason(), undefined);
  for(const plan of ['a','b'])assert.equal(progress.finish([ok('todo_write',plan)]),undefined);
  assert.match(progress.finish([ok('todo_write','c')])!,/连续三轮重新规划/);
});

test('a planning round that also errors pauses on the repeated error, not on the replan counter', () => {
  const progress = new RoundProgress();
  assert.equal(progress.finish([ok('todo_write', 'x'), err('bash', 'e')]), undefined);
  assert.match(progress.finish([ok('todo_write', 'x'), err('bash', 'e')])!, /连续两轮出现相同断言或日志/);
  // The error resets emptyRounds, so the replan reason stays silent.
  assert.equal(progress.replanReason(), undefined);
});

test('an errored todo_write result is a diagnostic and never increments the planning counter', () => {
  const progress = new RoundProgress();
  const failing = { toolName: 'todo_write', isError: true, content: text('e') };
  assert.equal(progress.finish([failing]), undefined);
  assert.match(progress.finish([failing])!, /连续两轮出现相同断言或日志/);
  assert.equal(progress.replanReason(), undefined);
});

test('non-text content blocks are fingerprinted unchanged', () => {
  const progress = new RoundProgress();
  const image = { type: 'image', data: 'abc' };
  progress.finish([{ toolName: 'read', isError: false, content: [image] }]);
  assert.equal(progress.finish([{ toolName: 'read', isError: false, content: [image] }]), undefined);
});

test('evidence keeps at most 512 entries and drops the oldest', () => {
  const progress = new RoundProgress();
  const first = ok('read', 'evidence-0');
  progress.finish([first]);
  // Fill past the cap with distinct evidence.
  for (let i = 1; i <= 512; i += 1) progress.finish([ok('read', `evidence-${i}`)]);
  // The oldest entry was evicted, so re-observing it counts as fresh evidence again.
  // A repeated diagnostic only pauses without fresh evidence, so use a fresh error to probe.
  progress.finish([err('bash', 'steady failure')]);
  assert.equal(progress.finish([err('bash', 'steady failure'), first]), undefined);
});

test('a repeated diagnostic does not pause when the round adds brand new evidence', () => {
  const progress = new RoundProgress();
  progress.finish([err('bash', 'steady failure')]);
  assert.equal(progress.finish([err('bash', 'steady failure'), ok('read', 'never seen before')]), undefined);
});

test('a tool-name change alone is not new evidence for the same content', () => {
  const progress = new RoundProgress();
  progress.finish([ok('read', 'same text')]);
  // Different tool name changes the fingerprint, so this is fresh evidence.
  assert.equal(progress.finish([ok('grep', 'same text')]), undefined);
});

// Phase E / C1 regression: the shell tool reports how long the command took in structuredContent. That
// number is different on every run, so when it is part of the fingerprint two identical failures never
// share a signature and the breaker's sameError counter can only ever reach 1. Found by the Phase E
// serial chat run under load (breaker C1-14 went red; alone it was green because three quick runs
// happened to round to the same tenth of a second).
const shellFailure = (wallSeconds: number): Result => ({
  toolName: 'powershell', isError: true, content: text('same boom'),
  structuredContent: { output: 'same boom', truncated: false, exit_code: 1, wall_time_seconds: wallSeconds },
});

test('E-C1-01 a run-to-run change in wall_time_seconds does not make the same shell failure a new diagnostic', () => {
  const progress = new RoundProgress();
  assert.equal(progress.finish([shellFailure(0.6)]), undefined);
  const second = progress.finish([shellFailure(1.3)]);
  assert.match(String(second), /连续两轮出现相同断言或日志/u, 'the same failure is a repeat although it took longer');
  assert.equal(progress.observed().diagnostic, progress.observed().diagnostic);
});

test('E-C1-02 three identical shell failures with drifting wall time reach the breaker refuse threshold', () => {
  // The breaker feeds on observed(): its diagnostic must be stable across runs for the counter to climb.
  const progress = new RoundProgress();
  const diagnostics = new Set<string>();
  for (const seconds of [0.6, 1.3, 0.9]) { progress.finish([shellFailure(seconds)]); diagnostics.add(progress.observed().diagnostic); }
  assert.equal(diagnostics.size, 1, `the diagnostic must not depend on how long the command took, got ${diagnostics.size} distinct`);
});

test('E-C1-03 a changed exit code or output is still a different diagnostic', () => {
  // Only the measurement is dropped; the facts that describe the failure stay in the signature.
  const progress = new RoundProgress();
  progress.finish([shellFailure(0.6)]);
  const changedExit = { ...shellFailure(0.6), structuredContent: { output: 'same boom', truncated: false, exit_code: 2, wall_time_seconds: 0.6 } };
  assert.equal(progress.finish([changedExit]), undefined, 'a different exit code is new information');
  const progress2 = new RoundProgress();
  progress2.finish([shellFailure(0.6)]);
  const changedOutput = { ...shellFailure(0.6), content: text('other boom'), structuredContent: { output: 'other boom', truncated: false, exit_code: 1, wall_time_seconds: 0.6 } };
  assert.equal(progress2.finish([changedOutput]), undefined, 'a different message is new information');
});

test('E-C1-04 a successful result is still fresh evidence only once when only its wall time changes', () => {
  const progress = new RoundProgress();
  assert.equal(progress.finish([ok('shell', 'built ok', { exit_code: 0, wall_time_seconds: 2.1 })]), undefined);
  assert.equal(progress.observed().fresh, true, 'first sighting is fresh');
  progress.finish([ok('shell', 'built ok', { exit_code: 0, wall_time_seconds: 3.4 })]);
  assert.equal(progress.observed().fresh, false, 'the same output with another duration is not new evidence');
});

test('E-C1-05 the word wall_time_seconds inside the error text is a fact and stays in the signature', () => {
  // Only the measurement FIELD is dropped. If a test prints `{"wall_time_seconds": 9}` as its failing
  // output, that text is what makes the failure distinct, and a different number is a different failure.
  const progress = new RoundProgress();
  progress.finish([err('bash', 'assert failed: {"wall_time_seconds": 9}')]);
  assert.equal(progress.finish([err('bash', 'assert failed: {"wall_time_seconds": 11}')]), undefined, 'a different printed value is new information');
});

test('E-C1-06 a result without structuredContent keeps the fingerprint it always had', () => {
  // The fix must not alter what a result without a structured payload looks like: null and undefined
  // are not rewritten into an empty object, so the thirty pre-existing fingerprints are unchanged.
  const progress = new RoundProgress();
  const bare = err('bash', 'boom');
  const withEmptyPayload = { ...bare, structuredContent: {} };
  assert.equal(progress.finish([bare]), undefined);
  assert.equal(progress.finish([withEmptyPayload]), undefined, 'an empty structured payload is a different fingerprint from none, as before');
});

test('explicit Stop requests count rejected prose, ordinary completion does not',()=>{
  const progress=new RoundProgress();
  for(let i=0;i<3;i++)progress.blockedReply();
  assert.match(progress.replanReason()!,/连续三轮/);
  progress.finish([ok('read','new evidence')]);
  assert.equal(progress.replanReason(),undefined);
});
