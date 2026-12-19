/** Verify build provenance without starting the desktop, opening a listener or using a real provider. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine, type ChatEngineOptions } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { journalEvent } from '../../src/chat/journal.ts';
import type { ChatEvent, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const build = 'ab'.repeat(32);

test('启动账本只接受手动轮次的完整小写构建指纹，丢弃手动 runId 和其他私有字段', () => {
  const turnId = randomUUID();
  const project = (triggerKind: string, runBuild: unknown) => {
    const event = { type: 'turn_launched', conversationId: 'session', payload: {
      turnId, triggerKind, runBuild, runId: 'private', nonce: 'private', config: 'private', path: 'private',
    } } as ChatEvent;
    return journalEvent(event, 1, 'session', null, 'coding').payload;
  };
  assert.deepEqual(project('manual', build), { turnId, triggerKind: 'manual', runBuild: build });
  for (const value of [build.toUpperCase(), build.slice(1), build + '0', build + '\n', null, true, [build], undefined]) {
    assert.deepEqual(project('manual', value), { turnId, triggerKind: 'manual' });
  }
  for (const trigger of ['bot', 'cron', 'automation']) assert.ok(!('runBuild' in project(trigger, build)));
  assert.equal(project('cron', build).runId, 'private', '既有定时任务的回执引用保留');
});

test('真实引擎只使用宿主构建选项，忽略伪造环境和运行输入，机器人不记录', async () => {
  const original = process.env.TRUTINA_BUILD_ID;
  process.env.TRUTINA_BUILD_ID = 'c'.repeat(64);
  try {
    for (const runBuild of [undefined, build, build.toUpperCase()]) {
      const root = mkdtempSync(join(tmpRoot, 'turn-build-'));
      const project = join(root, 'project'), runtime = join(root, 'runtime');
      mkdirSync(project);
      const store = openChatStore(runtime), bus = createEventBus({ runtime, db: store.db });
      const faux = fauxProvider({ provider: 'fixture', api: 'faux', tokensPerSecond: 100000,
        models: [{ id: 'offline', contextWindow: 128000 }] });
      const info: ModelInfo = { id: 'fixture/offline', label: 'offline', providerId: 'fixture', source: 'custom',
        api: 'openai-completions', toolCall: true, reasoning: false, vision: false,
        contextWindow: 128000, maxOutputTokens: 4800, pricing: null };
      const models: ModelCatalog = {
        list: () => [info], get: id => id === info.id ? info : null, pick: () => info, refresh: async () => [info],
        register: async rt => {
          assert.ok(rt instanceof ModelRuntime);
          rt.registerNativeProvider(faux.provider);
          return rt.getModel('fixture', 'offline');
        },
        listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
        testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
      };
      const options: ChatEngineOptions = { runtime, store, bus, models, settings: defaultSettings, extensions: [], runBuild };
      const engine = createChatEngine(options);
      try {
        const { id } = engine.createConversation({ project, modelId: info.id });
        faux.setResponses([fauxAssistantMessage('好'), fauxAssistantMessage('好')]);
        for (const triggerKind of ['manual', 'bot'] as const) {
          const launch = { triggerKind, runBuild: 'e'.repeat(64), nonce: 'private' };
          const { turn } = await engine.runToCompletion(id, { text: '你好', launch });
          const row = bus.replay(id).find(e => e.type === 'turn_launched' && e.payload.turnId === turn.id);
          assert.deepEqual(row?.payload, { turnId: turn.id, triggerKind,
            ...(triggerKind === 'manual' && runBuild === build ? { runBuild } : {}) });
        }
      } finally { await engine.close(); store.db.close(); }
    }
  } finally {
    if (original === undefined) delete process.env.TRUTINA_BUILD_ID;
    else process.env.TRUTINA_BUILD_ID = original;
  }
});

test('仅握手成功的本次 loadChat 收到指纹。遗漏确认、非法构建或下一次未探测均不可复用', () => {
  // Isolate stdin, the CLI env setup and the fixture runtime. Stop before any stack or server starts.
  const root = mkdtempSync(join(tmpRoot, 'probe-build-'));
  const script = `
    import { main } from './src/cli.ts';
    import { Readable } from 'node:stream';
    const seen = [];
    const stop = new Error('fixture');
    const load = async (_, fingerprint) => { seen.push(fingerprint ?? null); throw stop; };
    for (const [probe, reply, id] of [
      ['1', 'refuse', 'b'], ['1', 'TRUTINA_START', 'a'], ['0', '', 'a'], ['1', 'TRUTINA_START', 'A']
    ]) {
      process.env.TRUTINA_PROBE = probe;
      process.env.TRUTINA_BUILD_ID = id.repeat(64);
      Object.defineProperty(process, 'stdin', { configurable: true, value: Readable.from([reply + '\\n']) });
      try { await main(['--runtime', process.argv[1], 'workbench'], load); }
      catch (error) {
        if (reply === 'refuse' && error.message.includes('启动确认无效')) continue;
        if (error !== stop) throw error;
      }
    }
    console.log(JSON.stringify(seen));
  `;
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '--eval', script, root], {
    cwd: join(import.meta.dirname, '../..'), env: { ...process.env, HARNESS_DESKTOP: '1', TRUTINA_RUNTIME_SCRATCH: '' },
    encoding: 'utf8', timeout: 5500,
  });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)!), ['a'.repeat(64), null, null]);
});
