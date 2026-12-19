/**
 * S1 engine tests: Trutina owns the steer queue end to end.
 *
 * Red on the pre-S1 engine, green after. Nothing here may be weakened: each assertion is the behaviour the
 * steer plan requires (T01-T03, T12-T15, T17-T20), checked against a real engine and a scripted provider.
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

const root = `${tmpRoot}/harness-steer-s1-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* a live handle may linger briefly */ } });
let counter = 0;

type Faux = { id: string; faux: FauxProviderHandle; info: ModelInfo };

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
  return { bus, engine, conversation, faux: models[0]!.faux, store, events, runtime, settings };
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
 * exhaust the scripted responses. These tests are about steering, not about the completion gate.
 */
const plain = (text: string) => fauxAssistantMessage([fauxText(text)]);
const filler = (text: string) => text.repeat(20);

const textOf = (turn: Turn) => turn.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('');
const notices = (turn: Turn) => turn.blocks.filter((b) => b.kind === 'notice').map((b) => (b.kind === 'notice' ? b.text : '')).join('\n');

test('S1-1 a steer sent while idle still starts a normal turn (T01 regression)', async () => {
  const env = setup();
  env.faux.setResponses([fauxAssistantMessage([fauxText('第一版答复。')])]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  const turn = await turnEnd(env, turnId);
  assert.equal(turn.status, 'done');
  assert.ok(textOf(turn).includes('第一版答复。'));
  await env.store.db.close();
});

test('S1-2 a steer records a durable queue entry the engine can list and the session has not yet seen', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答正在慢慢输出，'.repeat(30))]),
    fauxAssistantMessage([fauxText('按新要求调整过了。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先写一版' });
  await firstDelta(env, turnId);

  const sent = await env.engine.send(env.conversation.id, { text: '改成新要求', delivery: 'steer', requestId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(sent.turnId, turnId);

  // The queue is readable while the turn is running, and the entry names the message that created it.
  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  const entry = queue.find((e) => e.id === '11111111-1111-4111-8111-111111111111');
  assert.ok(entry, 'the engine exposes no steer queue entry for a message sent mid-run');
  assert.equal(entry!.text, '改成新要求');
  assert.equal(entry!.mode, 'steer');
  assert.equal(entry!.turnId, turnId);
  assert.ok(['queued', 'delivered'].includes(entry!.status), `unexpected status ${entry!.status}`);
  await turnEnd(env, turnId);
  await env.store.db.close();
});

test('S1-3 a steer the session has not drained can be withdrawn, and its text never reaches the model (T15)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('先给第一版。')]),
    fauxAssistantMessage([fauxText('这句不该出现，')]),
    fauxAssistantMessage([fauxText('最后一版答复。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);

  const sent = await env.engine.send(env.conversation.id, { text: '这句要撤回', delivery: 'followUp', requestId: '22222222-2222-4222-8222-222222222222' });
  assert.equal(sent.turnId, turnId);

  const withdrawn = await env.engine.withdrawSteer?.(env.conversation.id, '22222222-2222-4222-8222-222222222222');
  assert.equal(withdrawn, true, 'the engine offers no way to withdraw a queued steer');

  const turn = await turnEnd(env, turnId);
  assert.ok(!textOf(turn).includes('这句不该出现'), 'the withdrawn steer still reached the model');
  assert.ok(!turn.messages?.some((m) => m.text === '这句要撤回'), 'the withdrawn steer is still recorded on the turn');
  await env.store.db.close();
});

test('S1-4 withdrawing a steer the model already saw is refused with a reason (T15 second half)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('先给第一版。')]),
    fauxAssistantMessage([fauxText('已按补充说明调整。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);
  await env.engine.send(env.conversation.id, { text: '补充一句', delivery: 'steer', requestId: '33333333-3333-4333-8333-333333333333' });
  await turnEnd(env, turnId);

  // By now the session has drained it; a late withdrawal must be refused rather than silently ignored.
  await assert.rejects(
    () => Promise.resolve(env.engine.withdrawSteer!(env.conversation.id, '33333333-3333-4333-8333-333333333333')),
    (error: unknown) => error instanceof Error && /已经送达|已经撤回|不在队列/.test(error.message),
  );
  await env.store.db.close();
});

test('S1-5 three steers keep their order and are all recorded (T12)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(20))]),
    fauxAssistantMessage([fauxText('三条都读到了。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);

  const ids = ['44444444-4444-4444-8444-444444444441', '44444444-4444-4444-8444-444444444442', '44444444-4444-4444-8444-444444444443'];
  await env.engine.send(env.conversation.id, { text: '第一条补充', delivery: 'steer', requestId: ids[0]! });
  await env.engine.send(env.conversation.id, { text: '第二条补充', delivery: 'steer', requestId: ids[1]! });
  await env.engine.send(env.conversation.id, { text: '第三条补充', delivery: 'steer', requestId: ids[2]! });

  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  const ordered = queue.filter((e) => ids.includes(e.id)).map((e) => e.text);
  assert.deepEqual(ordered, ['第一条补充', '第二条补充', '第三条补充'], 'the three steers were not recorded in send order');
  await turnEnd(env, turnId);
  await env.store.db.close();
});

test('S1-6 resending the same clientMsgId while the turn runs does not double-deliver (T14)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(20))]),
    fauxAssistantMessage([fauxText('只读一次。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);

  const id = '55555555-5555-4555-8555-555555555555';
  await env.engine.send(env.conversation.id, { text: '只发一次', delivery: 'steer', requestId: id });
  await env.engine.send(env.conversation.id, { text: '只发一次', delivery: 'steer', requestId: id });

  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  assert.equal(queue.filter((e) => e.id === id).length, 1, 'the same clientMsgId produced two queue entries');
  const turn = await turnEnd(env, turnId);
  assert.equal(turn.messages?.filter((m) => m.text === '只发一次').length, 1, 'the same clientMsgId was recorded on the turn twice');
  await env.store.db.close();
});

test('S1-7 a queued entry survives a process restart and is requeued, not lost (T14)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(30))]),
    fauxAssistantMessage([fauxText('恢复后读到了。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);
  await env.engine.send(env.conversation.id, { text: '崩溃前发的引导', delivery: 'steer', requestId: '66666666-6666-4666-8666-666666666666' });

  // Simulate the process ending mid-run: drop the engine, then open a new one on the same store.
  await env.engine.close();
  const engine2 = createChatEngine({ runtime: env.runtime, store: env.store, bus: env.bus, models: catalog([slowModel('faux2')]),
    settings: () => env.settings, extensions: [], piRetryBaseMs: 5, backgroundReadyMs: 4000 });
  const queue = engine2.steerQueue?.(env.conversation.id) ?? [];
  const entry = queue.find((e) => e.id === '66666666-6666-4666-8666-666666666666');
  assert.ok(entry, 'the queued steer did not survive the restart');
  assert.equal(entry!.status, 'requeued', `expected a requeued entry after restart, got ${entry!.status}`);
  await env.store.db.close();
});

test('S1-8 a queued entry can be edited and re-moded before delivery', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(30))]),
    fauxAssistantMessage([fauxText('按改过的要求调整过了。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);
  const id = '77777777-7777-4777-8777-777777777777';
  await env.engine.send(env.conversation.id, { text: '原来说法', delivery: 'steer', requestId: id });

  const edited = await env.engine.editSteer?.(env.conversation.id, id, { text: '改过的说法', mode: 'followUp' });
  assert.equal(edited?.text, '改过的说法');
  assert.equal(edited?.mode, 'followUp');
  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  assert.equal(queue.find((e) => e.id === id)?.text, '改过的说法');
  await turnEnd(env, turnId);
  await env.store.db.close();
});

test('S1-9 the queue can be reordered, and the new order is what gets delivered (reorder)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(30))]),
    fauxAssistantMessage([fauxText('按新顺序调整过了。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);
  const a = '88888888-8888-4888-8888-888888888881';
  const b = '88888888-8888-4888-8888-888888888882';
  await env.engine.send(env.conversation.id, { text: '甲', delivery: 'steer', requestId: a });
  await env.engine.send(env.conversation.id, { text: '乙', delivery: 'steer', requestId: b });

  const moved = await env.engine.reorderSteer?.(env.conversation.id, [b, a]);
  assert.equal(moved, 2, 'the engine did not reorder the queue');
  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  assert.deepEqual(queue.filter((e) => [a, b].includes(e.id)).map((e) => e.text), ['乙', '甲']);
  await turnEnd(env, turnId);
  await env.store.db.close();
});

test('S1-10 a steer does not pause the turn or fire an interrupt (T20)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(20))]),
    fauxAssistantMessage([fauxText('继续往下写。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);
  await env.engine.send(env.conversation.id, { text: '补充一句', delivery: 'steer', requestId: '99999999-9999-4999-8999-999999999999' });
  const turn = await turnEnd(env, turnId);
  assert.notEqual(turn.status, 'aborted', 'the steer aborted the turn');
  assert.notEqual(turn.status, 'error', 'the steer turned the run into an error');
  assert.ok(!notices(turn).includes('中断'), 'the steer was reported as an interruption');
  await env.store.db.close();
});

test('S1-11 a steer is not counted as an idle timeout by the watchdog (T19)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(20))]),
    fauxAssistantMessage([fauxText('继续往下写。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);
  await env.engine.send(env.conversation.id, { text: '补充一句', delivery: 'steer', requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  const turn = await turnEnd(env, turnId);
  assert.ok(!turn.blocks.some((b) => b.kind === 'error' && b.id === 'error:idle'), 'the steer tripped the idle watchdog');
  await env.store.db.close();
});

// ---- coalesce (T12) ----

/** The user messages the provider actually saw on its Nth request, in order. */
function userTextsOf(context: { messages: { role: string; content: unknown }[] }): string[] {
  return context.messages
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : (m.content as { text?: string }[]).map((c) => c.text ?? '').join('')));
}

test('S1-12 coalesce=all hands the session every pending steer at one boundary, in order (T12)', async () => {
  const env = setup();
  const seen: string[][] = [];
  // Every request is recorded, so `seen[n]` really is the model's n-th request.
  env.faux.setResponses([
    (context) => { seen.push(userTextsOf(context as never)); return fauxAssistantMessage([fauxText('旧的回答。'.repeat(30))]); },
    (context) => { seen.push(userTextsOf(context as never)); return fauxAssistantMessage([fauxText('三条一起读到了。')]); },
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);

  const ids = ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3'];
  await env.engine.send(env.conversation.id, { text: '第一条补充', delivery: 'steer', requestId: ids[0]!, coalesce: 'all' });
  await env.engine.send(env.conversation.id, { text: '第二条补充', delivery: 'steer', requestId: ids[1]!, coalesce: 'all' });
  await env.engine.send(env.conversation.id, { text: '第三条补充', delivery: 'steer', requestId: ids[2]!, coalesce: 'all' });
  await turnEnd(env, turnId);

  // The second request must carry all three in send order, injected as one batch at one boundary.
  // Matching is on the exact text the engine handed the session (`expanded`), which is also how the engine
  // itself recognises an entry in the session's queue; a substring match would also hit the requirements
  // ledger block, which quotes the steer text.
  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  const expandedOf = (id: string) => queue.find((e) => e.id === id)?.expanded;
  const boundaryOf = (id: string) => {
    const expanded = expandedOf(id);
    assert.ok(expanded, `the engine recorded no handed-over text for ${id}`);
    return seen.findIndex((texts) => texts.includes(expanded!));
  };
  const boundaries = ids.map(boundaryOf);
  assert.ok(boundaries.every((at) => at >= 0), `coalesce=all did not deliver every steer to the model: ${JSON.stringify(boundaries)}`);
  assert.equal(new Set(boundaries).size, 1, `coalesce=all did not inject all three steers at one boundary: ${JSON.stringify(boundaries)}`);
  // Order is preserved within that one boundary.
  const batch = seen[boundaries[0]!]!;
  const positions = ids.map((id) => batch.indexOf(expandedOf(id)!));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, `the coalesced order was not preserved: ${JSON.stringify(positions)}`);
  await env.store.db.close();
});

test('S1-13 coalesce=one keeps the remaining steers withdrawable until their own boundary (T12)', async () => {
  const env = setup();
  const seen: string[][] = [];
  env.faux.setResponses([
    (context) => { seen.push(userTextsOf(context as never)); return fauxAssistantMessage([fauxText('旧的回答。'.repeat(30))]); },
    (context) => { seen.push(userTextsOf(context as never)); return fauxAssistantMessage([fauxText('先读第一条。')]); },
    (context) => { seen.push(userTextsOf(context as never)); return fauxAssistantMessage([fauxText('再读第二条。')]); },
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);

  const first = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const second = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
  await env.engine.send(env.conversation.id, { text: '第一条补充', delivery: 'steer', requestId: first, coalesce: 'one' });
  await env.engine.send(env.conversation.id, { text: '第二条补充', delivery: 'steer', requestId: second, coalesce: 'one' });

  // With one-at-a-time, the second steer is still ours: it must be withdrawable before its own boundary.
  const before = env.engine.steerQueue?.(env.conversation.id) ?? [];
  const held = before.find((e) => e.id === second);
  assert.ok(held, 'the second steer was never recorded');
  assert.ok(['queued', 'delivered'].includes(held!.status), `the second steer is not still pending, got ${held!.status}`);

  // And it really is one at a time: the two steers must enter the transcript at different boundaries.
  // (A user message stays in the transcript, so a later request legitimately carries both; what matters is
  // where each one first appears. Under coalesce=all both would first appear in the same request.)
  await turnEnd(env, turnId);
  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  const boundaryOf = (id: string) => {
    const expanded = queue.find((e) => e.id === id)?.expanded;
    assert.ok(expanded, `the engine recorded no handed-over text for ${id}`);
    return seen.findIndex((texts) => texts.includes(expanded!));
  };
  const firstAt = boundaryOf(first);
  const secondAt = boundaryOf(second);
  assert.ok(firstAt >= 0, 'the first steer never reached the model');
  assert.ok(secondAt >= 0, 'the second steer never reached the model');
  assert.ok(firstAt < secondAt, `coalesce=one injected both steers at one boundary (requests ${firstAt} and ${secondAt})`);
  assert.ok(!seen[firstAt]!.includes(queue.find((e) => e.id === second)!.expanded!), 'the first steer boundary also carried the second steer');
  await env.store.db.close();
});

test('S1-14 a steer that arrives after the turn already ended becomes the next turn, not a lost message (T13)', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('第一轮答完。')]),
    fauxAssistantMessage([fauxText('第二轮答完。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await turnEnd(env, turnId);

  // The run is over, so this is an ordinary send: it must start a new turn rather than vanish.
  const second = await env.engine.send(env.conversation.id, { text: '接着做', delivery: 'steer', requestId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' });
  assert.notEqual(second.turnId, turnId, 'a post-turn steer was attached to the finished turn');
  const turn = await turnEnd(env, second.turnId);
  assert.equal(turn.status, 'done');
  assert.ok(textOf(turn).includes('第二轮答完。'), 'the post-turn steer never reached the model');
  await env.store.db.close();
});

// ---- mode / clientMsgId aliases ----

test('S1-15 mode and clientMsgId are accepted as the plan spells them, and mean delivery and requestId', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(30))]),
    fauxAssistantMessage([fauxText('按别名送达。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);

  const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  // The plan's own spelling: mode "queue" is the follow-up mode, clientMsgId is the idempotency key.
  const sent = await env.engine.send(env.conversation.id, { text: '用别名发', mode: 'queue', clientMsgId: id });
  assert.equal(sent.turnId, turnId);

  const entry = (env.engine.steerQueue?.(env.conversation.id) ?? []).find((e) => e.id === id);
  assert.ok(entry, 'the clientMsgId alias did not become the queue entry id');
  assert.equal(entry!.mode, 'followUp', 'mode "queue" did not mean the follow-up mode');
  await turnEnd(env, turnId);
  await env.store.db.close();
});

test('S1-16 a clientMsgId resend is still idempotent, and delivery wins over a conflicting mode alias', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(30))]),
    fauxAssistantMessage([fauxText('只发一次。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);

  const id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  // Both spellings of the same send disagree: the engine's own `delivery` is the authority.
  await env.engine.send(env.conversation.id, { text: '只发一次', delivery: 'steer', clientMsgId: id });
  assert.equal((env.engine.steerQueue?.(env.conversation.id) ?? []).find((e) => e.id === id)?.mode, 'steer',
    'the mode alias overrode an explicit delivery');
  // A resend with the same clientMsgId must not create a second entry, even with a different mode alias.
  await env.engine.send(env.conversation.id, { text: '只发一次', clientMsgId: id, mode: 'queue' });

  const queue = env.engine.steerQueue?.(env.conversation.id) ?? [];
  assert.equal(queue.filter((e) => e.id === id).length, 1, 'the same clientMsgId produced two queue entries');
  const turn = await turnEnd(env, turnId);
  assert.equal(turn.messages?.filter((m) => m.text === '只发一次').length, 1, 'the same clientMsgId was recorded on the turn twice');
  await env.store.db.close();
});

test('S1-17 an unknown mode alias is rejected rather than silently defaulted', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxText('旧的回答。'.repeat(30))]),
    fauxAssistantMessage([fauxText('不该开始。')]),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '开始' });
  await firstDelta(env, turnId);
  await assert.rejects(
    () => Promise.resolve(env.engine.send(env.conversation.id, { text: 'x', mode: 'interrupt' } as never)),
    (error: unknown) => error instanceof Error && /mode|方式/.test(error.message),
  );
  // An unknown coalesce must be refused the same way, not quietly treated as "all".
  await assert.rejects(
    () => Promise.resolve(env.engine.send(env.conversation.id, { text: 'x', coalesce: 'some' } as never)),
    (error: unknown) => error instanceof Error && /coalesce|合并/.test(error.message),
  );
  // Neither refused send may have left anything in the queue or on the turn.
  assert.deepEqual(env.engine.steerQueue?.(env.conversation.id) ?? [], [], 'a rejected send still created a queue entry');
  await turnEnd(env, turnId);
  await env.store.db.close();
});
