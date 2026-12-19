/** HTTPS requests through an HTTP CONNECT proxy using only node:http and node:tls (Node fetch has no proxy option). */
import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { BotFetchInit, BotFetchResponse } from "./channel.ts";

/** One HTTPS request tunnelled through `init.proxy` (http://[user:pass@]host:port). */
export function proxyFetch(url: string, init: BotFetchInit & { proxy: string }): Promise<BotFetchResponse> {
  const target = new URL(url);
  const proxy = new URL(init.proxy);
  if (target.protocol !== "https:") return Promise.reject(new Error("代理通道只支持 https 目标"));
  if (proxy.protocol !== "http:") return Promise.reject(new Error("只支持 http:// 代理"));
  const port = Number(target.port || 443);
  return new Promise<BotFetchResponse>((resolve, reject) => {
    let settled = false;
    let secure: TLSSocket | null = null;
    const connectHeaders: Record<string, string> = { Host: `${target.hostname}:${port}` };
    if (proxy.username) {
      const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      connectHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }
    const connectRequest = httpRequest({ host: proxy.hostname, port: Number(proxy.port || 80), method: "CONNECT", path: `${target.hostname}:${port}`, headers: connectHeaders });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      init.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      connectRequest.destroy();
      secure?.destroy();
      reject(error);
    };
    const onAbort = () => fail(Object.assign(new Error("请求已取消"), { name: "AbortError" }));
    const timer = init.timeoutMs ? setTimeout(() => fail(new Error("请求超时")), init.timeoutMs) : null;
    if (init.signal?.aborted) { onAbort(); return; }
    init.signal?.addEventListener("abort", onAbort, { once: true });

    connectRequest.on("connect", (res: IncomingMessage, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); fail(new Error(`代理拒绝连接：HTTP ${res.statusCode}`)); return; }
      const tls = tlsConnect({ socket, servername: target.hostname });
      secure = tls;
      tls.on("error", (e) => fail(e));
      const body = init.body === undefined ? undefined : Buffer.from(init.body);
      const request = httpRequest({
        createConnection: () => tls,
        host: target.hostname, port, method: init.method, path: `${target.pathname}${target.search}`,
        headers: { ...init.headers, Host: target.host, Connection: "close", ...(body ? { "Content-Length": String(body.length) } : {}) },
      });
      request.on("error", (e) => fail(e));
      request.on("response", (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", (e) => fail(e));
        response.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          tls.end();
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: response.statusCode ?? 0, text: async () => text });
        });
      });
      request.end(body);
    });
    connectRequest.on("error", (e) => fail(e));
    connectRequest.end();
  });
}
