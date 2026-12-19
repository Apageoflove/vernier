/**
 * Provider drafts: connection test with classified errors, model list fetch, merge with the saved selection and
 * per-field provenance (自动 / 手动 / 未知). Secrets never appear in results: details are scrubbed of the key and
 * header values before they leave this module.
 */
import { lookupModelMeta, metaFromRecord, META_FIELDS, type MetaField, type ModelMeta } from "./model-meta.ts";
import { normalizeBaseUrl, withoutV1, withV1, type NormalizedUrl } from "./provider-url.ts";
import type { CustomProvider } from "./types.ts";

export type ErrorKind = "dns" | "refused" | "tls" | "timeout" | "auth" | "not-found" | "rate-limit" | "server" | "proxy" | "bad-response" | "http" | "network" | "config" | "no-tool-call";
export type ClassifiedError = { kind: ErrorKind; title: string; hint: string | null; status: number | null; detail: string };
export type CheckStep = { name: "models" | "chat"; url: string; ok: boolean; status: number | null; ms: number; count?: number; error?: ClassifiedError };
export type CheckResult = {
  ok: boolean;
  latencyMs: number | null;
  normalized: NormalizedUrl;
  steps: CheckStep[];
  models: string[];
  suggestion: { baseUrl: string; reason: string } | null;
  summary: string;
};
export type Provenance = "auto" | "user" | "unknown";
export type ProviderModel = CustomProvider["models"][number];
export type ResolvedModel = {
  id: string; label?: string; manual: boolean; selected: boolean; missing: boolean;
  contextWindow?: number; maxOutputTokens?: number; vision?: boolean; video?: boolean; toolCall?: boolean; reasoning?: boolean;
  sources: Record<MetaField, Provenance>;
  supportedReasoningLevels?: readonly string[]; reasoningSubset?: readonly string[]; reasoningOffMode?: ProviderModel['reasoningOffMode'];
};

export type CheckOptions = { fetcher?: typeof fetch; timeoutMs?: number; modelId?: string; signal?: AbortSignal };

const TIMEOUT_MS = 10_000;
const MAX_BODY = 5_000_000;
const MAX_MODELS = 2000;
const TLS_CODE = /^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|EPROTO$|ERR_OSSL)/;

/** Auth and extra headers for a provider request. */
export function requestHeaders(provider: Pick<CustomProvider, "api" | "apiKey" | "headers">, json = false): Record<string, string> {
  const anthropic = provider.api === "anthropic-messages";
  const auth: Record<string, string> = !provider.apiKey ? (anthropic ? { "anthropic-version": "2023-06-01" } : {})
    : anthropic ? { "x-api-key": provider.apiKey, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${provider.apiKey}` };
  return { accept: "application/json", ...(json ? { "content-type": "application/json" } : {}), ...auth, ...provider.headers };
}

/** Replace every secret in `text` with a mask. */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 4) out = out.split(secret).join("***");
  return out;
}

function errorChain(error: unknown): { codes: string[]; messages: string[]; name: string; proxied: string | null } {
  const codes: string[] = [];
  const messages: string[] = [];
  let name = "";
  let proxied: string | null = null;
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 6; depth++) {
    const e = current as { code?: unknown; message?: unknown; name?: unknown; cause?: unknown; proxied?: unknown; errors?: unknown };
    if (typeof e.code === "string") codes.push(e.code);
    if (typeof e.message === "string" && e.message) messages.push(e.message);
    if (!name && typeof e.name === "string") name = e.name;
    if (!proxied && typeof e.proxied === "string") proxied = e.proxied;
    if (Array.isArray(e.errors)) for (const inner of e.errors) if (inner && typeof (inner as { code?: unknown }).code === "string") codes.push((inner as { code: string }).code);
    current = e.cause;
  }
  if (typeof error === "string") messages.push(error);
  return { codes, messages, name, proxied };
}

/** Turn a failed request (thrown error or HTTP status) into a plain-language class with a fix hint. */
export function classifyFailure(input: { url: string; status?: number | null; error?: unknown; body?: string; hasVersion?: boolean; secrets?: readonly string[] }): ClassifiedError {
  const secrets = input.secrets ?? [];
  let host = "";
  try { host = new URL(input.url).host; } catch { /* keep empty */ }
  const clip = (text: string) => scrub(text.replace(/\s+/g, " ").trim(), secrets).slice(0, 240);
  const status = typeof input.status === "number" ? input.status : null;
  if (status !== null) {
    const detail = input.body ? clip(bodyMessage(input.body)) : `HTTP ${status}`;
    const result = (kind: ErrorKind, title: string, hint: string | null): ClassifiedError => ({ kind, title, hint, status, detail });
    if (status === 401 || status === 403) return result("auth", status === 401 ? "密钥不对或已失效（401）" : "没有权限（403）", "检查 API Key 是否填对、是否有这个模型的权限、账户是否欠费");
    if (status === 404 || status === 405) {
      const path = (() => { try { return new URL(input.url).pathname; } catch { return ""; } })();
      const hint = /\/v1\//i.test(path) ? "地址里已经有 /v1，如果服务不需要，试试去掉 /v1"
        : input.hasVersion === false ? "多数 OpenAI 兼容服务的地址以 /v1 结尾，试试在地址后加上 /v1" : "检查接口地址的路径是否和服务商文档一致";
      return result("not-found", `接口路径不存在（${status}）`, hint);
    }
    if (status === 407) return result("proxy", "代理要求认证（407）", "在代理地址里写上用户名和密码，例如 http://user:pass@host:port");
    if (status === 429) return result("rate-limit", "已连通，但被限流或额度不足（429）", "稍后再试，或检查账户余额和速率限制");
    if (status >= 500) return result("server", `服务端出错（${status}）`, status === 502 || status === 504 ? "服务暂时不可用，或网关/代理无法连到上游；稍后再试" : "服务商那边出错，稍后再试");
    if (status === 400 && /model/i.test(input.body ?? "")) return result("http", "请求被拒绝（400），可能是模型名不存在", "检查模型 ID 是否正确");
    return result("http", `请求失败（HTTP ${status}）`, null);
  }
  const { codes, messages, name, proxied } = errorChain(input.error);
  const message = clip(messages.filter((m) => m !== "fetch failed").join("；") || messages.join("；") || String(input.error ?? "未知错误"));
  const codeText = codes.length ? ` [${[...new Set(codes)].join(", ")}]` : "";
  const detail = `${message}${codeText}`.slice(0, 300);
  const result = (kind: ErrorKind, title: string, hint: string | null): ClassifiedError => ({ kind, title, hint, status: null, detail });
  const has = (...wanted: string[]) => codes.some((code) => wanted.includes(code));
  const proxyMessage = messages.some((m) => /proxy/i.test(m));
  if (has("PROXY_UNAVAILABLE")) return result("proxy", "代理不可用", "当前环境缺少代理模块，改用“不使用代理”或联系维护者");
  if (proxied && (proxyMessage || has("ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "UND_ERR_SOCKET", "UND_ERR_ABORTED", "UND_ERR_CONNECT_TIMEOUT"))) {
    return result("proxy", `通过代理 ${proxied} 连接失败`, "检查代理软件是否在运行、端口是否正确，或在设置里改成“不使用代理”");
  }
  if (proxyMessage) return result("proxy", "代理连接失败", "检查代理设置，或改成“不使用代理”");
  if (name === "TimeoutError" || name === "AbortError" || has("ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT")) {
    return result("timeout", `连接 ${host} 超时`, "检查网络或代理；国外服务通常需要代理");
  }
  if (has("ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NONAME", "EAI_NODATA")) return result("dns", `找不到主机 ${host}（DNS 解析失败）`, "检查地址拼写和网络连接");
  if (has("ECONNREFUSED")) return result("refused", `连接被拒绝：${host} 上没有服务在监听`, "确认服务已经启动，端口是否正确");
  if (codes.some((code) => TLS_CODE.test(code)) || messages.some((m) => /certificate|ssl|tls|wrong version number/i.test(m))) {
    return result("tls", `和 ${host} 的 TLS（https）握手失败`, "证书无效或协议不匹配；本机服务通常用 http:// 而不是 https://");
  }
  if (has("ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "EHOSTUNREACH", "ENETUNREACH")) return result("network", `和 ${host} 的连接中断`, "检查网络、防火墙或代理");
  return result("network", "连接失败", null);
}

function bodyMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    const error = parsed.error;
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") return (error as { message: string }).message;
    if (typeof parsed.message === "string") return parsed.message;
  } catch { /* plain text */ }
  return body.slice(0, 300);
}

type Fetched = { ok: true; status: number; ms: number; payload: unknown } | { ok: false; ms: number; status: number | null; error: ClassifiedError };

async function request(url: string, init: RequestInit, options: CheckOptions, secrets: readonly string[], hasVersion: boolean, expectJson = true): Promise<Fetched> {
  const fetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetcher(url, { ...init, redirect: "error", signal });
  } catch (error) {
    return { ok: false, ms: ms(), status: null, error: classifyFailure({ url, error, hasVersion, secrets }) };
  }
  let text = "";
  try { text = await response.text(); } catch (error) { return { ok: false, ms: ms(), status: response.status, error: classifyFailure({ url, error, hasVersion, secrets }) }; }
  if (!response.ok) return { ok: false, ms: ms(), status: response.status, error: classifyFailure({ url, status: response.status, body: text.slice(0, 2000), hasVersion, secrets }) };
  if (!expectJson) return { ok: true, status: response.status, ms: ms(), payload: null };
  if (text.length > MAX_BODY) return { ok: false, ms: ms(), status: response.status, error: { kind: "bad-response", title: "响应过大", hint: null, status: response.status, detail: `${text.length} 字符` } };
  try { return { ok: true, status: response.status, ms: ms(), payload: JSON.parse(text) }; }
  catch {
    return { ok: false, ms: ms(), status: response.status, error: { kind: "bad-response", title: "返回的不是 JSON", hint: hasVersion ? "这个地址可能是网页而不是接口" : "试试在地址后加上 /v1", status: response.status, detail: scrub(text.slice(0, 120).replace(/\s+/g, " "), secrets) } };
  }
}

/** Model records from OpenAI/Anthropic ({data:[…]}), Ollama ({models:[…]}) or a bare array. */
export function parseModelRecords(payload: unknown): Array<{ id: string; label?: string; meta: ModelMeta }> | null {
  const list = Array.isArray(payload) ? payload
    : isObject(payload) && Array.isArray(payload.data) ? payload.data
      : isObject(payload) && Array.isArray(payload.models) ? payload.models : null;
  if (!list) return null;
  const out: Array<{ id: string; label?: string; meta: ModelMeta }> = [];
  const seen = new Set<string>();
  for (const item of list) {
    const id = typeof item === "string" ? item : isObject(item) ? [item.id, item.name, item.model].find((v) => typeof v === "string") : undefined;
    if (typeof id !== "string" || !id.trim() || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id) || seen.has(id.trim())) continue;
    seen.add(id.trim());
    const label = isObject(item) ? [item.display_name, item.name].find((v) => typeof v === "string" && v !== id) : undefined;
    out.push({ id: id.trim(), ...(typeof label === "string" && label.trim() ? { label: label.trim().slice(0, 200) } : {}), meta: metaFromRecord(item) });
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

function secretsOf(provider: Pick<CustomProvider, "apiKey" | "headers">): string[] {
  return [provider.apiKey, ...Object.values(provider.headers ?? {})].filter((s) => typeof s === "string" && s.length >= 4);
}

function chatBody(api: CustomProvider["api"], model: string): string {
  if (api === "anthropic-messages") return JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] });
  if (api === "openai-responses") return JSON.stringify({ model, input: "ping", max_output_tokens: 16, store: false });
  return JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false });
}

/**
 * Test an unsaved provider: GET the model list, retrying with /v1 added or removed on 404, then fall back to a
 * one-token chat request when the list endpoint is missing and a model id is known.
 */
export async function checkProvider(provider: CustomProvider, options: CheckOptions = {}): Promise<CheckResult> {
  const normalized = normalizeBaseUrl(provider.baseUrl, provider.api);
  const steps: CheckStep[] = [];
  const done = (ok: boolean, models: string[], suggestion: CheckResult["suggestion"], summary: string): CheckResult => ({
    ok, latencyMs: steps.find((s) => s.ok)?.ms ?? null, normalized, steps, models, suggestion, summary,
  });
  if (normalized.error) return done(false, [], null, normalized.error);
  const secrets = secretsOf(provider);
  const headers = requestHeaders(provider);
  const first = await request(normalized.modelsUrl, { method: "GET", headers }, options, secrets, normalized.hasVersion);
  const modelsStep = (url: string, r: Fetched, count?: number): CheckStep => r.ok
    ? { name: "models", url, ok: true, status: r.status, ms: r.ms, ...(count !== undefined ? { count } : {}) }
    : { name: "models", url, ok: false, status: r.status, ms: r.ms, error: r.error };
  if (first.ok) {
    const records = parseModelRecords(first.payload);
    if (records) {
      steps.push(modelsStep(normalized.modelsUrl, first, records.length));
      return done(true, records.map((r) => r.id), null, `连接成功，${first.ms} ms，模型列表返回 ${records.length} 个模型`);
    }
    steps.push({ name: "models", url: normalized.modelsUrl, ok: false, status: first.status, ms: first.ms, error: { kind: "bad-response", title: "/models 返回的不是模型列表", hint: null, status: first.status, detail: "" } });
  } else steps.push(modelsStep(normalized.modelsUrl, first));

  let suggestion: CheckResult["suggestion"] = null;
  const failed = steps[0]!;
  const pathMiss = failed.error?.kind === "not-found" || failed.error?.kind === "bad-response";
  if (pathMiss && provider.api !== "anthropic-messages") {
    const alternative = normalized.hasVersion && /\/v1$/i.test(normalized.base) ? withoutV1(normalized.base) : !normalized.hasVersion ? withV1(normalized.base) : null;
    if (alternative) {
      const retryUrl = `${alternative}/models`;
      const retry = await request(retryUrl, { method: "GET", headers }, options, secrets, true);
      const records = retry.ok ? parseModelRecords(retry.payload) : null;
      if (records) {
        steps.push(modelsStep(retryUrl, retry, records.length));
        suggestion = { baseUrl: alternative, reason: alternative.length > normalized.base.length ? "加上 /v1 后可以连通" : "去掉 /v1 后可以连通" };
        return done(false, records.map((r) => r.id), suggestion, `当前地址不对，${suggestion.reason}：${alternative}`);
      }
    }
  }

  const modelId = options.modelId?.trim() || provider.models[0]?.id;
  const unsupportedList = pathMiss || failed.error?.kind === "http";
  if (unsupportedList && modelId) {
    const chat = await request(normalized.chatUrl, { method: "POST", headers: requestHeaders(provider, true), body: chatBody(provider.api, modelId) }, options, secrets, normalized.hasVersion, false);
    steps.push(chat.ok ? { name: "chat", url: normalized.chatUrl, ok: true, status: chat.status, ms: chat.ms } : { name: "chat", url: normalized.chatUrl, ok: false, status: chat.status, ms: chat.ms, error: chat.error });
    if (chat.ok) return done(true, [], null, `对话接口可用（${chat.ms} ms），但这个服务不提供模型列表，请手动添加模型`);
    return done(false, [], null, chat.error.title);
  }
  const error = failed.error!;
  return done(false, [], null, unsupportedList && !modelId ? `${error.title}。如果这个服务不提供模型列表，先手动添加一个模型再测试` : error.title);
}

/** Resolve one model's values and their provenance: user overrides, then provider-reported, then catalog. */
export function resolveModel(stored: ProviderModel | undefined, id: string, reported: ModelMeta | undefined, hint: { template?: string; baseUrl?: string }): Omit<ResolvedModel, "selected" | "missing"> {
  const catalog = lookupModelMeta(id, hint) ?? {};
  const sources = {} as Record<MetaField, Provenance>;
  const out: Omit<ResolvedModel, "selected" | "missing"> = { id, manual: stored?.manual === true, sources };
  if (stored?.label) out.label = stored.label;
  const levels=reported?.supportedReasoningLevels??stored?.supportedReasoningLevels;
  if(levels?.length)out.supportedReasoningLevels=levels;
  if(reported?.reasoningOffMode)out.reasoningOffMode=reported.reasoningOffMode;
  if (stored?.reasoningSubset) out.reasoningSubset = stored.reasoningSubset;
  if (stored?.reasoningOffMode) out.reasoningOffMode = stored.reasoningOffMode;
  const storedSources = stored?.sources ?? {};
  for (const field of META_FIELDS) {
    const storedValue = stored?.[field];
    // Values saved before provenance existed count as the user's choice so a refresh never overwrites them.
    const userSet = storedValue !== undefined && (storedSources[field] ?? "user") === "user";
    const value = userSet ? storedValue : reported?.[field] ?? catalog[field] ?? storedValue;
    if (value === undefined) { sources[field] = "unknown"; continue; }
    (out as Record<string, unknown>)[field] = value;
    sources[field] = userSet ? "user" : "auto";
  }
  return out;
}

/**
 * Merge a fetched list with the saved selection: fetched models come first (selected when saved), then saved models
 * the list no longer contains; manually added ones stay selected and are never dropped.
 */
export function mergeModelList(saved: readonly ProviderModel[], fetched: ReadonlyArray<{ id: string; label?: string; meta: ModelMeta }> | null, hint: { template?: string; baseUrl?: string }): ResolvedModel[] {
  const byId = new Map(saved.map((m) => [m.id, m]));
  const out: ResolvedModel[] = [];
  const seen = new Set<string>();
  for (const record of fetched ?? []) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    const stored = byId.get(record.id);
    const resolved = resolveModel(stored, record.id, record.meta, hint);
    if (!resolved.label && record.label) resolved.label = record.label;
    out.push({ ...resolved, selected: !!stored, missing: false });
  }
  for (const stored of saved) {
    if (seen.has(stored.id)) continue;
    seen.add(stored.id);
    out.push({ ...resolveModel(stored, stored.id, undefined, hint), selected: true, missing: fetched !== null && !stored.manual });
  }
  return out;
}

/** Fetch the model list for a draft and merge it with the saved selection. */
export async function fetchProviderModels(provider: CustomProvider, options: CheckOptions = {}): Promise<{ models: ResolvedModel[]; fetched: number; error: ClassifiedError | null; url: string }> {
  const normalized = normalizeBaseUrl(provider.baseUrl, provider.api);
  const hint = { template: provider.template, baseUrl: normalized.base || provider.baseUrl };
  if (normalized.error) return { models: mergeModelList(provider.models, null, hint), fetched: 0, error: { kind: "config", title: normalized.error, hint: null, status: null, detail: "" }, url: "" };
  const r = await request(normalized.modelsUrl, { method: "GET", headers: requestHeaders(provider) }, options, secretsOf(provider), normalized.hasVersion);
  const records = r.ok ? parseModelRecords(r.payload) : null;
  const error = r.ok ? (records ? null : { kind: "bad-response" as const, title: "/models 返回的不是模型列表", hint: null, status: r.status, detail: "" }) : r.error;
  return { models: mergeModelList(provider.models, records, hint), fetched: records?.length ?? 0, error, url: normalized.modelsUrl };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
