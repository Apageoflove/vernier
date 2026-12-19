/** Manual relay must fail closed in the real engine even if the caller skips the workbench. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { defaultSettings, createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { RelayTarget } from '../../src/chat/relay-policy.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { createChatHttp, type ChatHttpContext } from '../../src/chat/http.ts';
import { tmpRoot } from '../helpers/platform.ts';

const chain = ['local/start', 'local/middle', 'local/last'];
const outside = 'local/other';

/** A stale display list and a live capability index can change independently. */
async function setup(t: TestContext, managed = true) {
  const root = mkdtempSync(join(tmpRoot, 'relay-manual-'));
  const project = join(root, 'project'), runtime = join(root, 'runtime');
  mkdirSync(project);
  const rows: ModelInfo[] = [...chain, outside].map(id => ({ id, label: id, providerId: 'local', source: 'custom',
    api: 'openai-completions', toolCall: true, reasoning: false, vision: true, contextWindow: 128000,
    maxOutputTokens: 4096, pricing: { prompt: 0, completion: 0 } }));
  const targets = new Map<string, RelayTarget>(rows.map(m => [m.id, { id: m.id, served: 'provider/actual',
    trusted: true, api: m.api, tools: true, image: true, context: 128000, output: 4096, price: m.pricing }]));
  const faux = fauxProvider({ provider: 'local', api: 'faux', tokensPerSecond: 100000,
    models: rows.map(m => ({ id: m.id.split('/')[1]!, contextWindow: 128000, input: ['text'] })) });
  const used: string[] = [];
  const models: ModelCatalog = {
    relayOrder: managed ? chain : [], relayTarget: id => targets.get(id),
    list: () => rows, get: id => rows.find(m => m.id === id) ?? null,
    pick: id => rows.find(m => m.id === id) ?? rows[0]!, refresh: async () => rows,
    register: async (target, id) => {
      used.push(id);
      const rt = target as ModelRuntime;
      rt.registerNativeProvider(faux.provider);
      return rt.getModel('local', id.split('/')[1]!);
    }, listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  const store = openChatStore(runtime);
  const engine = createChatEngine({ runtime, store, bus: createEventBus(), settings: defaultSettings, models, extensions: [] });
  t.after(async () => { await engine.close(); store.db.close(); });
  const { id } = engine.createConversation({ project, modelId: chain[0]! });
  faux.setResponses([answer('暂停处', { stopReason: 'length' }), answer('接续正文')]);
  const { turn } = await engine.runToCompletion(id, { text: '简短说明', access: 'read' });
  assert.equal(turn.status, 'incomplete');
  turn.usage!.contextTokens = 1000;
  store.saveTurn(turn);
  const resume = async (target?: string) => {
    await engine.continue(id, turn.id, target);
    assert.ok(engine.isBusy);
    for (let i = 0; i < 300 && engine.isBusy(id); i++) await delay(15);
    return store.getTurn(turn.id)!;
  };
  return { engine, store, id, turn, targets, rows, used, faux, resume };
}

test('受管链逐次核对数据边界和实际能力，缺授权、错对象、跳过顺序均不能抵达备用服务', async t => {
  const f = await setup(t);
  const next = chain[1]!;
  const good = f.targets.get(next)!;
  const cases: [Partial<RelayTarget>, RegExp][] = [
    [{ served: undefined }, /服务身份/], [{ price: null }, /费用/], [{ trusted: false }, /数据范围/],
    [{ tools: false }, /工具/], [{ api: 'other' }, /协议/], [{ context: 1000 }, /容量/],
    [{ output: 200 }, /容量/], [{ id: outside }, /目录/],
  ];
  for (const [change, expected] of cases) {
    f.targets.set(next, { ...good, ...change });
    await assert.rejects(f.engine.continue(f.id, f.turn.id, next), expected);
  }
  f.targets.delete(next);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, next), /目录/);
  f.targets.set(next, good);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, outside), /顺序|后继/);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, chain[2]), /顺序|后继/);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, next), /授权/);
  await assert.rejects(f.engine.continue(f.id, 'expired', next), /最后一轮/);
  assert.equal(f.faux.state.callCount, 1);
  assert.deepEqual(f.used, [chain[0]]);
  assert.deepEqual(f.store.getTurn(f.turn.id), f.turn);
});

test('已接力后继续锁定本轮模型，不随会话设置退回首选或目录首项', async t => {
  const f = await setup(t);
  const current = chain[1]!;
  f.turn.modelId = current;
  f.store.saveTurn(f.turn);
  const available = f.targets.get(current)!;
  f.targets.delete(current);
  await assert.rejects(f.engine.continue(f.id, f.turn.id), /目录|不可用/);
  f.targets.set(current, available);
  const removed = f.rows.splice(1, 1)[0]!;
  await assert.rejects(f.engine.continue(f.id, f.turn.id), /不可用/);
  f.rows.push(removed);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, chain[0]), /后继|顺序/);
  const turn = await f.resume();
  assert.equal(turn.status, 'done');
  assert.equal(turn.modelId, current);
  assert.deepEqual(f.used, [chain[0], current]);
  assert.equal(f.faux.state.callCount, 2);
});

test('有图补充、编辑权或未确认副作用不可借继续换模，拒绝信息不带图像内容', async t => {
  const f = await setup(t);
  f.turn.messages!.push({ id: 'msg', kind: 'steer', text: '补充',
    attachments: [{ kind: 'image', name: 'private.png', mime: 'image/png', dataBase64: 'SECRET-IMAGE' }] });
  f.store.saveTurn(f.turn);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, chain[1]), (e: Error) => {
    assert.match(e.message, /图片|图像/);
    assert.doesNotMatch(e.message, /SECRET-IMAGE/);
    return true;
  });
  f.turn.messages!.pop();
  f.turn.access = 'edit';
  f.store.saveTurn(f.turn);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, chain[1]), /确认|授权/);
  f.turn.outcome = 'unconfirmed';
  f.store.saveTurn(f.turn);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, chain[1]), /回执|未确认/);
  assert.equal(f.faux.state.callCount, 1);
});

test('没有个人链时普通换模沿用旧行为，计划图片仍只允许原模型', async t => {
  const f = await setup(t, false);
  f.turn.planReview = { kind: 'execution', draftTurnId: 'draft' };
  f.turn.attachments = [{ kind: 'image', name: 'private.png', mime: 'image/png', dataBase64: 'SECRET' }];
  f.store.saveTurn(f.turn);
  await assert.rejects(f.engine.continue(f.id, f.turn.id, outside), /计划.*图片|图片.*计划/);
  f.turn.attachments = [];
  delete f.turn.planReview;
  f.store.saveTurn(f.turn);
  const resumed = await f.resume(outside);
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.modelId, outside);
});

test('个人链未加载时不指定模型仍需核对上一轮实际模型，不能回退会话默认模型', async t => {
  const f = await setup(t, false);
  f.turn.modelId = null;
  f.store.saveTurn(f.turn);
  await assert.rejects(f.engine.continue(f.id, f.turn.id), /原模型/);
  f.turn.modelId = outside;
  f.store.saveTurn(f.turn);
  const removed = f.rows.pop()!;
  assert.equal(removed.id, outside);
  await assert.rejects(f.engine.continue(f.id, f.turn.id), /不可用/);
  assert.equal(f.faux.state.callCount, 1);
  f.rows.push(removed);
  assert.equal((await f.resume()).modelId, outside);
  assert.deepEqual(f.used, [chain[0], outside]);
});

test('bootstrap 只返回独立的模型顺序副本，既不暴露服务详情也不新增配置入口', async t => {
  const ctx = {
    bus: createEventBus(), settings: { get: defaultSettings }, version: 'fixture',
    engine: { listConversations: () => [] }, skills: { list: () => [] },
    models: { list: () => [], relayOrder: chain, relayTarget: () => assert.fail('启动展示不得获取或泄露服务详情') },
  } as unknown as ChatHttpContext;
  const http = createChatHttp(ctx);
  t.after(() => http.close());
  let body: any;
  const path = '/api/chat/bootstrap';
  await http.handle(path, { method: 'GET', url: path, headers: {} } as IncomingMessage, {} as ServerResponse, {
    send: async value => { body = value; }, readJson: async () => ({}), call: async fn => fn(),
    fail: (_status, message) => { throw Error(message); }, securityHeaders: () => undefined,
  });
  assert.deepEqual(body.relayOrder, chain);
  assert.notEqual(body.relayOrder, chain);
  assert.equal(body.relayTarget, undefined);
});
