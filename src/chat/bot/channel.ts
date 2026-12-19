/** Shared bot channel types and helpers: fetch abstraction, reply splitting, secret scrubbing. */
import { proxyFetch } from "./proxy.ts";

export type BotFetchInit = {
  method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal;
  /** http://host:port proxy for this request; empty means direct. */
  proxy?: string; timeoutMs?: number;
};
export type BotFetchResponse = { status: number; text(): Promise<string> };
/** Injectable HTTP client so tests never touch the network. */
export type BotFetcher = (url: string, init: BotFetchInit) => Promise<BotFetchResponse>;

export type WebSocketLike = {
  binaryType: string;
  send(data: Uint8Array | string): void;
  close(code?: number): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
};
export type WebSocketFactory = (url: string) => WebSocketLike;

export type IncomingMessage = { chatId: string; chatLabel: string; senderId: string; userIds: string[]; text: string; isGroup: boolean };
export type ChannelState = { state: "off" | "connecting" | "online" | "error"; detail: string };

export interface ChannelAdapter {
  readonly kind: "telegram" | "feishu";
  start(): void;
  stop(): Promise<void>;
  send(chatId: string, text: string): Promise<void>;
  status(): ChannelState;
}

export type ChannelHooks = {
  fetcher: BotFetcher;
  onMessage(message: IncomingMessage): void;
  onStatus(): void;
  getState<T>(key: string): T | null;
  setState(key: string, value: unknown): void;
};

/** Default client: Node fetch when direct, a CONNECT tunnel when a proxy is set. */
export const defaultFetcher: BotFetcher = async (url, init) => {
  if (init.proxy) return proxyFetch(url, { ...init, proxy: init.proxy });
  const signals = [init.signal, init.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined].filter((s): s is AbortSignal => !!s);
  const response = await fetch(url, {
    method: init.method, headers: init.headers, body: init.body,
    ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
  });
  return { status: response.status, text: () => response.text() };
};

/** Split a reply into chunks of at most `limit` chars, preferring line breaks; at most `maxChunks` chunks. */
export function splitText(text: string, limit = 4000, maxChunks = 10): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) chunks.push(rest);
  if (chunks.length > maxChunks) {
    const kept = chunks.slice(0, maxChunks);
    kept[maxChunks - 1] = `${kept[maxChunks - 1]!.slice(0, limit - 20)}\n…（回复过长，已截断）`;
    return kept;
  }
  return chunks;
}

/** Remove secrets from text before it reaches status, events or logs. */
export function scrub(message: string, secrets: string[]): string {
  let out = message;
  for (const secret of secrets) if (secret && secret.length >= 4) out = out.split(secret).join("***");
  return out.slice(0, 300);
}

export function errorText(error: unknown, secrets: string[]): string {
  const e = error as { message?: unknown; cause?: { message?: unknown } } | null;
  const base = typeof e?.message === "string" ? e.message : String(error);
  const cause = typeof e?.cause?.message === "string" ? `（${e.cause.message}）` : "";
  return scrub(base + cause, secrets);
}

/** Abortable sleep that resolves early (never rejects) on abort. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
    signal?.addEventListener("abort", done, { once: true });
  });
}
