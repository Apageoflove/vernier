/** Base URL normalization for custom providers and the exact request URLs each wire format will use. */
import type { ModelInfo } from "./types.ts";

type Api = ModelInfo["api"];

/** How the UI labels a target; Gemini and Ollama are reached through their OpenAI-compatible endpoints. */
export type UrlFlavor = "openai" | "anthropic" | "gemini" | "ollama";

export type NormalizedUrl = {
  /** Value to store as baseUrl; empty when the input is not a usable URL. */
  base: string;
  chatUrl: string;
  modelsUrl: string;
  flavor: UrlFlavor;
  /** True when the path ends in a version segment such as /v1, /v4, /v1beta or /api/v3. */
  hasVersion: boolean;
  /** What normalization changed, in plain Chinese, for the line under the field. */
  notes: string[];
  /** Wire format implied by a pasted endpoint (…/messages, …/responses, …/anthropic). */
  suggestedApi: Api | null;
  error: string | null;
};

const SUFFIXES: Array<[RegExp, string, Api | null]> = [
  [/\/chat\/completions$/i, "/chat/completions", "openai-completions"],
  [/\/completions$/i, "/completions", "openai-completions"],
  [/\/responses$/i, "/responses", "openai-responses"],
  [/\/messages$/i, "/messages", "anthropic-messages"],
  [/\/models$/i, "/models", null],
];
const VERSION = /\/(v\d+[a-z0-9]*|api\/v\d+|api\/paas\/v\d+|compatible-mode\/v\d+|openai)$/i;

/** Normalize a user-entered base URL for `api` and derive the chat and model-list URLs pi and the catalog request. */
export function normalizeBaseUrl(input: unknown, api: Api): NormalizedUrl {
  const empty = (error: string): NormalizedUrl => ({ base: "", chatUrl: "", modelsUrl: "", flavor: api === "anthropic-messages" ? "anthropic" : "openai", hasVersion: false, notes: [], suggestedApi: null, error });
  if (typeof input !== "string" || !input.trim()) return empty("请填写接口地址");
  let url: URL;
  try { url = new URL(input.trim()); } catch { return empty("接口地址不是合法的网址，需要以 http:// 或 https:// 开头"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") return empty("接口地址只支持 http 或 https");
  const notes: string[] = [];
  if (url.search || url.hash) { notes.push("已去掉地址里的查询参数和锚点"); url.search = ""; url.hash = ""; }
  let path = url.pathname.replace(/\/+$/, "");
  let suggestedApi: Api | null = null;
  for (const [pattern, label, implied] of SUFFIXES) {
    if (!pattern.test(path)) continue;
    path = path.replace(pattern, "").replace(/\/+$/, "");
    notes.push(`已去掉末尾的 ${label}（这里只填到版本路径）`);
    suggestedApi = implied;
    break;
  }
  if (!suggestedApi && /\/anthropic(\/v1)?$/i.test(path)) suggestedApi = "anthropic-messages";
  const origin = url.origin;
  const host = url.hostname.toLowerCase();
  const flavor: UrlFlavor = api === "anthropic-messages" ? "anthropic"
    : host === "generativelanguage.googleapis.com" ? "gemini"
      : url.port === "11434" ? "ollama" : "openai";
  if (api === "anthropic-messages") {
    // pi's Anthropic client appends /v1/messages itself, so the stored base never ends in /v1.
    if (/\/v1$/i.test(path)) { path = path.slice(0, -3); notes.push("Anthropic 格式会自动拼接 /v1/messages，已去掉末尾的 /v1"); }
    const base = origin + path;
    return { base, chatUrl: `${base}/v1/messages`, modelsUrl: `${base}/v1/models`, flavor, hasVersion: true, notes, suggestedApi: suggestedApi === "anthropic-messages" ? null : suggestedApi, error: null };
  }
  const base = origin + path;
  const hasVersion = VERSION.test(path);
  const chatUrl = `${base}${api === "openai-responses" ? "/responses" : "/chat/completions"}`;
  return { base, chatUrl, modelsUrl: `${base}/models`, flavor, hasVersion, notes, suggestedApi: suggestedApi === api || (suggestedApi === "openai-completions" && api === "openai-responses") ? null : suggestedApi, error: null };
}

/** Base URL with /v1 appended, for the "try /v1" fix when a version-less base answers 404. */
export function withV1(base: string): string {
  return `${base.replace(/\/+$/, "")}/v1`;
}

/** Base URL with a trailing /v1 removed, for the "remove /v1" fix. */
export function withoutV1(base: string): string {
  return base.replace(/\/v1$/i, "");
}
