/**
 * Model metadata (context window, max output, capabilities) for custom providers: values reported by the provider's
 * /models endpoint, then a bundled models.dev snapshot (model-meta.json, built by scripts/build-model-meta.mjs).
 * Matching is exact after normalization; there is no fuzzy matching, so qwen3-8b never borrows qwen3-80b's limits.
 */
import {THINKING_LEVELS,REASONING_OFF_MODES,type ReasoningOffMode} from "./types.ts";
import { readFileSync } from "node:fs";

export type MetaField = "contextWindow" | "maxOutputTokens" | "vision" | "video" | "toolCall" | "reasoning";
export const META_FIELDS: readonly MetaField[] = ["contextWindow", "maxOutputTokens", "vision", "video", "toolCall", "reasoning"];
export type ModelMeta = { supportedReasoningLevels?: readonly string[];reasoningOffMode?:ReasoningOffMode; contextWindow?: number; maxOutputTokens?: number; vision?: boolean; video?: boolean; toolCall?: boolean; reasoning?: boolean };
export type MetaHint = { template?: string; baseUrl?: string };

type Entry = [number, number, number];
export type MetaSnapshot = { source: string; fetchedAt: string; providers: Record<string, Record<string, Entry>>; models: Record<string, Entry> };

/** models.dev provider ids for each template, most specific first. */
const TEMPLATE_PROVIDERS: Record<string, string[]> = {
  deepseek: ["deepseek"], zhipu: ["zhipuai"], moonshot: ["moonshotai-cn", "moonshotai"], dashscope: ["alibaba-cn", "alibaba"],
  siliconflow: ["siliconflow-cn", "siliconflow"], openrouter: ["openrouter"], volcengine: ["volcengine"], minimax: ["minimax-cn", "minimax"],
  openai: ["openai"], anthropic: ["anthropic"], gemini: ["google"],
};
/** Hosts that identify a vendor when the user picked the generic template. */
const HOST_PROVIDERS: Array<[RegExp, string[]]> = [
  [/(^|\.)deepseek\.com$/, ["deepseek"]], [/(^|\.)bigmodel\.cn$/, ["zhipuai"]], [/(^|\.)moonshot\.(cn|ai)$/, ["moonshotai-cn", "moonshotai"]],
  [/(^|\.)aliyuncs\.com$/, ["alibaba-cn", "alibaba"]], [/(^|\.)siliconflow\.(cn|com)$/, ["siliconflow-cn", "siliconflow"]],
  [/(^|\.)openrouter\.ai$/, ["openrouter"]], [/(^|\.)volces\.com$/, ["volcengine"]], [/(^|\.)minimaxi?\.(cn|com|io)$/, ["minimax-cn", "minimax"]],
  [/(^|\.)openai\.com$/, ["openai"]], [/(^|\.)anthropic\.com$/, ["anthropic"]], [/(^|\.)googleapis\.com$/, ["google"]],
];

let snapshot: MetaSnapshot | null = null;
const normalizedTables = new Map<string, Map<string, Entry>>();

function load(): MetaSnapshot {
  if (snapshot) return snapshot;
  try {
    const parsed = JSON.parse(readFileSync(new URL("./model-meta.json", import.meta.url), "utf8")) as MetaSnapshot;
    snapshot = parsed && typeof parsed === "object" && parsed.providers && parsed.models ? parsed : empty();
  } catch {
    snapshot = empty();
  }
  return snapshot;
}
function empty(): MetaSnapshot { return { source: "", fetchedAt: "", providers: {}, models: {} }; }

/** Replace the bundled snapshot (tests). Passing null reloads the bundled file on next use. */
export function setMetaSnapshot(next: MetaSnapshot | null): void {
  snapshot = next;
  normalizedTables.clear();
}

export function metaSource(): { source: string; fetchedAt: string } {
  const s = load();
  return { source: s.source, fetchedAt: s.fetchedAt };
}

/** Lower-case, drop an org prefix ("deepseek-ai/"), routing tags (":free") and date or "-latest" suffixes. */
export function normalizeModelId(id: string): string {
  let s = id.trim().toLowerCase();
  s = s.slice(s.lastIndexOf("/") + 1);
  s = s.replace(/:(free|beta|exacto|thinking|online|nitro|floor)$/, "");
  s = s.replace(/[-@](\d{8}|\d{4}-\d{2}-\d{2})$/, "").replace(/-latest$/, "");
  return s;
}

function providersFor(hint: MetaHint): string[] {
  const out: string[] = [...(hint.template ? TEMPLATE_PROVIDERS[hint.template] ?? [] : [])];
  if (hint.baseUrl) {
    let host = "";
    try { host = new URL(hint.baseUrl).hostname.toLowerCase(); } catch { /* no host hint */ }
    for (const [pattern, ids] of HOST_PROVIDERS) if (host && pattern.test(host)) out.push(...ids);
  }
  return [...new Set(out)];
}

function normalizedTable(provider: string, table: Record<string, Entry>): Map<string, Entry> {
  let map = normalizedTables.get(provider);
  if (!map) {
    map = new Map();
    for (const [id, entry] of Object.entries(table)) { const key = normalizeModelId(id); if (!map.has(key)) map.set(key, entry); }
    normalizedTables.set(provider, map);
  }
  return map;
}

function fromEntry([context, output, flags]: Entry): ModelMeta {
  const meta: ModelMeta = { vision: (flags & 1) !== 0, video: (flags & 2) !== 0, toolCall: (flags & 4) !== 0, reasoning: (flags & 8) !== 0 };
  if (context > 0) meta.contextWindow = context;
  if (output > 0) meta.maxOutputTokens = output;
  return meta;
}

/** Bundled-catalog metadata for one model id, or null when no exact (normalized) match exists. */
export function lookupModelMeta(modelId: string, hint: MetaHint = {}): ModelMeta | null {
  if (!modelId.trim()) return null;
  const s = load();
  const raw = modelId.trim().toLowerCase();
  const key = normalizeModelId(modelId);
  for (const provider of providersFor(hint)) {
    const table = s.providers[provider];
    if (!table) continue;
    const found = table[raw] ?? table[raw.slice(raw.lastIndexOf("/") + 1)] ?? normalizedTable(provider, table).get(key);
    if (found) return fromEntry(found);
  }
  const global = s.models[key];
  return global ? fromEntry(global) : null;
}

/** Fields a provider's own /models record may carry (OpenRouter, vLLM, Magpie, LiteLLM-style gateways). */
export function metaFromRecord(record: unknown): ModelMeta {
  if (!isObject(record)) return {};
  const meta: ModelMeta = {};
  const top = isObject(record.top_provider) ? record.top_provider : {};
  const context = firstInt(record.context_length, record.context_window, record.max_model_len, record.max_input_tokens, top.context_length, record.input_token_limit);
  const output = firstInt(record.max_output_tokens, record.max_completion_tokens, top.max_completion_tokens, record.output_token_limit);
  if (context) meta.contextWindow = context;
  if (output) meta.maxOutputTokens = output;
  const modalities = [
    ...strings(isObject(record.modalities) ? record.modalities.input : undefined),
    ...strings(record.input_modalities),
    ...strings(isObject(record.architecture) ? record.architecture.input_modalities : undefined),
  ];
  if (modalities.length) { meta.vision = modalities.includes("image"); meta.video = modalities.includes("video"); }
  const params = strings(record.supported_parameters);
  if (params.length) { meta.toolCall = params.includes("tools"); meta.reasoning = params.includes("reasoning") || params.includes("include_reasoning"); }
  if (typeof record.tool_call === "boolean") meta.toolCall = record.tool_call;
  if (typeof record.reasoning === "boolean") meta.reasoning = record.reasoning;
  const caps = isObject(record.capabilities) ? record.capabilities : null;
  if (caps) {
    if (typeof caps.vision === "boolean") meta.vision = caps.vision;
    if (typeof caps.function_calling === "boolean") meta.toolCall = caps.function_calling;
    if (typeof caps.reasoning === "boolean") meta.reasoning = caps.reasoning;
  }
  const ladder=record.supported_reasoning_levels??caps?.supported_reasoning_levels;
  if(Array.isArray(ladder)&&meta.reasoning!==false){
    const levels=[...new Set(ladder.map(v=>isObject(v)?v.effort??v.level:v)
      .filter((v):v is string=>typeof v==='string').map(v=>v.toLowerCase().trim())
      .filter(v=>v==='none'||THINKING_LEVELS.some(level=>v===level)))];
    if(levels.length){meta.supportedReasoningLevels=levels;meta.reasoning=true}
  }
  const off=record.reasoning_off_mode;
  if(record.can_disable_reasoning===false && meta.reasoning && meta.supportedReasoningLevels?.some(v=>!['off','none'].includes(v)))meta.reasoningOffMode='unsupported';
  else if(REASONING_OFF_MODES.some(v=>v===off)&&off!=='unsupported')meta.reasoningOffMode=off as ReasoningOffMode;
  return meta;
}

function firstInt(...values: unknown[]): number | null {
  for (const value of values) if (typeof value === "number" && Number.isFinite(value) && value >= 1) return Math.floor(value);
  return null;
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
