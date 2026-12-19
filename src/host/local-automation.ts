import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalFile } from '../security/policy.ts';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dryRunHistory, openRuleAdmission, type Decision } from '../automation/admission.ts';
import { digest, eventDigest, modelAction, normalizeEvent, normalizeRuleSet, type InputEvent, type Rule } from '../automation/rules.ts';
import { automationRuleFile, RuleConflict, type RuleRef } from './automation-rule-file.ts';
import { openAutomationExecution, type RunPlan, type StepResult } from '../automation/execution.ts';
import { approvalScope, hex, id, integer } from '../automation/execution-types.ts';

const prepareAction = 'local.prepare';
export const recordAction = 'local.record';
const previewLifetime = 5 * 60_000;
const leaseMs = 30_000;
const modelLeaseMs = 120_000;
const pageSize = 50;

type Draft = Omit<Rule, 'version' | 'hash'>;
export type PreviewRequest = { expected: RuleRef | null; draft: Draft };
export type ApprovalRequest = { runId: string; stepId: string; decision: 'approve' | 'reject' };
type Execution = ReturnType<typeof openAutomationExecution>;
type LocalClaim = NonNullable<ReturnType<Execution['claimNext']>>;
type Run = NonNullable<ReturnType<Execution['getRun']>>;
export type AutomationScope = { kind: 'all' } | { kind: 'session' | 'project'; id: string | null };
type Location = { projectId: string | null; sourceSessionId: string | null; sourceConversationId: string | null; sourceTurnId: string | null };
const unlinked: Location = { projectId: null, sourceSessionId: null, sourceConversationId: null, sourceTurnId: null };
export type LocalCheckpoint = { runId: string; rule: Rule; event: InputEvent;
  model?: { modelId: string; requestDigest: string } | null };
export type ModelRequest = { project: string; modelId: string; origin: string; text: string; systemPrompt: string; routeDigest: string };
type Options = {
  approver: string;
  authorize: (actor: string, operation: 'read' | 'edit') => boolean;
  clock?: () => number;
  record: (checkpoint: LocalCheckpoint, stepKey: string, checkpointDigest: string) => StepResult;
  model?: {
    resolve: (checkpoint: LocalCheckpoint) => ModelRequest | null;
    run: (checkpoint: LocalCheckpoint, request: ModelRequest, checkpointDigest: string, signal: AbortSignal) => Promise<StepResult | null>;
    usage: (runId: string) => { tokens: number | null; cost: { amount: number; currency: string } | null };
  };
  sessionId: (runId: string) => string;
  conversationId: (sessionId: string) => string | null;
  resultTurnId?: (runId: string) => string | null;
  eventLocation?: (event: InputEvent) => Location;
  knownProject?: (id: string) => boolean;
};

export class HostError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const label = (rule: { id: string; version: number }) => ({ id: rule.id, version: rule.version });

export function openLocalAutomationHost(directory: string, options: Options) {
  const approver = id(options.approver);
  const authorize = options.authorize;
  const clock = options.clock ?? Date.now;
  const dbPath = canonicalFile(directory, 'automation.sqlite', { write: true });
  const db = new DatabaseSync(dbPath);
  try {
    // Rollback-journal exclusive mode retains the SQLite file lock between transactions.
    db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; COMMIT;');
    const admission = openRuleAdmission(db);
    const execution = openAutomationExecution(db, clock);
    db.exec(`CREATE TABLE IF NOT EXISTS local_automation_host (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), approver TEXT NOT NULL, cursor INTEGER NOT NULL
    ) STRICT`);
    db.prepare('INSERT OR IGNORE INTO local_automation_host VALUES (1, ?, 0)').run(approver);
    const state = db.prepare('SELECT approver, cursor FROM local_automation_host WHERE singleton = 1');
    if (state.get()?.approver !== approver) throw new Error('Local automation approver differs from the durable workspace owner');
    const rulesPath = canonicalFile(directory, 'automation/rules.json', { write: true });
    mkdirSync(dirname(rulesPath), { recursive: true, mode: 0o700 });
    const rules = automationRuleFile(canonicalFile(directory, 'automation/rules.json', { write: true }));
    db.exec(`CREATE TABLE IF NOT EXISTS local_automation_source (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), cursor INTEGER NOT NULL) STRICT;
      INSERT OR IGNORE INTO local_automation_source VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS local_automation_checkpoint (run_id TEXT PRIMARY KEY, digest TEXT NOT NULL, checkpoint TEXT NOT NULL) STRICT;`);
    const getSource = db.prepare('SELECT cursor FROM local_automation_source WHERE singleton = 1');
    const setSource = db.prepare('UPDATE local_automation_source SET cursor = ? WHERE singleton = 1');
    const putCheckpoint = db.prepare('INSERT OR IGNORE INTO local_automation_checkpoint VALUES (?, ?, ?)');
    const getCheckpoint = db.prepare('SELECT digest, checkpoint FROM local_automation_checkpoint WHERE run_id = ?');
    const secret = randomBytes(32);
    let closed = false;
    let ticking = false;
    let activeModel: AbortController | null = null;

    function assertOpen() {
      if (closed) throw new Error('Local automation host is closed');
    }

    function permit(actor: string, operation: 'read' | 'edit') {
      assertOpen();
      if (!authorize(id(actor), operation)) throw new HostError(403, 'Automation access denied');
    }

    const version = db.prepare('SELECT rule_hash, rule_json FROM automation_rule_versions WHERE rule_id = ? AND rule_version = ?');
    const storedEvent = db.prepare('SELECT event_json, decision_json FROM automation_input_events WHERE source = ? AND event_id = ?');
    const approvalForStep = db.prepare('SELECT * FROM automation_execution_approvals WHERE run_id = ? AND step_id = ?');
    const runDigest = db.prepare('SELECT plan_digest FROM automation_execution_runs WHERE run_id = ?');
    const advanceCursor = db.prepare('UPDATE local_automation_host SET cursor = ? WHERE singleton = 1');

    function checkedRule(rule: Rule) {
      const row = version.get(rule.id, rule.version);
      if (row && row.rule_hash !== rule.hash) throw new RuleConflict(`Rule version conflict for ${rule.id}@${rule.version}`);
      const action = rule.target.dispatch ?? recordAction;
      if (rule.approvalActions.some(item => item !== action)) {
        throw new HostError(400, `The selected automation action only accepts ${action} as an approval action`);
      }
      return rule;
    }

    function currentRules() {
      return rules.list().map(checkedRule);
    }

    function snapshot(ref: { id: string; version: number; hash: string }): Rule {
      const row = version.get(ref.id, ref.version);
      if (!row || row.rule_hash !== ref.hash) throw new Error('Missing immutable automation rule snapshot');
      return JSON.parse(String(row.rule_json)) as Rule;
    }

    function prepare(ruleId: string, request: PreviewRequest) {
      id(ruleId);
      if (!request || request.draft?.id !== ruleId) throw new HostError(400, 'Draft ID differs from the rule path');
      const expected = request.expected === null ? null : {
        version: integer(request.expected?.version, 1, Number.MAX_SAFE_INTEGER), hash: hex(request.expected?.hash),
      };
      currentRules();
      const candidate = rules.prepare(ruleId, expected, request.draft);
      for (const rule of normalizeRuleSet(candidate.file)) checkedRule(rule);
      return { expected, candidate };
    }

    function signPreview(actor: string, expected: RuleRef | null, rule: Rule, fingerprint: string | null, issuedAt: number) {
      return createHmac('sha256', secret).update(JSON.stringify([actor, expected, rule.id, rule.hash, fingerprint, issuedAt])).digest();
    }

    function dryRun(actor: string, request: PreviewRequest) {
      permit(actor, 'edit');
      const { expected, candidate } = prepare(request?.draft?.id, request);
      // Count only the candidate rule, even when other rules match the same events.
      const proposed = candidate.file.rules.filter(rule => rule.id === candidate.next.id);
      const replay = dryRunHistory(db, { schemaVersion: 1, rules: proposed }, pageSize);
      const issuedAt = integer(clock());
      const signature = signPreview(actor, expected, candidate.next, candidate.fingerprint, issuedAt);
      const { ruleHits, admitted, coalesced } = replay.counts;
      return { previewId: `${issuedAt}.${signature.toString('hex')}`, nextVersion: candidate.next.version,
        sampleCount: replay.decisions.length, truncated: replay.truncated, counts: { ruleHits, admitted, coalesced },
        estimate: { cost: candidate.next.enabled && candidate.next.target.dispatch === modelAction ? null : 0 } };
    }

    function save(actor: string, ruleId: string, request: PreviewRequest & { previewId: string }) {
      permit(actor, 'edit');
      const { candidate, expected } = prepare(ruleId, request);
      const match = typeof request.previewId === 'string' && request.previewId.length <= 81
        ? /^(0|[1-9][0-9]{0,15})\.([a-f0-9]{64})$/u.exec(request.previewId) : null;
      const now = integer(clock());
      const issuedAt = match ? Number(match[1]) : -1;
      if (!match || issuedAt > now || now - issuedAt >= previewLifetime ||
          !timingSafeEqual(Buffer.from(match[2], 'hex'), signPreview(actor, expected, candidate.next, candidate.fingerprint, issuedAt))) {
        throw new HostError(409, '规则预览已失效。规则文件可能已被修改，请重新干跑。');
      }
      return { rule: rules.replace(ruleId, expected, request.draft, candidate.next.hash, candidate.fingerprint) };
    }

    function admit(event: InputEvent) {
      if (storedEvent.get(event.source, event.id)) {
        // Admission verifies the exact event digest and replays its decision without reading rules.
        return admission.admit(event, undefined, clock());
      }
      const file = rules.read();
      for (const rule of normalizeRuleSet(file)) checkedRule(rule);
      return admission.admit(event, file, clock());
    }

    function ingest(input: unknown) {
      assertOpen();
      const event = normalizeEvent(input);
      if (event.hop !== 0 || event.source === 'automation') throw new HostError(400, 'Offline event ingress accepts root events only');
      return admit(event);
    }

    function ingestCompletion(runId: string, occurredAt: number) {
      assertOpen();
      const parent = execution.getRun(runId);
      if (parent?.state !== 'completed') throw new Error('Missing completed automation run');
      return admit(normalizeEvent({ id: parent.runId, source: 'automation', type: 'run.completed', subject: parent.ruleId,
        hop: parent.hop + 1, occurredAt, attributes: { ruleId: parent.ruleId, ruleVersion: parent.ruleVersion } }));
    }

    function reconcile() {
      const batch = execution.scanAdmissions(Number(state.get()?.cursor), pageSize);
      for (const entry of batch) {
        const event = storedEvent.get(entry.source, entry.eventId)!;
        const decision = JSON.parse(String(event.decision_json)) as Decision;
        const origin = entry.source === 'automation' ? { kind: 'wake' as const, runId: entry.eventId } : undefined;
        for (const outcome of entry.outcomes) {
          const rule = snapshot(outcome.rule);
          const runId = digest('automation-run/v1', [rule.hash, entry.source, entry.eventId]);
          const sessionId = options.sessionId(runId);
          const action = rule.target.dispatch ?? recordAction;
          const input = [decision.eventDigest, rule.hash, action];
          if (action === modelAction) {
            // Freeze the request identity before enqueue so the approval scope includes it.
            const existing = getCheckpoint.get(runId);
            if (!existing) {
              const checkpoint: LocalCheckpoint = { runId, rule, event: JSON.parse(String(event.event_json)) };
              const request = resolveModel(checkpoint);
              checkpoint.model = request ? { modelId: request.modelId, requestDigest: requestDigest(request) } : null;
              saveCheckpoint(checkpoint);
            }
            input.push(String(getCheckpoint.get(runId)!.digest));
          }
          const steps: RunPlan['steps'] = [
            { id: prepareAction, action: prepareAction, owner: approver, kind: 'local',
              inputDigest: digest('local-automation-input/v1', [decision.eventDigest, rule.hash, prepareAction]) },
            { id: action, action, owner: approver, kind: action === modelAction ? 'external' : 'local',
              inputDigest: digest('local-automation-input/v1', input) },
          ];
          execution.enqueue(entry.source, entry.eventId, rule.id, { sessionId, steps, ...(origin ? { origin } : {}) });
        }
        // Enqueue is idempotent if a process exits before this cursor update.
        advanceCursor.run(entry.cursor);
      }
      return batch.length;
    }

    function loadCheckpoint(runId: string, expected: string | undefined): LocalCheckpoint | null {
      const row = getCheckpoint.get(runId);
      if (!row || row.digest !== expected) return null;
      try {
        const checkpoint = JSON.parse(String(row.checkpoint)) as LocalCheckpoint;
        return checkpoint.runId === runId && digest('workbench-automation-checkpoint/v1', checkpoint) === expected
          ? checkpoint : null;
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof TypeError) return null;
        throw error;
      }
    }

    function saveCheckpoint(checkpoint: LocalCheckpoint) {
      const checksum = digest('workbench-automation-checkpoint/v1', checkpoint);
      putCheckpoint.run(checkpoint.runId, checksum, JSON.stringify(checkpoint));
      if (getCheckpoint.get(checkpoint.runId)?.digest !== checksum) throw new Error('Automation checkpoint conflicts with its inputs');
      return checksum;
    }

    const requestDigest = (request: ModelRequest) => digest('workbench-automation-model-request/v1', request);
    function resolveModel(checkpoint: LocalCheckpoint) {
      try { return options.model?.resolve(checkpoint) ?? null; }
      catch { return null; }
    }

    function matchesModel(checkpoint: LocalCheckpoint) {
      const request = resolveModel(checkpoint);
      return request && checkpoint.model?.modelId === request.modelId && checkpoint.model.requestDigest === requestDigest(request) ? request : null;
    }

    function boundModelCheckpoint(run: Run, checkpointDigest: string, checkpoint: LocalCheckpoint) {
      return run.plan.steps[1]?.inputDigest === digest('local-automation-input/v1', [
        eventDigest(checkpoint.event), run.ruleHash, modelAction, checkpointDigest,
      ]);
    }

    function executeLocal(claim: LocalClaim): StepResult | null {
      const runId = claim.token.runId;
      if (claim.step.action === prepareAction) {
        const run = execution.getRun(runId)!;
        const rule = snapshot({ id: run.ruleId, version: run.ruleVersion, hash: run.ruleHash });
        const row = storedEvent.get(run.source, run.eventId)!;
        const checkpoint: LocalCheckpoint = { runId, rule, event: JSON.parse(String(row.event_json)) };
        if (rule.target.dispatch === modelAction) {
          const storedDigest = String(getCheckpoint.get(runId)?.digest);
          const prepared = loadCheckpoint(runId, storedDigest);
          if (!prepared?.model || !boundModelCheckpoint(run, storedDigest, prepared) || !matchesModel(prepared)) return null;
          return { resultDigest: storedDigest, checkpointDigest: storedDigest };
        }
        const checkpointDigest = saveCheckpoint(checkpoint);
        return { resultDigest: checkpointDigest, checkpointDigest };
      }
      const checkpointDigest = claim.checkpointDigest;
      if (!checkpointDigest) throw new Error('Missing automation checkpoint reference');
      const checkpoint = loadCheckpoint(runId, checkpointDigest);
      if (!checkpoint) throw new Error('Automation checkpoint is missing or has changed');
      return options.record(checkpoint, claim.token.stepKey, checkpointDigest);
    }

    function dispatch(claim: LocalClaim) {
      const { token } = claim;
      const run = execution.getRun(token.runId)!;
      const checkpointDigest = claim.checkpointDigest!;
      const checkpoint = loadCheckpoint(token.runId, checkpointDigest);
      const request = checkpoint && boundModelCheckpoint(run, checkpointDigest, checkpoint) ? matchesModel(checkpoint) : null;
      if (!checkpoint || !request || !options.model) return execution.fail(token, 'model-request-drift');
      const model = options.model;
      const controller = new AbortController();
      activeModel = controller;
      const timeout = setTimeout(() => {
        controller.abort();
        if (activeModel === controller) activeModel = null;
      }, Math.max(1, claim.leaseUntil - clock() - 5_000));
      timeout.unref();
      void (async () => {
        try {
          const result = await model.run(checkpoint, request, checkpointDigest, controller.signal).catch(() => null);
          if (closed) return;
          if (result && !controller.signal.aborted) execution.finish(token, result);
          else if (!controller.signal.aborted) execution.fail(token, 'model-dispatch-failed');
        } catch (error) {
          // Failure to write a receipt leaves the external claim to expire without redispatch.
          console.error('Local automation model receipt failed', error instanceof Error ? error.name : 'unknown error');
        } finally {
          clearTimeout(timeout);
          if (activeModel === controller) activeModel = null;
        }
      })();
      return 'dispatched' as const;
    }

    function tick() {
      assertOpen();
      if (ticking) throw new Error('Local automation tick is already running');
      ticking = true;
      try {
        const reconciled = reconcile();
        const recovered = execution.recoverExpired(pageSize);
        const claim = activeModel ? null : execution.claimNext(leaseMs, modelLeaseMs);
        if (!claim) return { reconciled, recovered, step: null };
        const action = claim.step.action;
        if (claim.step.owner !== approver || ![prepareAction, recordAction, modelAction].includes(action) ||
            claim.step.kind !== (action === modelAction ? 'external' : 'local') ||
            (action !== prepareAction && !claim.checkpointDigest)) {
          throw new Error('Claim falls outside the local automation plan');
        }
        const result = action === modelAction ? null : executeLocal(claim);
        const status = action === modelAction ? dispatch(claim) : result
          ? execution.finish(claim.token, result) : execution.fail(claim.token, 'model-target-unavailable');
        return { reconciled, recovered, step: { runId: claim.token.runId, stepId: claim.step.id, status } };
      } finally {
        ticking = false;
      }
    }

    function decide(actor: string, approvalDigest: string, request: ApprovalRequest) {
      permit(actor, 'read');
      const runId = hex(request?.runId);
      const stepId = id(request?.stepId);
      hex(approvalDigest);
      if (request.decision !== 'approve' && request.decision !== 'reject') throw new HostError(400, 'Invalid approval decision');
      const run = execution.getRun(runId);
      if (!run) throw new HostError(404, 'Automation run not found');
      if (actor !== approver) throw new HostError(403, 'Only the approval owner can decide');
      const row = approvalForStep.get(runId, stepId);
      if (!row || row.owner !== actor || row.digest !== approvalDigest) throw new HostError(409, 'Approval scope changed');
      const stepIndex = Number(row.step_index);
      const checkpoint = stepIndex > 0 ? execution.getReceipt(runId, stepIndex - 1) : null;
      const scope = approvalScope(runId, String(runDigest.get(runId)?.plan_digest), stepIndex, run.plan.steps[stepIndex]);
      const prepared = checkpoint && loadCheckpoint(runId, checkpoint.checkpointDigest);
      if (!checkpoint || !prepared || scope.digest !== approvalDigest || (run.plan.steps[stepIndex].action === modelAction &&
          (!prepared.model || !boundModelCheckpoint(run, checkpoint.checkpointDigest, prepared)))) {
        throw new HostError(409, 'Approval checkpoint or scope changed');
      }
      const status = execution.decideApproval(actor, scope, request.decision === 'approve' ? 'approved' : 'denied');
      if (status !== 'applied' && status !== 'duplicate') throw new HostError(409, 'Approval has already changed');
      return { runId, decision: request.decision };
    }

    function eventView(event: InputEvent, decision: Decision) {
      return { id: event.id, source: event.source, type: event.type, subject: event.subject,
        receivedAt: decision.receivedAt, status: decision.status,
        outcomes: decision.outcomes.map(outcome => outcome.status === 'filtered'
          ? { rule: label(outcome.rule), status: outcome.status, reason: outcome.reason }
          : { rule: label(outcome.rule), status: outcome.status, runId: outcome.anchor.runId }) };
    }

    function displayState(run: Run) {
      const step = run.plan.steps[run.stepIndex];
      const current = step ? approvalForStep.get(run.runId, step.id) : undefined;
      const resumed = (run.state === 'queued' || run.state === 'running') && current?.status === 'approved';
      return { state: resumed ? 'resumed' as const : run.state,
        detail: current?.status === 'denied' ? 'Owner rejected the automation action' : undefined };
    }

    const localUsage = { tokens: 0, cost: { amount: 0, currency: 'USD' } };
    const runUsage = (rule: Rule, runId: string) => rule.target.dispatch === modelAction
      ? options.model?.usage(runId) ?? { tokens: null, cost: null } : localUsage;
    function modelRoute(runId: string) {
      const receipt = execution.getReceipt(runId, 0);
      const modelId = receipt && loadCheckpoint(runId, receipt.checkpointDigest)?.model?.modelId;
      return modelId ? { modelId, reason: 'configured-tier' } : null;
    }
    const duration = db.prepare(`SELECT max(occurred_at) - min(occurred_at) AS elapsed
      FROM automation_execution_outbox WHERE run_id = ?`);
    const elapsed = (runId: string) => Number(duration.get(runId)?.elapsed ?? 0);

    function locations() {
      const runs = new Map<string, Location>();
      function eventLocation(event: InputEvent): Location {
        if (event.source === 'automation' && event.type === 'run.completed') {
          const parent = execution.getRun(event.id);
          if (parent && parent.hop < event.hop) {
            const location = runLocation(parent);
            const conversationId = options.conversationId(parent.plan.sessionId);
            return conversationId ? { ...location, sourceConversationId: conversationId,
              sourceTurnId: options.resultTurnId?.(parent.runId) ?? null } : location;
          }
        }
        return options.eventLocation?.(event) ?? unlinked;
      }

      function runLocation(run: Run): Location {
        const cached = runs.get(run.runId);
        if (cached) return cached;
        const row = storedEvent.get(run.source, run.eventId)!;
        const location = eventLocation(JSON.parse(String(row.event_json)));
        const target = snapshot({ id: run.ruleId, version: run.ruleVersion, hash: run.ruleHash }).target.project;
        const linked = location.projectId || !options.knownProject?.(target) ? location : { ...location, projectId: target };
        runs.set(run.runId, linked);
        return linked;
      }
      return { eventLocation, runLocation };
    }

    function inScope(scope: AutomationScope, location: Location, conversationId?: string | null) {
      return scope.kind === 'all' || (scope.id !== null && (scope.kind === 'project' ? location.projectId === scope.id
        : [location.sourceSessionId, location.sourceConversationId, conversationId].includes(scope.id)));
    }

    function overview(actor: string, scope: AutomationScope = { kind: 'all' }) {
      permit(actor, 'read');
      const { eventLocation, runLocation } = locations();
      const matches = (location: Location, conversationId?: string | null) => inScope(scope, location, conversationId);
      const matchesRun = (run: Run) => scope.kind === 'all' || matches(runLocation(run), options.conversationId(run.plan.sessionId));
      function page<T, U>(rows: () => Iterable<T>, project: (row: T) => U | undefined): U[] {
        const result: U[] = [];
        if (scope.kind !== 'all' && scope.id === null) return result;
        for (const row of rows()) {
          const view = project(row);
          if (view !== undefined) result.push(view);
          if (result.length === pageSize) break;
        }
        return result;
      }
      const events = page(() => db.prepare(`SELECT event_json, decision_json FROM automation_input_events
        ORDER BY received_at DESC, seq DESC`).iterate(), row => {
        const event: InputEvent = JSON.parse(String(row.event_json));
        const location = eventLocation(event);
        if (!matches(location)) return;
        const view = eventView(event, JSON.parse(String(row.decision_json)));
        const outcomes = scope.kind === 'all' ? view.outcomes : view.outcomes.map(outcome => {
          if (!('runId' in outcome) || !outcome.runId) return outcome;
          const run = execution.getRun(outcome.runId);
          return run && matchesRun(run) ? outcome : { ...outcome, runId: undefined };
        });
        return { ...view, ...location, outcomes };
      });
      const runs = page(() => db.prepare('SELECT run_id, ready_at FROM automation_execution_runs ORDER BY ready_at DESC, run_id')
        .iterate(), row => {
          const run = execution.getRun(String(row.run_id))!;
          if (!matchesRun(run)) return;
          const rule = snapshot({ id: run.ruleId, version: run.ruleVersion, hash: run.ruleHash });
          return { id: run.runId, rule: label(rule), updatedAt: Number(row.ready_at), hop: run.hop, ...displayState(run),
            ...runLocation(run), turnId: options.resultTurnId?.(run.runId) ?? null,
            sessionId: run.plan.sessionId, conversationId: options.conversationId(run.plan.sessionId), tier: rule.target.tier, dispatch: rule.target.dispatch ?? recordAction, modelId: modelRoute(run.runId)?.modelId ?? null,
            elapsedMs: elapsed(run.runId), ...runUsage(rule, run.runId) };
        });
      const approvals = page(() => db.prepare(`SELECT a.* FROM automation_execution_approvals a
        JOIN automation_execution_runs r ON r.run_id = a.run_id AND r.step_index = a.step_index
        WHERE a.status = 'pending' AND r.state = 'waiting'
        ORDER BY (a.owner = ?) DESC, a.requested_at, a.run_id`).iterate(actor), row => {
        const runId = String(row.run_id);
        const stepIndex = Number(row.step_index);
        const run = execution.getRun(runId)!;
        if (!matchesRun(run)) return;
        const checkpoint = execution.getReceipt(runId, stepIndex - 1);
        if (!checkpoint) throw new Error('Pending local approval has no checkpoint');
        const owner = String(row.owner);
        return { ...runLocation(run), digest: String(row.digest), runId, stepId: String(row.step_id), action: run.plan.steps[stepIndex].action,
          summary: run.plan.steps[stepIndex].action === modelAction
            ? `Send the approved instructions to ${modelRoute(runId)?.modelId ?? 'the configured model'} for text generation`
            : 'Save an offline Workbench record from this checkpoint', ownerLabel: owner,
          checkpointRef: checkpoint.checkpointDigest, createdAt: Number(row.requested_at), canDecide: owner === actor };
      });
      const notices = page(() => db.prepare(`SELECT run_id, occurred_at, data_json FROM automation_execution_outbox
        WHERE event_type = 'run.circuit' ORDER BY occurred_at DESC, seq DESC`).iterate(), row => {
        const run = execution.getRun(String(row.run_id))!;
        if (!matchesRun(run)) return;
        return { ...runLocation(run), runId: run.runId, title: 'Automation circuit',
          detail: String(JSON.parse(String(row.data_json)).reason), createdAt: Number(row.occurred_at) };
      });
      return { asOf: integer(clock()), rules: currentRules(), events, runs, approvals, notices };
    }

    function why(actor: string, runId: string, scope: AutomationScope = { kind: 'all' }) {
      permit(actor, 'read');
      hex(runId);
      const run = execution.getRun(runId);
      if (!run) throw new HostError(404, 'Automation run not found');
      const conversationId = options.conversationId(run.plan.sessionId);
      const location = locations().runLocation(run);
      if (!inScope(scope, location, conversationId)) throw new HostError(404, 'Automation run not found in this scope');
      const rule = snapshot({ id: run.ruleId, version: run.ruleVersion, hash: run.ruleHash });
      const row = storedEvent.get(run.source, run.eventId)!;
      const event = JSON.parse(String(row.event_json)) as InputEvent;
      const lastCompleted = Math.min(run.plan.steps.length - 1, run.stepIndex - 1);
      const checkpoint = lastCompleted < 0 ? null : execution.getReceipt(runId, lastCompleted);
      const steps = db.prepare(`SELECT event_type, occurred_at, data_json FROM automation_execution_outbox
        WHERE run_id = ? ORDER BY revision LIMIT 500`).all(runId).map(item => {
        const data = JSON.parse(String(item.data_json));
        return { label: String(item.event_type), status: String(data.state), at: Number(item.occurred_at),
          ...(typeof data.reason === 'string' ? { detail: data.reason } : {}) };
      });
      const { project, role, tier } = rule.target;
      const view = displayState(run);
      const raw = JSON.stringify(event, null, 2);
      return { runId, ...location, turnId: options.resultTurnId?.(runId) ?? null,
        trigger: { id: event.id, source: event.source, type: event.type, subject: event.subject,
          ...(raw && Buffer.byteLength(raw) <= 65_536 ? { raw } : {}) },
        rule: { ...label(rule), hash: rule.hash }, conversationId, target: { project, role, tier, dispatch: rule.target.dispatch ?? recordAction }, sessionId: run.plan.sessionId,
        route: modelRoute(runId), checkpointRef: checkpoint?.checkpointDigest ?? null, memory: [], steps, elapsedMs: elapsed(runId), ...runUsage(rule, runId),
        result: { status: view.state, ...(view.detail ? { summary: view.detail } : {}) } };
    }

    function close() {
      if (closed) return;
      if (ticking) throw new Error('Cannot close during a local automation tick');
      closed = true;
      activeModel?.abort();
      db.close();
    }

    return { ingest, ingestCompletion, tick, dryRun, save, decide, overview, why, close, currentRules,
      projectForRun(actor: string, runId: string) {
        permit(actor, 'read');
        const run = execution.getRun(runId);
        return run ? locations().runLocation(run).projectId : null;
      },
      sourceCursor: () => Number(getSource.get()!.cursor),
      advanceSource: (cursor: number) => setSource.run(integer(cursor, 1)),
      readOutbox: () => execution.readOutbox(pageSize), ackOutbox: execution.ackOutbox };
  } catch (error) {
    db.close();
    throw error;
  }
}
