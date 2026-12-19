/** Offline production bot ingress tests driven through a synthetic Feishu session. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { BotFetcher, WebSocketLike } from '../../src/chat/bot/channel.ts';
import { encodeFrame } from '../../src/chat/bot/feishu.ts';
import { createBot } from '../../src/chat/bot/index.ts';
import { createEventBus } from '../../src/chat/events.ts';
import { createMissionControl } from '../../src/chat/mission-control.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { BotSettings, ChatEngine, Conversation, Turn } from '../../src/chat/types.ts';
import { createExtensionHost } from '../../src/runtime/extension-host.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Bound waits for asynchronous adapter and polling behavior. */
async function waitFor(condition: () => boolean, description: string) {
  for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) await delay(5);
  assert.ok(condition(), description);
}

/** Keep retired socket callbacks callable, which models an event delivered after shutdown. */
function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpRoot, 'bot-mission-ingress-'));
  const store = openChatStore(project);
  const bus = createEventBus();
  const settings = defaultSettings();
  const channel: Extract<BotSettings['channels'][number], { kind: 'feishu' }> = {
    kind: 'feishu', enabled: true, appId: 'fixture-app', appSecret: 'fixture-first', allowUsers: ['alice', 'mallory'],
  };
  Object.assign(settings.bot, { enabled: true, project, access: 'edit', channels: [channel] });
  const stillRunning = Promise.withResolvers<void>();
  const sockets: WebSocketLike[] = [];
  const messages: { chat: string; text: string; token?: string }[] = [];
  const approvals: unknown[][] = [];
  let runStarted = false;
  let runFinished = false;
  let runCount = 0;
  let messageId = 0;
  const fetcher: BotFetcher = async (url, init) => {
    const body = JSON.parse(init.body ?? '{}');
    const ok = (value: unknown) => ({ status: 200, text: async () => JSON.stringify(value) });
    if (url.endsWith('/callback/ws/endpoint')) return ok({ code: 0, data: { URL: 'wss://fixture.invalid/ws?service_id=1' } });
    if (url.endsWith('/tenant_access_token/internal')) return ok({ code: 0, tenant_access_token: body.app_secret });
    if (url.includes('/im/v1/messages?')) {
      messages.push({ chat: body.receive_id, text: JSON.parse(body.content).text, token: init.headers?.Authorization });
      return ok({ code: 0 });
    }
    throw Error(`Unexpected offline request ${url}`);
  };
  const engine = {
    createConversation(input) {
      const owner = { id: 'fixture-conversation', ...input, title: input.title ?? '', updatedAt: 'now', lastStatus: 'idle' } as Conversation;
      store.saveConversation(owner);
      return owner;
    },
    getConversation(id) { return { conversation: store.getConversation(id)!, turns: store.listTurns(id) }; },
    async runToCompletion(id) {
      runCount += 1;
      const turn = { id: 'fixture-turn', conversationId: id, status: 'running', access: 'edit', startedAt: 'now', blocks: [
        { kind: 'approval', id: 'fixture-block', approvalId: 'fixture-approval', decision: 'pending', toolName: 'bash', summary: 'Offline review' },
      ] } as Turn;
      store.saveTurn(turn);
      bus.emit({ type: 'block', conversationId: id, turnId: turn.id, block: turn.blocks[0]! });
      runStarted = true;
      await stillRunning.promise;
      runFinished = true;
      return { turn: { ...turn, status: 'done' }, text: 'Finished' };
    },
    resolveApproval(...args) { approvals.push(args); },
    async abort() {},
  } satisfies Pick<ChatEngine, 'createConversation' | 'getConversation' | 'runToCompletion' | 'resolveApproval' | 'abort'>;
  const mission = createMissionControl({ store, bus, engine, projectIdFor: () => 'fixture-project', botSettings: () => settings.bot });
  const bot = createBot({ store, bus, engine, rateLimitMs: 0,
    settings: { get: () => settings, update: () => settings }, fetcher, pairedSenders: () => ['open:alice', 'open:mallory'],
    webSocket: () => {
      const socket: WebSocketLike = { binaryType: '', send() {}, close() { socket.onclose?.({}); },
        onmessage: null, onopen: null, onclose: null, onerror: null };
      sockets.push(socket);
      return socket;
    },
  });
  bot.gateway().attachMissionControl(mission);
  const host = createExtensionHost({ bus });
  host.register(bot.gateway().definition());
  t.after(async () => {
    stillRunning.resolve();
    if (runStarted) await waitFor(() => messages.some(message => message.text === 'Finished'), 'turn cleanup reply');
    await bot.stop();
    await host.dispose();
    mission.close();
    store.db.close();
  });
  return {
    bot, channel, sockets, messages, approvals, get runStarted() { return runStarted; },
    get runFinished() { return runFinished; }, get runCount() { return runCount; },
    async start() { await host.start(); bot.start(); await bot.applySettings(); },
    deliver(socket: WebSocketLike, sender: string, chat: string, text: string) {
      const id = String(++messageId);
      const event = { header: { event_type: 'im.message.receive_v1', event_id: id }, event: {
        sender: { sender_id: { open_id: sender }, sender_type: 'user' },
        message: { chat_id: chat, chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) },
      } };
      assert.ok(socket.onmessage);
      socket.onmessage({ data: encodeFrame({ seqId: 1n, logId: 1n, service: 1, method: 1,
        headers: [{ key: 'type', value: 'event' }], payload: new TextEncoder().encode(JSON.stringify(event)) }) });
    },
  };
}

test('a live Feishu turn can receive its own mission control, while another paired sender cannot spend its code', async t => {
  const f = fixture(t);
  await f.start();
  const socket = f.sockets[0]!;
  f.deliver(socket, 'alice', 'room', 'start a long turn');
  await waitFor(() => f.runStarted, 'the open turn must occupy the normal queue');
  f.deliver(socket, 'alice', 'room', '/control');
  await waitFor(() => f.messages.length >= 2, 'the event push and /control reply must arrive before the turn finishes');
  const code = /同意 ([a-f0-9]{16})/.exec(f.messages.at(-1)?.text ?? '')?.[1];
  assert.ok(code);
  assert.ok(f.messages.every(message => message.chat === 'room' && message.token === 'Bearer fixture-first'));
  f.deliver(socket, 'mallory', 'room', `同意 ${code}`);
  await waitFor(() => f.messages.some(message => /无权/.test(message.text)), 'another paired sender receives a refusal');
  assert.deepEqual(f.approvals, []);
  f.deliver(socket, 'alice', 'different-room', `同意 ${code}`);
  await waitFor(() => f.messages.some(message => message.chat === 'different-room' && /无权/.test(message.text)), 'the code is also bound to its chat');
  f.deliver(socket, 'alice', 'room', `同意 ${code}`);
  await waitFor(() => f.approvals.length === 1, 'owner approval must run with the chat queue still occupied');
  assert.deepEqual(f.approvals, [['fixture-approval', 'allow']]);
  assert.equal(f.runFinished, false);
  assert.equal(f.runCount, 1);
});

test('Feishu rejects callbacks on credential change and from an instance retired under the same credential', async t => {
  const f = fixture(t);
  await f.start();
  const first = f.sockets[0]!;
  f.channel.appSecret = 'fixture-second';
  f.deliver(first, 'alice', 'before-apply', '/control');
  await nextTick();
  assert.deepEqual<typeof f.messages>(f.messages, [], 'a stale credential must fail even before applySettings');
  await f.bot.applySettings();
  await waitFor(() => f.sockets.length === 2, 'rotated socket opened');
  const second = f.sockets[1]!;
  f.channel.appSecret = 'fixture-first';
  await f.bot.applySettings();
  await waitFor(() => f.sockets.length === 3, 'replacement socket opened');
  const current = f.sockets[2]!;
  f.deliver(first, 'alice', 'retired-same-credential', '/control');
  f.deliver(second, 'alice', 'retired-other-credential', '/control');
  f.deliver(current, 'alice', 'current', '/control');
  await waitFor(() => f.messages.some(message => message.chat === 'current'), 'current replacement must still accept commands');
  assert.deepEqual(f.messages.map(message => message.chat), ['current']);
  assert.equal(f.runCount, 0);
});
