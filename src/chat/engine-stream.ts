import { randomUUID } from 'node:crypto';
import { PublicStream } from '../pi/progress.ts';
import { redact } from '../security/policy.ts';
import { stripShellPrelude } from './shell-env.ts';
import type { TurnBlock } from './types.ts';

const resultLimit = 8000;

/** Upsert target for streamed blocks (a running turn or a child session). */
export type Sink = {
  get(id: string): TurnBlock | undefined;
  ids(): string[];
  upsert(block: TurnBlock): void;
  delta(id: string, text: string): void;
  touch(): void;
  /** Tool execution brackets; the idle watchdog is paused while any tool runs. */
  toolStart(): void;
  toolEnd(): void;
};

// ---- pi event translation ----

export type AssistantLike = {
  role: 'assistant';
  model?: string;
  content?: Array<{ type: string; text?: string; thinking?: string }>;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } };
  stopReason?: string;
  errorMessage?: string;
};

export type Translator = {
  handle(event: unknown): void;
  beginRequest(): void;
  provider(data: unknown, api: string): void;
};

/** Turn pi session events into upserted blocks on whatever sink is current. */
export function createTranslator(hooks: {
  sink: () => Sink | null;
  isDenied: (toolCallId: string) => boolean;
  isSkipped?: (toolCallId: string) => boolean;
  onFirstOutput?: (toolCallId: string) => void;
  onToolEnd: (toolCallId: string, failed: boolean) => void;
  onAssistantEnd: (message: AssistantLike) => void;
  /** S3: a tool call started; the returned function runs when it ends, however it ends. */
  onToolStart?: (toolCallId: string, toolName: string) => (() => void) | undefined;
}): Translator {
  let msg = randomUUID();
  const summaries = new Map<string, { text: string; done: boolean }>();
  /** S3: cleanup returned by onToolStart, run when the call ends however it ends. */
  const toolReleases = new Map<string, () => void>();
  const publicStream = new PublicStream((item) => { if (item.kind === 'summary') summaries.set(item.id, { text: item.text, done: item.status === 'done' }); });
  const stamp = () => new Date().toISOString();

  function ensureText(sink: Sink, kind: 'text' | 'thinking', id: string): TurnBlock {
    const existing = sink.get(id);
    if (existing) return existing;
    const block: TurnBlock = kind === 'text' ? { kind: 'text', id, text: '' } : { kind: 'thinking', id, text: '', startedAt: stamp(), endedAt: null };
    sink.upsert(block);
    return block;
  }

  return {
    beginRequest() { publicStream.beginRequest(); summaries.clear(); },
    provider(data, api) { if (api === 'openai-responses') publicStream.provider(data); },
    handle(raw) {
      const event = rec(raw);
      if (!event) return;
      const sink = hooks.sink();
      sink?.touch();
      const type = event.type;
      if (type === 'message_start' && rec(event.message)?.role === 'assistant') { msg = randomUUID(); return; }
      if (type === 'message_update' && sink) {
        const d = rec(event.assistantMessageEvent);
        if (!d) return;
        const ci = typeof d.contentIndex === 'number' ? d.contentIndex : 0;
        const textId = `text:${msg}:${ci}`;
        const thinkId = `thinking:${msg}:${ci}`;
        if (d.type === 'thinking_start') { ensureText(sink, 'thinking', thinkId); }
        else if (d.type === 'thinking_delta') ensureText(sink, 'thinking', thinkId);
        else if (d.type === 'thinking_end') {
          const block = ensureText(sink, 'thinking', thinkId);
          if (block.kind === 'thinking') sink.upsert({ ...block, endedAt: stamp() });
        } else if (d.type === 'text_start') ensureText(sink, 'text', textId);
        else if (d.type === 'text_delta' && typeof d.delta === 'string') { ensureText(sink, 'text', textId); sink.delta(textId, d.delta); }
        else if (d.type === 'text_end') {
          const block = ensureText(sink, 'text', textId);
          // A delta can already have arrived when the provider flushes a stale prefix.
          // Wait for message_end to authorize a shorter successful replacement.
          if (block.kind === 'text' && typeof d.content === 'string' && !block.text.startsWith(d.content)) {
            sink.upsert({ ...block, text: d.content });
          }
        }
        return;
      }
      if (type === 'message_end') {
        const message = rec(event.message) as AssistantLike | null;
        if (message?.role !== 'assistant') return;
        if (sink) {
          (message.content ?? []).forEach((part, ci) => {
            if (part.type === 'text' && part.text) {
              const block = ensureText(sink, 'text', `text:${msg}:${ci}`);
              if (block.kind === 'text' && block.text !== part.text &&
                  (message.stopReason === 'stop' || !block.text.startsWith(part.text))) {
                sink.upsert({ ...block, text: part.text });
              }
            }
            if (part.type === 'thinking' && part.thinking) {
              const block = ensureText(sink, 'thinking', `thinking:${msg}:${ci}`);
              if (block.kind === 'thinking' && !block.endedAt) sink.upsert({ ...block, endedAt: stamp() });
            }
          });
          for (const [id, summary] of summaries) {
            if (summary.done && summary.text.trim()) {
              sink.upsert({ kind: 'thinking', id: `thinking:summary:${msg}:${id}`, text: summary.text, startedAt: stamp(), endedAt: stamp() });
            }
          }
        }
        summaries.clear();
        hooks.onAssistantEnd(message);
        return;
      }
      if (!sink) {
        if (type === 'tool_execution_end' && typeof event.toolCallId === 'string') {
          toolReleases.get(event.toolCallId)?.();
          toolReleases.delete(event.toolCallId);
          hooks.onToolEnd(event.toolCallId, event.isError === true);
        }
        return;
      }
      if (type === 'tool_execution_start' && typeof event.toolCallId === 'string') {
        sink.toolStart();
        sink.upsert({
          kind: 'tool', id: `tool:${event.toolCallId}`, name: String(event.toolName ?? ''), args: compactArgs(event.args), status: 'running',
          result: '', startedAt: stamp(), endedAt: null, ...(typeof event.parentToolCallId === 'string' ? { parentToolCallId: event.parentToolCallId } : {}),
        });
        const release = hooks.onToolStart?.(event.toolCallId, String(event.toolName ?? ''));
        if (release) toolReleases.set(event.toolCallId, release);
        return;
      }
      if (type === 'tool_execution_update' && typeof event.toolCallId === 'string') {
        const block = sink.get(`tool:${event.toolCallId}`);
        if (block?.kind === 'tool' && block.status === 'running') {
          const preview = resultText(event.partialResult);
          if (preview) {
            sink.upsert({ ...block, result: preview });
            if (!block.result) hooks.onFirstOutput?.(event.toolCallId);
          }
        }
        return;
      }
      if (type === 'tool_execution_end' && typeof event.toolCallId === 'string') {
        const failed = event.isError === true || rec(event.result)?.isError === true;
        const block = sink.get(`tool:${event.toolCallId}`);
        if (block?.kind === 'tool') {
          const status = hooks.isDenied(event.toolCallId) ? 'denied' : failed ? 'error' : 'done';
          const details = rec(rec(event.result)?.details);
          const sources = details?.memorySources;
          const memorySources = status === 'done' && ['memory_read','memory_search'].includes(block.name) && Array.isArray(sources)
            ? sources.flatMap(value => { const row = rec(value); return typeof row?.id === 'string' && typeof row.sourceRef === 'string' && /^[a-f0-9]{64}$/.test(row.sourceRef) ? [{id:row.id,sourceRef:row.sourceRef}] : []; }) : [];
          let result = status === 'denied' && block.status === 'denied' && block.result ? block.result : resultText(event.result);
          // Only the host may attest a skip. Never restore a preview on permission denial.
          if (status === 'error' && hooks.isSkipped?.(event.toolCallId) && block.result &&
              !result.includes(block.result) && (!result || result.startsWith('命令被用户跳过'))) {
            result = resultText(block.result + (result ? '\n\n' + result : ''));
          }
          sink.upsert({ ...block, status, result, endedAt: stamp(), ...(memorySources.length ? {memorySources} : {}) });
        }
        sink.toolEnd();
        toolReleases.get(event.toolCallId)?.();
        toolReleases.delete(event.toolCallId);
        hooks.onToolEnd(event.toolCallId, failed);
        return;
      }
      if (type === 'compaction_start') sink.upsert({ kind: 'notice', id: `notice:compaction:${msg}`, text: '正在压缩上下文…' });
      if (type === 'compaction_end') {
        sink.upsert({ kind: 'notice', id: `notice:compaction:${msg}`, text: event.aborted ? '上下文压缩已取消' : event.result ? '上下文已压缩' : '上下文压缩未完成' });
      }
      if (type === 'auto_retry_start') {
        // The retry streams the answer again; clearing the dropped attempt's text keeps it from showing twice.
        // Only the last failed attempt, with no retry after it, keeps its partial text.
        for (const id of sink.ids()) {
          if (!id.startsWith(`text:${msg}:`)) continue;
          const block = sink.get(id);
          if (block?.kind === 'text' && block.text) sink.upsert({ ...block, text: '' });
        }
        sink.upsert({ kind: 'notice', id: `notice:retry:${String(event.attempt)}:${msg}`, text: `模型请求失败，正在第 ${String(event.attempt)} 次重试：${redact(String(event.errorMessage ?? '')).slice(0, 200)}` });
      }
    },
  };
}

export function resultText(result: unknown): string {
  const content = rec(result)?.content;
  const text = Array.isArray(content) ? content.map((part) => (rec(part)?.type === 'text' ? String(rec(part)?.text ?? '') : '[图片]')).join('\n') : typeof result === 'string' ? result : '';
  const safe = redact(text);
  if (safe.length <= resultLimit) return Buffer.from(safe, 'utf8').toString('utf8');
  const head = safe.slice(0, resultLimit - 2000).replace(/[\uD800-\uDBFF]$/, '');
  const tail = safe.slice(-2000).replace(/^[\uDC00-\uDFFF]/, '');
  return Buffer.from(`${head}\n…（已截断）…\n${tail}`, 'utf8').toString('utf8');
}

export function compactArgs(args: unknown): unknown {
  const input = rec(args);
  if (!input) return args;
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(input)) {
    const value = key === 'command' && typeof raw === 'string' ? stripShellPrelude(raw) : raw;
    if (typeof value === 'string') out[key] = value.length > 2000 ? `${redact(value).slice(0, 2000)}…（共 ${value.length} 字符）` : redact(value);
    else if (key === 'nodes' && Array.isArray(value)) out[key] = value.slice(0, 8).map(node => compactArgs(node));
    else if (key === 'edits' && Array.isArray(value)) out[key] = value.slice(0, 20).map((e) => compactArgs(e));
    else out[key] = value;
  }
  return out;
}

export function rec(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
