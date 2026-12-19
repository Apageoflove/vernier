/** Built-in companion bot: routes allowlisted IM chats (Telegram, Feishu) into engine conversations and pushes cron results. */
import { registerMemoryBot } from "../memory-grants.ts";
import type { Bunny } from "../bunny.ts";
import { BUNNY_HELP, handleBunnyCommand, parseBunnyCommand } from "./bunny-commands.ts";
import { realpathSync } from "node:fs";
import { pathKey } from "../../platform.ts";
import { createHash } from "node:crypto";
import type { BotSettings, BotStatus, ChatEngine, ChatSettings, ChatStore, EventBus, Turn } from "../types.ts";
import type { BotFetcher, ChannelAdapter, ChannelHooks, IncomingMessage, WebSocketFactory, WebSocketLike } from "./channel.ts";
import { defaultFetcher, errorText, sleep } from "./channel.ts";
import { createChannelGateway, type ChannelGateway } from "./gateway.ts";
import { createPairingCore, type PairingCore } from "./pairing.ts";
import { feishuChannel } from "./feishu.ts";
import { telegramChannel } from "./telegram.ts";

export { splitText } from "./channel.ts";
export type { BotFetcher, WebSocketFactory } from "./channel.ts";

const CHATS_KEY = "bot.chats";
const QUEUE_MAX = 3;
const KIND_LABEL: Record<string, string> = { telegram: "Telegram", feishu: "飞书" };

/** userIds/isGroup record the last sender so broadcast can re-check the allowlist; absent on mappings from older builds. */
type ChatEntry = { conversationId: string; primed: boolean; personaVersion?: string; project?: string; origin?: string; account?: string; userIds?: string[]; isGroup?: boolean };
/** Channel config fields read by the bot beyond the shared contract. */
type ChannelExtras = { allowUsers: string[]; broadcastGroups?: boolean };
type Config = BotSettings['channels'][number];
function accountId(c: Config) { return c.kind === 'telegram' ? c.token.split(':')[0]! : c.appId; }
/** Account identity survives a secret rotation, so intake also checks the adapter's captured credential. */
function credentialOf(config: Config): string {
  return config.kind === "telegram" ? config.token : JSON.stringify([config.appId, config.appSecret]);
}
// ChatEngine persists the physical directory even when settings use a junction.
function projectPath(project: string) {
  if (!project) return project;
  try { return realpathSync.native(project); } catch { return project; }
}
function conversationOrigin(config: Config, message: IncomingMessage, project: string) {
  const audience = message.isGroup ? 'group' : 'private';
  const tuple = [config.kind, accountId(config), pathKey(project), audience, message.chatId, message.senderId];
  return `bot:${config.kind}:v2:${audience}:${createHash('sha256').update(JSON.stringify(tuple)).digest('hex')}`;
}
type ActiveChannel = { adapter: ChannelAdapter; credential: string };
type ChatQueue = { queue: { message: IncomingMessage; origin: string; source: ActiveChannel }[]; busy: boolean; lastStart: number };

/** Working rules for the bot persona, sent once at the start of each bot conversation (distilled from Lauren Tan's bot advice). */
export const BOT_RULES = [
  "[工作方式]",
  "- 你是用户的总管：先弄清用户要的结果（目标是结果，用户说的流程只是手段），大量阅读和长任务交给子代理，核对它们的结果再汇报。",
  "- 比快速回答大的事，先用自己的话复述用户的目标；目标不清就一次只问一个问题。用户说不清想要什么时，用提问帮他找到词，再复述确认。",
  "- 可逆的事直接做，做完说明做了什么；删除数据、部署、花钱、给用户以外的人发消息之前先问。",
  "- 汇报带证据（命令和结果、文件路径），结尾写已验证、未验证或无法确定；能自己检查的不要留给用户。",
  "- 用户隔了一段时间回来时，先汇总上次以来的进展，只列需要他决定的事，每件附足够做决定的背景。",
  "- 密钥和密码不要在聊天里收发，请用户在设置页填写。",
  "- 用户要你安排新的定时任务或 bot 时：一个任务一个职责并写明不做什么；先手动跑一次确认结果再定时；频率默认不高于每小时；没有新内容就不发消息；先用一个主 bot 做所有事，确实需要分工再加专门的。",
].join("\n");

export type CreateBotOptions = {
  engine: Pick<ChatEngine, "createConversation" | "runToCompletion" | "sessionMemory"> &
    Partial<Pick<ChatEngine, "getConversation" | "send" | "resolveApproval">>;
  store: Pick<ChatStore, "getState" | "setState" | "getConversation"> & Partial<Pick<ChatStore,"db">>;
  bus: EventBus;
  settings: { get(): ChatSettings; update(patch: Partial<ChatSettings>): ChatSettings };
  fetcher?: BotFetcher;
  webSocket?: WebSocketFactory;
  /** Minimum gap between two handled messages of one chat. */
  rateLimitMs?: number;
  /**
   * F4: the pairing core the IM gateway and the Web device pairing share. Absent means a fresh one, so an
   * unpaired sender is refused until a code is issued — never silently trusted.
   */
  pairing?: PairingCore;
  /**
   * F4: senders the operator has already paired on this channel kind, by sender id. The gateway asks this
   * before anything else; a sender it does not name must present a pairing code. Absent means nobody is paired.
   */
  pairedSenders?: (kind: string, account?: string) => string[];
};

export interface Bot {
  /** Share the host's project gate and Bunny event listener with authenticated IM commands. */
  attachBunny(service: Bunny): void;
  start(): void;
  stop(): Promise<void>;
  status(): BotStatus;
  /** Re-read settings and restart channels when their configuration changed. */
  applySettings(): Promise<void>;
  /** F4: the channel gateway, registered through the F1 ExtensionHost by whoever assembles the stack. */
  gateway(): ChannelGateway;
  /**
   * Send text to known private chats whose last sender is still allowlisted (group chats only with the channel's
   * broadcastGroups option); mappings of users no longer allowed are dropped. Returns how many chats received it.
   */
  broadcast(text: string): Promise<number>;
}

function turnError(turn: Turn): string | null {
  for (let i = turn.blocks.length - 1; i >= 0; i -= 1) { const b = turn.blocks[i]!; if (b.kind === "error") return b.message; }
  return null;
}

/** F4: the router state for a conversation record, from its persisted `lastStatus`. Absent record means idle. */
function sessionStateOf(conversation: { lastStatus?: string } | null | undefined): "idle" | "running" | "awaiting_approval" | "awaiting_answer" {
  if (conversation?.lastStatus === "awaiting-answer") return "awaiting_answer";
  if (conversation?.lastStatus === "awaiting-approval") return "awaiting_approval";
  if (conversation?.lastStatus === "running") return "running";
  return "idle";
}

export function createBot(options: CreateBotOptions): Bot {
  const { engine, store, bus } = options;
  let bunny: Bunny | undefined;
  const fetcher = options.fetcher ?? defaultFetcher;
  const webSocket: WebSocketFactory = options.webSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
  const rateLimitMs = options.rateLimitMs ?? 3_000;
  const adapters = new Map<string, ActiveChannel>();
  const queues = new Map<string, ChatQueue>();
  let signature = "";
  let running = false;
  let applying: Promise<void> = Promise.resolve();

  const bot = (): BotSettings => options.settings.get().bot;
  const channelConfig = (kind: string) => bot().channels.find((c) => c.kind === kind && c.enabled);
  const chats = () => store.getState<Record<string, ChatEntry>>(CHATS_KEY) ?? {};
  const secrets = () => bot().channels.flatMap((c) => (c.kind === "telegram" ? [c.token] : [c.appSecret]));

  /** A queued message or late callback can only use the generation that originally delivered it. */
  function activeConfig(kind: string, source: ActiveChannel): Config | undefined {
    if (!running || !bot().enabled || adapters.get(kind) !== source) return;
    const config = channelConfig(kind);
    if (config && credentialOf(config) === source.credential) return config;
  }

  // F4: one pairing core for the whole bot. An unpaired sender is refused until a code is issued and claimed.
  const pairing = options.pairing ?? createPairingCore();
  /** The adapter and chat for a conversation the bot owns, from its own `kind:chatId` table. Never guessed. */
  const chatFor = (conversationId: string): { adapter: ChannelAdapter; chatId: string } | undefined => {
    for (const key of Object.keys(chats())) {
      if (chats()[key]?.conversationId !== conversationId) continue;
      const adapter = adapters.get(key.slice(0, key.indexOf(':')))?.adapter;
      const chatId = key.slice(key.indexOf(':') + 1);
      return adapter ? { adapter, chatId } : undefined;
    }
    return undefined;
  };
  const gateway = createChannelGateway({
    // The gateway reads a conversation's origin before pushing a card. The engine's `getConversation` is
    // optional on the bot's contract, but the store's is not, and the bot already relies on it (`handle()`
    // reads the same record), so the gateway is given the store's view of the conversation and its turns.
    engine: {
      ...engine,
      getConversation: engine.getConversation ?? ((id: string) => {
        const conversation = store.getConversation(id);
        if (!conversation) throw Object.assign(new Error('找不到这个对话'), { status: 404 });
        // The bot's own handle() always states the session state, so the gateway reads turns only for a
        // caller that does not; a store without listTurns (the bot's contract does not require it) reports none.
        const listTurns = (store as Partial<ChatStore>).listTurns;
        return { conversation, turns: listTurns ? listTurns.call(store, id) : [] };
      }),
    },
    bus,
    pairing,
    allowUsers: () => bot().channels.flatMap((c) => (c as ChannelExtras).allowUsers ?? []),
    // A card names a chat id but not a channel kind; the chat table does, so the kind is looked up, not guessed.
    reply: async (chatId, text) => {
      for (const [kind, { adapter }] of adapters) {
        if (!chats()[`${kind}:${chatId}`]) continue;
        await reply(adapter, chatId, text);
        return;
      }
    },
    replyMission: async (kind, chatId, text) => {
      const source = adapters.get(kind);
      if (source && activeConfig(kind, source)) await reply(source.adapter, chatId, text);
    },
    chatOf: (conversationId) => chatFor(conversationId)?.chatId,
    pairedSenders: options.pairedSenders,
  });

  function status(): BotStatus {
    const settings = bot();
    return {
      enabled: settings.enabled,
      channels: settings.channels.map((c) => {
        if (!settings.enabled) return { kind: c.kind, state: "off" as const, detail: "bot 未启用" };
        if (!c.enabled) return { kind: c.kind, state: "off" as const, detail: "频道未启用" };
        const adapter = adapters.get(c.kind)?.adapter;
        return adapter ? { kind: c.kind, ...adapter.status() } : { kind: c.kind, state: "off" as const, detail: "未启动" };
      }),
    };
  }
  const emitStatus = () => bus.emit({ type: "bot", status: status() });

  async function reply(adapter: ChannelAdapter, chatId: string, text: string): Promise<void> {
    try { await adapter.send(chatId, text); }
    catch (error) { bus.emit({ type: "notification", level: "warning", title: `${bot().name || "bot"} 发送失败`, body: errorText(error, secrets()) }); }
  }

  function preface(kind: string, settings: BotSettings): string {
    const persona = settings.persona.trim();
    return [
      `[人格设定] 你是「${settings.name || "助手"}」。${persona}`,
      BOT_RULES,
      `[渠道] 这段对话来自${KIND_LABEL[kind] ?? kind}，回复用纯文本，不要用 Markdown 表格，尽量简洁。`,
      "",
    ].join("\n");
  }

  async function handle(kind: string, message: IncomingMessage, origin: string, source: ActiveChannel): Promise<void> {
    const { adapter } = source;
    // Pairing may yield while settings change. Re-read ingress authority before handling or replying.
    const admitted = await gateway.admit(kind, message);
    const config = activeConfig(kind, source);
    if (!config || !isAllowed(config, message.userIds)) return;
    const settings = bot();
    const project = projectPath(settings.project);
    if (conversationOrigin(config, message, project) !== origin) return;
    if (!admitted.ok) {
      if (admitted.reply) await reply(adapter, message.chatId, admitted.reply);
      return;
    }
    const key = `${kind}:${message.chatId}`;
    const bindingKey = 'bot.conversation.' + origin;
    const existing = store.getState<ChatEntry>(bindingKey);
    const conversation = existing ? store.getConversation(existing.conversationId) : null;
    let entry = existing?.origin === origin && conversation?.origin === origin &&
      pathKey(conversation.project) === pathKey(project) ? existing : undefined;
    const access = message.isGroup ? 'read' : settings.access;
    const text = message.text.trim();
    const command = /^\/([a-z]+)(?:@\S+)?(?:\s|$)/i.exec(text)?.[1]?.toLowerCase();
    if (command === "new") {
      store.setState(bindingKey, null);
      // The table is read here rather than at the top of handle(): `admit()` awaits, so several chats can be in
      // handle() at once, and a snapshot taken at entry would overwrite what another chat wrote since.
      const map = chats();
      if (map[key]?.origin === origin) { delete map[key]; store.setState(CHATS_KEY, map); }
      await reply(adapter, message.chatId, "已开始新对话。");
      return;
    }
    if (command === "status") {
      const lines = status().channels.map((c) => `${KIND_LABEL[c.kind] ?? c.kind}：${c.state}（${c.detail}）`);
      await reply(adapter, message.chatId, [`${settings.name || "bot"} 在线`, ...lines,
        `当前会话：${entry?.conversationId ?? "无"}`, `模型：${settings.modelId ?? "默认"}`, `权限：${access === "edit" ? "可编辑" : "只读"}`].join("\n"));
      return;
    }
    if (command === "start" || command === "help") {
      const extra = bunny ? "\n/library 查看 Bunny 资料库，/bunny 查看命令。" : "";
      await reply(adapter, message.chatId, `你好，我是${settings.name || "助手"}。直接发消息就能聊天；/new 开始新对话，/status 查看状态。${extra}`);
      return;
    }
    const bunnyCommand = parseBunnyCommand(text);
    if (bunnyCommand && (!bunny || message.isGroup || bunnyCommand.kind === 'help')) {
      await reply(adapter, message.chatId, message.isGroup ? "Bunny 仅支持已绑定的私聊。" : bunny ? BUNNY_HELP : "Bunny 尚未接入。");
      return;
    }
    if (!settings.project) { await reply(adapter, message.chatId, "bot 还没有设置项目目录，请先在设置里填写。"); return; }
    try {
      // F4: an approval is settled here, before any conversation is created for it. A decision belongs to an
      // existing conversation, so a card's nonce can never cause a fresh conversation to appear.
      const decided = await gateway.decide(kind, message);
      if (decided) {
        if (decided.reply && activeConfig(kind, source)) await reply(adapter, message.chatId, decided.reply);
        return;
      }
      if (!activeConfig(kind, source)) return;
      if (bunnyCommand) {
        const fresh = activeConfig(kind, source);
        if (!fresh || !isAllowed(fresh, message.userIds) || conversationOrigin(fresh, message, projectPath(bot().project)) !== origin) return;
      }
      if (!entry) {
        const conversation = engine.createConversation({
          project, title: `${settings.name || "bot"} · ${message.chatLabel}`, modelId: settings.modelId, origin,
          ...(!settings.modelId ? {autoRoute:'balanced' as const} : {}),
        });
        entry = { conversationId: conversation.id, primed: false, project: settings.project, account: accountId(config), origin };
      }
      const identity = { channel: kind, accountId: accountId(config), chatId: message.chatId,
        project, senderId: message.senderId, isGroup: message.isGroup };
      if (store.db) registerMemoryBot(store as ChatStore, entry.conversationId, identity);
      if (message.isGroup) engine.sessionMemory?.(entry.conversationId, false);
      const role = preface(kind, settings);
      const personaVersion = createHash("sha256").update(role).digest("hex");
      const needsPersona = !entry.primed || entry.personaVersion !== personaVersion;
      // Read the table again at the moment of writing, for the reason given under /new.
      const map = chats();
      map[key] = { ...entry, userIds: message.userIds, isGroup: message.isGroup };
      store.setState(CHATS_KEY, map);
      store.setState(bindingKey, map[key]);
      if (bunnyCommand && bunny) {
        const service = bunny;
        const id = entry.conversationId;
        if (bunnyCommand.kind !== 'run') {
          await reply(adapter, message.chatId, handleBunnyCommand(service, id, bunnyCommand));
          return;
        }
        // Register the exact chat with the existing approval gateway. Never steer a busy or suspended turn.
        const state = sessionStateOf(store.getConversation(id));
        if (state !== 'idle') {
          await reply(adapter, message.chatId, "会话忙或正在等待决定，请稍后再试。");
          return;
        }
        const routed = await gateway.route(kind, message, id, {
          text, startTurn: text, state,
          run: async () => ({ reply: handleBunnyCommand(service, id, bunnyCommand) }),
        });
        if (routed.reply && activeConfig(kind, source)) await reply(adapter, message.chatId, routed.reply);
        return;
      }
      // F4: the gateway decides where this goes from the session's own state, so a message that lands while a
      // turn is running steers it, one that lands on an open question answers it, and one that lands on a
      // pending approval queues behind it — instead of every message opening a second turn. The persona preface,
      // the access level and the bot's error wording stay here, where they belong. The state is stated here
      // too: the conversation record is already in hand above, and a conversation created just now is idle.
      const result = await gateway.route(kind, message, entry.conversationId, {
        text,
        startTurn: needsPersona ? `${role}\n${text}` : text,
        state: sessionStateOf(conversation),
        run: async (input) => {
          const { turn, text: answer } = await engine.runToCompletion(entry!.conversationId, { ...input, access, launch: { triggerKind: 'bot' } });
          const out = answer.trim() || (turn.status === "error" ? `这次没能完成：${turnError(turn) ?? "模型出错"}` : "");
          return { reply: out, turnStatus: turn.status };
        },
      });
      if (needsPersona && result.turnStatus === "done") {
        const current = chats();
        if (current[key]?.conversationId === entry.conversationId) {
          current[key] = { ...current[key]!, primed: true, personaVersion };
          store.setState(CHATS_KEY, current);
          store.setState(bindingKey, current[key]);
        }
      }
      // A route the gateway reports as an error is still a failure the Workbench must see, with its cause;
      // the chat only gets the bot's own wording, never the engine's.
      if (result.route === "error") bus.emit({ type: "notification", level: "error", title: `${settings.name || "bot"} 处理消息失败`, body: errorText(new Error(result.reason), secrets()) });
      if (result.reply) await reply(adapter, message.chatId, result.reply);
    } catch (error) {
      bus.emit({ type: "notification", level: "error", title: `${settings.name || "bot"} 处理消息失败`, body: errorText(error, secrets()) });
      await reply(adapter, message.chatId, "出错了，请稍后再试。");
    }
  }

  async function pump(kind: string, key: string, queue: ChatQueue): Promise<void> {
    queue.busy = true;
    try {
      while (queue.queue.length && running) {
        const wait = queue.lastStart + rateLimitMs - Date.now();
        if (wait > 0) await sleep(wait);
        if (!running || queues.get(key) !== queue) break;
        const queued = queue.queue.shift();
        if (!queued) break;
        const { message, origin, source } = queued;
        const config = activeConfig(kind, source);
        if (!config || !isAllowed(config, message.userIds)) continue;
        if (conversationOrigin(config, message, projectPath(bot().project)) !== origin) continue;
        queue.lastStart = Date.now();
        await handle(kind, message, origin, source);
      }
    } finally {
      queue.busy = false;
      if (!queue.queue.length && queues.get(key) === queue) queues.delete(key);
    }
  }

  function onMessage(kind: string, message: IncomingMessage, source: ActiveChannel): void {
    const config = activeConfig(kind, source);
    if (!config) return;
    // An empty allowlist rejects everyone; rejected senders get no reply at all.
    if (!isAllowed(config, message.userIds)) return;
    const origin = conversationOrigin(config, message, projectPath(bot().project));
    // An approval can be what the current run is waiting for, so control commands must enter independently.
    if (gateway.isMissionCommand(message.text)) {
      void handle(kind, message, origin, source).catch(error => {
        bus.emit({ type: "notification", level: "error", title: `${bot().name || "bot"} 处理消息失败`, body: errorText(error, secrets()) });
      });
      return;
    }
    const key = `${kind}:${message.chatId}`;
    let queue = queues.get(key);
    if (!queue) { queue = { queue: [], busy: false, lastStart: 0 }; queues.set(key, queue); }
    if (queue.queue.length >= QUEUE_MAX) return;
    queue.queue.push({ message, origin, source });
    if (!queue.busy) void pump(kind, key, queue);
  }

  function isAllowed(config: ChannelExtras, userIds: string[]): boolean {
    const allowed = config.allowUsers.map((u) => u.trim()).filter(Boolean);
    return userIds.some((id) => allowed.includes(id));
  }

  /** Capture the originating generation in the adapter callback at construction. */
  function hooksFor(onMessage: ChannelHooks["onMessage"]): ChannelHooks {
    return {
      fetcher, onStatus: emitStatus, onMessage,
      getState: <T>(k: string) => store.getState<T>(k), setState: (k, v) => store.setState(k, v),
    };
  }

  async function stopAll(): Promise<void> {
    const list = [...adapters.values()];
    adapters.clear();
    await Promise.allSettled(list.map(({ adapter }) => adapter.stop()));
  }

  async function apply(): Promise<void> {
    const settings = bot();
    const wanted = running && settings.enabled ? settings.channels.filter((c) => c.enabled) : [];
    const next = JSON.stringify(wanted);
    if (next === signature) { emitStatus(); return; }
    signature = next;
    await stopAll();
    for (const c of wanted) {
      const hooks = hooksFor(message => onMessage(c.kind, message, source));
      const adapter: ChannelAdapter = c.kind === "telegram"
        ? telegramChannel({ token: c.token, proxy: c.proxy }, hooks)
        : feishuChannel({ appId: c.appId, appSecret: c.appSecret }, { ...hooks, webSocket });
      const source: ActiveChannel = { adapter, credential: credentialOf(c) };
      adapters.set(c.kind, source);
      adapter.start();
    }
    emitStatus();
  }

  return {
    start() {
      running = true;
      applying = applying.then(apply, apply);
    },
    async stop() {
      running = false;
      signature = "";
      queues.clear();
      await applying.catch(() => {});
      await stopAll();
      emitStatus();
    },
    status,
    attachBunny(service) { bunny = service; },
    gateway: () => gateway,
    applySettings() {
      applying = applying.then(apply, apply);
      return applying;
    },
    async broadcast(text) {
      let sent = 0;
      for (const key of Object.keys(chats())) {
        if (!running || !bot().enabled) break;
        const current = chats();
        const entry = current[key];
        if (!entry) continue;
        const split = key.indexOf(":");
        const kind = key.slice(0, split);
        const config = channelConfig(kind) as ChannelExtras | undefined;
        const adapter = adapters.get(kind)?.adapter;
        if (!config || !adapter || adapter.status().state !== "online") continue;
        if (!isAllowed(config, entry.userIds ?? [])) { delete current[key]; store.setState(CHATS_KEY, current); continue; }
        if (!entry.origin || entry.account !== accountId(channelConfig(kind)!) || entry.project !== bot().project) continue;
        if (entry.isGroup !== false && !config.broadcastGroups) continue;
        try { await adapter.send(key.slice(split + 1), text); sent += 1; }
        catch (error) { bus.emit({ type: "notification", level: "warning", title: "bot 推送失败", body: errorText(error, secrets()) }); }
      }

      return sent;
    },
  };
}
