import { graphObservation } from './supervisor-graph.ts';
import { execFile } from 'node:child_process';
import { routeSubagentModel, effortFor } from './auto-route.ts';
import { buildChildSystemPrompt, composeSubagent, resolveChildModel, selectSubagent } from './subagents.ts';
import { projectRouteMode } from './project-guidance.ts';
import { taskGraphs, graphDraft, type Graph } from './supervisor-graph.ts';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { findGit, gitDirectoryArgs, isInsidePath, pathApi, pathKey } from '../platform.ts';
import { canonicalFile, redact } from '../security/policy.ts';
import { listActiveMemoryTopics } from './memory-files.ts';
import { memoryHost } from './memory-host.ts';
import { canReadMemoryScope, visibleMemoryEntries } from './memory-policy.ts';
import { independentSupervisorModels, readSupervisorPolicy, resolveSupervisorModel, type SupervisorPolicy } from './supervisor-config.ts';
import { supervisorLedger, type SupervisorChildRun, type SupervisorOwner } from './supervisor-ledger.ts';
import { decideSupervisorRouting, estimateMicros, type SupervisorRoutingEvidence, type SupervisorRoutingTier } from './supervisor-routing.ts';
import { supervisorPaths, supervisorWriteGuard } from './supervisor-scope.ts';
import { supervisorDiff, supervisorReport, supervisorRoleTiers, supervisorTools, type SupervisorReportInput, type SupervisorOperations, type SupervisorSpawnInput } from './supervisor-tools.ts';
import { childEnv } from './child-env.ts';
import type { ChatStore, Conversation, ConversationContext, EventBus, TodoItem, Turn, TurnBlock } from './types.ts';
import type { ManagedChildAdmission, ManagedChildRequest } from './worktrees.ts';

const exec = promisify(execFile);
const retryPrefix = 'retry:';
const tiers: SupervisorRoutingTier[] = ['T1', 'T2', 'T3'];
const packetFor = (task: string, acceptance: string, allowedPaths: readonly string[], parentData: string[] = [], verification?: unknown, previousRun?: RetryEvidence) =>
  JSON.stringify({ task: redact(task), acceptance: redact(acceptance), allowedPaths, parentData, verification, previousRun });
type MailState = 'pending' | 'sending' | 'queued' | 'unconfirmed';
const mailKey = (id: string, sequence: number) => `supervisor:delivery:${id}:${sequence}`;
type Verification = { runId: string; fingerprint: string; files: string; diff: string; partial: boolean };
type RetryEvidence = { runId: string; resultDigest: string; result?: string };
type RetryOffer = { turnId: string; resultDigest: string; tier: SupervisorRoutingTier; modelId: string;
  trigger: 'stop-hook-feedback' | 'consecutive-no-progress' };
type RetryDispatch = { manual: boolean; revision: number; evidence: RetryEvidence };
const readTools = ['read', 'grep', 'find', 'ls'];
const failedWrite = (block: TurnBlock) => block.kind === 'tool' && ['write', 'edit'].includes(block.name)
  && (block.status === 'error' || block.status === 'denied');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = (value: string) => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(value);
function clip(text: string, size = 4096) {
  const bytes = Buffer.from(redact(text).replace(/\0/g, ''));
  if (bytes.length <= size) return bytes.toString();
  let end = size;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString();
}

const handoffBytes = (packet: unknown) => Buffer.byteLength(JSON.stringify(packet));
function handoffText(text: string, size: number) {
  const clean = redact(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff]/gu, ' ');
  const preview = clip(clean, size);
  return handoffBytes(preview) <= size + 2 ? preview : clip(clean, Math.floor(size / 2));
}

function handoffMemoryIds(runtime: string, store: ChatStore, parent: Conversation, target: Conversation, turnId: string) {
  const usage = parent.memoryUsage;
  const entries = parent.lastMemoryInjection?.entries;
  if (parent.archived || target.archived || parent.memoryEnabled === false || target.memoryEnabled === false ||
    !usage || usage.turnId !== turnId || !entries || entries.length !== usage.ids.length) return [];
  const sourceHost = memoryHost(parent, 'read', store);
  const targetHost = memoryHost(target, 'read', store);
  if (!sourceHost || !targetHost) return [];
  // pinnedMemory records each emitted entry in the same order as its usage ID.
  const candidates = entries.flatMap(({ scope }, index) => {
    const id = usage.ids[index]!;
    return validId(id) && canReadMemoryScope(sourceHost, scope) && canReadMemoryScope(targetHost, scope) ? [{ id, scope }] : [];
  });
  const scopes = new Set(candidates.map(({ scope }) => scope));
  if (!scopes.size) return [];
  const activeTopics = listActiveMemoryTopics(runtime, scopes).map(({ meta }) => meta);
  const active = new Set(visibleMemoryEntries(targetHost, visibleMemoryEntries(sourceHost, activeTopics)).map(meta => JSON.stringify([meta.scope, meta.id])));
  return [...new Set(candidates.filter(({ scope, id }) => active.has(JSON.stringify([scope, id]))).map(({ id }) => id))];
}

async function repositoryHead(project: string, writer: boolean) {
  const git = findGit();
  if (git) {
    try {
      const { stdout } = await exec(git, [...gitDirectoryArgs(project), 'rev-parse', '--verify', 'HEAD'],
        { cwd: project, timeout: 5000, windowsHide: true, maxBuffer: 4096, env: childEnv(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }) });
      const hash = stdout.trim();
      if (/^[a-f0-9]{40,64}$/.test(hash)) return hash;
    } catch { /* an explorer may work in a non-Git project */ }
  }
  if (writer) throw new Error('写者需要可验证的 Git HEAD');
  return 'filesystem:' + digest(pathKey(project));
}

const budgetFor = (policy: SupervisorPolicy) => ({ maxChildren: policy.maxParallel, tokenBudget: policy.sessionTokenLimit,
  costBudgetMicros: policy.costCeilingUSD === null ? undefined : Math.floor(policy.costCeilingUSD * 1_000_000) });

export function createSupervisor({ store, bus, runtime, workspace, workspaceDiff, busy, retryContext, memoryEnabled }: {
  store: ChatStore;
  bus: EventBus;
  runtime?: string;
  busy?(conversationId: string): boolean;
  retryContext?(conversationId: string, turnId: string): ConversationContext | undefined;
  memoryEnabled?(): boolean;
  workspaceDiff?(runId: string, allowedPaths: readonly string[]): Promise<{ files: string; patch: string; truncated: boolean }>;
  workspace(input: ManagedChildRequest): Promise<ManagedChildAdmission>;
}) {
  const ledger = supervisorLedger(store.db);
  const jobs = new Map<string, { job: Promise<void>; abort: AbortController }>();
  let closing = false;
  const inboxes = new Map<string, (sequence: number, text: string) => Promise<MailState>>();
  const deliverMail = async (runId: string, sequence: number, text: string, send: (text: string) => Promise<void>) => {
    const key = mailKey(runId, sequence);
    const existing = store.getState<MailState>(key);
    if (existing && existing !== 'pending') return existing;
    store.setState(key, 'sending');
    let state: MailState;
    try { await send(text); state = 'queued'; } catch { state = 'unconfirmed'; }
    store.setState(key, state);
    return state;
  };
  const origins = (origin: string | undefined) => !origin || origin === 'user';
  const modeKey = (id: string) => `supervisor:mode:${id}`;
  const permitted = (ctx: ConversationContext) => origins(ctx.conversation.origin) && store.getState(modeKey(ctx.conversation.id)) === true
    && Boolean(readSupervisorPolicy(store).revision);
  const ownerFor = (ctx: ConversationContext): SupervisorOwner => {
    const current = store.getConversation(ctx.conversation.id);
    if (!current || !origins(current.origin) || current.project !== ctx.conversation.project) throw new Error('当前会话无权访问该运行');
    return ownerForProject(current.id, current.project);
  };
  const ownerForProject = (conversationId: string, project: string): SupervisorOwner => {
    const projectId = digest(pathKey(realpathSync.native(project)));
    return { kind: 'owner', conversationId, projectId, rootRunId: digest([conversationId, projectId]).slice(0, 40) };
  };
  const currentModel = (ctx: ConversationContext) => ctx.activeModelId?.()
    ?? store.getConversation(ctx.conversation.id)?.modelId ?? '';
  const grantKey = (owner: SupervisorOwner) => `supervisor:write-grant:${owner.rootRunId}`;
  const grant = (owner: SupervisorOwner) => store.getState<{ revision: number; paths: string[] }>(grantKey(owner)) ?? { revision: 0, paths: [] };
  const writeAllowed = (project: string, claims: readonly string[], leases: readonly string[]) => claims.every(claim =>
    leases.some(lease => isInsidePath(pathApi.resolve(project, lease), pathApi.resolve(project, claim))));
  const find = (owner: SupervisorOwner, runId: string) => {
    if (!validId(runId)) throw new Error('无效的子运行 ID');
    const found = ledger.listChildren(owner).find(run => run.runId === runId);
    if (!found) throw new Error('运行不存在或当前会话无权访问');
    return found.status === 'running' && !jobs.has(runId) ? ledger.interrupt(owner, runId) : found;
  };
  const emit = (run: SupervisorChildRun, turnId: string, operation: string, process?: { pid: number; sessionId: string }) => {
    bus.emit({ type: 'supervisor_run', conversationId: run.conversationId, agent_id: run.runId,
      payload: { rootRunId: run.rootRunId, parentRunId: run.parentRunId, runId: run.runId, requestId: run.requestId,
        ...(process ? { sessionId: process.sessionId, processId: process.pid } : {}), attemptId: `${run.runId}:1`,
        turnId, status: run.status, tier: run.tier, actualModel: run.model, operation } });
    if (runtime) {
      try {
        const path = canonicalFile(runtime, 'decisions.tsv');
        const row = [new Date().toISOString(), 'M3', operation, `${run.tier}:${run.model}`, `${turnId}/${run.runId}`, run.status];
        const header = existsSync(path) ? '' : 'ts\tphase\tdecision\twhy\tevidence\tresult\n';
        appendFileSync(path, header + row.map(value => value.replace(/[\t\r\n]/g, ' ')).join('\t') + '\n', { encoding: 'utf8', mode: 0o600 });
      } catch { /* journal and ledger remain authoritative if the audit projection cannot be written */ }
    }
  };
  const card = (ctx: ConversationContext, run: SupervisorChildRun, turnId: string, blocks: TurnBlock[] = [], insert = false, responseModel?: string) => {
    const settlement = run.settlement;
    const status = settlement ? settlement.outcome === 'succeeded' ? 'completed' : settlement.outcome === 'cancelled' ? 'killed' : 'failed' : run.status === 'interrupted' ? 'failed' : 'running';
    const block: Extract<TurnBlock, { kind: 'subagent' }> = { kind: 'subagent', id: `supervisor:${run.runId}`, agentId: run.runId, agentType: `${run.role} · ${run.tier}`,
      description: clip(run.task, 200), status, summary: settlement?.result ?? (run.status === 'interrupted' ? '运行中断，需核对回执和用量' : '子运行执行中'), modelId: run.model, childTurns: blocks,
      ...(settlement ? { totalTokens: settlement.actualTokens } : {}), ...(responseModel ? { responseModel } : {}) };
    if (insert) ctx.upsertBlock(block);
    else if (ctx.updateChildBlock) ctx.updateChildBlock(turnId, block);
    else if (ctx.turnId() === turnId) ctx.upsertBlock(block);
  };

  function launch(ctx: ConversationContext, owner: SupervisorOwner, run: SupervisorChildRun, turnId: string, durationMs: number, verification?: Verification, retry?: RetryDispatch) {
    if (closing || jobs.has(run.runId)) return;
    const abort = new AbortController();
    const child = { ...owner, kind: 'child' as const, runId: run.runId };
    const job = Promise.resolve().then(async () => {
      if (!ledger.claim(child)) return;
      const running = find(owner, run.runId);
      emit(running, turnId, 'dispatch');
      card(ctx, running, turnId, [], retry?.manual);
      const deadline = Date.now() + durationMs;
      const timer = setTimeout(() => abort.abort(), durationMs);
      timer.unref();
      let release: (() => void) | undefined;
      let dispatched = false;
      let report: SupervisorReportInput | undefined;
      let acceptanceFailed = false;
      let writeFailuresAtReport = new Set<string>();
      try {
        const writer = run.role === 'writer';
        let cwd = ctx.conversation.project;
        let writeGuard: ReturnType<typeof supervisorWriteGuard> | undefined;
        if (writer) {
          if (run.baseline !== await repositoryHead(cwd, true)) throw new Error('父检出的 HEAD 已变化，需要重新派发');
          const lease = grant(owner);
          if (!writeAllowed(cwd, run.allowedPaths, lease.paths)) throw new Error('写入路径超出用户授权');
          const admission = await workspace({ id: run.runId, parentConversationId: owner.conversationId,
            title: clip(run.task, 150), ownedPaths: run.allowedPaths, roleLeases: lease.paths, expectedHead: run.baseline });
          if (admission.status === 'ambiguous') {
            const interrupted = ledger.interrupt(owner, run.runId);
            emit(interrupted, turnId, 'worktree-ambiguous');
            card(ctx, interrupted, turnId);
            return;
          }
          if (admission.status === 'rejected') throw new Error(admission.reason);
          cwd = admission.workspace.path;
          release = admission.release;
          writeGuard = supervisorWriteGuard(cwd, run.allowedPaths, () => !abort.signal.aborted && jobs.has(run.runId) && grant(owner).revision === lease.revision);
          ledger.appendReceipt(child, run.runId, { sender: 'host', body: JSON.stringify({ workspace: cwd, branch: admission.workspace.branch,
            baseCommit: admission.workspace.baseCommit, conversationId: admission.workspace.conversationId }) });
        }
        const changes = new Map<string, TurnBlock>();
        const verificationText = verification ? redact(verification.diff) : '';
        const paged = Boolean(verification && Buffer.byteLength(verificationText) > 1000);
        let verifiedThrough = 0;
        const readDiff = supervisorDiff(cursor => {
          if (!verification || cursor > verifiedThrough || abort.signal.aborted) throw new Error('核验游标无效');
          let next = Math.min(cursor + 900, verificationText.length);
          const boundary = verificationText.charCodeAt(next);
          if (boundary >= 0xdc00 && boundary <= 0xdfff) next--;
          verifiedThrough = Math.max(verifiedThrough, next);
          return { text: verificationText.slice(cursor, next), next, done: next === verificationText.length };
        });
        const reportTool = supervisorReport(async input => {
          if (abort.signal.aborted || !jobs.has(run.runId)) throw new Error('子运行已失效');
          if (Buffer.byteLength(JSON.stringify(input)) > 4096) throw new Error('报告必须在 4096 字节内');
          if (verification && !input.verdict) throw new Error('独立核验报告需要 pass 或 fail 判定');
          if (verification && input.verdict === 'pass' && (verification.partial || (paged && verifiedThrough < verificationText.length))) {
            throw new Error('需读取完整可核验差异，才能报告通过');
          }
          if (report && digest(report) === digest(input)) return { accepted: true, replayed: true };
          report = input;
          writeFailuresAtReport = new Set([...changes.values()].filter(failedWrite).map(block => block.id));
          ledger.appendMessage(child, run.runId, { sender: 'child-report', model: run.model,
            body: JSON.stringify({ summary: redact(input.summary), evidence: input.evidence.map(redact), verdict: input.verdict }) });
          return { accepted: true };
        });
        const priorMessages = ledger.readTranscript(child, run.runId).filter(entry => entry.kind === 'message' && entry.sender === 'parent');
        if (abort.signal.aborted) throw new Error('子运行已超时');
        const proof = verification ? { runId: verification.runId, fingerprint: verification.fingerprint, files: verification.files,
          partial: verification.partial, ...(paged ? { readWith: 'read_verification' } : { diff: verificationText }) } : undefined;
        const initialMessages = priorMessages.slice(-4);
        const startPacket = () => packetFor(run.task, run.context ?? '', run.allowedPaths, initialMessages.map(item => item.body), proof, retry?.evidence);
        let prompt = startPacket();
        while (Buffer.byteLength(prompt) > 4096 && initialMessages.length) {
          initialMessages.shift();
          prompt = startPacket();
        }
        if (Buffer.byteLength(prompt) > 4096) throw new Error('交接数据超出 4096 字节');
        if (proof) ledger.appendReceipt(child, run.runId, { sender: 'host-verification', body: JSON.stringify(proof) });
        if (retry) {
          const { policy, revision } = readSupervisorPolicy(store);
          const modelId = resolveSupervisorModel(policy, run.tier as SupervisorRoutingTier, currentModel(ctx));
          if (closing || !permitted(ctx) || revision !== retry.revision || ctx.turnId() !== turnId
            || ctx.access() !== 'edit' || ownerFor(ctx).rootRunId !== owner.rootRunId || modelId !== run.model
            || !ctx.models.get(run.model)?.toolCall || (retry.manual && !retryTurn(owner, turnId))) {
            throw new Error('重试授权或模型已变化');
          }
        }
        const strategy=ctx.conversation.autoRoute;
        const auto=strategy && strategy!=='manual' && projectRouteMode(store,ctx.conversation.project,true)==='auto';
        const intent=run.task.split('\n项目目标：')[0]||run.task;
        const profile=auto ? selectSubagent(intent,ctx.settings,run.role as SupervisorSpawnInput['role']) : null;
        const agent=profile&&!profile.group ? composeSubagent(profile,intent,ctx.settings) : null;
        const entry=ctx.models.get(run.model);
        const effort=auto && entry ? (agent && routeSubagentModel(agent,run.task,strategy,[entry])?.primary.thinking)
          || effortFor(entry,run.tier==='T1'?1:2) : undefined;
        const permission=writer?'auto-edit':'ask';
        const tools=(writer ? [...readTools,'edit','write']:readTools.slice())
          .filter(t=>!agent||agent.tools.some(a=>a===t));
        if(agent)ledger.appendReceipt(child,run.runId,{sender:'host-expert',body:JSON.stringify({
          name:agent.name,sha256:agent.abilities[0].sha256,abilities:agent.abilities,model:run.model,effort
        })});
        const childResult = await ctx.spawnChild({
          systemPrompt: (agent?buildChildSystemPrompt(agent,{permission,cwd,tools:[...tools,'report',...(verification?['read_verification']:[])],runtime:ctx.runtime,task:run.task})+'\n':'')+'你是当前运行的独立子代理。只使用已开放的工具，只按宿主授权行动。完成后调用 report，逐条提供可复核证据。',
          prompt,
          agentId: run.runId, modelId: run.model, permission: writer ? 'auto-edit' : 'ask', cwd, signal: abort.signal, ...(writeGuard ? { writeGuard } : {}),
          tools, customTools: verification ? [reportTool, readDiff] : [reportTool],
          execution: { ...(graphContexts.has(ctx)&&readSupervisorPolicy(store).revision===0?{nativeOutput:true}:{}), ...(effort?{graphThinking:effort}:{}), modelId: run.model, tokenLimit: run.reservedTokens, tier: run.tier, reason: 'explicit tier', ownerTurnId: turnId, deadline,
            ...(writer ? { writerProcess(identity) {
              ledger.appendReceipt(child, run.runId, { sender: 'host-process', body: JSON.stringify(identity) });
              emit(running, turnId, 'writer-ready', identity);
            } } : {}),
            bindInbox(send) {
              dispatched = true;
              const included = new Set(initialMessages.map(entry => entry.sequence));
              const needed = ledger.readTranscript(child, run.runId)
                .filter(entry => entry.kind === 'message' && entry.sender === 'parent' && !included.has(entry.sequence));
              for (const sequence of included) store.setState(mailKey(run.runId, sequence), 'queued');
              let queue: Promise<unknown> = Promise.resolve();
              const deliver = (sequence: number, text: string) => {
                const pending = queue.then(() => deliverMail(run.runId, sequence, text, send));
                queue = pending.catch(() => undefined);
                return pending;
              };
              inboxes.set(run.runId, deliver);
              for (const entry of needed) void deliver(entry.sequence, entry.body).catch(() => undefined);
              return () => { inboxes.delete(run.runId); };
            },
            checkStop: ({ blocks, round }) => {
              const unresolvedWrite = writer && blocks.some(block => failedWrite(block) && !writeFailuresAtReport.has(block.id));
              const reason = !report?.evidence.some(item => item.trim()) ? '使用 report 补交可复核证据和简明结果。'
                : report.verdict === 'fail' || unresolvedWrite || (writer && blocks.some(block => block.kind === 'error'))
                  ? '有错误待处理，请核对实际变更并修复。' : null;
              if (reason && round === 1) acceptanceFailed = true;
              return reason ? `SubagentStop：${reason}` : null;
            },
          },
          onBlock(block) { changes.set(block.id, block); card(ctx, running, turnId, [...changes.values()]); },
        });
        if (dispatched && childResult.usage === null) {
          const interrupted = ledger.interrupt(owner, run.runId);
          emit(interrupted, turnId, 'usage-unconfirmed');
          card(ctx, interrupted, turnId, childResult.blocks, false, childResult.responseModel);
          return;
        }
        const overrun = !(graphContexts.has(ctx)&&readSupervisorPolicy(store).revision===0) && (childResult.usage?.totalTokens ?? 0) > run.reservedTokens;
        const summary = (agent ? agent.abilities.map(a=>a.name).join(' + ')+' · '+run.model+' · '+effort+'\n':'') + (overrun ? '供应商回报的实际用量超出子运行预留，本次产物需重新核对。'
          : report ? `${report.summary}\n${report.evidence.join('\n')}` : childResult.text);
        const outcome = childResult.status === 'completed' && !overrun && report && report.verdict !== 'fail'
          && (!verification || report.verdict === 'pass') && !childResult.violations?.length ? 'succeeded'
          : childResult.status === 'killed' ? 'cancelled' : 'failed';
        const cost = childResult.usage?.costUSD;
        const finished = ledger.settle(child, run.runId, { outcome, result: clip(summary), actualTokens: childResult.usage?.totalTokens ?? 0,
          ...(typeof cost === 'number' && cost >= 0 ? { actualCostMicros: Math.ceil(cost * 1_000_000) } : {}) });
        emit(finished, turnId, 'settle');
        card(ctx, finished, turnId, childResult.blocks, false, childResult.responseModel);
        const evidence: SupervisorRoutingEvidence | undefined = acceptanceFailed ? { stopHook: 'blocked' }
          : childResult.noProgress ? { consecutiveNoProgress: 2 } : undefined;
        if (!run.requestId.startsWith('dag:') && evidence && outcome === 'failed' && !overrun && !abort.signal.aborted && ctx.turnId() === turnId
          && run.role !== 'verifier' && !run.requestId.startsWith(retryPrefix)) {
          try { await considerRetry(ctx, owner, finished, turnId, evidence, abort.signal); }
          catch { emit(finished, turnId, 'retry-budget-or-admission-blocked'); }
        }
      } catch (error) {
        const failed = dispatched ? ledger.interrupt(owner, run.runId) : ledger.settle(child, run.runId, {
          outcome: abort.signal.aborted ? 'cancelled' : 'failed', actualTokens: 0, actualCostMicros: 0,
          result: clip(error instanceof Error ? error.message : String(error)),
        });
        emit(failed, turnId, 'failed');
        card(ctx, failed, turnId);
      } finally {
        clearTimeout(timer);
        release?.();
        inboxes.delete(run.runId);
      }
    }).finally(() => jobs.delete(run.runId));
    jobs.set(run.runId, { job, abort });
    void job.catch(() => undefined);
  }

  const retryEvidence = (source: SupervisorChildRun) => ({ runId: source.runId, resultDigest: digest(source.settlement!.result) });
  const fitsRetry = (source: SupervisorChildRun, previousRun: RetryEvidence) => Buffer.byteLength(packetFor(
    source.task, source.context ?? '', source.allowedPaths, [], undefined, previousRun)) <= 4096;

  function retryTurn(owner: SupervisorOwner, turnId: string) {
    const turn = store.getTurn(turnId);
    return turn?.conversationId === owner.conversationId && turn.status !== 'running' && !turn.undone && !turn.hidden
      && turn.access !== 'read' && !busy?.(owner.conversationId);
  }

  function retryRoute(ctx: ConversationContext, owner: SupervisorOwner, run: SupervisorChildRun, policy: SupervisorPolicy,
    evidence: SupervisorRoutingEvidence, reserved?: SupervisorChildRun) {
    const budget = budgetFor(policy);
    const children = ledger.listChildren(owner).filter(child => child.runId !== reserved?.runId);
    const spent = children.reduce((state, child) => {
      const amount = child.settlement?.actualCostMicros ?? child.reservedCostMicros;
      return { cost: state.cost + (amount ?? 0), known: state.known && amount !== undefined,
        tokens: state.tokens + (child.settlement?.actualTokens ?? child.reservedTokens) };
    }, { cost: 0, known: true, tokens: 0 });
    if (spent.tokens + run.reservedTokens > budget.tokenBudget) throw new Error('Supervisor token budget exceeded');
    if (children.filter(child => child.status !== 'settled').length >= budget.maxChildren) throw new Error('Supervisor child slot limit reached');
    const remainingBudget = budget.costBudgetMicros === undefined ? null : spent.known ? (budget.costBudgetMicros - spent.cost) / 1_000_000 : -1;
    const allowedPool = tiers.flatMap(tier => {
      const id = resolveSupervisorModel(policy, tier, currentModel(ctx));
      const model = id ? ctx.models.get(id) : null;
      if (!model?.toolCall || model.id !== id) return [];
      const cost = estimateMicros(model, run.reservedTokens);
      return [{ modelId: id, tier, available: true, estimatedCost: cost === undefined ? null : cost / 1_000_000 }];
    });
    return decideSupervisorRouting({ current: { modelId: run.model, tier: run.tier as SupervisorRoutingTier, upgradeUsed: false },
      mode: run.role === 'writer' ? 'locked' : policy.mode, boundary: 'failure', evidence, allowedPool, remainingBudget, shadow: true });
  }

  function retryOffer(owner: SupervisorOwner, run: SupervisorChildRun): RetryOffer | undefined {
    if(run.requestId.startsWith('dag:'))return;
    if (run.role !== 'explorer' || run.allowedPaths.length || run.verifyRunId || run.requestId.startsWith(retryPrefix)
      || run.settlement?.outcome !== 'failed') return;
    const receipt = ledger.readTranscript(owner, run.runId).find(chunk => chunk.kind === 'lifecycle' && chunk.sender === 'host-retry-eligible');
    if (!receipt) return;
    const offer = JSON.parse(receipt.body) as RetryOffer;
    if (offer.resultDigest === digest(run.settlement.result)) return offer;
  }

  const evidenceFor = (offer: RetryOffer): SupervisorRoutingEvidence =>
    offer.trigger === 'stop-hook-feedback' ? { stopHook: 'blocked' } : { consecutiveNoProgress: 2 };
  const candidateFor = (route: ReturnType<typeof decideSupervisorRouting>) =>
    route.reason === 'upgraded' ? route.selected : route.shadowCandidate;

  async function considerRetry(ctx: ConversationContext, owner: SupervisorOwner, run: SupervisorChildRun, turnId: string, evidence: SupervisorRoutingEvidence, signal: AbortSignal) {
    const { policy, revision } = readSupervisorPolicy(store);
    if (closing || !revision || !permitted(ctx) || !tiers.includes(run.tier as SupervisorRoutingTier)) return;
    const route = retryRoute(ctx, owner, run, policy, evidence);
    ledger.appendMessage(owner, run.runId, { sender: 'host-route', body: JSON.stringify(route) });
    const candidate = candidateFor(route);
    if (!candidate?.modelId || (route.trigger !== 'stop-hook-feedback' && route.trigger !== 'consecutive-no-progress')) return;
    if (route.shadowCandidate) {
      emit(run, turnId, 'shadow-escalate');
      const reason = route.trigger === 'stop-hook-feedback' ? '子运行未通过补证' : '重复轮次未取得新证据';
      const message = run.role === 'writer' ? '写者工作树可能包含部分改动，请先复核。' : `锁定模式建议升档至 ${candidate.tier}（${candidate.modelId}）。`;
      ctx.upsertBlock({ kind: 'notice', id: `supervisor-route:${run.runId}`, text: `${message}${reason}。` });
    }
    if (run.role !== 'explorer' || run.allowedPaths.length || run.verifyRunId) return;
    const evidencePacket = retryEvidence(run);
    if (!fitsRetry(run, evidencePacket)) return;
    const offer: RetryOffer = { turnId, resultDigest: evidencePacket.resultDigest, tier: candidate.tier,
      modelId: candidate.modelId, trigger: route.trigger };
    ledger.appendReceipt(owner, run.runId, { sender: 'host-retry-eligible', body: JSON.stringify(offer) });
    if (route.reason === 'upgraded') await admitRetry(ctx, owner, run, offer, revision, false, signal);
  }

  async function admitRetry(ctx: ConversationContext, owner: SupervisorOwner, source: SupervisorChildRun, offer: RetryOffer,
    revision: number, manual: boolean, sourceSignal?: AbortSignal) {
    const { turnId, tier, modelId, trigger, resultDigest } = offer;
    const requestId = retryPrefix + source.runId;
    const binding = JSON.stringify({ sourceRunId: source.runId, ...offer });
    const response = (run: SupervisorChildRun, replayed: boolean) => ({ sourceRunId: source.runId, runId: run.runId,
      rootRunId: run.rootRunId, tier: run.tier, modelId: run.model, status: run.status, replayed });
    const existing = () => {
      const prior = ledger.findRequest(owner, requestId);
      if (prior && (prior.tier !== tier || prior.model !== modelId || !ledger.readTranscript(owner, prior.runId).some(chunk =>
        chunk.kind === 'lifecycle' && chunk.sender === 'host-retry-source' && chunk.body === binding))) {
        throw new Error('该失败运行的重试编号已使用');
      }
      return prior;
    };
    const replay = (prior: SupervisorChildRun | undefined) => prior && (prior.status !== 'allocated' || jobs.has(prior.runId));
    const allowed = () => !closing && !sourceSignal?.aborted && permitted(ctx) && readSupervisorPolicy(store).revision === revision
      && ownerFor(ctx).rootRunId === owner.rootRunId && ctx.turnId() === turnId && ctx.access() === 'edit'
      && (!manual || retryTurn(owner, turnId));
    if (!allowed()) throw new Error('重试授权、父轮次或策略已变化');
    const previous = existing();
    if (previous && replay(previous)) return response(previous.status === 'running' ? find(owner, previous.runId) : previous, true);
    if (await repositoryHead(ctx.conversation.project, false) !== source.baseline) throw new Error('父检出的 HEAD 已变化');
    if (!allowed()) throw new Error('重试授权、父轮次或策略已变化');
    const prior = existing();
    if (prior && replay(prior)) return response(prior.status === 'running' ? find(owner, prior.runId) : prior, true);
    const { policy } = readSupervisorPolicy(store);
    const route = retryRoute(ctx, owner, source, policy, evidenceFor(offer), prior);
    const selected = manual ? candidateFor(route) : route.reason === 'upgraded' ? route.selected : undefined;
    const model = ctx.models.get(modelId);
    if (selected?.tier !== tier || selected.modelId !== modelId || !model?.toolCall || model.id !== modelId) {
      throw new Error('当前策略、模型或预算不允许所请求的升档');
    }
    const allocation = { requestId, task: source.task, context: source.context, baseline: source.baseline, role: 'explorer', tier,
      model: modelId, reservedTokens: source.reservedTokens, reservedCostMicros: estimateMicros(model, source.reservedTokens), allowedPaths: [] };
    const evidence = { runId: source.runId, resultDigest };
    const completeEvidence = { ...evidence, result: source.settlement!.result };
    if (!fitsRetry(source, evidence)) throw new Error('重试交接数据超出 4096 字节');
    store.db.exec('SAVEPOINT supervisor_retry');
    let admitted: ReturnType<typeof ledger.allocate>;
    try {
      admitted = ledger.allocate(owner, allocation, budgetFor(policy));
      if (!admitted.replayed) ledger.appendReceipt(owner, admitted.run.runId, { sender: 'host-retry-source', body: binding });
      store.db.exec('RELEASE supervisor_retry');
    } catch (error) {
      store.db.exec('ROLLBACK TO supervisor_retry; RELEASE supervisor_retry');
      throw error;
    }
    const retry = admitted.run;
    if (!admitted.replayed) {
      const reason = manual ? 'manual-escalate' : 'auto-escalate';
      bus.emit({ type: 'model_routed', conversationId: source.conversationId, agent_id: retry.runId,
        payload: { tier, actualModel: modelId, reason, trigger, turnId } });
      emit(source, turnId, reason);
      emit(retry, turnId, 'retry-allocate');
    }
    if (retry.status === 'allocated') launch(ctx, owner, retry, turnId, policy.childDurationMs, undefined,
      { manual, revision, evidence: fitsRetry(source, completeEvidence) ? completeEvidence : evidence });
    return response(retry, admitted.replayed);
  }

  const graphContexts=new WeakSet<ConversationContext>();
  const operations:SupervisorOperations={
    async spawn(ctx, input: SupervisorSpawnInput) {
      const turnId = ctx.turnId();
      if (!turnId || ctx.access() !== 'edit') throw new Error('需要可编辑的活动父轮次');
      let tier = input.tier === 'default' ? supervisorRoleTiers[input.role] : input.tier;
      if ((!graphContexts.has(ctx)&&input.requestId.startsWith('dag:'))||!validId(input.requestId) || input.requestId.startsWith(retryPrefix) || !tiers.includes(tier) || !Object.hasOwn(supervisorRoleTiers, input.role)
        || !Number.isSafeInteger(input.tokenLimit) || input.tokenLimit < 1) throw new Error('派发参数无效');
      const owner = ownerFor(ctx);
      const snapshot = readSupervisorPolicy(store);
      const inherited = graphContexts.has(ctx) && input.role==='explorer' && snapshot.revision===0;
      if (!snapshot.revision && !inherited) throw new Error('请先保存可用模型和总管策略');
      const { policy } = snapshot;
      const writer = input.role === 'writer';
      const strategy=ctx.conversation.autoRoute;
      if(strategy && strategy!=='manual' && policy.mode==='auto' && input.tier==='default'
          && projectRouteMode(store,ctx.conversation.project,true)==='auto'){
        const intent=input.task.split('\n项目目标：')[0]||input.task;
        const profile=selectSubagent(intent,ctx.settings,input.role);
        if(profile&&!profile.group){
          const agent=composeSubagent(profile,intent,ctx.settings);
          const pin=resolveChildModel(agent,ctx.settings,null);
          // Do not consume the only independent verification lane for a writer.
          const independent=ctx.models.get(policy.tierModels.T3);
          const allowed=tiers.filter(t=>policy.tierModels[t]!=='inherit' &&
            (input.role!=='verifier'||t==='T3') && (!writer||t==='T2'||(independent &&
              ctx.models.get(policy.tierModels[t])?.providerId!==independent.providerId &&
              independentSupervisorModels(policy,policy.tierModels[t],independent.id))));
          const pool=ctx.models.list().filter(m=>allowed.some(t=>policy.tierModels[t]===m.id));
          const plan=routeSubagentModel(agent,input.task,strategy,pool,store.listTurns(ctx.conversation.id),pin);
          if(!plan && (pin||pool.some(m=>m.source==='magpie')))throw new Error('授权范围内无适配的子代理模型，请检查角色和档位绑定');
          const match=plan&&allowed.find(t=>policy.tierModels[t]===plan.primary.id);
          if(match)tier=match;
        }
      }
      const allowedPaths = supervisorPaths(ctx.conversation.project, input.allowedPaths ?? []);
      if (writer !== (allowedPaths.length > 0)) throw new Error('写者必须声明文件归属，只读角色无写入归属');
      const response = (run: SupervisorChildRun, replayed: boolean) => ({ runId: run.runId, rootRunId: run.rootRunId,
        parentRunId: run.parentRunId, status: run.status, replayed });
      const replay = () => {
        const prior = ledger.findRequest(owner, input.requestId);
        if (!prior) return;
        if (prior.role !== input.role || prior.tier !== tier || prior.task !== input.task || prior.context !== input.acceptance
          || prior.reservedTokens !== input.tokenLimit || JSON.stringify(prior.allowedPaths) !== JSON.stringify(allowedPaths.slice().sort())
          || prior.verifyRunId !== input.verifyRunId) throw new Error('派发编号已用于不同的请求');
        return prior.status === 'running' ? find(owner, prior.runId) : prior;
      };
      const prior = replay();
      if (prior && prior.status !== 'allocated') return response(prior, true);
      if (!graphContexts.has(ctx) && input.tier === 'default' && policy.tierModels[tier] === 'inherit') throw new Error('角色默认档位需要绑定具体模型');
      const modelId = inherited ? currentModel(ctx) : resolveSupervisorModel(policy, tier, currentModel(ctx));
      const model = modelId && ctx.models.get(modelId);
      if (!model || !model.toolCall) throw new Error('所选档位缺少可用的已授权模型');
      if (writer && !writeAllowed(ctx.conversation.project, allowedPaths, grant(owner).paths)) throw new Error('写入路径超出用户授权');
      let verification: Verification | undefined;
      if (input.role === 'verifier') {
        if (tier !== supervisorRoleTiers.verifier || !input.verifyRunId || !workspaceDiff) throw new Error('独立校验需要 T3 及已完成的写入运行');
        const target = find(owner, input.verifyRunId);
        const targetModel = ctx.models.get(target.model);
        if (target.role !== 'writer' || target.settlement?.outcome !== 'succeeded' || !targetModel
          || targetModel.providerId === model.providerId || !independentSupervisorModels(policy, target.model, model.id)) {
          throw new Error('独立校验需要同一运行树内已完成的写入、不同供应商和用户确认的不同模型族');
        }
        const diff = await workspaceDiff(target.runId, target.allowedPaths);
        verification = { runId: target.runId, fingerprint: digest(diff), files: clip(diff.files, 256),
          diff: diff.patch, partial: diff.truncated };
      } else if (input.verifyRunId) throw new Error('只有验证角色可指定待核验运行');
      const verificationText = verification ? redact(verification.diff) : '';
      const proof = verification ? { runId: verification.runId, fingerprint: verification.fingerprint, files: verification.files,
        partial: verification.partial, ...(Buffer.byteLength(verificationText) > 1000 ? { readWith: 'read_verification' } : { diff: verificationText }) } : undefined;
      if (Buffer.byteLength(packetFor(input.task, input.acceptance, allowedPaths, [], proof)) > 4096) throw new Error('任务和验收条件超出交接预算');
      const baseline = await repositoryHead(ctx.conversation.project, writer);
      if (ctx.turnId() !== turnId) throw new Error('父轮次已变化');
      if (readSupervisorPolicy(store).revision !== snapshot.revision) throw new Error('总管策略已变化，请重新发起');
      const budget = budgetFor(policy);
      if(inherited)budget.tokenBudget=Number.MAX_SAFE_INTEGER;
      let root: ReturnType<typeof ledger.getRoot> | undefined;
      try { root = ledger.getRoot(owner); } catch { /* initial allocation */ }
      if (!root) ledger.openRoot(owner, budget);
      const existing = replay();
      if (existing && existing.status !== 'allocated') return response(existing, true);
      const route = decideSupervisorRouting({ current: { modelId: model.id, tier, upgradeUsed: false },
        boundary: 'spawn', mode: policy.mode, allowedPool: [], shadow: true });
      const { run, replayed } = ledger.allocate(owner, { requestId: input.requestId, task: input.task, context: input.acceptance,
        baseline, model: model.id, tier, role: input.role, reservedTokens: input.tokenLimit, reservedCostMicros: estimateMicros(model, input.tokenLimit),
        allowedPaths, verifyRunId: verification?.runId, verificationFingerprint: verification?.fingerprint }, budget);
      if (!replayed) emit(run, turnId, `allocate:${route.reason}`);
      if (run.status === 'allocated') launch(ctx, owner, run, turnId, policy.childDurationMs, verification);
      return response(run, replayed);
    },
    async send(ctx, runId, requestId, text) {
      if (ctx.access() !== 'edit' || !ctx.turnId() || !validId(requestId) || typeof text !== 'string' || !text.trim()
        || Buffer.byteLength(text) > 4096) throw new Error('内部消息无效或当前轮没有编辑权限');
      const owner = ownerFor(ctx);
      const run = find(owner, runId);
      const key = `supervisor:message:${digest([owner.rootRunId, runId, requestId])}`;
      const body = clip(text);
      let sequence: number;
      store.db.exec('SAVEPOINT supervisor_message');
      try {
        const old = store.getState<{ digest: string; sequence: number }>(key);
        if (old) {
          if (old.digest !== digest(body)) throw new Error('内部消息的请求编号已使用');
          const state = store.getState<MailState>(mailKey(runId, old.sequence));
          store.db.exec('RELEASE supervisor_message');
          return { accepted: true, replayed: true, delivery: state === 'sending' ? 'unconfirmed' : state ?? 'pending' };
        }
        if (run.status !== 'running' && run.status !== 'allocated') throw new Error('子运行已经停止');
        sequence = ledger.appendMessage(owner, runId, { sender: 'parent', body }).sequence;
        store.setState(key, { digest: digest(body), sequence });
        store.setState(mailKey(runId, sequence), 'pending');
        store.db.exec('RELEASE supervisor_message');
      } catch (error) {
        store.db.exec('ROLLBACK TO supervisor_message; RELEASE supervisor_message');
        throw error;
      }
      const deliver = inboxes.get(runId);
      if (deliver) return { accepted: true, delivery: await deliver(sequence, body) };
      return { accepted: true, delivery: 'pending' };
    },
    async wait(ctx, runId, timeoutMs, signal) {
      const owner = ownerFor(ctx);
      const run = find(owner, runId);
      const pending = jobs.get(runId)?.job;
      if (pending && timeoutMs > 0 && !signal?.aborted) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let unblock: () => void = () => {};
        try {
          await Promise.race([pending, new Promise<void>(resolve => {
            unblock = resolve;
            timer = setTimeout(resolve, Math.min(30_000, timeoutMs));
            signal?.addEventListener('abort', unblock, { once: true });
          })]);
        } finally { clearTimeout(timer); signal?.removeEventListener('abort', unblock); }
      }
      return pending ? find(owner, runId) : run;
    },
    transcript(ctx, runId, after, limit) {
      const owner = ownerFor(ctx);
      find(owner, runId);
      return ledger.readTranscript(owner, runId, after).slice(0, Math.max(1, Math.min(20, limit)));
    },
  };
  const extension = supervisorTools(operations, permitted);
  const conflict = (text:string)=>Object.assign(new Error(text),{status:409});
  const graphOwner = (id:string)=>{
    const c=store.getConversation(id);
    if(!c||!origins(c.origin)||c.archived||c.mode!=='chat')throw conflict('需要可用的个人编程会话');
    return c;
  };
  const graphCheck=(g:Graph)=>{
    const c=graphOwner(g.conversationId);
    if(closing||c.project!==g.project||readSupervisorPolicy(store).revision!==g.policy)
      throw conflict('项目或模型策略有变化，请重新确认任务图');
    const lease=grant(ownerForProject(c.id,c.project));
    if(g.nodes.some(n=>n.role==='writer'&&(g.grant!==lease.revision||!writeAllowed(g.project,n.allowedPaths,lease.paths))))
      throw conflict('请先在总管设置中核对本会话写域授权');
  };
  const graphs=taskGraphs({store,check:graphCheck,
    notify(g){
      const owner=ownerForProject(g.conversationId,g.project);
      bus.emit({type:'supervisor_run',conversationId:g.conversationId,agent_id:g.id,payload:{
        rootRunId:owner.rootRunId,parentRunId:null,runId:g.id,requestId:g.id,turnId:g.id,
        operation:'graph',status:String(g.revision)}});
    },
    async execute(g,n,signal,bind){
      const c=graphOwner(g.conversationId);
      const base=retryContext?.(c.id,g.id);
      const authorized=()=>{
        graphCheck(g);
        const t=store.getTurn(g.id);
        return !signal.aborted&&t?.conversationId===c.id&&!t.hidden&&!t.undone&&t.access==='edit'&&t.status==='done';
      };
      if(!base||!authorized())throw conflict('原任务回执已失效');
      // Bind every child to the accepted graph receipt, never to a later foreground turn.
      const ctx:ConversationContext={...base,turnId:()=>authorized()?g.id:null,activeModelId:()=>c.modelId||base.models.pick(base.settings.defaultModelId).id,
        upsertBlock(){},updateChildBlock(){},spawnChild:opts=>{
          if(!authorized())throw conflict('派发前授权发生变化');
          return base.spawnChild(opts);
        }};
      graphContexts.add(ctx);
      const input:SupervisorSpawnInput={requestId:'dag:'+g.id+':'+n.attempt+':'+n.requestId,tier:'default',
        role:n.role,task:n.task,acceptance:n.acceptance,tokenLimit:n.tokenLimit,allowedPaths:n.allowedPaths,
        verifyRunId:n.verify?g.nodes.find(p=>p.requestId===n.verify)?.runId:undefined};
      const {runId}=await operations.spawn(ctx,input) as {runId:string};
      bind(runId);
      const running=jobs.get(runId);
      const stop=()=>running?.abort.abort();
      if(signal.aborted)stop();
      signal.addEventListener('abort',stop,{once:true});
      try{await running?.job;}finally{signal.removeEventListener('abort',stop);}
      const row=find(ownerFor(ctx),runId);
      return {runId,phase:!row.settlement?'interrupted':row.settlement.outcome==='succeeded'?'succeeded':'failed',
        result:redact(row.settlement?.result??'未完成结算，请核查用量和工作树')};
    }
  });
  // The actual writes go to separate checkouts. Refuse conflicting foreground edits as early feedback.
  extension.toolGuard=(ctx,name,args)=>{
    const writers=graphs.writers();
    if(!writers.length)return null;
    const project=ctx.conversation.project;
    for(const {graph,node} of writers){
      if(pathKey(graph.project)!==pathKey(project))continue;
      if(['bash','powershell','shell','exec'].includes(name)){
        if(graphObservation(name,args.command))continue;
        return '后台写者持有写域，命令可能改变相同文件，请等待结算。可用 read 或简单只读命令查看。';
      }
      if(!['edit','write'].includes(name))continue;
      if(typeof args.path!=='string')return '无法核对前台文件路径';
      const target=canonicalFile(project,args.path);
      if(node.allowedPaths.some(p=>isInsidePath(canonicalFile(project,p),target)))return '该文件由后台节点独占，请在任务图中审查差异';
    }
    return null;
  };
  function currentGraph(id:string){
    const c=graphOwner(id);
    const g=graphs.read(id);
    if(g&&g.project!==c.project)throw conflict('当前任务图属于另一个项目');
    return g;
  }
  function graphCommand(id:string,input:Record<string,unknown>){
    const c=graphOwner(id);
    const previous=currentGraph(id);
    if(input.action!=='start')return graphs.change(id,input);
    if(busy?.(id)||!retryContext||c.lastStatus==='awaiting-approval'||c.lastStatus==='awaiting-answer')
      throw conflict('请先结束当前轮次或解决待处理的决定');
    if(previous&&(previous.id!==input.graphId||previous.revision!==input.revision||
      previous.nodes.some(n=>['running','paused','queued'].includes(n.phase))))throw conflict('请先核对或结束上一张图');
    const policy=readSupervisorPolicy(store);
    if(policy.revision===null||input.policy!==policy.revision)throw conflict('总管策略已变化，请刷新后重试');
    // Only a new, locally confirmed read-only graph can inherit without a saved policy.
    const count=Array.isArray(input.nodes)?input.nodes.length:0;
    if(count) input={...input,nodes:(input.nodes as Record<string,unknown>[]).map(n=>({
      ...n,tokenLimit:n?.tokenLimit===undefined?Math.max(1,Math.floor(policy.policy.sessionTokenLimit/count)):n.tokenLimit
    }))};
    const draft=graphDraft(c.project,input);
    for(const n of draft.nodes){
      if(n.role!=='explorer'&&policy.policy.tierModels[supervisorRoleTiers[n.role]]==='inherit')throw conflict('请为所需总管档位指定具体模型');
    }
    const g:Graph={...draft,conversationId:id,project:c.project,id:randomUUID(),revision:0,intent:1,history:[],
      policy:policy.revision,grant:grant(ownerForProject(id,c.project)).revision};
    if(g.nodes.some(n=>n.role==='writer')&&input.grant!==g.grant)throw conflict('写域授权已变化');
    graphCheck(g);
    const stamp=new Date().toISOString();
    const receipt:Turn={id:g.id,conversationId:id,access:'edit',userText:g.goal,modelId:null,status:'done',attachments:[],
      blocks:[{id:'graph:'+g.id,kind:'notice',text:'已确认后台任务图 · '+g.nodes.length+' 个节点。请在任务图核对实际执行结果。'}],
      usage:null,startedAt:stamp,endedAt:stamp,undone:false};
    store.saveTurn(receipt);
    const result=graphs.start(g);
    bus.emit({type:'turn',turn:receipt});
    return result;
  }
  function validHandoff(owner:SupervisorOwner,run:SupervisorChildRun){
    if(!run.requestId.startsWith('dag:'))return;
    const g=currentGraph(owner.conversationId);
    const writer=g?.nodes.find(n=>n.runId===run.runId&&n.phase==='succeeded');
    if(!g||!writer||!g.nodes.some(n=>n.verify===writer.requestId&&n.phase==='succeeded'))
      throw conflict('原意图或核验已失效，不可交接');
    graphCheck(g);
  }


  extension.sessionProfile = ctx => {
    if (!permitted(ctx)) return null;
    return { key: 'supervisor-v1', tools: [...readTools, 'spawn_bot', 'run_plan', 'send', 'await', 'read_transcript'], extensions: ['supervisor'],
      systemPrompt: () => '你是当前项目的总管。简单问题直接回答。复杂任务可用 run_plan 按依赖派发，独立工作委派给明确档位和权限的子代理。写者只在宿主授权的隔离工作树中编辑。需要产物交接时，请先安排独立核验。' };
  };
  return {
    extension,
    graph(id:string,input?:Record<string,unknown>){
      try{return input?graphCommand(id,input):currentGraph(id)??null;}
      catch(e){throw conflict(e instanceof Error?e.message:'无法操作当前任务图');}
    },
    async graphDiff(id:string,runId:string){
      const c=graphOwner(id);
      const g=currentGraph(id);
      const row=find(ownerForProject(c.id,c.project),runId);
      if(!g||!workspaceDiff||row.role!=='writer'||!row.settlement||
        ![...g.nodes,...g.history.flatMap(h=>h.nodes)].some(n=>n.runId===runId))
        throw conflict('没有可查阅的已结算差异');
      const diff=await workspaceDiff(runId,row.allowedPaths);
      return {runId,files:diff.files,patch:redact(diff.patch),truncated:diff.truncated,fingerprint:digest(diff)};
    },
    recoverAbandonedRuns: ledger.recoverAbandonedRuns,
    async retry(conversationId: string, input: { runId: string; tier: SupervisorRoutingTier }) {
      if (!validId(input.runId) || !tiers.includes(input.tier)) throw Object.assign(new Error('重试参数无效'), { status: 400 });
      const conversation = store.getConversation(conversationId);
      const unavailable = () => Object.assign(new Error('运行不存在或当前会话无权访问'), { status: 404 });
      if (!conversation || !origins(conversation.origin)) throw unavailable();
      const owner = ownerForProject(conversationId, conversation.project);
      try { ledger.getRoot(owner); } catch { throw unavailable(); }
      const run = ledger.listChildren(owner).find(child => child.runId === input.runId);
      if (!run) throw unavailable();
      const offer = retryOffer(owner, run);
      if (!offer) throw new Error('只有带有合格回执的原始只读探索运行可以升档重试');
      const turn = store.getTurn(offer.turnId);
      if (!turn || turn.conversationId !== conversationId || turn.undone || turn.hidden || turn.access === 'read') throw unavailable();
      const ctx = retryContext?.(conversationId, offer.turnId);
      const { revision } = readSupervisorPolicy(store);
      if (!ctx || !revision) throw unavailable();
      if (input.tier !== offer.tier) throw new Error('当前策略或原始回执不允许所请求的升档');
      return admitRetry(ctx, owner, run, offer, revision, true);
    },
    mode(conversationId: string, update?: boolean) {
      const conversation = store.getConversation(conversationId);
      if (!conversation || !origins(conversation.origin)) throw Object.assign(new Error('找不到这个对话'), { status: 404 });
      if (update !== undefined) {
        if (busy?.(conversationId) || (update && !readSupervisorPolicy(store).revision)) {
          throw Object.assign(new Error('请结束当前轮次并保存总管策略后再切换'), { status: 409 });
        }
        store.setState(modeKey(conversationId), update);
      }
      return { enabled: store.getState(modeKey(conversationId)) === true };
    },
    list(conversationId: string) {
      const conversation = store.getConversation(conversationId);
      if (!conversation || !origins(conversation.origin)) throw Object.assign(new Error('找不到这个对话'), { status: 404 });
      const owner = ownerForProject(conversationId, conversation.project);
      let root: ReturnType<typeof ledger.getRoot>;
      try { root = ledger.getRoot(owner); } catch { return { root: null, runs: [] }; }
      const runs = ledger.listChildren(owner).map(run => run.status === 'running' ? find(owner, run.runId) : run);
      const { policy } = readSupervisorPolicy(store);
      const retryActions: Record<string, Pick<RetryOffer, 'tier' | 'modelId' | 'trigger'>> = {};
      const preservedWriters: string[] = [];
      for (const run of runs) {
        if (run.role === 'writer' && (run.status === 'interrupted' || (run.settlement && run.settlement.outcome !== 'succeeded'))
          && ledger.readTranscript(owner, run.runId).some(chunk => chunk.kind === 'lifecycle' && chunk.sender === 'host')) {
          preservedWriters.push(run.runId);
        }
        const offer = retryOffer(owner, run);
        if (!offer || !retryTurn(owner, offer.turnId)) continue;
        const prior = ledger.findRequest(owner, retryPrefix + run.runId);
        if (prior && (prior.status !== 'allocated' || jobs.has(prior.runId))) continue;
        const ctx = retryContext?.(conversationId, offer.turnId);
        if (!ctx || !permitted(ctx) || ctx.access() !== 'edit') continue;
        try {
          const candidate = candidateFor(retryRoute(ctx, owner, run, policy, evidenceFor(offer), prior));
          if (candidate?.tier === offer.tier && candidate.modelId === offer.modelId) {
            retryActions[run.runId] = { tier: offer.tier, modelId: offer.modelId, trigger: offer.trigger };
          }
        } catch { /* no current retry capacity */ }
      }
      return { root, runs, retryActions, preservedWriters };
    },
    writerGrant(conversationId: string, update?: { expectedRevision: number; paths: string[] }) {
      const conversation = store.getConversation(conversationId);
      if (!conversation || !origins(conversation.origin)) throw Object.assign(new Error('找不到这个对话'), { status: 404 });
      const owner = ownerForProject(conversation.id, conversation.project);
      const current = grant(owner);
      if (!update) return current;
      if (!Number.isSafeInteger(update.expectedRevision) || update.expectedRevision < 0
        || !Array.isArray(update.paths) || update.paths.length > 32
        || update.paths.some(path => typeof path !== 'string' || path.length > 256)) {
        throw Object.assign(new Error('写入授权参数无效'), { status: 400 });
      }
      if (update.expectedRevision !== current.revision) throw Object.assign(new Error('写入授权已更新，请重新读取'), { status: 409 });
      let paths: string[];
      try { paths = supervisorPaths(conversation.project, update.paths); }
      catch { throw Object.assign(new Error('写入授权必须位于当前项目内'), { status: 400 }); }
      const next = { revision: current.revision + 1, paths };
      store.setState(grantKey(owner), next);
      return next;
    },
    async handoff(conversationId: string, runId: string) {
      const conversation = store.getConversation(conversationId);
      if (!conversation || !origins(conversation.origin) || !workspaceDiff) throw Object.assign(new Error('没有可用的工作树交接'), { status: 404 });
      const owner = ownerForProject(conversation.id, conversation.project);
      const run = find(owner, runId);
      if (run.role !== 'writer' || run.settlement?.outcome !== 'succeeded') throw Object.assign(new Error('需要已完成的写入子运行'), { status: 409 });
      if (await repositoryHead(conversation.project, true) !== run.baseline) throw Object.assign(new Error('父检出 HEAD 已发生变化，需重新核验'), { status: 409 });
      validHandoff(owner,run);
      const receipt = ledger.readTranscript(owner, runId).find(row => row.kind === 'lifecycle' && row.sender === 'host');
      if (!receipt) throw Object.assign(new Error('缺少工作树回执'), { status: 409 });
      const workspace = JSON.parse(receipt.body) as { conversationId: string; workspace: string; branch: string; baseCommit: string };
      if (store.getConversation(workspace.conversationId)?.project !== workspace.workspace) throw Object.assign(new Error('工作树会话已发生变化'), { status: 409 });
      const diff = await workspaceDiff(runId, run.allowedPaths);
      const fingerprint = digest(diff);
      const { policy } = readSupervisorPolicy(store);
      const verified = ledger.listChildren(owner).some(candidate => candidate.role === 'verifier' && candidate.settlement?.outcome === 'succeeded'
        && independentSupervisorModels(policy, run.model, candidate.model)
        && ledger.readTranscript(owner, candidate.runId).some(chunk => {
          if (chunk.kind !== 'lifecycle' || chunk.sender !== 'host-verification') return false;
          const proof = JSON.parse(chunk.body) as Verification;
          return proof.runId === runId && proof.fingerprint === fingerprint && !proof.partial;
        }));
      if (!verified) throw Object.assign(new Error('当前差异需要通过独立核验'), { status: 409 });
      if (await repositoryHead(conversation.project, true) !== run.baseline) throw Object.assign(new Error('父检出 HEAD 已发生变化，需重新核验'), { status: 409 });
      const parent = store.getConversation(conversationId);
      const target = store.getConversation(workspace.conversationId);
      if (!parent || !origins(parent.origin) || parent.project !== conversation.project ||
        !target || !origins(target.origin) || target.project !== workspace.workspace) {
        throw Object.assign(new Error('交接会话已发生变化'), { status: 409 });
      }
      const turns = store.listTurns(parent.id).filter(turn => !turn.hidden && !turn.undone);
      const current = turns.at(-1);
      let latestPlan: { turnId: string; items: TodoItem[] } | undefined;
      for (const turn of turns) {
        const block = turn.blocks.findLast(block => block.kind === 'todo');
        if (block) latestPlan = { turnId: turn.id, items: block.items };
      }
      const openDecisions = current?.status === 'running' ? current.blocks.flatMap(block =>
        block.kind === 'approval' && block.decision === 'pending' ? [{ turnId: current.id, approvalId: block.approvalId,
          toolName: handoffText(block.toolName, 48), summary: handoffText(block.summary, 120) }] : []) : [];
      const memoryIds = runtime && memoryEnabled?.() && current ? handoffMemoryIds(runtime, store, parent, target, current.id) : [];
      const handoff = { rootRunId: owner.rootRunId, runId, baseCommit: workspace.baseCommit,
        conversationId: target.id, task: redact(run.task), acceptance: run.context === undefined ? undefined : redact(run.context),
        files: handoffText(diff.files, 512), diffFingerprint: fingerprint, result: redact(run.settlement.result),
        goal: current?.userText.trim() ? { turnId: current.id, text: handoffText(current.userText, 384) } : undefined,
        plan: latestPlan && { turnId: latestPlan.turnId, items: latestPlan.items.slice(0, 4).map(({ status, text }) =>
          ({ status, text: handoffText(text, 120) })) },
        openDecisions: openDecisions.length ? openDecisions.slice(-3) : undefined,
        memoryIds: memoryIds.length ? memoryIds.slice(0, 8) : undefined };
      if (handoffBytes(handoff) > 4096) {
        handoff.task = handoffText(run.task, 384);
        if (run.context !== undefined) handoff.acceptance = handoffText(run.context, 384);
        handoff.result = handoffText(run.settlement.result, 512);
      }
      while (handoff.memoryIds?.length && handoffBytes(handoff) > 4096) handoff.memoryIds.pop();
      if (!handoff.memoryIds?.length) handoff.memoryIds = undefined;
      if (handoffBytes(handoff) > 4096) throw Object.assign(new Error('交接包超出 4096 字节'), { status: 409 });
      validHandoff(owner,run);
      emit(run, current?.id ?? '', 'handoff');
      return handoff;
    },
    async close() {
      closing = true;
      await graphs.close();
      for (const { abort } of jobs.values()) abort.abort();
      await Promise.allSettled([...jobs.values()].map(({ job }) => job));
    },
  };
}
