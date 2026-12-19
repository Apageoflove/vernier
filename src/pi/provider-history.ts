import { randomUUID } from 'node:crypto';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { nativeReasoningPayload } from '../chat/model-reasoning.ts';
import type { ModelInfo } from '../chat/types.ts';

type Context = Parameters<ModelRuntime['streamSimple']>[1];
type Assistant = Extract<Context['messages'][number], { role: 'assistant' }>;
const installed = new WeakSet<ModelRuntime>();

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Deduplicate within one assistant's calls, before Pi separates images or fills missing results. */
function uniqueResults(messages: Context['messages']) {
  const answered = new Set<string>();
  const calls = new Set<string>();
  return messages.filter(message => {
    if (message.role === 'assistant' || message.role === 'user') {
      answered.clear();
      calls.clear();
      if (message.role === 'assistant') for (const b of message.content ?? []) if (b.type === 'toolCall') calls.add(b.id);
    }
    if (message.role !== 'toolResult' || !calls.has(message.toolCallId)) return true;
    if (answered.has(message.toolCallId)) return false;
    answered.add(message.toolCallId);
    return true;
  });
}

/** Chat Completions accepts images on user messages. Emit them after all parallel tool
 * results, retaining each originating call ID in the caption. Pi handles lone results. */
function separateParallelImages(messages: Context['messages']) {
  const result: Context['messages'] = [];
  for (let i = 0; i < messages.length;) {
    const first = messages[i++];
    if (first.role !== 'toolResult') { result.push(first); continue; }
    // System updates are transparent to Pi's tool pairing. Collect the entire batch
    // before introducing a user image message, which closes pending calls in Pi.
    const group: Context['messages'] = [first];
    while (['toolResult', 'system'].includes(messages[i]?.role)) group.push(messages[i++]);
    const tools = group.filter(message => message.role === 'toolResult');
    if (tools.length < 2 || !tools.some(m => m.content?.some(b => b.type === 'image'))) {
      result.push(...group);
      continue;
    }
    const attachments: Context['messages'] = [];
    for (const message of group) {
      if (message.role !== 'toolResult') { result.push(message); continue; }
      const images = (message.content ?? []).filter(b => b.type === 'image');
      if (!images.length) { result.push(message); continue; }
      const text = message.content.filter(b => b.type === 'text');
      result.push({ ...message, content: text.length ? text : [{type:'text', text:'(see attached image)'}] });
      attachments.push({ role:'user', timestamp:message.timestamp, content:[
        {type:'text', text:`Images from tool call ${message.toolCallId}:`}, ...images,
      ] });
    }
    result.push(...attachments);
  }
  return result;
}

export function installProviderHistory(runtime: ModelRuntime, findModel?: (provider: string, id: string) => ModelInfo | undefined) {
  if (installed.has(runtime) || typeof runtime.streamSimple !== 'function') return;
  installed.add(runtime);
  const original = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    const info = findModel?.(model.provider, model.id);
    if (info?.reasoning) {
      const requested = options?.reasoning;
      const onPayload = options?.onPayload;
      options = { ...options, onPayload: async (body, source) => {
        const prepared = nativeReasoningPayload(info, requested, body);
        return await onPayload?.(prepared, source) ?? prepared;
      } };
    }
    const unique = uniqueResults(context.messages);
    const responses = model.api === 'openai-responses';
    if (!responses && model.api !== 'openai-completions') return original(model, { ...context, messages: unique }, options);
    let marker: string | undefined;
    let observedEmpty = false;
    const fragments = new Map<number,{id?:string; parts:string[]}>();
    const replayArguments = new Map<string,string>();
    // Pi drops empty thinking blocks. A request-local signature identifies the exact row
    // even when the serializer inserts assistant messages or skips empty turns.
    const history = !responses && model.input.includes('image') ? separateParallelImages(unique) : unique;
    const messages = history.map(message => {
      if (message.role === 'assistant' && message.api === model.api && message.content.some(b => b.type === 'toolCall' && 'rawArguments' in b)) {
        message = {...message,content:message.content.map(block=>{
          if (block.type !== 'toolCall' || !('rawArguments' in block) || typeof block.rawArguments !== 'string') return block;
          // A host rewrite takes precedence over an older wire spelling.
          try { if (JSON.stringify(JSON.parse(block.rawArguments)) !== JSON.stringify(block.arguments)) return block; }
          catch { return block; }
          const token = {rawArgumentsRef:randomUUID()};
          replayArguments.set(JSON.stringify(token),block.rawArguments);
          return {...block,arguments:token};
        })};
      }
      if (responses || message.role !== 'assistant' || message.api !== model.api || message.provider !== model.provider || message.model !== model.id ||
          !('emptyReasoningContent' in message) || message.emptyReasoningContent !== true) return message;
      marker ??= randomUUID();
      const thinkingSignature = JSON.stringify([{ type: 'reasoning.text', text: marker }]);
      return { ...message, content: [...message.content, { type: 'thinking' as const, thinking: '', thinkingSignature }] };
    });
    const source = original(model, { ...context, messages }, {
      ...options,
      onProviderStreamEvent: async (chunk, from) => {
        if (responses && record(chunk) && typeof chunk.output_index === 'number') {
          const index = chunk.output_index;
          const item = chunk.item;
          if (record(item) && item.type === 'function_call' && chunk.type === 'response.output_item.added') {
            fragments.set(index, {id: String(item.call_id) + '|' + String(item.id), parts: [typeof item.arguments === 'string' ? item.arguments : '']});
          }
          const entry = fragments.get(index);
          if (entry) {
            if (chunk.type === 'response.function_call_arguments.delta' && typeof chunk.delta === 'string') entry.parts.push(chunk.delta);
            if (chunk.type === 'response.function_call_arguments.done' && typeof chunk.arguments === 'string') entry.parts = [chunk.arguments];
            if (chunk.type === 'response.output_item.done' && record(item) && typeof item.arguments === 'string' && item.arguments) entry.parts = [item.arguments];
          }
        }
        const delta = record(chunk) && Array.isArray(chunk.choices) ? chunk.choices[0]?.delta : undefined;
        for (const call of delta?.tool_calls ?? []) {
          if (!Number.isInteger(call.index)) continue;
          const entry = fragments.get(call.index) ?? {parts:[]};
          if (call.id) entry.id = call.id;
          if (typeof call.function?.arguments === 'string') entry.parts.push(call.function.arguments);
          fragments.set(call.index,entry);
        }
        if (delta?.reasoning_content === '') observedEmpty = true;
        await options?.onProviderStreamEvent?.(chunk, from);
      },
      onPayload: async (payload, from) => {
        if (replayArguments.size && record(payload) && Array.isArray(payload.messages)) {
          for (const row of payload.messages) for (const call of row.tool_calls ?? []) {
            const raw = replayArguments.get(call.function?.arguments);
            if (raw !== undefined) call.function.arguments = raw;
          }
        }
        if (responses && replayArguments.size && record(payload) && Array.isArray(payload.input)) {
          for (const item of payload.input) {
            if (item.type !== 'function_call') continue;
            const raw = replayArguments.get(item.arguments);
            if (raw !== undefined) item.arguments = raw;
          }
        }
        if (marker && record(payload) && Array.isArray(payload.messages)) {
          for (const row of payload.messages) {
            if (row.role === 'assistant' && row.reasoning_details?.length === 1 && row.reasoning_details[0].text === marker) {
              delete row.reasoning_details;
              row.reasoning_content = '';
            }
          }
        }
        return await options?.onPayload?.(payload, from) ?? payload;
      },
    });
    function finish(message: Assistant) {
      const ordered = [...fragments.values()];
      const byId = new Map(ordered.filter(v=>v.id).map(v=>[v.id,v]));
      let index = 0;
      for (const block of message.content) if (block.type === 'toolCall') {
        const candidate = ordered[index++];
        const entry = byId.get(block.id) ?? (!candidate?.id ? candidate : undefined);
        const raw = entry?.parts.join('');
        if (raw !== undefined && raw !== JSON.stringify(block.arguments)) Object.assign(block,{rawArguments:raw});
        if (!responses && !block.id) block.id = randomUUID();
      }
      if (observedEmpty && !message.content.some(block => block.type === 'thinking' || (block.type === 'toolCall' && block.thoughtSignature))) {
        Object.assign(message, { emptyReasoningContent: true });
      }
      return message;
    }
    const result = source.result.bind(source);
    source.result = async () => finish(await result());
    const iterate = source[Symbol.asyncIterator].bind(source);
    source[Symbol.asyncIterator] = async function* () {
      for await (const event of { [Symbol.asyncIterator]: iterate }) {
        if (!responses && event.type === 'toolcall_end' && !event.toolCall.id) event.toolCall.id = randomUUID();
        if (event.type === 'done') finish(event.message);
        yield event;
      }
    };
    return source;
  };
}
