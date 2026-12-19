/** Verify candidate memory validation, confirmation, revocation, and scope filtering. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore, type MemoryScope, type MemoryCandidateInput } from '../../src/profile/memory.ts';
import { tmpRoot } from '../helpers/platform.ts';

const observedAt = '2026-11-30T10:00:00Z';
const normalizedAt = '2026-11-30T10:00:00.000Z';

function candidate(overrides: Partial<MemoryCandidateInput> = {}): MemoryCandidateInput {
  return {
    key: 'language',
    value: '中文',
    scope: 'user',
    source: 'workspace',
    observedAt,
    explicitUserConfirmation: false,
    ...overrides,
  };
}

function candidateRow(overrides: Partial<MemoryCandidateInput> = {}) {
  return { ...candidate(), ...overrides };
}

test('persists candidates, confirms them by id, and reopens with the same state', () => {
  const directory = mkdtempSync(`${tmpRoot}/harness-profile-`);
  let store = new MemoryStore(join(directory, 'memory.sqlite'));
  const id = store.propose(candidateRow());
  assert.equal(store.confirmed().length, 0);
  store.confirm(id, 'reviewer', observedAt);
  const expected = {
    id,
    ...candidate(),
    observedAt: normalizedAt,
    explicitUserConfirmation: true,
    confirmedAt: normalizedAt,
    confirmedBy: 'reviewer',
  };
  store.close();
  store = new MemoryStore(join(directory, 'memory.sqlite'));
  assert.deepEqual(store.confirmed(), [expected]);
  store.close();
  rmSync(directory, { recursive: true, force: true });
});

test('same fact deduplicates while the same key with a different value becomes a conflict', () => {
  const store = new MemoryStore(':memory:');
  const first = store.propose(candidateRow({
    source: 'later-session',
    observedAt: '2026-11-30T11:00:00Z',
  }));
  const sameFact = store.propose(candidateRow({ source: 'earlier-workspace' }));
  assert.equal(sameFact, first);
  store.confirm(first, 'reviewer', observedAt);
  assert.equal(store.confirmed().length, 1);
  assert.equal(store.confirmed()[0].source, 'earlier-workspace');
  assert.equal(store.confirmed()[0].observedAt, normalizedAt);

  const conflicting = store.propose(candidateRow({ value: 'English', source: 'session', observedAt: '2026-11-30T12:00:00.000Z' }));
  assert.notEqual(conflicting, first);
  assert.equal(store.conflict(first).state, 'confirmed');
  assert.deepEqual(store.conflict(conflicting), {
    id: conflicting,
    state: 'conflict',
    confirmedValue: '中文',
    candidateValue: 'English',
  });
  store.confirm(conflicting, 'reviewer', '2026-11-30T13:00:00Z');
  assert.equal(store.confirmed().length, 1);
  assert.equal(store.confirmed()[0].value, 'English');
  assert.equal(store.conflict(first).state, 'superseded');
  store.close();
});

test('revoke removes a confirmed preference only when its full id is supplied', () => {
  const store = new MemoryStore(':memory:');
  const id = store.propose(candidateRow());
  store.confirm(id, 'reviewer', observedAt);
  assert.equal(store.revoke('n'.repeat(64)), false);
  assert.equal(store.revoke(id), true);
  assert.deepEqual(store.confirmed(), []);
  store.close();
});

test('scope listing exposes only global, user, and the requested project values', () => {
  const store = new MemoryStore(':memory:');
  const records = [
    candidateRow({ key: 'language', value: '中文', scope: 'user' }),
    candidateRow({ key: 'regression', value: 'keep full regression', scope: 'global' }),
    candidateRow({ key: 'testRunner', value: 'node', scope: 'project:example' }),
    candidateRow({ key: 'testRunner', value: 'node', scope: 'project:other' }),
  ];
  for (const row of records) store.confirm(store.propose(row), 'reviewer', observedAt);
  assert.deepEqual(store.forScope('global').map((row) => row.key), ['regression']);
  assert.deepEqual(store.forScope('user').map((row) => row.key).sort(), ['language', 'regression']);
  assert.deepEqual(
    store.forScope('project:example').map((row) => [row.scope, row.key]),
    [['global', 'regression'], ['project:example', 'testRunner'], ['user', 'language']],
  );
  assert.deepEqual(
    store.forScope('project:other').map((row) => [row.scope, row.key]),
    [['global', 'regression'], ['project:other', 'testRunner'], ['user', 'language']],
  );
  store.close();
});

test('rejects sensitive values and malformed schema, types, dates, and scopes', () => {
  const store = new MemoryStore(':memory:');
  type InvalidCandidate = Omit<MemoryCandidateInput, 'scope'> & { scope: MemoryScope | 'domain' };
  const invalidRows: [string, InvalidCandidate][] = [
    ['credential', candidateRow({ value: 'password=hunter2' })],
    ['token', candidateRow({ value: 'token abc123' })],
    ['email', candidateRow({ value: 'me@example.com' })],
    ['personal identity', candidateRow({ key: 'name', value: '张三' })],
    ['employer name', candidateRow({ key: 'employer', value: 'Acme Inc' })],
    ['empty key', candidateRow({ key: '' })],
    ['empty value', candidateRow({ value: '' })],
    ['bad scope', { ...candidateRow(), scope: 'domain' }],
    ['bad date', candidateRow({ observedAt: '2026-02-30' })],
    ['sensitive source', candidateRow({ source: 'me@example.com' })],
  ];
  for (const [description, row] of invalidRows) {
    // Pass malformed records through the public runtime boundary without claiming a valid scope.
    assert.throws(() => Reflect.apply(store.propose, store, [row]), /length|candidate|sensitive|personal|scope|date|ISO-8601/i, description);
  }
  assert.throws(() => store.propose('text' as never), /candidate/i);
  assert.throws(() => store.confirm('a'.repeat(64), 'me@example.com', observedAt), /sensitive|confirmedBy/i);
  assert.throws(() => store.confirm('a'.repeat(64), 'password=hunter2', observedAt), /sensitive|confirmedBy/i);
  assert.throws(() => new MemoryStore('C:\\memory.sqlite'), /path/i);
  store.close();
});
