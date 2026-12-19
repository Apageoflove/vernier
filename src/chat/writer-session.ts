import { fileURLToPath } from 'node:url';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { normalizeContext, type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type ThinkingLevel, type TranscriptContext } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { buildSystemPrompt } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
import { redact } from '../security/policy.ts';
import { createHostToolBridge, createWriterToolRunner, type RegisterToolHooks } from './writer-tools.ts';
import { startWriter, type WriterOperation } from './writer-rpc/host.mjs';

const sdk = fileURLToPath(new URL('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent', import.meta.url));
const adapter = fileURLToPath(new URL('./writer-rpc/adapter.mjs', import.meta.url));
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export async function createWriterSession(options: {
  cwd: string;
  dir: string;
  deadline: number;
  systemPrompt: string;
  thinkingLevel: ThinkingLevel | 'off';
  model: Model<Api>;
  runtime: ModelRuntime;
  factory: RegisterToolHooks;
  tools: string[];
  signal: AbortSignal;
  stream(context: TranscriptContext, options: SimpleStreamOptions): ReturnType<ModelRuntime['streamSimple']> | Promise<ReturnType<ModelRuntime['streamSimple']>>;
  event(event: unknown): void;
  denied(id: string): boolean;
  markDenied(id: string): void;
}) {
  const cancelled = new AbortController();
  const signal = AbortSignal.any([options.signal, cancelled.signal]);
  signal.throwIfAborted();
  const runner = await createWriterToolRunner(options.factory, options.cwd, options.runtime, {
    signal, abort: () => cancelled.abort(),
  });
  let assistant: AssistantMessage | undefined;
  const activeToolIds = new Set<string>();
  const bridge = createHostToolBridge(runner, options.tools, {
    assistantMessage() {
      if (!assistant) throw new Error('Writer tool requested before assistant response');
      return assistant;
    },
    context: { messages: [] }, isDenied: options.denied,
    start(request) {
      activeToolIds.add(request.toolCallId);
      options.event({ type: 'tool_execution_start', ...request, toolName: request.name });
    },
    update(request, partialResult) {
      options.event({ type: 'tool_execution_update', toolCallId: request.toolCallId, partialResult });
    },
    end(request, reply) {
      if (reply.status === 'denied') options.markDenied(request.toolCallId);
      options.event({ type: 'tool_execution_end', toolCallId: request.toolCallId, isError: reply.status !== 'done', result: reply.result });
    },
  });
  async function modelRequest(payload: unknown, operation: WriterOperation) {
    const request = record(payload);
    const transcript = record(request?.context);
    if (!request || !transcript || !Array.isArray(transcript.messages) || Object.keys(transcript).some(key => key !== 'messages')) {
      throw new Error('Invalid writer model transcript');
    }
    const max = request.maxTokens;
    if (max !== undefined && (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 1)) throw new Error('Invalid writer maxTokens');
    const stream = await options.stream(normalizeContext({ messages: transcript.messages }), {
      signal: AbortSignal.any([signal, operation.signal]),
      reasoning: options.thinkingLevel === 'off' ? undefined : options.thinkingLevel,
      maxTokens: typeof max === 'number' ? Math.min(max, options.model.maxTokens) : options.model.maxTokens,
    });
    let byteCount = 0;
    for await (const event of stream) {
      if (event.type === 'done') {
        assistant = await stream.result();
        options.event({ type: 'message_end', message: event.message });
        return event;
      }
      if (event.type === 'error') {
        const error = { ...event.error, errorMessage: redact(event.error.errorMessage ?? 'Writer model failed') };
        options.event({ type: 'message_end', message: error });
        return { ...event, error };
      }
      const { partial, ...delta } = event;
      if (event.type === 'start') options.event({ type: 'message_start', message: { role: 'assistant' } });
      else options.event({ type: 'message_update', assistantMessageEvent: delta });
      const wire = event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta' ? delta : event;
      byteCount += Buffer.byteLength(JSON.stringify(wire));
      if (byteCount > 8 * 1024 * 1024) throw new Error('Writer model response exceeds transport limit');
      await operation.emit(wire);
    }
    throw new Error('Writer model ended without settlement');
  }
  await runner.emit({ type: 'session_start', reason: 'startup' });
  const startupMs = Math.min(30_000, options.deadline - Date.now());
  if (startupMs < 1) throw new Error('Writer deadline expired before startup');
  const child = await startWriter({
    sdk, adapter, sessionDir: options.dir, signal, startupMs, model: options.model, tools: bridge.descriptors,
    systemPrompt: options.systemPrompt, thinkingLevel: options.thinkingLevel,
    handlers: {
      model: modelRequest,
      async tool(request, operation) {
        const toolSignal = AbortSignal.any([signal, operation.signal]);
        if (!record(request.args)) throw new Error('Invalid writer tool arguments');
        const call = assistant?.content.find(part => part.type === 'toolCall' && part.id === request.toolCallId && part.name === request.name);
        if (call?.type !== 'toolCall') throw new Error('Writer tool is not in the active assistant response');
        toolSignal.throwIfAborted();
        return (await bridge.dispatch({ ...request, args: structuredClone(call.arguments) }, toolSignal)).result;
      },
      async hook(raw) {
        const event = record(raw);
        if (!event) throw new Error('Invalid writer lifecycle event');
        if (event.type === 'before_agent_start' && typeof event.prompt === 'string' && typeof event.systemPrompt === 'string') {
          const result = await runner.emitBeforeAgentStart({ messageType: 'user', prompt: event.prompt }, {
            cwd: options.cwd, selectedTools: options.tools, forceSystemPrompt: event.systemPrompt,
          });
          return { systemPrompt: buildSystemPrompt(result.systemPromptOptions), message: result.messages[0] };
        }
        if (event.type === 'turn_start') {
          if (!Number.isSafeInteger(event.turnIndex) || !Number.isSafeInteger(event.timestamp)) throw new Error('Invalid writer turn start');
          await runner.emit({ type: 'turn_start', turnIndex: Number(event.turnIndex), timestamp: Number(event.timestamp) });
          return;
        }
        if (event.type === 'turn_end' || event.type === 'agent_before_settle') {
          const result = await runner.emitBoundary(event as Parameters<typeof runner.emitBoundary>[0], () => ({ contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true }));
          return { continue: result.continue, entries: result.entries };
        }
        throw new Error('Unsupported writer lifecycle event');
      },
    },
    onEvent(raw) {
      const event = record(raw);
      if (!event) throw new Error('Invalid writer event');
      if (typeof event.toolCallId === 'string' && event.type === 'tool_execution_end') {
        if (activeToolIds.delete(event.toolCallId)) return;
        options.event({ type: 'tool_execution_start', toolCallId: event.toolCallId, toolName: event.toolName, args: {} });
      } else if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update') return;
      options.event(event);
    },
  });
  let active: string | undefined;
  let acknowledged: Promise<{ runId: string; sessionId: string }> | undefined;
  const abort = () => { if (active) void child.abort(active).catch(() => undefined); };
  signal.addEventListener('abort', abort);
  return {
    ready: child.ready,
    state: { tools: bridge.descriptors }, systemPrompt: options.systemPrompt,
    getContextUsage: () => undefined,
    getLastAssistantText: () => '',
    async prompt(text: string) {
      signal.throwIfAborted();
      try {
        acknowledged = child.prompt(text, { deadline: options.deadline });
        const prompt = await acknowledged;
        active = prompt.runId;
        if (signal.aborted) abort();
        const result = await child.settle(active);
        if (result.status === 'failed') throw new Error(result.error ?? 'Writer process failed');
        if (result.status !== 'completed') throw new Error('Writer process cancelled');
      } finally { acknowledged = undefined; active = undefined; }
    },
    async steer(text: string) {
      await acknowledged;
      if (!active || signal.aborted) throw new Error('Writer is not accepting messages');
      await child.steer(active, text);
    },
    async close() {
      signal.removeEventListener('abort', abort);
      try { await child.close(); }
      finally {
        await bridge.drain();
        await runner.emit({ type: 'session_shutdown', reason: 'quit' });
      }
    },
  };
}
