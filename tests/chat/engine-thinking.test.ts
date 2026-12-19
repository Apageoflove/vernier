/**
 * Phase B / 动态思考强度 — ENGINE-LEVEL wiring proof.
 *
 * Why this file exists: tests/chat/model-reasoning.test.ts proves the resolver in isolation, but on
 * 2026-12-08 a mutation that reverted engine.ts `thinkingFor()` back to `return model.reasoning ? level : 'off'`
 * left 134/134 tests green. Nothing exercised the wiring. This file does, end to end.
 *
 * Observation point: pi-agent-core builds every provider call with
 *   `reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel`
 * (pi-agent-core/dist/agent.js:310). The faux provider accepts a FUNCTION response step
 * `(context, streamOptions, state, requestModel) => message`, so the value that would go on the wire is
 * read straight off `streamOptions.reasoning` — no production hook, no reimplementation.
 *
 * The gateway ladder below is copied from the live /v1/models response on 2026-12-08: 103/103 records carry
 * `supported_reasoning_levels` as `[{effort}]`; group/flagship = [medium, high, max] has no `low`.
 * Today pi-agent's own clampThinkingLevel (a nearest-neighbour walk: up first, then down) turns a `low`
 * request into the MORE EXPENSIVE `medium` without a word. After Phase B the same upgrade happens (it is
 * the declared default) but it is REPORTED through `model_routed`, attributed to the conversation.
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxText, type FauxProviderHandle, type FauxResponseStep } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-chat-engine-thinking-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;

/** The live flagship ladder: no `low`, and `max` outside the UI's four rungs. */
const FLAGSHIP_LADDER: readonly string[] = ['medium', 'high', 'max'];

function catalog(faux: FauxProviderHandle, ladder: readonly string[]): ModelCatalog {
  const info: ModelInfo = { id: 'faux/flagship', label: 'Flagship', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: true, supportedReasoningLevels: ladder, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime, id) => {
      assert.equal(id, info.id);
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(faux.provider);
      return r.getModel('faux', 'flagship');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

function setup(thinking: 'off' | 'low' | 'medium' | 'high', ladder: readonly string[] = FLAGSHIP_LADDER) {
  const dir = join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'flagship', reasoning: true, input: ['text'] }] });
  const bus = createEventBus();
  const events: ChatEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  settings.thinking = thinking;
  const engine = createChatEngine({ runtime, store, bus, models: catalog(faux, ladder), settings: () => settings, extensions: [] });
  // createConversation reads settings.thinking, so the conversation starts at `thinking`.
  const conversation = engine.createConversation({ project, permission: 'auto-edit' });
  /** Every `reasoning` value the provider was asked for, in call order. */
  const wire: Array<string | undefined> = [];
  return { dir, project, faux, bus, events, store, engine, conversation, settings, wire };
}

function respond(env: ReturnType<typeof setup>) {
  const step: FauxResponseStep = (_context, options) => {
    env.wire.push((options as { reasoning?: string } | undefined)?.reasoning);
    return fauxAssistantMessage([fauxText('ok')]);
  };
  env.faux.setResponses([step]);
}

type ModelRouted = Extract<ChatEvent, { type: 'model_routed' }>;
const routedThinking = (events: ChatEvent[], conversationId: string): ModelRouted[] =>
  events.filter((e): e is ModelRouted => e.type === 'model_routed' && e.conversationId === conversationId && e.payload.tier === 'thinking');

function waitFor<T>(bus: ReturnType<typeof createEventBus>, pick: (e: ChatEvent) => T | undefined, ms = 15000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for event')); }, ms);
    const off = bus.subscribe((e) => { const v = pick(e); if (v !== undefined) { clearTimeout(timer); off(); resolve(v); } });
  });
}

async function runOnce(env: ReturnType<typeof setup>) {
  respond(env);
  const done = waitFor(env.bus, (e) => (e.type === 'turn' && e.turn.status !== 'running' ? e.turn : undefined));
  await env.engine.send(env.conversation.id, { text: '你好' });
  const turn = await done;
  assert.equal(turn.status, 'done', 'the fixture turn must complete');
}

async function close(env: ReturnType<typeof setup>) { await env.engine.close(); env.store.db.close(); }

test('B-R16 a low request on a route without low reaches the provider as medium, WITH a model_routed explanation', { timeout: 30_000 }, async () => {
  const env = setup('low');
  await runOnce(env);
  assert.equal(env.conversation.thinking, 'low', 'the conversation keeps what the user asked for');
  assert.deepEqual(env.wire, ['medium'], 'the provider is asked for medium — the declared default, since the ladder has no low');
  const routed = routedThinking(env.events, env.conversation.id);
  assert.equal(routed.length, 1, 'exactly one explanation for the one unsupported level');
  const payload = routed[0]!.payload;
  assert.equal(payload.tier, 'thinking');
  assert.equal(payload.actualModel, 'faux/flagship', 'the explanation names the model');
  assert.equal(payload.trigger, 'thinking-level-unsupported');
  assert.match(payload.reason, /low/, 'the explanation names what was requested');
  assert.match(payload.reason, /medium/, 'and what was used instead');
  await close(env);
});

test('B-R17 a supported level goes on the wire unchanged and emits no model_routed noise', { timeout: 30_000 }, async () => {
  const env = setup('high');
  await runOnce(env);
  assert.deepEqual(env.wire, ['high']);
  assert.equal(routedThinking(env.events, env.conversation.id).length, 0, 'high IS supported; nothing to explain');
  await close(env);
});

test('B-R18 off goes on the wire as no reasoning at all, not as a level', { timeout: 30_000 }, async () => {
  const env = setup('off');
  await runOnce(env);
  assert.deepEqual(env.wire, [undefined], 'off means reasoning is omitted from the request entirely');
  assert.equal(routedThinking(env.events, env.conversation.id).length, 0);
  await close(env);
});

test('B-R19 changing the level on a live conversation re-resolves and explains once', { timeout: 30_000 }, async () => {
  const env = setup('high');
  await runOnce(env);
  assert.deepEqual(env.wire, ['high']);
  assert.equal(routedThinking(env.events, env.conversation.id).length, 0);
  env.engine.updateConversation(env.conversation.id, { thinking: 'low' });
  assert.equal(routedThinking(env.events, env.conversation.id).length, 1, 'the live change is explained exactly once');
  await runOnce(env);
  assert.deepEqual(env.wire, ['high', 'medium'], 'the second call carries the re-resolved level, not low');
  await close(env);
});

test('B-R20 a model whose ladder includes the level passes it through untouched', { timeout: 30_000 }, async () => {
  const env = setup('low', ['low', 'medium', 'high']);
  await runOnce(env);
  assert.deepEqual(env.wire, ['low'], 'low is supported here, so it is sent as low');
  assert.equal(routedThinking(env.events, env.conversation.id).length, 0);
  await close(env);
});
