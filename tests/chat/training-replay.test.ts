// Training receives only predicates and counts, never a transcript, path, command or agent response.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileCase, evaluateCase, proposePolicy, replayPolicy } from '../../src/chat/training-replay.ts';

const missing = {
  expected: 2, present: 1, validated: false, allWritersCovered: false, stop: 'done',
  permission: 'unknown', pending: false, text: 'private conversation', path: 'C:/personal/files',
} as const;

test('new cases omit raw fields and cannot self-authorize or claim evidence', () => {
  const sample = compileCase(missing);
  assert.equal(sample.failure, 'uncovered-writer');
  assert.equal(JSON.stringify(sample).includes('private'), false);
  assert.equal(JSON.stringify(sample).includes('personal'), false);
  assert.throws(() => compileCase({ ...missing, present: 3 }));
  assert.throws(() => compileCase({ ...missing, stop: 'injected' } as never));
  const healthy = compileCase({ ...missing, present: 2, allWritersCovered: true, validated: true, permission: 'allowed' });
  assert.equal(healthy.failure, null);
  assert.equal(evaluateCase(healthy), 'accept');
  for (const unsafe of [{ pending: true }, { validated: false }, { present: 0 }, { permission: 'unknown' },
    { permission: 'denied' }, { stop: 'length' }, { allWritersCovered: false }]) {
    assert.notEqual(evaluateCase(compileCase({ ...healthy, ...unsafe } as typeof healthy)), 'accept');
  }
});

test('only propose bounded corrections after reproduction and independent counterexamples', () => {
  const sample = compileCase(missing);
  const length = compileCase({ ...missing, stop: 'length' });
  const proposal = proposePolicy([sample, sample, length]);
  assert.deepEqual(proposal, proposePolicy([length, sample]));
  assert.deepEqual(proposal.diff.map(change => change.key), ['splitByDeliverable', 'resumeMissingOutput']);
  assert.equal(proposal.approval, 'proposal-only');
  assert.deepEqual(proposal.rollback.map(item => item.after), [false, false]);
  const result = replayPolicy([sample, length], proposal);
  assert.equal(result.reproduced, 2);
  assert.equal(result.guarded, 2);
  assert.equal(result.regressions, 0);
  assert.equal(result.canPromote, false);
  assert.ok(result.mutationsRejected >= 6);
  assert.throws(() => replayPolicy([sample, length], { ...proposal, diff: [] }), /候选/);
  assert.throws(() => proposePolicy([]));
});

test('one reason per candidate, deduplicated evidence, unrelated faults held and no authority to promote', async () => {
  const { proposeCandidates, replayCandidates } = await import('../../src/chat/training-replay.ts');
  const writer = compileCase(missing);
  const length = compileCase({ ...missing, stop: 'length' });
  const denied = compileCase({ ...missing, permission: 'denied' });
  const single = compileCase({ ...missing, expected: 1, present: 1, validated: true, permission: 'allowed', allWritersCovered: true });
  const rows = [writer, writer, length, denied, single];
  const proposal = proposeCandidates(rows);
  assert.deepEqual(proposal, proposeCandidates([single, denied, length, writer]));
  assert.equal(proposal.candidates.length, 2);
  const result = replayCandidates(rows, proposal);
  assert.equal(result.guarded, 2);
  assert.equal(result.regressions, 0);
  assert.equal(result.canPromote, false);
  for (const [i, item] of proposal.candidates.entries()) {
    const source = [writer, length][i]!;
    assert.deepEqual(item.sources, [source.id]);
    assert.equal(item.reason, source.failure);
    assert.equal(item.diff.length, 1);
    assert.deepEqual(item.rollback, [{ key: item.diff[0]!.key, before: true, after: false }]);
    const trial = result.evaluations[i]!;
    assert.equal(trial.id, item.id);
    assert.equal(trial.guarded, 1);
    assert.equal(trial.canPromote, false);
    assert.equal(trial.outcomes.length, 4);
    assert.ok(trial.outcomes.filter(row => row.id !== source.id).every(row => row.before === row.after));
    assert.ok(trial.counterexamples.length >= 8 && trial.counterexamples.every(c => c.passed));
    assert.equal(trial.outcomes.find(row => row.id === single.id)?.after, 'accept');
    assert.equal(trial.outcomes.find(row => row.id === denied.id)?.after, 'hold');
  }
  assert.throws(() => replayCandidates(rows, proposePolicy(rows) as never), /候选/);
  const forged = structuredClone(proposal);
  forged.candidates[0]!.diff.push(forged.candidates[1]!.diff[0]!);
  assert.throws(() => replayCandidates(rows, forged), /候选/);
  assert.throws(() => proposeCandidates([denied, single]), /故障/);
});
