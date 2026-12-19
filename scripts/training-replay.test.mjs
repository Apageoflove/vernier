// Check the real isolated evaluator with synthetic, privacy-sensitive observations and no API.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runTraining, verifyReplay, classifyHistoricalCell } from './training-replay.mjs';
import { compileCase, proposePolicy, replayPolicy } from '../src/chat/training-replay.ts';

const sample = { expected: 2, present: 1, pending: false, permission: 'unknown', stop: 'done',
  validated: false, allWritersCovered: false, privateData: 'token-do-not-copy' };

test('the archive CLI re-exports the packaged runner and verifier without a second execution path', async () => {
  const packaged = await import('../src/chat/training-sandbox.ts');
  assert.equal(runTraining, packaged.runTraining);
  assert.equal(verifyReplay, packaged.verifyReplay);
});

test('replay verifies the exact policy and isolates the critic from host data', async () => {
  const bundle = await runTraining([sample, { ...sample, stop: 'length' }]);
  assert.equal(bundle.sandbox.canWrite, false);
  assert.equal(bundle.sandbox.canSpawn, false);
  assert.equal(bundle.sandbox.canReadProfile, false);
  assert.equal(JSON.stringify(bundle).includes('token-do-not-copy'), false);
  assert.equal(bundle.result.guarded, 2);
  assert.equal(bundle.result.canPromote, false);
  assert.deepEqual(verifyReplay(bundle), bundle.result);
  assert.equal(bundle.proposal.version, 2);
  assert.deepEqual(bundle.proposal.candidates.map(item => item.diff.length), [1, 1]);
  assert.deepEqual(bundle.result.evaluations.map(item => item.guarded), [1, 1]);
  for (const mutate of [
    copy => { copy.proposal.approval = 'active'; },
    copy => { copy.samples[0].present = 2; },
    copy => { copy.result.regressions = 9; },
    copy => { copy.samples[0].secret = 'forged'; },
    copy => { copy.sandbox.canReadProfile = true; },
    copy => { copy.result.evaluations[0].counterexamples[0].passed = false; },
    copy => { copy.proposal.candidates[0].rollback[0].key = 'permission'; },
    copy => { copy.evaluator = '0'.repeat(64); },
    copy => { copy.canPromote = true; },
  ]) {
    const copy = structuredClone(bundle);
    mutate(copy);
    assert.throws(() => verifyReplay(copy));
  }
});

test('an authentic v1 batch remains reproducible with its original evaluator only, and is never promotable', () => {
  const samples = [sample, { ...sample, stop: 'length' }].map(compileCase);
  const proposal = proposePolicy(samples);
  const bundle = { samples, proposal, result: replayPolicy(samples, proposal),
    sandbox: { canSpawn: false, canWrite: false, canReadProfile: false },
    evaluator: '1667b461ec156fba3c8624d40c6a8b7dd07383704e287f4341ba4d184d9e800e' };
  assert.equal(proposal.diff.length, 2);
  assert.deepEqual(verifyReplay(bundle), bundle.result);
  assert.equal(verifyReplay(bundle).canPromote, false);
  assert.throws(() => verifyReplay({ ...bundle, evaluator: '0'.repeat(64) }));
});

test('full production planner repairs the old responsibility gap without running reference patches', () => {
  const result = classifyHistoricalCell('engine-timeout', 'test-writer', 1);
  assert.equal(result.observed.failure, 'uncovered-writer');
  assert.equal(result.expectedProducts, 2);
  assert.equal(result.plannedWriters, 2);
  assert.equal(result.childWrites, 0);
  assert.equal(result.mode, 'offline-reconstruction');
  assert.throws(() => classifyHistoricalCell('../../bad', 'docs', 1));
  assert.throws(() => classifyHistoricalCell('engine-timeout', 'other', 0));
});

test('historical importer refuses unbound measurements, even if cell names and output sizes look plausible', async () => {
  const { readIncidents } = await import('./training-replay.mjs');
  assert.equal(typeof readIncidents, 'function');
  assert.throws(() => readIncidents(import.meta.dirname, import.meta.dirname), /ENOENT|历史归档/);
});
