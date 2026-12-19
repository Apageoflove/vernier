/**
 * Feishu (Lark) self-built app channel without the official SDK: tenant token + message API, and the long-connection
 * event stream re-implemented from the SDK's public protobuf frame format (pbbp2.Frame). Not verified against live Feishu.
 */
import type { ChannelAdapter, ChannelHooks, ChannelState, WebSocketFactory, WebSocketLike } from "./channel.ts";
import { errorText, sleep, splitText } from "./channel.ts";

export type FeishuConfig = { appId: string; appSecret: string };

const BASE = "https://open.feishu.cn";

// ---------------------------------------------------------------- protobuf frame codec

export type FrameHeader = { key: string; value: string };
/** pbbp2.Frame: 1 SeqID u64, 2 LogID u64, 3 service i32, 4 method i32 (0 control, 1 data), 5 headers, 6-7 strings, 8 payload, 9 LogIDNew. */
export type Frame = {
  seqId: bigint; logId: bigint; service: number; method: number; headers: FrameHeader[];
  payloadEncoding?: string; payloadType?: string; payload?: Uint8Array; logIdNew?: string;
};

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

function pushVarint(out: number[], value: bigint): void {
  let v = BigInt.asUintN(64, value);
  while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
  out.push(Number(v));
}
function pushBytes(out: number[], field: number, bytes: Uint8Array): void {
  pushVarint(out, BigInt((field << 3) | 2));
  pushVarint(out, BigInt(bytes.length));
  for (const b of bytes) out.push(b);
}

export function encodeFrame(frame: Frame): Uint8Array {
  const out: number[] = [];
  pushVarint(out, 0x08n); pushVarint(out, frame.seqId);
  pushVarint(out, 0x10n); pushVarint(out, frame.logId);
  pushVarint(out, 0x18n); pushVarint(out, BigInt(frame.service));
  pushVarint(out, 0x20n); pushVarint(out, BigInt(frame.method));
  for (const header of frame.headers) {
    const inner: number[] = [];
    pushBytes(inner, 1, utf8.encode(header.key));
    pushBytes(inner, 2, utf8.encode(header.value));
    pushBytes(out, 5, Uint8Array.from(inner));
  }
  if (frame.payloadEncoding !== undefined) pushBytes(out, 6, utf8.encode(frame.payloadEncoding));
  if (frame.payloadType !== undefined) pushBytes(out, 7, utf8.encode(frame.payloadType));
  if (frame.payload !== undefined) pushBytes(out, 8, frame.payload);
  if (frame.logIdNew !== undefined) pushBytes(out, 9, utf8.encode(frame.logIdNew));
  return Uint8Array.from(out);
}

class Reader {
  pos = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) { this.bytes = bytes; }
  get done() { return this.pos >= this.bytes.length; }
  varint(): bigint {
    let result = 0n, shift = 0n;
    for (;;) {
      if (this.pos >= this.bytes.length) throw new Error("帧数据被截断");
      const b = this.bytes[this.pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return result;
      shift += 7n;
      if (shift > 70n) throw new Error("varint 过长");
    }
  }
  bytesField(): Uint8Array {
    const length = Number(this.varint());
    if (this.pos + length > this.bytes.length) throw new Error("帧数据被截断");
    const slice = this.bytes.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.bytesField();
    else if (wire === 5) this.pos += 4;
    else throw new Error(`不支持的 wire type ${wire}`);
  }
}

export function decodeFrame(bytes: Uint8Array): Frame {
  const r = new Reader(bytes);
  const frame: Frame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] };
  while (!r.done) {
    const tag = Number(r.varint()), field = tag >> 3, wire = tag & 7;
    if (field === 1 && wire === 0) frame.seqId = r.varint();
    else if (field === 2 && wire === 0) frame.logId = r.varint();
    else if (field === 3 && wire === 0) frame.service = Number(BigInt.asIntN(32, r.varint()));
    else if (field === 4 && wire === 0) frame.method = Number(BigInt.asIntN(32, r.varint()));
    else if (field === 5 && wire === 2) {
      const h = new Reader(r.bytesField());
      const header: FrameHeader = { key: "", value: "" };
      while (!h.done) {
        const t = Number(h.varint());
        if (t === 0x0a) header.key = fromUtf8.decode(h.bytesField());
        else if (t === 0x12) header.value = fromUtf8.decode(h.bytesField());
        else h.skip(t & 7);
      }
      frame.headers.push(header);
    } else if (field === 6 && wire === 2) frame.payloadEncoding = fromUtf8.decode(r.bytesField());
    else if (field === 7 && wire === 2) frame.payloadType = fromUtf8.decode(r.bytesField());
    else if (field === 8 && wire === 2) frame.payload = Uint8Array.from(r.bytesField());
    else if (field === 9 && wire === 2) frame.logIdNew = fromUtf8.decode(r.bytesField());
    else r.skip(wire);
  }
  return frame;
}

const headerOf = (frame: Frame, key: string) => frame.headers.find((h) => h.key === key)?.value;

// ---------------------------------------------------------------- channel

type FeishuEvent = {
  header?: { event_id?: string; event_type?: string };
  event?: {
    sender?: { sender_id?: { open_id?: string; user_id?: string; union_id?: string }; sender_type?: string };
    message?: { message_id?: string; chat_id?: string; chat_type?: string; message_type?: string; content?: string };
  };
};

export type FeishuHooks = ChannelHooks & { webSocket: WebSocketFactory };

export function feishuChannel(config: FeishuConfig, hooks: FeishuHooks): ChannelAdapter {
  const secrets = [config.appSecret];
  let state: ChannelState = { state: "off", detail: "未启动" };
  let token: { value: string; expiresAt: number } | null = null;
  let controller: AbortController | null = null;
  let loop: Promise<void> | null = null;
  let socket: WebSocketLike | null = null;
  const seenEvents: string[] = [];
  const partial = new Map<string, { parts: Array<Uint8Array | undefined>; at: number }>();
  const secretsWithToken = () => (token ? [...secrets, token.value] : secrets);
  const setState = (next: ChannelState) => { state = { ...next, detail: errorText(next.detail, secretsWithToken()) }; hooks.onStatus(); };

  async function postJson<T>(url: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<T> {
    const response = await hooks.fetcher(url, {
      method: "POST", headers: { "Content-Type": "application/json; charset=utf-8", ...headers }, body: JSON.stringify(body),
      ...(signal ? { signal } : {}), timeoutMs: 20_000,
    });
    try { return JSON.parse(await response.text()) as T; }
    catch { throw new Error(`飞书返回了无法解析的内容（HTTP ${response.status}）`); }
  }

  async function tenantToken(): Promise<string> {
    if (token && token.expiresAt > Date.now()) return token.value;
    const result = await postJson<{ code: number; msg?: string; tenant_access_token?: string; expire?: number }>(
      `${BASE}/open-apis/auth/v3/tenant_access_token/internal`, { app_id: config.appId, app_secret: config.appSecret });
    if (result.code !== 0 || !result.tenant_access_token) throw new Error(`获取 tenant_access_token 失败：${result.code} ${result.msg ?? ""}`);
    token = { value: result.tenant_access_token, expiresAt: Date.now() + Math.max(60, (result.expire ?? 7200) - 300) * 1000 };
    return token.value;
  }

  function handleEvent(payload: Uint8Array): void {
    let parsed: FeishuEvent;
    try { parsed = JSON.parse(fromUtf8.decode(payload)) as FeishuEvent; } catch { return; }
    if (parsed.header?.event_type !== "im.message.receive_v1") return;
    const eventId = parsed.header.event_id ?? parsed.event?.message?.message_id;
    if (eventId) {
      // Feishu redelivers events it thinks were not acknowledged.
      if (seenEvents.includes(eventId)) return;
      seenEvents.push(eventId);
      if (seenEvents.length > 500) seenEvents.shift();
    }
    const message = parsed.event?.message;
    if (!message?.chat_id || message.message_type !== "text" || typeof message.content !== "string") return;
    let text = "";
    try { text = String((JSON.parse(message.content) as { text?: unknown }).text ?? ""); } catch { return; }
    text = text.replace(/@_user_\d+\s*/g, "").trim();
    if (!text) return;
    const id = parsed.event?.sender?.sender_id ?? {};
    const userIds = [id.open_id, id.user_id, id.union_id].filter((v): v is string => typeof v === "string" && v.length > 0);
    if (!userIds.length || !['p2p','group'].includes(message.chat_type ?? '')) return;
    const senderType = parsed.event?.sender?.sender_type;
    if (senderType && senderType !== 'user') return;
    const senderId = id.open_id ? `open:${id.open_id}` : id.user_id ? `user:${id.user_id}` : `union:${id.union_id}`;
    hooks.onMessage({ senderId, chatId: message.chat_id, chatLabel: message.chat_type === "p2p" ? "私聊" : message.chat_id, userIds, text, isGroup: message.chat_type !== "p2p" });
  }

  function onFrame(ws: WebSocketLike, frame: Frame): void {
    if (frame.method === 0) return; // pong / config: nothing to do
    const type = headerOf(frame, "type");
    const messageId = headerOf(frame, "message_id") ?? "";
    const sum = Number(headerOf(frame, "sum") ?? "1"), seq = Number(headerOf(frame, "seq") ?? "0");
    let payload = frame.payload ?? new Uint8Array();
    if (sum > 1) {
      const entry = partial.get(messageId) ?? { parts: new Array<Uint8Array | undefined>(sum), at: Date.now() };
      entry.parts[seq] = payload;
      partial.set(messageId, entry);
      for (const [key, value] of partial) if (Date.now() - value.at > 60_000) partial.delete(key);
      if (entry.parts.filter(Boolean).length < sum) return;
      partial.delete(messageId);
      const total = entry.parts.reduce((n, p) => n + (p?.length ?? 0), 0);
      payload = new Uint8Array(total);
      let offset = 0;
      for (const p of entry.parts) { payload.set(p!, offset); offset += p!.length; }
    }
    // Acknowledge at once; the model reply can take minutes and Feishu would redeliver meanwhile.
    ws.send(encodeFrame({ ...frame, headers: [...frame.headers, { key: "biz_rt", value: "0" }], payload: utf8.encode(JSON.stringify({ code: 200 })) }));
    if (type === "event") handleEvent(payload);
  }

  async function connectOnce(signal: AbortSignal): Promise<void> {
    setState({ state: "connecting", detail: "正在获取飞书长连接地址" });
    const endpoint = await postJson<{ code: number; msg?: string; data?: { URL?: string; ClientConfig?: { PingInterval?: number } } }>(
      `${BASE}/callback/ws/endpoint`, { AppID: config.appId, AppSecret: config.appSecret }, { locale: "zh" }, signal);
    if (endpoint.code !== 0 || !endpoint.data?.URL) throw new Error(`获取长连接地址失败：${endpoint.code} ${endpoint.msg ?? ""}`);
    const url = endpoint.data.URL;
    const serviceId = Number(new URL(url).searchParams.get("service_id") ?? "0");
    const pingMs = Math.max(10, endpoint.data.ClientConfig?.PingInterval ?? 120) * 1000;
    await new Promise<void>((resolve, reject) => {
      // An abort that fired while the endpoint request was finishing would never reach the listener below.
      if (signal.aborted) { resolve(); return; }
      const ws = hooks.webSocket(url);
      socket = ws;
      ws.binaryType = "arraybuffer";
      let ping: ReturnType<typeof setInterval> | null = null;
      let opened = false;
      const finish = (error?: Error) => {
        if (ping) clearInterval(ping);
        signal.removeEventListener("abort", onAbort);
        socket = null;
        if (error) reject(error); else resolve();
      };
      const onAbort = () => { try { ws.close(); } catch { /* already closed */ } finish(); };
      signal.addEventListener("abort", onAbort, { once: true });
      const sendPing = () => ws.send(encodeFrame({ seqId: 0n, logId: 0n, service: serviceId, method: 0, headers: [{ key: "type", value: "ping" }] }));
      ws.onopen = () => {
        opened = true;
        setState({ state: "online", detail: "长连接已建立（自实现帧协议，未经真实飞书联调）" });
        sendPing();
        ping = setInterval(sendPing, pingMs);
        ping.unref?.();
      };
      ws.onmessage = (event) => {
        const data = event.data;
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : null;
        if (!bytes) return;
        try { onFrame(ws, decodeFrame(bytes)); } catch { /* a malformed frame is dropped, the connection stays */ }
      };
      ws.onerror = () => { /* onclose follows */ };
      ws.onclose = () => finish(signal.aborted ? undefined : new Error(opened ? "长连接已断开" : "长连接建立失败"));
    });
  }

  async function run(signal: AbortSignal): Promise<void> {
    let backoff = 5_000;
    while (!signal.aborted) {
      try {
        await connectOnce(signal);
        backoff = 5_000;
      } catch (error) {
        if (signal.aborted) break;
        setState({ state: "error", detail: `${errorText(error, secretsWithToken())}；${Math.round(backoff / 1000)} 秒后重试` });
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  return {
    kind: "feishu",
    start() {
      if (controller) return;
      if (!config.appId || !config.appSecret) { setState({ state: "error", detail: "缺少 App ID 或 App Secret" }); return; }
      controller = new AbortController();
      loop = run(controller.signal);
    },
    async stop() {
      controller?.abort();
      controller = null;
      try { socket?.close(); } catch { /* ignore */ }
      await loop;
      loop = null;
      state = { state: "off", detail: "已停止" };
    },
    async send(chatId, text) {
      const access = await tenantToken();
      for (const chunk of splitText(text, 4000)) {
        const result = await postJson<{ code: number; msg?: string }>(`${BASE}/open-apis/im/v1/messages?receive_id_type=chat_id`,
          { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: chunk }) }, { Authorization: `Bearer ${access}` });
        if (result.code !== 0) throw new Error(errorText(`飞书发送消息失败：${result.code} ${result.msg ?? ""}`, secretsWithToken()));
      }
    },
    status: () => state,
  };
}
