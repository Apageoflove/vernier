/** Offline regression for requirement revisions, trusted task receipts and compaction recovery. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { test, type TestContext } from 'node:test';
import { compactionState } from '../../src/chat/compaction-guard.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { openRequirements, requirementLedger } from '../../src/chat/requirements-ledger.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { createWorkItemCheckRuns } from '../../src/chat/work-item-check-runs.ts';
import { createWorkItems } from '../../src/chat/work-items.ts';
import { createWorkItemsHttp } from '../../src/chat/work-items-http.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Keep the store, its WAL and all restart state together in an isolated fixture. */
function fixture(t: TestContext) {
  const runtime = mkdtempSync(join(tmpRoot, 'spec-evidence-'));
  let store = openChatStore(runtime);
  t.after(() => {
    store.db.close();
    rmSync(runtime, { recursive: true, force: true, maxRetries: 5 });
  });
  const project = projectStore(store.db).insert({ path: join(runtime, 'project') });
  const conversation = 'chat';
  store.db.prepare('INSERT INTO conversations VALUES(?,?,?)').run(conversation, '01', JSON.stringify({ project: project.path }));
  store.db.prepare('INSERT INTO turns VALUES(?,?,?,?)').run('turn', conversation, '01', '{}');
  return {
    get db() { return store.db; }, get store() { return store; }, project, conversation,
    /** Reopen the same SQLite file without sharing any statement handles. */
    reopen() { store.db.close(); store = openChatStore(runtime); },
  };
}

test('spec edits preserve the quote but never reuse an old revision or its completion', t => {
  const { db, conversation } = fixture(t);
  const ledger = requirementLedger(db);
  const { id } = ledger.add(conversation, 'turn', 'source', '修复登录');
  const done = ledger.update(conversation, { id, status: 'done', evidence: 'receipt A' }, false);
  assert.equal(done.revision, 1);
  const edited = ledger.update(conversation, { id, text: '改为修复退出' }, true);
  assert.equal(edited.quote, '修复登录');
  assert.equal(edited.status, 'open');
  assert.equal(edited.evidence, '');
  assert.equal(edited.revision, 2);
  const restored = ledger.update(conversation, { id, text: '修复登录' }, true);
  assert.equal(restored.revision, 3);
  assert.equal(ledger.update(conversation, { id, status: 'in_progress' }, false).revision, 3);
  const dropped = ledger.update(conversation, { id, status: 'dropped-by-user' }, true);
  assert.throws(() => ledger.update(conversation, { id, status: 'open' }, false), /取消/);
  assert.ok(ledger.update(conversation, { id, status: 'open' }, true).revision! > dropped.revision!);
});

const original = { kind: 'task' as const, id: 'task', originalText: '修复登录', doneWhen: '回归通过' };
const check = { kind: 'check' as const, id: 'check', taskId: 'task', originalText: '执行测试', doneWhen: '通过且无失败' };

/** Use the real host run store with a controlled snapshot, without executing commands or contacting a model. */
function services(env: ReturnType<typeof fixture>) {
  const { db, project } = env;
  const snapshot = { sourceDigest: 'source', protectionDigest: 'rules', environmentDigest: 'environment' };
  const runs = createWorkItemCheckRuns({ db, readSnapshot: () => snapshot });
  const items = createWorkItems({ db, canAccessProject: p => p.id === project.id, readCheckRun: runs.readCheckRun });
  const projectId = project.id;
  /** Issue a genuine SQLite receipt from an offline node-test observation. */
  function pass(itemId: string, itemRevision = 1) {
    const scope = { projectId, itemId, taskId: 'task', checkTaskId: 'check', itemRevision };
    const { runId } = runs.begin(scope);
    runs.finish({ runId, scope, execution: { argv: ['node', '--test'], exitCode: 0 },
      observation: { kind: 'node-test', passed: 1, failed: 0 } });
    return { projectId, itemId, taskId: 'task', expectedRevision: itemRevision, runId };
  }
  return { items, pass, snapshot, projectId, readCheckRun: runs.readCheckRun };
}

test('visible spec resolution follows the active branch without recycling sibling revisions', async t => {
  const { readSpecRequirement } = await import('../../src/chat/spec-evidence.ts');
  const { db, project, conversation } = fixture(t);
  const ledger = requirementLedger(db);
  const { id } = ledger.add(conversation, 'turn', 'source', '原要求');
  const resolve = () => readSpecRequirement(db, project.path, id);
  assert.equal(resolve()?.revision, 1);
  assert.equal(readSpecRequirement(db, join(project.path, 'other'), id), null);
  db.exec(`INSERT INTO turns VALUES('sibling', 'chat', '02', '{}')`);
  ledger.update(conversation, { id, text: '分支 A' }, true);
  assert.equal(resolve()?.revision, 2);
  db.exec(`UPDATE turns SET json='{"hidden":true}' WHERE id='sibling'`);
  assert.equal(resolve()?.revision, 1);
  ledger.update(conversation, { id, text: '分支 B' }, true);
  assert.equal(resolve()?.revision, 3);
  db.exec(`UPDATE turns SET json='{"undone":true}' WHERE id='turn'`);
  assert.equal(resolve(), null);
});

test('only a visible same-project requirement may bind an original task, including at approval', t => {
  const env = fixture(t);
  const { db, conversation } = env;
  const ledger = requirementLedger(db);
  const { items, projectId } = services(env);
  const { id: requirementId } = ledger.add(conversation, 'turn', 'source', '修复登录');
  const proposal = { projectId, requestId: 'create', expectedRevision: 0,
    change: { kind: 'create' as const, title: '登录', tasks: [{ ...original, requirementId }, check] } };
  const pending = items.proposeRevision(proposal);
  db.prepare('INSERT INTO conversations VALUES(?,?,?)').run('other', '01', JSON.stringify({ project: join(env.project.path, 'other') }));
  const other = ledger.add('other', null, 'source', '另一个项目').id;
  const cancelled = ledger.add(conversation, 'turn', 'source', '取消需求').id;
  ledger.update(conversation, { id: cancelled, status: 'dropped-by-user' }, true);
  for (const id of [other, cancelled, 'missing']) {
    assert.throws(() => items.proposeRevision({ ...proposal, requestId: id,
      change: { ...proposal.change, tasks: [{ ...original, requirementId: id }, check] } }), { code: 'task-conflict' });
  }
  assert.throws(() => items.proposeRevision({ ...proposal, requestId: 'forge',
    change: { ...proposal.change, tasks: [original, { ...check, requirementId } as typeof check] } }), { code: 'invalid-input' });
  db.exec(`UPDATE turns SET json='{"hidden":true}' WHERE id='turn'`);
  assert.throws(() => items.approveRevision(proposal), { code: 'task-conflict' });
  db.exec(`UPDATE turns SET json='{}' WHERE id='turn'`);
  ledger.update(conversation, { id: requirementId, text: '修改后的登录' }, true);
  assert.throws(() => items.approveRevision(proposal), { code: 'task-conflict' });
  assert.equal(items.get(pending), null);
});

test('a spec edit revokes old and in-flight runs until a new revision is approved and retested', t => {
  const env = fixture(t);
  const { items, projectId, pass } = services(env);
  const ledger = requirementLedger(env.db);
  const { id: requirementId } = ledger.add(env.conversation, 'turn', 'source', '修复登录');
  const create = { projectId, requestId: 'create', expectedRevision: 0,
    change: { kind: 'create' as const, title: '登录', tasks: [{ ...original, requirementId }, check] } };
  const { itemId } = items.proposeRevision(create);
  items.approveRevision(create);
  const scope = { projectId, itemId };
  const first = pass(itemId);
  const receipt = items.recordTaskAcceptance(first);
  assert.equal(receipt.requirementId, requirementId);
  assert.equal(receipt.requirementRevision, 1);
  const task = () => items.get(scope)!.tasks.find(entry => entry.kind === 'task')!;
  assert.equal(task().accepted, true);
  const pending = pass(itemId);
  ledger.update(env.conversation, { id: requirementId, text: '增加退出场景' }, true);
  assert.equal(task().acceptanceState, 'outdated');
  assert.throws(() => items.recordTaskAcceptance(pending), { code: 'evidence-conflict' });
  const close = { projectId, requestId: 'close', expectedRevision: 1, change: { kind: 'close' as const, itemId } };
  items.proposeRevision(close);
  assert.throws(() => items.approveRevision(close), { code: 'unaccepted-tasks', pendingTaskIds: ['task'] });
  const revise = { projectId, requestId: 'refresh', expectedRevision: 1, change: { kind: 'revise' as const, itemId,
    linkRequirements: [{ taskId: 'task', requirementId, requirementRevision: 2 }] } };
  items.proposeRevision(revise);
  assert.equal(items.approveRevision(revise).appliedRevision, 2);
  assert.equal(task().requirementRevision, 2);
  assert.equal(task().acceptanceState, 'outdated');
  const [unverified] = items.readSpecEvidence(env.conversation);
  assert.equal(unverified!.requirementRevision, 2);
  assert.equal(unverified!.runId, undefined, 'a receipt from the old wording must not be attributed to a new spec');
  assert.throws(() => items.recordTaskAcceptance({ ...pending, expectedRevision: 2 }), { code: 'evidence-conflict' });
  const second = items.recordTaskAcceptance(pass(itemId, 2));
  assert.equal(task().accepted, true);
  assert.deepEqual(items.getWithAcceptanceHistory(scope)!.receiptGroups, [[receipt, second]]);
  assert.equal(second.requirementRevision, 2);
});

test('closing keeps its historical audit while the live spec rechecks fingerprints and missing readers fail closed', t => {
  const env = fixture(t);
  const { items, projectId, pass, snapshot } = services(env);
  const ledger = requirementLedger(env.db, items.readSpecEvidence);
  const { id: requirementId } = ledger.add(env.conversation, 'turn', 'source', '修复登录');
  const create = { projectId, requestId: 'create', expectedRevision: 0,
    change: { kind: 'create' as const, title: '登录', tasks: [{ ...original, requirementId }, check] } };
  const { itemId } = items.proposeRevision(create);
  items.approveRevision(create);
  const run = pass(itemId);
  const receipt = items.recordTaskAcceptance(run);
  ledger.update(env.conversation, { id: requirementId, status: 'done', evidence: '验证成功' }, false);
  const close = { projectId, requestId: 'close', expectedRevision: 1, change: { kind: 'close' as const, itemId } };
  items.proposeRevision(close);
  items.approveRevision(close);
  assert.equal(ledger.list(env.conversation)[0]!.status, 'done');
  assert.equal(requirementLedger(env.db).list(env.conversation)[0]!.status, 'open');
  snapshot.sourceDigest = 'new-source';
  assert.equal(ledger.list(env.conversation)[0]!.status, 'open');
  const detail = items.getWithAcceptanceHistory({ projectId, itemId })!;
  assert.equal(detail.item.status, 'closed');
  assert.deepEqual(detail.receiptGroups, [[receipt]]);
  assert.equal(detail.item.tasks.find(entry => entry.kind === 'task')!.acceptanceState, 'accepted');
});

test('ledger completion depends on the exact active receipt set, not a claim or a previous passing revision', t => {
  const env = fixture(t);
  const { items, projectId, pass, snapshot } = services(env);
  const ledger = requirementLedger(env.db, items.readSpecEvidence);
  const { conversation } = env;
  const { id } = ledger.add(conversation, 'turn', 'source', '登录');
  const create = { projectId, requestId: 'create', expectedRevision: 0,
    change: { kind: 'create' as const, title: '登录', tasks: [{ ...original, requirementId: id }, check] } };
  const { itemId } = items.proposeRevision(create);
  items.approveRevision(create);
  const done = () => ledger.update(conversation, { id, status: 'done', evidence: '测试通过' }, false);
  assert.throws(done, /验收/);
  const first = pass(itemId);
  items.recordTaskAcceptance(first);
  done();
  const current = () => ledger.list(conversation)[0]!;
  assert.equal(current().status, 'done');
  assert.deepEqual(current().specEvidence, [{ projectId, itemId, taskId: 'task', itemRevision: 1,
    requirementId: id, requirementRevision: 1, acceptanceState: 'accepted', checkTaskId: 'check', runId: first.runId, receiptRevision: 1 }]);
  assert.deepEqual(items.readSpecEvidence('other'), []);
  assert.deepEqual(createWorkItems({ db: env.db, canAccessProject: () => false }).readSpecEvidence(conversation), []);
  snapshot.environmentDigest = 'new-environment';
  assert.equal(current().specEvidence![0].acceptanceState, 'outdated');
  assert.equal(current().status, 'open');
  assert.equal(current().evidence, '');
  assert.equal(openRequirements(ledger.list(conversation))[0]!.id, id);
  assert.throws(done, /验收/);
  const second = pass(itemId);
  items.recordTaskAcceptance(second);
  assert.equal(current().status, 'open', 'a replacement run cannot silently inherit an older completion');
  done();
  assert.equal(current().status, 'done');
  const revise = { projectId, requestId: 'rename', expectedRevision: 1,
    change: { kind: 'revise' as const, itemId, title: '增加登录场景' } };
  items.proposeRevision(revise);
  items.approveRevision(revise);
  const [stale] = current().specEvidence!;
  assert.equal(stale.itemRevision, 2);
  assert.equal(stale.receiptRevision, 1);
  assert.equal(stale.acceptanceState, 'outdated');
  assert.equal(current().status, 'open');
  assert.equal(current().quote, '登录');
});

test('linking existing tasks cannot inherit pre-link receipts or satisfy multiple tasks with one pass', t => {
  const env = fixture(t);
  const { items, projectId, pass } = services(env);
  assert.deepEqual(items.readSpecEvidence(env.conversation), [], 'an older chat may have no ledger yet');
  const ledger = requirementLedger(env.db, items.readSpecEvidence);
  const { id: requirementId } = ledger.add(env.conversation, 'turn', 'source', '修复登录');
  const create = { projectId, requestId: 'create', expectedRevision: 0,
    change: { kind: 'create' as const, title: '登录', tasks: [original, check, { ...original, id: 'second' }] } };
  const { itemId } = items.proposeRevision(create);
  items.approveRevision(create);
  const old = pass(itemId);
  items.recordTaskAcceptance(old);
  const revision = { projectId, requestId: 'attach', expectedRevision: 1,
    change: { kind: 'revise' as const, itemId, linkRequirements: ['task', 'second'].map(taskId =>
      ({ taskId, requirementId, requirementRevision: 1 })) } };
  items.proposeRevision(revision);
  items.approveRevision(revision);
  assert.throws(() => items.recordTaskAcceptance(old), { code: 'evidence-conflict' });
  assert.equal(items.readSpecEvidence(env.conversation)[0]!.runId, undefined);
  items.recordTaskAcceptance(pass(itemId, 2));
  assert.deepEqual(items.readSpecEvidence(env.conversation).map(link => link.acceptanceState), ['accepted', 'pending']);
  assert.throws(() => ledger.update(env.conversation, { id: requirementId, status: 'done', evidence: '部分完成' }, true), /验收/);
});

test('HTTP projects the approved link only, rejects forged links and never issues checks for stale wording', async t => {
  const env = fixture(t);
  const { items, projectId, pass, readCheckRun, snapshot } = services(env);
  const ledger = requirementLedger(env.db, items.readSpecEvidence);
  const { id: requirementId } = ledger.add(env.conversation, 'turn', 'source', '修复登录');
  const create = { projectId, requestId: 'http', expectedRevision: 0,
    change: { kind: 'create' as const, title: '登录', tasks: [{ ...original, requirementId }, check] } };
  const { itemId } = items.proposeRevision(create);
  items.approveRevision(create);
  const handler = createWorkItemsHttp({ store: env.store, canAccessProject: p => p.id === projectId,
    readCheckRun, configuredChecks: () => ['check'], runCheck: async () => assert.fail('stale task reached the checker') });
  /** Invoke only the local HTTP adapter, with the host reader revalidating each run. */
  async function request(part: string, body?: Record<string, unknown>) {
    let payload: unknown;
    const path = `/api/chat/work-items/${projectId}/items/${itemId}${part}`;
    const handled = await handler(path, { method: body ? 'POST' : 'GET' } as IncomingMessage, {
      readJson: async () => body ?? {}, send: async value => { payload = value; },
      fail(status, message) { throw Object.assign(new Error(message), { status }); },
    });
    assert.equal(handled, true);
    return payload;
  }
  const { runId, expectedRevision } = pass(itemId);
  const accept = '/tasks/task/accept';
  await assert.rejects(request(accept, { runId, expectedRevision, requirementId }), { status: 400 });
  const receipt = await request(accept, { runId, expectedRevision });
  assert.deepEqual(receipt, { projectId, itemId, taskId: 'task', checkTaskId: 'check', revision: 1,
    acceptedAt: items.getTaskAcceptance({ projectId, itemId, taskId: 'task' })!.acceptedAt,
    requirementId, requirementRevision: 1, runId, source: null, provenance: 'host-check-run' });
  const response = await request('') as { acceptanceHistory: unknown[] };
  assert.deepEqual(response.acceptanceHistory, [receipt]);
  snapshot.sourceDigest = 'changed';
  await assert.rejects(request(accept, { runId, expectedRevision }), { status: 409 });
  ledger.update(env.conversation, { id: requirementId, text: '登录过期' }, true);
  await assert.rejects(request('/tasks/task/checks/check/run', { expectedRevision }), { status: 409 });
});

test('two compaction snapshots and a database reopen recover exact wording, unfinished IDs and live evidence', async t => {
  const env = fixture(t);
  const { conversation } = env;
  const { items, projectId, pass } = services(env);
  const ledger = requirementLedger(env.db, items.readSpecEvidence);
  const originalText = '保留这一条原始要求'.repeat(260) + '（原文结尾）';
  const evidence = '精确测试记录'.repeat(400) + '（证据结尾）';
  const { id: requirementId } = ledger.add(conversation, 'turn', 'source-1', originalText);
  const { id: pending } = ledger.add(conversation, 'turn', 'source-2', '还有一项未验证');
  const create = { projectId, requestId: 'bind', expectedRevision: 0,
    change: { kind: 'create' as const, title: '登录', tasks: [{ ...original, requirementId }, check] } };
  const { itemId } = items.proposeRevision(create);
  items.approveRevision(create);
  const run = pass(itemId);
  items.recordTaskAcceptance(run);
  ledger.update(conversation, { id: requirementId, status: 'done', evidence }, false);
  const state = { rules: '', goal: null, todo: [], tools: ['ledger_read'], observedMcp: [], background: [] };
  const first = JSON.parse(compactionState({ ...state, includeRequirementText: true, requirements: ledger.list(conversation) }));
  assert.equal(first.requirements[0].specEvidence[0].runId, run.runId);
  assert.equal(first.requirements[0].sourceMessageId, 'source-1');
  assert.equal(first.requirements[0].revision, 1);
  assert.ok(first.requirements[0].text.length <= 300);
  assert.ok(first.requirements[0].evidence.length <= 200);
  const restricted = compactionState({ ...state, includeRequirementText: false, requirements: ledger.list(conversation) });
  assert.ok(!restricted.includes(run.runId) && !restricted.includes('精确测试记录') && !restricted.includes('原始要求'));
  ledger.update(conversation, { id: pending, status: 'blocked', evidence: '等待输入' }, false);
  const second = JSON.parse(compactionState({ ...state, includeRequirementText: true, requirements: ledger.list(conversation),
    visibleText: [originalText] }));
  assert.equal(second.requirements[0].text, undefined);
  assert.equal(second.requirements[1].status, 'blocked');
  assert.equal(second.requirements[1].evidence, '等待输入');
  env.reopen();
  const fresh = services(env);
  const restored = requirementLedger(env.db, fresh.items.readSpecEvidence);
  const entries = restored.list(conversation);
  assert.deepEqual(openRequirements(entries).map(item => item.id), [pending]);
  assert.equal(entries[0]!.text, originalText);
  assert.equal(entries[0]!.evidence, evidence);
  assert.equal(entries[0]!.specEvidence![0]!.runId, run.runId);
  assert.equal(entries[0]!.specEvidence![0]!.acceptanceState, 'accepted');
  const tool = restored.readTool(conversation);
  let offset: number | null = 0, text = '', proof = '';
  while (offset !== null) {
    const reply = await tool.execute('read', { id: second.requirements[0].id, offset }, undefined, undefined, {} as never);
    const page = JSON.parse((reply.content[0] as { text: string }).text);
    if (offset === 0) assert.equal(page.specEvidence[0].runId, run.runId);
    text += page.text;
    proof += page.evidence;
    offset = page.next;
  }
  assert.equal(text, originalText);
  assert.equal(proof, evidence);
  fresh.snapshot.protectionDigest = 'changed';
  assert.deepEqual(openRequirements(restored.list(conversation)).map(item => item.id), [requirementId, pending]);
});

test('two native offline Pi compactions preserve ledger sources, open work and proof across engine and SQLite close', async t => {
  const { createChatEngine } = await import('../../src/chat/engine.ts');
  const { ModelRuntime } = await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const { fauxAssistantMessage: answer, fauxProvider } = await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js');
  const base = mkdtempSync(join(tmpRoot, 'spec-pi-'));
  const runtime = join(base, 'runtime'), project = join(base, 'project');
  mkdirSync(project);
  const settings = defaultSettings();
  settings.compaction.enabled = false;
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{ id: 'a', contextWindow: 64000 }] });
  const model: ModelInfo = { id: 'fake/a', label: 'offline', providerId: 'fake', source: 'custom', api: 'openai-completions',
    toolCall: true, reasoning: false, vision: false, contextWindow: 64000, maxOutputTokens: 4096, pricing: null };
  const models: ModelCatalog = {
    list: () => [model], get: id => id === model.id ? model : null, pick: () => model, refresh: async () => [model],
    async register(r) { assert.ok(r instanceof ModelRuntime); r.registerNativeProvider(faux.provider); return r.getModel('fake', 'a'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  /** Force a fresh engine, session manager, event bus and database connection on each open. */
  function open() {
    const store = openChatStore(runtime);
    const engine = createChatEngine({ runtime, store, models, settings: () => settings, bus: createEventBus({ runtime }) });
    return { engine, store, async close() { await engine.close(); store.db.close(); } };
  }
  let session = open();
  t.after(async () => { await session.close(); rmSync(base, { recursive: true, force: true, maxRetries: 8 }); });
  const { id } = session.engine.createConversation({ project, permission: 'auto-edit', modelId: model.id });
  faux.setResponses([answer('ok'), answer('ok'), answer('summary one'), answer('ok'), answer('summary two')]);
  await session.engine.runToCompletion(id, { text: '修复登录原文；增加退出场景' });
  const [first, pending] = session.engine.ledger!(id, 'GET', {});
  session.engine.ledger!(id, 'PATCH', { id: first!.id, status: 'done', evidence: 'offline-receipt-17' });
  for (const prefix of ['one', 'two']) {
    await session.engine.runToCompletion(id, { text: prefix + 'abcdefgh '.repeat(12000) });
    await session.engine.compact(id);
  }
  const dir = join(runtime, 'chat', 'sessions', id);
  const file = readdirSync(dir).find(name => name.endsWith('.jsonl'))!;
  const summaries = readFileSync(join(dir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(entry => entry.type === 'compaction');
  assert.equal(summaries.length, 2);
  for (const summary of summaries) {
    const pinned = JSON.parse(summary.details.harnessState);
    assert.equal(pinned.requirements[0].sourceMessageId, first!.sourceMessageId);
    assert.equal(pinned.requirements[0].evidence, 'offline-receipt-17');
    assert.equal(pinned.requirements[1].id, pending!.id);
    assert.equal(pinned.requirements[1].status, 'open');
  }
  await session.close();
  session = open();
  const restored = session.engine.ledger!(id, 'GET', {});
  assert.equal(restored[0]!.quote, '修复登录原文');
  assert.equal(restored[0]!.evidence, 'offline-receipt-17');
  assert.equal(openRequirements(restored)[0]!.text, '增加退出场景');
  let request = '';
  faux.setResponses([ctx => { request = JSON.stringify(ctx.messages); return answer('ok'); }]);
  await session.engine.runToCompletion(id, { text: '继续' });
  for (const expected of ['修复登录原文', '增加退出场景', 'offline-receipt-17', pending!.id]) assert.ok(request.includes(expected), expected);
});
