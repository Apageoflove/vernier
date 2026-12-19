import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { abs, tmpRoot } from '../helpers/platform.ts';

import { TaskStore } from '../../src/core/store.ts';

test('create persists task and rejects unsafe scope or database path', () => {
  const store = new TaskStore(':memory:');
  const task = store.create({
    id: 'task-1',
    prompt: 'Inspect the harness design.',
    kind: 'read',
    scope: [abs('agent/harness/docs')],
    regression: [],
  });

  assert.equal(task.id, 'task-1');
  assert.equal(task.status, 'ready');
  assert.equal(task.version, 0);
  assert.deepEqual(task.scope, [abs('agent/harness/docs')]);
  assert.deepEqual(store.list().map((item) => item.id), ['task-1']);
  assert.deepEqual(store.events('task-1'), []);

  assert.throws(
    () =>
      store.create({
        id: 'task-c',
        prompt: 'Unsafe',
        kind: 'small',
        scope: ['C:/Windows/System32'],
        regression: ['case-1'],
      }),
    /scope/i,
  );
  assert.throws(() => new TaskStore('C:/tmp/harness.db'), /database path/i);
});

test('read task records evidence and finishes after one final passing check', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'read-1',
    prompt: 'Read evidence.',
    kind: 'read',
    scope: [abs('agent/harness/docs')],
    regression: [],
  });

  store.transition('read-1', { type: 'kickoff', specHash: 'a'.repeat(64) });
  store.transition('read-1', { type: 'start', revision: 0 });
  store.transition('read-1', {
    type: 'test',
    caseId: 'read-evidence',
    revision: 0,
    actor: 'verifier',
    exitCode: 0,
    passed: 1,
    total: 1,
    skipped: 0,
    digest: 'evidence-digest',
  });
  const finished = store.transition('read-1', { type: 'finish' });

  assert.equal(finished.status, 'finished');
  assert.equal(store.events('read-1').length, 4);
});

test('small task becomes unverified until final verifier and lead evidence exists', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'small-1',
    prompt: 'Change one module.',
    kind: 'small',
    scope: [abs('agent/harness/src/core')],
    regression: ['case-1', 'case-2'],
  });
  store.transition('small-1', { type: 'kickoff', specHash: 'b'.repeat(64) });
  store.transition('small-1', { type: 'start', revision: 0 });

  const unverified = store.transition('small-1', { type: 'finish' });
  assert.equal(unverified.status, 'unverified');

  store.transition('small-1', {
    type: 'test',
    caseId: 'case-1',
    revision: 0,
    actor: 'executor',
    exitCode: 0,
    passed: 1,
    total: 1,
    skipped: 0,
    digest: 'executor-digest',
  });
  store.transition('small-1', {
    type: 'test',
    caseId: 'case-1',
    revision: 0,
    actor: 'verifier',
    exitCode: 0,
    passed: 1,
    total: 1,
    skipped: 0,
    digest: 'verifier-digest',
  });
  store.transition('small-1', {
    type: 'test',
    caseId: 'case-2',
    revision: 0,
    actor: 'verifier',
    exitCode: 0,
    passed: 1,
    total: 1,
    skipped: 0,
    digest: 'verifier-digest',
  });
  const stillUnverified = store.transition('small-1', { type: 'finish' });
  assert.equal(stillUnverified.status, 'unverified');

  store.transition('small-1', {
    type: 'test',
    caseId: 'case-1',
    revision: 0,
    actor: 'lead',
    exitCode: 0,
    passed: 1,
    total: 1,
    skipped: 0,
    digest: 'lead-digest',
  });
  store.transition('small-1', {
    type: 'test',
    caseId: 'case-2',
    revision: 0,
    actor: 'lead',
    exitCode: 0,
    passed: 1,
    total: 1,
    skipped: 0,
    digest: 'lead-digest',
  });
  const finished = store.transition('small-1', { type: 'finish' });

  assert.equal(finished.status, 'finished');
  assert.equal(store.events('small-1').at(-1)?.type, 'finish');
});

test('revision change invalidates prior evidence and requires a new version', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'revise-1',
    prompt: 'Change after evidence.',
    kind: 'small',
    scope: [abs('agent/harness/src/core')],
    regression: ['case-1'],
  });
  store.transition('revise-1', { type: 'kickoff', specHash: 'c'.repeat(64) });
  store.transition('revise-1', { type: 'start', revision: 0 });
  store.transition('revise-1', {
    type: 'test',
    caseId: 'case-1',
    revision: 0,
    actor: 'verifier',
    exitCode: 0,
    passed: 1,
    total: 1,
    skipped: 0,
    digest: 'old-digest',
  });
  store.transition('revise-1', {
    type: 'test',
    caseId: 'case-1',
    revision: 0,
    actor: 'lead',
    exitCode: 0,
    passed: 1,
    total: 1,
    skipped: 0,
    digest: 'old-digest',
  });
  store.transition('revise-1', { type: 'revise', revision: 1 });
  const unverified = store.transition('revise-1', { type: 'finish' });
  assert.equal(unverified.status, 'unverified');

  assert.throws(
    () =>
      store.transition('revise-1', {
        type: 'test',
        caseId: 'case-1',
        revision: 0,
        actor: 'verifier',
        exitCode: 0,
        passed: 1,
        total: 1,
        skipped: 0,
        digest: 'stale-digest',
      }),
    /revision/i,
  );
});

test('large task requires explicit kickoff approval before start', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'large-1',
    prompt: 'Large task.',
    kind: 'large',
    scope: [abs('agent/harness/src/core')],
    regression: ['case-1'],
  });

  store.transition('large-1', { type: 'kickoff', specHash: 'd'.repeat(64) });
  assert.equal(store.get('large-1').status, 'ready');
  store.transition('large-1', { type: 'approveKickoff', specHash: 'd'.repeat(64) });
  store.transition('large-1', { type: 'start', revision: 0 });
  assert.equal(store.get('large-1').status, 'running');
});

test('large kickoff stores a pending spec and approval must match it', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'large-2',
    prompt: 'Pending kickoff.',
    kind: 'large',
    scope: [abs('agent/harness/src/core')],
    regression: ['case-1'],
  });

  store.transition('large-2', { type: 'kickoff', specHash: 'a'.repeat(64) });
  assert.equal(store.get('large-2').status, 'ready');
  assert.equal(store.events('large-2').length, 1);

  assert.throws(
    () => store.transition('large-2', { type: 'start', revision: 0 }),
    /approved kickoff/i,
  );
  assert.throws(
    () => store.transition('large-2', { type: 'approveKickoff', specHash: 'b'.repeat(64) }),
    /spec/i,
  );
  assert.equal(store.get('large-2').status, 'ready');
  assert.equal(store.events('large-2').length, 1);

  store.transition('large-2', { type: 'approveKickoff', specHash: 'a'.repeat(64) });
  assert.equal(store.get('large-2').status, 'running');
  assert.equal(store.events('large-2').length, 2);
});

test('large task cannot start without any kickoff record', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'large-3',
    prompt: 'No kickoff.',
    kind: 'large',
    scope: [abs('agent/harness/src/core')],
    regression: ['case-1'],
  });

  assert.throws(
    () => store.transition('large-3', { type: 'start', revision: 0 }),
    /kickoff|approval/i,
  );
  assert.equal(store.events('large-3').length, 0);
});

test('uncertain side effect persists as paused after store reopen', () => {
  const root = tmpRoot;
  const databasePath = join(
    root,
    `harness-m1-store-${process.pid}-${Date.now()}.sqlite`,
  );
  const specHash = 'c'.repeat(64);
  const createStore = () => new TaskStore(databasePath);
  const store = createStore();
  try {
    store.create({
      id: 'pause-1',
      prompt: 'Paused task.',
      kind: 'small',
      scope: [abs('agent/harness/src/core')],
      regression: ['case-1'],
    });
    store.transition('pause-1', { type: 'kickoff', specHash });
    store.transition('pause-1', { type: 'start', revision: 0 });
    store.transition('pause-1', { type: 'interrupt', effect: 'uncertain' });
    store.close();

    const reopened = createStore();
    try {
      assert.equal(reopened.get('pause-1').status, 'paused');
      assert.equal(reopened.events('pause-1').at(-1)?.type, 'interrupt');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(databasePath, { force: true });
  }
});

test('invalid transitions leave task and event stream unchanged', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'invalid-1',
    prompt: 'Invalid transition.',
    kind: 'small',
    scope: [abs('agent/harness/src/core')],
    regression: ['case-1'],
  });

  assert.throws(() => store.transition('invalid-1', { type: 'start', revision: 0 }), /kickoff/i);
  assert.equal(store.get('invalid-1').status, 'ready');
  assert.equal(store.events('invalid-1').length, 0);

  assert.throws(
    () =>
      store.transition('invalid-1', {
        type: 'test',
        caseId: 'case-1',
        revision: 0,
        actor: 'executor',
        exitCode: 0,
        passed: 1,
        total: 1,
        skipped: 0,
        digest: 'digest',
      }),
    /state/i,
  );
  assert.equal(store.events('invalid-1').length, 0);
});

test('test evidence rejects green claims with skips, failures, or wrong totals', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'evidence-1',
    prompt: 'Evidence gate.',
    kind: 'small',
    scope: [abs('agent/harness/src/core')],
    regression: ['case-1'],
  });
  store.transition('evidence-1', { type: 'kickoff', specHash: 'e'.repeat(64) });
  store.transition('evidence-1', { type: 'start', revision: 0 });

  const badResults = [
    { exitCode: 0, passed: 0, total: 1, skipped: 0 },
    { exitCode: 0, passed: 1, total: 2, skipped: 0 },
    { exitCode: 0, passed: 1, total: 1, skipped: 1 },
    { exitCode: 1, passed: 1, total: 1, skipped: 0 },
  ];
  for (const result of badResults) {
    assert.throws(
      () =>
        store.transition('evidence-1', {
          type: 'test',
          caseId: 'case-1',
          revision: 0,
          actor: 'verifier',
          digest: 'digest',
          ...result,
        }),
      /evidence/i,
    );
  }
  assert.equal(store.events('evidence-1').length, 2);
});

test('interrupted side effects require reconciliation before work continues', () => {
  const store = new TaskStore(':memory:');
  store.create({
    id: 'interrupt-1',
    prompt: 'Interrupted task.',
    kind: 'small',
    scope: [abs('agent/harness/src/core')],
    regression: ['case-1'],
  });
  store.transition('interrupt-1', { type: 'kickoff', specHash: 'f'.repeat(64) });
  store.transition('interrupt-1', { type: 'start', revision: 0 });
  store.transition('interrupt-1', { type: 'interrupt', effect: 'uncertain' });
  assert.equal(store.get('interrupt-1').status, 'paused');

  assert.throws(
    () =>
      store.transition('interrupt-1', {
        type: 'test',
        caseId: 'case-1',
        revision: 0,
        actor: 'verifier',
        exitCode: 0,
        passed: 1,
        total: 1,
        skipped: 0,
        digest: 'digest',
      }),
    /state/i,
  );
  store.transition('interrupt-1', { type: 'reconcile' });
  assert.equal(store.get('interrupt-1').status, 'running');
});
