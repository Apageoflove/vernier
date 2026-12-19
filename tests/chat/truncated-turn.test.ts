/** Exercise ordinary main turns through Pi's offline provider and the persisted chat store. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider, fauxThinking } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Send one ordinary message and wait until the engine has finished any automatic retries. */
async function sendOnce(t: TestContext, response: ReturnType<typeof answer>) {
  const root = mkdtempSync(join(tmpRoot, 'truncated-turn-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'main', reasoning: true, contextWindow: 128000, input: ['text'] }] });
  const info: ModelInfo = { id: 'fake/main', label: 'Offline main', source: 'custom', providerId: 'fake',
    api: 'openai-completions', toolCall: true, reasoning: true, vision: false, contextWindow: 128000,
    maxOutputTokens: 4096, pricing: null };
  const models: ModelCatalog = {
    list: () => [info], get: id => id === info.id ? info : null, pick: () => info, refresh: async () => [info],
    register: async (rt, id) => {
      assert.equal(id, info.id);
      assert.ok(rt instanceof ModelRuntime);
      rt.registerNativeProvider(faux.provider);
      return rt.getModel('fake', 'main');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  const store = openChatStore(runtime), settings = defaultSettings();
  const engine = createChatEngine({ runtime, store, bus: createEventBus(), models, settings: () => settings, extensions: [] });
  t.after(async () => {
    await engine.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const { id } = engine.createConversation({ project, modelId: info.id });
  // A second response exposes a retry without hanging on an exhausted provider queue.
  faux.setResponses([response, answer('不应自动重试')]);
  const { turnId } = await engine.send(id, { text: '请用一句话介绍春天。' });
  assert.ok(engine.isBusy);
  const deadline = Date.now() + 6000;
  while (engine.isBusy(id) && Date.now() < deadline) await delay(15);
  assert.equal(engine.isBusy(id), false, '主轮未结束');
  const turn = store.getTurn(turnId);
  assert.ok(turn?.endedAt);
  assert.equal(faux.state.callCount, 1, '不应自动重试模型请求');
  assert.equal(store.listTurns(id, true).length, 1, '不应自动开启下一轮');
  return turn;
}

/** A length limit must leave a visible explanation and a continuable turn. */
function assertTruncated(turn: Turn) {
  assert.equal(turn.status, 'incomplete');
  assert.ok(turn.blocks.some(block => block.kind === 'notice' && block.text.includes('截断')), '缺少截断提示');
}

test('普通主轮仅产生 thinking 就达到长度上限时标为未完成，不自动重试', async t => {
  const turn = await sendOnce(t, answer([fauxThinking('仅有思考')], { stopReason: 'length' }));
  assert.ok(turn.blocks.some(block => block.kind === 'thinking'));
  assert.ok(!turn.blocks.some(block => block.kind === 'text' && block.text.trim()));
  assertTruncated(turn);
});

test('普通主轮正文被截断时保留已输出的文字，标为未完成且不自动重试', async t => {
  const turn = await sendOnce(t, answer('春天的第一场', { stopReason: 'length' }));
  assert.ok(turn.blocks.some(block => block.kind === 'text' && block.text === '春天的第一场'));
  assertTruncated(turn);
});

test('普通主轮有正文且正常 stop 时仍然完成，无截断提示', async t => {
  const turn = await sendOnce(t, answer('春天来了。', { stopReason: 'stop' }));
  assert.equal(turn.status, 'done');
  assert.ok(turn.blocks.some(block => block.kind === 'text' && block.text === '春天来了。'));
  assert.ok(!turn.blocks.some(block => block.kind === 'notice' && block.text.includes('截断')));
});
