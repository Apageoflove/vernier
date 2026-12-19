/** Use the pinned pi SDK with explicitly registered tools and models. */
import assert from "node:assert/strict";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { redact } from '../security/policy.ts';
import { inWorkZone } from '../platform.ts';
import { installProviderHistory } from './provider-history.ts';
import { PublicStream, toolFailed, type Interaction } from './progress.ts';

import { createAgentSession, createExtensionRuntime, ModelRuntime, SessionManager, SettingsManager, type ResourceLoader, type ToolDefinition } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, type FauxProviderHandle } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js";
import { Type } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs";

/** Magpie API shape supported by this controlled host. */
import type { MagpieEndpoint } from '../provider/magpie-endpoints.ts';
export type { MagpieEndpoint } from '../provider/magpie-endpoints.ts';

export type PiFauxModel = { kind: "faux"; responses: ReadonlyArray<string | { name: string; arguments: Parameters<typeof fauxToolCall>[1] }> };
export type PiMagpieModel = {
  kind: "magpie";
  id: string;
  endpoint: MagpieEndpoint;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
};
export type PiModel = PiFauxModel | PiMagpieModel;

export type PiToolCallbacks = {
  readFile: (input: { path: string }) => Promise<{ path: string; text: string; hash?: string }>;
  listDir?: (input: { path: string }) => Promise<{ path: string; entries: string[]; truncated: boolean }>;
  grep?: (input: { pattern: string; path?: string; glob?: string }) => Promise<{ matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }>;
  applyEdit?: (input: { path: string; text: string; expectedHash?: string }) => Promise<{ path: string; text: string; expectedHash?: string }>;
};

export type PiToolName = "read_file" | "list_dir" | "grep" | "apply_edit";

export type PiToolEvent = { name: PiToolName; path: string; ok: boolean; text: string };

/** Why a turn stopped early: no session event for the idle window, the caller's signal, or the overall cap. */
export type PiAbortReason = 'idle' | 'caller' | 'safety-cap';

export type PiUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
};

export type RunPiTurnResult = {
  text: string;
  toolEvents: PiToolEvent[];
  usage?: PiUsage;
  aborted: boolean;
  abortReason?: PiAbortReason;
  providerRequestIds: string[];
  session: {
    provider: string;
    usedFauxCreateAgentSession: boolean;
    toolNames: string[];
    builtinToolsRegistered: boolean;
    aborted: boolean;
  };
};

const magpieProviderId = "magpie-live";
const defaultMagpieUrl = "http://127.0.0.1:3425";
const defaultIdleTimeoutMs = 180_000;
const hostToolNames = new Set<string>(["read_file", "list_dir", "grep", "apply_edit"]);
const magpieApiKeyEnvironmentVariable = "MAGPIE_API_KEY";
const supportedEndpoints = new Set<MagpieEndpoint>(["openai-completions", "anthropic-messages", "openai-responses"]);

const readFileSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
});
const listDirSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
});
const grepSchema = Type.Object({
  pattern: Type.String({ minLength: 1, maxLength: 500 }),
  path: Type.Optional(Type.String({ minLength: 1 })),
  glob: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
});
const applyEditSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  text: Type.String(),
  expectedHash: Type.Optional(Type.String()),
});

type SessionLike = {
  subscribe: (listener: (event: unknown) => void) => () => void;
  prompt: (text: string) => Promise<void>;
  abort: () => Promise<void>;
  dispose: () => void;
  getLastAssistantText: () => string | undefined;
  getActiveToolNames: () => string[];
  getSessionStats: () => { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number }; cost: number };
};

type AssistantMessageLike = {
  role: "assistant";
  content: Array<{ type: string; text?: string; thinking?: string; name?: string; arguments?: unknown; id?: string }>;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    cost: { total: number };
  };
  stopReason?: string;
  errorMessage?: string;
  responseId?: string;
};

type ToolResultLike = {
  role: "toolResult";
  toolName: string;
  content: Array<{ type: string; text?: string }>;
  isError: boolean;
};

type PiToolDefinition = ToolDefinition;

/** Describe the controlled tools without creating a model session. */
export function describePiTools(callbacks?: PiToolCallbacks): Array<{
  name: PiToolName;
  input: Record<string, string>;
  annotations: { readOnlyHint?: boolean; idempotentHint?: boolean };
}> {
  if (!callbacks) return [];
  const entries: ReturnType<typeof describePiTools> = [
    {
      name: "read_file",
      input: { path: "string" },
      annotations: { readOnlyHint: true },
    },
  ];
  if (callbacks.listDir) entries.push({ name: "list_dir", input: { path: "string" }, annotations: { readOnlyHint: true } });
  if (callbacks.grep) entries.push({ name: "grep", input: { pattern: "string", path: "string", glob: "string" }, annotations: { readOnlyHint: true } });
  if (callbacks.applyEdit) entries.push({
      name: "apply_edit",
      input: { path: "string", text: "string", expectedHash: "string" },
      annotations: { idempotentHint: true },
  });
  return entries;
}

function requireEPath(path: string, label: string): void {
  if (!isAbsolute(path) || !inWorkZone(path)) {
    throw new Error(`${label} must stay outside the protected roots: ${path}`);
  }
}

async function assertRealEPath(path: string, label: string): Promise<void> {
  requireEPath(path, label);
  let current = path;
  while (true) {
    const stats = await lstat(current).catch(() => undefined);
    if (stats) {
      if (stats.isSymbolicLink()) {
        throw new Error(`${label} contains a symbolic link or junction: ${current}`);
      }
      const resolved = await realpath(current);
      requireEPath(resolved, `${label} resolved path`);
      break;
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(`${label} has no existing ancestor: ${path}`);
    }
    current = parent;
  }
}

function eventMessage(event: unknown): AssistantMessageLike | ToolResultLike | undefined {
  if (typeof event !== "object" || event === null || !("message" in event)) return undefined;
  const message = (event as { message: unknown }).message;
  if (typeof message !== "object" || message === null) return undefined;
  if ((message as { role?: unknown }).role === "assistant") return message as AssistantMessageLike;
  if ((message as { role?: unknown }).role === "toolResult") return message as ToolResultLike;
  return undefined;
}

function createReadFileTool(callbacks: PiToolCallbacks): PiToolDefinition {
  return {
    name: "read_file",
    label: "Read file",
    description: "Read a file through the host-controlled callback. The model cannot access the filesystem directly.",
    parameters: readFileSchema,
    annotations: { readOnlyHint: true },
    execute: async (_toolCallId, params) => {
      if (!params || typeof params !== "object" || !("path" in params) || typeof params.path !== "string") throw new Error("invalid read path");
      const result = await callbacks.readFile({ path: params.path });
      return {
        content: [{ type: "text", text: result.hash ? `sha256: ${result.hash}\n${result.text}` : result.text }],
        details: { path: result.path },
        structuredContent: { path: result.path, text: result.text, hash: result.hash ?? null },
      };
    },
  };
}

function createListDirTool(listDir: NonNullable<PiToolCallbacks["listDir"]>): PiToolDefinition {
  return {
    name: "list_dir",
    label: "List directory",
    description: "List one directory inside the project (folders end with /). node_modules and .git are skipped; at most 500 entries.",
    parameters: listDirSchema,
    annotations: { readOnlyHint: true },
    execute: async (_toolCallId, params) => {
      if (!params || typeof params !== "object" || !("path" in params) || typeof params.path !== "string") throw new Error("invalid directory path");
      const result = await listDir({ path: params.path });
      const text = [...result.entries, ...(result.truncated ? ["…（已截断）"] : [])].join("\n") || "（空目录）";
      return { content: [{ type: "text", text }], details: { path: result.path } };
    },
  };
}

function createGrepTool(grep: NonNullable<PiToolCallbacks["grep"]>): PiToolDefinition {
  return {
    name: "grep",
    label: "Search files",
    description: "Search project text files with a JavaScript regular expression. Optional path narrows the folder, glob filters file names (e.g. **/*.ts). At most 200 matches; files over 1 MB, node_modules and .git are skipped.",
    parameters: grepSchema,
    annotations: { readOnlyHint: true },
    execute: async (_toolCallId, params) => {
      if (!params || typeof params !== "object" || !("pattern" in params) || typeof params.pattern !== "string") throw new Error("invalid grep pattern");
      const path = "path" in params && typeof params.path === "string" ? params.path : undefined;
      const glob = "glob" in params && typeof params.glob === "string" ? params.glob : undefined;
      const result = await grep({ pattern: params.pattern, path, glob });
      const lines = result.matches.map((match) => `${match.path}:${match.line}: ${match.text}`);
      const text = [...lines, ...(result.truncated ? ["…（结果已截断）"] : [])].join("\n") || "（没有匹配）";
      return { content: [{ type: "text", text }], details: { matches: result.matches.length } };
    },
  };
}

function createApplyEditTool(applyEdit: NonNullable<PiToolCallbacks["applyEdit"]>): PiToolDefinition {
  return {
    name: "apply_edit",
    label: "Apply edit",
    description: "Apply a full-file edit through the host-controlled callback. The model cannot write the filesystem directly.",
    parameters: applyEditSchema,
    annotations: { idempotentHint: true },
    execute: async (_toolCallId, params) => {
      if (!params || typeof params !== "object" || !("path" in params) || typeof params.path !== "string" ||
          !("text" in params) || typeof params.text !== "string") throw new Error("invalid edit arguments");
      const expectedHash = "expectedHash" in params ? params.expectedHash : undefined;
      if (expectedHash !== undefined && typeof expectedHash !== "string") throw new Error("invalid edit hash");
      const result = await applyEdit({
        path: params.path,
        text: params.text,
        expectedHash,
      });
      return {
        content: [{ type: "text", text: `Edited ${result.path}` }],
        details: { path: result.path, expectedHash: result.expectedHash },
        structuredContent: { path: result.path, expectedHash: result.expectedHash ?? null },
      };
    },
  };
}

function createTools(callbacks: PiToolCallbacks | undefined): PiToolDefinition[] {
  if (!callbacks) return [];
  return [
    createReadFileTool(callbacks),
    ...(callbacks.listDir ? [createListDirTool(callbacks.listDir)] : []),
    ...(callbacks.grep ? [createGrepTool(callbacks.grep)] : []),
    ...(callbacks.applyEdit ? [createApplyEditTool(callbacks.applyEdit)] : []),
  ];
}

function emptyResourceLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

/** Resolve the gateway root, letting HARNESS_MAGPIE_URL point at another local gateway. */
function magpieUrl(): string {
  const value = process.env.HARNESS_MAGPIE_URL?.trim() || defaultMagpieUrl;
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("HARNESS_MAGPIE_URL must be an http(s) URL");
  return value.replace(/\/+$/, "");
}

function magpieApiKey(): string | undefined {
  const value = process.env[magpieApiKeyEnvironmentVariable];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function createModelRuntime(model: PiModel): Promise<{ runtime: ModelRuntime; faux?: FauxProviderHandle }> {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  if (model.kind === "magpie") {
    installProviderHistory(runtime);
    if (!supportedEndpoints.has(model.endpoint)) {
      throw new Error(`unsupported Magpie endpoint: ${model.endpoint}`);
    }
    const apiKey = magpieApiKey();
    if (!apiKey) {
      throw new Error(`Magpie API key is not configured in ${magpieApiKeyEnvironmentVariable}`);
    }
    await runtime.registerProvider(magpieProviderId, {
      name: "Magpie",
      baseUrl: model.endpoint === 'anthropic-messages' ? magpieUrl() : `${magpieUrl()}/v1`,
      apiKey,
      authHeader: true,
      api: model.endpoint,
      models: [
        {
          id: model.id,
          name: model.id,
          api: model.endpoint,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: model.reasoning,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
        },
      ],
    });
    const registered = runtime.getModel(magpieProviderId, model.id);
    assert.ok(registered, `Magpie model was not registered: ${model.id}`);
    return { runtime };
  }
  const faux = fauxProvider({
    provider: "faux",
    api: "faux",
    tokensPerSecond: 20,
    models: [{ id: "faux-1", reasoning: false, input: ["text"] }],
  });
  runtime.registerNativeProvider(faux.provider);
  return { runtime, faux };
}

/** Finish a test tool turn with a separate deterministic assistant response. */
function fauxResponseSteps(model: PiFauxModel): ReturnType<typeof fauxAssistantMessage>[] {
  const responses = model.responses.map((response) => typeof response === 'string'
    ? fauxAssistantMessage(response)
    : fauxAssistantMessage(fauxToolCall(response.name, response.arguments), { stopReason: 'toolUse' }));
  if (typeof model.responses.at(-1) !== 'string') responses.push(fauxAssistantMessage('工具调用完成。'));
  return responses;
}

function textFromMessages(messages: AssistantMessageLike[]): string {
  const last = messages.at(-1);
  if (!last) return "";
  return last.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}

async function prepareRuntimeDir(runtimeDir: string): Promise<void> {
  await assertRealEPath(runtimeDir, "runtime directory");
  await mkdir(runtimeDir, { recursive: true });
}

/** Run one controlled pi turn. */
export async function runPiTurn(input: {
  cwd: string;
  runtimeDir: string;
  prompt: string;
  systemPrompt: string;
  model: PiModel;
  tools?: PiToolCallbacks;
  signal?: AbortSignal;
  /** Abort when no session event (text, thinking, tool progress) arrives for this long. */
  idleTimeoutMs?: number;
  /** Abort the whole turn after this long regardless of activity. */
  maxDurationMs?: number;
  onProgress?: Interaction['onProgress'];
}): Promise<RunPiTurnResult> {
  requireEPath(input.cwd, "working directory");
  await assertRealEPath(input.cwd, "working directory");
  await prepareRuntimeDir(input.runtimeDir);
  const assistantMessages: AssistantMessageLike[] = [];
  const toolEvents: PiToolEvent[] = [];
  const activePaths = new Map<string,string>();
  let sessionAborted = false;
  let abortReason: RunPiTurnResult['abortReason'];
  const { runtime: modelRuntime, faux } = await createModelRuntime(input.model);
  const progress = input.onProgress ? new PublicStream(input.onProgress) : undefined;
  if (progress) {
    const original = modelRuntime.streamSimple.bind(modelRuntime);
    modelRuntime.streamSimple = (model, context, options) => {
      progress.beginRequest();
      return original(model, context, {
        ...options,
        reasoning: model.reasoning && model.api === 'openai-responses' && !options?.reasoning ? 'medium' : options?.reasoning,
        onProviderStreamEvent: async (data, source) => {
          if (source.api === 'openai-responses') progress.provider(data);
          await options?.onProviderStreamEvent?.(data, source);
        },
      });
    };
  }
  if (faux && input.model.kind === "faux") faux.setResponses(fauxResponseSteps(input.model));

  const model = input.model.kind === "faux"
    ? modelRuntime.getModel("faux", "faux-1")
    : modelRuntime.getModel(magpieProviderId, input.model.id);
  assert.ok(model, "model was not available");

  const tools = createTools(input.tools);
  if (progress) tools.push({
    name: 'report_progress', label: '工作说明', description: '向操作员发送一句公开的工作说明，概述接下来要检查什么或已经核实了什么。',
    parameters: Type.Object({ note: Type.String({ minLength: 1, maxLength: 360 }) }),
    execute: async (id, args) => {
      if (!args || typeof args !== 'object' || !('note' in args) || typeof args.note !== 'string' || !args.note.trim() || args.note.length > 360) throw new Error('工作说明须为 1–360 个字符');
      progress.note(id, args.note.trim());
      return {content:[{type:'text',text:'已显示工作说明。'}],details:{}};
    },
  });
  const { session } = await createAgentSession({
    cwd: input.cwd,
    agentDir: input.runtimeDir,
    model,
    modelRuntime,
    resourceLoader: emptyResourceLoader(input.systemPrompt),
    settingsManager: SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
    sessionManager: SessionManager.inMemory(input.cwd),
    customTools: tools,
    tools: tools.map(({ name }) => name),
  });
  const piSession = session as unknown as SessionLike;
  const toolNames = piSession.getActiveToolNames();
  let sessionStats: ReturnType<SessionLike["getSessionStats"]> | undefined;
  const abortOnSignal = () => {
    abortReason ??= 'caller';
    void piSession.abort().catch(() => undefined);
  };
  input.signal?.addEventListener("abort", abortOnSignal, { once: true });
  const stopFor = (reason: PiAbortReason) => () => {
    abortReason ??= reason;
    void piSession.abort().catch(() => undefined);
  };
  const idleTimeoutMs = input.idleTimeoutMs ?? defaultIdleTimeoutMs;
  let idleTimer = setTimeout(stopFor('idle'), idleTimeoutMs);
  const capTimer = input.maxDurationMs === undefined ? undefined : setTimeout(stopFor('safety-cap'), input.maxDurationMs);

  const unsubscribe = piSession.subscribe((event) => {
    if (abortReason === undefined) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(stopFor('idle'), idleTimeoutMs);
    }
    progress?.session(event);
    if(typeof event==='object'&&event!==null&&'type' in event&&event.type==='tool_execution_start'){
      const start=event as {toolName?:string;toolCallId?:string;args?:{path?:string}};
      if(hostToolNames.has(String(start.toolName))&&start.toolCallId&&typeof start.args?.path==='string')activePaths.set(start.toolCallId,redact(start.args.path));
    }
    const message = eventMessage(event);
    if (message && message.role === "assistant") {
      assistantMessages.push(message);
      if (message.stopReason === "aborted") sessionAborted = true;
    }
    if (typeof event === "object" && event !== null && (event as { type?: string }).type === "tool_execution_end") {
      const toolEvent = event as { toolName: string; toolCallId?:string; args?: { path?: string }; result?: { content?: Array<{ type: string; text?: string }> } };
      if (!hostToolNames.has(toolEvent.toolName)) return;
      const id=toolEvent.toolCallId??'';
      const path = activePaths.get(id) ?? redact(toolEvent.args?.path??'');
      activePaths.delete(id);
      const text = toolEvent.result?.content?.map((block) => block.text ?? "").join("\n") ?? "";
      toolEvents.push({ name: toolEvent.toolName as PiToolName, path, ok: !toolFailed(toolEvent), text });
    }
  });

  try {
    if (!input.signal?.aborted) await piSession.prompt(input.prompt);
    sessionStats = piSession.getSessionStats();
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(capTimer);
    unsubscribe();
    input.signal?.removeEventListener("abort", abortOnSignal);
    piSession.dispose();
  }

  if (input.signal?.aborted) abortReason ??= 'caller';
  sessionAborted ||= abortReason !== undefined;
  const last = assistantMessages.at(-1);
  if (!sessionAborted && last?.stopReason === 'error') {
    throw new Error(redact(last.errorMessage ?? 'Magpie model request failed').slice(0, 1200));
  }
  return {
      text: piSession.getLastAssistantText() ?? textFromMessages(assistantMessages),
      toolEvents,
      usage: sessionStats ? {
        input: sessionStats.tokens.input,
        output: sessionStats.tokens.output,
        cacheRead: sessionStats.tokens.cacheRead,
        cacheWrite: sessionStats.tokens.cacheWrite,
        totalTokens: sessionStats.tokens.totalTokens || (
          sessionStats.tokens.input +
          sessionStats.tokens.output +
          sessionStats.tokens.cacheRead +
          sessionStats.tokens.cacheWrite
        ),
        cost: sessionStats.cost,
      } : undefined,
      aborted: sessionAborted,
      abortReason,
      providerRequestIds: [...new Set(assistantMessages.flatMap((message) =>
        typeof message.responseId === 'string' && message.responseId ? [message.responseId] : [],
      ))],
      session: {
        provider: input.model.kind === "faux" ? "faux" : magpieProviderId,
        usedFauxCreateAgentSession: input.model.kind === "faux",
        toolNames,
        builtinToolsRegistered: false,
        aborted: sessionAborted,
      },
  };
}
