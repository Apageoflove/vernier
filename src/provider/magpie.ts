/**
 * Magpie gateway adapter: strict catalog loading, deterministic route selection,
 * and streaming transport handling. It has no execution capability.
 */

export type MagpiePricing = {
  readonly prompt: number;
  readonly completion: number;
  readonly inputCacheRead: number | null;
  readonly inputCacheWrite: number | null;
};

export type MagpieModel = {
  readonly id: string;
  readonly nativeEndpoints: readonly string[];
  readonly contextWindow: number | null;
  readonly maxOutputTokens: number | null;
  readonly toolCall: boolean | null;
  readonly reasoning: boolean | null;
  readonly pricing: MagpiePricing | null;
};

export type MagpieStreamTransport = "openai" | "anthropic" | "responses";

export type MagpieStreamMessage =
  | { readonly type: "request-id"; readonly id: string }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool-call"; readonly id: string; readonly name: string; readonly arguments: string }
  | { readonly type: "usage"; readonly inputTokens: number; readonly outputTokens: number }
  | { readonly type: "end"; readonly reason: string };

export type MagpieStreamInputMessage = {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
};

export type OpenStreamRequest = {
  readonly modelId: string;
  readonly transport: MagpieStreamTransport;
  readonly messages: readonly MagpieStreamInputMessage[];
  readonly firstContentTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly totalTimeoutMs: number;
  readonly maxOutputTokens?: number;
};

export type OpenStreamOptions = {
  readonly fetcher?: typeof fetch;
  readonly signal?: AbortSignal;
};

export type MagpieStreamPhase = "http" | "first-content" | "idle" | "total" | "abort" | "protocol" | "sse-error";

export class MagpieStreamError extends Error {
  readonly phase: MagpieStreamPhase;
  readonly status: number | null;
  readonly producedContent: boolean;
  readonly cause?: unknown;

  constructor(
    message: string,
    phase: MagpieStreamPhase,
    status: number | null = null,
    producedContent = false,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "MagpieStreamError";
    this.phase = phase;
    this.status = status;
    this.producedContent = producedContent;
    this.cause = cause;
  }
}

export type LoadCatalogOptions = {
  readonly fetcher?: typeof fetch;
  readonly signal?: AbortSignal;
};

export class MagpieCatalogError extends Error {
  readonly status: number | null;
  readonly cause?: unknown;

  constructor(message: string, status: number | null = null, cause?: unknown) {
    super(message, { cause });
    this.name = "MagpieCatalogError";
    this.status = status;
    this.cause = cause;
  }
}

const GATEWAY = "http://127.0.0.1:3425";
const CATALOG_URL = `${GATEWAY}/v1/models`;
const JSON_HEADERS = { accept: "application/json" };

type ExpectedUsage={modelId:string;input:number;output:number;cacheRead:number;cacheWrite:number;
  reasoningTokens?:number;tokensReported?:boolean};

/** Response ids join usage to a request. Gateway "served" can differ from Pi's wire alias:
 * never promote a retrospective price match to a forward service attestation. */
export function verifiedGatewayCost(rows:readonly unknown[],id:string,expected:ExpectedUsage) {
  if(!id.trim()||id.length>200||!expected.modelId.trim()||expected.tokensReported!==true)return null;
  const hits=rows.filter(row=>isObject(row)&&row.response_id===id);
  const row=hits[0];
  if(hits.length!==1||!isObject(row)||row.agent!=='pi'||row.req!==expected.modelId||
    typeof row.served!=='string'||!row.served.trim()||row.status!==200||row.upstream_status!==200||
    row.priced!==true||typeof row.cost!=='number'||!Number.isFinite(row.cost)||row.cost<0)return null;
  const counters=[expected.input,expected.output,expected.cacheRead,expected.cacheWrite];
  if(!counters.every(n=>Number.isSafeInteger(n)&&n>=0)||row.in!==expected.input||row.out!==expected.output||
    row.cache_read!==expected.cacheRead||row.cache_write!==expected.cacheWrite||
    (expected.reasoningTokens!==undefined&&(!Number.isSafeInteger(expected.reasoningTokens)||
      expected.reasoningTokens<0||row.reasoning!==expected.reasoningTokens)))return null;
  return row.cost;
}

/** Get exact billed cost only when the gateway has a priced row for every response. */
export async function gatewayCost(
  ids: readonly string[],
  options: { fetcher?: typeof fetch; signal?: AbortSignal; expected?: ExpectedUsage } = {},
): Promise<number | null> {
  const wanted = new Set(ids);
  if (wanted.size === 0 || wanted.size > 32 || [...wanted].some((id) => id.length > 200)) return null;
  try {
    const response = await (options.fetcher ?? fetch)(`${GATEWAY}/v1/magpie/usage/requests?agent=pi&limit=60&offset=0`, {
      headers: JSON_HEADERS, redirect: 'error', signal: options.signal ?? AbortSignal.timeout(1800),
    });
    if (!response.ok) { void response.body?.cancel().catch(() => undefined); return null; }
    const text = await response.text();
    if (text.length > 1_000_000) return null;
    const payload: unknown = JSON.parse(text);
    if (!isObject(payload) || !Array.isArray(payload.rows)) return null;
    if(options.expected)return ids.length===1?verifiedGatewayCost(payload.rows,ids[0],options.expected):null;
    const costs = new Map<string, number>();
    for (const row of payload.rows) {
      if (!isObject(row) || typeof row.response_id !== 'string' || !wanted.has(row.response_id) ||
          row.priced !== true || typeof row.cost !== 'number' || !Number.isFinite(row.cost) || row.cost < 0) continue;
      if (costs.has(row.response_id) && costs.get(row.response_id) !== row.cost) return null;
      costs.set(row.response_id, row.cost);
    }
    return costs.size === wanted.size ? [...costs.values()].reduce((sum, value) => sum + value, 0) : null;
  } catch { return null; }
}

export async function loadCatalog(options: LoadCatalogOptions = {}): Promise<MagpieModel[]> {
  const fetcher = options.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(CATALOG_URL, {
      headers: JSON_HEADERS,
      redirect: "error",
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    throw new MagpieCatalogError("Magpie catalog request failed", null, error);
  }

  if (!response.ok) {
    throw new MagpieCatalogError(`Magpie catalog HTTP ${response.status}`, response.status);
  }

  const payload: unknown = await response.json().catch((error: unknown) => {
    throw new MagpieCatalogError("Magpie catalog response is not JSON", response.status, error);
  });
  return parseCatalog(payload);
}

function parseCatalog(payload: unknown): MagpieModel[] {
  if (!isObject(payload) || !Array.isArray(payload.data)) {
    throw new MagpieCatalogError("Magpie catalog must contain a data array");
  }
  if (payload.data.length === 0) {
    throw new MagpieCatalogError("Magpie catalog is empty");
  }
  return payload.data.map((record: unknown) => parseModel(record));
}

function parseModel(record: unknown): MagpieModel {
  if (!isObject(record) || typeof record.id !== "string" || record.id.length === 0) {
    throw new MagpieCatalogError("Magpie model record must have a non-empty string id");
  }

  const nativeEndpoints = parseNativeEndpoints(record, record.id);
  const contextWindow = parseOptionalPositiveNumber(record, "context_window");
  const maxOutputTokens = parseOptionalPositiveNumber(record, "max_output_tokens");
  const toolCall = parseOptionalBoolean(record, "tool_call");
  const reasoning = parseOptionalBoolean(record, "reasoning");
  const pricing = parsePricing(record.pricing);

  return { id: record.id, nativeEndpoints, contextWindow, maxOutputTokens, toolCall, reasoning, pricing };
}

function parseNativeEndpoints(record: Record<string, unknown>, modelId: string): readonly string[] {
  const endpoints = record.native_endpoints;
  if (endpoints === undefined || endpoints === null) return [];
  if (!Array.isArray(endpoints) || endpoints.some((endpoint) => typeof endpoint !== "string" || endpoint.length === 0)) {
    throw new MagpieCatalogError(`Magpie model ${modelId} has malformed native_endpoints`);
  }
  return endpoints;
}

function parseOptionalPositiveNumber(record: Record<string, unknown>, field: string): number | null {
  const value = record[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new MagpieCatalogError(`Magpie model ${record.id} has malformed ${field}`);
  }
  return value;
}

function parseOptionalBoolean(record: Record<string, unknown>, field: string): boolean | null {
  const value = record[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    throw new MagpieCatalogError(`Magpie model ${record.id} has malformed ${field}`);
  }
  return value;
}

function parsePricing(value: unknown): MagpiePricing | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) throw new MagpieCatalogError("Magpie model pricing must be an object");
  const prompt = parseNullablePrice(value, "prompt");
  const completion = parseNullablePrice(value, "completion");
  if (prompt === null || completion === null) return null;
  return {
    prompt,
    completion,
    inputCacheRead: parseNullablePrice(value, "input_cache_read"),
    inputCacheWrite: parseNullablePrice(value, "input_cache_write"),
  };
}

function parseNullablePrice(pricing: Record<string, unknown>, field: string): number | null {
  const value = pricing[field];
  if (value === undefined || value === null) {
    return null;
  }
  const amount = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(amount) || amount < 0) {
    throw new MagpieCatalogError(`Magpie model pricing field ${field} is malformed`);
  }
  return amount;
}

export type PickRouteOptions = {
  readonly modelId: string;
  readonly allowedFallbacks?: readonly string[];
  readonly requireTools?: boolean;
};

export function pickRoute(
  catalog: readonly MagpieModel[],
  { modelId, allowedFallbacks = [], requireTools = false }: PickRouteOptions,
  failedModelIds: readonly string[] = [],
): string | null {
  const catalogById = new Map(catalog.map((model) => [model.id, model]));
  validateFallbacks(allowedFallbacks, catalogById);

  for (const candidateId of [modelId, ...allowedFallbacks]) {
    if (candidateId.startsWith('auto/') || failedModelIds.includes(candidateId)) continue;
    const model = catalogById.get(candidateId);
    if (model === undefined) continue;
    if (requireTools && model.toolCall !== true) continue;
    return model.id;
  }
  return null;
}

/** Validate named fallback policy against the current live catalog. */
function validateFallbacks(
  allowedFallbacks: readonly string[],
  catalogById: Map<string, MagpieModel>,
): void {
  for (const fallback of allowedFallbacks) {
    if (!catalogById.has(fallback)) throw new Error("allowed fallback " + fallback + " is not in catalog");
  }
}

/** Recognize JSON objects at the streaming and catalog boundaries. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ToolParts = { id: string; name: string; arguments: string };
type StreamState = {
  id: string;
  reason: string;
  tools: Map<string, ToolParts>;
  input?: number;
  output?: number;
};
type ParsedEvent = { text?: string; arguments?: boolean; done?: boolean };

const urls: Record<MagpieStreamTransport, string> = {
  openai: GATEWAY + "/v1/chat/completions",
  anthropic: GATEWAY + "/v1/messages",
  responses: GATEWAY + "/v1/responses",
};

const deadlineMessage = {
  "first-content": "Timed out before first content",
  idle: "Magpie stream idle timeout",
  total: "Magpie stream total timeout",
  abort: "Magpie stream aborted",
} as const;

/** Apply overall and first-content deadlines before headers, and idle only after progress. */
export async function* openStream(
  request: OpenStreamRequest,
  options: OpenStreamOptions = {},
): AsyncGenerator<MagpieStreamMessage> {
  for (const deadline of [request.totalTimeoutMs, request.firstContentTimeoutMs, request.idleTimeoutMs]) {
    if (!Number.isSafeInteger(deadline) || deadline < 1 || deadline > 2_147_483_647) {
      throw new MagpieStreamError("invalid Magpie stream deadline", "protocol");
    }
  }
  if (!Object.hasOwn(urls, request.transport)) throw new MagpieStreamError("unknown Magpie transport", "protocol");
  const controller = new AbortController();
  const signal = controller.signal;
  const forwardAbort = () => controller.abort("abort");
  options.signal?.addEventListener("abort", forwardAbort, { once: true });
  if (options.signal?.aborted) forwardAbort();
  const totalTimer = setTimeout(() => controller.abort("total"), request.totalTimeoutMs);
  const firstTimer = setTimeout(() => controller.abort("first-content"), request.firstContentTimeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let produced = false;
  let announced = false;
  let fullyRead = false;
  const state: StreamState = { id: "", reason: "", tools: new Map() };
  try {
    signal.throwIfAborted();
    const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
    const key = process.env.MAGPIE_API_KEY;
    if (key) headers[request.transport === "anthropic" ? "x-api-key" : "authorization"] =
      request.transport === "anthropic" ? key : "Bearer " + key;
    const response = await abortable((options.fetcher ?? fetch)(urls[request.transport], {
      method: "POST", headers, body: JSON.stringify(streamBody(request)), redirect: "error", signal,
    }), signal);
    reader = response.body?.getReader();
    if (!response.ok) throw new MagpieStreamError("Magpie stream HTTP " + response.status, "http", response.status);
    if (!reader) throw new MagpieStreamError("Magpie stream has no body", "protocol");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let done = false;
    while (!done) {
      const next = await abortable(reader.read(), signal);
      if (next.done) {
        fullyRead = true;
        if (buffer.trim()) throw new MagpieStreamError("truncated SSE frame", "protocol", null, produced);
        break;
      }
      buffer += decoder.decode(next.value, { stream: true });
      if (buffer.length > 2_000_000) throw new MagpieStreamError("SSE frame exceeds the buffer limit", "protocol");
      for (let boundary = /\r?\n\r?\n/.exec(buffer); boundary; boundary = /\r?\n\r?\n/.exec(buffer)) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data.trim()) continue;
        const event = data === "[DONE]" ? { done: true } : parseEvent(request.transport, state, JSON.parse(data));
        if (event.text || event.arguments) {
          produced = true;
          clearTimeout(firstTimer);
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => controller.abort("idle"), request.idleTimeoutMs);
        }
        if (state.id && !announced) { announced = true; yield { type: "request-id", id: state.id }; }
        if (event.text) yield { type: "text", text: event.text };
        if (event.done) { done = true; break; }
      }
    }
    if (!state.reason || !produced) throw new MagpieStreamError("Magpie stream ended without a completion event", "protocol", null, produced);
    for (const tool of state.tools.values()) {
      if (!tool.id || !tool.name) throw new MagpieStreamError("incomplete tool metadata", "protocol", null, produced);
      yield { type: "tool-call", ...tool };
    }
    if (state.input !== undefined && state.output !== undefined) {
      yield { type: "usage", inputTokens: state.input, outputTokens: state.output };
    }
    yield { type: "end", reason: state.reason };
  } catch (error) {
    if (signal.aborted) {
      const reason = signal.reason as keyof typeof deadlineMessage;
      throw new MagpieStreamError(deadlineMessage[reason], reason, null, produced, error);
    }
    if (error instanceof MagpieStreamError) {
      throw new MagpieStreamError(error.message, error.phase, error.status, produced, error.cause);
    }
    throw new MagpieStreamError("invalid Magpie stream", "protocol", null, produced, error);
  } finally {
    clearTimeout(firstTimer);
    clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
    options.signal?.removeEventListener("abort", forwardAbort);
    if (reader) {
      if (!fullyRead) void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

/** Map the request onto the selected native protocol without changing its route. */
function streamBody(request: OpenStreamRequest): Record<string, unknown> {
  const common = { model: request.modelId, stream: true };
  if (request.transport === "responses") {
    return { ...common, input: request.messages, max_output_tokens: request.maxOutputTokens };
  }
  if (request.transport === "anthropic") {
    const system = request.messages.filter((item) => item.role === "system").map((item) => item.content).join("\n");
    return { ...common, system: system || undefined, messages: request.messages.filter((item) => item.role !== "system"), max_tokens: request.maxOutputTokens ?? 32768 };
  }
  return { ...common, messages: request.messages, max_tokens: request.maxOutputTokens, stream_options: { include_usage: true } };
}

/** Race an operation against cancellation even when a test transport ignores AbortSignal. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

/** Collect metadata separately from assistant text. */
function mergeUsage(state: StreamState, value: unknown): void {
  if (!isObject(value)) return;
  const input = value.input_tokens ?? value.prompt_tokens;
  const output = value.output_tokens ?? value.completion_tokens;
  if (typeof input === "number" && Number.isFinite(input) && input >= 0) state.input = input;
  if (typeof output === "number" && Number.isFinite(output) && output >= 0) state.output = output;
}

/** Associate fragmented arguments with an existing tool frame or reserve an entry. */
function toolParts(state: StreamState, key: string): ToolParts {
  const existing = state.tools.get(key);
  if (existing) return existing;
  const created = { id: "", name: "", arguments: "" };
  state.tools.set(key, created);
  return created;
}

/** Bound tool payload accumulation across fragmented SSE frames. */
function appendArguments(parts: ToolParts, delta: string): void {
  if (parts.arguments.length + delta.length > 1_000_000) throw new MagpieStreamError("tool arguments exceed the buffer limit", "protocol");
  parts.arguments += delta;
}

/** Follow the protocol's native event type and surface provider errors. */
function parseEvent(transport: MagpieStreamTransport, state: StreamState, value: unknown): ParsedEvent {
  if (!isObject(value)) throw new MagpieStreamError("SSE event is not an object", "protocol");
  const response = isObject(value.response) ? value.response : {};
  if (value.error !== undefined || ["error", "response.error", "response.failed", "response.incomplete"].includes(String(value.type))) {
    const details = isObject(value.error) ? value.error : isObject(response.error) ? response.error : {};
    const reason = isObject(response.incomplete_details) ? response.incomplete_details.reason : undefined;
    const message = typeof details.message === "string" ? details.message : typeof reason === "string" ? "incomplete: " + reason : "Magpie provider error";
    throw new MagpieStreamError(message, "sse-error");
  }
  if (transport === "openai") return chatEvent(state, value);
  if (transport === "anthropic") return anthropicEvent(state, value);
  return responsesEvent(state, value, response);
}

/** Read Chat Completions text, indexed function fragments, and the final finish reason. */
function chatEvent(state: StreamState, value: Record<string, unknown>): ParsedEvent {
  if (!state.id && typeof value.id === "string") state.id = value.id;
  mergeUsage(state, value.usage);
  const choice = Array.isArray(value.choices) && isObject(value.choices[0]) ? value.choices[0] : {};
  if (typeof choice.finish_reason === "string") state.reason = choice.finish_reason;
  const delta = isObject(choice.delta) ? choice.delta : {};
  let progress = false;
  for (const frame of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
    if (!isObject(frame) || !isObject(frame.function)) throw new MagpieStreamError("malformed tool frame", "protocol");
    const tool = toolParts(state, String(frame.index ?? 0));
    if (typeof frame.id === "string") tool.id = frame.id;
    if (typeof frame.function.name === "string") tool.name = frame.function.name;
    if (typeof frame.function.arguments === "string" && frame.function.arguments.length) {
      appendArguments(tool, frame.function.arguments);
      progress = true;
    }
  }
  return { text: typeof delta.content === "string" ? delta.content : undefined, arguments: progress };
}

/** Retain Anthropic usage and tool frames across content and message events. */
function anthropicEvent(state: StreamState, value: Record<string, unknown>): ParsedEvent {
  if (value.type === "message_start" && isObject(value.message)) {
    if (typeof value.message.id === "string") state.id = value.message.id;
    mergeUsage(state, value.message.usage);
  }
  if (value.type === "content_block_start" && isObject(value.content_block) && value.content_block.type === "tool_use") {
    const tool = toolParts(state, String(value.index));
    if (typeof value.content_block.id === "string") tool.id = value.content_block.id;
    if (typeof value.content_block.name === "string") tool.name = value.content_block.name;
  }
  if (value.type === "content_block_delta") {
    if (!isObject(value.delta)) throw new MagpieStreamError("malformed Anthropic delta", "protocol");
    if (value.delta.type === "text_delta" && typeof value.delta.text === "string") return { text: value.delta.text };
    if (value.delta.type === "input_json_delta" && typeof value.delta.partial_json === "string") {
      appendArguments(toolParts(state, String(value.index)), value.delta.partial_json);
      return { arguments: !!value.delta.partial_json };
    }
  }
  if (value.type === "message_delta") {
    mergeUsage(state, value.usage);
    if (isObject(value.delta) && typeof value.delta.stop_reason === "string") state.reason = value.delta.stop_reason;
  }
  return { done: value.type === "message_stop" };
}

/** Read Responses deltas, preferring final complete tool arguments over fragmented copies. */
function responsesEvent(state: StreamState, value: Record<string, unknown>, response: Record<string, unknown>): ParsedEvent {
  const id = value.response_id ?? response.id;
  if (!state.id && typeof id === "string") state.id = id;
  if (value.type === "response.output_text.delta" && typeof value.delta === "string") return { text: value.delta };
  if (isObject(value.item) && value.item.type === "function_call") {
    const tool = toolParts(state, String(value.item.id ?? value.output_index));
    if (typeof value.item.call_id === "string") tool.id = value.item.call_id;
    else if (typeof value.item.id === "string") tool.id = value.item.id;
    if (typeof value.item.name === "string") tool.name = value.item.name;
    if (typeof value.item.arguments === "string") tool.arguments = value.item.arguments;
  }
  if (value.type === "response.function_call_arguments.delta" || value.type === "response.function_call_arguments.done") {
    const tool = toolParts(state, String(value.item_id ?? value.output_index));
    if (!tool.id && typeof value.item_id === "string") tool.id = value.item_id;
    if (typeof value.name === "string") tool.name = value.name;
    if (typeof value.arguments === "string") tool.arguments = value.arguments;
    if (typeof value.delta === "string") appendArguments(tool, value.delta);
    return { arguments: Boolean(value.arguments || value.delta) };
  }
  if (value.type === "response.completed") {
    mergeUsage(state, response.usage);
    state.reason = "completed";
    return { done: true };
  }
  return {};
}
