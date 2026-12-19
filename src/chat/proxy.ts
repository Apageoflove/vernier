/**
 * Outbound proxy for custom providers (and, when enabled, the Magpie gateway): 跟随系统代理 / 不使用 / 自定义.
 * Node's fetch ignores proxies, so requests to proxied origins go through npm undici's fetch with a ProxyAgent or
 * Socks5ProxyAgent from pi's node_modules; every other request keeps the original global fetch.
 */
import { execFile, execFileSync } from "node:child_process";
import { isIP } from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";
import { childEnv } from "./child-env.ts";

export type ProxyMode = "system" | "none" | "custom";
export type ProxySetting = {
  mode: ProxyMode;
  /** http://, https:// or socks5:// URL; used only in custom mode. */
  url: string;
  /** Also route the Magpie gateway through the proxy (off by default because it is usually on loopback). */
  magpie: boolean;
};
export type SystemProxy = {
  source: "registry" | "env" | "none";
  /** Per-scheme proxy URLs; `all` applies when no scheme-specific entry exists. */
  http: string | null;
  https: string | null;
  socks: string | null;
  /** Hosts that bypass the proxy (Windows ProxyOverride or NO_PROXY); "<local>" means dotless names. */
  bypass: string[];
  /** Raw server text for display. */
  server: string;
};

export const DEFAULT_PROXY: ProxySetting = { mode: "system", url: "", magpie: false };
const NO_SYSTEM: SystemProxy = { source: "none", http: null, https: null, socks: null, bypass: [], server: "" };
const REG_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const SYSTEM_TTL_MS = 30_000;

/** Validate a proxy setting from the UI or providers.json; throws a Chinese message. */
export function validateProxySetting(input: unknown): ProxySetting {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("代理设置必须是对象");
  const value = input as Record<string, unknown>;
  for (const key of Object.keys(value)) if (!["mode", "url", "magpie"].includes(key)) throw new Error(`代理设置里有未知字段：${key.slice(0, 40)}`);
  const mode = value.mode;
  if (mode !== "system" && mode !== "none" && mode !== "custom") throw new Error("代理模式只能是 跟随系统、不使用 或 自定义");
  if (value.magpie !== undefined && typeof value.magpie !== "boolean") throw new Error("magpie 必须是布尔值");
  if (value.url !== undefined && typeof value.url !== "string") throw new Error("代理地址必须是字符串");
  const raw = typeof value.url === "string" ? value.url.trim() : "";
  const url = raw ? proxyUrl(raw) : "";
  if (mode === "custom" && !url) throw new Error("自定义代理需要填写地址，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080");
  return { mode, url, magpie: value.magpie === true };
}

/** Check and canonicalize one proxy URL. */
export function proxyUrl(raw: string): string {
  if (raw.length > 500 || /[\s\0]/.test(raw)) throw new Error("代理地址不能包含空白字符，且不超过 500 个字符");
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("代理地址不是合法的网址，例如 http://127.0.0.1:7890"); }
  if (!["http:", "https:", "socks5:", "socks:"].includes(url.protocol)) throw new Error("代理只支持 http://、https:// 或 socks5://");
  if (!url.hostname) throw new Error("代理地址缺少主机名");
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) throw new Error("代理地址只写到端口，不要带路径或参数");
  const protocol = url.protocol === "socks:" ? "socks5:" : url.protocol;
  const auth = url.username ? `${url.username}${url.password ? `:${url.password}` : ""}@` : "";
  return `${protocol}//${auth}${url.host}`;
}

/** Hide the password of a proxy URL for display. */
export function maskProxyUrl(value: string): string {
  try {
    const url = new URL(value);
    if (!url.password) return value;
    return value.replace(`:${url.password}@`, ":***@");
  } catch { return value; }
}

/** Send only the proxy endpoints and bypass hosts to the settings page. */
export function systemProxyView(system: SystemProxy): SystemProxy {
  const endpoint = (raw: string | null) => {
    if (!raw) return null;
    try {
      const url = new URL(raw);
      if (url.host && ["http:", "https:", "socks:", "socks5:"].includes(url.protocol)) return `${url.protocol}//${url.host}`;
    } catch { /* Invalid URLs can still contain credentials. */ }
    return "***";
  };
  const http = endpoint(system.http), https = endpoint(system.https), socks = endpoint(system.socks);
  const server = [...new Set([https, http, socks].filter(Boolean))].join("; ");
  const bypass = system.bypass.map((entry) => /^[\w.*:[\]<>-]+(?:\/\d{1,3})?$/.test(entry) ? entry : "***");
  return { source: system.source, http, https, socks, bypass, server };
}

/** Parse Windows ProxyServer: "host:port" or "http=h:p;https=h:p;socks=h:p". */
export function parseWindowsProxyServer(server: string, override = ""): SystemProxy {
  const text = server.trim();
  if (!text) return NO_SYSTEM;
  const result: SystemProxy = { source: "registry", http: null, https: null, socks: null, bypass: splitList(override), server: text };
  const withScheme = (value: string, scheme: string) => /^[a-z0-9]+:\/\//i.test(value) ? value : `${scheme}://${value}`;
  if (!text.includes("=")) {
    const url = withScheme(text, "http");
    result.http = url; result.https = url;
    return result;
  }
  for (const part of text.split(";")) {
    const [key, value] = part.split("=").map((s) => s.trim());
    if (!key || !value) continue;
    const k = key.toLowerCase();
    if (k === "http") result.http = withScheme(value, "http");
    else if (k === "https") result.https = withScheme(value, "http");
    else if (k === "socks") result.socks = withScheme(value, "socks5");
  }
  return result;
}

function splitList(text: string): string[] {
  return text.split(/[;,]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/** Parse `reg query` output for the Internet Settings key. */
export function parseRegQuery(output: string): SystemProxy {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, "mi").exec(output)?.[1]?.trim() ?? "";
  const enabled = /^0x0*1$/i.test(value("ProxyEnable"));
  if (!enabled) return NO_SYSTEM;
  return parseWindowsProxyServer(value("ProxyServer"), value("ProxyOverride"));
}

/** Proxy settings from HTTPS_PROXY / HTTP_PROXY / ALL_PROXY and NO_PROXY. */
export function envProxy(env: NodeJS.ProcessEnv): SystemProxy {
  const get = (name: string) => (env[name] ?? env[name.toLowerCase()] ?? "").trim();
  const all = get("ALL_PROXY");
  const http = get("HTTP_PROXY") || all;
  const https = get("HTTPS_PROXY") || http;
  if (!http && !https) return NO_SYSTEM;
  const socks = /^socks/i.test(all) ? all : null;
  return { source: "env", http: http || null, https: https || null, socks, bypass: splitList(get("NO_PROXY")), server: https || http };
}

let systemCache: { at: number; value: SystemProxy } | null = null;
let refreshing = false;

/** Current system proxy: the Windows per-user registry (read-only) or proxy environment variables. Cached for 30 s. */
export function systemProxy(env: NodeJS.ProcessEnv = process.env): SystemProxy {
  const now = Date.now();
  if (systemCache && now - systemCache.at < SYSTEM_TTL_MS) return systemCache.value;
  if (process.platform !== "win32") {
    systemCache = { at: now, value: envProxy(env) };
    return systemCache.value;
  }
  if (systemCache) {
    // Stale: answer with the old value and refresh in the background so requests never wait on reg.exe.
    if (!refreshing) {
      refreshing = true;
      execFile("reg", ["query", REG_KEY], { windowsHide: true, timeout: 3000, env: childEnv(process.env) }, (error, stdout) => {
        refreshing = false;
        const fromEnv = envProxy(env);
        systemCache = { at: Date.now(), value: error ? fromEnv : pick(parseRegQuery(String(stdout)), fromEnv) };
      });
    }
    return systemCache.value;
  }
  let value: SystemProxy;
  try { value = pick(parseRegQuery(execFileSync("reg", ["query", REG_KEY], { windowsHide: true, timeout: 3000, encoding: "utf8", env: childEnv(process.env) })), envProxy(env)); }
  catch { value = envProxy(env); }
  systemCache = { at: now, value };
  return value;
}

function pick(registry: SystemProxy, env: SystemProxy): SystemProxy {
  return registry.source !== "none" ? registry : env;
}

/** Forget the cached system proxy (tests, settings change). */
export function resetSystemProxyCache(value?: SystemProxy): void {
  systemCache = value ? { at: Date.now(), value } : null;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  return isIP(host) === 4 && host.startsWith("127.");
}

/** True when `host` matches a ProxyOverride / NO_PROXY entry ("*.corp", ".corp", "10.*", "<local>", "*"). */
export function bypassed(hostname: string, list: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  for (const raw of list) {
    const entry = raw.replace(/:\d+$/, "");
    if (!entry) continue;
    if (entry === "*") return true;
    if (entry === "<local>") { if (!host.includes(".") && !isIP(host)) return true; continue; }
    if (entry.includes("*")) {
      const pattern = new RegExp(`^${entry.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
      if (pattern.test(host)) return true;
      continue;
    }
    const bare = entry.replace(/^\./, "");
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

/**
 * Proxy URL for one request, or null to connect directly. Loopback targets connect directly unless `allowLoopback`
 * (the user asked to proxy the Magpie gateway).
 */
export function proxyForTarget(target: string, setting: ProxySetting, system: SystemProxy, allowLoopback = false): string | null {
  let url: URL;
  try { url = new URL(target); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!allowLoopback && isLoopbackHost(url.hostname)) return null;
  if (setting.mode === "none") return null;
  if (setting.mode === "custom") return setting.url || null;
  if (system.source === "none" || bypassed(url.hostname, system.bypass)) return null;
  return (url.protocol === "https:" ? system.https : system.http) ?? system.socks ?? null;
}

type Undici = {
  fetch: typeof fetch;
  ProxyAgent: new (options: { uri: string }) => object;
  Socks5ProxyAgent: new (url: string) => object;
};
let undici: Promise<Undici | null> | null = null;

/** npm undici from pi's dependencies, or null when it cannot be loaded. */
export function loadUndici(): Promise<Undici | null> {
  undici ??= (async () => {
    const candidates = [new URL("../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/undici/index.js", import.meta.url).href, "undici"];
    for (const specifier of candidates) {
      try {
        const mod = await import(specifier);
        const lib = (mod.default ?? mod) as Partial<Undici>;
        if (typeof lib.fetch === "function" && typeof lib.ProxyAgent === "function") return lib as Undici;
      } catch { /* try the next location */ }
    }
    return null;
  })();
  return undici;
}

const agents = new Map<string, object>();

/** A fetch that sends this request through `proxy`; rejects with a clear message when undici is unavailable. */
export async function fetchViaProxy(proxy: string, input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const lib = await loadUndici();
  if (!lib) throw Object.assign(new Error("代理不可用：找不到 undici 模块"), { code: "PROXY_UNAVAILABLE" });
  let agent = agents.get(proxy);
  if (!agent) {
    agent = proxy.startsWith("socks") ? new lib.Socks5ProxyAgent(proxy) : new lib.ProxyAgent({ uri: proxy });
    agents.set(proxy, agent);
  }
  try {
    // Keep the proxy dispatcher paired with its own undici fetch implementation.
    if (input instanceof Request) {
      const req = new Request(input, init);
      return await lib.fetch(req.url, {
        method: req.method, headers: Array.from(req.headers.entries()), body: req.body, signal: req.signal,
        redirect: req.redirect, credentials: req.credentials, cache: req.cache, integrity: req.integrity,
        mode: req.mode, referrer: req.referrer, referrerPolicy: req.referrerPolicy, keepalive: req.keepalive,
        duplex: 'half', dispatcher: agent,
      } as RequestInit);
    }
    return await lib.fetch(input, { ...(init ?? {}), dispatcher: agent } as RequestInit);
  } catch (error) {
    throw markProxied(error, proxy);
  }
}

/** Tag an error so the classifier can tell a proxy failure from a target failure. */
function markProxied(error: unknown, proxy: string): unknown {
  if (error && typeof error === "object") Object.assign(error, { proxied: maskProxyUrl(proxy) });
  return error;
}

export type ProxyResolver = (url: string) => string | null;

const automationOrigin = new AsyncLocalStorage<string>();

export function loopbackModelOrigin(baseUrl: string): string | null {
  const url = new URL(baseUrl);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !isIP(host) || !isLoopbackHost(host)) return null;
  return url.origin;
}

export function withAutomationModelOrigin<T>(origin: string, request: () => T): T {
  if (!installed || loopbackModelOrigin(origin) !== origin) throw new Error('Automation requires a direct loopback provider');
  return automationOrigin.run(origin, request);
}

let installed: { original: typeof fetch; resolve: ProxyResolver; gate?:()=>void } | null = null;

/**
 * Route the process-wide fetch: requests whose URL `resolve` maps to a proxy go through it, everything else uses the
 * original fetch unchanged. pi's provider SDKs call globalThis.fetch, so this covers chat requests too.
 */
export function installFetchRouter(resolve: ProxyResolver, gate?:()=>void): () => void {
  if (installed) { installed.resolve = resolve; installed.gate ??= gate; return uninstallFetchRouter; }
  const original = globalThis.fetch;
  installed = { original, resolve, gate };
  const routed = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const state = installed;
    try {state?.gate?.();} catch(error) {return Promise.reject(error);}
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const restrictedOrigin = automationOrigin.getStore();
    if (restrictedOrigin) {
      if (!state || new URL(url).origin !== restrictedOrigin) return Promise.reject(new Error('Automation model destination changed'));
      return state.original(input, { ...init, redirect: 'error' });
    }
    if (!state) return original(input, init);
    const proxy = url ? state.resolve(url) : null;
    return proxy ? fetchViaProxy(proxy, input, init) : state.original(input, init);
  };
  globalThis.fetch = routed as typeof fetch;
  return uninstallFetchRouter;
}

export function uninstallFetchRouter(): void {
  if (!installed) return;
  globalThis.fetch = installed.original;
  installed = null;
}
