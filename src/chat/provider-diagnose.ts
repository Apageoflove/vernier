/**
 * Conversation check for a custom provider: the model list, a first text message, a tool call and the tool-result
 * round trip, each as its own stage. Stages 2–4 go through pi's real ModelRuntime (the same adapter and request
 * shape a conversation uses), so a gateway that lists models but rejects the first chat or the "tool" role is caught
 * at the stage where it fails. Stages after a failure are reported as not run. Stages 2–4 are billable and only run
 * when the caller passes confirmBilling.
 */
import { randomBytes } from "node:crypto";
import { ModelRuntime } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { InMemoryCredentialStore } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js";
import { classifyFailure, parseModelRecords, requestHeaders, scrub, type ClassifiedError } from "./provider-check.ts";
import { normalizeBaseUrl } from "./provider-url.ts";
import type { CustomProvider } from "./types.ts";

export type StageName = "models" | "text" | "tool-call" | "tool-result";
export type HttpTrace = { method: string; url: string; status: number | null; ms: number; via: string; error?: string };
export type DiagnoseStage = {
  name: StageName;
  label: string;
  status: "pass" | "fail" | "not-run";
  billable: boolean;
  ms: number | null;
  http: HttpTrace[];
  detail: string;
  error?: ClassifiedError;
  /** Why a stage did not run. */
  reason?: string;
};
export type DiagnoseResult = { ok: boolean; modelId: string; stages: DiagnoseStage[]; failedStage: StageName | null; summary: string };

/** Fetch plus the proxy label of the route it takes ("直连" or a masked proxy URL). */
export type TracedFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type DiagnoseOptions = {
  /** Fetch that applies the proxy decision; diagnose wraps it to record each request. */
  fetch: TracedFetch;
  route: (url: string) => string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

const LABELS: Record<StageName, string> = { models: "模型目录", text: "首条文本消息", "tool-call": "工具调用请求", "tool-result": "工具结果回传" };
const TIMEOUT_MS = 45_000;
const TOOL_NAME = "harness_echo";

function cleanUrl(url: string, secrets: readonly string[]): string {
  try { const u = new URL(url); u.search = ""; u.hash = ""; u.username = ""; u.password = ""; return scrub(u.href, secrets); } catch { return "（无效地址）"; }
}

function piConfig(provider: CustomProvider, modelId: string) {
  const n = normalizeBaseUrl(provider.baseUrl, provider.api);
  const meta = provider.models.find((m) => m.id === modelId);
  const literal = (value: string) => { const escaped = value.replace(/\$/g, "$$$$"); return escaped.startsWith("!") ? `$${escaped}` : escaped; };
  return {
    name: provider.name, baseUrl: provider.api === "anthropic-messages" ? n.base.replace(/\/v1$/i, "") : n.base, api: provider.api,
    apiKey: literal(provider.apiKey || "none"),
    authHeader: provider.api !== "anthropic-messages",
    headers: Object.fromEntries(Object.entries(provider.headers).map(([k, v]) => [k, literal(v)])),
    models: [{
      id: modelId, name: meta?.label ?? modelId, api: provider.api, input: meta?.vision ? ["text", "image"] as ("text" | "image")[] : ["text"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: meta?.reasoning ?? false,
      contextWindow: meta?.contextWindow ?? 32_000, maxTokens: Math.min(meta?.maxOutputTokens ?? 1024, 1024),
    }],
  };
}

type Assistant = { stopReason: string; errorMessage?: string; content: Array<{ type: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> }> };

/** Run the staged check. Never throws for upstream failures; they become stage errors. */
export async function diagnoseProvider(provider: CustomProvider, modelId: string, options: DiagnoseOptions): Promise<DiagnoseResult> {
  const secrets = [provider.apiKey, ...Object.values(provider.headers)].filter((s) => s && s.length >= 4);
  const n = normalizeBaseUrl(provider.baseUrl, provider.api);
  const stages: DiagnoseStage[] = (["models", "text", "tool-call", "tool-result"] as const).map((name) => ({
    name, label: LABELS[name], status: "not-run", billable: name !== "models", ms: null, http: [], detail: "",
  }));
  const stage = (name: StageName) => stages.find((s) => s.name === name)!;
  const finish = (failed: StageName | null, summary: string): DiagnoseResult => {
    let after = false;
    for (const s of stages) {
      if (after && s.status === "not-run") s.reason = `前一阶段（${LABELS[failed!]}）失败，未执行`;
      if (s.name === failed) after = true;
    }
    return { ok: failed === null, modelId, stages, failedStage: failed, summary };
  };
  let current: DiagnoseStage = stage("models");
  // The raw network error of the latest request; pi turns it into a message string, which loses the error code.
  let lastThrown: unknown = null;
  const traced: TracedFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
    const started = performance.now();
    const entry: HttpTrace = { method, url: cleanUrl(url, secrets), status: null, ms: 0, via: options.route(url) };
    current.http.push(entry);
    try {
      const response = await options.fetch(input, init);
      entry.status = response.status;
      entry.ms = Math.round(performance.now() - started);
      return response;
    } catch (error) {
      entry.ms = Math.round(performance.now() - started);
      const cause = error instanceof Error && error.cause instanceof Error ? `：${error.cause.message}` : "";
      entry.error = scrub(`${error instanceof Error ? error.message : String(error)}${cause}`, secrets).slice(0, 200);
      lastThrown = error;
      throw error;
    }
  };
  if (n.error) { stage("models").status = "fail"; stage("models").error = { kind: "config", title: n.error, hint: null, status: null, detail: "" }; return finish("models", n.error); }

  // Stage 1: catalog (free).
  {
    const started = performance.now();
    let error: ClassifiedError | undefined;
    let count = 0;
    try {
      const response = await traced(n.modelsUrl, { method: "GET", headers: requestHeaders(provider), redirect: "error", signal: AbortSignal.timeout(10_000) });
      const text = await response.text();
      if (!response.ok) error = classifyFailure({ url: n.modelsUrl, status: response.status, body: text.slice(0, 2000), hasVersion: n.hasVersion, secrets });
      else {
        let payload: unknown = null;
        try { payload = JSON.parse(text); } catch { /* not JSON */ }
        const records = parseModelRecords(payload);
        if (!records) error = { kind: "bad-response", title: "/models 返回的不是模型列表", hint: null, status: response.status, detail: "" };
        else count = records.length;
        if (records && !records.some((r) => r.id === modelId)) current.detail = `目录有 ${count} 个模型，但不包含 ${modelId}；仍继续检查对话`;
      }
    } catch (thrown) { error = classifyFailure({ url: n.modelsUrl, error: thrown, hasVersion: n.hasVersion, secrets }); }
    current.ms = Math.round(performance.now() - started);
    if (error) {
      // A missing list does not prove the chat endpoint is broken; record it and keep going.
      current.status = "fail"; current.error = error;
      current.detail = error.kind === "not-found" ? "这个服务可能不提供模型列表，继续检查对话" : current.detail;
      if (error.kind !== "not-found" && error.kind !== "bad-response") return finish("models", `模型目录失败：${error.title}`);
    } else { current.status = "pass"; current.detail ||= `目录返回 ${count} 个模型`; }
  }

  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const key = `diag-${randomBytes(4).toString("hex")}`;
  await runtime.registerProvider(key, piConfig(provider, modelId));
  const model = runtime.getModel(key, modelId);
  if (!model) { current = stage("text"); current.status = "fail"; current.error = { kind: "config", title: "pi 无法注册这个模型", hint: null, status: null, detail: "" }; return finish("text", "pi 无法注册这个模型"); }

  const call = async (s: DiagnoseStage, context: Parameters<ModelRuntime["completeSimple"]>[1]): Promise<Assistant | null> => {
    current = s;
    lastThrown = null;
    const started = performance.now();
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS)]) : AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
    let reply: Assistant | null = null;
    let thrown: unknown = null;
    try {
      reply = await runtime.completeSimple(model, context, { fetch: traced as typeof fetch, signal, maxRetries: 0, maxTokens: 256 }) as unknown as Assistant;
    } catch (error) { thrown = error; }
    s.ms = Math.round(performance.now() - started);
    const last = s.http.at(-1);
    const target = last?.url ?? n.chatUrl;
    if (thrown || !reply || reply.stopReason === "error" || reply.stopReason === "aborted") {
      const message = scrub(thrown instanceof Error ? thrown.message : String(reply?.errorMessage ?? thrown ?? "未知错误"), secrets);
      const status = last?.status && last.status >= 400 ? last.status : null;
      const raw = lastThrown;
      s.error = status !== null ? classifyFailure({ url: target, status, body: message, hasVersion: n.hasVersion, secrets })
        : classifyFailure({ url: target, error: raw ?? thrown ?? new Error(message), hasVersion: n.hasVersion, secrets });
      if (status === null && !raw && reply?.stopReason === "aborted") s.error = { kind: "timeout", title: "请求超时或被中止", hint: null, status: null, detail: message.slice(0, 240) };
      if (!s.error.detail || s.error.detail === `HTTP ${status}`) s.error.detail = message.slice(0, 240);
      s.status = "fail";
      return null;
    }
    return reply;
  };
  const textOf = (a: Assistant) => a.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
  const now = () => Date.now();

  // Stage 2: plain first message.
  const textStage = stage("text");
  const first = await call(textStage, { systemPrompt: "You are a connectivity check. Reply briefly.", messages: [{ role: "user", content: "只回复 OK 两个字母。", timestamp: now() }] });
  if (!first) return finish("text", `首条文本消息失败：${textStage.error!.title}`);
  textStage.status = "pass";
  textStage.detail = `回复：${textOf(first).slice(0, 80) || "（空）"}`;

  // Stage 3: the model asks for a tool.
  const token = randomBytes(3).toString("hex");
  const tool = { name: TOOL_NAME, description: "Echo a token back. Connectivity check tool.", parameters: { type: "object", properties: { token: { type: "string", description: "The token to echo" } }, required: ["token"] } };
  const userAsk = { role: "user" as const, content: `请调用 ${TOOL_NAME} 工具，token 参数填 "${token}"。不要直接回答。`, timestamp: now() };
  const toolStage = stage("tool-call");
  const asked = await call(toolStage, { systemPrompt: "You are a connectivity check. Use the provided tool when asked.", messages: [userAsk], tools: [tool] });
  if (!asked) return finish("tool-call", `工具调用请求失败：${toolStage.error!.title}`);
  const toolCall = asked.content.find((c) => c.type === "toolCall");
  if (!toolCall) {
    toolStage.status = "fail";
    toolStage.error = { kind: "no-tool-call", title: "模型没有调用工具", hint: "这个模型或服务可能不支持工具调用（function calling）；在模型设置里关闭“工具”，或换一个支持工具的模型", status: null, detail: textOf(asked).slice(0, 160) };
    return finish("tool-call", "模型没有调用工具");
  }
  toolStage.status = "pass";
  toolStage.detail = `模型请求调用 ${toolCall.name}（参数 ${JSON.stringify(toolCall.arguments ?? {}).slice(0, 80)}）`;

  // Stage 4: send the tool result back and expect an answer.
  const resultToken = randomBytes(3).toString("hex");
  const resultStage = stage("tool-result");
  const answered = await call(resultStage, {
    systemPrompt: "You are a connectivity check. Use the provided tool when asked.",
    messages: [userAsk, asked as never, { role: "toolResult", toolCallId: toolCall.id!, toolName: toolCall.name!, content: [{ type: "text", text: `echo: ${resultToken}` }], isError: false, timestamp: now() } as never],
    tools: [tool],
  });
  if (!answered) {
    const err = resultStage.error!;
    if (/role|tool_call_id|tool message|tool_calls/i.test(err.detail)) err.hint = "服务端不接受工具结果消息（tool 角色或 tool_call_id）。这通常是服务端或其聊天模板的兼容问题，可以升级服务端、换接口格式，或关闭这个模型的“工具”能力";
    return finish("tool-result", `工具结果回传失败：${err.title}`);
  }
  resultStage.status = "pass";
  const reply = textOf(answered);
  resultStage.detail = `回复${reply.includes(resultToken) ? "包含工具结果" : "未复述工具结果"}：${reply.slice(0, 80) || "（空）"}`;
  return finish(null, "四个阶段全部通过：目录、首条消息、工具调用和工具结果回传");
}
