/** Exercise durable host check runs using real SQLite and synthetic snapshots. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { projectStore } from '../../src/chat/projects.ts';
import { createWorkItemCheckRuns, type WorkItemCheckSnapshot } from '../../src/chat/work-item-check-runs.ts';
import { createWorkItems } from '../../src/chat/work-items.ts';
import { tmpRoot } from '../helpers/platform.ts';

const scope = { projectId: 'proj', itemId: 'item', taskId: 'task', checkTaskId: 'check', itemRevision: 2 };
const baseline = { sourceDigest: 'source-a', protectionDigest: 'options-a', environmentDigest: 'env-a' };
const execution = { argv: ['fixture-executable', 'argument with spaces', ''], exitCode: 0 };
const observation = { kind: 'node-test' as const, passed: 2, failed: 0 };

test('binds the actual argv and snapshots to a single completed run and keeps its raw audit receipt', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let snapshot: WorkItemCheckSnapshot | null = baseline;
  const runs = createWorkItemCheckRuns({ db, readSnapshot(request) {
    assert.deepEqual(request, scope);
    return snapshot;
  } });
  const started = runs.begin(scope);
  assert.equal(started.status, 'pending');
  assert.deepEqual(started.startedSnapshot, baseline);
  assert.equal(runs.readCheckRun(started.runId), null);

  assert.throws(() => runs.finish({ runId: started.runId, scope: { ...scope, checkTaskId: 'other' }, execution, observation }),
    /scope/i);
  assert.equal(runs.getRun(started.runId)?.status, 'pending');
  const finished = runs.finish({ runId: started.runId, scope, execution, observation });
  assert.equal(finished.status, 'passed');
  assert.deepEqual(finished.execution, execution);
  assert.deepEqual(finished.observation, observation);
  assert.deepEqual(finished.finishedSnapshot, baseline);
  assert.deepEqual(runs.readCheckRun(started.runId), {
    ...scope, ...baseline, command: JSON.stringify(execution.argv), exitCode: 0,
  });

  for (const field of ['sourceDigest', 'protectionDigest', 'environmentDigest'] as const) {
    snapshot = { ...baseline, [field]: 'different' };
    assert.equal(runs.readCheckRun(started.runId), null, field);
    assert.deepEqual(runs.getRun(started.runId), finished, field);
  }
  snapshot = null;
  assert.equal(runs.readCheckRun(started.runId), null);
  assert.deepEqual(runs.finish({ runId: started.runId, scope, execution, observation }), finished);
  assert.throws(() => runs.finish({ runId: started.runId, scope, execution: { ...execution, exitCode: 1 }, observation }),
    /finalized/i);
  assert.equal(runs.readCheckRun('unknown-run'), null);
});

test('retains failed, unexecuted and finish-time drifted runs while refusing to issue evidence for them', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let snapshot: WorkItemCheckSnapshot | null = baseline;
  const runs = createWorkItemCheckRuns({ db, readSnapshot: () => snapshot });
  assert.throws(() => runs.begin({ ...scope, itemRevision: 0 }), /scope/i);
  for (const sample of [
    { execution: { ...execution, exitCode: 3 }, observation, end: baseline, status: 'failed' },
    { execution: null, observation, end: baseline, status: 'failed' },
    { execution: { ...execution, exitCode: null }, observation, end: baseline, status: 'failed' },
    { execution, observation, end: { ...baseline, sourceDigest: 'source-b' }, status: 'expired' },
    { execution, observation, end: { ...baseline, protectionDigest: 'options-b' }, status: 'expired' },
    { execution, observation, end: { ...baseline, environmentDigest: 'env-b' }, status: 'expired' },
    { execution, observation, end: null, status: 'expired' },
  ]) {
    snapshot = baseline;
    const { runId } = runs.begin(scope);
    snapshot = sample.end;
    const record = runs.finish({ runId, scope, execution: sample.execution, observation: sample.observation });
    assert.equal(record.status, sample.status);
    assert.deepEqual(record.execution, sample.execution);
    assert.deepEqual(record.finishedSnapshot, sample.end);
    snapshot = baseline;
    assert.equal(runs.readCheckRun(runId), null);
    assert.deepEqual(runs.getRun(runId), record);
  }
  snapshot = null;
  assert.throws(() => runs.begin(scope), /snapshot/i);
});

test('serializes begin and finish across file handles, rolls back writes, and preserves receipts across restart', t => {
  const directory = mkdtempSync(join(tmpRoot, 'trutina-check-runs-'));
  const path = join(directory, 'runs.sqlite');
  const handles = new Set<DatabaseSync>();
  /** Open a separate SQLite connection to the same durable host store. */
  function connect() {
    const db = new DatabaseSync(path);
    handles.add(db);
    return { db, runs: createWorkItemCheckRuns({ db, readSnapshot: () => baseline }) };
  }
  t.after(() => {
    for (const db of handles) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const first = connect();
  const second = connect();
  const { runId } = first.runs.begin(scope);
  const finishInput = { runId, scope, execution, observation };

  first.db.exec('BEGIN IMMEDIATE');
  assert.throws(() => second.runs.begin(scope), /locked/i);
  assert.throws(() => second.runs.finish(finishInput), /locked/i);
  const rolledBack = first.runs.finish(finishInput);
  assert.equal(rolledBack.status, 'passed');
  assert.equal(second.runs.getRun(runId)?.status, 'pending');
  first.db.exec('ROLLBACK');
  assert.equal(first.runs.getRun(runId)?.status, 'pending');

  const finished = second.runs.finish(finishInput);
  assert.deepEqual(first.runs.finish(finishInput), finished);
  assert.notEqual(first.runs.begin(scope).runId, runId);
  first.db.close();
  handles.delete(first.db);
  second.db.close();
  handles.delete(second.db);
  assert.deepEqual(connect().runs.getRun(runId), finished);
});

test('a bare exit code or missing observation never certifies a pass even when the process exits zero', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let snapshot: WorkItemCheckSnapshot | null = baseline;
  const runs = createWorkItemCheckRuns({ db, readSnapshot: () => snapshot });
  const started = runs.begin(scope);
  // An exit-code observation with exit 0 is uncertified, not passed.
  const exitOnly = runs.finish({ runId: started.runId, scope, execution, observation: { kind: 'exit-code' } });
  assert.equal(exitOnly.status, 'uncertified');
  assert.equal(exitOnly.execution?.exitCode, 0);
  assert.deepEqual(exitOnly.observation, { kind: 'exit-code' });
  assert.equal(runs.readCheckRun(started.runId), null);

  // A node-test observation with passed=0 and failed=0 is uncertified.
  const second = runs.begin(scope);
  const zeroTests = runs.finish({ runId: second.runId, scope, execution,
    observation: { kind: 'node-test', passed: 0, failed: 0 } });
  assert.equal(zeroTests.status, 'uncertified');
  assert.equal(runs.readCheckRun(second.runId), null);
});


test('reopening a table with old exit-only rows never grants a readCheckRun pass after migration', t => {
  const directory = mkdtempSync(join(tmpRoot, 'trutina-check-runs-migration-'));
  const path = join(directory, 'runs.sqlite');
  // Simulate a pre-migration database with only the original columns and a passed row.
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE work_item_check_runs (
    run_id TEXT PRIMARY KEY NOT NULL, scope_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','passed','failed','expired')),
    started_at TEXT NOT NULL, started_snapshot_json TEXT NOT NULL,
    finished_at TEXT, finished_snapshot_json TEXT, execution_json TEXT,
    CHECK((status = 'pending') = (finished_at IS NULL)),
    CHECK(status <> 'passed' OR (finished_snapshot_json IS NOT NULL AND execution_json IS NOT NULL))
  )`);
  legacy.exec(`INSERT INTO work_item_check_runs VALUES (
    'legacy-run', '${JSON.stringify(scope)}', 'passed', '2026-12-11T00:00:00.000Z',
    '${JSON.stringify(baseline)}', '2026-12-11T00:00:01.000Z', '${JSON.stringify(baseline)}',
    '${JSON.stringify(execution)}')`);
  legacy.close();
  // Reopen with the migrated schema: observation_json is added, the CHECK includes 'uncertified'.
  const db = new DatabaseSync(path);
  let snapshot: WorkItemCheckSnapshot | null = baseline;
  const runs = createWorkItemCheckRuns({ db, readSnapshot: () => snapshot });
  const migrated = runs.getRun('legacy-run');
  assert.ok(migrated, 'the legacy row must survive migration');
  assert.equal(migrated!.status, 'passed', 'the sealed status is preserved');
  assert.equal(migrated!.observation, undefined, 'no observation was recorded');
  // readCheckRun must refuse because the persisted observation is missing.
  assert.equal(runs.readCheckRun('legacy-run'), null);
  db.close();
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
});

test('source-only drift blocks closure through the real acceptance provider and preserves a closed item audit', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { id: projectId } = projectStore(db).insert({ path: join(tmpRoot, 'fixture-project') });
  let snapshot = baseline;
  const runs = createWorkItemCheckRuns({ db, readSnapshot: () => snapshot });
  const items = createWorkItems({ db, canAccessProject: project => project.id === projectId, readCheckRun: runs.readCheckRun });
  const create = { projectId, requestId: 'create', expectedRevision: 0,
    change: { kind: 'create' as const, title: 'Fixture', tasks: [
      { kind: 'task' as const, id: 'task', originalText: 'Deliver output', doneWhen: 'Fixture passes' },
      { kind: 'check' as const, id: 'check', taskId: 'task', originalText: 'Check output', doneWhen: 'Exit zero' },
    ] } };
  items.proposeRevision(create);
  const { itemId } = items.approveRevision(create);
  const binding = { ...scope, projectId, itemId, itemRevision: 1 };
  const target = { projectId, itemId, taskId: 'task', expectedRevision: 1 };
  const close = { projectId, requestId: 'close', expectedRevision: 1, change: { kind: 'close' as const, itemId } };
  items.proposeRevision(close);

  const initial = runs.begin(binding);
  const audited = runs.finish({ runId: initial.runId, scope: binding, execution, observation });
  items.recordTaskAcceptance({ ...target, runId: initial.runId });
  snapshot = { ...baseline, sourceDigest: 'source-b' };
  assert.equal(items.get(target)?.revision, 1);
  assert.throws(() => items.approveRevision(close), { code: 'unaccepted-tasks', pendingTaskIds: ['task'] });

  const fresh = runs.begin(binding);
  runs.finish({ runId: fresh.runId, scope: binding, execution, observation });
  items.recordTaskAcceptance({ ...target, runId: fresh.runId });
  assert.equal(items.approveRevision(close).appliedRevision, 2);
  snapshot = { ...baseline, sourceDigest: 'source-c' };
  assert.equal(runs.readCheckRun(fresh.runId), null);
  assert.deepEqual(runs.getRun(initial.runId), audited);
  const detail = items.getWithAcceptanceHistory(target);
  const task = detail?.item.tasks[0];
  assert.ok(task?.kind === 'task');
  assert.equal(task.acceptanceState, 'accepted');
  assert.equal(detail?.receiptGroups[0]?.length, 2);
});
