/** Model catalog for chat v2: Magpie gateway models plus user-defined providers, registered into pi on demand. */
import { createHash, randomUUID } from "node:crypto";
import { magpieSelection, tiers, type BillingTier } from './magpie-auto.ts';
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ModelRuntime } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { lookupModelMeta } from "./model-meta.ts";
import { describeModelReasoning, isReasoningOffMode, piThinkingLevels, supportedReasoningRungs } from './model-reasoning.ts';
import {metaFromRecord} from "./model-meta.ts";
import { THINKING_LEVELS } from './types.ts';
import { MAGPIE_API_ORDER as API_ORDER, preferredMagpieEndpoint } from '../provider/magpie-endpoints.ts';
import { installProviderHistory } from '../pi/provider-history.ts';
import { checkProvider, fetchProviderModels, mergeModelList, type CheckResult, type ClassifiedError, type ResolvedModel } from "./provider-check.ts";
import { getProviderTemplate, PROVIDER_TEMPLATES } from "./provider-templates.ts";
import { normalizeBaseUrl } from "./provider-url.ts";
import { directId, endpointDigest, wireIdentity } from './direct-route.ts';
import { relayOrder, serviceIdentifier, type RelayTarget } from './relay-policy.ts';
import { diagnoseProvider, type DiagnoseResult } from "./provider-diagnose.ts";
import { DEFAULT_PROXY, fetchViaProxy, isLoopbackHost, maskProxyUrl, proxyForTarget, systemProxy, systemProxyView, validateProxySetting, type ProxySetting, type SystemProxy } from "./proxy.ts";
import type { CustomProvider, EventBus, ModelCatalog, ModelInfo, ProviderTemplateId } from "./types.ts";

type ServiceKey={gateway:string;id:string;digest:string};
export type ServiceAttestation=ServiceKey&{served:string;revision:string;issued:number;until:number};

export type CreateModelCatalogOptions = {
  checkedMagpie?: boolean;
  /** Ignore gateway discovery and its cache in a direct-only installation. */
  directOnly?:boolean;
  /** Independent host lookup only. If configured, revocation also overrides a previously named row. */
  attestation?:(key:Readonly<ServiceKey>)=>ServiceAttestation|undefined;
  /** Trusted host boundary for catalog probes and every registered provider. */
  gate?: ReturnType<typeof import('./host-boundary.ts').endpointGate>;
  /** Non-secret policy supplied by the desktop bootstrap, never a project file. */
  relayPolicy?: string;
  /** Runtime directory; files live under <runtime>/chat/. */
  runtime: string;
  bus: EventBus;
  fetcher?: typeof fetch;
  /** Gateway origin, with or without /v1. Defaults to HARNESS_MAGPIE_URL or http://127.0.0.1:3425. */
  magpieBaseUrl?: string;
  refreshMs?: number;
};

/** The contract plus diagnostics the HTTP layer may show. */
export type ChatModelCatalog = ModelCatalog & {
  prepareDirect(ids:readonly string[]):Promise<void>;
  /** Last Magpie refresh error (already free of secrets), or null after a good refresh. */
  lastError(): string | null;
  /** Gateway origin and refresh timestamps (ISO) for the health check; never triggers a request. */
  magpieStatus(): { directOnly?:boolean; gateway: string; lastAttemptAt: string | null; lastSuccessAt: string | null; lastError: string | null };
  /** Provider drafts and proxy settings for the settings page; see ProviderTools. */
  tools: ProviderTools;
};

/** Settings-page operations on unsaved provider drafts plus the outbound proxy setting. */
export type ProviderTools = {
  /** Test a draft (masked keys resolve to the saved provider with the same id, API and base URL). Never writes providers.json. */
  check(draft: unknown, modelId?: string): Promise<CheckResult>;
  /** Saved selection resolved with provenance; with fetch, merged with a fresh /models list. */
  models(draft: unknown, fetch: boolean): Promise<{ models: ResolvedModel[]; fetched: number; error: ClassifiedError | null; url: string }>;
  proxy(): { setting: ProxySetting; system: SystemProxy };
  setProxy(input: unknown): Promise<{ setting: ProxySetting; system: SystemProxy }>;
  /** Proxy URL for an outbound request, or null for a direct connection (used by the global fetch router). */
  proxyFor(url: string): string | null;
  /**
   * Staged conversation check (catalog, first text, tool call, tool result) through pi's real adapter. Billable:
   * the HTTP route requires an explicit confirmation before calling this.
   */
  diagnose(draft: unknown, modelId: string, signal?: AbortSignal): Promise<DiagnoseResult>;
};

type Api = ModelInfo["api"];

/**
 * Only a preference among the models the gateway actually lists; when absent the first tool-capable model is used.
 * HARNESS_DEFAULT_MODEL lets the operator change it without a code edit.
 */
const DEFAULT_MODEL_ID = process.env.HARNESS_DEFAULT_MODEL?.trim();
const DEFAULT_GATEWAY = "http://127.0.0.1:3425";
const DEFAULT_CONTEXT = 128_000;
/** Custom models with no known context window are sized conservatively so the usage bar never overstates headroom. */
const UNKNOWN_CONTEXT = 32_000;
const DEFAULT_MAX_OUTPUT = 16_384;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_BODY_CHARS = 5_000_000;
const VISION_ID = /vision|(^|[-_/.])vl([-_/.]|$)|\dv([-_.]|$)/i;
const PROVIDER_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const TEMPLATE_IDS = new Set<string>(PROVIDER_TEMPLATES.map((template) => template.id));

/** Mask a secret for display: "sk-…abcd"; short keys reveal no characters. */
export function maskKey(key: string): string {
  if (!key) return "";
  const prefix = /^[A-Za-z]{2,5}-/.exec(key)?.[0] ?? "";
  if (key.length - prefix.length < 8) return `${prefix}…`;
  return `${prefix}…${key.slice(-4)}`;
}

/** True for values produced by maskKey, which must never be stored as a real key. */
export function isMaskedKey(value: string): boolean {
  return value.includes("…");
}

/** Map a Magpie /v1/models payload, skipping records that are malformed or unusable for chat. */
export function parseMagpieCatalog(payload: unknown): { models: ModelInfo[]; skipped: number } {
  if (!isObject(payload) || !Array.isArray(payload.data)) throw new Error("Magpie 模型目录缺少 data 数组");
  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const record of payload.data) {
    const model = mapMagpieRecord(record);
    if (!model || seen.has(model.id)) { skipped += 1; continue; }
    seen.add(model.id);
    models.push(model);
  }
  return { models, skipped };
}

function mapMagpieRecord(record: unknown): ModelInfo | null {
  if (!isObject(record) || typeof record.id !== "string" || !record.id || record.id.length > 200 || hasControl(record.id)) return null;
  const api = magpieApi(record.native_endpoints);
  if (!api) return null;
  const modalities = isObject(record.modalities) ? record.modalities : {};
  const output = stringList(modalities.output);
  if (output === null || (output.length > 0 && !output.includes("text"))) return null;
  const input = [
    ...(stringList(modalities.input) ?? []),
    ...(stringList(record.input_modalities) ?? []),
    ...(isObject(record.architecture) ? stringList(record.architecture.input_modalities) ?? [] : []),
  ];
  const hasModalityInfo = input.length > 0;
  const toolCall = optionalBoolean(record.tool_call);
  const reasoning = optionalBoolean(record.reasoning) === true;
  // Levels on a model that does not reason are a contradiction in the record and are dropped rather than trusted.
  const supportedReasoningLevels = reasoning ? parseReasoningLevels(record.supported_reasoning_levels) : undefined;
  return {
    id: record.id,
    label: record.id,
    source: "magpie",
    providerId: "magpie",
    api,
    // Gateway-routed records often omit tool_call; Magpie only lists chat routes, so absence means "assume yes".
    toolCall: toolCall ?? true,
    reasoning,
    // Kept verbatim so model-reasoning.ts can tell a supported rung from an upgrade. Absent, not `undefined`,
    // when nothing is reported, so a record's shape does not change just because the field was introduced.
    ...(supportedReasoningLevels ? { supportedReasoningLevels } : {}),
    ...(reasoning && record.can_disable_reasoning === false ? { reasoningOffMode: 'unsupported' as const }
      : reasoning && isReasoningOffMode(record.reasoning_off_mode) ? { reasoningOffMode: record.reasoning_off_mode } : {}),
    vision: hasModalityInfo ? input.includes("image") : VISION_ID.test(record.id),
    video: hasModalityInfo ? input.includes("video") : false,
    contextWindow: positiveInt(record.context_window) ?? positiveInt(record.context_length) ?? DEFAULT_CONTEXT,
    maxOutputTokens: positiveInt(record.max_output_tokens) ?? DEFAULT_MAX_OUTPUT,
    pricing: parsePricing(record.pricing),
  };
}

/** Records without native_endpoints are gateway-routed (auto/*) and accept chat completions. */
function magpieApi(value: unknown): Api | null {
  if (value === undefined || value === null) return "openai-completions";
  if (!Array.isArray(value)) return null;
  if (value.length === 0) return "openai-completions";
  return preferredMagpieEndpoint(value) ?? null;
}

/**
 * Magpie's `supported_reasoning_levels`, as `[{ effort: "medium" }, ...]` (the live shape on all 103 records
 * on 2026-12-08) or as a plain string array. Values are lower-cased, trimmed and de-duplicated in reported
 * order; they are NOT filtered to the UI's four rungs, because the point is to know that a route has `max`
 * but no `low`. Returns undefined when nothing usable is reported, so the field is simply absent.
 */
function parseReasoningLevels(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const levels: string[] = [];
  for (const entry of value) {
    const raw = typeof entry === "string" ? entry : isObject(entry) && typeof entry.effort === "string" ? entry.effort : null;
    const level = raw?.trim().toLowerCase();
    if (level && !levels.includes(level)) levels.push(level);
  }
  return levels.length ? levels : undefined;
}

function parsePricing(value: unknown): ModelInfo["pricing"] {
  if (!isObject(value)) return null;
  const prompt = price(value.prompt);
  const completion = price(value.completion);
  if (prompt === null || completion === null) return null;
  const rates: NonNullable<ModelInfo["pricing"]> = { prompt, completion };
  for (const [field, key] of [['input_cache_read','cacheRead'], ['input_cache_write','cacheWrite'],
    ['internal_reasoning','reasoning']] as const) {
    const amount = price(value[field]);
    if (amount !== null) rates[key] = amount;
  }
  return rates;
}

function price(value: unknown): number | null {
  const amount = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

/** Validate and normalize a provider before it is stored; throws a Chinese message on bad input. */
export function validateProvider(input: unknown, options: { draft?: boolean } = {}): CustomProvider {
  if (!isObject(input)) throw new Error("供应商配置必须是对象");
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!PROVIDER_ID.test(id)) throw new Error("供应商 ID 只能用小写字母、数字和连字符，长度 1–40，且不能以连字符开头或结尾");
  const template = typeof input.template === "string" && TEMPLATE_IDS.has(input.template) ? input.template as ProviderTemplateId : null;
  if (!template) throw new Error("未知的供应商模板");
  const api = typeof input.api === "string" && (API_ORDER as readonly string[]).includes(input.api) ? input.api as Api : null;
  if (!api) throw new Error("接口类型必须是 openai-completions、openai-responses 或 anthropic-messages");
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : id;
  if (name.length > 80 || hasControl(name)) throw new Error("供应商名称不能超过 80 个字符");
  const baseUrl = validateBaseUrl(input.baseUrl, api);
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (input.apiKey !== undefined && typeof input.apiKey !== "string") throw new Error("API Key 必须是字符串");
  if (apiKey.length > 4096 || /\s/.test(apiKey) || hasControl(apiKey)) throw new Error("API Key 格式不正确（不能包含空白或控制字符）");
  if (isMaskedKey(apiKey)) throw new Error("API Key 是打码后的值，请重新填写完整密钥");
  if (!options.draft && !apiKey && getProviderTemplate(template)?.requiresKey && !isLocalHost(new URL(baseUrl).hostname)) {
    throw new Error("这个供应商需要填写 API Key");
  }
  const headers = validateHeaders(input.headers);
  const models = validateModels(input.models);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("enabled 必须是布尔值");
  if (input.nativeVideo !== undefined && typeof input.nativeVideo !== "boolean") throw new Error("nativeVideo 必须是布尔值");
  return { id, name, template, api, baseUrl, apiKey, headers, models, ...(input.nativeVideo === true && api === "openai-completions" ? { nativeVideo: true } : {}), enabled: input.enabled !== false };
}

/** Normalize (trailing slashes, pasted /chat/completions or /messages, Anthropic /v1) and check a base URL. */
function validateBaseUrl(value: unknown, api: Api): string {
  if (typeof value !== "string" || !value.trim() || value.length > 500) throw new Error("请填写 Base URL");
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("Base URL 不是合法地址"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Base URL 只支持 http 或 https");
  if (url.username || url.password) throw new Error("Base URL 不能包含用户名或密码");
  if (url.protocol === "http:" && !isLocalHost(url.hostname)) throw new Error("http 只允许本机或局域网地址，公网地址需要 https");
  const normalized = normalizeBaseUrl(value, api);
  if (normalized.error) throw new Error(normalized.error);
  return normalized.base;
}

/** Loopback, link-local, RFC 1918 and unique-local addresses, plus *.local/*.lan names. */
function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".lan")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return host === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host);
}

function validateHeaders(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw new Error("请求头必须是键值对象");
  const entries = Object.entries(value);
  if (entries.length > 32) throw new Error("请求头最多 32 个");
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of entries) {
    // Header values may carry secrets, so errors name the header only.
    if (!HEADER_NAME.test(name)) throw new Error(`请求头名称不合法：${name.slice(0, 40)}`);
    if (typeof headerValue !== "string") throw new Error(`请求头 ${name} 的值必须是字符串`);
    if (headerValue.length > 4096 || /[\r\n\0]/.test(headerValue)) throw new Error(`请求头 ${name} 的值包含换行或过长`);
    headers[name] = headerValue;
  }
  return headers;
}

function validateModels(value: unknown): CustomProvider["models"] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("模型列表必须是数组");
  if (value.length > 500) throw new Error("模型最多 500 个");
  const seen = new Set<string>();
  const models: CustomProvider["models"] = [];
  for (const entry of value) {
    const raw = typeof entry === "string" ? { id: entry } : entry;
    if (!isObject(raw) || typeof raw.id !== "string" || !raw.id.trim() || raw.id.trim().length > 200 || hasControl(raw.id)) {
      throw new Error("每个模型都要有 ID（不超过 200 个字符）");
    }
    const id = raw.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const model: CustomProvider["models"][number] = { id };
    if (typeof raw.label === "string" && raw.label.trim()) model.label = raw.label.trim().slice(0, 200);
    for (const field of ["contextWindow", "maxOutputTokens"] as const) {
      if (raw[field] === undefined || raw[field] === null) continue;
      const amount = positiveInt(raw[field]);
      if (amount === null) throw new Error(`模型 ${id} 的 ${field} 必须是正整数`);
      model[field] = amount;
    }
    for (const field of ["reasoning", "vision", "video", "toolCall"] as const) {
      if (raw[field] === undefined || raw[field] === null) continue;
      if (typeof raw[field] !== "boolean") throw new Error(`模型 ${id} 的 ${field} 必须是布尔值`);
      model[field] = raw[field];
    }
    if (raw.manual === true) model.manual = true;
    if (raw.autoBilling !== undefined) {
      if (!tiers.includes(raw.autoBilling as BillingTier) || !directId('custom:provider/'+id))
        throw new Error('Auto 计费类型或上游模型 ID 无效');
      model.autoBilling = raw.autoBilling as BillingTier;
    }
    if (Array.isArray(raw.supportedReasoningLevels)){
      const advertised=metaFromRecord({supported_reasoning_levels:raw.supportedReasoningLevels}).supportedReasoningLevels;
      if(advertised?.length)model.supportedReasoningLevels=advertised;
    }
    if (raw.reasoningSubset !== undefined) {
      if (!Array.isArray(raw.reasoningSubset) || raw.reasoningSubset.some(level => !THINKING_LEVELS.some(valid => valid === level))) {
        throw new Error(`模型 ${id} 的思考档位无效`);
      }
      model.reasoningSubset = [...new Set<string>(raw.reasoningSubset)];
    }
    if (raw.reasoningOffMode !== undefined) {
      if (!isReasoningOffMode(raw.reasoningOffMode)) throw new Error(`模型 ${id} 的关闭思考协议无效`);
      model.reasoningOffMode = raw.reasoningOffMode;
    }
    // Custom models have no advertised ladder. Reject impossible subsets before persisting the provider.
    if (model.reasoningOffMode === 'unsupported' && model.reasoningSubset && !supportedReasoningRungs(model.supportedReasoningLevels, model.reasoningSubset).length) {
      throw new Error(`模型 ${id} 要求开启思考，请选择可用的思考档位或更换模型`);
    }
    if (isObject(raw.sources)) {
      const sources: NonNullable<CustomProvider["models"][number]["sources"]> = {};
      for (const field of ["contextWindow", "maxOutputTokens", "vision", "video", "toolCall", "reasoning"] as const) {
        const source = raw.sources[field];
        if ((source === "auto" || source === "user") && model[field] !== undefined) sources[field] = source;
      }
      if (Object.keys(sources).length) model.sources = sources;
    }
    models.push(model);
  }
  return models;
}

/** Build catalog entries for one provider from its manual list or discovered ids. */
type FoundModel=Pick<CustomProvider['models'][number],'id'|'reasoning'|'supportedReasoningLevels'|'reasoningOffMode'>;
function customModels(provider: CustomProvider, discovered: readonly FoundModel[] | undefined): ModelInfo[] {
  const template = getProviderTemplate(provider.template);
  const source = provider.models.length > 0 ? provider.models : (discovered ?? []);
  return source.map((entry) => {
    const suggested = template?.suggestedModels.find((model) => model.id === entry.id);
    const manual = entry as CustomProvider["models"][number];
    const meta = lookupModelMeta(entry.id, { template: provider.template, baseUrl: provider.baseUrl }) ?? {};
    const contextWindow = manual.contextWindow ?? meta.contextWindow;
    return {
      id: `custom:${provider.id}/${entry.id}`,
      label: manual.label ?? entry.id,
      source: "custom" as const,
      providerId: provider.id,
      api: provider.api,
      toolCall: manual.toolCall ?? meta.toolCall ?? true,
      reasoning: manual.reasoning ?? meta.reasoning ?? suggested?.reasoning ?? false,
      ...(manual.supportedReasoningLevels ? {supportedReasoningLevels:manual.supportedReasoningLevels} : {}),
      ...(manual.reasoningSubset ? { reasoningSubset: manual.reasoningSubset } : {}),
      ...(manual.reasoningOffMode ? { reasoningOffMode: manual.reasoningOffMode }
        : provider.template === 'deepseek' ? { reasoningOffMode: provider.api === 'openai-responses' ? 'none' as const : 'disabled' as const } : {}),
      vision: manual.vision ?? meta.vision ?? suggested?.vision ?? false,
      video: manual.video ?? meta.video ?? false,
      ...(provider.nativeVideo && provider.api === "openai-completions" && (manual.video ?? meta.video) ? {
        nativeVideoScope: createHash("sha256").update(JSON.stringify([provider.id, provider.baseUrl, entry.id])).digest("hex"),
      } : {}),
      contextWindow: contextWindow ?? UNKNOWN_CONTEXT,
      contextWindowKnown: contextWindow !== undefined,
      maxOutputTokens: manual.maxOutputTokens ?? meta.maxOutputTokens ?? DEFAULT_MAX_OUTPUT,
      pricing: null,
    };
  });
}

/** Extract model ids from OpenAI ({data:[{id}]}), Anthropic ({data:[{id}]}) or Ollama-style ({models:[{name}]}) lists. */
function parseModelIds(payload: unknown): FoundModel[] {
  const list = Array.isArray(payload) ? payload
    : isObject(payload) && Array.isArray(payload.data) ? payload.data
      : isObject(payload) && Array.isArray(payload.models) ? payload.models : null;
  if (!list) throw new Error("/models 返回的不是模型列表");
  const ids = new Map<string,FoundModel>();
  for (const item of list) {
    const id = typeof item === "string" ? item
      : isObject(item) ? [item.id, item.name, item.model].find((value) => typeof value === "string") : undefined;
    if (typeof id === "string" && id.trim() && id.length <= 200 && !hasControl(id)) {
      // Cache only the ID and supported wire options, never the raw provider record.
      const {reasoning,supportedReasoningLevels,reasoningOffMode}=metaFromRecord(item);
      ids.set(id.trim(),{id:id.trim(),reasoning,supportedReasoningLevels,reasoningOffMode});
    }
    if (ids.size >= 500) break;
  }
  return [...ids.values()];
}

function discoveryRequest(provider: CustomProvider): { url: string; headers: Record<string, string> } {
  const anthropic = provider.api === "anthropic-messages";
  const url = anthropic ? `${stripV1(provider.baseUrl)}/v1/models` : `${provider.baseUrl}/models`;
  const auth: Record<string, string> = !provider.apiKey ? {}
    : anthropic ? { "x-api-key": provider.apiKey, "anthropic-version": "2023-06-01" }
      : { authorization: `Bearer ${provider.apiKey}` };
  return { url, headers: { accept: "application/json", ...auth, ...provider.headers } };
}

function stripV1(url: string): string {
  return url.replace(/\/v1$/, "");
}

/** pi resolves "$NAME" and a leading "!command" in config values; keep user secrets literal. */
function literalConfigValue(value: string): string {
  const escaped = value.replace(/\$/g, "$$$$");
  return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

/** Create the catalog; list() works immediately from the on-disk cache, start() begins refreshing. */
export function createModelCatalog(options: CreateModelCatalogOptions): ChatModelCatalog {
  const order = relayOrder(options.relayPolicy ?? (process.env.HARNESS_DESKTOP === '1' ? process.env.TRUTINA_RELAY_POLICY : undefined));
  const eligibility = new Map<string, RelayTarget & {digest:string}>();
  // Looked up per call so the proxy router installed on globalThis.fetch applies.
  const fetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const chatDir = join(options.runtime, "chat");
  const cachePath = join(chatDir, "models-cache.json");
  const providersPath = join(chatDir, "providers.json");
  const gateway = stripV1((options.magpieBaseUrl ?? process.env.HARNESS_MAGPIE_URL ?? DEFAULT_GATEWAY).trim().replace(/\/+$/, ""));
  const magpieKey = process.env.MAGPIE_API_KEY || "magpie";
  const selection=options.checkedMagpie ? magpieSelection(options.runtime,gateway) : undefined;
  const refreshMs = Math.max(1_000, options.refreshMs ?? 60_000);
  const registered = new WeakMap<object, Map<string, string>>();
  const writes = new Map<string, Promise<void>>();

  const cache = readCache(cachePath);
  const directOnly=options.directOnly===true;
  let magpie: ModelInfo[] = directOnly?[]:cache.magpie;
  const managedProviders=new Set<string>();
  const discoveredAt=new WeakMap<CustomProvider,number>();
  const generations=new WeakMap<CustomProvider,string>();
  let proxyGeneration=randomUUID();
  const discovered = new Map<string, FoundModel[]>(Object.entries(cache.discovered));
  let providers: CustomProvider[] = readProviders(providersPath);
  let proxySetting: ProxySetting = readProxy(providersPath);
  let models: ModelInfo[] = compose();
  let signature = JSON.stringify(models);
  let cacheSignature = cacheText();
  let lastError: string | null = null;
  let lastAttemptAt: string | null = null;
  let lastSuccessAt: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inflight: Promise<ModelInfo[]> | null = null;
  let initial: Promise<ModelInfo[]> | null = null;
  const shutdown = new AbortController();

  function compose(): ModelInfo[] {
    const custom = providers.filter((provider) => provider.enabled)
      .flatMap((provider) => customModels(provider, discovered.get(provider.id)));
    return [...magpie, ...custom].map(model => ({ ...model, reasoningSpec: describeModelReasoning(model) }));
  }

  /** Recompute the list and emit one models event only when something visible changed. */
  function update(): void {
    const next = compose();
    const nextSignature = JSON.stringify(next);
    if (nextSignature === signature) return;
    models = next;
    signature = nextSignature;
    options.bus.emit({ type: "models", models });
  }

  function cacheText(): string {
    return JSON.stringify({ version: 1, magpie:directOnly?cache.magpie:magpie, discovered: Object.fromEntries(discovered) });
  }

  async function persistCache(): Promise<void> {
    const text = cacheText();
    if (text === cacheSignature) return;
    cacheSignature = text;
    await queueWrite(cachePath, () => writeAtomic(cachePath, text)).catch(() => undefined);
  }

  function queueWrite(path: string, operation: () => Promise<void>): Promise<void> {
    const previous = writes.get(path) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    writes.set(path, next);
    return next;
  }

  async function fetchJson(url: string, headers: Record<string, string>): Promise<unknown> {
    options.gate?.('discovery');
    const response = await fetcher(url, { headers, redirect: "error", signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}`);
    }
    const text = await response.text();
    if (text.length > MAX_BODY_CHARS) throw new Error("响应过大");
    try { return JSON.parse(text); } catch { throw new Error("响应不是 JSON"); }
  }

  async function discover(provider: CustomProvider): Promise<FoundModel[]> {
    const request = discoveryRequest(provider);
    // Keep the last fresh snapshot during refresh, invalidate immediately on failure.
    let items:FoundModel[];
    try{items=parseModelIds(await fetchJson(request.url,request.headers));}
    catch(error){discoveredAt.delete(provider);throw error;}
    if(shutdown.signal.aborted||!providers.includes(provider))throw Error('供应商配置已变化');
    discoveredAt.set(provider,Date.now());
    return items;
  }

  async function refreshMagpie(): Promise<void> {
    if(directOnly)return;
    lastAttemptAt = new Date().toISOString();
    eligibility.clear();
    try {
      const payload = await fetchJson(`${gateway}/v1/models`, { accept: "application/json" });
      const parsed = parseMagpieCatalog(payload);
      if (parsed.models.length === 0) throw new Error("Magpie 没有返回可用的对话模型");
      // Preserve only explicitly advertised properties. Never infer identity from a group label,
      // or use the chat picker's optimistic context, tools and vision defaults as transfer evidence.
      if (isObject(payload) && Array.isArray(payload.data)) {
        for (const id of order) {
          const rows = payload.data.filter(row => isObject(row) && row.id === id);
          const model = parsed.models.find(item => item.id === id);
          const row: unknown = rows[0];
          if (rows.length !== 1 || !model || !isObject(row)) continue;
          const input = isObject(row.modalities) ? stringList(row.modalities.input) : null;
          eligibility.set(id, {
            digest:createHash('sha256').update(JSON.stringify(row)).digest('hex'),
            id, served: typeof row.model === 'string' && row.model !== id ? row.model : undefined,
            trusted: isLoopbackHost(new URL(gateway).hostname) && order.includes(id),
            api: model.api, price: model.pricing, tools: row.tool_call === true,
            image: input?.includes('image') === true, context: positiveInt(row.context_window) ?? positiveInt(row.context_length) ?? undefined,
            output: positiveInt(row.max_output_tokens) ?? undefined,
          });
        }
      }
      magpie = parsed.models;
      lastError = null;
      lastSuccessAt = new Date().toISOString();
    } catch (error) {
      eligibility.clear();
      lastError = `Magpie 模型目录刷新失败：${describeError(error, [])}`;
    }
  }

  async function refreshDiscovered(rediscover: boolean, managedOnly=false): Promise<void> {
    await Promise.all(providers.filter((provider) => provider.enabled && provider.models.length === 0)
      .filter(provider=>managedOnly?managedProviders.has(provider.id):
        rediscover||!discovered.has(provider.id)||managedProviders.has(provider.id))
      .map(async (provider) => {
        try { discovered.set(provider.id, await discover(provider)); } catch { /* keep the last discovered list */ }
      }));
  }

  async function runRefresh(rediscover: boolean): Promise<ModelInfo[]> {
    await Promise.all([refreshMagpie(), refreshDiscovered(rediscover)]);
    if (shutdown.signal.aborted) return models;
    update();
    await persistCache();
    return models;
  }

  function refreshOnce(rediscover: boolean): Promise<ModelInfo[]> {
    if (shutdown.signal.aborted) return Promise.resolve(models);
    if (inflight) return rediscover ? inflight.then(() => refreshOnce(true)) : inflight;
    inflight = runRefresh(rediscover).finally(() => { inflight = null; });
    return inflight;
  }

  async function writeProviders(next: CustomProvider[], proxy: ProxySetting): Promise<void> {
    await writeAtomic(providersPath, `${JSON.stringify({ version: 1, providers: next, proxy }, null, 2)}\n`);
    if(proxySetting!==proxy)proxyGeneration=randomUUID();
    providers = next;
    proxySetting = proxy;
  }

  function provider(id: string): CustomProvider {
    const found = providers.find((entry) => entry.id === id);
    if (!found) throw new Error(`找不到供应商：${id}`);
    return found;
  }

  /** Build the pi provider registration that serves this catalog id. */
  function registration(id: string): { providerKey: string; modelId: string; config: Parameters<ModelRuntime["registerProvider"]>[1] } {
    const info = models.find((model) => model.id === id);
    if (!info) throw new Error(`模型不在当前目录中：${id}`);
    const toPi = (model: ModelInfo, modelId: string, baseUrl: string) => ({
      id: modelId, name: model.label, api: model.api,
      ...(model.api === "anthropic-messages" ? { baseUrl: stripV1(baseUrl) } : {}),
      input: model.vision ? ["text", "image"] as ("text" | "image")[] : ["text"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: model.reasoning, contextWindow: model.contextWindow, maxTokens: model.maxOutputTokens,
      thinkingLevelMap: piThinkingLevels(model),
    });
    if (info.source === "magpie") {
      const baseUrl = `${gateway}/v1`;
      return {
        providerKey: "magpie", modelId: info.id,
        config: {
          // Each model carries its own api; a fixed provider default keeps the registration identical across ids.
          name: "Magpie", baseUrl, apiKey: literalConfigValue(magpieKey), authHeader: true, api: "openai-completions",
          models: magpie.map((model) => toPi(model, model.id, baseUrl)),
        },
      };
    }
    const owner = provider(info.providerId);
    const prefix = `custom:${owner.id}/`;
    const baseUrl = owner.api === "anthropic-messages" ? stripV1(owner.baseUrl) : owner.baseUrl;
    const own = models.filter((model) => model.source === "custom" && model.providerId === owner.id);
    return {
      providerKey: `custom-${owner.id}`, modelId: info.id.slice(prefix.length),
      config: {
        name: owner.name, baseUrl, api: owner.api,
        // Local servers such as Ollama accept any key, but pi requires one when models are defined.
        apiKey: literalConfigValue(owner.apiKey || "none"),
        authHeader: owner.api !== "anthropic-messages",
        headers: Object.fromEntries(Object.entries(owner.headers).map(([name, value]) => [name, literalConfigValue(value)])),
        models: own.map((model) => toPi(model, model.id.slice(prefix.length), baseUrl)),
      },
    };
  }

  // One origin may host multiple tenants. A masked value cannot authorize a new path or protocol.
  function savedKey(existing:CustomProvider|undefined,input:Record<string,unknown>) {
    if(!existing||existing.api!==input.api||maskKey(existing.apiKey)!==input.apiKey||
        existing.baseUrl!==validateBaseUrl(input.baseUrl,existing.api))
      throw new Error("API Key 是打码后的值，请重新填写完整密钥");
    return existing.apiKey;
  }

  function draft(input: unknown): CustomProvider {
    if (!isObject(input)) throw new Error("供应商配置必须是对象");
    const existing = providers.find((entry) => entry.id === input.id);
    let candidate: Record<string, unknown> = { ...input, id: typeof input.id === "string" && input.id ? input.id : "draft" };
    if (typeof input.apiKey === "string" && isMaskedKey(input.apiKey)) {
      candidate = { ...candidate, apiKey:savedKey(existing,input) };
    }
    return validateProvider(candidate, { draft: true });
  }

  /** Proxy for a request to an unsaved or saved provider; loopback stays direct unless it is the gateway and the user opted in. */
  function routeFor(url: string): string | null {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return null; }
    if (parsed.origin.toLowerCase() === originOf(gateway)) return proxySetting.magpie ? proxyForTarget(url, proxySetting, systemProxy(), true) : null;
    if (isLoopbackHost(parsed.hostname)) return null;
    return proxyForTarget(url, proxySetting, systemProxy());
  }
  /** Settings-page requests go to drafts whose origin the global router does not know yet, so route them here. */
  const draftFetch = ((input: string | URL | Request, init?: RequestInit) => {
    options.gate?.('diagnose');
    // A Request carries its own body and headers, which fetchViaProxy(url, init) would drop; the router handles those.
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : null;
    const proxy = url ? routeFor(url) : null;
    return proxy && url ? fetchViaProxy(proxy, url, init) : fetcher(input, init);
  }) as typeof fetch;

  const tools: ProviderTools = {
    check: async (input, modelId) => checkProvider(draft(input), { fetcher: draftFetch, ...(modelId ? { modelId } : {}) }),
    diagnose: async (input, modelId, signal) => diagnoseProvider(draft(input), modelId, {
      fetch: draftFetch, route: (url) => { const p = routeFor(url); return p ? `代理 ${maskProxyUrl(p)}` : "直连"; }, ...(signal ? { signal } : {}),
    }),
    async models(input, fetchList) {
      const provider = draft(input);
      if (fetchList) return fetchProviderModels(provider, { fetcher: draftFetch });
      return { models: mergeModelList(provider.models, null, { template: provider.template, baseUrl: provider.baseUrl }), fetched: 0, error: null, url: "" };
    },
    proxy: () => ({ setting: { ...proxySetting, url: maskProxyUrl(proxySetting.url) }, system: systemProxyView(systemProxy()) }),
    async setProxy(input) {
      await queueWrite(providersPath, async () => {
        const raw = isObject(input) && typeof input.url === "string" && input.url.includes(":***@") ? { ...input, url: proxySetting.url } : input;
        await writeProviders(providers, validateProxySetting(raw));
      });
      return tools.proxy();
    },
    proxyFor(url) {
      let origin: string;
      let host: string;
      try { const parsed = new URL(url); origin = parsed.origin.toLowerCase(); host = parsed.hostname; } catch { return null; }
      if (origin === originOf(gateway)) return proxySetting.magpie ? proxyForTarget(url, proxySetting, systemProxy(), true) : null;
      const custom = providers.some((entry) => entry.enabled && originOf(entry.baseUrl) === origin);
      if (!custom || isLoopbackHost(host)) return null;
      return proxyForTarget(url, proxySetting, systemProxy());
    },
  };

  function directKey(id:string){
      if(shutdown.signal.aborted||!directId(id))return;
      const rows=models.filter(m=>m.id===id);
      const m=rows[0];
      if(rows.length!==1||!m||m.source!=='custom'||!id.startsWith('custom:'+m.providerId+'/'))return;
      const owners=providers.filter(p=>p.id===m.providerId&&p.enabled);
      const owner=owners[0];
      if(owners.length!==1||!owner||m.api!==owner.api)return;
      const name=wireIdentity(m).id;
      const age=Date.now()-(discoveredAt.get(owner)??0);
      if(!owner.models.length&&(age<0||age>90000))return;
      const entries=owner.models.length?owner.models:discovered.get(owner.id);
      if(entries?.filter(entry=>entry.id===name).length!==1)return;
      const url=owner.api==='anthropic-messages'?stripV1(owner.baseUrl):owner.baseUrl;
      const local=isLoopbackHost(new URL(url).hostname);
      // Existing manual LAN providers remain usable. Automatic transfers require TLS or loopback.
      if(!local&&new URL(url).protocol!=='https:')return;
      let generation=generations.get(owner);
      if(!generation){generation=randomUUID();generations.set(owner,generation);}
      return {id,api:m.api,endpoint:endpointDigest(url),local,generation:generation+':'+proxyGeneration};
  }

  const registeredKeys = new WeakMap<object,Map<string,string>>();
  return {
    tools,
    async prepareDirect(ids){
      if(shutdown.signal.aborted)return;
      for(const id of ids)if(directId(id))managedProviders.add(id.slice('custom:'.length,id.indexOf('/')));
      await refreshDiscovered(true,true);
      if(!shutdown.signal.aborted)update();
    },
    relayOrder: order,
    directKey,
    registeredGeneration:(runtime,id)=>registeredKeys.get(runtime)?.get(id),
    relayTarget(id) {
      const age = lastSuccessAt ? Date.now() - Date.parse(lastSuccessAt) : Infinity;
      if (shutdown.signal.aborted || lastError || age < 0 || age > 90_000) return;
      const target = eligibility.get(id);
      if(!target)return;
      const {digest,...copy}=structuredClone(target);
      if(!options.attestation)return copy;
      if(!copy.trusted)return;
      try {
        const proof=options.attestation(Object.freeze({gateway,id,digest}));
        const now=Date.now();
        if(!proof||proof.gateway!==gateway||proof.id!==id||proof.digest!==digest||
          !serviceIdentifier(proof.served)||proof.served===id||(copy.served!==undefined&&copy.served!==proof.served)||
          typeof proof.revision!=='string'||!/^[\w.:+-]{1,128}$/.test(proof.revision)||
          !Number.isSafeInteger(proof.issued)||!Number.isSafeInteger(proof.until)||
          proof.issued>now||proof.until<=now||proof.until-proof.issued>90000)return;
        return {...copy,served:proof.served,revision:proof.revision};
      }catch{return;}
    },
    ...(selection ? {
      autoPool:()=>selection.pool(!shutdown.signal.aborted && !lastError && lastSuccessAt &&
        Date.now()-Date.parse(lastSuccessAt)<2*refreshMs ? models : [], {models,providers,directKey}),
      holdAuto:selection.hold,
    } : {}),
    list: () => models,
    get: (id) => models.find((model) => model.id === id) ?? null,
    refresh: () => refreshOnce(true),
    lastError: () => lastError,
    magpieStatus: () => ({ ...(directOnly?{directOnly}:{}), gateway, lastAttemptAt, lastSuccessAt, lastError }),
    async waitForInitialModel(id) {
      if (initial && (selection || (id ? !models.some(model => model.id === id) : !models.length))) await initial;
    },

    pick(...preferred) {
      for (const id of preferred) {
        const found = id ? models.find((model) => model.id === id) : undefined;
        if (found) return found;
      }
      const fallback = models.find((model) => model.id === DEFAULT_MODEL_ID)
        ?? models.find((model) => model.source === 'magpie' && model.toolCall && model.id.startsWith('auto/'))
        ?? models.find((model) => model.toolCall);
      if (!fallback) throw new Error("没有可用的模型：Magpie 网关未返回支持工具调用的模型，也没有启用的自定义供应商。请检查 Magpie 是否在运行，或在设置里添加供应商。");
      return fallback;
    },

    async register(runtime, id) {
      options.gate?.('main');
      if (typeof runtime !== "object" || runtime === null || typeof (runtime as ModelRuntime).registerProvider !== "function") {
        throw new Error("register 需要 pi ModelRuntime 实例");
      }
      const piRuntime = runtime as ModelRuntime;
      const { providerKey, modelId, config } = registration(id);
      const key=selection && directKey(id);
      const done = registered.get(piRuntime) ?? new Map<string, string>();
      registered.set(piRuntime, done);
      const configSignature = JSON.stringify(config);
      if (done.get(providerKey) !== configSignature) {
        await piRuntime.registerProvider(providerKey, config);
        done.set(providerKey, configSignature);
      }
      if(key){
        const byId=registeredKeys.get(piRuntime) ?? new Map<string,string>();
        byId.set(id,key.generation);
        registeredKeys.set(piRuntime,byId);
      }
      const model = piRuntime.getModel(providerKey, modelId);
      if (!model) throw new Error(`模型注册失败：${id}`);
      installProviderHistory(piRuntime, (provider, wireId) => models.find(entry => provider === 'magpie'
        ? entry.source === 'magpie' && entry.id === wireId
        : provider === `custom-${entry.providerId}` && entry.id === `custom:${entry.providerId}/${wireId}`));
      return model;
    },

    listProviders: () => providers.map((entry) => ({ ...entry, headers: { ...entry.headers }, models: entry.models.map((model) => ({ ...model })) })),

    async saveProvider(input) {
      return queueWrite(providersPath, async () => {
        const existing = providers.find((entry) => entry.id === input?.id);
        let candidate: unknown = input;
        if (input && typeof input.apiKey === "string" && isMaskedKey(input.apiKey)) {
          candidate = { ...input, apiKey:savedKey(existing,input) };
        }
        const normalized = validateProvider(candidate);
        const next = existing ? providers.map((entry) => entry.id === normalized.id ? normalized : entry) : [...providers, normalized];
        await writeProviders(next, proxySetting);
        discovered.delete(normalized.id);
        if (normalized.enabled && normalized.models.length === 0) {
          try { discovered.set(normalized.id, await discover(normalized)); } catch { /* testProvider reports the reason */ }
        }
        update();
        await persistCache();
      });
    },

    async deleteProvider(id) {
      return queueWrite(providersPath, async () => {
        if (!providers.some((entry) => entry.id === id)) return;
        await writeProviders(providers.filter((entry) => entry.id !== id), proxySetting);
        discovered.delete(id);
        update();
        await persistCache();
      });
    },

    async testProvider(id) {
      const found = providers.find((entry) => entry.id === id);
      if (!found) return { ok: false, detail: `找不到供应商：${id}`, models: [] };
      try {
        const ids = await discover(found);
        if (found.models.length === 0) {
          discovered.set(found.id, ids);
          update();
          await persistCache();
        }
        return { ok: true, detail: `连接成功，/models 返回 ${ids.length} 个模型`, models: ids.map(item=>item.id) };
      } catch (error) {
        return { ok: false, detail: `连接失败：${describeError(error, [found.apiKey, ...Object.values(found.headers)])}`, models: [] };
      }
    },

    start() {
      if (timer || shutdown.signal.aborted) return;
      try { options.gate?.('discovery'); } catch { lastError='宿主离线，使用已缓存的目录'; return; }
      timer = setInterval(() => { void refreshOnce(false).catch(() => undefined); }, refreshMs);
      timer.unref?.();
      initial = refreshOnce(true);
      void initial.catch(() => undefined);
    },

    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      shutdown.abort();
      await Promise.allSettled([inflight, ...writes.values()]);
    },
  };
}

function readCache(path: string): { magpie: ModelInfo[]; discovered: Record<string, FoundModel[]> } {
  try {
    const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isObject(payload)) return { magpie: [], discovered: {} };
    const magpie = Array.isArray(payload.magpie) ? payload.magpie.filter(isCachedModel) : [];
    const discovered: Record<string, FoundModel[]> = {};
    if (isObject(payload.discovered)) {
      for (const [id, list] of Object.entries(payload.discovered)) {
        if (PROVIDER_ID.test(id) && Array.isArray(list)) discovered[id] = parseModelIds(list.map(item=>isObject(item)?{
            id:item.id,reasoning:item.reasoning,supported_reasoning_levels:item.supportedReasoningLevels,
            reasoning_off_mode:item.reasoningOffMode,can_disable_reasoning:item.reasoningOffMode==='unsupported'?false:undefined}:item));
      }
    }
    return { magpie, discovered };
  } catch {
    return { magpie: [], discovered: {} };
  }
}

function isCachedModel(value: unknown): value is ModelInfo {
  return isObject(value) && value.source === "magpie" && typeof value.id === "string" && typeof value.label === "string" &&
    typeof value.api === "string" && (API_ORDER as readonly string[]).includes(value.api) &&
    typeof value.toolCall === "boolean" && typeof value.reasoning === "boolean" && typeof value.vision === "boolean" &&
    positiveInt(value.contextWindow) !== null && positiveInt(value.maxOutputTokens) !== null;
}

function readProxy(path: string): ProxySetting {
  try {
    const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isObject(payload) && payload.proxy !== undefined) return validateProxySetting(payload.proxy);
  } catch { /* missing or invalid: default */ }
  return { ...DEFAULT_PROXY };
}

function originOf(url: string): string {
  try { return new URL(url).origin.toLowerCase(); } catch { return ""; }
}

function readProviders(path: string): CustomProvider[] {
  let payload: unknown;
  try { payload = JSON.parse(readFileSync(path, "utf8")); } catch { return []; }
  const list = Array.isArray(payload) ? payload : isObject(payload) && Array.isArray(payload.providers) ? payload.providers : [];
  const result: CustomProvider[] = [];
  for (const entry of list) {
    try {
      const provider = validateProvider(entry);
      if (!result.some((existing) => existing.id === provider.id)) result.push(provider);
    } catch { /* skip a damaged entry instead of losing the rest */ }
  }
  return result;
}

/** Write through a temp file in the same directory so readers never see a partial file. */
async function writeAtomic(path: string, text: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, text, { encoding: "utf8", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Short, secret-free description of a fetch failure. */
function describeError(error: unknown, secrets: readonly string[]): string {
  let message: string;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) message = `请求超时（${FETCH_TIMEOUT_MS / 1000} 秒）`;
  else if (error instanceof Error) {
    const code = isObject(error.cause) && typeof error.cause.code === "string" ? ` (${error.cause.code})` : "";
    message = `${error.message}${code}`;
  } else message = String(error);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) message = message.split(secret).join(maskKey(secret) || "***");
  }
  return message.slice(0, 300);
}

function stringList(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  return value.filter((entry): entry is string => typeof entry === "string");
}

function optionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;
}

function hasControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
