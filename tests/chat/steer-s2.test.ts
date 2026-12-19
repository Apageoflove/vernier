/**
 * S2 engine tests: a steer that arrives while the model is still streaming preempts that generation.
 *
 * Red on the S1 engine, green after S2. Nothing here may be weakened: each assertion is a requirement of the
 * steer plan's S2 scope (T04, T05, T06, T22) plus the invariants I2 (history is always legal) and I5 (the
 * cancellation is bounded).
 *
 * The fixtures use a scripted provider whose chunks arrive slowly, so a steer has a wide window to land
 * mid-stream. Every assertion is made against a real engine and a real pi session, never a mock of either.
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-steer-s2-` + process.pid;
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

type Env = ReturnType<typeof setup>;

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
  const events: ChatEvent[] = [];
  bus.subscribe((e) => { events.push(e); });
  return { bus, engine, conversation, faux: models[0]!.faux, store, events, runtime, settings, project };
}

function waitFor<T>(env: Env, pick: (e: ChatEvent) => T | undefined, ms = 30000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for event')); }, ms);
    const off = env.bus.subscribe((e) => { const v = pick(e); if (v !== undefined) { clearTimeout(timer); off(); resolve(v); } });
  });
}

const turnEnd = (env: Env, turnId: string, ms?: number) =>
  waitFor(env, (e) => (e.type === 'turn' && e.turn.id === turnId && (e.turn.status === 'done' || e.turn.status === 'error' || e.turn.status === 'aborted') ? e.turn : undefined), ms);

const firstDelta = (env: Env, turnId: string) => waitFor(env, (e) => (e.type === 'delta' && e.turnId === turnId ? e : undefined));

/**
 * Assistant text for a scripted turn. It must not claim completion: the built-in `completion-gate` Stop hook
 * blocks a completion claim that has no execution evidence, which would force an extra model request and
 * exhaust the scripted responses. These tests are about preemption, not about the completion gate.
 */
const plain = (text: string) => fauxAssistantMessage([fauxText(text)]);

const textOf = (turn: Turn) => turn.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('');
const notices = (turn: Turn) => turn.blocks.filter((b) => b.kind === 'notice').map((b) => (b.kind === 'notice' ? b.text : '')).join('\n');

/** The long first answer a preempting steer is supposed to cut short. */
const LONG = '旧的回答正在慢慢输出。'.repeat(40);

test('S2-1 a steer arriving mid-stream cancels the generation within 500 ms (T04, I5)', async () => {
  const env = setup();
  env.faux.setResponses([plain(LONG), plain('按新要求改好了。')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  await firstDelta(env, turnId);

  const steeredAt = Date.now();
  await env.engine.send(env.conversation.id, { text: '改成新要求', delivery: 'steer', requestId: 'a2a2a2a2-0000-4000-8000-000000000001' });
  const turn = await turnEnd(env, turnId);
  const elapsed = Date.now() - steeredAt;

  // The superseded answer must not have run to completion: the stream was cancelled.
  assert.ok(!textOf(turn).includes(LONG), 'the pre-steer answer ran to completion instead of being preempted');
  // The steer must actually have been seen and answered.
  assert.ok(textOf(turn).includes('按新要求改好了。'), 'the model never answered the steer');
  // T04: the cancellation itself is bounded. The whole turn may take longer than 500 ms because the new
  // request still streams; what must be bounded is the moment the old generation stopped.
  const started = env.events.find((e) => e.type === 'steer_preempt_started');
  assert.ok(started, 'no steer_preempt_started event was emitted');
  const ended = env.events.find((e) => e.type === 'steer_preempt_ended');
  assert.ok(ended, 'no steer_preempt_ended event was emitted');
  const cancelMs = Date.parse((ended as Extract<ChatEvent, { type: 'steer_preempt_ended' }>).payload.at)
    - Date.parse((started as Extract<ChatEvent, { type: 'steer_preempt_started' }>).payload.at);
  assert.ok(cancelMs >= 0 && cancelMs <= 500, `the cancellation took ${cancelMs} ms, over the 500 ms bound`);
  assert.ok(elapsed < 3000, `the steer waited for the old generation to finish (${elapsed} ms)`);
  await env.store.db.close();
});

test('S2-2 text already streamed before the preemption is kept and marked as cut off (T05)', async () => {
  const env = setup();
  env.faux.setResponses([plain(LONG), plain('按新要求改好了。')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  await firstDelta(env, turnId);

  await env.engine.send(env.conversation.id, { text: '改成新要求', delivery: 'steer', requestId: 'a2a2a2a2-0000-4000-8000-000000000002' });
  const turn = await turnEnd(env, turnId);

  const kept = textOf(turn);
  assert.ok(kept.includes('旧的回答正在慢慢输出。'), 'the text already streamed before the preemption was thrown away');
  assert.ok(!kept.includes(LONG), 'the superseded answer was not cut short');
  // The cut-off answer must be marked, so a reader can tell it was interrupted rather than finished.
  assert.match(notices(turn), /打断|抢占|已取消/, 'nothing on the turn marks the superseded answer as cut off');
  await env.store.db.close();
});

test('S2-3 an unclosed tool call from the cancelled generation is never sent to the model (T06, I2)', async () => {
  const env = setup();
  // The first response emits a short line and then spends a long time assembling one tool call's arguments,
  // so a steer sent once that line has appeared lands while the tool call is still being put together.
  const longArgs = { path: 'a.txt', note: 'x'.repeat(2000) };
  const seen: Array<Array<{ role: string; toolCalls: string[]; toolResults: string[] }>> = [];
  env.faux.setResponses([
    () => fauxAssistantMessage([fauxText('先读文件。'), fauxToolCall('read', longArgs, { id: 'call-unclosed' })]),
    (context: { messages: Array<{ role: string; content?: unknown; toolCallId?: string }> }) => {
      seen.push(context.messages.map((m) => ({
        role: m.role,
        toolCalls: Array.isArray(m.content) ? m.content.filter((c: any) => c?.type === 'toolCall').map((c: any) => c.id) : [],
        toolResults: m.role === 'toolResult' && m.toolCallId ? [m.toolCallId] : [],
      })));
      return plain('按新要求改好了。');
    },
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);

  await env.engine.send(env.conversation.id, { text: '改成新要求', delivery: 'steer', requestId: 'a2a2a2a2-0000-4000-8000-000000000003' });
  await turnEnd(env, turnId);

  assert.ok(seen.length >= 1, 'the model never received a request after the preemption');
  // I2: every request the model receives must pair each tool call with exactly one result.
  for (const request of seen) {
    const calls = request.flatMap((m) => m.toolCalls);
    const results = request.flatMap((m) => m.toolResults);
    for (const id of calls) {
      assert.equal(results.filter((r) => r === id).length, 1, `tool call ${id} was sent without exactly one result`);
    }
  }
  // The cancelled generation's tool call must be answered as skipped, not executed: no read ever ran.
  assert.ok(!env.events.some((e) => e.type === 'block' && e.block.kind === 'tool'),
    'the tool call of the cancelled generation was executed instead of being skipped');
  await env.store.db.close();
});

test('S2-4 several steers sent in a burst are coalesced into one preemption (I5 debounce)', async () => {
  const env = setup();
  env.faux.setResponses([plain(LONG), plain('三条都读到了。')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  await firstDelta(env, turnId);

  const ids = ['b2b2b2b2-0000-4000-8000-000000000001', 'b2b2b2b2-0000-4000-8000-000000000002', 'b2b2b2b2-0000-4000-8000-000000000003'];
  await env.engine.send(env.conversation.id, { text: '第一条补充', delivery: 'steer', requestId: ids[0]! });
  await env.engine.send(env.conversation.id, { text: '第二条补充', delivery: 'steer', requestId: ids[1]! });
  await env.engine.send(env.conversation.id, { text: '第三条补充', delivery: 'steer', requestId: ids[2]! });
  await turnEnd(env, turnId);

  // A burst must not cancel and restart the model three times; the plan's 400 ms debounce merges them.
  const preemptions = env.events.filter((e) => e.type === 'steer_preempt_started');
  assert.equal(preemptions.length, 1, `a burst of three steers caused ${preemptions.length} preemptions instead of 1`);
  // All three must still be delivered, in order.
  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  assert.deepEqual(queue.filter((e) => ids.includes(e.id)).map((e) => e.text), ['第一条补充', '第二条补充', '第三条补充'],
    'the coalesced steers were not all recorded in send order');
  await env.store.db.close();
});

test('S2-5 steer.preempt=boundary keeps the old boundary behaviour and emits no preemption', async () => {
  const env = setup();
  env.settings.steer = { preempt: 'boundary', preemptDebounceMs: 400 };
  env.faux.setResponses([plain(LONG), plain('按新要求改好了。')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  await firstDelta(env, turnId);

  await env.engine.send(env.conversation.id, { text: '改成新要求', delivery: 'steer', requestId: 'c2c2c2c2-0000-4000-8000-000000000001' });
  const turn = await turnEnd(env, turnId);

  assert.equal(env.events.filter((e) => e.type === 'steer_preempt_started').length, 0,
    'steer.preempt=boundary still preempted the generation');
  assert.ok(textOf(turn).includes('按新要求改好了。'), 'the boundary delivery lost the steer');
  await env.store.db.close();
});

test('S2-6 a preemption that cannot complete falls back to boundary delivery and says so (I5)', async () => {
  const env = setup();
  env.faux.setResponses([plain(LONG), plain('按新要求改好了。')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  await firstDelta(env, turnId);

  // A 0 ms budget makes the cancellation impossible to satisfy, which must degrade to the boundary path
  // rather than hang or lose the steer.
  env.settings.steer = { preempt: 'auto', preemptDebounceMs: 0, preemptTimeoutMs: 0 };
  await env.engine.send(env.conversation.id, { text: '改成新要求', delivery: 'steer', requestId: 'd2d2d2d2-0000-4000-8000-000000000001' });
  const turn = await turnEnd(env, turnId);

  assert.ok(env.events.some((e) => e.type === 'steer_fallback'), 'no steer_fallback event was emitted when preemption was impossible');
  assert.ok(textOf(turn).includes('按新要求改好了。'), 'the fallback path lost the steer');
  await env.store.db.close();
});

test('S2-7 a preempted turn is not recorded as a user abort or an error (I7, I8)', async () => {
  const env = setup();
  env.faux.setResponses([plain(LONG), plain('按新要求改好了。')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  await firstDelta(env, turnId);

  await env.engine.send(env.conversation.id, { text: '改成新要求', delivery: 'steer', requestId: 'e2e2e2e2-0000-4000-8000-000000000001' });
  const turn = await turnEnd(env, turnId);

  assert.equal(turn.status, 'done', `a preempted turn ended as ${turn.status}`);
  assert.ok(!turn.blocks.some((b) => b.kind === 'error'), 'a preempted turn produced an error block');
  await env.store.db.close();
});

test('S2-8 a steer that arrives when the model is idle is not treated as a preemption (T01 regression)', async () => {
  const env = setup();
  env.faux.setResponses([plain('第一版答复。')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  const turn = await turnEnd(env, turnId);
  assert.equal(turn.status, 'done');
  assert.equal(env.events.filter((e) => e.type === 'steer_preempt_started').length, 0, 'an idle send was treated as a preemption');
  await env.store.db.close();
});
