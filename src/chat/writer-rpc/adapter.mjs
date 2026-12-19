import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function createWriterBridge({ sdk, request }) {
  const { createAssistantMessageEventStream } = await import(pathToFileURL(join(sdk,
    'node_modules/@earendil-works/pi-ai/dist/index.js')).href);
  const { createEditToolDefinition } = await import(pathToFileURL(join(sdk, 'dist/index.js')).href);
  return {
    prepareToolArguments: { edit: createEditToolDefinition(process.cwd()).prepareArguments },
    projectEvent(event) {
      switch (event.type) {
        case 'message_start':
        case 'message_update':
        case 'message_end':
          return;
        case 'tool_execution_start':
        case 'tool_execution_end':
        case 'turn_start':
        case 'turn_end':
          return event;
        default:
          return { type: event.type };
      }
    },
    stream(model, context, options) {
      const stream = createAssistantMessageEventStream();
      let partial;
      const onUpdate = event => {
        if (event.partial) partial = event.partial;
        else if (partial) {
          const part = partial.content[event.contentIndex];
          if (event.type === 'text_delta' && part?.type === 'text') part.text += event.delta;
          if (event.type === 'thinking_delta' && part?.type === 'thinking') part.thinking += event.delta;
        }
        stream.push({ ...event, partial });
      };
      void (async () => {
        try {
          const terminal = await request('model', { context, maxTokens: options?.maxTokens, reasoning: options?.reasoning }, {
            signal: options?.signal, onUpdate,
          });
          if (!['done', 'error'].includes(terminal?.type)) throw new Error('Missing model settlement');
          stream.push(terminal);
        } catch {
          const reason = options?.signal?.aborted ? 'aborted' : 'error';
          stream.push({ type: 'error', reason, error: {
            role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: reason, errorMessage: 'Writer model bridge interrupted', timestamp: Date.now(),
          } });
        }
      })();
      return stream;
    },
  };
}
