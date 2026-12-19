/** Exercise operator-selected turn limits against the real engine, SQLite and a local faux provider. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider, fauxToolCall, getCurrentTools, type TranscriptContext } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createChatHttp, type ChatHttpContext } from '../../src/chat/http.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatExtension, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Let a test release a waiting faux response using the project's existing Promise API. */
function deferred<T>() {
  let resolve: ((value: T | PromiseLike<T>) => void) | undefined;
  const promise = new Promise<T>(done => { resolve = done; });
  if (!resolve) throw new Error('Promise executor did not run synchronously');
  return { promise, resolve };
}

/** Use the same local catalog across restarts, with no provider credentials. */
function fixture(t: TestContext, extensions: ChatExtension[] = []) {
  const root = mkdtempSync(join(tmpRoot, 'turn-scope-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const settings = defaultSettings();
  settings.engine.postEditTypeCheck = false;
  settings.subagents.verifyGate = false;
  const commands: string[] = [];
  const faux = fauxProvider({ provider: 'scope', api: 'faux', tokensPerSecond: 100000,
    models: ['local', 'relay'].map(id => ({ id, contextWindow: 128000, input: ['text' as const] })) });
  const info: ModelInfo = { id: 'scope/local', label: 'Offline', source: 'custom', providerId: 'scope',
    api: 'openai-completions', toolCall: true, reasoning: false, vision: false,
    contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const catalog = [info, { ...info, id: 'scope/relay' }];
  const models: ModelCatalog = {
    list: () => catalog, get: id => catalog.find(model => model.id === id) ?? null,
    pick: id => catalog.find(model => model.id === id) ?? info, refresh: async () => catalog,
    register: async (rt, id) => {
      assert.ok(rt instanceof ModelRuntime);
      rt.registerNativeProvider(faux.provider);
      return rt.getModel('scope', id === 'scope/relay' ? 'relay' : 'local');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  /** Rebuild the engine and reopen the persisted turns without retaining its live maps. */
  function open() {
    const store = openChatStore(runtime), bus = createEventBus();
    const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions,
      executionBackend: () => ({ id: 'test', async exec(command) { commands.push(command); return { exitCode: 0 }; } }) });
    return { store, bus, engine };
  }
  let session = open();
  const close = async () => { await session.engine.close(); session.store.db.close(); };
  t.after(close);
  const { id } = session.engine.createConversation({ project, permission: 'auto-edit' });
  return {
    id, project, models, faux, settings, commands, get engine() { return session.engine; }, get store() { return session.store; },
    get bus() { return session.bus; },
    async reopen() { await close(); session = open(); },
    async ended(turnId: string) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const turn = session.store.getTurn(turnId);
        if (turn?.endedAt && turn.status !== 'running') return turn;
        await delay(10);
      }
      throw new Error('Turn did not settle: ' + turnId);
    },
  };
}

test('authenticated send accepts only a fresh, ordinary Coding turn with an exact scope', async t => {
  const f = fixture(t);
  const { store, bus, engine, models, settings, id } = f;
  const server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) }, {
    port: 0, chat: { bus, engine, models, settings: { get: () => settings, update: () => settings },
      memory: { read: () => ({ memory: '', user: '', revision: '' }), write: () => ({ memory: '', user: '', revision: '' }) },
      skills: { list: () => [] } },
  });
  const url = new URL(server.url), token = new URLSearchParams(url.hash.slice(1)).get('key');
  const post = (input: object, conversation = id) => fetch(url.origin + '/api/chat/conversations/' + conversation + '/send', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, origin: url.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '核对说明', scope: 'read', ...input }),
  });
  const gate = deferred<void>();
  try {
    for (const input of [{ scope: 'edit' }, { scope: '' }, { scope: null }, { scope: ['read'] }, { scope: 'READ' },
      { questionId: randomUUID() }, { planAction: { kind: 'approve', turnId: randomUUID() } },
      { mode: 'queue' }, { mode: 'steer' }, { delivery: 'steer' }, { delivery: 'followUp' }, { coalesce: 'all' }]) {
      assert.equal((await post(input)).status, 400, JSON.stringify(input));
    }
    const assistant = engine.createConversation({ project: f.project, origin: 'assistant:main' });
    assert.equal((await post({}, assistant.id)).status, 409);
    assert.equal((await post({ text: '/plan 核对' })).status, 409);
    assert.equal(store.listTurns(id).length, 0);
    assert.equal(f.faux.state.callCount, 0);
    f.faux.setResponses([async () => { await gate.promise; return answer('核对完毕'); }]);
    const requestId = randomUUID();
    const sent = await post({ requestId });
    assert.equal(sent.status, 200, await sent.text());
    assert.equal(store.getTurn(requestId)?.scope, 'read');
    assert.equal(store.getTurn(requestId)?.access, 'read');
    assert.equal((await post({ scope: 'main' })).status, 409);
    assert.equal((await post({ scope: 'main', requestId })).status, 409);
    assert.deepEqual(await (await post({ requestId })).json(), { turnId: requestId, duplicate: true });
    assert.deepEqual(engine.steerQueue?.(id), []);
    gate.resolve();
    assert.equal((await f.ended(requestId)).messages?.length, 1);
  } finally { gate.resolve(); await server.close(); }
});

test('scope cannot disappear during synchronous send reservation, duplicate detection or restart', async t => {
  const f = fixture(t);
  const requestId = randomUUID();
  const input = { text: '解释', requestId, scope: 'read-main' as const };
  for (const patch of [{ scope: 'all' }, { scope: null }, { mode: 'queue' }, { delivery: 'steer' },
    { coalesce: 'one' }, { questionId: 'q' }, { text: '/plan 草案' }]) {
    await assert.rejects(f.engine.send(f.id, { ...input, ...patch } as typeof input), /范围|scope/);
  }
  assert.equal(f.store.listTurns(f.id).length, 0);
  f.faux.setResponses([answer('受限'), answer('普通')]);
  const pending = f.engine.send(f.id, input);
  assert.equal(f.store.getTurn(requestId)?.scope, 'read-main');
  await assert.rejects(f.engine.send(f.id, { text: '同轮另发', scope: 'main' }), /空闲/);
  await assert.rejects(f.engine.send(f.id, { text: '替换', requestId }), /范围/);
  await pending;
  assert.equal((await f.ended(requestId)).access, 'read');
  await f.reopen();
  assert.equal(f.engine.getConversation(f.id).turns[0]?.scope, 'read-main');
  assert.deepEqual(await f.engine.send(f.id, input), { turnId: requestId, duplicate: true });
  await assert.rejects(f.engine.send(f.id, { ...input, scope: 'main' }), /范围/);
  const next = randomUUID();
  const plain = f.engine.send(f.id, { text: '普通', requestId: next });
  await assert.rejects(f.engine.send(f.id, { ...input, requestId: next }), /范围/);
  await plain;
  assert.equal((await f.ended(next)).scope, undefined);
  await assert.rejects(f.engine.send(f.id, { ...input, requestId: next }), /范围/);
  assert.equal(f.faux.state.callCount, 2);
});

test('read-main and main constrain real tool dispatch on every step and restore normal tools next turn', async t => {
  const routed: string[] = [];
  const f = fixture(t, [{ name: 'route-probe', async autoDispatch(ctx) { routed.push(ctx.turnId()!); return null; } },
    subagentExtension()]);
  const seen: string[][] = [];
  const step = (name?: string, args: Parameters<typeof fauxToolCall>[1] = {}) => (ctx: TranscriptContext) => {
    seen.push(getCurrentTools(ctx.messages).map(tool => tool.name));
    return name ? answer(fauxToolCall(name, args), { stopReason: 'toolUse' }) : answer('收到');
  };
  const agent = step('Agent', { subagent_type: 'explore', description: '只读', prompt: '只读定位文件' });
  const file = join(f.project, 'note.txt');
  f.faux.setResponses([step('write', { path: 'note.txt', content: 'forbidden' }),
    step(process.platform === 'win32' ? 'powershell' : 'bash', { command: 'echo test' }), step()]);
  const read = await f.engine.send(f.id, { text: '核对', scope: 'read-main' });
  await f.ended(read.turnId);
  assert.equal(existsSync(file), false);
  assert.deepEqual(f.commands, []);
  assert.equal(seen.length, 3);
  assert.ok(seen.every(names => names.includes('read') && !names.some(n => ['Agent','write','edit','powershell','bash'].includes(n))), JSON.stringify(seen));
  seen.length = 0;
  f.faux.setResponses([agent, step('write', { path: 'note.txt', content: 'approved' }), step()]);
  const main = await f.engine.send(f.id, { text: '核对本地文件', scope: 'main' });
  const turn = await f.ended(main.turnId);
  assert.equal(turn.scope, 'main');
  assert.equal(turn.access, 'edit');
  assert.equal(readFileSync(file, 'utf8'), 'approved');
  assert.equal(turn.blocks.some(b => b.kind === 'subagent'), false);
  assert.equal(seen.length, 3);
  assert.ok(seen.every(names => names.includes('write') && !names.includes('Agent')));
  assert.deepEqual(routed, []);
  seen.length = 0;
  f.faux.setResponses([agent, step(), step()]);
  const normal = await f.engine.send(f.id, { text: '继续普通任务' });
  const next = await f.ended(normal.turnId);
  assert.deepEqual(routed, [normal.turnId]);
  assert.ok(seen[0]?.includes('Agent') && seen[0]?.includes('write'));
  assert.ok(next.blocks.some(b => b.kind === 'subagent'));
});

test('main blocks reviewer, auto routing and child launches from active and delayed extension contexts', async t => {
  const active = deferred<void>(), release = deferred<void>();
  const later = deferred<boolean>(), runLater = deferred<void>();
  const route: string[] = [];
  const f = fixture(t, [{ name: 'skills', skillLibrary: { externalRoots: [] } },
    { name: 'probe', async autoDispatch(ctx) { route.push(ctx.turnId()!); return null; },
      async afterTurn(ctx, summary) {
        if (summary.turn.scope !== 'main') return;
        await runLater.promise;
        later.resolve(await ctx.spawnChild(child).then(() => false, () => true));
      } }]);
  const child = { systemPrompt: 'test', prompt: 'review', modelId: null, cwd: f.project, tools: [],
    permission: 'ask' as const, usageStage: 'review' as const };
  f.store.setState('chat:skill-router-model', 'scope/local');
  f.faux.setResponses([async () => { active.resolve(); await release.promise; return answer('收到'); }, answer('不应调用')]);
  const scoped = await f.engine.send(f.id, { text: '请做项目交接并审查代码，分析多个模块的权限风险与依赖', scope: 'main' });
  const captured = f.engine.extensionContext!(f.id);
  try {
    await active.promise;
    await assert.rejects(captured.spawnChild(child), /主线/);
  } finally { release.resolve(); }
  await f.ended(scoped.turnId);
  await assert.rejects(captured.spawnChild(child), /主线/);
  assert.deepEqual(route, []);
  assert.equal(f.faux.state.callCount, 1);
  const nextActive = deferred<void>(), endNext = deferred<void>();
  f.faux.setResponses([async () => { nextActive.resolve(); await endNext.promise; return answer('普通轮次'); }, answer('不应借用')]);
  const plain = await f.engine.send(f.id, { text: '你好' });
  try {
    await nextActive.promise;
    runLater.resolve();
    assert.equal(await later.promise, true);
    assert.equal(f.faux.state.callCount, 2);
  } finally { endNext.resolve(); }
  await f.ended(plain.turnId);
  assert.deepEqual(route, [plain.turnId]);
});

test('recovered turns and manual relay keep both restrictions, and branch actions fail before any mutation', async t => {
  const f = fixture(t, [subagentExtension()]);
  f.faux.setResponses([answer('部分', { stopReason: 'length' })]);
  const { turnId } = await f.engine.send(f.id, { text: '核对', scope: 'read-main' });
  const stopped = await f.ended(turnId);
  assert.equal(stopped.status, 'incomplete');
  // Simulate a process exit before the final turn receipt was committed.
  f.store.saveTurn({ ...stopped, status: 'running', endedAt: null });
  await f.reopen();
  assert.equal(f.store.getTurn(turnId)?.status, 'aborted');
  for (const model of [undefined, 'scope/relay']) {
    const exposed: string[][] = [];
    f.faux.setResponses([() => {
      return answer(fauxToolCall('write', { path: 'denied.txt', content: 'no' }), { stopReason: 'toolUse' });
    }, ctx => {
      exposed.push(getCurrentTools(ctx.messages).map(tool => tool.name));
      return answer('部分', { stopReason: 'length' });
    }]);
    await f.engine.continue(f.id, turnId, model);
    const resumed = await f.ended(turnId);
    assert.equal(resumed.scope, 'read-main');
    assert.equal(resumed.access, 'read');
    if (model) assert.equal(resumed.modelId, model);
    assert.equal(existsSync(join(f.project, 'denied.txt')), false);
    assert.equal(exposed.length, 1);
    assert.ok(exposed.every(tools => !tools.includes('Agent') && !tools.includes('write')));
  }
  const before = f.store.listTurns(f.id, true);
  const calls = f.faux.state.callCount;
  for (const mode of ['edit', 'regenerate']) {
    await assert.rejects(f.engine.messageAction!(f.id, { turnId, mode, text: '改写', revertFiles: true }), /本轮范围/);
    assert.deepEqual(f.store.listTurns(f.id, true), before);
    assert.equal(f.store.getState('chat:branch:' + f.id), null);
  }
  assert.equal(f.faux.state.callCount, calls);
});

test('concurrent conversations have independent tools and cannot reuse another scoped turn ID', async t => {
  const f = fixture(t, [subagentExtension()]);
  const other = f.engine.createConversation({ project: f.project, permission: 'auto-edit' });
  const gate = deferred<void>(), started = deferred<void>();
  const tools: string[][] = [];
  f.faux.setResponses([async ctx => {
    tools.push(getCurrentTools(ctx.messages).map(tool => tool.name));
    started.resolve();
    await gate.promise;
    return answer('受限');
  }, ctx => {
    tools.push(getCurrentTools(ctx.messages).map(tool => tool.name));
    return answer('普通');
  }]);
  const { turnId } = await f.engine.send(f.id, { text: '独立', scope: 'read-main' });
  try {
    await started.promise;
    const ordinary = await f.engine.send(other.id, { text: '另一个会话' });
    await f.ended(ordinary.turnId);
    assert.ok(!tools[0]!.includes('Agent') && !tools[0]!.includes('write'));
    assert.ok(tools[1]!.includes('Agent') && tools[1]!.includes('write'));
  } finally { gate.resolve(); }
  const before = await f.ended(turnId);
  await assert.rejects(f.engine.send(other.id, { text: '同编号', requestId: turnId }), /请求编号/);
  assert.deepEqual(f.store.getTurn(turnId), before);
  assert.equal(f.faux.state.callCount, 2);
});

test('only an authenticated idle loopback send enters learning.localSend once', async t => {
  const f = fixture(t);
  const tickets: string[] = [];
  const unused = (): never => assert.fail('unexpected learning service call');
  const chat: ChatHttpContext = {
    bus: f.bus, engine: f.engine, models: f.models,
    settings: { get: () => f.settings, update: () => f.settings },
    memory: { read: unused, write: unused }, skills: { list: () => [] },
    learning: {
      localSend(id, send) { tickets.push(id); return send(); },
      entries: unused, change: unused, undo: unused, runs: unused, reviewNow: unused,
      importScan: unused, importApply: unused, reviewEnabled: unused,
    },
  };
  const server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) },
    { port: 0, chat });
  const url = new URL(server.url);
  const path = '/api/chat/conversations/' + f.id + '/send';
  const authorization = 'Bearer ' + new URLSearchParams(url.hash.slice(1)).get('key');
  const post = (headers: Record<string, string>) => fetch(url.origin + path, {
    method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ text: '普通本机消息' }),
  });
  const router = createChatHttp(chat);
  try {
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ authorization: 'Bearer invalid' })).status, 401);
    assert.equal(f.faux.state.callCount, 0);
    assert.deepEqual(tickets, []);
    // Simulate an already authenticated paired request without opening a non-loopback connection.
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.1' });
    const request = new IncomingMessage(socket);
    request.method = 'POST';
    request.headers = { authorization, 'x-forwarded-for': '127.0.0.1' };
    const externalId = randomUUID();
    f.faux.setResponses([answer('配对消息'), answer('本机消息')]);
    try {
      assert.equal(await router.handle(path, request, new ServerResponse(request), {
        readJson: async () => ({ text: '外部消息', requestId: externalId }),
        call: async operation => operation(), send: async receipt => { assert.deepEqual(receipt, { turnId: externalId }); },
        fail: unused, securityHeaders() {},
      }), true);
    } finally { socket.destroy(); }
    await f.ended(externalId);
    assert.deepEqual(tickets, []);
    const response = await post({ authorization });
    assert.equal(response.status, 200);
    const receipt = await response.json() as { turnId: string };
    await f.ended(receipt.turnId);
    assert.deepEqual(tickets, [f.id]);
    assert.equal(f.faux.state.callCount, 2);
  } finally { router.close(); await server.close(); }
});

test('a read-only child inherits the parent ceiling and cannot write or execute during a read turn', async t => {
  const f = fixture(t);
  const entered = deferred<void>(), finish = deferred<void>();
  const seen: string[][] = [];
  f.faux.setResponses([async () => { entered.resolve(); await finish.promise; return answer('只读主线'); },
    ctx => {
      seen.push(getCurrentTools(ctx.messages).map(tool => tool.name));
      return answer(fauxToolCall('write', { path: 'leak.txt', content: 'no' }), { stopReason: 'toolUse' });
    }, answer('结束')]);
  const { turnId } = await f.engine.send(f.id, { text: '只读分析', scope: 'read' });
  try {
    await entered.promise;
    const ctx = f.engine.extensionContext!(f.id);
    await ctx.spawnChild({ prompt: '只读检查', systemPrompt: 'test', cwd: f.project,
      modelId: null, tools: ['read','write','edit','powershell','bash'], permission: 'auto-edit' });
    assert.deepEqual(seen, [['read']]);
    assert.equal(existsSync(join(f.project, 'leak.txt')), false);
    assert.deepEqual(f.commands, []);
  } finally { finish.resolve(); }
  assert.equal((await f.ended(turnId)).access, 'read');
});
