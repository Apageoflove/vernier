/** Exercise the trusted host check service: typed issuance, observed execution, scoped reads, and HTTP fail-closed. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ChatHttpHelpers } from '../../src/chat/http.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { openChatStore } from '../../src/chat/store.ts';
import { createWorkItemCheckService } from '../../src/chat/work-item-check-service.ts';
import { createWorkItemsHttp } from '../../src/chat/work-items-http.ts';
import { createWorkItems } from '../../src/chat/work-items.ts';
import { tmpRoot } from '../helpers/platform.ts';

const tasks = [
  { kind: 'task', id: 'task-1', originalText: '交付输出', doneWhen: '检查通过' },
  { kind: 'check', id: 'check-1', taskId: 'task-1', originalText: '运行检查', doneWhen: '退出码为零且有测试通过' },
] as const;

/** Trusted fixture adapter: it really executes the vector and reports runner-observed test counts. */
function observingChecker(counts: { passed: number; failed: number } = { passed: 2, failed: 0 }) {
  return async ({ argv, imageRoot, scope }: { argv: readonly string[]; imageRoot: string;
    scope: { projectId: string; itemId: string } }) => {
    assert.ok(scope.projectId && scope.itemId);
    assert.ok(fs.statSync(imageRoot).isDirectory());
    const child = spawnSync(argv[0]!, argv.slice(1), { cwd: imageRoot, windowsHide: true, timeout: 5000 });
    return { exitCode: child.status, observation: { kind: 'node-test' as const, ...counts } };
  };
}

/** Own a real project directory, an external runtime, and a protected file inside the project. */
function fixture(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpRoot, 'check-service-')));
  const runtime = join(base, 'runtime');
  const projectRoot = join(base, 'project');
  fs.mkdirSync(runtime);
  fs.mkdirSync(projectRoot);
  fs.writeFileSync(join(projectRoot, 'source.ts'), 'export const value = 1;\n');
  fs.writeFileSync(join(projectRoot, 'policy.md'), '受保护约定 v1\n');
  const store = openChatStore(runtime);
  const projects = projectStore(store.db);
  const project = projects.insert({ path: projectRoot });
  const other = projects.insert({ path: join(base, 'other') });
  const items = createWorkItems({ db: store.db, canAccessProject: candidate => candidate.id === project.id });
  const proposal = { projectId: project.id, requestId: 'create', expectedRevision: 0,
    change: { kind: 'create' as const, title: '宿主检查', tasks: [...tasks] } };
  items.proposeRevision(proposal);
  const { itemId } = items.approveRevision(proposal);
  const scope = { projectId: project.id, itemId, taskId: 'task-1', checkTaskId: 'check-1', itemRevision: 1 };
  const plan = { argv: [process.execPath, '-e', 'process.exit(0)'] };
  const service = createWorkItemCheckService({
    db: store.db, canAccessProject: candidate => candidate.id === project.id,
    runtimeRoot: runtime, protectionFiles: ['policy.md'], outputDirectories: [],
    environment: { platform: 'win32', arch: 'x64', nodeVersion: '24.16.0' },
    checker: observingChecker(),
  });
  t.after(() => {
    store.db.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  return { base, runtime, projectRoot, store, project, other, items, itemId, scope, plan, service };
}

/** Invoke the route adapter exactly as the authenticated dispatcher would. */
async function route(handle: ReturnType<typeof createWorkItemsHttp>, path: string, method = 'GET', body: Record<string, unknown> = {}) {
  const socket = new Socket();
  const request = new IncomingMessage(socket);
  request.method = method;
  let payload: unknown;
  const helpers: ChatHttpHelpers = {
    readJson: async () => body, send: async value => { payload = value; },
    async call(operation) { return await operation(); },
    fail(status, message) { throw Object.assign(new Error(message), { status }); },
    securityHeaders() {},
  };
  try {
    const handled = await handle(path, request, helpers);
    return { status: handled ? 200 : 404, payload };
  } catch (error) {
    if (!(error instanceof Error) || !('status' in error)) throw error;
    return { status: (error as { status: number }).status, payload: { error: error.message } };
  } finally {
    socket.destroy();
  }
}

test('issues only for the current open item scope and seals a passed run from observed execution', async t => {
  const env = fixture(t);
  const { service, scope, plan, projectRoot } = env;
  await assert.rejects(() => service.runCheck({ ...scope, itemRevision: 2 }, plan), /修订|revision/i);
  await assert.rejects(() => service.runCheck({ ...scope, checkTaskId: 'task-1' }, plan), /检查|check/i);
  await assert.rejects(() => service.runCheck({ ...scope, projectId: env.other.id }, plan), /范围|scope/i);
  await assert.rejects(() => service.runCheck(scope, { ...plan, argv: [] }), /argv/i);
  await assert.rejects(() => service.runCheck(scope, { ...plan, argv: ['cmd.exe', '/c', 'echo ok'] }), /shell|命令/i);

  const run = await service.runCheck(scope, plan);
  assert.equal(run.status, 'passed');
  assert.deepEqual(run.execution?.argv, plan.argv);
  assert.equal(run.execution?.exitCode, 0);
  assert.ok(run.finishedAt);
  const evidence = service.readCheckRun(run.runId);
  assert.ok(evidence);
  assert.equal(evidence.exitCode, 0);
  assert.match(evidence.sourceDigest, /^[a-f0-9]{64}$/);

  fs.writeFileSync(join(projectRoot, 'source.ts'), 'export const value = 2;\n');
  assert.equal(service.readCheckRun(run.runId), null);
  assert.equal(service.getRun(run.runId)?.status, 'passed');
});

test('the checker receives a disposable candidate image bound to the started snapshot', async t => {
  const { project, scope, plan, store, runtime, projectRoot } = fixture(t);
  let issuedRoot = '';
  const service = createWorkItemCheckService({
    db: store.db, canAccessProject: candidate => candidate.id === project.id,
    runtimeRoot: runtime, protectionFiles: ['policy.md'], outputDirectories: [],
    environment: { platform: 'win32', arch: 'x64', nodeVersion: '24.16.0' },
    checker: async ({ imageRoot }) => {
      issuedRoot = imageRoot;
      assert.notEqual(imageRoot, projectRoot);
      fs.writeFileSync(join(projectRoot, 'source.ts'), 'changed during the check');
      assert.equal(fs.readFileSync(join(imageRoot, 'source.ts'), 'utf8'), 'export const value = 1;\n');
      return { exitCode: 0, observation: { kind: 'node-test', passed: 1, failed: 0 } };
    },
  });
  const run = await service.runCheck(scope, plan);
  assert.ok(issuedRoot);
  assert.equal(run.status, 'expired');
  assert.equal(fs.existsSync(issuedRoot), false);
});

test('the authenticated run endpoint accepts only the current item revision and host check ID', async t => {
  const { project, service, scope, plan, store } = fixture(t);
  let launches = 0;
  const handler = createWorkItemsHttp({
    store, canAccessProject: candidate => candidate.id === project.id,
    readCheckRun: service.readCheckRun, listCheckRuns: service.listCheckRuns,
    configuredChecks: () => ['check-1'],
    runCheck: input => { launches++; assert.deepEqual(input, scope); return service.runCheck(input, plan); },
  });
  const base = `/api/chat/work-items/${project.id}/items/${scope.itemId}`;
  const endpoint = base + '/tasks/task-1/checks/check-1/run';
  assert.equal((await route(handler, endpoint, 'POST', { expectedRevision: 1, argv: [] })).status, 400);
  assert.equal((await route(handler, endpoint, 'POST', { expectedRevision: 2 })).status, 409);
  assert.equal((await route(handler, endpoint.replace('check-1', 'other'), 'POST', { expectedRevision: 1 })).status, 404);
  assert.equal(launches, 0);
  const result = await route(handler, endpoint, 'POST', { expectedRevision: 1 });
  assert.equal(result.status, 200);
  assert.equal(launches, 1);
  const detail = await route(handler, base);
  assert.deepEqual((detail.payload as { configuredChecks: string[] }).configuredChecks, ['check-1']);
});

test('refuses zero-test, failed, and self-reported receipts even when the process exits zero', async t => {
  const env = fixture(t);
  const { scope, plan, store, project, runtime } = env;
  for (const counts of [{ passed: 0, failed: 0 }, { passed: 3, failed: 1 }]) {
    const service = createWorkItemCheckService({
      db: store.db, canAccessProject: candidate => candidate.id === project.id,
      runtimeRoot: runtime, protectionFiles: ['policy.md'], outputDirectories: [],
      environment: { platform: 'win32', arch: 'x64', nodeVersion: '24.16.0' },
      checker: observingChecker(counts),
    });
    const run = await service.runCheck(scope, plan);
    assert.equal(run.status, 'uncertified', JSON.stringify(counts));
    assert.equal(run.execution?.exitCode, 0);
    assert.deepEqual(run.observation, { kind: 'node-test', ...counts });
    assert.equal(service.readCheckRun(run.runId), null);
  }
  const unassembled = createWorkItemCheckService({
    db: store.db, canAccessProject: candidate => candidate.id === project.id,
    runtimeRoot: runtime, protectionFiles: ['policy.md'], outputDirectories: [],
    environment: { platform: 'win32', arch: 'x64', nodeVersion: '24.16.0' },
  });
  // No port: refuse before any snapshot read, database write, or execution.
  await assert.rejects(() => unassembled.runCheck(scope, plan), /port|装配|assembled/i);
  assert.ok(!unassembled.listCheckRuns({ projectId: scope.projectId, itemId: scope.itemId })
    .some(entry => entry.status === 'passed'));
  const failing = await env.service.runCheck(scope, { ...plan, argv: [process.execPath, '-e', 'process.exit(3)'] });
  assert.equal(failing.status, 'failed');
  assert.equal(failing.execution?.exitCode, 3);
  assert.equal(env.service.readCheckRun(failing.runId), null);
});

test('drift between start and finish expires the run and blocks acceptance and closure', async t => {
  const env = fixture(t);
  const { service, scope, plan, projectRoot, items, project } = env;
  const drifting = createWorkItemCheckService({
    db: env.store.db, canAccessProject: candidate => candidate.id === project.id,
    runtimeRoot: env.runtime, protectionFiles: ['policy.md'], outputDirectories: [],
    environment: { platform: 'win32', arch: 'x64', nodeVersion: '24.16.0' },
    checker: async ({ argv }) => {
      const child = spawnSync(argv[0]!, argv.slice(1), { windowsHide: true, timeout: 5000 });
      fs.writeFileSync(join(projectRoot, 'source.ts'), 'export const value = 99;\n');
      return { exitCode: child.status, observation: { kind: 'node-test' as const, passed: 2, failed: 0 } };
    },
  });
  const run = await drifting.runCheck(scope, plan);
  assert.equal(run.status, 'expired');
  assert.equal(run.execution?.exitCode, 0);
  assert.equal(drifting.readCheckRun(run.runId), null);
  const wired = createWorkItems({ db: env.store.db, canAccessProject: candidate => candidate.id === project.id,
    readCheckRun: drifting.readCheckRun });
  assert.throws(() => wired.recordTaskAcceptance({ projectId: scope.projectId, itemId: scope.itemId,
    taskId: scope.taskId, expectedRevision: 1, runId: run.runId }), { code: 'evidence-not-found' });
  void items;
});

test('snapshot read failure leaves issuance unverified and never accepts', async t => {
  const env = fixture(t);
  const { service, scope, plan, projectRoot } = env;
  fs.rmSync(join(projectRoot, 'policy.md'));
  await assert.rejects(() => service.runCheck(scope, plan), /snapshot|快照/i);
  assert.equal(service.listCheckRuns({ projectId: scope.projectId, itemId: scope.itemId }).length, 0);
});

test('detail lists bounded scoped check runs and accept binds only trusted current-scope runs', async t => {
  const env = fixture(t);
  const { service, scope, plan, project, items, store } = env;
  const handle = createWorkItemsHttp({ store, canAccessProject: candidate => candidate.id === project.id,
    readCheckRun: service.readCheckRun, listCheckRuns: service.listCheckRuns });
  const base = `/api/chat/work-items/${project.id}`;
  const detail = `${base}/items/${scope.itemId}`;
  const accept = `${detail}/tasks/task-1/accept`;

  const empty = await route(handle, detail);
  assert.equal(empty.status, 200);
  assert.deepEqual((empty.payload as { checkRuns: unknown[] }).checkRuns, []);

  const run = await service.runCheck(scope, plan);
  const listed = await route(handle, detail);
  const checkRuns = (listed.payload as { checkRuns: unknown[] }).checkRuns;
  assert.equal(checkRuns.length, 1);
  assert.deepEqual(checkRuns[0], { runId: run.runId, taskId: 'task-1', checkTaskId: 'check-1',
    itemRevision: 1, finishedAt: run.finishedAt, status: 'passed' });

  assert.equal((await route(handle, `${detail}/check-runs`, 'POST', { argv: ['node'] })).status, 404);
  assert.equal((await route(handle, `${detail}/runs`, 'POST', { runId: run.runId })).status, 404);
  assert.equal((await route(handle, accept, 'POST', { expectedRevision: 1, runId: 'forged-run' })).status, 404);
  assert.equal((await route(handle, accept, 'POST', { expectedRevision: 1, runId: run.runId,
    command: 'node', exitCode: 0 })).status, 400);

  const accepted = await route(handle, accept, 'POST', { expectedRevision: 1, runId: run.runId });
  assert.equal(accepted.status, 200);
  assert.match(JSON.stringify(accepted.payload), /host-check-run/);
  const after = await route(handle, detail);
  assert.match(JSON.stringify(after.payload), /"acceptanceState":"accepted"/);

  const foreign = createWorkItemsHttp({ store, canAccessProject: candidate => candidate.id === env.other.id,
    readCheckRun: service.readCheckRun, listCheckRuns: service.listCheckRuns });
  assert.equal((await route(foreign, detail)).status, 403);
});

test('closed items keep their frozen close receipts while current drift is reported alongside', async t => {
  const env = fixture(t);
  const { service, scope, plan, project, store, items, projectRoot } = env;
  const wired = createWorkItems({ db: store.db, canAccessProject: candidate => candidate.id === project.id,
    readCheckRun: service.readCheckRun });
  const run = await service.runCheck(scope, plan);
  wired.recordTaskAcceptance({ projectId: scope.projectId, itemId: scope.itemId, taskId: scope.taskId,
    expectedRevision: 1, runId: run.runId });
  const close = { projectId: scope.projectId, requestId: 'close', expectedRevision: 1,
    change: { kind: 'close' as const, itemId: scope.itemId } };
  wired.proposeRevision(close);
  assert.equal(wired.approveRevision(close).appliedRevision, 2);

  fs.writeFileSync(join(projectRoot, 'source.ts'), 'export const value = 3;\n');
  const handle = createWorkItemsHttp({ store, canAccessProject: candidate => candidate.id === project.id,
    readCheckRun: service.readCheckRun, listCheckRuns: service.listCheckRuns });
  const detail = await route(handle, `/api/chat/work-items/${project.id}/items/${scope.itemId}`);
  assert.equal(detail.status, 200);
  const payload = JSON.stringify(detail.payload);
  assert.match(payload, /"status":"closed"/);
  assert.match(payload, /"acceptanceState":"accepted"/);
  const checkRuns = (detail.payload as { checkRuns: { status: string }[] }).checkRuns;
  assert.equal(checkRuns[0]?.status, 'expired');
  await assert.rejects(() => service.runCheck(scope, plan), /关闭|归档|closed|inactive/i);
  void items;
});

test('a revision change while the checker runs prevents certification and keeps the raw exit', async t => {
  const env = fixture(t);
  const { scope, plan, project, store, runtime, items } = env;
  const racing = createWorkItemCheckService({
    db: store.db, canAccessProject: candidate => candidate.id === project.id,
    runtimeRoot: runtime, protectionFiles: ['policy.md'], outputDirectories: [],
    environment: { platform: 'win32', arch: 'x64', nodeVersion: '24.16.0' },
    checker: async ({ argv }) => {
      const child = spawnSync(argv[0]!, argv.slice(1), { windowsHide: true, timeout: 5000 });
      const revise = { projectId: scope.projectId, requestId: 'race', expectedRevision: 1,
        change: { kind: 'revise' as const, itemId: scope.itemId, title: '执行中修订' } };
      items.proposeRevision(revise);
      items.approveRevision(revise);
      return { exitCode: child.status, observation: { kind: 'node-test' as const, passed: 2, failed: 0 } };
    },
  });
  const run = await racing.runCheck(scope, plan);
  assert.notEqual(run.status, 'passed');
  assert.equal(run.execution?.exitCode, 0);
  assert.equal(racing.readCheckRun(run.runId), null);
  const entries = racing.listCheckRuns({ projectId: scope.projectId, itemId: scope.itemId });
  assert.equal(entries[0]?.status, 'uncertified');
});

test('same-revision fingerprint drift shows a host receipt as outdated while legacy stays unverified', async t => {
  const env = fixture(t);
  const { service, scope, plan, project, store, projectRoot } = env;
  const wired = createWorkItems({ db: store.db, canAccessProject: candidate => candidate.id === project.id,
    readCheckRun: service.readCheckRun });
  const run = await service.runCheck(scope, plan);
  wired.recordTaskAcceptance({ projectId: scope.projectId, itemId: scope.itemId, taskId: scope.taskId,
    expectedRevision: 1, runId: run.runId });
  assert.equal(wired.get({ projectId: scope.projectId, itemId: scope.itemId })?.tasks[0]?.kind === 'task' &&
    (wired.get({ projectId: scope.projectId, itemId: scope.itemId })?.tasks[0] as { acceptanceState: string }).acceptanceState,
    'accepted');
  fs.writeFileSync(join(projectRoot, 'source.ts'), 'export const value = 7;\n');
  const detail = wired.get({ projectId: scope.projectId, itemId: scope.itemId });
  const task = detail?.tasks[0];
  assert.ok(task?.kind === 'task');
  assert.equal(task.acceptanceState, 'outdated');
  void store;
});
