import type { DatabaseSync } from 'node:sqlite';
import { executionSchema } from './execution-schema.ts';
import { approvalScope, hex, id, integer, key, MAX_ATTEMPTS, MAX_LEASE_MS, MAX_STEPS, normalizePlan, stepKey } from './execution-types.ts';
import type { Approval, ClaimToken, RunPlan, RunState, Step, StepResult } from './execution-types.ts';

export type { Approval, ClaimToken, Origin, RunPlan, RunState, Step, StepResult } from './execution-types.ts';

type RunRow = {
  run_id: string; source: string; event_id: string; rule_id: string; rule_version: number; rule_hash: string;
  plan_json: string; plan_digest: string; hop: number; depth: number; state: RunState;
  step_index: number; attempts: number; revision: number; lease_until: number | null;
};
type RuleSnapshot = { approvalActions: string[]; hopLimit: number };
type RuleRef = { id: string; version: number; hash: string };
type Outcome = { rule: RuleRef } & (
  { status: 'admitted' | 'coalesced'; anchor: { runId: string } } |
  { status: 'filtered'; reason: string }
);
type Transition = {
  state: RunState; type: string; stepIndex: number; attempts: number; leaseUntil?: number;
  data?: Record<string, unknown>;
};

function atomic<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function eligible(outcome: Outcome): boolean {
  return outcome.status === 'admitted' || (outcome.status === 'filtered' && outcome.reason === 'hop-limit');
}

function runView(run: RunRow) {
  return {
    runId: run.run_id, source: run.source, eventId: run.event_id, ruleId: run.rule_id,
    ruleVersion: run.rule_version, ruleHash: run.rule_hash, hop: run.hop, depth: run.depth,
    state: run.state, stepIndex: run.step_index, revision: run.revision, plan: JSON.parse(run.plan_json) as RunPlan,
  };
}

export function openAutomationExecution(db: DatabaseSync, clock: () => number = Date.now) {
  atomic(db, () => db.exec(executionSchema));
  const readRun = db.prepare('SELECT * FROM automation_execution_runs WHERE run_id = ?');
  const readEvent = db.prepare('SELECT event_json, decision_json FROM automation_input_events WHERE source = ? AND event_id = ?');
  const readRule = db.prepare('SELECT rule_json, rule_hash FROM automation_rule_versions WHERE rule_id = ? AND rule_version = ?');
  const getReceipt = db.prepare('SELECT step_key, claim_revision, result_json FROM automation_execution_receipts WHERE run_id = ? AND step_index = ?');
  const getApproval = db.prepare('SELECT * FROM automation_execution_approvals WHERE run_id = ? AND step_index = ?');
  const insertApproval = db.prepare(`INSERT INTO automation_execution_approvals
    (run_id, step_index, owner, step_id, digest, status, requested_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`);
  const updateRun = db.prepare(`UPDATE automation_execution_runs
    SET state = ?, step_index = ?, attempts = ?, revision = revision + 1, ready_at = ?, lease_until = ?
    WHERE run_id = ? AND revision = ? AND state = ?`);
  const insertOutbox = db.prepare(`INSERT INTO automation_execution_outbox
    (event_key, run_id, revision, occurred_at, event_type, data_json) VALUES (?, ?, ?, ?, ?, ?)`);

  function runById(runId: string): RunRow | undefined {
    return readRun.get(runId) as RunRow | undefined;
  }

  function ruleSnapshot(ref: RuleRef): RuleSnapshot {
    const row = readRule.get(ref.id, ref.version);
    if (row?.rule_hash !== ref.hash) throw new Error('Missing immutable rule snapshot');
    return JSON.parse(String(row.rule_json)) as RuleSnapshot;
  }

  function publish(runId: string, revision: number, at: number, transition: Transition) {
    const eventKey = key('automation-transition/v1', [runId, revision]);
    const data = { state: transition.state, stepIndex: transition.stepIndex, ...transition.data };
    insertOutbox.run(eventKey, runId, revision, at, transition.type, JSON.stringify(data));
  }

  function advance(run: RunRow, at: number, transition: Transition) {
    const change = updateRun.run(transition.state, transition.stepIndex, transition.attempts, at,
      transition.leaseUntil ?? null, run.run_id, run.revision, run.state);
    if (change.changes !== 1) throw new Error('Run compare-and-set failed');
    publish(run.run_id, run.revision + 1, at, transition);
  }

  function nextStep(run: RunRow, steps: readonly Step[], stepIndex: number, at: number,
    approvalActions: readonly string[], data: Record<string, unknown>): Transition {
    const step = steps[stepIndex];
    if (!step) return { state: 'completed', type: 'run.completed', stepIndex, attempts: 0, data };
    if (!approvalActions.includes(step.action)) {
      return { state: 'queued', type: 'run.queued', stepIndex, attempts: 0, data };
    }
    const approval = approvalScope(run.run_id, run.plan_digest, stepIndex, step);
    insertApproval.run(run.run_id, stepIndex, approval.owner, approval.stepId, approval.digest, at);
    return { state: 'waiting', type: 'approval.requested', stepIndex, attempts: 0, data: { ...data, approval } };
  }

  function enqueue(source: string, eventId: string, ruleId: string, input: RunPlan) {
    id(source);
    id(eventId);
    id(ruleId);
    const plan = normalizePlan(input);
    const serialized = JSON.stringify(plan);
    const digest = key('automation-plan/v1', [serialized]);
    return atomic(db, () => {
      const at = integer(clock());
      const event = readEvent.get(source, eventId);
      if (!event) throw new Error('Missing stored admission');
      const { outcomes } = JSON.parse(String(event.decision_json)) as { outcomes: Outcome[] };
      const outcome = outcomes.find(item => item.rule.id === ruleId);
      if (!outcome || !eligible(outcome)) throw new Error('Admission does not create an execution run');
      const ref = outcome.rule;
      const rule = ruleSnapshot(ref);
      const runId = key('automation-run/v1', [ref.hash, source, eventId]);
      if (outcome.status === 'admitted' && outcome.anchor.runId !== runId) throw new Error('Admission anchor mismatch');
      const existing = runById(runId);
      if (existing) {
        if (existing.plan_digest !== digest) throw new Error('Execution plan conflict');
        return { replayed: true, run: runView(existing) };
      }
      let hop = 0;
      let depth = 0;
      if (plan.origin) {
        const parent = runById(plan.origin.runId);
        const wake = plan.origin.kind === 'wake';
        if (!parent || (wake ? parent.state !== 'completed' : parent.state !== 'running' || parent.lease_until! <= at)) {
          throw new Error('Origin is ineligible');
        }
        hop = parent.hop + Number(wake);
        depth = wake ? 0 : parent.depth + 1;
      }
      const storedHop = (JSON.parse(String(event.event_json)) as { hop: number }).hop;
      if (storedHop !== hop) throw new Error('Admission hop does not match trusted lineage');
      const circuit = hop > rule.hopLimit ? 'hop-limit' : depth > 1 ? 'depth-limit' : undefined;
      const insert = db.prepare(`INSERT INTO automation_execution_runs
        (run_id, source, event_id, rule_id, rule_version, rule_hash, plan_json, plan_digest, hop, depth, state, ready_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`);
      insert.run(runId, source, eventId, ref.id, ref.version, ref.hash, serialized, digest, hop, depth, at);
      const run = runById(runId)!;
      const data = { source, eventId, ruleId, ruleVersion: ref.version, ruleHash: ref.hash, hop, depth,
        sessionId: plan.sessionId, origin: plan.origin };
      if (circuit) {
        advance(run, at, { state: 'circuit', type: 'run.circuit', stepIndex: 0, attempts: 0, data: { ...data, reason: circuit } });
      } else {
        advance(run, at, nextStep(run, plan.steps, 0, at, rule.approvalActions, data));
      }
      return { replayed: false, run: runView(runById(runId)!) };
    });
  }

  function decideApproval(actor: string, scope: Approval, decision: 'approved' | 'denied') {
    id(actor);
    hex(scope.runId);
    integer(scope.stepIndex, 0, MAX_STEPS - 1);
    id(scope.owner);
    id(scope.stepId);
    hex(scope.digest);
    if (decision !== 'approved' && decision !== 'denied') throw new TypeError('Invalid approval decision');
    return atomic(db, () => {
      const row = getApproval.get(scope.runId, scope.stepIndex);
      if (!row || row.owner !== actor || row.owner !== scope.owner || row.step_id !== scope.stepId || row.digest !== scope.digest) {
        return 'mismatch' as const;
      }
      if (row.status === decision) return 'duplicate' as const;
      const run = runById(scope.runId)!;
      if (row.status !== 'pending' || run.state !== 'waiting' || run.step_index !== scope.stepIndex) return 'conflict' as const;
      const at = integer(clock());
      const update = db.prepare(`UPDATE automation_execution_approvals SET status = ?, decided_at = ?
        WHERE run_id = ? AND step_index = ? AND owner = ? AND step_id = ? AND digest = ? AND status = 'pending'`);
      if (update.run(decision, at, scope.runId, scope.stepIndex, actor, scope.stepId, scope.digest).changes !== 1) {
        throw new Error('Approval compare-and-set failed');
      }
      advance(run, at, { state: decision === 'approved' ? 'queued' : 'failed', type: `approval.${decision}`,
        stepIndex: run.step_index, attempts: 0, data: { owner: actor, stepId: scope.stepId, digest: scope.digest } });
      return 'applied' as const;
    });
  }

  function claimNext(leaseMs: number, externalLeaseMs = leaseMs) {
    integer(leaseMs, 1, MAX_LEASE_MS);
    integer(externalLeaseMs, 1, MAX_LEASE_MS);
    return atomic(db, () => {
      const at = integer(clock());
      const run = db.prepare(`SELECT * FROM automation_execution_runs
        WHERE state = 'queued' AND ready_at <= ? ORDER BY ready_at, run_id LIMIT 1`).get(at) as RunRow | undefined;
      if (!run) return null;
      const { plan } = runView(run);
      const step = plan.steps[run.step_index];
      const leaseUntil = integer(at + (step.kind === 'external' ? externalLeaseMs : leaseMs));
      const rule = ruleSnapshot({ id: run.rule_id, version: run.rule_version, hash: run.rule_hash });
      if (rule.approvalActions.includes(step.action)) {
        const scope = approvalScope(run.run_id, run.plan_digest, run.step_index, step);
        const approved = getApproval.get(run.run_id, run.step_index);
        if (approved?.status !== 'approved' || approved.digest !== scope.digest || approved.owner !== scope.owner ||
            approved.step_id !== scope.stepId) throw new Error('Queued restricted step has no exact approval');
      }
      const token: ClaimToken = { runId: run.run_id, revision: run.revision + 1, stepIndex: run.step_index,
        stepKey: stepKey(run.run_id, run.plan_digest, run.step_index) };
      const previous = getReceipt.get(run.run_id, run.step_index - 1);
      const checkpointDigest = previous ? (JSON.parse(String(previous.result_json)) as StepResult).checkpointDigest : null;
      advance(run, at, { state: 'running', type: 'step.claimed', stepIndex: run.step_index,
        attempts: run.attempts + 1, leaseUntil, data: { stepId: step.id, stepKey: token.stepKey, leaseUntil } });
      return { token, step, checkpointDigest, sessionId: plan.sessionId, leaseUntil };
    });
  }

  function finish(token: ClaimToken, input: StepResult) {
    hex(token.runId);
    hex(token.stepKey);
    integer(token.revision, 1);
    integer(token.stepIndex, 0, MAX_STEPS - 1);
    const result = { resultDigest: hex(input.resultDigest), checkpointDigest: hex(input.checkpointDigest) };
    const payload = JSON.stringify(result);
    return atomic(db, () => {
      const run = runById(token.runId);
      if (!run || token.stepKey !== stepKey(run.run_id, run.plan_digest, token.stepIndex)) return 'stale' as const;
      const prior = getReceipt.get(run.run_id, token.stepIndex);
      if (prior) {
        if (prior.claim_revision !== token.revision) return 'stale' as const;
        return prior.result_json === payload ? 'duplicate' as const : 'conflict' as const;
      }
      const at = integer(clock());
      if (run.state !== 'running' || run.revision !== token.revision || run.step_index !== token.stepIndex ||
          run.lease_until! <= at) return 'stale' as const;
      db.prepare('INSERT INTO automation_execution_receipts (run_id, step_index, step_key, claim_revision, result_json) VALUES (?, ?, ?, ?, ?)')
        .run(run.run_id, token.stepIndex, token.stepKey, token.revision, payload);
      const rule = ruleSnapshot({ id: run.rule_id, version: run.rule_version, hash: run.rule_hash });
      const transition = nextStep(run, runView(run).plan.steps, run.step_index + 1, at, rule.approvalActions,
        { receipt: { stepIndex: token.stepIndex, stepKey: token.stepKey, ...result } });
      advance(run, at, transition);
      return 'applied' as const;
    });
  }

  function fail(token: ClaimToken, reason: string) {
    hex(token.runId);
    hex(token.stepKey);
    integer(token.revision, 1);
    integer(token.stepIndex, 0, MAX_STEPS - 1);
    id(reason);
    return atomic(db, () => {
      const at = integer(clock());
      const run = runById(token.runId);
      if (!run || run.state !== 'running' || run.revision !== token.revision || run.step_index !== token.stepIndex ||
          run.lease_until! <= at || token.stepKey !== stepKey(run.run_id, run.plan_digest, token.stepIndex)) return 'stale' as const;
      advance(run, at, { state: 'failed', type: 'step.failed', stepIndex: run.step_index,
        attempts: run.attempts, data: { reason, stepId: runView(run).plan.steps[run.step_index].id, stepKey: token.stepKey } });
      return 'applied' as const;
    });
  }

  function recoverExpired(limit = 50) {
    integer(limit, 1, 100);
    return atomic(db, () => {
      const at = integer(clock());
      const runs = db.prepare(`SELECT * FROM automation_execution_runs WHERE state = 'running' AND lease_until <= ?
        ORDER BY lease_until, run_id LIMIT ?`).all(at, limit) as RunRow[];
      return runs.map(run => {
        const step = runView(run).plan.steps[run.step_index];
        const state = step.kind === 'external' ? 'parked' : run.attempts >= MAX_ATTEMPTS ? 'failed' : 'queued';
        const reason = state === 'parked' ? 'external-outcome-unknown' : state === 'failed' ? 'retry-limit' : 'lease-expired';
        advance(run, at, { state, type: `step.${state === 'queued' ? 'requeued' : state}`, stepIndex: run.step_index,
          attempts: run.attempts, data: { reason, stepId: step.id, stepKey: stepKey(run.run_id, run.plan_digest, run.step_index) } });
        return { runId: run.run_id, state };
      });
    });
  }

  function scanAdmissions(after = 0, limit = 50) {
    integer(after);
    integer(limit, 1, 100);
    return db.prepare(`SELECT seq, source, event_id, decision_json FROM automation_input_events
      WHERE seq > ? ORDER BY seq LIMIT ?`).all(after, limit).map(row => {
      const { outcomes } = JSON.parse(String(row.decision_json)) as { outcomes: Outcome[] };
      return { cursor: Number(row.seq), source: String(row.source), eventId: String(row.event_id), outcomes: outcomes.filter(eligible) };
    });
  }

  function inbox(owner: string, limit = 50): Approval[] {
    id(owner);
    integer(limit, 1, 100);
    return db.prepare(`SELECT run_id, step_index, step_id, digest FROM automation_execution_approvals
      WHERE owner = ? AND status = 'pending' ORDER BY requested_at, run_id, step_index LIMIT ?`).all(owner, limit)
      .map(row => ({ owner, runId: String(row.run_id), stepIndex: Number(row.step_index), stepId: String(row.step_id), digest: String(row.digest) }));
  }

  function readOutbox(limit = 50) {
    integer(limit, 1, 100);
    return db.prepare(`SELECT seq, event_key, run_id, revision, occurred_at, event_type, data_json
      FROM automation_execution_outbox WHERE delivered = 0 ORDER BY seq LIMIT ?`).all(limit)
      .map(row => ({ seq: Number(row.seq), eventKey: String(row.event_key), runId: String(row.run_id),
        revision: Number(row.revision), at: Number(row.occurred_at), type: String(row.event_type), data: JSON.parse(String(row.data_json)) }));
  }

  function ackOutbox(seq: number, eventKey: string) {
    integer(seq, 1);
    hex(eventKey);
    return db.prepare('UPDATE automation_execution_outbox SET delivered = 1 WHERE seq = ? AND event_key = ?').run(seq, eventKey).changes === 1;
  }

  return { enqueue, decideApproval, claimNext, finish, fail, recoverExpired, scanAdmissions, inbox, readOutbox, ackOutbox,
    getRun(runId: string) {
      const run = runById(hex(runId));
      return run ? runView(run) : null;
    },
    getReceipt(runId: string, stepIndex: number) {
      const row = getReceipt.get(hex(runId), integer(stepIndex, 0, MAX_STEPS - 1));
      return row ? { stepKey: String(row.step_key), ...JSON.parse(String(row.result_json)) as StepResult } : null;
    },
  };
}
