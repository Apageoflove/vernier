import type {
  AgentContext, AgentToolCall, AgentToolResult,
} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-agent-core/dist/index.js';
import { runToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js';
import type { AssistantMessage } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import {
  type ExtensionAPI, type ExtensionFactory, ExtensionRunner, type ToolCallEvent,
  createEventBus, createExtensionRuntime, ModelRegistry, SessionManager,
  type ModelRuntime, type ToolDefinition, type ToolResultEvent, wrapRegisteredTool,
} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';

import { loadExtensionFromFactory } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js';

export type ToolHookRegistration = Pick<ExtensionAPI,
  'on' | 'registerTool' | 'getActiveTools' | 'getAllTools' | 'setActiveTools'>;
export type RegisterToolHooks = (api: ToolHookRegistration) => ReturnType<ExtensionFactory>;

const writerTools = ['read', 'grep', 'find', 'ls', 'edit', 'write', 'report'] as const;
type WriterTool = typeof writerTools[number];
const isWriterTool = (name: string): name is WriterTool => writerTools.some(tool => tool === name);

export type ToolDescriptor = Pick<ToolDefinition,
  'name' | 'label' | 'description' | 'parameters' | 'outputSchema' | 'constrainedSampling' |
  'promptSnippet' | 'promptGuidelines' | 'executionMode'>;
export type ToolRequest = { toolCallId: string; name: string; args: AgentToolCall['arguments'] };
export type ToolReply = { result: AgentToolResult<unknown>; status: 'done' | 'error' | 'denied' };

type ToolHost = {
  assistantMessage(): AssistantMessage;
  context: AgentContext;
  isDenied(id: string): boolean;
  start(request: ToolRequest): void;
  update(request: ToolRequest, partial: AgentToolResult<unknown>): void;
  // Complete the host translator synchronously, including finalizeWrite, before replying.
  end(request: ToolRequest, reply: ToolReply): void;
};

export async function createWriterToolRunner(factory: RegisterToolHooks, cwd: string, models: ModelRuntime, hooks: {
  abort(): void;
  signal: AbortSignal;
}) {
  const runtime = createExtensionRuntime();
  const extension = await loadExtensionFromFactory(factory, cwd, createEventBus(), runtime);
  const runner = new ExtensionRunner([extension], runtime, cwd, SessionManager.inMemory(cwd), new ModelRegistry(models));
  const unavailable = (): never => { throw new Error('Writer extension operation unavailable'); };
  const registered = runner.getAllRegisteredTools().map(({ definition, sourceInfo }) => ({
    sourceInfo, exposure: definition.exposure ?? 'direct', name: definition.name, description: definition.description, parameters: definition.parameters,
  }));
  const names = registered.map(tool => tool.name);
  runner.bindCore({
    sendMessage: unavailable, sendUserMessage: unavailable, appendEntry: unavailable,
    setSessionName: unavailable, getSessionName: () => undefined, setLabel: unavailable,
    getActiveTools: () => names.slice(), getAllTools: () => registered.slice(), getSettings: unavailable,
    setActiveTools(selected) {
      if (selected.length !== names.length || !names.every(name => selected.includes(name))) {
        throw new Error('Writer tool capabilities cannot change in enforcement hooks');
      }
    },
    refreshTools: unavailable, getCommands: () => [], setModel: unavailable,
    getThinkingLevel: () => 'off', setThinkingLevel: unavailable,
  }, {
    getModel: () => undefined, getScopedModels: () => [], isIdle: () => false, isProjectTrusted: () => false,
    getSignal: () => hooks.signal, abort: hooks.abort, hasPendingMessages: () => false, shutdown: hooks.abort,
    getContextUsage: () => undefined, compact: unavailable, getSystemPrompt: () => '',
  });
  runner.onError(hooks.abort);
  return runner;
}

export function createHostToolBridge(runner: ExtensionRunner, selected: readonly string[], host: ToolHost) {
  const registered = new Map(runner.getAllRegisteredTools().map(entry => [entry.definition.name, entry]));
  const entries = new Map(selected.map(name => {
    const entry = registered.get(name);
    if (!isWriterTool(name) || !entry) throw new Error(`Missing or unsupported writer definition: ${name}`);
    return [name, entry] as const;
  }));
  const descriptors: ToolDescriptor[] = [...entries.values()].map(({ definition: tool }) => ({
    name: tool.name, label: tool.label, description: tool.description, parameters: tool.parameters,
    outputSchema: tool.outputSchema, constrainedSampling: tool.constrainedSampling,
    promptSnippet: tool.promptSnippet, promptGuidelines: tool.promptGuidelines, executionMode: tool.executionMode,
  }));

  let tail: Promise<unknown> = Promise.resolve();
  async function execute(request: ToolRequest, signal: AbortSignal): Promise<ToolReply> {
    const entry = isWriterTool(request.name) ? entries.get(request.name) : undefined;
    const call: AgentToolCall = { type: 'toolCall', id: request.toolCallId, name: request.name, arguments: request.args };
    if (!entry) return {
      status: 'error',
      result: { content: [{ type: 'text', text: `Tool ${request.name} not found` }], details: {}, isError: true },
    };
    let blocked = false;
    host.start(request);
    const outcome = await runToolCall(call, {
      tools: [wrapRegisteredTool(entry, runner)], signal,
      assistantMessage: host.assistantMessage(), context: host.context,
      beforeToolCall: async ({ toolCall, args }) => {
        const event: ToolCallEvent = { type: 'tool_call', toolName: toolCall.name, toolCallId: toolCall.id, input: args as Record<string, unknown> };
        const decision = await runner.emitToolCall(event);
        blocked = decision?.block === true;
        return decision;
      },
      afterToolCall: ({ toolCall, args, result, isError }) => {
        const event: ToolResultEvent = {
          type: 'tool_result', toolName: toolCall.name, toolCallId: toolCall.id, input: args as Record<string, unknown>,
          content: result.content, details: result.details, isError, usage: result.usage,
          ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
        };
        return runner.emitToolResult(event);
      },
      onUpdate: partial => host.update(request, partial),
    });
    const reply: ToolReply = {
      status: blocked || host.isDenied(call.id) ? 'denied' : outcome.isError ? 'error' : 'done',
      result: { ...outcome.result, isError: outcome.isError },
    };
    host.end(request, reply);
    return reply;
  }

  return {
    descriptors,
    // Admission, duplicate detection, and cancellation ownership live in the supervisor IPC listener.
    dispatch(request: ToolRequest, signal: AbortSignal): Promise<ToolReply> {
      const task = tail.then(() => execute(request, signal));
      tail = task.catch(() => undefined);
      return task;
    },
    async drain() { await tail; },
  };
}
