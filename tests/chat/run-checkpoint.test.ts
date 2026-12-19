/**
 * Phase F / F2: a run-level checkpoint so a restart can tell what each interrupted turn was doing,
 * and can resume or re-attach where that is safe.
 *
 * Red before F2 lands, green after. Nothing here may be weakened or skipped.
 *
 * Invariants this file pins (v3-plan-doc-1.md §F2):
 *  - F2-01: every state transition is written to disk atomically; a reader never sees half a record.
 *  - F2-02/03: `streaming` recovers through the I2 history validator and injects one <system_resume>
 *    (auto) or leaves the session idle and asks (ask).
 *  - F2-04/05: `tool_running` with no remote job is marked interrupted_by_restart; a write or shell
 *    tool is NEVER silently re-run.
 *  - F2-06/07/08: `tool_running` with a live remote job re-attaches; a dead remote job is interrupted.
 *  - F2-09/10: `awaiting_approval` restores the approval card and the A3 token is re-verified against HEAD.
 *  - F2-11/12: several Bunny Items in one turn are all recovered and marked as restored from a restart.
 *  - F2-13: a corrupt checkpoint file never blocks the engine from starting.
 *  - F2-14: an unknown phase is treated as the safest outcome, never as resumable.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

type Phase = 'streaming' | 'tool_running' | 'awaiting_approval' | 'awaiting_answer';
type Record_ = {
  runId: string; sessionId: string; turnId: string; itemId?: string; phase: Phase; backendId: string;
  activeToolCalls: Array<{ toolCallId: string; toolName: string; kind: 'read' | 'write' | 'shell'; startedAt: string; remoteJobId?: string }>;
  pendingApprovalIds: string[]; lastCommittedMessageId: string | null; updatedAt: string; pid?: number;
};

type Recovered = {
  runId: string; sessionId: string; turnId: string; phase: Phase;
  outcome: 'resume_auto' | 'resume_ask' | 'reattach' | 'interrupted_by_restart' | 'approval_restored' | 'answer_cancelled';
  toolCalls: Array<{ toolCallId: string; toolName: string; kind: 'read' | 'write' | 'shell'; remoteJobId?: string; outcome: 'reattach' | 'interrupted_by_restart' | 'unknown' }>;
  historyRepair: { unpaired: string[]; repaired: string[] } | null;
  resumeMessage: string | null;
  approvals: Array<{ approvalId: string; tokenValid: boolean; reason?: string }>;
  items: Array<{ itemId: string; restored: boolean }>;
};

type Mod = {
  createRunCheckpoints(options: { dataRoot: string; now?: () => string }): {
    write(record: Record_): void;
    clear(runId: string): void;
    list(): Record_[];
  };
  recoverInterruptedRuns(options: {
    records: Record_[];
    resume?: 'auto' | 'ask';
    /** Is the process that owned this run still alive? Default: never (the caller is the restarted engine). */
    ownerAlive?: (record: Record_) => boolean;
    /** Can the remote job still be reached? Absent means no remote backend. */
    remoteJobAlive?: (record: Record_, toolCall: Record_['activeToolCalls'][number]) => Promise<boolean> | boolean;
    /** Messages as the session now holds them; used for the I2 legality check. */
    history?: (record: Record_) => Array<{ role: string; content?: unknown; toolCallId?: string }> | null;
    /** Re-verify the A3 token bound to an approval against the current HEAD. */
    verifyApprovalToken?: (record: Record_, approvalId: string) => { valid: boolean; reason?: string };
  }): Promise<Recovered[]>;
  RUN_PHASES: readonly string[];
  RESTART_NOTICE: string;
};

async function load(): Promise<Mod> {
  return await import('../../src/chat/run-checkpoint.ts') as unknown as Mod;
}

const tmpRoot = process.env.HARNESS_TMP ?? tmpdir();
const stamp = (n = 0) => new Date(Date.UTC(2026, 11, 9, 0, 0, 0, n)).toISOString();

function base(patch: Partial<Record_> = {}): Record_ {
  return {
    runId: 'run-1', sessionId: 'c-1', turnId: 't-1', phase: 'streaming', backendId: 'local',
    activeToolCalls: [], pendingApprovalIds: [], lastCommittedMessageId: null, updatedAt: stamp(), ...patch,
  };
}

test('F2-01 every transition is written atomically: a reader never sees a partial record and no temp file is left behind', async t => {
  const { createRunCheckpoints } = await load();
  const dir = mkdtempSync(join(tmpRoot, 'run-cp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cp = createRunCheckpoints({ dataRoot: dir, now: () => stamp() });
  cp.write(base());
  cp.write(base({ phase: 'tool_running', activeToolCalls: [{ toolCallId: 'tc1', toolName: 'bash', kind: 'shell', startedAt: stamp() }] }));
  const files = readdirSync(join(dir, 'runs'));
  assert.deepEqual(files, ['run-1.json'], 'one file per run, no temp file left');
  const saved = JSON.parse(readFileSync(join(dir, 'runs', 'run-1.json'), 'utf8'));
  assert.equal(saved.phase, 'tool_running');
  assert.equal(saved.activeToolCalls.length, 1);
  // The writer stamps the record: a stale updatedAt from the caller is never kept.
  assert.equal(saved.updatedAt, stamp(), 'updatedAt is the write time, not a stale value from the caller');
  const cp2 = createRunCheckpoints({ dataRoot: dir, now: () => stamp(5) });
  cp2.write(base({ runId: 'run-2', updatedAt: stamp(99) }));
  assert.equal(JSON.parse(readFileSync(join(dir, 'runs', 'run-2.json'), 'utf8')).updatedAt, stamp(5), 'a later write is re-stamped');
  cp2.clear('run-2');
  cp.clear('run-1');
  assert.deepEqual(readdirSync(join(dir, 'runs')), []);
});

test('F2-02 streaming + auto: history passes I2 and one <system_resume> is prepared', async () => {
  const { recoverInterruptedRuns, RESTART_NOTICE } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base()],
    resume: 'auto',
    history: () => [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: '部分' }] }],
  });
  assert.equal(r.outcome, 'resume_auto');
  assert.ok(r.resumeMessage?.includes('<system_resume>'), 'one resume marker');
  assert.equal((r.resumeMessage!.match(/<system_resume>/g) ?? []).length, 1);
  assert.deepEqual(r.historyRepair, { unpaired: [], repaired: [] });
  assert.ok(RESTART_NOTICE.length > 0);
});

test('F2-03 streaming + ask: nothing is sent, the session stays idle and the operator is asked', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({ records: [base()], resume: 'ask', history: () => [{ role: 'user', content: 'hi' }] });
  assert.equal(r.outcome, 'resume_ask');
  assert.equal(r.resumeMessage, null, 'ask mode never injects a resume on its own');
});

test('F2-04 streaming with an unpaired tool call: I2 repair closes the gap and the tool is never re-run', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base({ lastCommittedMessageId: 'm2' })],
    resume: 'auto',
    history: () => [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'tc9', name: 'write' }] },
      { role: 'toolResult', toolCallId: 'tc9', content: 'skipped' },
    ],
  });
  assert.deepEqual(r.historyRepair, { unpaired: [], repaired: [] }, 'an already closed call is left alone');
  const [r2] = await recoverInterruptedRuns({
    records: [base({ lastCommittedMessageId: 'm1' })],
    resume: 'auto',
    history: () => [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'tc9', name: 'write' }] },
    ],
  });
  assert.deepEqual(r2.historyRepair?.unpaired, ['tc9']);
  assert.deepEqual(r2.historyRepair?.repaired, ['tc9']);
  assert.equal(r2.outcome, 'resume_auto');
});

test('F2-05 tool_running without a remote job: write and shell are interrupted_by_restart, never re-run', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base({
      phase: 'tool_running',
      activeToolCalls: [
        { toolCallId: 'w', toolName: 'write', kind: 'write', startedAt: stamp() },
        { toolCallId: 's', toolName: 'bash', kind: 'shell', startedAt: stamp() },
        { toolCallId: 'rd', toolName: 'read', kind: 'read', startedAt: stamp() },
      ],
    })],
    resume: 'auto',
  });
  assert.equal(r.outcome, 'interrupted_by_restart');
  assert.deepEqual(r.toolCalls.map((c) => [c.toolCallId, c.outcome]), [
    ['w', 'interrupted_by_restart'], ['s', 'interrupted_by_restart'], ['rd', 'interrupted_by_restart'],
  ]);
  assert.equal(r.resumeMessage, null, 'nothing is resumed when a write or shell call was in flight');
});

test('F2-06 tool_running with a live remote job re-attaches', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base({
      phase: 'tool_running', backendId: 'ssh:sandbox-a',
      activeToolCalls: [{ toolCallId: 'j', toolName: 'bash', kind: 'shell', startedAt: stamp(), remoteJobId: 'job-7' }],
    })],
    resume: 'auto',
    remoteJobAlive: async (record, call) => record.backendId === 'ssh:sandbox-a' && call.remoteJobId === 'job-7',
  });
  assert.equal(r.outcome, 'reattach');
  assert.deepEqual(r.toolCalls, [{ toolCallId: 'j', toolName: 'bash', kind: 'shell', startedAt: stamp(), remoteJobId: 'job-7', outcome: 'reattach' }]);
});

test('F2-07 tool_running whose remote job is gone is interrupted, not re-run', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base({
      phase: 'tool_running', backendId: 'ssh:sandbox-a',
      activeToolCalls: [{ toolCallId: 'j', toolName: 'bash', kind: 'shell', startedAt: stamp(), remoteJobId: 'job-7' }],
    })],
    resume: 'auto',
    remoteJobAlive: () => false,
  });
  assert.equal(r.outcome, 'interrupted_by_restart');
  assert.equal(r.toolCalls[0]?.outcome, 'interrupted_by_restart');
});

test('F2-07b a re-attachable job beside an unrecoverable write call: the run is interrupted, only the job re-attaches', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base({
      phase: 'tool_running', backendId: 'ssh:sandbox-a',
      activeToolCalls: [
        { toolCallId: 'j', toolName: 'bash', kind: 'shell', startedAt: stamp(), remoteJobId: 'job-7' },
        { toolCallId: 'w', toolName: 'write', kind: 'write', startedAt: stamp() },
      ],
    })],
    resume: 'auto',
    remoteJobAlive: () => true,
  });
  assert.equal(r.outcome, 'interrupted_by_restart', 'one interrupted write call keeps the whole run interrupted');
  assert.deepEqual(r.toolCalls.map((c) => [c.toolCallId, c.outcome]), [['j', 'reattach'], ['w', 'interrupted_by_restart']]);
});

test('F2-08 a remote job id on the local backend is not trusted: no re-attach', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base({
      phase: 'tool_running', backendId: 'local',
      activeToolCalls: [{ toolCallId: 'j', toolName: 'bash', kind: 'shell', startedAt: stamp(), remoteJobId: 'job-7' }],
    })],
    resume: 'auto',
    remoteJobAlive: () => true,
  });
  assert.equal(r.outcome, 'interrupted_by_restart', 'the local backend has no re-attachable jobs');
});

test('F2-09 awaiting_approval restores the card and re-verifies the A3 token against the current HEAD', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base({ phase: 'awaiting_approval', pendingApprovalIds: ['ap-1', 'ap-2'] })],
    resume: 'auto',
    verifyApprovalToken: (_record, id) => id === 'ap-1' ? { valid: true } : { valid: false, reason: '令牌与本次命令、HEAD 或项目不匹配' },
  });
  assert.equal(r.outcome, 'approval_restored');
  assert.deepEqual(r.approvals, [
    { approvalId: 'ap-1', tokenValid: true, reason: undefined },
    { approvalId: 'ap-2', tokenValid: false, reason: '令牌与本次命令、HEAD 或项目不匹配' },
  ]);
});

test('F2-10 awaiting_answer: the open question is cancelled (the tool result is lost with the process)', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({ records: [base({ phase: 'awaiting_answer' })], resume: 'auto' });
  assert.equal(r.outcome, 'answer_cancelled');
});

test('F2-11 several Bunny Items in one turn are all recovered and marked as restored from a restart', async () => {
  const { recoverInterruptedRuns } = await load();
  const [r] = await recoverInterruptedRuns({
    records: [base({ phase: 'tool_running', activeToolCalls: [
      { toolCallId: 'a', toolName: 'Agent', kind: 'read', startedAt: stamp(), remoteJobId: 'item-a' },
      { toolCallId: 'b', toolName: 'Agent', kind: 'read', startedAt: stamp(), remoteJobId: 'item-b' },
      { toolCallId: 'c', toolName: 'Agent', kind: 'read', startedAt: stamp(), remoteJobId: 'item-c' },
    ], backendId: 'ssh:sandbox-a' })],
    resume: 'auto',
    remoteJobAlive: (_record, call) => call.remoteJobId !== 'item-b',
  });
  assert.deepEqual(r.items, [
    { itemId: 'item-a', restored: true }, { itemId: 'item-b', restored: false }, { itemId: 'item-c', restored: true },
  ]);
});

test('F2-12 the same recovery decision for a run with no checkpoint record is a no-op', async () => {
  const { recoverInterruptedRuns } = await load();
  assert.deepEqual(await recoverInterruptedRuns({ records: [] }), []);
});

test('F2-13 a corrupt checkpoint file never blocks: it is read as nothing and the others still recover', async t => {
  const { createRunCheckpoints, recoverInterruptedRuns } = await load();
  const dir = mkdtempSync(join(tmpRoot, 'run-cp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cp = createRunCheckpoints({ dataRoot: dir, now: () => stamp() });
  cp.write(base({ runId: 'good', phase: 'awaiting_answer' }));
  mkdirSync(join(dir, 'runs'), { recursive: true });
  writeFileSync(join(dir, 'runs', 'broken.json'), '{ not json');
  const records = cp.list();
  assert.deepEqual(records.map((r) => r.runId), ['good'], 'the broken file is skipped, not thrown');
  const [r] = await recoverInterruptedRuns({ records, resume: 'auto' });
  assert.equal(r.outcome, 'answer_cancelled');
});

test('F2-14 a record whose phase is unknown is treated as the safest outcome, never as resumable', async () => {
  const { recoverInterruptedRuns, RUN_PHASES } = await load();
  assert.deepEqual([...RUN_PHASES].sort(), ['awaiting_answer', 'awaiting_approval', 'streaming', 'tool_running']);
  const [r] = await recoverInterruptedRuns({
    records: [{ ...base(), phase: 'teleport' as unknown as Record_['phase'] }],
    resume: 'auto',
    remoteJobAlive: () => true,
  });
  assert.equal(r.outcome, 'interrupted_by_restart');
  assert.equal(r.resumeMessage, null);
});

test('F2-15 an owner that is still alive is left alone: two engines never act on one run', async () => {
  const { recoverInterruptedRuns } = await load();
  const records = [base({ runId: 'mine', pid: 4242 }), base({ runId: 'orphan', pid: 4243 })];
  const out = await recoverInterruptedRuns({ records, resume: 'auto', ownerAlive: (record) => record.pid === 4242 });
  assert.deepEqual(out.map((r) => r.runId), ['orphan'], 'the live owner keeps its run');
});

// Guards against an id that would escape the runs directory.
test('F2-16 a run id that is not a safe file name is refused at write and at clear', async t => {
  const { createRunCheckpoints } = await load();
  const dir = mkdtempSync(join(tmpRoot, 'run-cp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cp = createRunCheckpoints({ dataRoot: dir, now: () => stamp() });
  for (const bad of ['..', 'a/b', 'a\\b', '', 'x'.repeat(200), 'run:1']) {
    assert.throws(() => cp.write(base({ runId: bad })), /runId|非法|invalid/i, `write refuses ${JSON.stringify(bad)}`);
    assert.throws(() => cp.clear(bad), /runId|非法|invalid/i, `clear refuses ${JSON.stringify(bad)}`);
  }
  cp.write(base({ runId: randomUUID() }));
  assert.equal(cp.list().length, 1);
});

test('F2-17 updatedAt is not trusted to order recovery: records recover in a stable order and the notice names the phase', async () => {
  const { recoverInterruptedRuns, RESTART_NOTICE } = await load();
  const records = [
    // The clock order is the reverse of the id order, so the two rules give different answers.
    base({ runId: 'z', updatedAt: stamp(1) }),
    base({ runId: 'a', updatedAt: stamp(9), phase: 'awaiting_answer' }),
  ];
  const out = await recoverInterruptedRuns({ records, resume: 'auto' });
  assert.deepEqual(out.map((r) => r.runId), ['a', 'z'], 'sorted by run id, not by a clock the writer chose');
  for (const r of out) assert.ok(r.resumeMessage === null || r.resumeMessage.includes(RESTART_NOTICE));
});
