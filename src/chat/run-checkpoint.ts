/**
 * Phase F / F2: a run-level checkpoint, so a restart knows what each interrupted turn was doing.
 *
 * What this adds
 * ---------------
 * `recoverChatSessions` (engine-recovery.ts) already turns a running turn into `aborted`, marks an
 * unclosed tool call as `error` with `outcome: 'unconfirmed'`, and never re-runs a write or shell tool.
 * That is the right default and this module does not change it. What was missing is the run-level
 * fact itself: which phase the run was in, which tool calls were in flight, which approvals were
 * pending and which remote job, if any, a call belongs to. Without that record a restart cannot tell
 * "a model was streaming" (safe to continue) from "a write was in flight" (never safe to repeat).
 *
 * Invariants
 * ----------
 *  - A write or shell tool call is NEVER silently re-run. Without a live remote job it is marked
 *    `interrupted_by_restart`; the operator checks the workspace before deciding what to do.
 *  - A remote job id is only trusted on a backend that can re-attach (not `local`), and only when the
 *    backend says the job is still alive.
 *  - `awaiting_approval`: the card is restored and the A3 token is re-verified against the current HEAD.
 *    An expired or mismatched token is reported, never upgraded.
 *  - The record on disk is data, not truth: an unknown phase, a corrupt file or an unsafe id all take the
 *    safest path.
 *  - The I2 legality check reuses `validateHistory` / `repairHistory` from steer-preempt.ts. It only
 *    closes a gap with a synthetic "skipped" result; nothing is re-executed.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repairHistory, validateHistory, type HistoryProblem, type RepairResult, type TranscriptMessage } from './steer-preempt.ts';

export const RUN_PHASES = ['streaming', 'tool_running', 'awaiting_approval', 'awaiting_answer'] as const;
export type RunPhase = (typeof RUN_PHASES)[number];

export type ToolCallKind = 'read' | 'write' | 'shell';
export type ActiveToolCall = {
  toolCallId: string;
  toolName: string;
  kind: ToolCallKind;
  startedAt: string;
  /** Job on a backend that can re-attach; meaningless on `local`. */
  remoteJobId?: string;
};

/** The record on disk. Everything here is written by the engine and read back after a restart. */
export type RunRecord = {
  runId: string;
  sessionId: string;
  turnId: string;
  /** Bunny Item running in this turn, when the run is one item of a parallel group. */
  itemId?: string;
  phase: RunPhase;
  /** Backend that owns the in-flight calls, e.g. `local` or `ssh:sandbox-a`. */
  backendId: string;
  activeToolCalls: ActiveToolCall[];
  pendingApprovalIds: string[];
  lastCommittedMessageId: string | null;
  updatedAt: string;
  /** Process that wrote the record, so a still-running owner is never disturbed. */
  pid?: number;
};

/** The restart marker injected when a run resumes. A5: reserved tags are escaped on the way out. */
export const RESTART_NOTICE = '上次运行被中断';

export type RecoveredToolCall = ActiveToolCall & { outcome: 'reattach' | 'interrupted_by_restart' | 'unknown' };
export type RecoveredRun = {
  runId: string;
  sessionId: string;
  turnId: string;
  phase: RunPhase;
  outcome: 'resume_auto' | 'resume_ask' | 'reattach' | 'interrupted_by_restart' | 'approval_restored' | 'answer_cancelled';
  toolCalls: RecoveredToolCall[];
  historyRepair: { unpaired: string[]; repaired: string[] } | null;
  /** The text to hand the session on resume; null when nothing should be sent. */
  resumeMessage: string | null;
  approvals: Array<{ approvalId: string; tokenValid: boolean; reason?: string }>;
  items: Array<{ itemId: string; restored: boolean }>;
};

export type RunCheckpoints = {
  /** Write the record for one run atomically (temp file in the same directory, then rename). `updatedAt` is stamped here, not by the writer. */
  write(record: Omit<RunRecord, 'updatedAt'> & { updatedAt?: string }): void;
  /** Remove the record of a finished or recovered run. Absent is fine. */
  clear(runId: string): void;
  /** Every readable record; a corrupt file is skipped, never thrown. */
  list(): RunRecord[];
};

/** A run id is also a file name: one path segment, no separators, bounded length. */
const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
function requireSafeRunId(runId: string): void {
  if (typeof runId !== 'string' || !SAFE_RUN_ID.test(runId)) throw new Error(`runId 非法：${String(runId).slice(0, 80)}`);
}

/** Store records under <dataRoot>/runs/<runId>.json. */
export function createRunCheckpoints(options: { dataRoot: string; now?: () => string }): RunCheckpoints {
  const dir = join(options.dataRoot, 'runs');
  const now = options.now ?? (() => new Date().toISOString());
  const file = (runId: string) => join(dir, `${runId}.json`);

  function write(record: Omit<RunRecord, 'updatedAt'> & { updatedAt?: string }): void {
    requireSafeRunId(record.runId);
    mkdirSync(dir, { recursive: true });
    const target = file(record.runId);
    const temp = join(dir, `.${record.runId}.${randomUUID()}.tmp`);
    try {
      // wx: never follow a symlink or overwrite a leftover temp file; flush: the bytes are on disk before the rename.
      writeFileSync(temp, JSON.stringify({ ...record, updatedAt: now() }), { flag: 'wx', flush: true });
      renameSync(temp, target);
    } finally { rmSync(temp, { force: true }); }
  }

  function clear(runId: string): void {
    requireSafeRunId(runId);
    rmSync(file(runId), { force: true });
  }

  function list(): RunRecord[] {
    try {
      if (!existsSync(dir)) return [];
      const out: RunRecord[] = [];
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as RunRecord;
          // A record that lost its shape is skipped: an id that no longer matches the file could point elsewhere.
          if (!parsed || typeof parsed !== 'object' || typeof parsed.runId !== 'string' || !SAFE_RUN_ID.test(parsed.runId)) continue;
          out.push(parsed);
        } catch { /* a corrupt file is data, not a reason to stop the engine */ }
      }
      return out.sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
    } catch {
      // The directory itself is unreadable (not a directory, no permission): nothing can be recovered from it.
      return [];
    }
  }

  return { write, clear, list };
}

/** The only kind of call that can be picked up again where it left off. */
function canReattach(record: RunRecord, call: ActiveToolCall): boolean {
  // The local backend runs its processes as children of this engine; a restart kills them, so a job id
  // it claims is meaningless. Only a backend that owns its jobs remotely can re-attach.
  return record.backendId !== 'local' && typeof call.remoteJobId === 'string' && call.remoteJobId.length > 0;
}

/**
 * Decide what to do with every run that was in flight when the previous process ended.
 * Pure apart from the probes it is given; the caller performs the actions.
 */
export async function recoverInterruptedRuns(options: {
  records: RunRecord[];
  resume?: 'auto' | 'ask';
  ownerAlive?: (record: RunRecord) => boolean;
  remoteJobAlive?: (record: RunRecord, call: ActiveToolCall) => Promise<boolean> | boolean;
  history?: (record: RunRecord) => readonly TranscriptMessage[] | null;
  verifyApprovalToken?: (record: RunRecord, approvalId: string) => { valid: boolean; reason?: string };
}): Promise<RecoveredRun[]> {
  const resume = options.resume ?? 'ask';
  const ownerAlive = options.ownerAlive ?? (() => false);
  const remoteJobAlive = options.remoteJobAlive ?? (() => false);
  const verify = options.verifyApprovalToken ?? (() => ({ valid: false, reason: '本进程无法核验令牌' }));

  const out: RecoveredRun[] = [];
  // Stable order by run id: updatedAt was chosen by the writer and must not decide anything.
  const records = [...options.records]
    .filter((record) => record && typeof record === 'object' && typeof record.runId === 'string')
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));

  for (const record of records) {
    // A run whose owner is still alive belongs to that owner. Two engines never act on one run.
    if (ownerAlive(record)) continue;

    const calls: ActiveToolCall[] = Array.isArray(record.activeToolCalls) ? record.activeToolCalls : [];
    const pendingApprovals: string[] = Array.isArray(record.pendingApprovalIds) ? record.pendingApprovalIds : [];
    const phaseKnown = (RUN_PHASES as readonly string[]).includes(record.phase);
    const resumed: RecoveredRun = {
      runId: record.runId, sessionId: record.sessionId, turnId: record.turnId, phase: record.phase,
      outcome: 'interrupted_by_restart', toolCalls: [], historyRepair: null, resumeMessage: null, approvals: [], items: [],
    };

    // Bunny Items: every item of the turn is recovered and marked; one that is gone does not hide the others.
    const items = new Map<string, boolean>();
    for (const call of calls) {
      if (!call || typeof call !== 'object' || typeof call.toolCallId !== 'string') continue;
      if (canReattach(record, call)) {
        const alive = await remoteJobAlive(record, call);
        resumed.toolCalls.push({ ...call, outcome: alive ? 'reattach' : 'interrupted_by_restart' });
        if (call.remoteJobId) items.set(call.remoteJobId, alive);
      } else {
        resumed.toolCalls.push({ ...call, outcome: 'interrupted_by_restart' });
      }
    }
    resumed.items = [...items].map(([itemId, restored]) => ({ itemId, restored }));

    if (!phaseKnown) {
      // The safest outcome: nothing is resumed and nothing is re-run.
      out.push(resumed);
      continue;
    }

    if (record.phase === 'awaiting_answer') {
      // The tool result is lost with the process, so the question can never be answered; it is cancelled.
      resumed.outcome = 'answer_cancelled';
      out.push(resumed);
      continue;
    }

    if (record.phase === 'awaiting_approval') {
      resumed.outcome = 'approval_restored';
      // The card comes back; the token bound to it is checked again against the current HEAD. It is
      // reported as it is: an invalid token is never upgraded, and the operator decides again.
      // The shape is stable: `reason` is always present, so a reader never has to handle two shapes.
      resumed.approvals = pendingApprovals.filter((id) => typeof id === 'string').map((approvalId) => {
        const verdict = verify(record, approvalId);
        return { approvalId, tokenValid: verdict.valid === true, reason: verdict.reason };
      });
      out.push(resumed);
      continue;
    }

    if (record.phase === 'tool_running') {
      // A write or shell call that left no reachable job is interrupted. It is never re-run.
      const reattached = resumed.toolCalls.filter((call) => call.outcome === 'reattach');
      if (calls.length && reattached.length === calls.length) resumed.outcome = 'reattach';
      else resumed.outcome = 'interrupted_by_restart';
      out.push(resumed);
      continue;
    }

    // streaming: the model was producing output and no tool was in flight.
    const messages = options.history?.(record) ?? null;
    if (messages) {
      const problem: HistoryProblem = validateHistory(messages);
      if (problem.unpaired.length) {
        // I2: close the gap with a synthetic "skipped" result. Nothing is executed again.
        const repair: RepairResult = repairHistory(messages);
        resumed.historyRepair = { unpaired: [...problem.unpaired], repaired: [...repair.repaired] };
      } else {
        resumed.historyRepair = { unpaired: [], repaired: [] };
      }
    }
    if (resume === 'auto') {
      resumed.outcome = 'resume_auto';
      resumed.resumeMessage = `<system_resume>${RESTART_NOTICE}：上一轮在生成回答时中断，已按原指示继续。</system_resume>`;
    } else {
      // ask: nothing is sent on the operator's behalf. The session stays idle until they decide.
      resumed.outcome = 'resume_ask';
    }
    out.push(resumed);
  }
  return out;
}
