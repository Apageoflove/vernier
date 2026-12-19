/**
 * S0 forensics: reproduce, against the engine as it stands, the two gaps the steer plan must close.
 *
 * 1. A steer sent while the model is still streaming does not preempt: the turn keeps producing the old answer.
 * 2. A steer that has been handed to the session cannot be withdrawn, because the engine holds no queue.
 *
 * These are red on purpose. They are the baseline S1 and S2 have to turn green; nothing here may be weakened.
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxText, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-steer-forensics-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* a live handle may linger briefly */ } });
let counter = 0;

type Faux = { id: string; faux: FauxProviderHandle; info: ModelInfo };

/** A slow provider: one token every 40 ms, so a steer has a wide window to arrive mid-stream. */
function slowModel(provider: string): Faux {
  const faux = fauxProvider({ provider, api: 'faux', tokensPerSecond: 25, models: [{ id: 'm', reasoning: true, input: ['text'] }] });
  const info: ModelInfo = { id: `${provider}/m`, label: provider, source: 'custom', providerId: provider, api: 'openai-completions', toolCall: true,
    reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return { id: info.id, faux, info };
}

function catalog(models: Faux[]): ModelCatalog {
  const byId = new Map(models.map((m) => [m.id, m]));
  return {
    list: () => models.map((m) => m.info), get: (id) => byId.get(id)?.info ?? null, refresh: async () => models.map((m) => m.info),
    pick: (...preferred) => (preferred.map((p) => (p ? byId.get(p) : undefined)).find(Boolean) ?? models[0]!).info,
    register: async (runtime, id) => {
      const m = byId.get(id);
      if (!m) return undefined;
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(m.faux.provider);
      return r.getModel(m.info.providerId, 'm');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

function setup() {
  const dir = join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const models = [slowModel('faux')];
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  const engine = createChatEngine({ runtime, store, bus, models: catalog(models), settings: () => settings, extensions: [], piRetryBaseMs: 5, backgroundReadyMs: 4000 });
  const conversation = engine.createConversation({ project, permission: 'full' });
  return { bus, engine, conversation, faux: models[0]!.faux, store };
}

function waitFor<T>(bus: ReturnType<typeof setup>['bus'], pick: (e: ChatEvent) => T | undefined, ms = 30000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for event')); }, ms);
    const off = bus.subscribe((e) => { const v = pick(e); if (v !== undefined) { clearTimeout(timer); off(); resolve(v); } });
  });
}

const turnEnd = (bus: ReturnType<typeof setup>['bus'], turnId: string, ms?: number) =>
  waitFor(bus, (e) => (e.type === 'turn' && e.turn.id === turnId && (e.turn.status === 'done' || e.turn.status === 'error') ? e.turn : undefined), ms);

const firstDelta = (bus: ReturnType<typeof setup>['bus'], turnId: string) =>
  waitFor(bus, (e) => (e.type === 'delta' && e.turnId === turnId ? e : undefined));

const textOf = (turn: Turn) => turn.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('');

test('S0-1 a steer that arrives mid-stream preempts the generation instead of waiting for it', async () => {
  const env = setup();
  // The first answer is long and slow; the second is what the steer asks for.
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答正在慢慢输出。'.repeat(40))]),
    fauxAssistantMessage([fauxText('按新要求改好了。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  await firstDelta(env.bus, turnId);

  const steeredAt = Date.now();
  await env.engine.send(env.conversation.id, { text: '改成新要求', delivery: 'steer' });
  const turn = await turnEnd(env.bus, turnId);
  const elapsed = Date.now() - steeredAt;

  // The old answer must stop early rather than finishing, and the turn must show the new instruction.
  assert.ok(!textOf(turn).includes('旧的回答正在慢慢输出。'.repeat(40)), 'the pre-steer answer ran to completion instead of being preempted');
  assert.ok(elapsed < 3000, `the steer waited for the old generation to finish (${elapsed} ms)`);
  await env.store.db.close();
});

test('S0-2 a steer that was sent but not yet delivered can be withdrawn', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('先回答第一版。')]),
    fauxAssistantMessage([fauxText('这句不该出现。')]),
    fauxAssistantMessage([fauxText('最终回答。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env.bus, turnId);

  // S1 owns the queue, so the steer is identified by the client message id that created its entry.
  const steerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const sent = await env.engine.send(env.conversation.id, { text: '这句要撤回', delivery: 'followUp', requestId: steerId });
  assert.equal(sent.turnId, turnId);

  // Withdrawing before delivery must be possible and must keep the text out of the conversation.
  const withdrawn = await env.engine.withdrawSteer?.(env.conversation.id, steerId);
  assert.equal(withdrawn, true, 'the engine offers no way to withdraw a queued steer');

  const turn = await turnEnd(env.bus, turnId);
  assert.ok(!textOf(turn).includes('这句不该出现'), 'the withdrawn steer still reached the model');
  assert.ok(!turn.messages?.some((m) => m.text === '这句要撤回'), 'the withdrawn steer is still recorded on the turn');
  await env.store.db.close();
});
