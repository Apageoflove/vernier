import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {limits} from './limits.ts';
import {runtimeFile} from './store.ts';

// Consecutive-failure circuit breaker (方案 v3 C1). Counts three independent patterns and answers
// one question for the tool loop: allow, prompt, or refuse. Persisted so the counts survive a restart.
//
// Deliberately NOT merged here (different semantics, keep their own wording):
//   - round-progress.ts: same-diagnostic and no-new-evidence pauses, rebuilt every agent run.
//   - engine-tools.ts stopBlocks (Stop-hook reruns) and consecutiveToolErrors (prompt only).

export type BreakerInput = {
  /** Fingerprint of this round's failure. Same value twice = a repeat. */
  signature?: string;
  timedOut?: boolean;
  /** The round produced a tool result or artifact the run had not seen before. */
  freshEvidence?: boolean;
};

export type BreakerCounters = {sameError:number; consecutiveTimeouts:number; lastEvidenceAt:number|null};

export type BreakerState = {
  counters: BreakerCounters;
  verdict: 'allow'|'prompt'|'refuse';
  reason: string;
};

export type Breaker = {
  record(input: BreakerInput): BreakerState;
  reset(reason: string): void;
  beginUserTurn(): void;
  snapshot(): BreakerState;
};

export type BreakerOptions = {
  runtime: string;
  /**
   * Per-conversation key. Without it the state lives at <runtime>/chat/breaker.json; with it, at
   * <runtime>/chat/breakers/<key>.json, so two conversations sharing a runtime never pollute each other.
   */
  key?: string;
  now?: () => number;
  staleAfterMs?: number;
};

/** No new evidence for this long means the run is stuck on wall-clock time, regardless of round count. */
export const BREAKER_STALE_AFTER_MS = limits.breakerStaleMs;
/** Occurrences of the same signature before the breaker prompts, then refuses. */
export const BREAKER_SAME_ERROR_PROMPT_AT = limits.breakerSameErrorPromptAt;
export const BREAKER_SAME_ERROR_REFUSE_AT = limits.breakerSameErrorRefuseAt;
export const BREAKER_TIMEOUT_PROMPT_AT = limits.breakerTimeoutPromptAt;
export const BREAKER_TIMEOUT_REFUSE_AT = limits.breakerTimeoutRefuseAt;

type Stored = {counters?: Partial<Record<keyof BreakerCounters, unknown>>; lastSignature?: unknown; lastResetReason?: unknown};

const FRESH: BreakerCounters = {sameError: 0, consecutiveTimeouts: 0, lastEvidenceAt: null};

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** A persisted file is data, not truth: impossible values are clamped, never trusted. */
function clampCounters(raw: unknown): BreakerCounters {
  if (!raw || typeof raw !== 'object') return {...FRESH};
  const counters = (raw as Stored).counters;
  if (!counters || typeof counters !== 'object') return {...FRESH};
  const lastEvidenceAt = counters.lastEvidenceAt;
  return {
    sameError: nonNegativeInt(counters.sameError),
    consecutiveTimeouts: nonNegativeInt(counters.consecutiveTimeouts),
    lastEvidenceAt: typeof lastEvidenceAt === 'number' && Number.isFinite(lastEvidenceAt) && lastEvidenceAt >= 0 ? lastEvidenceAt : null,
  };
}

function breakerFile(options: BreakerOptions): string {
  const key = options.key;
  // A key is an identifier, never a path: anything that could escape the breakers directory is refused.
  if (key !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw new Error('breaker key must be a plain identifier');
  return key === undefined ? runtimeFile(options.runtime, 'chat/breaker.json') : runtimeFile(options.runtime, `chat/breakers/${key}.json`);
}

/** Read the breaker file. Any problem returns a fresh state: a broken file must never break a turn. */
function load(options: BreakerOptions): {counters: BreakerCounters; lastSignature: string; lastResetReason: string | null} {
  try {
    const parsed: unknown = JSON.parse(readFileSync(breakerFile(options), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {counters: {...FRESH}, lastSignature: '', lastResetReason: null};
    const stored = parsed as Stored;
    return {
      counters: clampCounters(stored),
      lastSignature: typeof stored.lastSignature === 'string' ? stored.lastSignature.slice(0, 4096) : '',
      lastResetReason: typeof stored.lastResetReason === 'string' ? stored.lastResetReason : null,
    };
  } catch {
    return {counters: {...FRESH}, lastSignature: '', lastResetReason: null};
  }
}

/** Write beside the target, then move over it, so a reader never sees a half-written file. */
function persist(options: BreakerOptions, counters: BreakerCounters, lastSignature: string, lastResetReason: string | null): void {
  const file = breakerFile(options);
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file + '.tmp', JSON.stringify({counters, lastSignature, lastResetReason}) + '\n');
  renameSync(file + '.tmp', file);
}

export function createBreaker(options: BreakerOptions): Breaker {
  const now = options.now ?? Date.now;
  const staleAfterMs = options.staleAfterMs ?? BREAKER_STALE_AFTER_MS;
  const initial = load(options);
  const counters = initial.counters;
  let activeSince=0;
  let lastResetReason = initial.lastResetReason;
  let lastSignature = initial.lastSignature;

  function state(verdict: BreakerState['verdict'], reason = ''): BreakerState {
    return {counters: {...counters}, verdict, reason};
  }

  /** Priority: a hard refusal first, then the soft prompt, then wall-clock staleness. */
  function decide(): BreakerState {
    if (counters.sameError >= BREAKER_SAME_ERROR_REFUSE_AT) {
      return state('refuse', '连续三轮出现相同错误，已停止本轮执行。请更换策略或提供用户引导后再继续。');
    }
    if (counters.sameError >= BREAKER_SAME_ERROR_PROMPT_AT) {
      return state('prompt', '连续两轮出现相同错误，请复核策略或提供新的证据。');
    }
    if (counters.consecutiveTimeouts >= BREAKER_TIMEOUT_REFUSE_AT) {
      return state('refuse', '连续三次超时，已停止本轮执行。请检查命令或缩短超时后重试。');
    }
    if (counters.consecutiveTimeouts >= BREAKER_TIMEOUT_PROMPT_AT) {
      return state('prompt', '连续两次超时，请检查命令是否会在超时前完成。');
    }
    const idleMs = counters.lastEvidenceAt === null ? 0 : now() - Math.max(activeSince,counters.lastEvidenceAt);
    if (idleMs >= staleAfterMs) {
      return state('refuse', `已有 ${Math.floor(idleMs / 60_000)} 分钟未取得新证据，已暂停。请核对已有证据或提供引导后再继续。`);
    }
    return state('allow');
  }

  function persistNow(): void {
    persist(options, counters, lastSignature, lastResetReason);
  }

  return {
    record(input) {
      if (input.freshEvidence) {
        counters.sameError = 0;
        counters.consecutiveTimeouts = 0;
        counters.lastEvidenceAt = now();
        lastSignature = '';
        persistNow();
        return state('allow');
      }
      if (input.timedOut) {
        counters.consecutiveTimeouts++;
        persistNow();
        return decide();
      }
      if (input.signature) {
        // A different failure is new information, not a repeat: it starts its own count.
        counters.sameError = lastSignature === input.signature ? counters.sameError + 1 : 1;
        lastSignature = input.signature;
        persistNow();
        return decide();
      }
      return decide();
    },
    reset(reason) {
      counters.sameError = 0;
      counters.consecutiveTimeouts = 0;
      counters.lastEvidenceAt = null;
      lastSignature = '';
      lastResetReason = reason;
      persistNow();
    },
    // Time spent between user messages is not work time. Do not fabricate fresh evidence
    // or clear the persistent signature and timeout counters when a user comes back.
    beginUserTurn() { activeSince=now(); },
    snapshot() {
      return decide();
    },
  };
}
