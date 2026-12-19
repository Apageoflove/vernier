/**
 * Phase F / F4: the channel gateway.
 *
 * Before F4 the bot had no pairing (anyone on the allowlist could drive a conversation), no approval path at
 * all (`approval|approvalId|resolveApproval|callback_query|InlineKeyboard` were ABSENT under `src/chat/bot/`),
 * and `handle()` went straight to `runToCompletion`, so a message that arrived while a turn was running or a
 * question was open never reached `routeInput`.
 *
 * The gateway is three steps, called in this order by the bot's `handle()`:
 *   `admit()`   allowlist, then pairing — returns a reply the bot sends, never sends itself;
 *   `decide()`  an approval is settled only by echoing the nonce from its own card;
 *   `route()`   `routeInput()` places the text from the session state the caller states.
 *
 * F4-G01..G05 pin routing; F4-G06..G10 pin pairing; F4-G11..G16 pin approvals, the A3 refusal and isolation;
 * F4-G17..G21 pin the ExtensionHost registration contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelGateway } from '../../src/chat/bot/gateway.ts';
import { createPairingCore } from '../../src/chat/bot/pairing.ts';
import { createExtensionHost } from '../../src/runtime/extension-host.ts';
import type { SessionState } from '../../src/chat/input-router.ts';
import type { ChatEvent, Conversation, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { IncomingMessage } from '../../src/chat/bot/channel.ts';

function message(over: Partial<IncomingMessage> = {}): IncomingMessage {
  return { chatId: '900', chatLabel: 'Ann', senderId: '111', userIds: ['111'], text: '你好', isGroup: false, ...over };
}

type Call = { kind: 'send' | 'run'; id: string; text: string; delivery?: string };
type Approval = { approvalId: string; decision: string; token?: string };
type Options = {
  /** The session state the caller states to `route()`. */
  state?: SessionState;
  /** Pair the sender up front, so the ordinary paths do not have to present a code. */
  pair?: boolean;
  /** Origin of the conversation the engine reports. */
  origin?: string;
  allowUsers?: string[];
};

function setup(options: Options = {}) {
  const calls: Call[] = [];
  const approvals: Approval[] = [];
  const events: ChatEvent[] = [];
  const sent: Array<{ chatId: string; text: string }> = [];
  const listeners = new Set<(event: ChatEvent) => void>();
  const conversation: Conversation = {
    id: 'c1', title: 't', project: 'F:\\proj', modelId: null, mode: 'chat', permission: 'auto-edit', thinking: 'off',
    pinned: false, archived: false, origin: options.origin ?? 'bot:telegram:v2:private:abc', createdAt: '', updatedAt: '',
    lastStatus: 'idle', unread: false,
  };
  const turns: Turn[] = [];
  const engine = {
    getConversation: (id: string) => ({ conversation, turns }),
    async send(id: string, input: { text: string; delivery?: string }) {
      calls.push({ kind: 'send', id, text: input.text, delivery: input.delivery });
      return { turnId: 't1' };
    },
    async runToCompletion(id: string, input: { text: string }) {
      calls.push({ kind: 'run', id, text: input.text });
      return { turn: { id: 't1', status: 'done', blocks: [] } as unknown as Turn, text: '回复' };
    },
    resolveApproval(approvalId: string, decision: string, token?: string) { approvals.push({ approvalId, decision, token }); },
  };
  const bus = {
    emit(event: ChatEvent) { events.push(event); for (const listener of [...listeners]) listener(event); },
    subscribe(listener: (event: ChatEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const pairing = createPairingCore({ now: () => 0, code: () => 424242 });
  const started = pairing.start();
  pairing.claim(started.id, started.code, 'IM');
  const gateway = createChannelGateway({
    engine: engine as never,
    bus,
    pairing,
    reply: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
    allowUsers: () => options.allowUsers ?? ['111'],
    pairedSenders: () => (options.pair === false ? [] : ['111']),
    chatOf: () => '900',
  });
  /** The request `handle()` builds: the state is stated, so the gateway never needs `getConversation()`. */
  const request = (text: string, state: SessionState = options.state ?? 'idle') => ({
    text, startTurn: text, state,
    // `handle()` closes over the conversation id and maps `{turn, text}` to `{reply, turnStatus}`; so does this.
    run: async (input: { text: string }) => {
      const { turn, text: reply } = await engine.runToCompletion('c1', input);
      return { reply, turnStatus: turn.status };
    },
  });
  return { gateway, calls, approvals, events, sent, pairing, conversation, turns, bus, request };
}

const approvalBlock = (over: Partial<Extract<TurnBlock, { kind: 'approval' }>> = {}): TurnBlock =>
  ({ kind: 'approval', id: 'approval:a1', approvalId: 'a1', toolName: 'write', summary: '写入文件：x.txt', decision: 'pending', ...over }) as TurnBlock;
const questionBlock = (): TurnBlock =>
  ({ kind: 'question', id: 'question:q1', questionId: 'q1', question: '用哪个方案？', choices: ['甲', '乙'] }) as TurnBlock;
const emitBlock = (h: ReturnType<typeof setup>, block: TurnBlock) =>
  h.bus.emit({ type: 'block', conversationId: 'c1', turnId: 't1', block });
const nonceOf = (text: string) => /确认码\s*([a-f0-9]{8})/.exec(text)?.[1];
/** The gateway listens only once the F1 host has started it, so a card test has to serve it first. */
async function serve(h: ReturnType<typeof setup>) {
  const host = createExtensionHost({ bus: h.bus });
  host.register(h.gateway.definition());
  await host.start();
  return host;
}
/** Let the async card push land before asserting on it. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('F4-G01 an idle conversation starts a turn through runToCompletion', async () => {
  const h = setup();
  const result = await h.gateway.route('telegram', message(), 'c1', h.request('你好'));
  assert.equal(result.route, 'start_turn');
  assert.deepEqual(h.calls, [{ kind: 'run', id: 'c1', text: '你好' }]);
  assert.equal(result.reply, '回复');
  // `route()` returns the reply for the bot to send; it sends nothing itself on this path.
  assert.equal(h.sent.length, 0);
});

test('F4-G01b a turn that ends with no text is answered with a placeholder, never with silence', async () => {
  const h = setup();
  const run = async () => ({ reply: '   ', turnStatus: 'done' });
  const result = await h.gateway.route('telegram', message(), 'c1', { text: '你好', startTurn: '你好', state: 'idle', run });
  assert.equal(result.route, 'start_turn');
  assert.equal(result.reply, '（没有回复）');
  assert.equal(result.turnStatus, 'done');
});

test('F4-G02 a running conversation steers instead of opening a second turn', async () => {
  const h = setup();
  const result = await h.gateway.route('telegram', message({ text: '补充' }), 'c1', h.request('补充', 'running'));
  assert.equal(result.route, 'steer');
  assert.deepEqual(h.calls, [{ kind: 'send', id: 'c1', text: '补充', delivery: 'steer' }]);
  // A steer produces no reply of its own: the running turn answers.
  assert.equal(result.reply, undefined);
});

test('F4-G03 /queue asks for the message to wait behind the running turn', async () => {
  const h = setup();
  const result = await h.gateway.route('telegram', message({ text: '/queue 排队的' }), 'c1', h.request('/queue 排队的', 'running'));
  assert.equal(result.route, 'queue');
  // Only the text after the command is queued, as followUp so it appends once the turn ends.
  assert.deepEqual(h.calls, [{ kind: 'send', id: 'c1', text: '排队的', delivery: 'followUp' }]);
});

test('F4-G03b /queue from an idle chat starts a turn with only the text after the command', async () => {
  const h = setup();
  const result = await h.gateway.route('telegram', message({ text: '/queue 排队的' }), 'c1', h.request('/queue 排队的', 'idle'));
  assert.equal(result.route, 'start_turn');
  // The command word is not the turn's text; neither is the caller's startTurn, which still carries it.
  assert.deepEqual(h.calls, [{ kind: 'run', id: 'c1', text: '排队的' }]);
});

test('F4-G04 an open question takes the message as the answer', async () => {
  const h = setup();
  const result = await h.gateway.route('telegram', message({ text: '选第二个' }), 'c1', h.request('选第二个', 'awaiting_answer'));
  assert.equal(result.route, 'answer');
  // engine.send() settles the suspended ask_user itself (engine.ts:2531-2534); the gateway adds no mode.
  assert.deepEqual(h.calls, [{ kind: 'send', id: 'c1', text: '选第二个', delivery: undefined }]);
});

test('F4-G05 a pending approval queues the text and never decides for the operator', async () => {
  const h = setup();
  const result = await h.gateway.route('telegram', message({ text: '继续' }), 'c1', h.request('继续', 'awaiting_approval'));
  assert.equal(result.route, 'queue');
  // Queued behind the decision, as followUp so it appends rather than interrupting once the turn resumes.
  assert.deepEqual(h.calls, [{ kind: 'send', id: 'c1', text: '继续', delivery: 'followUp' }]);
  assert.equal(h.approvals.length, 0);
});

test('F4-G05b a caller that states no state has it read from the engine', async () => {
  const h = setup();
  // The engine's record says running; the caller says nothing. The gateway must read the record, not assume idle.
  h.conversation.lastStatus = 'running';
  const result = await h.gateway.route('telegram', message({ text: '补充' }), 'c1', { text: '补充', startTurn: '补充', run: (() => { throw new Error('must not run'); }) as never });
  assert.equal(result.route, 'steer');
  assert.deepEqual(h.calls, [{ kind: 'send', id: 'c1', text: '补充', delivery: 'steer' }]);
});

test('F4-G06 an unpaired sender is refused and told how to pair', async () => {
  const h = setup({ pair: false });
  const admitted = await h.gateway.admit('telegram', message());
  assert.equal(admitted.ok, false);
  assert.match(admitted.reply, /配对/);
  // `admit()` returns the reply; the bot sends it. Nothing has reached the engine.
  assert.equal(h.calls.length, 0);
  assert.equal(h.sent.length, 0);
});

test('F4-G07 a sender outside the allowlist is refused even when paired', async () => {
  const h = setup();
  const admitted = await h.gateway.admit('telegram', message({ senderId: '222', userIds: ['222'] }));
  assert.equal(admitted.ok, false);
  // An unknown sender gets no reply at all: the bot must not confirm its own existence to strangers.
  assert.equal(admitted.reply, '');
  assert.equal(h.calls.length, 0);
});

test('F4-G08 an empty allowlist refuses everyone, paired or not', async () => {
  const h = setup({ allowUsers: [] });
  const admitted = await h.gateway.admit('telegram', message());
  assert.equal(admitted.ok, false);
  assert.equal(admitted.reply, '');
  assert.equal(h.calls.length, 0);
});

test('F4-G09 /pair with the right code binds the sender; a wrong code is refused', async () => {
  const h = setup({ pair: false });
  h.pairing.start();
  const wrong = await h.gateway.admit('telegram', message({ text: '/pair 000000' }));
  assert.equal(wrong.ok, false);
  assert.match(wrong.reply, /配对失败/);
  const right = await h.gateway.admit('telegram', message({ text: '/pair 424242' }));
  assert.equal(right.ok, false);
  assert.match(right.reply, /配对成功/);
  // After pairing the ordinary message is admitted.
  assert.equal((await h.gateway.admit('telegram', message())).ok, true);
  // A paired sender that pairs again is told so, and nothing is consumed.
  const again = await h.gateway.admit('telegram', message({ text: '/pair 424242' }));
  assert.equal(again.ok, false);
  assert.match(again.reply, /已经配对/);
});

test('F4-G10 a pairing code cannot be replayed by a second sender', async () => {
  // Both senders are allowlisted, so the second refusal is about the code, not the allowlist.
  const h = setup({ pair: false, allowUsers: ['111', '222'] });
  h.pairing.start();
  const paired = await h.gateway.admit('telegram', message({ text: '/pair 424242' }));
  assert.equal(paired.ok, false);
  assert.match(paired.reply, /配对成功/);
  const replay = await h.gateway.admit('telegram', message({ senderId: '222', userIds: ['222'], text: '/pair 424242' }));
  assert.equal(replay.ok, false);
  assert.match(replay.reply, /配对失败/);
  // The pairing is single use: the second sender is still unpaired.
  assert.equal((await h.gateway.admit('telegram', message({ senderId: '222', userIds: ['222'] }))).ok, false);
});

test('F4-G11 a pending approval is pushed to the bound chat with a nonce', async () => {
  const h = setup();
  const host = await serve(h);
  emitBlock(h, approvalBlock());
  await settle();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.chatId, '900');
  const card = h.sent[0]!.text;
  assert.match(card, /等待审批/);
  assert.match(card, /写入文件：x\.txt/);
  const nonce = nonceOf(card);
  assert.ok(nonce, `card must carry a nonce: ${card}`);
  // The nonce is not the approval id, so a leaked card cannot be replayed against a known id.
  assert.notEqual(nonce, 'a1');
  await host.dispose();
});

test('F4-G12 the nonce must be echoed: a bare yes decides nothing', async () => {
  const h = setup();
  const host = await serve(h);
  emitBlock(h, approvalBlock());
  await settle();
  const bare = await h.gateway.decide('telegram', message({ text: '同意' }));
  assert.equal(bare?.route, 'reject');
  assert.equal(h.approvals.length, 0);
  // The answer comes back on the result for the bot to send; the gateway has sent nothing itself.
  assert.match(bare?.reply ?? '', /确认码/);
  assert.equal(h.sent.length, 1, 'only the card was pushed');
  await host.dispose();
});

test('F4-G13 a correct nonce decides the approval, and the nonce is single use', async () => {
  const h = setup();
  const host = await serve(h);
  emitBlock(h, approvalBlock());
  await settle();
  const nonce = nonceOf(h.sent[0]!.text)!;
  const allowed = await h.gateway.decide('telegram', message({ text: `同意 ${nonce}` }));
  assert.equal(allowed?.route, 'approval');
  assert.equal(allowed?.reply, '已同意。');
  assert.deepEqual(h.approvals, [{ approvalId: 'a1', decision: 'allow', token: undefined }]);
  const again = await h.gateway.decide('telegram', message({ text: `同意 ${nonce}` }));
  assert.equal(again?.route, 'reject');
  assert.match(again?.reply ?? '', /无效或已过期/);
  assert.equal(h.approvals.length, 1);
  // A refusal by nonce settles it as deny, again without a token.
  emitBlock(h, approvalBlock({ id: 'approval:a1b', approvalId: 'a1b' }));
  await settle();
  const denied = await h.gateway.decide('telegram', message({ text: `拒绝 ${nonceOf(h.sent.at(-1)!.text)}` }));
  assert.equal(denied?.route, 'approval');
  assert.equal(denied?.reply, '已拒绝。');
  assert.equal(h.approvals.at(-1)!.decision, 'deny');
  assert.equal(h.approvals.at(-1)!.token, undefined);
  await host.dispose();
});

test('F4-G14 a shell approval is never given a merge token from IM', async () => {
  const h = setup();
  const host = await serve(h);
  emitBlock(h, approvalBlock({ id: 'approval:a2', approvalId: 'a2', toolName: 'bash', summary: '运行命令：git push origin main' }));
  await settle();
  const nonce = nonceOf(h.sent[0]!.text)!;
  const result = await h.gateway.decide('telegram', message({ text: `同意 ${nonce}` }));
  assert.equal(result?.route, 'approval');
  // The third argument stays undefined for every IM decision: an A3 merge token is issued only where the
  // operator secret lives, never over IM, so the A3 gate keeps refusing the guarded command.
  assert.equal(h.approvals[0]!.token, undefined);
  // The card says so, so the operator is not left guessing why the push did not happen.
  assert.match(h.sent[0]!.text, /合并.*令牌/);
  await host.dispose();
});

test('F4-G15 a question card is pushed and the answer reaches the engine', async () => {
  const h = setup();
  const host = await serve(h);
  emitBlock(h, questionBlock());
  await settle();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!.text, /用哪个方案/);
  assert.match(h.sent[0]!.text, /甲/);
  const result = await h.gateway.route('telegram', message({ text: '甲' }), 'c1', h.request('甲', 'awaiting_answer'));
  assert.equal(result.route, 'answer');
  assert.equal(h.calls[0]!.kind, 'send');
  await host.dispose();
});

test('F4-G15b a decided question card is not pushed again', async () => {
  const h = setup();
  const host = await serve(h);
  emitBlock(h, { kind: 'question', id: 'question:q2', questionId: 'q2', question: '已答', answer: '甲' } as TurnBlock);
  await settle();
  assert.equal(h.sent.length, 0);
  await host.dispose();
});

test('F4-G15c a resolved approval card is not pushed', async () => {
  const h = setup();
  const host = await serve(h);
  emitBlock(h, approvalBlock({ decision: 'allow' }));
  await settle();
  assert.equal(h.sent.length, 0);
  await host.dispose();
});

test('F4-G16 an IM failure never takes the local session down', async () => {
  const h = setup();
  const gateway = createChannelGateway({
    engine: {
      getConversation: () => ({ conversation: h.conversation, turns: [] }),
      send: async () => { throw new Error('engine exploded'); },
      runToCompletion: async () => { throw new Error('engine exploded'); },
      resolveApproval: () => {},
    } as never,
    bus: h.bus, pairing: h.pairing, reply: async () => { throw new Error('IM down'); },
    allowUsers: () => ['111'], pairedSenders: () => ['111'],
  });
  const result = await gateway.route('telegram', message(), 'c1', {
    text: '你好', startTurn: '你好', state: 'idle', run: (async () => { throw new Error('engine exploded'); }) as never,
  });
  // The failure is reported as a route, never thrown: a broken channel cannot break the local session.
  assert.equal(result.route, 'error');
  assert.match(result.reason, /engine exploded/);
  assert.equal(result.reply, '出错了，请稍后再试。');
  // A failing `send()` on the steer path is reported the same way.
  const steer = await gateway.route('telegram', message(), 'c1', { text: 'x', startTurn: 'x', state: 'running', run: (() => {}) as never });
  assert.equal(steer.route, 'error');
});

test('F4-G16b an engine without resolveApproval cannot settle an approval from IM', async () => {
  const h = setup();
  const sent: Array<{ chatId: string; text: string }> = [];
  const engine = { getConversation: () => ({ conversation: h.conversation, turns: [] }), send: async () => ({ turnId: 't' }), runToCompletion: async () => ({ turn: {} as Turn, text: '' }) };
  const gateway = createChannelGateway({
    engine: engine as never, bus: h.bus, pairing: h.pairing, reply: async (chatId, text) => { sent.push({ chatId, text }); },
    allowUsers: () => ['111'], pairedSenders: () => ['111'], chatOf: () => '900',
  });
  const host = createExtensionHost({ bus: h.bus });
  host.register(gateway.definition());
  await host.start();
  emitBlock(h, approvalBlock());
  await settle();
  const decided = await gateway.decide('telegram', message({ text: `同意 ${nonceOf(sent[0]!.text)}` }));
  assert.equal(decided?.route, 'reject');
  assert.match(decided?.reply ?? '', /不支持审批决议/);
  assert.equal(sent.length, 1, 'only the card was pushed');
  await host.dispose();
});

test('F4-G16c an engine without send cannot steer or answer, and says so', async () => {
  const h = setup();
  const engine = { getConversation: () => ({ conversation: h.conversation, turns: [] }), runToCompletion: async () => ({ turn: {} as Turn, text: '' }) };
  const gateway = createChannelGateway({
    engine: engine as never, bus: h.bus, pairing: h.pairing, reply: async () => {}, allowUsers: () => ['111'], pairedSenders: () => ['111'],
  });
  const steer = await gateway.route('telegram', message(), 'c1', { text: 'x', startTurn: 'x', state: 'running', run: (() => {}) as never });
  assert.equal(steer.route, 'reject');
  assert.match(steer.reason, /不支持消息送达/);
  const answer = await gateway.route('telegram', message(), 'c1', { text: 'x', startTurn: 'x', state: 'awaiting_answer', run: (() => {}) as never });
  assert.equal(answer.route, 'reject');
});

test('F4-G16d an empty message is refused before anything reaches the engine', async () => {
  const h = setup();
  const result = await h.gateway.route('telegram', message({ text: '   ' }), 'c1', h.request('   '));
  assert.equal(result.route, 'reject');
  assert.equal(h.calls.length, 0);
  const queuedEmpty = await h.gateway.route('telegram', message({ text: '/queue    ' }), 'c1', h.request('/queue    '));
  assert.equal(queuedEmpty.route, 'reject');
  assert.equal(h.calls.length, 0);
});

test('F4-G17 the gateway registers as a channel extension and starts', async () => {
  const h = setup();
  const host = createExtensionHost({ bus: h.bus });
  host.register(h.gateway.definition());
  await host.start();
  const status = host.status().extensions.find((e) => e.id === 'im-gateway')!;
  assert.equal(status.kind, 'channel');
  assert.equal(status.state, 'running');
  assert.deepEqual(host.status().degraded, []);
  await host.dispose();
});

test('F4-G18 disposing the host unsubscribes the gateway from the bus', async () => {
  const h = setup();
  const host = createExtensionHost({ bus: h.bus });
  host.register(h.gateway.definition());
  await host.start();
  emitBlock(h, approvalBlock({ id: 'approval:a3a', approvalId: 'a3a', summary: '写入文件：y.txt' }));
  await settle();
  assert.equal(h.sent.length, 1, 'served, the card is pushed');
  await host.dispose();
  emitBlock(h, approvalBlock({ id: 'approval:a3', approvalId: 'a3', summary: '写入文件：y.txt' }));
  await settle();
  // After disposal no card is pushed: the scope released its subscription.
  assert.equal(h.sent.length, 1);
  // And the nonce from before disposal no longer decides anything: disposal cleared the cards too.
  const decided = await h.gateway.decide('telegram', message({ text: `同意 ${nonceOf(h.sent[0]!.text)}` }));
  assert.equal(decided?.route, 'reject');
});

test('F4-G18b disposal forgets paired senders, so a restart does not inherit a pairing', async () => {
  const h = setup({ pair: false });
  h.pairing.start();
  const paired = await h.gateway.admit('telegram', message({ text: '/pair 424242' }));
  assert.equal(paired.ok, false);
  assert.match(paired.reply, /配对成功/);
  assert.equal((await h.gateway.admit('telegram', message())).ok, true);
  const host = createExtensionHost({ bus: h.bus });
  host.register(h.gateway.definition());
  await host.start();
  await host.dispose();
  // The in-memory pairing is gone; the sender is back to needing a code.
  assert.equal((await h.gateway.admit('telegram', message())).ok, false);
});

test('F4-G19 a card for a conversation the bot does not own is not pushed', async () => {
  const h = setup({ origin: 'user' });
  const host = createExtensionHost({ bus: h.bus });
  host.register(h.gateway.definition());
  await host.start();
  emitBlock(h, approvalBlock({ id: 'approval:a4', approvalId: 'a4', summary: '写入文件：z.txt' }));
  await settle();
  // A `user` conversation's approvals must never leak into a chat.
  assert.equal(h.sent.length, 0);
  await host.dispose();
});

test('F4-G19b a card is pushed only to the chat the decision came from', async () => {
  const h = setup();
  const host = await serve(h);
  emitBlock(h, approvalBlock({ id: 'approval:a7', approvalId: 'a7' }));
  await settle();
  const nonce = nonceOf(h.sent[0]!.text)!;
  // The same nonce echoed from another chat does not decide it, and burns it.
  const other = await h.gateway.decide('telegram', message({ text: `同意 ${nonce}`, chatId: '901' }));
  assert.equal(other?.route, 'reject');
  assert.equal(h.approvals.length, 0);
  await host.dispose();
});

test('F4-G20 a throwing reply never breaks the bus listener', async () => {
  const h = setup();
  const gateway = createChannelGateway({
    engine: { getConversation: () => ({ conversation: h.conversation, turns: [] }), send: async () => ({ turnId: 't' }), runToCompletion: async () => ({ turn: {} as Turn, text: '' }), resolveApproval: () => {} } as never,
    bus: h.bus, pairing: h.pairing, reply: async () => { throw new Error('IM down'); },
    allowUsers: () => ['111'], pairedSenders: () => ['111'], chatOf: () => '900',
  });
  const host = createExtensionHost({ bus: h.bus });
  host.register(gateway.definition());
  await host.start();
  assert.doesNotThrow(() => emitBlock(h, approvalBlock({ id: 'approval:a5', approvalId: 'a5', summary: '写入文件：w.txt' })));
  await settle();
  await host.dispose();
});

test('F4-G21 a card for a conversation with no known chat is not pushed', async () => {
  const h = setup();
  const gateway = createChannelGateway({
    engine: { getConversation: () => ({ conversation: h.conversation, turns: [] }), send: async () => ({ turnId: 't' }), runToCompletion: async () => ({ turn: {} as Turn, text: '' }), resolveApproval: () => {} } as never,
    bus: h.bus, pairing: h.pairing, reply: async () => { throw new Error('must not reply'); },
    allowUsers: () => ['111'], pairedSenders: () => ['111'],
  });
  const host = createExtensionHost({ bus: h.bus });
  host.register(gateway.definition());
  await host.start();
  emitBlock(h, approvalBlock({ id: 'approval:a6', approvalId: 'a6', summary: '写入文件：v.txt' }));
  await settle();
  // No chat is known for this conversation, so the gateway must not guess one.
  assert.equal(h.sent.length, 0);
  await host.dispose();
});

test('F4-G21b routing for a conversation teaches the gateway its chat, so later cards reach it', async () => {
  const h = setup();
  const gateway = createChannelGateway({
    engine: { getConversation: () => ({ conversation: h.conversation, turns: [] }), send: async () => ({ turnId: 't' }), runToCompletion: async () => ({ turn: {} as Turn, text: '回复' }), resolveApproval: () => {} } as never,
    bus: h.bus, pairing: h.pairing, reply: async (chatId, text) => { h.sent.push({ chatId, text }); },
    allowUsers: () => ['111'], pairedSenders: () => ['111'],
  });
  const host = createExtensionHost({ bus: h.bus });
  host.register(gateway.definition());
  await host.start();
  // Before any routing the conversation has no chat.
  emitBlock(h, approvalBlock({ id: 'approval:a8', approvalId: 'a8' }));
  await settle();
  assert.equal(h.sent.length, 0);
  await gateway.route('telegram', message({ chatId: '777' }), 'c1', { text: 'x', startTurn: 'x', state: 'idle', run: (() => ({ reply: 'ok', turnStatus: 'done' })) as never });
  emitBlock(h, approvalBlock({ id: 'approval:a9', approvalId: 'a9' }));
  await settle();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.chatId, '777');
  await host.dispose();
});

test('F4-G21c a nonce expires and is refused', async () => {
  let at = 1_000_000;
  const h = setup();
  const gateway = createChannelGateway({
    engine: { getConversation: () => ({ conversation: h.conversation, turns: [] }), send: async () => ({ turnId: 't' }), runToCompletion: async () => ({ turn: {} as Turn, text: '' }), resolveApproval: () => {} } as never,
    bus: h.bus, pairing: h.pairing, reply: async (chatId, text) => { h.sent.push({ chatId, text }); },
    allowUsers: () => ['111'], pairedSenders: () => ['111'], chatOf: () => '900', now: () => at,
  });
  const host = createExtensionHost({ bus: h.bus });
  host.register(gateway.definition());
  await host.start();
  emitBlock(h, approvalBlock({ id: 'approval:a10', approvalId: 'a10' }));
  await settle();
  const nonce = nonceOf(h.sent[0]!.text)!;
  at += 5 * 60 * 1000 + 1;
  const late = await gateway.decide('telegram', message({ text: `同意 ${nonce}` }));
  assert.equal(late?.route, 'reject');
  assert.match(late?.reply ?? '', /过期/);
  await host.dispose();
});
