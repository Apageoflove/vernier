/**
 * Phase F / F4: the IM channel gateway.
 *
 * What this adds to the existing bot
 * ----------------------------------
 * `src/chat/bot/index.ts` already owns the adapters, the per-chat queue, the allowlist and the reply path, and
 * F4 does not replace any of it. What it could not do:
 *
 *  - there was no pairing at all — anyone on `allowUsers` could drive a conversation;
 *  - there was no approval path — `approval|approvalId|resolveApproval|callback_query|InlineKeyboard` were
 *    ABSENT under `src/chat/bot/`, so a turn that needed a human decision could only be finished from the
 *    Workbench;
 *  - `handle()` went straight to `runToCompletion`, so a message that arrived while a turn was running or a
 *    question was open never reached `routeInput` and was silently treated as a new turn.
 *
 * This module supplies those three things and registers itself through the F1 `ExtensionHost` as a `channel`
 * extension, so its bus subscription is owned by a scope and released on disposal.
 *
 * The three steps, in the order the bot's `handle()` calls them
 * ------------------------------------------------------------
 *  1. `admit()`   — allowlist, then pairing. Nothing else runs until both pass, so an unpaired sender cannot
 *                   reset a conversation with /new or read the status.
 *  2. `decide()`  — an approval is settled only by echoing the nonce from its own card.
 *  3. `route()`   — `routeInput()` decides where the text goes from the session's own state.
 *
 * `admit()` and `decide()` never touch an adapter: every answer comes back as a `reply` for `handle()` to
 * send, because a decision needs no conversation and may arrive before any chat mapping exists.
 *
 * What this module will never do
 * ------------------------------
 * An approval decided here is passed to `engine.resolveApproval(id, decision)` with **no third argument**. That
 * argument is the A3 one-time merge token, and it is issued only where the operator secret lives
 * (`merge-guard.ts` `issueTokenForOperator`). The A3 gate sits after the approval in `engine-tools.ts`, so a
 * guarded command keeps being refused no matter what IM answers: IM is not made a trusted surface for
 * rewriting published history. This is the same line the Web device surface already holds
 * (`remote-devices.ts` `access('approval')` passes no token either). The shell card says so, so the operator
 * is not left guessing why the push did not happen.
 */
import { randomBytes } from 'node:crypto';
import { routeInput, type Route, type SessionState } from '../input-router.ts';
import type { PairingCore } from './pairing.ts';
import type { IncomingMessage } from './channel.ts';
import type { MissionAction, MissionControl, MissionReceipt } from '../mission-control.ts';
import type { ChatEngine, ChatEvent, Turn, TurnBlock } from '../types.ts';
import type { ExtensionDefinition, ScopeEvent } from '../../runtime/extension-host.ts';

/** Bytes behind an approval nonce; 4 bytes is 8 hex characters. */
const NONCE_BYTES = 4;
/** How long a nonce stays answerable. A card older than this must be re-issued. */
const NONCE_TTL_MS = 5 * 60 * 1000;
/** Shell tool names whose approval card warns that an A3 merge token is never issued here. */
const SHELL_TOOLS = new Set(['bash', 'powershell', 'background_shell']);
const SHELL_APPROVAL_WARNING = '注意：合并、变基、推送等受保护操作需要一次性令牌，IM 端不会签发，同意后仍会被闸门拒绝。';

export type GatewayRoute = Route | 'paired' | 'approval' | 'error';

export type GatewayOptions = {
  engine: Pick<ChatEngine, 'getConversation'> & Partial<Pick<ChatEngine, 'send' | 'runToCompletion' | 'resolveApproval'>>;
  bus: { emit(event: ChatEvent): void; subscribe(listener: (event: ChatEvent) => void): () => void };
  /** The shared pairing core (`bot/pairing.ts`); the Web device pairing uses the same one. */
  pairing: PairingCore;
  /** Senders allowed to talk to the bot at all. An empty list refuses everyone. */
  allowUsers: () => string[];
  /** The reply path. Absent means the gateway cannot answer a pairing attempt, so it only reports routes. */
  reply?: (chatId: string, text: string) => Promise<void>;
  /** Senders already paired, per channel kind. A sender not listed here must present a pairing code. */
  pairedSenders?: (kind: string, account?: string) => string[];
  /** Durable approval pushes must choose the adapter by channel, not by chat id alone. */
  replyMission?: (kind: string, chatId: string, text: string) => Promise<void>;
  /** Which chat a conversation's cards go to. Absent means the gateway only uses what `route` has seen. */
  chatOf?: (conversationId: string) => string | undefined;
  now?: () => number;
};

export type AdmitResult = { ok: true } | { ok: false; reply: string };

export type RouteRequest = {
  text: string;
  /** The text to start a turn with (the persona preface is the caller's business). */
  startTurn: string;
  /**
   * The session state, when the caller already knows it. The bot's `handle()` has the conversation record in
   * hand, so it states it here rather than making the gateway read the store a second time. Absent means the
   * gateway reads it from `engine.getConversation()`.
   */
  state?: SessionState;
  /** Run a turn to completion, returning the reply and the turn's end status. */
  run: (input: { text: string }) => Promise<{ reply: string; turnStatus?: string }>;
};

export type RouteResult = { route: GatewayRoute; reason: string; reply?: string; turnStatus?: string; receipt?: MissionReceipt };

export type ChannelGateway = {
  /** Supply the same service instance used by the workbench before registering the gateway. */
  attachMissionControl(service: MissionControl): void;
  /** True for attached control commands that must bypass the bot's queue for long-running turns. */
  isMissionCommand(text: string): boolean;
  /** Allowlist, then pairing. Nothing else may run for a sender this refuses. */
  admit(kind: string, message: IncomingMessage): Promise<AdmitResult>;
  /** Settle an approval by nonce. Returns null when the text is not a decision, so routing can continue. */
  decide(kind: string, message: IncomingMessage): Promise<RouteResult | null>;
  /** Let `routeInput()` place the text. Never throws: a channel failure is reported as a route. */
  route(kind: string, message: IncomingMessage, conversationId: string, request: RouteRequest): Promise<RouteResult>;
  /** The F1 registration. `kind: 'channel'`, so the host owns its subscription and disposal. */
  definition(): ExtensionDefinition;
};

type PendingCard = { approvalId: string; chatId: string; expires: number };

/** The session state the router needs, read from the engine's own conversation record. */
function sessionState(turns: Turn[], lastStatus: string): SessionState {
  if (lastStatus === 'awaiting-answer') return 'awaiting_answer';
  if (lastStatus === 'awaiting-approval') return 'awaiting_approval';
  if (lastStatus === 'running' || turns.some((turn) => turn.status === 'running')) return 'running';
  return 'idle';
}

const PAIR_COMMAND = /^\/pair\s+(\S+)\s*$/;
const QUEUE_COMMAND = /^\/queue\s+([\s\S]+)$/;
const DECISION_COMMAND = /^(同意|拒绝)\s+([A-Za-z0-9]+)$/;
const MISSION_BOARD = /^\/control(?:@\S+)?$/i;
const MISSION_COMMAND = /^(同意|拒绝|跳过|暂停|恢复|取消|调整)(?=\s|$)(?:\s+([a-f0-9]{16})(?=\s|$)(?:\s+([\s\S]+))?)?$/i;
const MISSION_LABELS: Record<MissionAction, string> = {
  approve: '同意', deny: '拒绝', skip: '跳过', pause: '暂停', resume: '恢复', cancel: '取消', steer: '调整',
};
const MISSION_REPLIES: Record<MissionReceipt['status'], string> = {
  applied: '已执行。', duplicate: '重复命令，已使用原回执。', conflict: '操作冲突，请重新查看 /control。',
  stale: '确认码或操作已过期，请重新查看 /control。', forbidden: '当前会话无权使用此操作。',
  invalid: '命令格式有误，请查看 /control。', unavailable: '当前操作不可用。',
  unconfirmed: '执行结果未确认，请在工作台核对。',
};

export function createChannelGateway(options: GatewayOptions): ChannelGateway {
  const now = options.now ?? Date.now;
  const pairing = options.pairing;
  /** Keyed by nonce. The nonce is what the operator echoes; the approval id never leaves this module. */
  const cards = new Map<string, PendingCard>();
  /** Senders that presented a valid pairing code, per channel kind. */
  const paired = new Map<string, Set<string>>();
  /** Conversations this gateway has routed for, and the chat they belong to. */
  const chats = new Map<string, string>();
  const missionChats = new Map<string, { kind: string; message: IncomingMessage }>();
  const missionPairs = new Map<string, string>();
  let mission: MissionControl | undefined;
  let listening = false;
  /** For a caller that did not state the session state: read it from the engine's own record. */
  const sessionStateFromEngine = (conversationId: string): SessionState => {
    const { conversation, turns } = options.engine.getConversation(conversationId);
    return sessionState(turns, conversation.lastStatus);
  };

  const say = async (chatId: string, text: string): Promise<void> => {
    if (options.reply) await options.reply(chatId, text);
  };
  const allowed = (userIds: string[]) => {
    const list = options.allowUsers().map((id) => id.trim()).filter(Boolean);
    return list.length > 0 && userIds.some((id) => list.includes(id));
  };
  const isPaired = (kind: string, senderId: string) =>
    paired.get(kind)?.has(senderId) === true || (options.pairedSenders?.(kind) ?? []).includes(senderId);
  const bind = (kind: string, senderId: string) => {
    const set = paired.get(kind) ?? new Set<string>();
    set.add(senderId);
    paired.set(kind, set);
  };

  /** Locally claimed pairings must remain valid in the shared pairing core at each check. */
  function missionPaired(kind: string, message: IncomingMessage) {
    return (pairKey: string, account: string) => {
      const token = missionPairs.get(pairKey);
      if (token && pairing.deviceFor(token)) return true;
      if (token) missionPairs.delete(pairKey);
      return (options.pairedSenders?.(kind, account) ?? []).includes(message.senderId);
    };
  }

  /** Render approval choices separately so both commands can be copied as shown. */
  function formatMissionCodes(entries: NonNullable<ReturnType<MissionControl['imCodes']>>): string {
    return entries.flatMap(({ action, code, detail, toolName }) => action === 'approve'
      ? [detail, `同意 ${code}`, `拒绝 ${code}`, toolName && SHELL_TOOLS.has(toolName) ? SHELL_APPROVAL_WARNING : ''].filter(Boolean)
      : [`${MISSION_LABELS[action]} ${code}${action === 'steer' ? ' <内容>' : ''}`]).join('\n');
  }

  /** A card the operator can answer. The nonce is what they echo; the approval id never leaves this module. */
  async function pushCard(conversationId: string, turnId: string, block: TurnBlock): Promise<void> {
    if (mission && block.kind === 'approval') {
      const recipient = missionChats.get(conversationId);
      if (block.decision !== 'pending' || !recipient || !options.replyMission) return;
      const { kind, message } = recipient;
      const entries = mission.imCodes(kind, message, missionPaired(kind, message), now(),
        { conversationId, turnId, approvalId: block.approvalId });
      if (entries?.length) await options.replyMission(kind, message.chatId, formatMissionCodes(entries));
      return;
    }
    const chatId = options.chatOf?.(conversationId) ?? chats.get(conversationId);
    // No known chat means nothing to push to; never guess one.
    if (!chatId) return;
    const conversation = options.engine.getConversation(conversationId).conversation;
    // Only a conversation the bot owns: a `user` conversation must never leak its approvals into a chat.
    if (!conversation.origin.startsWith('bot:')) return;
    if (block.kind === 'approval') {
      if (block.decision !== 'pending') return;
      const nonce = randomBytes(NONCE_BYTES).toString('hex');
      cards.set(nonce, { approvalId: block.approvalId, chatId, expires: now() + NONCE_TTL_MS });
      const lines = [
        '等待审批',
        `工具：${block.toolName}`,
        block.summary,
        `确认码 ${nonce}`,
        `回复「同意 ${nonce}」或「拒绝 ${nonce}」才会生效。`,
      ];
      if (SHELL_TOOLS.has(block.toolName)) lines.push(SHELL_APPROVAL_WARNING);
      await say(chatId, lines.join('\n'));
      return;
    }
    if (block.kind === 'question' && block.answer === undefined) {
      const lines = ['需要你回答', block.question];
      if (block.choices?.length) lines.push(`可选：${block.choices.join(' / ')}`);
      lines.push('直接回复这条消息即可。');
      await say(chatId, lines.join('\n'));
    }
  }

  /** The host hands the scope only `{ type }`; the shape beyond that is this extension's to assert. */
  function onEvent(event: ScopeEvent): void {
    if (event.type !== 'block') return;
    const block = event as Extract<ChatEvent, { type: 'block' }>;
    if (block.visibility === 'private') return;
    // A throwing reply must not escape into the bus, where it would surface as a listener failure.
    void pushCard(block.conversationId, block.turnId, block.block).catch(() => {});
  }

  async function admit(kind: string, message: IncomingMessage): Promise<AdmitResult> {
    // An unknown sender gets no reply at all: the bot must not confirm its own existence to strangers.
    const identity = mission?.imIdentity(kind, message);
    if (mission ? !identity : !allowed(message.userIds)) return { ok: false, reply: '' };
    const pairedNow = identity ? missionPaired(kind, message)(identity.pairKey, identity.account) : isPaired(kind, message.senderId);
    const text = message.text.trim();
    if (PAIR_COMMAND.test(text)) {
      const code = PAIR_COMMAND.exec(text)![1]!;
      if (pairedNow) return { ok: false, reply: '已经配对过了，直接发消息即可。' };
      try {
        const { token } = pairing.claim(pairing.pairingId(), code, `${kind}:${message.senderId}`);
        if (identity) missionPairs.set(identity.pairKey, token);
        else bind(kind, message.senderId);
      } catch (error) {
        return { ok: false, reply: `配对失败：${(error as Error).message}` };
      }
      return { ok: false, reply: '配对成功，现在可以直接发消息。' };
    }
    if (!pairedNow) {
      return { ok: false, reply: '这个设备还没有配对。请在设置里生成配对码，然后发送 /pair <配对码>。' };
    }
    return { ok: true };
  }

  /** Consume durable commands here so malformed or expired codes never reach legacy approval or chat routing. */
  async function decideMission(service: MissionControl, kind: string, message: IncomingMessage): Promise<RouteResult | null> {
    const text = message.text.trim();
    const paired = missionPaired(kind, message);
    if (MISSION_BOARD.test(text)) {
      const entries = service.imCodes(kind, message, paired, now());
      if (!entries) return { route: 'reject', reason: '控制面板不可用', reply: '当前会话没有可用的控制面板。' };
      const reply = formatMissionCodes(entries) || '当前没有可执行操作。';
      return { route: 'approval', reason: '控制面板', reply };
    }
    const command = MISSION_COMMAND.exec(text);
    if (!command && !DECISION_COMMAND.test(text)) return null;
    const code = command?.[2]?.toLowerCase();
    const action = (Object.keys(MISSION_LABELS) as MissionAction[]).find(key => MISSION_LABELS[key] === command?.[1]);
    const payload = command?.[3]?.trim();
    const receipt: MissionReceipt = code && action && (action === 'steer' ? !!payload : !payload)
      ? await service.imAct(kind, message, paired, now(), code, action, payload)
      : { status: 'invalid' };
    const reply = MISSION_REPLIES[receipt.status];
    return { route: receipt.status === 'applied' || receipt.status === 'duplicate' ? 'approval' : 'reject',
      reason: receipt.status, reply, receipt };
  }

  /** Settle an approval by nonce. Returns null when the text is not a decision, so routing can continue.
   *  Every answer comes back as `reply` for the bot to send: a decision needs no conversation, so there may
   *  be no chat mapping yet for the gateway's own reply path to find an adapter through. */
  async function decide(kind: string, message: IncomingMessage): Promise<RouteResult | null> {
    if (mission) return decideMission(mission, kind, message);
    const text = message.text.trim();
    const decision = DECISION_COMMAND.exec(text);
    if (!decision) {
      if (!/^(同意|拒绝)$/.test(text)) return null;
      return { route: 'reject', reason: '缺少确认码', reply: '审批需要回显卡片上的确认码，例如「同意 a1b2c3d4」。' };
    }
    const nonce = decision[2]!;
    const card = cards.get(nonce);
    if (!card || card.expires <= now() || card.chatId !== message.chatId) {
      cards.delete(nonce);
      return { route: 'reject', reason: '确认码无效或已过期', reply: '这个确认码无效或已过期，请在工作台重新发起审批。' };
    }
    cards.delete(nonce);
    // No third argument: an A3 merge token is never issued over IM.
    if (!options.engine.resolveApproval) {
      return { route: 'reject', reason: '这个引擎不支持审批决议', reply: '这个引擎不支持审批决议，请在工作台处理。' };
    }
    options.engine.resolveApproval(card.approvalId, decision[1] === '同意' ? 'allow' : 'deny');
    return { route: 'approval', reason: `已${decision[1]}审批`, reply: `已${decision[1]}。` };
  }

  async function route(kind: string, message: IncomingMessage, conversationId: string, request: RouteRequest): Promise<RouteResult> {
    const text = message.text.trim();
    try {
      chats.set(conversationId, message.chatId);
      if (mission && options.replyMission) missionChats.set(conversationId, { kind, message });
      // The state comes from the caller when it has the conversation record in hand (the bot does); only a
      // caller without one makes the gateway read the engine. A decision is not routed here: `handle()` calls
      // `decide()` first, so a nonce never reaches this point.
      const state = request.state ?? sessionStateFromEngine(conversationId);
      const queueCommand = QUEUE_COMMAND.exec(text);
      // `/queue` with nothing after it is not a turn's text; it is a typo, and is refused as such.
      if (!queueCommand && /^\/queue\s*$/.test(text)) return { route: 'reject', reason: '/queue 后面要跟一条消息' };
      const routed = routeInput({ state, text, ...(queueCommand ? { queue: true } : {}) });
      const queuedText = queueCommand ? queueCommand[1]!.trim() : '';
      const body = queueCommand ? queuedText : request.text;
      if (!body.trim()) return { route: 'reject', reason: '消息为空' };

      switch (routed.route) {
        case 'start_turn': {
          const started = await request.run({ text: queueCommand ? body : request.startTurn });
          const reply = started.reply?.trim() || '（没有回复）';
          return { route: 'start_turn', reason: routed.reason, reply, turnStatus: started.turnStatus };
        }
        case 'answer':
          // engine.send() settles the suspended ask_user itself; the gateway adds no mode.
          if (!options.engine.send) return { route: 'reject', reason: '这个引擎不支持消息送达' };
          await options.engine.send(conversationId, { text: body });
          return { route: 'answer', reason: routed.reason };
        case 'steer':
          if (!options.engine.send) return { route: 'reject', reason: '这个引擎不支持消息送达' };
          await options.engine.send(conversationId, { text: body, delivery: 'steer' });
          return { route: 'steer', reason: routed.reason };
        case 'queue':
        case 'follow_up':
          if (!options.engine.send) return { route: 'reject', reason: '这个引擎不支持消息送达' };
          await options.engine.send(conversationId, { text: body, delivery: 'followUp' });
          return { route: routed.route, reason: routed.reason };
        default:
          return { route: 'reject', reason: routed.reason };
      }
    } catch (error) {
      // An IM failure is reported, never thrown: a broken channel must not take the local session down.
      const reason = (error as Error)?.message ?? String(error);
      return { route: 'error', reason, reply: '出错了，请稍后再试。' };
    }
  }

  function definition(): ExtensionDefinition {
    return {
      id: 'im-gateway',
      kind: 'channel',
      start(context) {
        if (listening) return;
        listening = true;
        context.onEvent(onEvent);
      },
      dispose() {
        listening = false;
        cards.clear();
        paired.clear();
        chats.clear();
        missionPairs.clear();
        missionChats.clear();
      },
    };
  }

  return {
    attachMissionControl(service) {
      mission = service;
      cards.clear();
    },
    isMissionCommand(text) {
      const trimmed = text.trim();
      return !!mission && (MISSION_BOARD.test(trimmed) || MISSION_COMMAND.test(trimmed) || DECISION_COMMAND.test(trimmed));
    },
    admit, decide, route, definition,
  };
}
