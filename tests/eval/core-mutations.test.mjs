// Score recorded runner evidence only. The offline probes belong to the explicit CLI.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertionLine, scoreMutation } from '../../scripts/verify-core-mutations.mjs';

const target = { name: 'pending approval', line: 72, expected: 'queue', actual: 'steer', operator: 'strictEqual' };
const pass = { name: target.name, inFile: true, status: 'pass' };
const fail = {
  ...pass, status: 'fail', failureType: 'testCodeFailure', error: 'AssertionError', code: 'ERR_ASSERTION',
  line: 72, operator: 'strictEqual', expected: 'queue', actual: 'steer',
};
const baseline = {
  exit: 0, success: true, loads: 1, matches: 1, edits: 0,
  sourceHash: 'a'.repeat(64), testHash: 'b'.repeat(64), results: [pass],
  counts: { tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0, suites: 0 },
};
const variant = {
  ...baseline, exit: 1, success: false, edits: 1, results: [fail],
  counts: { ...baseline.counts, failed: 1, passed: 0 },
};

test('only the specified assertion after one edit and a clean baseline kills a mutant', () => {
  assert.equal(scoreMutation(target, baseline, variant), 'killed');
  assert.equal(scoreMutation(target, baseline, { ...baseline, edits: 1 }), 'survived');
  assert.equal(scoreMutation(target, { ...variant, edits: 0 }, variant), 'invalid-baseline');
});

test('rejects missing, ambiguous or unrelated execution and source drift', () => {
  for (const patch of [
    { loads: 0 }, { loads: 2 }, { matches: 0 }, { matches: 2 }, { results: [] }, { testHash: null },
    { sourceHash: '' }, { signal: 'SIGKILL' }, { error: 'ETIMEDOUT' }, { error: 'ENOBUFS' },
    { error: 'ENOENT' }, { exit: null }, { counts: { ...baseline.counts, tests: 0 } },
  ]) {
    assert.equal(scoreMutation(target, { ...baseline, ...patch }, variant), 'invalid-baseline', JSON.stringify(patch));
    assert.notEqual(scoreMutation(target, baseline, { ...variant, ...patch }), 'killed', JSON.stringify(patch));
  }
  assert.notEqual(scoreMutation(target, { ...baseline, edits: 1 }, variant), 'killed');
  for (const patch of [
    { exit: 2 }, { exit: 0 }, { edits: 0 }, { edits: 2 }, { success: true }, { results: [fail, fail] },
    { sourceHash: 'c'.repeat(64) }, { testHash: 'd'.repeat(64) }, { counts: null },
    ...['skipped', 'todo', 'cancelled', 'passed', 'suites'].map(key => ({ counts: { ...variant.counts, [key]: 1 } })),
  ]) assert.notEqual(scoreMutation(target, baseline, { ...variant, ...patch }), 'killed', JSON.stringify(patch));
});

test('syntax, environment, timeout and unrelated assertions cannot masquerade as the intended failure', () => {
  for (const patch of [
    { name: 'another test' }, { inFile: false }, { status: 'pass' }, { failureType: 'testTimeoutFailure' },
    { error: 'SyntaxError' }, { code: 'ERR_MODULE_NOT_FOUND' }, { code: 'EACCES' }, { failureType: 'hookFailed' },
    { line: 73 }, { operator: 'notStrictEqual' }, { expected: 'reject' }, { actual: 'answer' }, { line: null },
  ]) assert.notEqual(scoreMutation(target, baseline, { ...variant, results: [{ ...fail, ...patch }] }),
    'killed', JSON.stringify(patch));
});

test('a moved assertion stays pinned, ambiguous anchors and changed tests are invalid', () => {
  const code = 'heading\r\n  retry()\r\n  check()\r\nother()\r\n  check()';
  assert.equal(assertionLine(code, 'retry()\ncheck()'), 3);
  assert.equal(assertionLine('\n\n'+code, 'retry()\ncheck()'), 5);
  for (const key of ['check()', 'absent()', '', ' ', 'heading\ncheck()']) {
    assert.equal(assertionLine(code, key), null);
  }
  for (const line of [0, null, -1, 1.5]) {
    assert.equal(scoreMutation({...target,line},baseline,variant),'invalid-baseline');
  }
  assert.equal(scoreMutation({...target,testHash:'0'.repeat(64)},baseline,variant),'invalid-baseline');
});
