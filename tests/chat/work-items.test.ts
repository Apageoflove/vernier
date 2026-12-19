/** Exercise scoped work items, approval replay, and task acceptance on the real chat SQLite database. */
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { projectStore } from '../../src/chat/projects.ts';
import { openChatStore } from '../../src/chat/store.ts';
import { createWorkItems, type WorkItemCheckRun, type WorkItemTaskInput } from '../../src/chat/work-items.ts';
import { tmpRoot } from '../helpers/platform.ts';

const first: WorkItemTaskInput = {
  kind: 'task', id: 'task-1', originalText: '  保留原话\n包括空白  ', doneWhen: '文件内容符合要求',
};
const second: WorkItemTaskInput = {
  kind: 'task', id: 'task-2', originalText: '用户的第二项要求', doneWhen: '回归检查通过',
};
const firstCheck: WorkItemTaskInput = {
  kind: 'check', id: 'check-1', taskId: 'task-1', originalText: '核对输出文件', doneWhen: '逐字节检查',
};
const secondCheck: WorkItemTaskInput = {
  kind: 'check', id: 'check-2', taskId: 'task-2', originalText: '执行回归', doneWhen: '没有失败',
};

/** Use the real project table and reopen the same chat database when simulating a restart. */
function fixture() {
  const temp = realpathSync(tmpRoot);
  const runtime = mkdtempSync(join(temp, 'work-items-'));
  const open = new Set<ReturnType<typeof openChatStore>>();
  const runs = new Map<string, WorkItemCheckRun>();
  const connect = () => {
    const chat = openChatStore(runtime);
    open.add(chat);
    return {
      ...chat,
      items: (...allowed: string[]) => createWorkItems({
        db: chat.db, canAccessProject: project => allowed.includes(project.id), readCheckRun: id => runs.get(id),
      }),
      close() { chat.db.close(); open.delete(chat); },
    };
  };
  const chat = connect();
  const projects = projectStore(chat.db);
  const alpha = projects.insert({ path: join(runtime, 'alpha') }).id;
  const beta = projects.insert({ path: join(runtime, 'beta') }).id;
  return {
    chat, alpha, beta, connect, runs,
    close() {
      for (const handle of open) handle.db.close();
      assert.equal(dirname(realpathSync(runtime)), temp);
      rmSync(runtime, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

/** Propose and approve a task list through the public service contract. */
function createItem(items: ReturnType<typeof createWorkItems>, projectId: string, requestId: string, tasks: WorkItemTaskInput[]) {
  items.proposeRevision({ projectId, requestId, expectedRevision: 0, change: { kind: 'create', title: '本地事项', tasks } });
  return items.approveRevision({ projectId, requestId }).itemId;
}

/** Find the original task whose acceptance state a fixture inspects. */
function originalTask(items: ReturnType<typeof createWorkItems>, scope: { projectId: string; itemId: string }, taskId: string) {
  const task = items.get(scope)?.tasks.find(entry => entry.id === taskId);
  assert.ok(task?.kind === 'task');
  return task;
}

test('a pending proposal survives restart, keeps task text, and commits once even when replayed later', (t) => {
  const env = fixture();
  t.after(() => env.close());
  const { alpha: projectId, chat } = env;
  const items = chat.items(projectId);
  const request = {
    projectId, requestId: 'create-1', expectedRevision: 0,
    change: { kind: 'create' as const, title: '本地事项', tasks: [firstCheck, first] },
  };
  const pending = items.proposeRevision(request);
  assert.equal(pending.status, 'pending');
  assert.deepEqual(items.proposeRevision(request), pending);
  assert.deepEqual(items.list({ projectId }), []);
  assert.equal(items.get({ projectId, itemId: pending.itemId }), null);
  assert.throws(() => items.proposeRevision({ ...request, change: { ...request.change, title: '另一个标题' } }),
    { code: 'request-conflict' });

  chat.close();
  const restarted = env.connect();
  const again = restarted.items(projectId);
  assert.deepEqual(again.getRevision({ projectId, requestId: request.requestId }), pending);
  const approved = again.approveRevision(request);
  assert.equal(approved.status, 'applied');
  assert.equal(approved.appliedRevision, 1);
  assert.equal(approved.itemId, pending.itemId);
  assert.deepEqual(again.get({ projectId, itemId: pending.itemId })?.tasks,
    [firstCheck, { ...first, accepted: false, acceptanceState: 'pending' }]);
  const rename = { projectId, requestId: 'rename', expectedRevision: 1,
    change: { kind: 'revise' as const, itemId: pending.itemId, title: '改过的标题', addTasks: [second] } };
  again.proposeRevision(rename);
  again.approveRevision(rename);
  assert.equal(again.get({ projectId, itemId: pending.itemId })?.revision, 2);
  assert.deepEqual(again.approveRevision(request), approved);
  assert.deepEqual(again.proposeRevision(request), approved);
  assert.equal(again.list({ projectId }).length, 1);
  assert.deepEqual(again.get({ projectId, itemId: pending.itemId })?.tasks,
    [firstCheck, { ...first, accepted: false, acceptanceState: 'pending' },
      { ...second, accepted: false, acceptanceState: 'pending' }]);
});

test('approval uses the recorded revision, rolls back partial writes, and permits an exact retry', (t) => {
  const env = fixture();
  t.after(() => env.close());
  const { alpha: projectId, chat } = env;
  const items = chat.items(projectId);
  const itemId = createItem(items, projectId, 'create', [first]);
  const later = env.connect().items(projectId);
  const obsolete = { projectId, requestId: 'stale', expectedRevision: 1,
    change: { kind: 'revise' as const, itemId, title: '旧修订' } };
  const update = { projectId, requestId: 'current', expectedRevision: 1,
    change: { kind: 'revise' as const, itemId, title: '当前修订', addTasks: [second] } };
  const original = items.get({ projectId, itemId });
  const pending = later.proposeRevision(update);
  items.proposeRevision(obsolete);

  chat.db.exec(`CREATE TEMP TRIGGER fail_work_item_approval BEFORE UPDATE ON work_item_revisions
    BEGIN SELECT RAISE(ABORT, 'approval write interrupted'); END`);
  assert.throws(() => items.approveRevision(update), /approval write interrupted/);
  assert.deepEqual(later.get({ projectId, itemId }), original);
  assert.deepEqual(later.getRevision(update), pending);
  chat.db.exec('DROP TRIGGER fail_work_item_approval');

  const applied = later.approveRevision(update);
  assert.deepEqual(items.approveRevision(update), applied);
  const forgedApproval = { ...obsolete, expectedRevision: 2 };
  assert.throws(() => items.approveRevision(forgedApproval), { code: 'revision-conflict' });
  assert.equal(items.get({ projectId, itemId })?.title, '当前修订');
  assert.equal(items.get({ projectId, itemId })?.tasks.length, 2);
});

test('closing requires evidence against each original task and archiving preserves the item and receipts', (t) => {
  const env = fixture();
  t.after(() => env.close());
  const { alpha: projectId, chat } = env;
  const items = chat.items(projectId);
  const itemId = createItem(items, projectId, 'create', [first, second, firstCheck, secondCheck]);
  const target = { projectId, itemId, expectedRevision: 1 };
  const closure = { projectId, requestId: 'close', expectedRevision: 1, change: { kind: 'close' as const, itemId } };
  items.proposeRevision(closure);
  assert.throws(() => items.approveRevision(closure), { code: 'unaccepted-tasks', pendingTaskIds: ['task-1', 'task-2'] });
  const firstEvidence = { ...target, taskId: 'task-1', runId: 'first-run' };
  const firstRun = checkRun(firstEvidence, 'check-1');
  env.runs.set(firstEvidence.runId, { ...firstRun, checkTaskId: 'check-2' });
  assert.throws(() => items.recordTaskAcceptance(firstEvidence), { code: 'evidence-conflict' });
  assert.throws(() => items.recordTaskAcceptance({ ...firstEvidence, runId: ' \n ' }), { code: 'invalid-input' });
  env.runs.set(firstEvidence.runId, firstRun);
  const accepted = items.recordTaskAcceptance(firstEvidence);
  assert.equal(accepted.runId, firstEvidence.runId);
  assert.deepEqual(items.recordTaskAcceptance(firstEvidence), accepted);
  const competing = { ...firstEvidence, runId: 'competing-run' };
  env.runs.set(competing.runId, checkRun(competing, 'check-1'));
  assert.throws(() => items.recordTaskAcceptance(competing), { code: 'task-conflict' });
  assert.throws(() => items.approveRevision(closure), { code: 'unaccepted-tasks', pendingTaskIds: ['task-2'] });
  const secondEvidence = { ...target, taskId: 'task-2', runId: 'second-run' };
  env.runs.set(secondEvidence.runId, checkRun(secondEvidence, 'check-2'));
  items.recordTaskAcceptance(secondEvidence);
  env.runs.set(firstEvidence.runId, { ...firstRun, sourceDigest: 'changed-host-record' });
  assert.throws(() => items.approveRevision(closure), { code: 'unaccepted-tasks', pendingTaskIds: ['task-1'] });
  env.runs.set(firstEvidence.runId, firstRun);
  assert.equal(items.approveRevision(closure).appliedRevision, 2);
  assert.equal(items.get(target)?.status, 'closed');
  assert.doesNotMatch(JSON.stringify(items.get(target)), /first-run/);

  const archive = { projectId, requestId: 'archive', expectedRevision: 2, change: { kind: 'archive' as const, itemId } };
  items.proposeRevision(archive);
  assert.equal(items.approveRevision(archive).appliedRevision, 3);
  assert.deepEqual(items.list({ projectId }), []);
  assert.equal(items.list({ projectId, includeArchived: true })[0]?.id, itemId);
  const afterRestart = env.connect().items(projectId);
  assert.equal(afterRestart.get(target)?.status, 'closed');
  assert.ok(afterRestart.get(target)?.archivedAt);
  assert.equal(originalTask(afterRestart, target, 'task-1').accepted, true);
  assert.deepEqual(afterRestart.getTaskAcceptance({ ...target, taskId: 'task-1' }), accepted);
  assert.deepEqual(afterRestart.recordTaskAcceptance(firstEvidence), accepted);
});

test('rejects unknown projects, cross-item references, blank requirements, and model-supplied acceptance', (t) => {
  const env = fixture();
  t.after(() => env.close());
  const { alpha, beta, chat } = env;
  const items = chat.items(alpha);
  const both = chat.items(alpha, beta);
  const betaItem = createItem(both, beta, 'create', [{ ...first, id: 'other-project-task' }]);
  const alphaItem = createItem(items, alpha, 'create', [first, firstCheck]);
  const other = createItem(items, alpha, 'create-other', [{ ...second, id: 'other-item-task' }]);
  assert.throws(() => items.list({ projectId: beta }), { code: 'project-out-of-scope' });
  assert.throws(() => both.list({ projectId: 'unknown' }), { code: 'project-out-of-scope' });
  assert.throws(() => both.list({ projectId: '../escape' }), { code: 'invalid-input' });
  assert.equal(both.get({ projectId: alpha, itemId: betaItem }), null);
  assert.throws(() => items.approveRevision({ projectId: beta, requestId: 'create' }), { code: 'project-out-of-scope' });

  const base = { projectId: alpha, expectedRevision: 1 };
  for (const taskId of ['other-project-task', 'other-item-task', 'check-1']) {
    assert.throws(() => items.proposeRevision({ ...base, requestId: `foreign-${taskId}`,
      change: { kind: 'revise', itemId: alphaItem, addTasks: [{ ...firstCheck, id: 'wrong', taskId }] } }),
    { code: 'task-conflict' });
  }
  const wrongScope = { ...base, itemId: other, taskId: 'other-item-task', runId: 'wrong-item-run' };
  env.runs.set(wrongScope.runId, checkRun({ ...wrongScope, itemId: alphaItem }, 'check-1'));
  assert.throws(() => items.recordTaskAcceptance(wrongScope), { code: 'evidence-conflict' });
  for (const task of [{ ...second, originalText: '\t\n ' }, { ...second, doneWhen: '' },
    { ...second, evidenceRef: 'model-claimed-evidence' }]) {
    assert.throws(() => items.proposeRevision({ ...base, requestId: 'invalid-task',
      change: { kind: 'revise', itemId: alphaItem, addTasks: [task] } }), { code: 'invalid-input' });
  }
  assert.equal(items.getRevision({ projectId: alpha, requestId: 'invalid-task' }), null);
  assert.equal(items.get({ projectId: alpha, itemId: alphaItem })?.tasks.length, 2);
  const registered = projectStore(chat.db);
  assert.ok(registered.remove(alpha));
  assert.throws(() => items.get({ projectId: alpha, itemId: alphaItem }), { code: 'project-out-of-scope' });
});

/** Make a successful offline host check with evidence the client never supplies. */
function checkRun(input: { projectId: string; itemId: string; taskId: string; expectedRevision: number }, checkTaskId: string): WorkItemCheckRun {
  return { projectId: input.projectId, itemId: input.itemId, taskId: input.taskId, checkTaskId,
    itemRevision: input.expectedRevision, command: 'fixture check', exitCode: 0,
    sourceDigest: 'fixture-source-digest', protectionDigest: 'fixture-protection-digest' };
}

test('approved requirement changes stale receipts, while title no-ops and exact replays leave revision and history intact', t => {
  const env = fixture();
  t.after(() => env.close());
  const { alpha: projectId, chat, runs } = env;
  const items = chat.items(projectId);
  const itemId = createItem(items, projectId, 'create', [first, firstCheck]);
  const initial = { projectId, itemId, taskId: 'task-1', expectedRevision: 1, runId: 'run-revision-one' };
  runs.set(initial.runId, checkRun(initial, 'check-1'));
  const receipt = items.recordTaskAcceptance(initial);
  const noOp = { projectId, requestId: 'same-title', expectedRevision: 1,
    change: { kind: 'revise' as const, itemId, title: '本地事项' } };
  items.proposeRevision(noOp);
  assert.equal(items.approveRevision(noOp).appliedRevision, 1);
  assert.equal(originalTask(items, initial, 'task-1').acceptanceState, 'accepted');

  const update = { projectId, requestId: 'scope-change', expectedRevision: 1,
    change: { kind: 'revise' as const, itemId, addTasks: [second, secondCheck] } };
  items.proposeRevision(update);
  assert.equal(items.approveRevision(update).appliedRevision, 2);
  assert.equal(originalTask(items, initial, 'task-1').acceptanceState, 'outdated');
  assert.equal(originalTask(items, initial, 'task-2').acceptanceState, 'pending');
  assert.deepEqual(items.recordTaskAcceptance(initial), receipt);
  assert.throws(() => items.recordTaskAcceptance({ ...initial, expectedRevision: 2 }), { code: 'evidence-conflict' });
  const close = { projectId, requestId: 'close-current', expectedRevision: 2, change: { kind: 'close' as const, itemId } };
  items.proposeRevision(close);
  assert.throws(() => items.approveRevision(close), { code: 'unaccepted-tasks', pendingTaskIds: ['task-1', 'task-2'] });

  const fresh = { ...initial, expectedRevision: 2, runId: 'run-revision-two' };
  runs.set(fresh.runId, checkRun(fresh, 'check-1'));
  const replacement = items.recordTaskAcceptance(fresh);
  assert.deepEqual(items.getWithAcceptanceHistory(fresh)?.receiptGroups.flat(), [receipt, replacement]);
  assert.deepEqual(items.recordTaskAcceptance(initial), receipt);
  assert.equal(originalTask(items, initial, 'task-1').acceptanceState, 'accepted');
  assert.throws(() => items.approveRevision(close), { code: 'unaccepted-tasks', pendingTaskIds: ['task-2'] });
});

test('legacy receipts remain readable but cannot satisfy any close, even at the exact revision', t => {
  const env = fixture();
  t.after(() => env.close());
  const { alpha: projectId, chat } = env;
  const items = chat.items(projectId);
  const itemId = createItem(items, projectId, 'legacy', [first, firstCheck]);
  chat.db.prepare(`UPDATE work_item_tasks SET accepted_check_id='check-1', evidence_ref='chat-turn:legacy',
    accepted_revision=1, accepted_at='2026-12-11T00:00:00.000Z' WHERE project_id=? AND item_id=? AND id='task-1'`)
    .run(projectId, itemId);
  assert.equal(originalTask(items, { projectId, itemId }, 'task-1').acceptanceState, 'unverified');
  const legacy = items.getTaskAcceptance({ projectId, itemId, taskId: 'task-1' });
  assert.ok(legacy && 'evidenceRef' in legacy);
  assert.equal(legacy.evidenceRef, 'chat-turn:legacy');
  const close = { projectId, requestId: 'close-legacy', expectedRevision: 1, change: { kind: 'close' as const, itemId } };
  items.proposeRevision(close);
  assert.throws(() => items.approveRevision(close), { code: 'unaccepted-tasks', pendingTaskIds: ['task-1'] });
  const current = { projectId, itemId, taskId: 'task-1', runId: 'legacy-replacement', expectedRevision: 1 };
  env.runs.set(current.runId, checkRun(current, 'check-1'));
  items.recordTaskAcceptance(current);
  assert.equal(items.getWithAcceptanceHistory(current)?.receiptGroups.flat().length, 2);
  assert.equal(items.approveRevision(close).appliedRevision, 2);
});
