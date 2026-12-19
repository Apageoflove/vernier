// Mask old Pi tool observations on the outbound copy only. No transcript writes or external storage.
import { createHash } from 'node:crypto';
import type { TranscriptMessage } from './steer-preempt.ts';
import type { Turn } from './types.ts';

export type AttentionOptions = {
  conversationId: string;
  /** Count results, not user turns: one request can run a long chain of tools. */
  recentToolResults?: number;
  facts?: boolean;
  /** Soft UTF-8 text budget. Short observations and pointers are never discarded. */
  oldToolBytes?: number;
  /** Fold individual oversized parts even when the old section still has room. */
  maxTextBytes?: number;
};

export type ObservationPointer = {
  conversationId: string;
  toolCallId: string;
  partIndex: number;
  bytes: number;
  sha256: string;
};

type OriginalHistory = {
  /** Supply the authorised current conversation, independently of the pointer. */
  conversationId: string;
  messages?: readonly TranscriptMessage[];
  turns?: readonly Pick<Turn, 'conversationId' | 'blocks' | 'hidden' | 'undone' | 'withdrawnAt'>[];
};

/** Reject invalid budgets rather than silently exposing or folding the wrong portion of history. */
function limit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(name);
  return value;
}

/** Only Pi text parts carry replaceable observations; leave images and extensions unchanged. */
function isText(part: unknown): part is { type: 'text'; text: string } {
  return typeof part === 'object' && part !== null && 'type' in part && part.type === 'text' &&
    'text' in part && typeof part.text === 'string';
}

/** Hash exactly the original UTF-8 bytes, independent of request time or position in the window. */
function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Preserve message order and shape, accounting for visible text only, not images, arguments or wire overhead. */
export function applyAttentionWindow<T extends TranscriptMessage>(input: readonly T[], options: AttentionOptions) {
  const { conversationId } = options;
  if (!conversationId?.trim()) throw new TypeError('conversationId');
  const recent = limit(options.recentToolResults ?? 6, 'recentToolResults');
  const budget = limit(options.oldToolBytes ?? 16 * 1024, 'oldToolBytes');
  const maximum = limit(options.maxTextBytes ?? 4096, 'maxTextBytes');
  const sections = {
    preserved: { before: 0, after: 0 },
    recentTools: { before: 0, after: 0 },
    oldTools: { before: 0, after: 0 },
  };
  const pointers: ObservationPointer[] = [];
  let remaining = input.reduce((n, m) => n + Number(m.role === 'toolResult'), 0);

  // Spending from the front keeps an already aged prefix stable as more observations arrive.
  const messages = input.map((message): T => {
    const section = message.role !== 'toolResult' ? sections.preserved
      : remaining-- > recent ? sections.oldTools : sections.recentTools;
    const { content, toolCallId } = message;
    const plain = message.role === 'compactionSummary' && 'summary' in message ? message.summary : content;
    if (typeof plain === 'string') {
      const bytes = Buffer.byteLength(plain);
      section.before += bytes;
      section.after += bytes;
    }
    if (!Array.isArray(content)) return message;
    let copy: unknown[] | undefined;
    for (let partIndex = 0; partIndex < content.length; partIndex++) {
      const part: unknown = content[partIndex];
      if (!isText(part)) continue;
      const bytes = Buffer.byteLength(part.text);
      section.before += bytes;
      // A floor keeps short diagnostics intact and prevents masking the marker on another pass.
      if (section === sections.oldTools && typeof toolCallId === 'string' && toolCallId.trim() && bytes >= 512 &&
          (bytes > maximum || section.after + bytes > budget)) {
        const sha256 = digest(part.text);
        pointers.push({ conversationId, toolCallId, partIndex, bytes, sha256 });
        // Derive counts, never copy untrusted snippets or secrets into an instruction.
        const facts=options.facts?' · '+(1+(part.text.match(/\n/g)?.length??0))+' 行 · 诊断标记 '+
          (part.text.match(/\b(?:error|failed|warning)\b|失败|报错/gi)?.length??0)+' · observation_read':'';
        const text = '[旧工具输出已折叠，原文 ' + bytes + ' 字节，sha256:' + sha256 + facts + ']';
        copy ??= content.slice();
        copy[partIndex] = { ...part, text };
        section.after += Buffer.byteLength(text);
      } else section.after += bytes;
    }
    return copy ? { ...message, content: copy } : message;
  });
  return { messages, pointers, sections, overBudgetBytes: Math.max(0, sections.oldTools.after - budget) };
}

/** Resolve only a byte-identical original from a caller-authorised conversation, never by global search. */
export function readMaskedObservation(pointer: ObservationPointer, source: OriginalHistory): string | null {
  if (!source.conversationId || source.conversationId !== pointer.conversationId) return null;
  /** Reject truncated, redacted, stale and incorrectly selected observations. */
  function matches(text: string): boolean {
    return Buffer.byteLength(text) === pointer.bytes && digest(text) === pointer.sha256;
  }
  for (const message of source.messages ?? []) {
    if (message.role !== 'toolResult' || message.toolCallId !== pointer.toolCallId || !Array.isArray(message.content)) continue;
    const part: unknown = message.content[pointer.partIndex];
    if (isText(part) && matches(part.text)) return part.text;
  }
  // engine-stream joins parts and may redact or truncate the result. Trust only an exact full match.
  if (pointer.partIndex !== 0) return null;
  for (const turn of source.turns ?? []) {
    if (turn.conversationId !== source.conversationId || turn.hidden || turn.undone || turn.withdrawnAt) continue;
    for (const block of turn.blocks) {
      if (block.kind === 'tool' && block.id === 'tool:' + pointer.toolCallId && block.status !== 'running' &&
          matches(block.result)) return block.result;
    }
  }
  return null;
}
