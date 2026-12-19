import {
  projectAcceptance, ResearchWorkflowError, type ResearchAcceptance, type ResearchCandidate, type ResearchClaim, type ResearchComparison,
  type ResearchPlanInput, type ResearchReceipt, type ResearchScope, type ResearchTask, type ResearchTrial, type ResearchWorkflowStore,
} from './research-workflow.ts';

export type ResearchModelAction =
  | { action: 'get' }
  | { action: 'start'; question: string; comparison: ResearchComparison }
  | { action: 'alternatives'; candidates: ResearchCandidate[] }
  | { action: 'trial'; candidateId: string }
  | { action: 'plan'; plan: ResearchPlanInput }
  | { action: 'graph'; digest: string; tasks: ResearchTask[] };

export type ResearchTrialRequest = { scope: ResearchScope; candidate: ResearchCandidate; comparison: ResearchComparison; signal: AbortSignal };
export type ResearchRecovery = ResearchReceipt | 'unknown' | 'safe-idempotent-replay';

export type ResearchHostAdapter = {
  /** Runs a scoped trial in a host-provisioned worktree or synthetic fixture. */
  trial?: (request: ResearchTrialRequest) => Promise<ResearchTrial>;
  /** Enforces plan scope, enabled leaf role, task tools, and inherited permissions using host state. */
  authorize: (claim: ResearchClaim) => boolean | Promise<boolean>;
  /** Uses the execution ID as receipt key. Honor the signal and report uncertainty on ambiguous effects. */
  dispatch: (claim: ResearchClaim, signal: AbortSignal) => Promise<ResearchReceipt | 'uncertain'>;
  lookupReceipt: (scope: ResearchScope, executionId: string) => Promise<ResearchRecovery>;
  /** Where a role comes from (role file, settings switch). Shown next to the owner so the page never invents one. */
  roleSource?: (scope: ResearchScope, role: string) => string;
};

const scopeKey = (scope: ResearchScope) => JSON.stringify([scope.projectId, scope.sessionId, scope.runId]);

export function createResearchHost(store: ResearchWorkflowStore, adapter: ResearchHostAdapter,
  /** Tasks one advance round may run at once. 1 fits an adapter that shares a single worktree per approved digest. */
  options: { maxParallel?: number } = {}) {
  const maxParallel = Math.max(1, Math.min(8, Math.trunc(options.maxParallel ?? 1) || 1));
  const active = new Map<string, { scope: string; controller: AbortController; authorized: boolean }>();
  const trials = new Map<string, { scope: string; controller: AbortController; result: Promise<ReturnType<ResearchWorkflowStore['recordTrial']>> }>();
  const recovering = new Set<string>();

  return {
    /** Use on the engine's implementation path with host-supplied claim identity. */
    allowsProduction(scope: ResearchScope, executionId?: string, tool?: string): boolean {
      const workflow = store.get(scope);
      if (!workflow) return executionId === undefined;
      const execution = executionId ? active.get(executionId) : undefined;
      if (!execution?.authorized) return false;
      if (execution.scope !== scopeKey(scope)) return false;
      if (execution.controller.signal.aborted) return false;
      if (workflow.plans.at(-1)?.decision?.action !== 'approve') return false;
      const entry = workflow.tasks.find(task => task.executionId === executionId);
      if (entry?.status !== 'running') return false;
      if (tool === undefined) return true;
      return entry.task.tools.some(name => name.toLowerCase() === tool.toLowerCase());
    },
    /** Scope comes from the host/session and must never be accepted as model tool input. */
    async modelAction(scope: ResearchScope, input: ResearchModelAction) {
      if (!input || typeof input !== 'object') throw new ResearchWorkflowError(400, '调研工作流动作无效');
      switch (input.action) {
        case 'get': return store.get(scope);
        case 'start': return store.start(scope, input.question, input.comparison);
        case 'alternatives': return store.alternatives(scope, input.candidates);
        case 'trial': {
          const workflow = store.get(scope);
          const candidate = workflow?.candidates.find(item => item.id === input.candidateId);
          if (!candidate || workflow?.status !== 'research') throw new ResearchWorkflowError(409, '候选不在当前调研阶段');
          if (!adapter.trial) throw new ResearchWorkflowError(409, '当前宿主没有配置隔离试跑');
          const run = adapter.trial;
          const key = JSON.stringify([scopeKey(scope), candidate]);
          const pending = trials.get(key);
          if (pending) return pending.result;
          const controller = new AbortController();
          const result = Promise.resolve().then(() => run({ scope, candidate, comparison: workflow.comparison, signal: controller.signal }))
            .then(receipt => {
              if (controller.signal.aborted) return store.get(scope)!;
              return store.recordTrial(scope, candidate.id, receipt, candidate);
            }).finally(() => trials.delete(key));
          trials.set(key, { scope: scopeKey(scope), controller, result });
          return result;
        }
        case 'plan': return store.submitPlan(scope, input.plan);
        case 'graph': return store.submitGraph(scope, input.digest, input.tasks);
        default: throw new ResearchWorkflowError(400, '调研工作流动作无效');
      }
    },
    /** Claims one task. The host may call concurrently to run independent read/verification tasks. */
    async dispatchNext(scope: ResearchScope) {
      const claim = this.take(scope);
      return claim ? this.run(claim) : null;
    },
    /** Takes the next eligible claim without starting it, so a caller can start independent branches in the same tick. */
    take(scope: ResearchScope): ResearchClaim | null {
      if (recovering.has(scopeKey(scope))) return null;
      // The store writes `roleSource` only when the host answers with a real string, so an optional
      // adapter field never records `undefined` as the owner of a run.
      const roleSource = adapter.roleSource;
      return store.claim(scope, roleSource ? role => roleSource(scope, role) : undefined);
    },
    /** Authorizes and dispatches an already taken claim. */
    async run(claim: ResearchClaim) {
      const scope = claim.scope;
      const controller = new AbortController();
      const execution = { scope: scopeKey(scope), controller, authorized: false };
      active.set(claim.executionId, execution);
      try {
        const allowed = await adapter.authorize(claim);
        if (controller.signal.aborted || !allowed) {
          return store.recordReceipt(scope, claim.executionId, {
            status: controller.signal.aborted ? 'cancelled' : 'failed',
            handoff: { artifacts: [], conclusion: controller.signal.aborted ? '派发前已取消' : '任务权限或实施范围未通过宿主校验', evidence: [], gaps: [] },
          });
        }
        execution.authorized = true;
        const receipt = await adapter.dispatch(claim, controller.signal);
        return store.recordReceipt(scope, claim.executionId, receipt);
      } catch {
        return store.recordReceipt(scope, claim.executionId, 'uncertain');
      } finally {
        active.delete(claim.executionId);
      }
    },
    /** Call on host restart or when reconciling a blocked execution. Work never launches from recovery. */
    async recover(scope: ResearchScope) {
      const key = scopeKey(scope);
      if (recovering.has(key)) return store.get(scope);
      recovering.add(key);
      try {
        const workflow = store.get(scope);
        for (const entry of workflow?.tasks ?? []) {
          const executionId = entry.executionId;
          if (!executionId || active.has(executionId) || !['running', 'uncertain'].includes(entry.status)) continue;
          store.recordReceipt(scope, executionId, 'uncertain');
          const receipt = await Promise.resolve().then(() => adapter.lookupReceipt(scope, executionId)).catch(() => 'unknown' as const);
          if (receipt === 'safe-idempotent-replay') {
            if (store.get(scope)?.status !== 'cancelled') store.requeueIdempotent(scope, executionId);
          } else if (receipt !== 'unknown') store.recordReceipt(scope, executionId, receipt);
        }
        return store.get(scope);
      } finally {
        recovering.delete(key);
      }
    },
    /**
     * Read-only acceptance projection of the durable state. Use after restart or from the product route:
     * it never starts work, so the next item and the original evidence survive a reopen.
     */
    acceptance(scope: ResearchScope): ResearchAcceptance | null {
      const workflow = store.get(scope);
      return workflow ? projectAcceptance(workflow, role => adapter.roleSource?.(scope, role) ?? '未登记') : null;
    },
    /**
     * Operator-driven advance from the normal product route: reconcile a reopened run, then run every task
     * the approved plan makes ready. Returns the acceptance projection; never starts work on its own.
     */
    async advance(scope: ResearchScope, expectedDigest?: string, signal?: AbortSignal): Promise<ResearchAcceptance | null> {
      const assertVersion = () => {
        if (expectedDigest !== undefined && store.get(scope)?.plans.at(-1)?.digest !== expectedDigest) {
          throw new ResearchWorkflowError(409, '方案版本已变更，请重新读取 plan.md');
        }
      };
      assertVersion();
      await this.recover(scope);
      // Claims are taken synchronously, so independent branches start in the same tick; a round that claims nothing ends the advance.
      // Each round admits at most `maxParallel` claims: an adapter that shares one worktree per approved digest
      // (`retainChild` fails while another child holds it) must keep this at 1, or a ready sibling is recorded `uncertain`.
      for (let round = 0; round < 64 && !signal?.aborted; round++) {
        assertVersion();
        const claims: ResearchClaim[] = [];
        // The bound is checked before every take: taking first would leave a claimed task with no runner.
        while (claims.length < maxParallel) {
          const claim = this.take(scope);
          if (!claim) break;
          claims.push(claim);
        }
        if (!claims.length) break;
        await Promise.all(claims.map(claim => this.run(claim)));
      }
      return this.acceptance(scope);
    },
    cancelAsOperator(scope: ResearchScope) {
      const workflow = store.cancelAsOperator(scope);
      const key = scopeKey(scope);
      for (const item of active.values()) if (item.scope === key) item.controller.abort();
      for (const item of trials.values()) if (item.scope === key) item.controller.abort();
      return workflow;
    },
  };
}

export type ResearchHost = ReturnType<typeof createResearchHost>;
