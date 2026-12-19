/** Telegram channel: getUpdates long polling (optionally through an HTTP proxy) and plain-text sendMessage. */
import type { ChannelAdapter, ChannelHooks, ChannelState } from "./channel.ts";
import { errorText, sleep, splitText } from "./channel.ts";

export type TelegramConfig = { token: string; proxy: string };

type TgResult<T> = { ok: boolean; result?: T; description?: string; error_code?: number };
type TgUpdate = {
  update_id: number;
  message?: { text?: string; chat: { id: number; type: string; title?: string; username?: string; first_name?: string }; sender_chat?: unknown; from?: { id: number; is_bot?: boolean; username?: string } };
};

const API = "https://api.telegram.org";
const POLL_SECONDS = 25;

export function telegramChannel(config: TelegramConfig, hooks: ChannelHooks): ChannelAdapter {
  const secrets = [config.token];
  // The numeric bot id before ":" is public; the part after it is the secret.
  const botId = config.token.split(":")[0] ?? "bot";
  const offsetKey = `bot.telegram.offset.${botId}`;
  let state: ChannelState = { state: "off", detail: "未启动" };
  let controller: AbortController | null = null;
  let loop: Promise<void> | null = null;

  const setState = (next: ChannelState) => { state = { ...next, detail: errorText(next.detail, secrets) }; hooks.onStatus(); };

  async function call<T>(method: string, body: unknown, signal?: AbortSignal, timeoutMs = 20_000): Promise<T> {
    const response = await hooks.fetcher(`${API}/bot${config.token}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      ...(signal ? { signal } : {}), proxy: config.proxy || undefined, timeoutMs,
    });
    let parsed: TgResult<T>;
    try { parsed = JSON.parse(await response.text()) as TgResult<T>; }
    catch { throw new Error(`Telegram 返回了无法解析的内容（HTTP ${response.status}）`); }
    if (!parsed.ok) throw new Error(`Telegram ${method} 失败：${parsed.error_code ?? response.status} ${parsed.description ?? ""}`.trim());
    return parsed.result as T;
  }

  async function run(signal: AbortSignal): Promise<void> {
    let backoff = 5_000;
    let offset = hooks.getState<number>(offsetKey) ?? 0;
    while (!signal.aborted) {
      try {
        setState({ state: "connecting", detail: config.proxy ? "正在通过代理连接 Telegram" : "正在连接 Telegram" });
        const me = await call<{ username?: string }>("getMe", {}, signal);
        setState({ state: "online", detail: `@${me.username ?? "bot"} 长轮询中${config.proxy ? "（经代理）" : ""}` });
        backoff = 5_000;
        while (!signal.aborted) {
          const updates = await call<TgUpdate[]>("getUpdates", { offset, timeout: POLL_SECONDS, allowed_updates: ["message"] }, signal, (POLL_SECONDS + 15) * 1000);
          for (const update of updates) {
            offset = Math.max(offset, update.update_id + 1);
            const message = update.message;
            if (!message || typeof message.text !== "string" || !message.from) continue;
            const chat = message.chat;
            if (message.sender_chat || message.from.is_bot || !Number.isSafeInteger(message.from.id) || !Number.isSafeInteger(chat?.id)) continue;
            if (!['private','group','supergroup'].includes(chat.type)) continue;
            const ids = [String(message.from.id)];
            if (message.from.username) ids.push(message.from.username, `@${message.from.username}`);
            hooks.onMessage({
              chatId: String(chat.id), senderId: String(message.from.id), userIds: ids, text: message.text, isGroup: chat.type !== "private",
              chatLabel: chat.type === "private" ? (chat.first_name ?? chat.username ?? String(chat.id)) : (chat.title ?? String(chat.id)),
            });
          }
          if (updates.length) hooks.setState(offsetKey, offset);
        }
      } catch (error) {
        if (signal.aborted) break;
        setState({ state: "error", detail: `${errorText(error, secrets)}；${Math.round(backoff / 1000)} 秒后重试` });
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  return {
    kind: "telegram",
    start() {
      if (controller) return;
      if (!config.token) { setState({ state: "error", detail: "缺少 bot token" }); return; }
      controller = new AbortController();
      loop = run(controller.signal);
    },
    async stop() {
      controller?.abort();
      controller = null;
      await loop;
      loop = null;
      state = { state: "off", detail: "已停止" };
    },
    async send(chatId, text) {
      for (const chunk of splitText(text, 4000)) {
        // No parse_mode: Telegram shows the text as-is, so model Markdown can never break the request.
        await call("sendMessage", { chat_id: chatId, text: chunk, disable_web_page_preview: true });
      }
    },
    status: () => state,
  };
}
