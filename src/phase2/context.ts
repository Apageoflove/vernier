import {kernelFor} from '../chat/native-kernel.ts';

export type ContextTurn = {
  readonly id: string;
  readonly digest: string;
  readonly summary?: string;
};

export type CompactContextInput = {
  readonly originalUserText: string;
  readonly decisions: readonly string[];
  readonly importantPaths: readonly string[];
  readonly errors: readonly string[];
  readonly pending: readonly string[];
  readonly recentTurns: readonly ContextTurn[];
};

export type CompactContextResult = {
  readonly text: string;
  readonly bytes: number;
  readonly overBudget: boolean;
  readonly originalUserTextPreserved: boolean;
  readonly retainedTurnIds: readonly string[];
  readonly droppedTurnIds: readonly string[];
};

/** Compress turn context deterministically without network or archive writes. */
export function compactContext(input: CompactContextInput, budget: number): CompactContextResult {
  validateInput(input);
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error('context budget must be a positive integer');
  }

  const decisions = unique(input.decisions);
  const importantPaths = unique(input.importantPaths);
  const errors = unique(input.errors);
  const pending = unique(input.pending);
  const turns = uniqueTurns(input.recentTurns);

  const mandatory = [
    `# 用户原始需求\n${input.originalUserText}`,
    `# 关键决策\n${bullets(decisions)}`,
    `# 重要路径\n${bullets(importantPaths)}`,
    `# 错误\n${bullets(errors)}`,
    `# 未完成\n${bullets(pending)}`,
  ];
  const turnPrefix = '# 近期轮次\n';
  const mandatoryText = mandatory.join('\n\n');

  const native = kernelFor('context');
  const header = `${mandatoryText}\n\n${turnPrefix}`;
  const lines = turns.map(formatTurn);
  let count = native?.contextKeep(header,lines,budget);
  if (count === undefined) {
    count = 0;
    let used = utf8Bytes(header);
    for (const line of lines) {
      used += utf8Bytes(line) + Number(count > 0);
      if (used > budget) break;
      count++;
    }
  }
  const retained = turns.slice(0,count);
  const text = header + lines.slice(0,count).join('\n');
  const bytes = utf8Bytes(text);
  return {
    text,
    bytes,
    overBudget: bytes > budget,
    originalUserTextPreserved: text.includes(input.originalUserText),
    retainedTurnIds: retained.map((turn) => turn.id),
    droppedTurnIds: turns.slice(retained.length).map((turn) => turn.id),
  };
}

function bullets(values: readonly string[]): string {
  return values.map((value) => `- ${value}`).join('\n');
}

/** Format one recent turn as an id and digest reference with its optional summary. */
function formatTurn(turn: ContextTurn): string {
  const summary = turn.summary === undefined ? '' : `：${turn.summary}`;
  return `- ${turn.id} / ${turn.digest}${summary}`;
}

/** Deduplicate string entries while preserving the first occurrence. */
function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value))];
}

/** Deduplicate turns by id and reject one id carrying two different records. */
function uniqueTurns(turns: readonly ContextTurn[]): ContextTurn[] {
  const byId = new Map<string, ContextTurn>();
  for (const turn of turns) {
    if (byId.has(turn.id)) {
      if (JSON.stringify(byId.get(turn.id)) !== JSON.stringify(turn)) {
        throw new Error(`duplicate turn id with different content: ${turn.id}`);
      }
    } else {
      byId.set(turn.id, turn);
    }
  }
  return [...byId.values()];
}

/** Validate the runtime shape before any context text is assembled. */
function validateInput(input: CompactContextInput): void {
  if (!isRecord(input)) throw new Error('context input must be an object');
  for (const field of ['originalUserText', 'decisions', 'importantPaths', 'errors', 'pending', 'recentTurns'] as const) {
    if (!Object.hasOwn(input as Record<string, unknown>, field)) {
      throw new Error(`context input field ${field} is required`);
    }
  }
  if (typeof input.originalUserText !== 'string') {
    throw new Error('originalUserText must be a string');
  }
  for (const field of ['decisions', 'importantPaths', 'errors', 'pending'] as const) {
    if (!Array.isArray(input[field]) || input[field].some((value) => typeof value !== 'string')) {
      throw new Error(`context input ${field} must be a string array`);
    }
  }
  if (!Array.isArray(input.recentTurns) || input.recentTurns.some((turn) => !isValidTurn(turn))) {
    throw new Error('recentTurns must be turn objects');
  }
}

/** Recognize a recent turn with required id and digest fields. */
function isValidTurn(value: unknown): value is ContextTurn {
  return isRecord(value)
    && typeof value.id === 'string'
    && value.id.length > 0
    && typeof value.digest === 'string'
    && (value.summary === undefined || typeof value.summary === 'string');
}

/** Measure output size as UTF-8 bytes, matching the budget unit. */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Recognize JSON-like objects while excluding arrays and null. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
