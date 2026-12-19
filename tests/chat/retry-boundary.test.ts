/** Exercise production recovery through local Pi providers with finite fault scripts. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** The last answer is a local sentinel so a broken backoff cannot spin indefinitely. */
function setup(t: TestContext, retryBaseMs: number, retryMaxWaitMs: number, fallbackAfter?: number) {
  const root = mkdtempSync(join(tmpRoot, 'retry-boundary-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const store = openChatStore(runtime), bus = createEventBus(), settings = defaultSettings();
  const rows: ModelInfo[] = ['primary', 'backup'].map(providerId => ({
    id: providerId + '/m', label: providerId, providerId, source: 'custom', api: 'openai-completions',
    toolCall: true, reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null,
  }));
  const providers = rows.map(row => fauxProvider({ provider: row.providerId, api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'm', input: ['text'] }] }));
  const models: ModelCatalog = {
    list: () => rows, get: id => rows.find(row => row.id === id) ?? null, refresh: async () => rows,
    pick: (...ids) => rows.find(row => ids.includes(row.id)) ?? rows[0]!,
    async register(rt, id) {
      assert.ok(rt instanceof ModelRuntime);
      const index = rows.findIndex(row => row.id === id);
      assert.ok(index >= 0);
      rt.registerNativeProvider(providers[index]!.provider);
      return rt.getModel(rows[index]!.providerId, 'm');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => assert.fail('unexpected discovery'), start() {}, stop() {},
  };
  if (fallbackAfter !== undefined) {
    settings.engine.fallbackModelId = rows[1]!.id;
    settings.engine.fallbackAfter = fallbackAfter;
  }
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: [],
    piRetryBaseMs: 1, retryBaseMs, retryMaxWaitMs });
  t.after(async () => { await engine.close(); store.db.close(); });
  const owner = engine.createConversation({ project, modelId: rows[0]!.id, permission: 'ask' });
  const calls: string[] = [];
  const leakedFields = new Set<string>();
  const inspect = (context: Parameters<FauxResponseFactory>[0]) => {
    for (const message of context.messages) {
      for (const [key, value] of Object.entries(message)) {
        if (JSON.stringify(value)?.includes(canary)) leakedFields.add(message.role + '.' + key);
      }
    }
  };
  const fail = (error: string): FauxResponseFactory => (context, _options, _state, model) => {
    inspect(context);
    calls.push(model.provider);
    return fauxAssistantMessage('', { stopReason: 'error', errorMessage: error });
  };
  const wait = async (turnId: string): Promise<Turn> => {
    assert.ok(engine.isBusy);
    for (let i = 0; i < 500 && engine.isBusy(owner.id); i++) await delay(10);
    assert.equal(engine.isBusy(owner.id), false);
    const turn = store.getTurn(turnId);
    assert.ok(turn);
    return turn;
  };
  const send = async () => wait((await engine.send(owner.id, { text: '简短解释', scope: 'read' })).turnId);
  const repeat = (hint: string) => {
    for (const provider of providers) provider.setResponses([
      ...Array.from({ length: 6 }, () => fail('限流 ' + hint)), fauxAssistantMessage('sentinel'),
    ]);
    return send();
  };
  return { send, repeat, fail, calls, primary: providers[0]!, backup: providers[1]!, wait, engine, owner, bus, store, models,
    inspect, leakedFields };
}

/** Only the actual delay should appear in the give-up message. */
function giveUp(turn: Turn) {
  const block = turn.blocks.find(b => b.id === 'notice:wait:giveup');
  assert.ok(block?.kind === 'notice');
  return block.text;
}

for (const hint of ['retry-after: 0', 'retry-after: 0.1ms', 'retry-after: 1ms']) {
  test('repeated ' + hint + ' never buys extra attempts', async t => {
    const f = setup(t, 4, 12);
    const turn = await f.repeat(hint);
    assert.equal(f.calls.length, 3);
    assert.equal(turn.status, 'error');
    assert.match(giveUp(turn), /等待 0 秒/);
  });
}

test('zero base still doubles from 1ms and a zero budget permits no recovery', async t => {
  const f = setup(t, 0, 3);
  assert.equal((await f.repeat('')).status, 'error');
  assert.equal(f.calls.length, 3);
  const denied = setup(t, 0, 0);
  assert.equal((await denied.repeat('retry-after: 0')).status, 'error');
  assert.equal(denied.calls.length, 1);
});

test('real and nominal delays both accumulate, including across a legacy model switch', async t => {
  const f = setup(t, 1000, 1000, 2);
  const turn = await f.repeat('retry-after: 1ms');
  assert.deepEqual(f.calls, ['primary', 'primary', 'backup']);
  assert.match(giveUp(turn), /等待 0 秒/);
  const mixed = setup(t, 12, 36);
  mixed.primary.setResponses([mixed.fail('限流 retry-after: 0.1ms'), mixed.fail('限流 retry-after: 28ms'), fauxAssistantMessage('sentinel')]);
  assert.equal((await mixed.send()).status, 'error');
  assert.equal(mixed.calls.length, 2);
});

test('a one-second service delay cannot be shortened to fit the remaining budget', async t => {
  const f = setup(t, 1, 500);
  const turn = await f.repeat('retry-after: 1');
  assert.equal(f.calls.length, 1);
  assert.match(giveUp(turn), /等待 0 秒/);
});

const canary = 'PRIVATE-provider-field';

/** Check what reached the provider, including any previous assistant messages attached by Pi. */
function capture(f: ReturnType<typeof setup>) {
  const requests: string[] = [], events: string[] = [];
  f.bus.subscribe(event => {
    if (event.type === 'block' || event.type === 'notification') events.push(JSON.stringify(event));
  });
  const answer: FauxResponseFactory = context => {
    f.inspect(context);
    requests.push(JSON.stringify(context.messages));
    return fauxAssistantMessage('已恢复');
  };
  function check(turn: Turn, label: string) {
    assert.equal(turn.status, 'done');
    assert.equal(requests.length, 1);
    assert.ok(requests[0]!.includes('原因：' + label));
    assert.ok(requests[0]!.includes('从中断处继续'));
    assert.deepEqual([...f.leakedFields], [], 'supplier data in a provider request');
    assert.ok(!requests[0]!.includes(canary), 'supplier error in outgoing messages');
    assert.ok(!events.some(event => event.includes(canary)), 'supplier error in notices or notifications');
    assert.ok(!JSON.stringify(turn.blocks).includes(canary), 'supplier error in visible turn');
  }
  return { answer, check, events };
}

test('production same-model recovery classifies the original rate limit without forwarding provider details', async t => {
  const f = setup(t, 1, 1);
  const wire = capture(f);
  const failure = f.fail('429 ' + canary + ' retry-after: 1ms');
  f.primary.setResponses([failure, failure, failure, wire.answer]);
  const turn = await f.send();
  assert.ok(turn.blocks.some(b => b.id === 'notice:wait:1'));
  wire.check(turn, '限流');
});

test('production legacy fallback sends only a classified progress prompt to the backup', async t => {
  const f = setup(t, 1, 0, 1);
  const wire = capture(f);
  f.primary.setResponses([f.fail('insufficient_quota ' + canary)]);
  f.backup.setResponses([wire.answer]);
  const turn = await f.send();
  assert.equal(turn.modelId, 'backup/m');
  wire.check(turn, '额度用尽');
});

test('manual continuation classifies a historical raw error and keeps the same turn', async t => {
  const f = setup(t, 1, 0);
  f.primary.setResponses([f.fail('401 unauthorized')]);
  const failed = await f.send();
  const block = failed.blocks.find(b => b.kind === 'error');
  assert.ok(block);
  block.message = canary + ' ECONNRESET';
  f.store.saveTurn(failed);
  const wire = capture(f);
  f.primary.setResponses([wire.answer]);
  const resumed = await f.engine.continue(f.owner.id);
  assert.equal(resumed.turnId, failed.id);
  wire.check(await f.wait(resumed.turnId), '网络错误');
});

test('exhaustion and failed backup registration do not publish the provider error', async t => {
  const f = setup(t, 1, 0, 1);
  const wire = capture(f);
  const register = f.models.register;
  f.models.register = async (runtime, id) => {
    if (id === 'backup/m') throw Error('401 ' + canary);
    return register(runtime, id);
  };
  f.primary.setResponses([f.fail('insufficient_quota ' + canary)]);
  const turn = await f.send();
  assert.equal(turn.status, 'error');
  assert.ok(turn.blocks.some(b => b.id === 'notice:fallback'));
  assert.ok(!JSON.stringify(turn.blocks).includes(canary));
  assert.ok(!wire.events.some(event => event.includes(canary)));
});
