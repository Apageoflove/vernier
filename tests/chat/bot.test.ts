/** Tests for the companion bot: disabled state, Telegram polling, allowlist, rate limit, splitting, /new, Feishu frames. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createBot } from "../../src/chat/bot/index.ts";
import { createPairingCore } from "../../src/chat/bot/pairing.ts";
import { createExtensionHost } from "../../src/runtime/extension-host.ts";
import type { BotFetcher, BotFetchInit, WebSocketLike } from "../../src/chat/bot/channel.ts";
import { splitText } from "../../src/chat/bot/channel.ts";
import { decodeFrame, encodeFrame, feishuChannel } from "../../src/chat/bot/feishu.ts";
import { proxyFetch } from "../../src/chat/bot/proxy.ts";
import type { BotSettings, ChatEvent, ChatSettings, Turn } from "../../src/chat/types.ts";
import { abs } from '../helpers/platform.ts';

const TOKEN = "123456:SECRET-telegram-token";
const APP_SECRET = "feishu-app-secret-xyz";

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

type Update = { update_id: number; message: { text: string; chat: { id: number; type: string; first_name?: string }; from: { id: number; username?: string } } };
const update = (id: number, from: number, text: string, chat = 900, type = "private"): Update =>
  ({ update_id: id, message: { text, chat: { id: chat, type, first_name: "Ann" }, from: { id: from } } });

function setup(options: { bot?: Partial<BotSettings>; updates?: Update[]; rateLimitMs?: number; reply?: (n: number) => string;
    /** F4: senders declared paired; default is every sender the fixtures use. `[]` forces a code. */
    paired?: string[]; pairing?: ReturnType<typeof createPairingCore>; lastStatus?: string; fail?: boolean; engine?: object } = {}) {
  const state = new Map<string, unknown>();
  const conversations = new Map<string, { id: string; origin: string; title: string; project: string; lastStatus?: string }>();
  const runs: Array<{ id: string; text: string; access?: string }> = [];
  const sends: Array<{ id: string; text: string; delivery?: string }> = [];
  const approvals: Array<{ approvalId: string; decision: string; token?: string }> = [];
  const sent: Array<{ chat_id: string; text: string }> = [];
  const fetchCalls: string[] = [];
  const events: ChatEvent[] = [];
  let pending = options.updates ?? [];
  let wake: (() => void) | null = null;
  const fetcher: BotFetcher = async (url: string, init: BotFetchInit) => {
    fetchCalls.push(url);
    const method = url.split("/").pop()!;
    const ok = (result: unknown) => ({ status: 200, text: async () => JSON.stringify({ ok: true, result }) });
    if (method === "getMe") return ok({ username: "zbot" });
    if (method === "sendMessage") { sent.push(JSON.parse(init.body!)); return ok({}); }
    if (method === "getUpdates") {
      if (!pending.length) {
        await new Promise<void>((resolve, reject) => {
          wake = resolve;
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      const out = pending; pending = []; return ok(out);
    }
    return { status: 404, text: async () => "{}" };
  };
  const bot: BotSettings = {
    enabled: true, name: "小衡", persona: "说话简短。", modelId: "m1", project: abs('proj'), access: "read",
    channels: [{ kind: "telegram", enabled: true, token: TOKEN, proxy: "", allowUsers: ["111"] }],
    ...options.bot,
  };
  const settings = { get: () => ({ bot }) as ChatSettings, update: () => ({ bot }) as ChatSettings };
  const engine = {
    createConversation(input: { project: string; title?: string; origin?: string }) {
      const c = { id: `c${conversations.size + 1}`, project: input.project, origin: input.origin ?? "", title: input.title ?? "", lastStatus: options.lastStatus ?? "idle" };
      conversations.set(c.id, c);
      return c as never;
    },
    async runToCompletion(id: string, input: { text: string; access?: "read" | "edit" }) {
      if (options.fail) throw new Error("模型出错");
      runs.push({ id, text: input.text, access: input.access });
      return { turn: { id: "t", status: "done", blocks: [] } as unknown as Turn, text: options.reply ? options.reply(runs.length) : `回复${runs.length}` };
    },
    // F4: the steer/answer/queue path. Absent unless a test asks for it by giving a lastStatus.
    ...(options.lastStatus ? {
      async send(id: string, input: { text: string; delivery?: string }) { sends.push({ id, text: input.text, delivery: input.delivery }); return { turnId: "t" }; },
    } : {}),
    resolveApproval(approvalId: string, decision: string, token?: string) { approvals.push({ approvalId, decision, token }); },
    ...options.engine,
  };
  const store = {
    getState: <T>(k: string) => (state.has(k) ? (structuredClone(state.get(k)) as T) : null),
    setState: (k: string, v: unknown) => { state.set(k, structuredClone(v)); },
    getConversation: (id: string) => (conversations.get(id) ?? null) as never,
  };
  const listeners = new Set<(e: ChatEvent) => void>();
  // F4: a real subscribe, so the gateway served through the ExtensionHost hears block events for card tests.
  const bus = { emit: (e: ChatEvent) => { events.push(e); for (const l of [...listeners]) l(e); }, subscribe: (l: (e: ChatEvent) => void) => { listeners.add(l); return () => { listeners.delete(l); }; } };
  const instance = createBot({
    engine: engine as never, store, bus, settings, fetcher,
    webSocket: () => { throw new Error("no websocket expected"); }, rateLimitMs: options.rateLimitMs ?? 0,
    // F4: the gateway refuses an unpaired sender before it looks at anything else. These tests are about the
    // allowlist, the queue and the reply path, so the allowlisted senders are declared paired up front; the
    // pairing itself is pinned in bot-gateway.test.ts.
    pairedSenders: () => options.paired ?? ["111", "222", "333"],
    ...(options.pairing ? { pairing: options.pairing } : {}),
  });
  return { bot: instance, settings: bot, state, conversations, runs, sends, approvals, sent, fetchCalls, events, bus, push(u: Update[]) { pending = [...pending, ...u]; wake?.(); } };
}

test("disabled bot opens no connections", async () => {
  const h = setup({ bot: { enabled: false } });
  h.bot.start();
  await h.bot.applySettings();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.fetchCalls.length, 0);
  const status = h.bot.status();
  assert.equal(status.enabled, false);
  assert.equal(status.channels[0]!.state, "off");
  await h.bot.stop();
});

test("telegram polling routes allowed users and ignores others", async () => {
  const h = setup({ updates: [update(5, 222, "忽略我"), update(6, 111, "你好")] });
  h.bot.start();
  await until(() => h.sent.length === 1);
  assert.equal(h.runs.length, 1);
  assert.match(h.runs[0]!.text, /^\[人格设定\] 你是「小衡」。说话简短。/);
  assert.match(h.runs[0]!.text, /你好$/);
  assert.equal(h.runs[0]!.access, "read");
  assert.deepEqual({ chat: h.sent[0]!.chat_id, text: h.sent[0]!.text }, { chat: "900", text: "回复1" });
  const conversation = h.conversations.get(h.runs[0]!.id)!;
  assert.match(conversation.origin, /^bot:telegram:v2:private:[a-f0-9]{64}$/);
  assert.equal(conversation.title, "小衡 · Ann");
  assert.equal(h.state.get("bot.telegram.offset.123456"), 7);
  assert.equal(h.bot.status().channels[0]!.state, "online");
  // Later messages skip the persona preface.
  h.push([update(7, 111, "第二句")]);
  await until(() => h.sent.length === 2);
  assert.equal(h.runs[1]!.text, "第二句");
  assert.equal(h.runs[1]!.id, h.runs[0]!.id);
  await h.bot.stop();
  assert.ok(!JSON.stringify(h.events).includes("SECRET-telegram-token"));
});

test("empty allowlist rejects everyone silently", async () => {
  const h = setup({ bot: { channels: [{ kind: "telegram", enabled: true, token: TOKEN, proxy: "", allowUsers: [] }] }, updates: [update(1, 111, "hi")] });
  h.bot.start();
  await until(() => h.fetchCalls.filter((u) => u.endsWith("getUpdates")).length >= 2);
  assert.equal(h.runs.length, 0);
  assert.equal(h.sent.length, 0);
  await h.bot.stop();
});

test("per-chat rate limit spaces messages and caps the queue at 3", async () => {
  const h = setup({ rateLimitMs: 40, updates: [1, 2, 3, 4, 5].map((n) => update(n, 111, `m${n}`)) });
  const starts: number[] = [];
  h.bot.start();
  await until(() => { if (h.runs.length > starts.length) starts.push(Date.now()); return h.sent.length === 4; });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.runs.length, 4);
  assert.deepEqual(h.runs.slice(1).map((r) => r.text), ["m2", "m3", "m4"]);
  for (let i = 1; i < starts.length; i += 1) assert.ok(starts[i]! - starts[i - 1]! >= 30, `gap ${starts[i]! - starts[i - 1]!}`);
  await h.bot.stop();
});

test("long replies are split under 4000 characters", async () => {
  const long = Array.from({ length: 300 }, (_, i) => `第 ${i} 行 ${"x".repeat(25)}`).join("\n");
  const chunks = splitText(long);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((c) => c.length <= 4000));
  assert.equal(chunks.join("\n"), long);
  assert.equal(splitText("y".repeat(9000)).map((c) => c.length).join(","), "4000,4000,1000");
  assert.equal(splitText("z".repeat(50_000)).length, 10);
  const h = setup({ updates: [update(1, 111, "长一点")], reply: () => long });
  h.bot.start();
  await until(() => h.sent.length === chunks.length);
  assert.deepEqual(h.sent.map((s) => s.text), chunks);
  await h.bot.stop();
});

test("/new starts a fresh conversation, /status replies", async () => {
  const h = setup({ updates: [update(1, 111, "hi"), update(2, 111, "/new"), update(3, 111, "again"), update(4, 111, "/status@zbot")] });
  h.bot.start();
  await until(() => h.sent.length === 4);
  assert.equal(h.runs.length, 2);
  assert.notEqual(h.runs[0]!.id, h.runs[1]!.id);
  assert.match(h.runs[1]!.text, /^\[人格设定\]/);
  assert.equal(h.sent[1]!.text, "已开始新对话。");
  assert.match(h.sent[3]!.text, /小衡 在线[\s\S]*只读/);
  assert.equal(await h.bot.broadcast("定时结果"), 1);
  assert.equal(h.sent[4]!.text, "定时结果");
  await h.bot.stop();
});

test("broadcast re-checks the allowlist and skips groups by default", async () => {
  const h = setup({
    bot: { channels: [{ kind: "telegram", enabled: true, token: TOKEN, proxy: "", allowUsers: ["111", "333"] }] },
    updates: [update(1, 111, "hi", 900), update(2, 111, "群里", -901, "group"), update(3, 333, "我也在", 902)],
  });
  h.bot.start();
  await until(() => h.sent.length === 3);
  const channel = h.settings.channels[0] as { allowUsers: string[]; broadcastGroups?: boolean };
  channel.allowUsers = ["111"];
  h.sent.length = 0;
  assert.equal(await h.bot.broadcast("推送"), 1);
  assert.deepEqual(h.sent.map((s) => String(s.chat_id)), ["900"]);
  const chats = h.state.get("bot.chats") as Record<string, unknown>;
  assert.ok(!("telegram:902" in chats), "stale mapping dropped");
  assert.ok("telegram:-901" in chats);
  channel.broadcastGroups = true;
  h.sent.length = 0;
  assert.equal(await h.bot.broadcast("推送"), 2);
  assert.deepEqual(h.sent.map((s) => String(s.chat_id)).sort(), ["-901", "900"]);
  await h.bot.stop();
});

test("feishu stop does not hang when abort lands right after the endpoint request", async () => {
  let stopping: Promise<void> | null = null;
  let channel: ReturnType<typeof feishuChannel> | null = null;
  // stop() runs while the endpoint body is read: after the request, before the socket wait begins.
  const fetcher: BotFetcher = async () => ({ status: 200, text: async () => {
    stopping = channel!.stop();
    return JSON.stringify({ code: 0, data: { URL: "wss://fake.feishu/ws?service_id=1" } });
  } });
  channel = feishuChannel({ appId: "cli_a", appSecret: APP_SECRET }, {
    fetcher, onMessage: () => {}, onStatus: () => {}, getState: () => null, setState: () => {},
    webSocket: () => ({ binaryType: "", send() {}, close() {}, onopen: null, onmessage: null, onclose: null, onerror: null }),
  });
  channel.start();
  await until(() => stopping !== null);
  const result = await Promise.race([stopping!.then(() => "stopped"), new Promise((r) => setTimeout(() => r("hung"), 1000))]);
  assert.equal(result, "stopped");
});

test("feishu frame codec round-trips", () => {
  const frame = { seqId: 2n ** 63n + 5n, logId: 42n, service: 7, method: 1, headers: [{ key: "type", value: "event" }, { key: "message_id", value: "中文" }], payload: new TextEncoder().encode("{}") };
  const back = decodeFrame(encodeFrame(frame));
  assert.equal(back.seqId, frame.seqId);
  assert.equal(back.service, 7);
  assert.deepEqual(back.headers, frame.headers);
  assert.equal(new TextDecoder().decode(back.payload), "{}");
});

test("feishu long connection acks events and replies through the message API", async () => {
  const posted: Array<{ url: string; body: Record<string, unknown>; auth?: string }> = [];
  const sockets: Array<WebSocketLike & { sent: Uint8Array[] }> = [];
  const fetcher: BotFetcher = async (url, init) => {
    const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
    posted.push({ url, body, auth: init.headers?.Authorization });
    const json = (v: unknown) => ({ status: 200, text: async () => JSON.stringify(v) });
    if (url.endsWith("/callback/ws/endpoint")) return json({ code: 0, data: { URL: "wss://fake.feishu/ws?device_id=d&service_id=33", ClientConfig: { PingInterval: 120 } } });
    if (url.includes("tenant_access_token")) return json({ code: 0, tenant_access_token: "t-tenant", expire: 7200 });
    if (url.includes("/im/v1/messages")) return json({ code: 0 });
    return json({ code: 1 });
  };
  const runs: string[] = [];
  const events: ChatEvent[] = [];
  const bot: BotSettings = {
    enabled: true, name: "小衡", persona: "", modelId: null, project: abs('proj'), access: "read",
    channels: [{ kind: "feishu", enabled: true, appId: "cli_a", appSecret: APP_SECRET, allowUsers: ["ou_ok"] }],
  };
  const state = new Map<string, unknown>();
  const instance = createBot({
    engine: {
      createConversation: () => ({ id: "c1" }) as never,
      runToCompletion: async (_id, input) => { runs.push(input.text); return { turn: { status: "done", blocks: [] } as unknown as Turn, text: "飞书回复" }; },
    },
    store: { getState: <T>(k: string) => (state.get(k) ?? null) as T | null, setState: (k, v) => { state.set(k, v); }, getConversation: () => ({ id: "c1" }) as never },
    bus: { emit: (e) => { events.push(e); }, subscribe: () => () => {} },
    settings: { get: () => ({ bot }) as ChatSettings, update: () => ({ bot }) as ChatSettings },
    fetcher, rateLimitMs: 0,
    // F4: the allowlisted sender is declared paired, as the shared setup() does; pairing itself is in bot-gateway.test.ts.
    // The Feishu adapter namespaces the sender id (`feishu.ts` `senderId`), so that is what is declared here.
    pairedSenders: () => ["open:ou_ok"],
    webSocket: () => {
      const ws = { binaryType: "", sent: [] as Uint8Array[], onopen: null, onmessage: null, onclose: null, onerror: null,
        send(d: Uint8Array | string) { this.sent.push(d as Uint8Array); }, close() { this.onclose?.({}); } } as WebSocketLike & { sent: Uint8Array[] };
      sockets.push(ws);
      return ws;
    },
  });
  instance.start();
  await until(() => sockets.length === 1);
  const ws = sockets[0]!;
  ws.onopen!({});
  assert.equal(instance.status().channels[0]!.state, "online");
  const ping = decodeFrame(ws.sent[0]!);
  assert.deepEqual([ping.method, ping.service, ping.headers[0]!.value], [0, 33, "ping"]);
  const event = (open: string, text: string, id: string) => encodeFrame({
    seqId: 1n, logId: 9n, service: 33, method: 1, headers: [{ key: "type", value: "event" }, { key: "message_id", value: id }, { key: "sum", value: "1" }, { key: "seq", value: "0" }],
    payload: new TextEncoder().encode(JSON.stringify({ schema: "2.0", header: { event_id: id, event_type: "im.message.receive_v1" },
      event: { sender: { sender_id: { open_id: open } }, message: { message_id: `m-${id}`, chat_id: "oc_1", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text }) } } })),
  });
  const toBuffer = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
  ws.onmessage!({ data: toBuffer(event("ou_bad", "坏人", "e0")) });
  ws.onmessage!({ data: toBuffer(event("ou_ok", "@_user_1 你好", "e1")) });
  ws.onmessage!({ data: toBuffer(event("ou_ok", "@_user_1 你好", "e1")) }); // redelivery
  await until(() => posted.some((p) => p.url.includes("/im/v1/messages")));
  assert.equal(runs.length, 1);
  assert.match(runs[0]!, /你好$/);
  const acks = ws.sent.slice(1).map(decodeFrame);
  assert.equal(acks.length, 3);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(acks[0]!.payload)), { code: 200 });
  const message = posted.find((p) => p.url.includes("/im/v1/messages"))!;
  assert.equal(message.url, "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
  assert.equal(message.auth, "Bearer t-tenant");
  assert.deepEqual(message.body, { receive_id: "oc_1", msg_type: "text", content: JSON.stringify({ text: "飞书回复" }) });
  await instance.stop();
  assert.ok(!JSON.stringify(events).includes(APP_SECRET));
});

test("proxy CONNECT refusal is reported", async () => {
  const server = createServer();
  server.on("connect", (_req, socket) => { socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(proxyFetch("https://api.telegram.org/botX/getMe", { method: "POST", proxy: `http://127.0.0.1:${port}`, timeoutMs: 2000 }), /407/);
    await assert.rejects(proxyFetch("http://plain.example/", { method: "GET", proxy: `http://127.0.0.1:${port}` }), /https/);
  } finally { server.close(); }
});

test('a role change reaches the existing channel conversation on its next message', async () => {
  const h = setup({ updates: [update(1, 111, '第一句')] });
  h.bot.start();
  try {
    await until(() => h.sent.length === 1);
    h.settings.name = '新角色';
    h.settings.persona = '先核对约束。';
    h.push([update(2, 111, '继续')]);
    await until(() => h.sent.length === 2);
    assert.equal(h.runs[1]!.id, h.runs[0]!.id);
    assert.match(h.runs[1]!.text, /新角色.*先核对约束/u);
    h.push([update(3, 111, '下一步')]);
    await until(() => h.sent.length === 3);
    assert.equal(h.runs[2]!.text, '下一步');
  } finally { await h.bot.stop(); }
});
test('a queued message loses permission when its sender is removed before execution', async () => {
  const h = setup({ rateLimitMs: 80, updates: [update(1, 111, 'first'), update(2, 111, 'pending')] });
  h.bot.start();
  try {
    await until(() => h.sent.length === 1);
    h.settings.channels[0]!.allowUsers = ['333'];
    h.push([update(3, 333, 'still allowed')]);
    await until(() => h.runs.some(r => r.text.endsWith('still allowed')));
    assert.equal(h.runs.length, 2);
    assert.equal(h.sent.length, 2);
  } finally { await h.bot.stop(); }
});
test('restarting a channel cannot revive messages pending before stop', async () => {
  const h = setup({ rateLimitMs: 100, updates: [update(1, 111, 'first'), update(2, 111, 'old pending')] });
  h.bot.start();
  try {
    await until(() => h.sent.length === 1);
    await h.bot.stop();
    h.push([update(3, 111, 'new first'), update(4, 111, 'new second')]);
    h.bot.start();
    await until(() => h.runs.some(r => r.text === 'new second'));
    assert.deepEqual(h.runs.slice(1).map(r => r.text), ['new first', 'new second']);
  } finally { await h.bot.stop(); }
});
test('broadcast cleanup preserves a newly registered conversation while delivery is pending', async () => {
  const h = setup({ updates: [update(1, 111, 'hello')] });
  h.bot.start();
  try {
    await until(() => h.sent.length === 1);
    const state = () => structuredClone(h.state.get('bot.chats')) as Record<string, unknown>;
    h.state.set('bot.chats', { ...state(), 'telegram:901': { conversationId: 'old', isGroup: false, userIds: ['222'] } });
    const delivery = h.bot.broadcast('digest');
    const newEntry = { conversationId: 'new', isGroup: false, userIds: ['111'] };
    h.state.set('bot.chats', { ...state(), 'telegram:902': newEntry });
    assert.equal(await delivery, 1);
    assert.deepEqual(state()['telegram:902'], newEntry);
    assert.equal(state()['telegram:901'], undefined);
  } finally { await h.bot.stop(); }
});

// --- F4: the bot's side of the gateway contract ----------------------------------------------

test('F4-B01 an unpaired sender cannot /new, /status or /start: pairing comes first', async () => {
  const h = setup({ paired: [], updates: [update(1, 111, '/new'), update(2, 111, '/status'), update(3, 111, '/start'), update(4, 111, '/help')] });
  h.bot.start();
  await until(() => h.sent.length === 4);
  // Every reply is the pairing instruction, none of the bot's own command answers.
  for (const s of h.sent) assert.match(s.text, /还没有配对/);
  assert.equal(h.runs.length, 0);
  // /new did not touch the binding of any existing conversation (there is none, and it must stay that way).
  assert.equal(h.state.has('bot.conversation.' + h.conversations.values().next().value?.origin), false);
  await h.bot.stop();
});

test('F4-B02 a message that lands on a running conversation steers instead of opening a second turn', async () => {
  // The first message creates the conversation (idle, a turn runs). The fixture's record then says running,
  // as the store would while a turn is in flight; the second message must steer. Before F4 it went straight
  // to runToCompletion and failed with 「会话正在运行」 (engine.ts:3152).
  const h = setup({ lastStatus: 'running', updates: [update(1, 111, '第一句'), update(2, 111, '补充一句')] });
  h.bot.start();
  await until(() => h.runs.length === 1 && h.sends.length === 1);
  assert.equal(h.runs[0]!.text.replace(/^\[人格设定\][\s\S]*?\n\n/, ''), '第一句');
  assert.deepEqual(h.sends, [{ id: 'c1', text: '补充一句', delivery: 'steer' }]);
  assert.equal(h.runs.length, 1, 'no second turn');
  // A steer has no reply of its own: the running turn answers.
  assert.equal(h.sent.length, 1);
  await h.bot.stop();
});

test('F4-B02b a message that lands on an open question is delivered as the answer', async () => {
  const h = setup({ lastStatus: 'awaiting-answer', updates: [update(1, 111, '提问'), update(2, 111, '选甲')] });
  h.bot.start();
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, [{ id: 'c1', text: '选甲', delivery: undefined }]);
  assert.equal(h.runs.length, 1);
  await h.bot.stop();
});

test('F4-B02c a message that lands on a pending approval queues behind it', async () => {
  const h = setup({ lastStatus: 'awaiting-approval', updates: [update(1, 111, '开始'), update(2, 111, '继续')] });
  h.bot.start();
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, [{ id: 'c1', text: '继续', delivery: 'followUp' }]);
  assert.equal(h.runs.length, 1);
  await h.bot.stop();
});

test('F4-B03 a bare 同意 decides nothing and conjures no conversation', async () => {
  const h = setup({ updates: [update(1, 111, '同意')] });
  h.bot.start();
  await until(() => h.sent.length === 1);
  assert.match(h.sent[0]!.text, /确认码/);
  // The decision ran before any conversation was created for it.
  assert.equal(h.conversations.size, 0);
  assert.equal(h.runs.length, 0);
  assert.equal(Object.keys(h.state.get('bot.chats') ?? {}).length, 0);
  await h.bot.stop();
});

test('F4-B04 a failing engine is answered in the bot\'s own words, not with the engine\'s', async () => {
  const h = setup({ fail: true, updates: [update(1, 111, '你好')] });
  h.bot.start();
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0]!.text, '出错了，请稍后再试。');
  assert.ok(!h.sent[0]!.text.includes('模型出错'), 'the engine\'s message stays in the notification, not the chat');
  // The failure is reported on the bus with the real cause.
  assert.ok(h.events.some(e => e.type === 'notification' && e.level === 'error' && String(e.body).includes('模型出错')));
  await h.bot.stop();
});

test('F4-B05 a pairing core given to the bot pairs an IM sender with the code it issued', async () => {
  const pairing = createPairingCore({ code: () => 654321 });
  const issued = pairing.start();
  const h = setup({ paired: [], pairing, updates: [update(1, 111, `/pair ${issued.code}`), update(2, 111, '配对之后')] });
  h.bot.start();
  await until(() => h.sent.length === 2);
  assert.match(h.sent[0]!.text, /配对成功/);
  assert.equal(h.runs.length, 1);
  assert.match(h.runs[0]!.text, /配对之后$/);
  // The device is on the shared core, named for the channel and sender.
  assert.equal(pairing.snapshot().devices[0]?.name, 'telegram:111');
  await h.bot.stop();
});

test('F4-B05b a wrong code pairs nothing and says so without the real code', async () => {
  const pairing = createPairingCore({ code: () => 654321 });
  pairing.start();
  const h = setup({ paired: [], pairing, updates: [update(1, 111, '/pair 000000')] });
  h.bot.start();
  await until(() => h.sent.length === 1);
  assert.match(h.sent[0]!.text, /配对失败/);
  assert.equal(pairing.snapshot().devices.length, 0);
  await h.bot.stop();
});

test('F4-B06 /queue from an idle chat runs only the text after the command', async () => {
  const h = setup({ updates: [update(1, 111, '/queue 排队的')] });
  h.bot.start();
  await until(() => h.sent.length === 1);
  assert.equal(h.runs.length, 1);
  assert.equal(h.runs[0]!.text, '排队的');
  await h.bot.stop();
});

test('F4-B07 an empty reply from the engine is still answered, with a placeholder', async () => {
  const h = setup({ updates: [update(1, 111, '你好')], reply: () => '   ' });
  h.bot.start();
  await until(() => h.sent.length === 1);
  assert.equal(h.sent[0]!.text, '（没有回复）');
  await h.bot.stop();
});

test('F4-B09 an approval card for a bot conversation reaches its chat through the owning adapter', async () => {
  // End to end through index.ts: the gateway is served by the F1 host, the engine emits an approval block for
  // the conversation the bot created, and the card must arrive in the chat that conversation belongs to, on
  // the adapter that owns that chat. Nothing is guessed: a conversation the bot has never routed for has no
  // chat, and gets no card.
  const h = setup({ updates: [update(1, 111, '你好')] });
  const host = createExtensionHost({ bus: h.bus });
  host.register(h.bot.gateway().definition());
  await host.start();
  h.bot.start();
  try {
    await until(() => h.sent.length === 1);
    const conversationId = h.runs[0]!.id;
    // A conversation the bot has never routed for: no card.
    h.bus.emit({ type: 'block', conversationId: 'stranger', turnId: 't', block: { kind: 'approval', id: 'approval:x', approvalId: 'x', toolName: 'write', summary: '写入文件：a.txt', decision: 'pending' } as never });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.sent.length, 1);
    // The bot's own conversation: a card, with a nonce, in chat 900.
    h.bus.emit({ type: 'block', conversationId, turnId: 't', block: { kind: 'approval', id: 'approval:y', approvalId: 'y', toolName: 'bash', summary: '运行命令：git push', decision: 'pending' } as never });
    await until(() => h.sent.length === 2);
    assert.equal(h.sent[1]!.chat_id, '900');
    assert.match(h.sent[1]!.text, /等待审批[\s\S]*确认码 [a-f0-9]{8}[\s\S]*令牌/);
    // Echoing the nonce settles the approval through the engine, and the bot answers in the same chat.
    const nonce = /确认码 ([a-f0-9]{8})/.exec(h.sent[1]!.text)![1]!;
    h.push([update(2, 111, `同意 ${nonce}`)]);
    await until(() => h.sent.length === 3);
    assert.equal(h.sent[2]!.text, '已同意。');
    assert.equal(h.runs.length, 1, 'a decision opens no turn');
    // Settled through the engine with no third argument: no A3 merge token ever comes from IM.
    assert.deepEqual(h.approvals, [{ approvalId: 'y', decision: 'allow', token: undefined }]);
    await host.dispose();
  } finally { await h.bot.stop(); }
});