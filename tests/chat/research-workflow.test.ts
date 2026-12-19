import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import type { ChatHttpHelpers } from '../../src/chat/http.ts';
import { createResearchHost, type ResearchHostAdapter, type ResearchModelAction } from '../../src/chat/research-workflow-host.ts';
import { handleResearchWorkflowRequest, type ResearchHttpOptions } from '../../src/chat/research-workflow-http.ts';
import { createResearchWorkflow, projectAcceptance, ResearchWorkflowError, type ResearchCandidate, type ResearchReceipt, type ResearchTask, type ResearchTrial } from '../../src/chat/research-workflow.ts';

const scope = { projectId: 'project-A', sessionId: 'session-A', runId: 'run-A' };
const comparison = { input: 'same fixture', budget: '100 ms', acceptance: 'same output' };
const candidates: ResearchCandidate[] = ['fast', 'slow'].map(id => ({
  id, title: id, rationale: 'Measure two implementations', conditions: 'Offline fixture', tradeoff: 'Runtime',
  evidence: [{ kind: 'experiment', source: 'fixtures/format.txt', observedAt: '2026-12-05', finding: 'Output is stable' }],
}));
const trial: ResearchTrial = { status: 'passed', version: 'fixture@1', steps: 'Read the same fixture', result: 'Expected result',
  gaps: 'Large inputs untested', evidence: ['fixture-result.txt'], isolation: 'synthetic' };
const planInput = { recommendation: 'fast', rationale: 'Equal output at lower cost', scope: 'Local formatter',
  acceptance: 'Fixture output matches', resources: 'Offline fixture', rollback: 'Restore previous formatter', markdown: '精确保留\r\n第二行  ' };
const writeTask: ResearchTask = { id: 'implement', role: 'implement', mode: 'write', dependsOn: [], tools: ['edit'], goal: 'Implement the formatter', acceptance: 'Fixture passes' };
const verifyTask: ResearchTask = { id: 'verify', role: 'verify', mode: 'verify', dependsOn: ['implement'], tools: ['read'], goal: 'Check fixture', acceptance: 'Record independent evidence' };
const passed: ResearchReceipt = { status: 'passed', handoff: { artifacts: ['fixture.txt'], conclusion: 'Fixture matches', evidence: ['fixture-result.txt'], gaps: [] } };
const fail = (status: number) => (error: unknown) => error instanceof ResearchWorkflowError && error.status === status;

function prepare(db: DatabaseSync) {
  const store = createResearchWorkflow(db);
  store.start(scope, 'Choose a formatter', comparison);
  store.alternatives(scope, candidates);
  store.recordTrial(scope, 'fast', trial);
  return store;
}

function submit(store: ReturnType<typeof createResearchWorkflow>) {
  store.recordTrial(scope, 'slow', { ...trial, status: 'failed', result: 'Exceeded the common budget' });
  return store.submitPlan(scope, planInput).plans.at(-1)!;
}

function approve(store: ReturnType<typeof createResearchWorkflow>) {
  const plan = submit(store);
  store.decideAsOperator(scope, plan.digest, 'approve', 'synthetic-user');
  store.submitGraph(scope, plan.digest, [writeTask, verifyTask]);
  return plan;
}

function adapter(overrides: Partial<ResearchHostAdapter> = {}): ResearchHostAdapter {
  return { authorize: () => true, dispatch: async () => passed, lookupReceipt: async () => 'unknown', ...overrides };
}

test('requires a trial for every candidate and hashes the exact UTF-8 plan snapshot', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  assert.throws(() => store.submitPlan(scope, planInput), fail(409));
  const plan = submit(store);
  assert.equal(plan.filename, 'plan.md');
  assert.equal(plan.digest, createHash('sha256').update(Buffer.from(plan.markdown, 'utf8')).digest('hex'));
  assert.ok(plan.markdown.endsWith(planInput.markdown));
  assert.match(plan.markdown, /Exceeded the common budget/);
  assert.equal(store.get(scope)?.status, 'awaiting_approval');
  assert.equal(store.claim(scope), null);
  assert.throws(() => store.submitGraph(scope, plan.digest, [writeTask, verifyTask]), fail(403));
  const identical = store.submitPlan(scope, planInput);
  assert.equal(identical.plans.length, 1);
  assert.equal(identical.plans[0]?.digest, plan.digest);
});

test('separates projects, sessions, and runs and invalidates stale approvals after revisions', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  const first = submit(store);
  store.start({ ...scope, sessionId: 'session-B' }, 'Separate question', comparison);
  store.start({ ...scope, projectId: 'project-B' }, 'Separate question', comparison);
  assert.equal(store.list(scope.projectId, scope.sessionId).length, 1);
  assert.throws(() => store.decideAsOperator({ ...scope, runId: 'wrong' }, first.digest, 'approve', 'synthetic-user'), fail(404));
  store.decideAsOperator(scope, first.digest, 'revise', 'synthetic-user');
  assert.equal(store.get(scope)?.status, 'research');
  const revised = store.submitPlan(scope, { ...planInput, markdown: '修订内容' }).plans.at(-1)!;
  assert.notEqual(revised.digest, first.digest);
  assert.throws(() => store.decideAsOperator(scope, first.digest, 'approve', 'synthetic-user'), fail(409));
  store.decideAsOperator(scope, revised.digest, 'reject', 'synthetic-user');
  assert.equal(store.get(scope)?.status, 'rejected');
  assert.equal(store.claim(scope), null);
  assert.equal(store.get(scope)?.trials.slow?.status, 'failed');
});

test('validates DAGs, serializes writes and hands off evidence to parallel verification tasks', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  const plan = submit(store);
  const host = createResearchHost(store, adapter());
  await assert.rejects(host.modelAction(scope, { action: 'approve' } as unknown as ResearchModelAction), fail(400));
  store.decideAsOperator(scope, plan.digest, 'approve', 'synthetic-user');
  assert.throws(() => store.submitGraph(scope, plan.digest, [{ ...writeTask, dependsOn: ['verify'] }, verifyTask]), /成环/);
  assert.throws(() => store.submitGraph(scope, plan.digest, [writeTask, { ...verifyTask, role: 'implement' }]), /独立验收/);
  assert.throws(() => store.submitGraph(scope, plan.digest, [{ ...writeTask, tools: ['Agent'] }, verifyTask]), /嵌套委派/);
  const graph = [writeTask, { ...writeTask, id: 'second-write' }, { ...verifyTask, dependsOn: ['implement', 'second-write'] },
    { ...verifyTask, id: 'review', role: 'review', dependsOn: ['implement', 'second-write'] }];
  store.submitGraph(scope, plan.digest, graph);
  const first = store.claim(scope)!;
  store.decideAsOperator(scope, plan.digest, 'approve', 'another-operator');
  assert.equal(store.get(scope)?.plans.at(-1)?.decision?.operatorId, 'synthetic-user');
  assert.equal(store.claim(scope), null);
  store.recordReceipt(scope, first.executionId, passed);
  const second = store.claim(scope)!;
  assert.equal(second.task.id, 'second-write');
  store.recordReceipt(scope, second.executionId, passed);
  const verify = store.claim(scope)!;
  const review = store.claim(scope)!;
  assert.deepEqual(verify.dependencies.implement, passed.handoff);
  assert.deepEqual(review.dependencies['second-write'], passed.handoff);
  store.recordReceipt(scope, verify.executionId, passed);
  assert.equal(store.recordReceipt(scope, review.executionId, passed).status, 'completed');
  assert.equal(store.recordReceipt(scope, review.executionId, passed).status, 'completed');
  assert.equal(store.claim(scope), null);
});

test('reopens awaiting approval and looks up a durable execution cursor without replaying unknown effects', async t => {
  const dir = mkdtempSync(join(tmpRoot, 'research-workflow-'));
  const file = join(dir, 'research.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let store = prepare(db);
  const plan = submit(store);
  db.close();
  db = new DatabaseSync(file);
  store = createResearchWorkflow(db);
  assert.equal(store.get(scope)?.status, 'awaiting_approval');
  assert.deepEqual(store.get(scope)?.plans.at(-1), plan);
  store.decideAsOperator(scope, plan.digest, 'approve', 'synthetic-user');
  store.submitGraph(scope, plan.digest, [writeTask, verifyTask]);
  const claim = store.claim(scope)!;
  db.close();
  db = new DatabaseSync(file);
  store = createResearchWorkflow(db);
  const lookups: string[] = [];
  let result: 'unknown' | 'safe-idempotent-replay' = 'unknown';
  const dispatched: string[] = [];
  const host = createResearchHost(store, adapter({
    lookupReceipt: async (_scope, id) => { lookups.push(id); return result; },
    dispatch: async task => { dispatched.push(task.executionId); return passed; },
  }));
  assert.equal((await host.recover(scope))?.status, 'blocked');
  assert.deepEqual(lookups, [claim.executionId]);
  assert.equal(await host.dispatchNext(scope), null);
  assert.deepEqual(dispatched, []);
  result = 'safe-idempotent-replay';
  await host.recover(scope);
  await host.dispatchNext(scope);
  assert.deepEqual(dispatched, [claim.executionId]);
  assert.equal((await host.dispatchNext(scope))?.status, 'completed');
});

test('prevents unauthorized dispatch and requires a new interactive approval after rework', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  const original = approve(store);
  const host = createResearchHost(store, adapter({ authorize: () => false, dispatch: async () => assert.fail('unauthorized dispatch') }));
  assert.equal((await host.dispatchNext(scope))?.status, 'blocked');
  const rework = store.submitPlan(scope, { ...planInput, markdown: 'A corrected plan' });
  assert.equal(rework.status, 'awaiting_approval');
  assert.equal(rework.plans[0]?.previousExecution?.[0]?.status, 'failed');
  assert.equal(await host.dispatchNext(scope), null);
  assert.throws(() => store.decideAsOperator(scope, original.digest, 'approve', 'synthetic-user'), fail(409));
});

test('operator routes validate digest and fail closed when trusted confirmation is unavailable', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  const plan = submit(store);
  const base = `/api/chat/conversations/${scope.sessionId}/research/${scope.runId}`;
  let sent: unknown;
  let input: Record<string, unknown> = { digest: plan.digest, decision: 'approve' };
  const helpers: ChatHttpHelpers = {
    readJson: async () => input, send: async value => { sent = value; }, call: async operation => operation(),
    fail: (status, message) => { throw Object.assign(new Error(message), { status }); }, securityHeaders: () => {},
  };
  const options: ResearchHttpOptions = { store, resolveProject: id => id === scope.sessionId ? scope.projectId : null };
  const request = (suffix: string, method: string) => handleResearchWorkflowRequest(options, base + suffix, { method } as IncomingMessage, helpers);
  await request('/plan', 'GET');
  assert.deepEqual(sent, plan);
  await assert.rejects(request('/decision', 'POST'), { status: 403 });
  input = { ...input, operatorId: 'spoofed' };
  await assert.rejects(request('/decision', 'POST'), { status: 400 });
  input = { digest: '0'.repeat(64), decision: 'approve' };
  await assert.rejects(request('/decision', 'POST'), { status: 409 });
  input = { digest: plan.digest, decision: 'approve' };
  let confirmations = 0;
  options.confirmOperator = intent => {
    confirmations++;
    assert.equal(intent.action, 'approve');
    if (intent.action === 'approve') assert.deepEqual(intent.plan, plan);
    return 'confirmed-local-user';
  };
  await request('/decision', 'POST');
  await request('/decision', 'POST');
  assert.equal(confirmations, 1);
  assert.equal(store.get(scope)?.plans.at(-1)?.decision?.operatorId, 'confirmed-local-user');
});

test('host-provided isolation receipt and operator cancellation stop dependent dispatch', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createResearchWorkflow(db);
  const host = createResearchHost(store, adapter({
    trial: async request => {
      assert.deepEqual(request.comparison, comparison);
      return trial;
    },
    dispatch: async (_claim, signal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { status: 'cancelled', handoff: { ...passed.handoff, conclusion: 'Cancelled by operator' } };
    },
  }));
  await host.modelAction(scope, { action: 'start', question: 'Choose a formatter', comparison });
  await host.modelAction(scope, { action: 'alternatives', candidates });
  await host.modelAction(scope, { action: 'trial', candidateId: 'fast' });
  approve(store);
  assert.equal(host.allowsProduction(scope), false);
  const running = host.dispatchNext(scope);
  await Promise.resolve();
  const executionId = store.get(scope)?.tasks[0]?.executionId;
  assert.ok(executionId);
  assert.equal(host.allowsProduction(scope, executionId, 'edit'), true);
  assert.equal(host.allowsProduction(scope, executionId, 'shell'), false);
  host.cancelAsOperator(scope);
  assert.equal(host.allowsProduction(scope, executionId), false);
  assert.equal((await running)?.status, 'cancelled');
  assert.equal(await host.dispatchNext(scope), null);
  assert.deepEqual(store.get(scope)?.tasks.map(task => task.status), ['cancelled', 'cancelled']);
});

test('projects acceptance per item: pending before pass, delivered versus verified, and the next action', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  const plan = submit(store);
  const pending = projectAcceptance(store.get(scope)!);
  assert.deepEqual(pending.operatorActions, ['approve', 'revise', 'reject']);
  assert.equal(pending.plan?.digest, plan.digest);
  assert.equal(pending.candidates.find(item => item.id === 'fast')?.recommended, true);
  assert.equal(pending.candidates.find(item => item.id === 'slow')?.trial?.status, 'failed');
  assert.equal(pending.nextItemId, null);
  assert.equal(pending.counts.total, 0);

  store.decideAsOperator(scope, plan.digest, 'approve', 'synthetic-user');
  store.submitGraph(scope, plan.digest, [writeTask, verifyTask]);
  const claim = store.claim(scope)!;
  const running = projectAcceptance(store.get(scope)!);
  const implement = running.items.find(item => item.taskId === 'implement')!;
  assert.equal(implement.status, 'running');
  assert.equal(implement.verified, 'none');
  assert.equal(implement.delivered, 'none');
  assert.deepEqual(implement.awaitingApproval, ['等待宿主回执']);
  assert.equal(implement.bound?.digest, plan.digest);
  assert.equal(implement.bound?.version, plan.version);
  assert.match(implement.next ?? '', /^等待宿主回执/);
  assert.equal(running.nextItemId, 'implement');
  assert.equal(running.counts.active, 1);
  assert.equal(running.counts.pending, 1);
  assert.deepEqual(running.operatorActions, ['cancel']);

  const failed: ResearchReceipt = { status: 'failed', handoff: { artifacts: ['fixture.txt'], conclusion: 'Fixture differs', evidence: ['fixture-result.txt'], gaps: ['换行被改写'] } };
  store.recordReceipt(scope, claim.executionId, failed);
  const blocked = projectAcceptance(store.get(scope)!);
  const afterFailure = blocked.items.find(item => item.taskId === 'implement')!;
  assert.equal(afterFailure.delivered, 'reported');
  assert.equal(afterFailure.verified, 'failed');
  assert.deepEqual(afterFailure.receipt?.gaps, ['换行被改写']);
  assert.deepEqual(afterFailure.awaitingApproval, ['等待操作者决定如何处理未解决项']);
  assert.match(afterFailure.next ?? '', /验收未通过（未解决项：换行被改写）/);
  assert.deepEqual(blocked.counts, { total: 2, passed: 0, failed: 1, cancelled: 0, pending: 1, unconfirmed: 0, active: 0 });
  assert.deepEqual(blocked.items.find(item => item.taskId === 'verify')?.dependsOn, [{ taskId: 'implement', status: 'failed', verified: 'failed' }]);
  assert.match(blocked.items.find(item => item.taskId === 'verify')?.next ?? '', /^等待依赖通过：implement/);
});

test('keeps superseded evidence out of the current version and never reuses a stale authorization', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  const first = approve(store);
  const host = createResearchHost(store, adapter({ roleSource: (_scope, role) => `内置角色 · ${role}` }));
  assert.equal((await host.dispatchNext(scope))?.status, 'executing');
  store.recordReceipt(scope, store.get(scope)!.tasks[0]!.executionId!, passed);
  assert.equal((await host.dispatchNext(scope))?.status, 'completed');
  const revised = store.submitPlan(scope, { ...planInput, markdown: '修订后的实施说明' });
  const plan = revised.plans.at(-1)!;
  assert.notEqual(plan.digest, first.digest);
  const projection = projectAcceptance(store.get(scope)!, role => `回退来源 · ${role}`);
  assert.equal(projection.plan?.digest, plan.digest);
  assert.equal(projection.plan?.decision, undefined);
  assert.equal(projection.items.length, 0, 'a new version starts with an empty acceptance list');
  assert.deepEqual(projection.superseded, [
    { planVersion: first.version, taskId: 'implement', status: 'passed', verified: 'passed' },
    { planVersion: first.version, taskId: 'verify', status: 'passed', verified: 'passed' },
  ]);
  assert.equal(await host.dispatchNext(scope), null);
  assert.throws(() => store.decideAsOperator(scope, first.digest, 'approve', 'synthetic-user'), fail(409));
  store.decideAsOperator(scope, plan.digest, 'approve', 'synthetic-user');
  store.submitGraph(scope, plan.digest, [writeTask, verifyTask]);
  assert.equal((await host.dispatchNext(scope))?.status, 'executing');
  const claim = store.get(scope)!.tasks[0]!.executionId!;
  assert.equal(projectAcceptance(store.get(scope)!, role => `回退来源 · ${role}`).items[0]?.roleSource, '内置角色 · implement',
    'the host that authorized the execution is the recorded owner, and a later lookup does not overwrite it');
  store.recordReceipt(scope, claim, passed);
  const done = projectAcceptance(store.get(scope)!, role => `回退来源 · ${role}`);
  assert.equal(done.items[0]?.roleSource, '内置角色 · implement');
  assert.deepEqual(done.operatorActions, ['dispatch', 'cancel']);
  assert.equal(done.nextItemId, 'verify');
  assert.equal(done.items[0]?.next, null);
});

test('runs disjoint write domains in parallel and keeps intersecting ones serial', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  const plan = submit(store);
  store.decideAsOperator(scope, plan.digest, 'approve', 'synthetic-user');
  const write = (id: string, writePaths: string[]): ResearchTask => ({ ...writeTask, id, writePaths });
  assert.throws(() => store.submitGraph(scope, plan.digest, [{ ...writeTask, writePaths: ['src/a.ts'] }, { ...verifyTask, writePaths: ['src/b.ts'] }]), /只有写任务/);
  assert.throws(() => store.submitGraph(scope, plan.digest, [write('a', ['../outside.ts']), { ...verifyTask, dependsOn: ['a'] }]), /项目相对文件路径/);
  store.submitGraph(scope, plan.digest, [
    write('left', ['src/left']), write('right', ['src/right/one.ts']), write('nested', ['src/right']),
    { ...verifyTask, dependsOn: ['left', 'right', 'nested'] },
  ]);
  const left = store.claim(scope)!;
  const right = store.claim(scope)!;
  assert.deepEqual([left.task.id, right.task.id], ['left', 'right']);
  assert.deepEqual(left.taskWritePaths, ['src/left']);
  assert.equal(store.claim(scope), null, 'src/right intersects the active src/right/one.ts domain');
  store.recordReceipt(scope, left.executionId, passed);
  assert.equal(store.claim(scope), null, 'src/right still intersects the active src/right/one.ts domain');
  store.recordReceipt(scope, right.executionId, passed);
  const nested = store.claim(scope)!;
  assert.equal(nested.task.id, 'nested');
  assert.equal(store.claim(scope), null);
  store.recordReceipt(scope, nested.executionId, passed);
  const verify = store.claim(scope)!;
  assert.deepEqual(Object.keys(verify.dependencies), ['left', 'right', 'nested']);
});

test('product routes expose acceptance, fail closed without approval, and advance only an approved version', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = prepare(db);
  const plan = submit(store);
  let sent: unknown;
  const helpers: ChatHttpHelpers = {
    readJson: async () => ({}), send: async value => { sent = value; }, call: async operation => operation(),
    fail: (status, message) => { throw Object.assign(new Error(message), { status }); }, securityHeaders: () => {},
  };
  const dispatched: string[] = [];
  const host = createResearchHost(store, adapter({
    dispatch: async claim => { dispatched.push(claim.task.id); return passed; },
    roleSource: (_scope, role) => `内置角色 · ${role}`,
  }));
  const options: ResearchHttpOptions = {
    store, host, resolveProject: id => id === scope.sessionId ? scope.projectId : null,
    advance: scope => host.advance(scope),
  };
  const request = (suffix: string, method: string, body: Record<string, unknown> = {}) => handleResearchWorkflowRequest(options,
    `/api/chat/conversations/${scope.sessionId}/research${suffix}`, { method } as IncomingMessage, { ...helpers, readJson: async () => body });
  await request('', 'GET');
  assert.equal((sent as ReturnType<typeof projectAcceptance>[])[0]?.plan?.digest, plan.digest);
  await request(`/${scope.runId}/acceptance`, 'GET');
  assert.deepEqual((sent as ReturnType<typeof projectAcceptance>).operatorActions, ['approve', 'revise', 'reject']);
  await assert.rejects(request(`/${scope.runId}/advance`, 'POST'), { status: 403 });
  assert.deepEqual(dispatched, []);
  options.confirmOperator = () => 'confirmed-local-user';
  await request(`/${scope.runId}/decision`, 'POST', { digest: plan.digest, decision: 'approve' });
  store.submitGraph(scope, plan.digest, [writeTask, verifyTask]);
  await request(`/${scope.runId}/acceptance`, 'GET');
  assert.deepEqual((sent as ReturnType<typeof projectAcceptance>).operatorActions, ['dispatch', 'cancel']);
  assert.equal((sent as ReturnType<typeof projectAcceptance>).items[0]?.roleSource, '内置角色 · implement');
  await assert.rejects(request(`/${scope.runId}/advance`, 'POST'), { status: 400 });
  await assert.rejects(request(`/${scope.runId}/advance`, 'POST', { digest: 'f'.repeat(64) }), { status: 409 });
  assert.deepEqual(dispatched, []);
  await request(`/${scope.runId}/advance`, 'POST', { digest: plan.digest });
  assert.deepEqual([...dispatched].sort(), ['implement', 'verify']);
  const finished = sent as ReturnType<typeof projectAcceptance>;
  assert.equal(finished.status, 'completed');
  assert.equal(finished.counts.passed, 2);
  assert.equal(finished.nextItemId, null);
  assert.deepEqual(finished.items.map(item => item.verified), ['passed', 'passed']);
  await assert.rejects(request(`/${scope.runId}/advance`, 'GET'), { status: 405 });
});

test('reopening a run shows the original evidence and the next item, and recovery never replays unknown effects', async t => {
  const dir = mkdtempSync(join(tmpRoot, 'research-acceptance-'));
  const file = join(dir, 'research.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let store = prepare(db);
  approve(store);
  const claim = store.claim(scope)!;
  db.close();
  db = new DatabaseSync(file);
  store = createResearchWorkflow(db);
  const lookups: string[] = [];
  const dispatched: string[] = [];
  const host = createResearchHost(store, adapter({
    lookupReceipt: async (_scope, id) => { lookups.push(id); return 'unknown'; },
    dispatch: async task => { dispatched.push(task.task.id); return passed; },
  }));
  const reopened = host.acceptance(scope)!;
  assert.equal(reopened.items[0]?.status, 'running');
  assert.equal(reopened.items[0]?.executionId, claim.executionId);
  assert.deepEqual(host.acceptance({ ...scope, runId: 'missing' }), null);
  const reconciled = (await host.advance(scope))!;
  assert.deepEqual(lookups, [claim.executionId]);
  assert.deepEqual(dispatched, [], 'an unknown effect is never replayed');
  assert.equal(reconciled.status, 'blocked');
  assert.equal(reconciled.counts.unconfirmed, 1);
  assert.equal(reconciled.items[0]?.verified, 'unconfirmed');
  assert.equal(reconciled.items[0]?.delivered, 'none');
  assert.deepEqual(reconciled.items[0]?.awaitingApproval, ['等待对账核实回执，再由操作者决定是否重放']);
  assert.match(reconciled.items[0]?.next ?? '', /^回执待核实/);
});
