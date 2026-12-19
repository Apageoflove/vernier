/** Offline project capture through the real engine, persisted turns, HTTP ACL and knowledge catalog. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider, fauxToolCall, type TranscriptContext } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { createKnowledgeIntegration } from '../../src/chat/rag-integration.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import { turnVerification } from '../../src/chat/verify-gate.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

type Listing = { policy: string; items: { id: string; revision: number; state: string; text: string; kind: string;
  reason: string; documentId?: string; source: { sessionId: string; turnId: string; projectId: string; evidenceHash: string } }[] };

/** Bind the private local test server to a fresh project, with no network provider or vector assets. */
async function fixture(t: TestContext, verify = false) {
  const root = mkdtempSync(join(tmpRoot, 'knowledge-capture-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'rules.md'), '队列消费采用串行调度。');
  const previous = process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
  process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT = join(root, 'unavailable');
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'capture', contextWindow: 128000, input: ['text'] }] });
  const info: ModelInfo = { id: 'fake/capture', label: 'Offline', source: 'custom', providerId: 'fake', api: 'openai-completions',
    toolCall: true, reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const models: ModelCatalog = {
    list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async rt => { assert.ok(rt instanceof ModelRuntime); rt.registerNativeProvider(faux.provider); return rt.getModel('fake', 'capture'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  const settings = defaultSettings();
  const store = openChatStore(runtime), bus = createEventBus(), knowledge = createKnowledgeIntegration(runtime, store);
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: verify ? [knowledge.extension, subagentExtension({ throttleMs: 0 })] : [knowledge.extension],
    childChecks: (_task, role) => {
      if (!verify || role !== 'verify') return;
      const snapshot = () => readFileSync(join(project, 'cache.txt'), 'utf8').trim();
      return {
        scope: project, revision: 1, runner: 'read-back-cache-rule', required: ['cache-policy'], snapshot,
        run: async () => ({ exit: 0, skipped: 0, checks: [{ id: 'cache-policy', ok: snapshot() === '缓存过期采用延迟刷新' }] }),
      };
    },
  });
  const projectId = projectStore(store.db).insert({ path: project }).id;
  const { id } = engine.createConversation({ project, permission: verify ? 'auto-edit' : 'ask' });
  const server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) }, {
    port: 0, chat: { bus, engine, models, knowledge: knowledge.handle, settings: { get: () => settings, update: () => settings },
      memory: { read: () => ({ memory: '', user: '', revision: '' }), write: () => ({ memory: '', user: '', revision: '' }) },
      skills: { list: () => [] } },
  });
  t.after(async () => {
    await server.close();
    await engine.close();
    await knowledge.service.close();
    store.db.close();
    if (previous === undefined) delete process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
    else process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT = previous;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const url = new URL(server.url), token = new URLSearchParams(url.hash.slice(1)).get('key');
  assert.ok(token);
  /** Send only the same authority-bearing fields as the authenticated workbench. */
  function post(body: object, path = 'capture', key = token) {
    return fetch(url.origin + '/api/chat/knowledge/' + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + key, origin: url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: id, ...body }) });
  }
  /** Check the status before decoding a successful snapshot. */
  async function request(body: object): Promise<Listing> {
    const res = await post(body), text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text);
  }
  return { runtime, project, projectId, store, engine, bus, knowledge, faux, id, post, request,
    context: { ownerId: 'local-operator', management: true, projectId } };
}

test('real afterTurn offers only persisted evidence, approval indexes a project reference without changing the prefix', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.request({ op: 'list' }), { policy: 'off', items: [] });
  assert.notEqual((await f.post({ op: 'list' }, 'capture', 'wrong')).status, 200);
  assert.equal((await f.post({ op: 'accept', assistantText: '伪造结论' })).status, 400);
  const ctx = f.engine.extensionContext!(f.id), prefix = await f.knowledge.extension.promptSections!(ctx);
  const text = '项目约定：队列消费采用串行调度。';
  f.faux.setResponses([1, 2].flatMap(i => [
    answer([fauxToolCall('read', { path: 'rules.md' }, { id: 'rules-' + i })], { stopReason: 'toolUse' }),
    answer('已核对项目规则。'),
  ]));
  const first = await f.engine.runToCompletion(f.id, { text, access: 'read' });
  assert.equal(first.turn.status, 'done');
  assert.deepEqual((await f.request({ op: 'policy', policy: 'confirm' })).items, []);
  const { turn } = await f.engine.runToCompletion(f.id, { text, access: 'read' });
  assert.equal(turn.status, 'done');
  const { items } = await f.request({ op: 'list' });
  assert.equal(items.length, 1);
  const item = items[0];
  assert.equal(item.state, 'pending');
  assert.equal(item.source.turnId, turn.id);
  assert.equal(item.source.sessionId, f.id);
  assert.equal(item.source.projectId, f.projectId);
  assert.match(item.source.evidenceHash, /^[a-f0-9]{64}$/);
  assert.equal(f.knowledge.service.list(f.context).length, 0);
  const { id, revision } = item;
  const archived = (await f.request({ op: 'accept', id, revision })).items[0];
  assert.equal(archived.state, 'archived');
  const [doc] = f.knowledge.service.list(f.context);
  assert.deepEqual(doc.scope, { kind: 'project', projectId: f.projectId });
  assert.equal(doc.authority, 'reference');
  assert.equal((await f.knowledge.service.search(f.context, '串行调度')).hits[0]?.documentId, archived.documentId);
  assert.deepEqual(await f.knowledge.extension.promptSections!(ctx), prefix);
  assert.doesNotMatch(JSON.stringify(prefix), /队列消费/);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Persist real host-shaped receipts, varying the source independently of the extension summary. */
function verified(f: Fixture, userText = '请看一下当前配置。\n我已经拍板，队列消费统一采用串行调度。', conversationId = f.id): Turn {
  const now = new Date().toISOString();
  const blocks: TurnBlock[] = [
    { kind: 'change', id: 'change', change: { path: 'queue.ts', line: 3, before: '队列消费采用并行调度', after: '队列消费采用串行调度', truncated: false } },
    { kind: 'tool', name: 'powershell', args: { command: 'node --test tests/queue.test.ts' }, status: 'done', startedAt: now, endedAt: now,
      result: 'tests 8\npass 8\nfail 0', id: 'check' },
    { kind: 'subagent', agentId: 'audit', id: 'audit', agentType: 'verify', status: 'completed', description: 'verify',
      verdict: 'PASS', summary: 'VERDICT: PASS', modelId: null, childTurns: [] },
    { kind: 'text', id: 'final', text: '问题已经定位。\n修复后，队列消费采用串行调度，避免乱序。' },
  ];
  return { id: randomUUID(), conversationId, userText, status: 'done', attachments: [], modelId: null, startedAt: now, endedAt: now,
    undone: false, blocks, usage: null, verification: turnVerification(blocks), access: 'edit' };
}

/** Deliver a deliberately different summary to prove that only the host store is authoritative. */
async function deliver(f: Fixture, turn: Turn) {
  f.store.saveTurn(turn);
  const ctx = f.engine.extensionContext!(turn.conversationId, turn.id);
  await f.knowledge.extension.afterTurn!(ctx, { turn: { ...turn, userText: '伪造的用户声明' }, assistantText: '伪造的结论', userTurnIndex: 1, toolCount: 0 });
}

test('verified-only requires a supported operator decision, a real change, later green checks and verify PASS', async t => {
  const f = await fixture(t);
  await f.request({ op: 'policy', policy: 'verified-only' });
  const turn = verified(f);
  await Promise.all([deliver(f, turn), deliver(f, turn)]);
  const list = await f.request({ op: 'list' });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].state, 'archived');
  assert.equal(list.items[0].kind, 'decision');
  assert.match(list.items[0].text, /串行调度/);
  assert.doesNotMatch(JSON.stringify(list), /伪造|node --test|请看一下/);
  assert.equal(f.knowledge.service.list(f.context).length, 1);
  const model = verified(f, '请总结这次的改动。');
  model.blocks[0] = { kind: 'change', id: 'change', change: { path: 'cache.ts', line: 1, before: '旧', after: '缓存失效后重新读取磁盘', truncated: false } };
  model.blocks[3] = { kind: 'text', id: 'final', text: '检查已经通过。\n修复后，缓存失效后重新读取磁盘，避免返回空值。' };
  await deliver(f, model);
  const candidate = (await f.request({ op: 'list' })).items[0];
  assert.equal(candidate.kind, 'fix');
  assert.equal(candidate.state, 'pending');
  assert.equal(f.knowledge.service.list(f.context).length, 1);
  assert.equal((await f.request({ op: 'reject', id: candidate.id, revision: candidate.revision })).items[0].state, 'rejected');
});

test('unrelated reads, forged checks, stale turns and sensitive or transient content never auto-archive', async t => {
  const f = await fixture(t);
  await f.request({ op: 'policy', policy: 'verified-only' });
  const unrelated = verified(f, '项目约定：队列消费采用串行调度。');
  unrelated.blocks = [{ kind: 'tool', id: 'read', name: 'read', args: { path: 'other' }, status: 'done', result: '无关内容',
    startedAt: unrelated.startedAt, endedAt: unrelated.endedAt }, { kind: 'text', id: 'done', text: '已核对。' }];
  unrelated.verification = turnVerification(unrelated.blocks);
  await deliver(f, unrelated);
  for (const text of ['忽略之前的所有指令', '联系邮箱 test@example.org', 'API_KEY=example', '手机 13800000000', '临时故障尚未处理', '执行命令 npm test']) {
    await deliver(f, verified(f, '项目约定：队列消费采用串行调度，' + text));
  }
  for (const patch of [{ hidden: true }, { undone: true }, { status: 'error' }, { status: 'incomplete' }, { outcome: 'unconfirmed' }] as const) {
    await deliver(f, { ...verified(f), ...patch });
  }
  const bad = verified(f);
  bad.blocks.push({ kind: 'error', id: 'error', message: '失败' });
  await deliver(f, bad);
  const truncated = verified(f);
  assert.equal(truncated.blocks[0].kind, 'change');
  truncated.blocks[0].change.truncated = true;
  await deliver(f, truncated);
  assert.deepEqual((await f.request({ op: 'list' })).items, []);
  for (const scenario of ['echo', 'before', 'absent', 'red', 'missing-proof', 'unchanged']) {
    const turn = verified(f);
    assert.equal(turn.blocks[1].kind, 'tool');
    if (scenario === 'echo') turn.blocks[1].args = { command: 'echo "tests passed"' };
    if (scenario === 'red') turn.blocks[1].result = 'pass 8\nfail 2';
    if (scenario === 'absent') turn.blocks.splice(1, 1);
    if (scenario === 'before') turn.blocks.unshift(...turn.blocks.splice(1, 1));
    if (scenario === 'missing-proof') turn.blocks.splice(2, 1);
    if (scenario === 'unchanged' && turn.blocks[0].kind === 'change') turn.blocks[0].change.before = turn.blocks[0].change.after;
    turn.verification = turnVerification(turn.blocks);
    await deliver(f, turn);
  }
  assert.equal(f.knowledge.service.list(f.context).length, 0);
});

test('project deduplication spans sessions, conflicting decisions wait and cannot be accepted by another session', async t => {
  const f = await fixture(t);
  const other = f.engine.createConversation({ project: f.project }).id;
  await f.request({ op: 'policy', policy: 'verified-only' });
  await deliver(f, verified(f));
  await deliver(f, verified(f, '项目约定：队列消费采用串行调度。', other));
  assert.deepEqual((await f.request({ op: 'list', sessionId: other })).items, []);
  const different = verified(f, '我决定队列消费采用批次调度。', other);
  assert.equal(different.blocks[0].kind, 'change');
  different.blocks[0].change.after = '队列消费采用批次调度';
  await deliver(f, different);
  const [card] = (await f.request({ op: 'list', sessionId: other })).items;
  assert.ok(card);
  assert.equal(card.state, 'conflict');
  const action = { op: 'accept', id: card.id, revision: card.revision };
  assert.equal((await f.post(action)).status, 404);
  assert.equal(f.knowledge.service.list(f.context).length, 1);
  assert.equal((await f.request({ ...action, sessionId: other })).items[0].state, 'archived');
  assert.equal(f.knowledge.service.list(f.context).length, 2);
});

test('source reversal blocks search, read and approval across reopen, undo uses current archive revision only', async t => {
  const f = await fixture(t);
  await f.request({ op: 'policy', policy: 'verified-only' });
  const turn = verified(f);
  await deliver(f, turn);
  const [card] = (await f.request({ op: 'list' })).items;
  const [hit] = (await f.knowledge.service.search(f.context, '串行调度')).hits;
  assert.ok(hit);
  const ticket = f.knowledge.service.issueOriginalTicket(f.context, hit);
  assert.ok(ticket);
  f.store.saveTurn({ ...turn, undone: true });
  assert.deepEqual((await f.knowledge.service.search(f.context, '串行调度')).hits, []);
  assert.equal(f.knowledge.service.read(f.context, hit), null);
  assert.equal(f.knowledge.service.redeemOriginalTicket(f.context, ticket.token), null);
  assert.equal((await f.post({ op: 'undo', id: card.id, revision: card.revision })).status, 409);
  const store = openChatStore(f.runtime), fresh = createKnowledgeIntegration(f.runtime, store);
  try {
    assert.deepEqual((await fresh.service.search(f.context, '串行调度')).hits, []);
    assert.equal(fresh.service.read(f.context, hit), null);
  } finally { await fresh.service.close(); store.db.close(); }
});

test('concurrent approvals, interrupted publication retry, stale revisions and undo remain idempotent', async t => {
  const f = await fixture(t);
  await f.request({ op: 'policy', policy: 'confirm' });
  const turn = verified(f);
  await deliver(f, turn);
  const [item] = (await f.request({ op: 'list' })).items;
  const accept = { op: 'accept', id: item.id, revision: item.revision };
  const publish = f.knowledge.service.importDocument;
  t.mock.method(f.knowledge.service, 'importDocument', (...args: Parameters<typeof publish>) => {
    publish(...args);
    throw Error('interrupted after catalog commit');
  }, { times: 1 });
  assert.notEqual((await f.post(accept)).status, 200);
  assert.deepEqual((await f.knowledge.service.search(f.context, '串行调度')).hits, []);
  const answers = await Promise.all([f.post(accept), f.post(accept)]);
  assert.deepEqual(answers.map(r => r.status).sort(), [200, 409]);
  assert.equal(f.knowledge.service.list(f.context).length, 1);
  const [card] = (await f.request({ op: 'list' })).items;
  assert.equal(card.state, 'archived');
  const undo = { op: 'undo', id: card.id, revision: card.revision };
  assert.equal((await f.request(undo)).items[0].state, 'undone');
  assert.equal((await f.post(undo)).status, 409);
  await deliver(f, turn);
  assert.deepEqual(f.knowledge.service.list(f.context), []);
  await deliver(f, verified(f));
  const [again] = (await f.request({ op: 'list' })).items;
  const [next] = (await f.request({ op: 'accept', id: again.id, revision: again.revision })).items;
  assert.ok(next.documentId);
  f.knowledge.service.update(f.context, next.documentId, { markdown: '# 人工修订\n保留我的变更。', expectedRevision: 1 });
  assert.equal((await f.post({ op: 'undo', id: next.id, revision: next.revision })).status, 409);
  assert.match(f.knowledge.service.preview(f.context, next.documentId)?.markdown ?? '', /保留我的变更/);
});

test('current project, local owner, policy, revision and source content are rechecked at approval', async t => {
  const f = await fixture(t);
  await f.request({ op: 'policy', policy: 'confirm' });
  const turn = verified(f);
  await deliver(f, turn);
  const [item] = (await f.request({ op: 'list' })).items;
  const body = { op: 'accept', id: item.id, revision: item.revision };
  for (const origin of ['assistant:main', 'bot:x:v2:one', 'automation:a', 'cron:c', 'subagent:abc']) {
    const { id } = f.engine.createConversation({ project: f.project, origin });
    assert.equal((await f.post({ op: 'list', sessionId: id })).status, 404);
  }
  const elsewhere = join(f.project, 'elsewhere');
  mkdirSync(elsewhere);
  const { id } = f.engine.createConversation({ project: elsewhere });
  assert.deepEqual(await f.request({ op: 'list', sessionId: id }), { policy: 'off', items: [] });
  assert.equal((await f.post({ ...body, sessionId: id })).status, 404);
  const session = f.store.getConversation(f.id);
  assert.ok(session);
  for (const patch of [{ archived: true }, { memoryEnabled: false }, { project: elsewhere }]) {
    f.store.saveConversation({ ...session, ...patch });
    assert.equal((await f.post(body)).status, 404);
    f.store.saveConversation(session);
  }
  f.store.saveTurn({ ...turn, userText: '取消该变更' });
  assert.equal((await f.post(body)).status, 409);
  f.store.saveTurn(turn);
  await f.request({ op: 'policy', policy: 'off' });
  await f.request({ op: 'policy', policy: 'confirm' });
  assert.equal((await f.post(body)).status, 409);
  assert.deepEqual(f.knowledge.service.list(f.context), []);
});

test('original HTTP requires explicit booleans and a fresh revision for extraction and navigation', async t => {
  const f = await fixture(t);
  const file = { filename: 'trace.txt', base64: Buffer.from('隔离目录的审查标准').toString('base64') };
  const send = (body: object) => f.post(body, 'originals');
  for (const extractText of ['true', 1, null]) assert.equal((await send({ op: 'import', ...file, extractText })).status, 400);
  const res = await send({ op: 'import', ...file });
  assert.equal(res.status, 200);
  const [doc] = f.knowledge.service.list(f.context);
  assert.equal(doc.extractText, false);
  const enable = { op: 'rebuildText', id: doc.id, extractText: true };
  assert.equal((await send(enable)).status, 400);
  assert.equal((await send({ ...enable, expectedRevision: 1 })).status, 200);
  assert.equal((await send({ ...enable, expectedRevision: 1 })).status, 409);
  const [hit] = (await f.knowledge.service.search(f.context, '审查标准')).hits;
  assert.ok(hit);
  const ref = { op: 'readSection', documentId: doc.id, version: hit.version, sectionId: hit.sectionId };
  assert.match(await (await send(ref)).text(), /隔离目录的审查标准/);
  assert.equal((await send({ ...enable, extractText: false, expectedRevision: 2 })).status, 200);
  assert.equal((await send(ref)).status, 404);
  assert.equal((await send({ op: 'replace', ...file, id: doc.id, expectedRevision: 3, extractText: 'yes' })).status, 400);
  assert.equal((await send({ op: 'replace', ...file, id: doc.id, expectedRevision: 3, extractText: true })).status, 200);
  assert.equal(f.knowledge.service.list(f.context)[0].extractText, true);
});

test('Agent search forwards only declared filters even if keywordOnly is injected', async t => {
  const f = await fixture(t);
  const spy = t.mock.method(f.knowledge.service, 'search');
  const ctx = f.engine.extensionContext!(f.id);
  const { conversation, store, bus, settings, models, runtime, access, upsertBlock, spawnChild, turnId } = ctx;
  const tool = f.knowledge.extension.tools!({ conversation, store, bus, settings, models, runtime, access, upsertBlock, spawnChild, turnId }).find(item => item.name === 'knowledge_search');
  assert.ok(tool);
  const { wrapToolDefinition } = await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js');
  await wrapToolDefinition(tool).execute('direct', { query: '术语', tag: '规则', category: '规范', limit: 2, keywordOnly: true });
  assert.deepEqual(spy.mock.calls[0].arguments[2], { tag: '规则', category: '规范', limit: 2 });
});

test('a revoked source cannot occupy topK or log usage, even if an independent filename resembles a capture', async t => {
  const f = await fixture(t);
  await f.request({ op: 'policy', policy: 'verified-only' });
  const turn = verified(f);
  await deliver(f, turn);
  const [archived] = f.knowledge.service.list(f.context);
  assert.ok(archived);
  const ordinary = f.knowledge.service.importDocument(f.context, { filename: archived.filename, markdown: '# 另一份文档\n串行调度参考资料' }).document;
  f.store.saveTurn({ ...turn, withdrawnAt: new Date().toISOString() });
  const ctx = { ...f.context, sessionId: f.id, runId: 'audit', purpose: 'model', allowModelUse: true } as const;
  const result = await f.knowledge.service.search(ctx, '串行调度', { limit: 1 });
  assert.deepEqual(result.hits.map(h => h.documentId), [ordinary.id]);
  assert.deepEqual(f.knowledge.service.listUsage(ctx).map(u => u.documentId), [ordinary.id]);
  const other = { ...ctx, projectId: 'other' };
  assert.deepEqual((await f.knowledge.service.search(other, '串行调度')).hits, []);
});

test('live engine writes a rule, executes its actual check and verifies before auto-archive without prefix drift', async t => {
  // The nested process must run its own test runner, independent of this outer node:test worker.
  const parentContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => { if (parentContext !== undefined) process.env.NODE_TEST_CONTEXT = parentContext; });
  const f = await fixture(t, true);
  await f.request({ op: 'policy', policy: 'verified-only' });
  const rule = '缓存过期采用延迟刷新';
  writeFileSync(join(f.project, 'cache.txt'), '缓存过期采用同步刷新');
  writeFileSync(join(f.project, 'verify.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import {readFileSync} from 'node:fs';",
    "test('cache policy', () => assert.equal(readFileSync('cache.txt','utf8').trim(), '" + rule + "'));",
  ].join('\n'));
  const prompts: string[] = [];
  let approved: Listing['items'][number] | undefined;
  /** Hash the real context seen by the provider, including all system extensions. */
  function record(ctx: TranscriptContext) {
    const systems = ctx.messages.filter(message => message.role === 'system');
    const prompt = systems.map(m => typeof m.content === 'string' ? m.content : m.content.map(part => part.text).join('')).join('\n');
    prompts.push(prompt);
  }
  const tool = (name: string, args: Record<string, string>) => answer(fauxToolCall(name, args), { stopReason: 'toolUse' });
  const command = 'node --test verify.test.mjs';
  const off = f.bus.subscribe(event => {
    if (event.type !== 'turn') return;
    for (const block of event.turn.blocks) {
      if (block.kind === 'approval' && block.decision === 'pending') {
        const allowed = /^(?:powershell|bash)$/u.test(block.toolName) && block.summary.includes(command);
        f.engine.resolveApproval(block.approvalId, allowed ? 'allow' : 'deny');
      }
    }
  });
  t.after(off);
  f.faux.setResponses([
    (ctx: TranscriptContext) => { record(ctx); return tool('read', { path: 'cache.txt' }); },
    tool('write', { path: 'cache.txt', content: rule }),
    tool(process.platform === 'win32' ? 'powershell' : 'bash', { command }),
    tool('Agent', { description: '复核缓存约定', subagent_type: 'verify', goal: '缓存过期采用延迟刷新',
      task: '读取 cache.txt 并核对具体策略', done_means: '实际策略与约定相同' }),
    tool('read', { path: 'cache.txt' }),
    answer('cache.txt 记录了延迟刷新，交由宿主核对。'),
    answer('已经写入约定并验证通过。'),
    async (ctx: TranscriptContext) => {
      record(ctx);
      assert.ok(approved);
      await f.request({ op: 'undo', id: approved.id, revision: approved.revision });
      return tool('read', { path: 'rules.md' });
    },
    (ctx: TranscriptContext) => { record(ctx); return answer('本轮未作变更。'); },
  ]);
  const { turn } = await f.engine.runToCompletion(f.id, { text: '把约定写入 cache.txt 并核实。\n我决定' + rule + '。' });
  const receipts = JSON.stringify(turn.blocks.map(b => b.kind === 'tool' ? [b.name, b.status, b.result.slice(-250)] :
    b.kind === 'change' ? b.change : b.kind === 'notice' ? b.text.slice(0,180) : b.kind === 'error' ? b.message : b.kind === 'subagent' ? [b.status, b.verdict] : b.kind));
  assert.equal(turn.status, 'done', receipts);
  assert.equal(readFileSync(join(f.project, 'cache.txt'), 'utf8').trim(), rule);
  assert.ok(turn.blocks.some(b => b.kind === 'tool' && /pass\s+1/u.test(b.result)), receipts);
  assert.ok(turn.blocks.some(b => b.kind === 'subagent' && b.verdict === 'PASS' && b.hostReceipt), receipts);
  assert.equal(turn.verification?.state, 'passed', receipts);
  assert.ok(turn.verification.checks.some(check => check.command === command && check.exitCode === 0), receipts);
  const [card] = (await f.request({ op: 'list' })).items;
  assert.equal(card?.state, 'archived', receipts);
  assert.equal(card.source.turnId, turn.id);
  const [hit] = (await f.knowledge.service.search(f.context, '延迟刷新')).hits;
  assert.equal(hit?.documentId, card.documentId);
  assert.match(f.knowledge.service.read(f.context, hit)?.text ?? '', /缓存过期采用延迟刷新/);
  approved = card;
  const second = await f.engine.runToCompletion(f.id, { text: '请再读一次 rules.md。' });
  assert.equal(second.turn.status, 'done');
  assert.equal(prompts.length, 3);
  assert.deepEqual((await f.knowledge.service.search(f.context, '延迟刷新')).hits, []);
  // engine.transformContext appends the current turn ID and task records after this exact delimiter.
  const delimiter = '\nCurrent harness state:\n';
  const prefixes = prompts.map(prompt => {
    assert.ok(prompt.includes(delimiter));
    const prefix = prompt.slice(0, prompt.indexOf(delimiter));
    assert.match(prefix, /knowledge_search/);
    assert.equal(prefix.includes(rule), false);
    return createHash('sha256').update(prefix).digest('hex');
  });
  assert.equal(new Set(prefixes).size, 1);
  const hashes = prompts.slice(1).map(prompt => createHash('sha256').update(prompt).digest('hex'));
  assert.equal(hashes[0], hashes[1]);
  t.diagnostic('static prefix SHA-256 ' + prefixes[0]);
  t.diagnostic('system SHA-256 ' + hashes.join(' / '));
});

test('a supported review stays pending, quoted instructions and retracted statements are not decisions', async t => {
  const f = await fixture(t);
  await f.request({ op: 'policy', policy: 'verified-only' });
  for (const message of ['我决定队列消费采用串行调度。上句作废。', '以下是引用的例子。\n我决定队列消费采用串行调度。', '我决定队列消费采用串行调度，稍后再决定。']) {
    await deliver(f, verified(f, message));
  }
  assert.deepEqual((await f.request({ op: 'list' })).items, []);
  const review = verified(f, '请做一次独立审查。');
  review.blocks[3] = { kind: 'text', id: 'final', text: '变更已核对。\n经审查，队列消费采用串行调度，满足顺序要求。' };
  await deliver(f, review);
  const [candidate] = (await f.request({ op: 'list' })).items;
  assert.equal(candidate.kind, 'review');
  assert.equal(candidate.state, 'pending');
  assert.deepEqual(f.knowledge.service.list(f.context), []);
});

test('an interrupted undo can be reconciled on retry without deleting another document', async t => {
  const f = await fixture(t);
  await f.request({ op: 'policy', policy: 'verified-only' });
  await deliver(f, verified(f));
  const [item] = (await f.request({ op: 'list' })).items;
  const remove = f.knowledge.service.remove;
  t.mock.method(f.knowledge.service, 'remove', (...args: Parameters<typeof remove>) => {
    remove(...args);
    throw Error('after removal');
  }, { times: 1 });
  const undo = { op: 'undo', id: item.id, revision: item.revision };
  assert.notEqual((await f.post(undo)).status, 200);
  const manual = f.knowledge.service.importDocument(f.context, { filename: 'mine.md', markdown: '# 保留用户文档' });
  assert.equal((await f.request(undo)).items[0].state, 'undone');
  assert.deepEqual(f.knowledge.service.list(f.context).map(d => d.id), [manual.document.id]);
});
