/** An in-process channel exercises the same durable cards and host approvals as the workbench. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathKey } from '../../src/platform.ts';
import { createExtensionHost } from '../../src/runtime/extension-host.ts';
import { createChannelGateway } from '../../src/chat/bot/gateway.ts';
import { createPairingCore } from '../../src/chat/bot/pairing.ts';
import { createEventBus } from '../../src/chat/events.ts';
import { createMissionControl, missionOperator } from '../../src/chat/mission-control.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('paired channel cards survive gateway restart, share web receipts and are bound to sender, account, permissions and version', async t => {
  const project = mkdtempSync(join(tmpRoot, 'mission-channel-'));
  let store = openChatStore(project);
  t.after(() => store.db.close());
  const bot = { ...defaultSettings().bot, project, enabled: true, access: 'edit' as const,
    channels: [{ kind: 'telegram' as const, enabled: true, token: '17:offline', proxy: '', allowUsers: ['alice', 'mallory'] }] };
  const origin = 'bot:telegram:v2:private:' + createHash('sha256').update(JSON.stringify(['telegram', '17', pathKey(project), 'private', 'room', 'alice'])).digest('hex');
  const owner = { id: 'c', project, title: 'Bot', origin, updatedAt: 'now', lastStatus: 'running' } as Conversation;
  store.saveConversation(owner);
  const binding = { conversationId: 'c', account: '17', project, origin, isGroup: false, userIds: ['alice'] };
  store.setState('bot.chats', { 'telegram:room': binding });
  const turn = { id: 't', conversationId: 'c', status: 'running', startedAt: 'now', blocks: [
    { kind: 'approval', id: 'b', approvalId: 'ask', decision: 'pending', toolName: 'bash', summary: 'Review change' }],
  } as Turn;
  store.saveTurn(turn);
  const bus = createEventBus(), calls: unknown[][] = [];
  const engine = { getConversation(id: string) { return { conversation: owner, turns: store.listTurns(id) }; },
    async abort() { calls.push(['abort']); }, resolveApproval(...args: unknown[]) { calls.push(args); },
    async pauseTurn() { return true; }, async steerTurn() { return true; } };
  const openMission = () => createMissionControl({ store, bus, engine, projectIdFor: () => 'p', botSettings: () => bot });
  let service = openMission();
  t.after(() => service.close());
  let pairs = ['alice', 'mallory'];
  const makeGateway = () => {
    const gateway = createChannelGateway({ engine, bus, pairing: createPairingCore(), allowUsers: () => bot.channels[0]!.allowUsers,
      pairedSenders: () => pairs });
    gateway.attachMissionControl(service);
    return gateway;
  };
  const message = (text: string, senderId = 'alice') => ({ text, senderId, userIds: [senderId], chatId: 'room', chatLabel: 'Room', isGroup: false });
  const gateway = makeGateway();
  const board = await gateway.decide('telegram', message('/control'));
  const code = /同意 ([a-f0-9]+)/.exec(board?.reply ?? '')?.[1];
  assert.ok(code, board?.reply ?? 'Missing approval card');
  assert.match(board!.reply!, /Review change/);
  assert.match(board!.reply!, /IM 端不会签发/);
  assert.match(board!.reply!, /暂停 [a-f0-9]+/);
  const webCard = service.controls(missionOperator, 'c').find(card => card.action === 'approve')!;
  const web = await service.act(missionOperator, { ...webCard, idempotencyKey: 'web-approval' });
  assert.equal(web.status, 'applied');
  service.close();
  store.db.close();
  store = openChatStore(project);
  service = openMission();
  const restarted = makeGateway();
  assert.equal((await restarted.decide('telegram', message(`同意 ${code}`, 'mallory')))?.route, 'reject');
  assert.equal((await restarted.decide('feishu', message(`同意 ${code}`)))?.route, 'reject');
  assert.deepEqual((await restarted.decide('telegram', message(`同意 ${code}`)))?.receipt,
    { status: 'duplicate', receiptId: web.receiptId });
  assert.match((await restarted.decide('telegram', message(`拒绝 ${code}`)))?.reply ?? '', /冲突/);
  pairs = ['mallory'];
  assert.equal((await restarted.decide('telegram', message(`同意 ${code}`)))?.route, 'reject');
  pairs = ['alice', 'mallory'];
  bot.channels[0]!.allowUsers = ['mallory'];
  assert.equal((await restarted.decide('telegram', message(`同意 ${code}`)))?.route, 'reject');
  bot.channels[0]!.allowUsers = ['alice', 'mallory'];
  bot.channels[0]!.token = '17:refreshed';
  assert.equal((await restarted.decide('telegram', message(`同意 ${code}`)))?.route, 'reject');
  bot.channels[0]!.token = '17:offline';
  assert.deepEqual(calls, [['ask', 'allow']]);
  const pause = /暂停 ([a-f0-9]+)/.exec(board!.reply!)![1];
  store.saveTurn({ ...turn, id: 'new-turn' });
  assert.match((await restarted.decide('telegram', message(`暂停 ${pause}`)))?.reply ?? '', /过期/);
  assert.match((await restarted.decide('telegram', message(`同意 ${code}`)))?.reply ?? '', /过期/);
  bot.channels[0]!.token = '18:rotated';
  assert.equal((await restarted.decide('telegram', message(`同意 ${code}`)))?.route, 'reject');
});

test('production Feishu v2 origin uses the prefixed sender, raw allowlist alias and authoritative per-origin binding', async t => {
  const project = mkdtempSync(join(tmpRoot, 'mission-feishu-'));
  const store = openChatStore(project);
  t.after(() => store.db.close());
  const bus = createEventBus();
  const bot = { ...defaultSettings().bot, project, enabled: true, access: 'edit' as 'edit' | 'read',
    channels: [{ kind: 'feishu' as const, enabled: true, appId: 'cli_example', appSecret: 'offline-secret', allowUsers: ['union-example'] }] };
  const senderId = 'open:ou_example';
  const message = { text: '/control', senderId, userIds: ['ou_example', 'union-example'], chatId: 'oc_example', chatLabel: 'Room', isGroup: false };
  const origin = 'bot:feishu:v2:private:' + createHash('sha256')
    .update(JSON.stringify(['feishu', 'cli_example', pathKey(project), 'private', message.chatId, senderId])).digest('hex');
  const owner = { id: 'primary', project, title: 'Feishu', origin, updatedAt: 'now', lastStatus: 'running' } as Conversation;
  const turn = { id: 'turn', conversationId: owner.id, status: 'running', startedAt: 'now', blocks: [
    { kind: 'approval', id: 'block', approvalId: 'ask', decision: 'pending', toolName: 'bash', summary: 'Feishu change' },
  ] } as Turn;
  store.saveConversation(owner);
  store.saveTurn(turn);
  const binding = { conversationId: owner.id, primed: true, account: 'cli_example', project, origin, isGroup: false, userIds: message.userIds };
  const bindingKey = `bot.conversation.${origin}`;
  store.setState(bindingKey, binding);
  store.setState('bot.chats', { [`feishu:${message.chatId}`]: { ...binding, origin: 'bot:feishu:another-sender' } });
  const calls: unknown[][] = [];
  const engine = { getConversation(id: string) { return { conversation: owner, turns: store.listTurns(id) }; },
    async abort() {}, resolveApproval(...args: unknown[]) { calls.push(args); } };
  const service = createMissionControl({ store, bus, engine, projectIdFor: () => 'p', botSettings: () => bot });
  t.after(service.close);
  const pairing = createPairingCore();
  const pushes: [string, string, string][] = [];
  let now = 0;
  const gateway = createChannelGateway({ engine, bus, pairing, allowUsers: () => bot.channels[0]!.allowUsers,
    now: () => now, replyMission: async (...args) => { pushes.push(args); } });
  gateway.attachMissionControl(service);
  assert.equal(gateway.isMissionCommand('/control@im_bot'), true);
  assert.equal(gateway.isMissionCommand('同意这份方案'), false);
  const host = createExtensionHost({ bus });
  host.register(gateway.definition());
  await host.start();
  t.after(() => host.dispose());
  const pairingCode = pairing.start().code;
  assert.match((await gateway.admit('feishu', { ...message, text: `/pair ${pairingCode}` }) as { reply: string }).reply, /配对成功/);
  await gateway.route('feishu', message, owner.id, {
    text: 'open turn', startTurn: 'open turn', state: 'idle', run: async () => ({ reply: 'started' }),
  });
  const approvalEvent = { type: 'block' as const, conversationId: owner.id, turnId: turn.id, block: turn.blocks[0]! };
  bus.emit({ ...approvalEvent, visibility: 'private' });
  bus.emit({ ...approvalEvent, turnId: 'hidden-turn' });
  assert.equal(pushes.length, 0);
  bus.emit(approvalEvent);
  assert.deepEqual(pushes[0]?.slice(0, 2), ['feishu', message.chatId]);
  const expired = /同意 ([a-f0-9]+)/.exec(pushes[0]?.[2] ?? '')?.[1];
  assert.ok(expired);
  now += 5 * 60 * 1000;
  assert.equal((await gateway.decide('feishu', { ...message, text: `同意 ${expired}` }))?.receipt?.status, 'stale');
  const board = await gateway.decide('feishu', message);
  const code = /同意 ([a-f0-9]+)/.exec(board?.reply ?? '')?.[1];
  assert.ok(code, board?.reply ?? 'Missing approval card');
  const decide = (changes: Partial<typeof message> = {}) =>
    gateway.decide('feishu', { ...message, text: `同意 ${code}`, ...changes });
  assert.equal((await decide({ chatId: 'another-room' }))?.route, 'reject');
  assert.equal((await decide({ senderId: 'ou_example' }))?.route, 'reject');
  assert.equal((await decide({ isGroup: true }))?.route, 'reject');
  const webCard = service.controls(missionOperator, owner.id).find(card => card.action === 'approve')!;
  bot.project = join(project, 'other');
  assert.equal((await decide())?.route, 'reject');
  bot.project = project;
  bot.access = 'read';
  assert.equal((await decide())?.route, 'reject');
  bot.access = 'edit';
  store.setState('bot.chats', { [`feishu:${message.chatId}`]: binding });
  store.setState(bindingKey, null);
  assert.equal((await decide())?.route, 'reject');
  store.setState(bindingKey, binding);
  const [first, retry] = await Promise.all([decide(), decide()]);
  assert.equal(first?.receipt?.status, 'applied');
  assert.deepEqual(retry?.receipt, { status: 'duplicate', receiptId: first?.receipt?.receiptId });
  assert.deepEqual(await service.act(missionOperator, { ...webCard, idempotencyKey: 'web-after-im' }), retry?.receipt);
  assert.equal((await service.act(missionOperator, { ...webCard, action: 'deny', idempotencyKey: 'web-opposite' })).status, 'conflict');
  assert.equal((await decide({ text: `拒绝 ${code}` }))?.receipt?.status, 'conflict');
  assert.equal((await decide({ text: `暂停 ${code}` }))?.receipt?.status, 'conflict');
  store.saveTurn({ ...turn, status: 'done' });
  assert.deepEqual((await decide())?.receipt, retry?.receipt);
  pairing.revokeAll();
  assert.equal((await decide())?.route, 'reject');
  assert.deepEqual(calls, [['ask', 'allow']]);
});
