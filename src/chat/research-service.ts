import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { isInsidePath, isWindows, pathApi, pathKey } from '../platform.ts';
import { buildChildSystemPrompt, isProfileEnabled, listAgentProfiles, resolveChildModel, resolveChildTools } from './subagents.ts';
import { defaultCommandAllowlist } from './store.ts';
import { decide, physicalPath, resolveToolPath } from './permissions.ts';
import { verificationEvidence } from './discipline.ts';
import { createResearchWorkflow, ResearchWorkflowError, type ResearchClaim, type ResearchScope } from './research-workflow.ts';
import { createResearchHost, type ResearchModelAction } from './research-workflow-host.ts';
import type { ResearchHttpOptions } from './research-workflow-http.ts';
import type { ChatExtension, ChatStore, ConversationContext } from './types.ts';
import type { createWorktrees } from './worktrees.ts';

const approvalSecret = process.env.HARNESS_RESEARCH_APPROVAL_SECRET;
delete process.env.HARNESS_RESEARCH_APPROVAL_SECRET;
const scopeKey = ({ projectId, sessionId, runId }: ResearchScope) => JSON.stringify([projectId, sessionId, runId]);
const projectId = (path: string) => createHash('sha256').update(pathKey(path)).digest('hex');
const nativeTools = new Set(['read', 'find', 'grep', 'ls', 'edit', 'write', 'bash', 'powershell']);
const shellTools = new Set(['powershell', 'bash']);
const mutating = new Set(['edit', 'write', 'shell', 'bash', 'powershell', 'background_shell', 'plugin_call', 'video_media_dispatch', 'Agent']);
const operators = new Set(['user']);

const sourceLabel: Record<'built-in' | 'user' | 'project', string> = { 'built-in': '内置角色', user: '用户角色', project: '项目角色' };

/**
 * Where a write really lands, as a project-relative key; null when it is not a file inside the worktree. Both sides are
 * compared physically, so a link inside the tree cannot stand in for a file outside it and a lexical alias cannot reach
 * a file the plan never named.
 */
function relativeToWorkspace(workspace: string, path: string): string | null {
  const root = physicalPath(workspace);
  const actual = physicalPath(path);
  if (!root || !actual || !isInsidePath(root, actual) || !isInsidePath(workspace, path)) return null;
  const relative = pathApi.relative(root, actual).split(pathApi.sep).join('/');
  const requested = pathApi.relative(workspace, path).split(pathApi.sep).join('/');
  return domainKey(relative) === domainKey(requested) ? relative : null;
}

const domainKey = (entry: string) => isWindows ? entry.toLowerCase() : entry;
const within = (entry: string, root: string) => domainKey(entry) === domainKey(root) || domainKey(entry).startsWith(domainKey(root) + '/');
const inDomain = (domain: readonly string[] | undefined, relative: string) =>
  domain?.some(entry => within(relative, entry)) === true;

/** Where a role comes from and whether it is switched on, read from the same host state that authorizes dispatch. */
function roleProvenance(ctx: ConversationContext, role: string): string {
  const profile = listAgentProfiles(ctx.runtime, ctx.conversation.project).find(item => item.name === role);
  if (!profile) return '未登记角色';
  return `${sourceLabel[profile.source]} · ${isProfileEnabled(profile, ctx.settings) ? '已启用' : '已停用'}`;
}

function allowedTools(ctx: ConversationContext, role: string, write: boolean) {
  const profile = listAgentProfiles(ctx.runtime, ctx.conversation.project).find(item => item.name === role && item.source === 'built-in' && isProfileEnabled(item, ctx.settings));
  if (!profile) throw new ResearchWorkflowError(403, `未启用内置研究角色 ${role}`);
  const tools = resolveChildTools(profile, 'auto-edit', ctx.settings.shell, !write).filter(tool => nativeTools.has(tool));
  return { profile, tools };
}

export function researchService(chat: ChatStore, worktrees: () => ReturnType<typeof createWorktrees>,
  /** Live context of an open conversation, so the product route can dispatch outside a running turn. */
  contextFor: (conversationId: string) => ConversationContext | null = () => null,
  runAdvance?: <T>(id: string, work: (ctx: ConversationContext, signal: AbortSignal) => Promise<T>) => Promise<T>) {
  const store = createResearchWorkflow(chat.db);
  const contexts = new Map<string, ConversationContext>();
  const workspaceState = (scope: ResearchScope) => `research:workspace:${scopeKey(scope)}`;
  const receiptState = (claim: Pick<ResearchClaim, 'scope' | 'executionId'>) => `research:receipt:${scopeKey(claim.scope)}:${claim.executionId}`;
  const canUse = (ctx: ConversationContext) => operators.has(ctx.conversation.origin) && ctx.access() === 'edit';

  /**
   * The approved plan domain narrowed to what this task may write. A task that declares no files of its own may write
   * exactly what the approved plan allows; a task that declares files keeps only the narrower side of each overlapping
   * pair, so it can never reach a file the plan never named.
   */
  function approvedDomain(claim: ResearchClaim): readonly string[] | undefined {
    if (!claim.taskWritePaths) return claim.writePaths;
    const plan = claim.writePaths;
    if (!plan) return [];
    return claim.taskWritePaths.flatMap(entry => plan
      .filter(root => within(entry, root) || within(root, entry))
      .map(root => within(entry, root) ? entry : root));
  }

  async function child(ctx: ConversationContext, role: string, workspace: string, tools: string[], prompt: string, signal?: AbortSignal, claim?: ResearchClaim) {
    const { profile } = allowedTools(ctx, role, true);
    const permission = ctx.conversation.permission === 'ask' ? 'ask' : 'auto-edit';
    /** A write counts as authorized only for a path that already passed the workspace containment check. */
    const canWrite = (relative: string) => Boolean(claim && claim.task.mode === 'write'
      && inDomain(approvedDomain(claim), relative) && host.allowsProduction(claim.scope, claim.executionId));
    const active = (name: string) => !signal?.aborted && (!claim || host.allowsProduction(claim.scope, claim.executionId, name));
    return ctx.spawnChild({ routeIsolatedApproval: name => active(name) && (shellTools.has(name) || (['edit', 'write'].includes(name)
        && claim?.task.mode === 'write' && host.allowsProduction(claim.scope, claim.executionId))),
      requireApproval: name => shellTools.has(name) ? '将以当前用户身份在独立工作树运行此命令。测试脚本可能访问工作树之外的文件或网络，请核对后逐次确认。' : undefined, cwd: workspace, modelId: resolveChildModel(profile, ctx.settings, ctx.activeModelId?.() ?? ctx.conversation.modelId),
      tools, permission, signal, prompt, systemPrompt: buildChildSystemPrompt(profile, { permission, cwd: workspace, tools, runtime: ctx.runtime, task: prompt }),
      toolGuard(name, args) {
        if (!active(name)) return '任务授权已失效或工具超出方案范围。';
        if (shellTools.has(name)) {
          const decision = decide({ tool: name, args, project: workspace, mode: 'ask', runtime: ctx.runtime, protectedRoots: ctx.settings.protectedRoots, settingsAllowlist: defaultCommandAllowlist });
          return decision.decision === 'allow' ? null : '隔离研究只运行内置白名单命令。';
        }
        if (typeof args.path === 'string') {
          const root = physicalPath(workspace);
          const path = physicalPath(resolveToolPath(workspace, args.path));
          if (!root || !path || !isInsidePath(root, path)) return '隔离研究文件必须位于当前工作树。';
        }
        return null;
      },
      /** Deny by default: every write has to prove it lands inside the worktree and inside the approved domain. */
      writeGuard(path) {
        const relative = relativeToWorkspace(workspace, path);
        if (!relative) return '文件超出隔离工作树';
        if (!canWrite(relative)) return '当前任务没有写入授权，或文件不在 plan.md 的获批可写清单中';
        return null;
      },
    });
  }

  function context(scope: ResearchScope) {
    const ctx = contexts.get(scopeKey(scope));
    if (!ctx || !canUse(ctx)) throw new ResearchWorkflowError(403, '当前会话无法派发研究任务');
    return ctx;
  }

  /** The live conversation context for a scope, from the session that is open right now rather than the one that started the run. */
  function liveContext(scope: ResearchScope): ConversationContext | null {
    const current = contexts.get(scopeKey(scope));
    if (current && canUse(current)) return current;
    const conversation = chat.getConversation(scope.sessionId);
    if (!conversation || !operators.has(conversation.origin)) return null;
    const ctx = contextFor(scope.sessionId);
    return ctx && canUse(ctx) ? ctx : null;
  }

  async function withLiveContext<T>(scope: ResearchScope, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const key = scopeKey(scope);
    if (contexts.has(key)) throw new ResearchWorkflowError(409, '相同研究流程正在处理');
    if (!runAdvance) throw new ResearchWorkflowError(409, '当前宿主没有调度执行');
    return runAdvance(scope.sessionId, async (ctx, signal) => {
      if (!canUse(ctx) || projectId(ctx.conversation.project) !== scope.projectId) throw new ResearchWorkflowError(403, '当前会话无法派发研究任务');
      contexts.set(key, ctx);
      try { return await run(signal); } finally { contexts.delete(key); }
    });
  }

  const host = createResearchHost(store, {
    async trial({ scope, candidate, comparison, signal }) {
      const ctx = context(scope);
      const workspace = await worktrees().createChild(ctx.conversation.project, scope.runId, `调研试跑 ${candidate.id}`);
      const { tools } = allowedTools(ctx, 'debug', true);
      try {
        const result = await child(ctx, 'debug', workspace.path, tools,
          ['执行隔离的候选试跑。只运行本地测试，禁止修改生产目录。用中文说明步骤、实际结果和未覆盖条件，首行写 PASS 或 FAIL。没有实际通过的检查就不能写 PASS。', JSON.stringify({ candidate, comparison })].join('\n'), signal);
        const evidence = result.blocks.flatMap(block => block.kind === 'tool' && block.status === 'done' ? [`${block.name}: ${String(block.result ?? '').slice(0, 400)}`] : []).slice(0, 12);
        // The engine's own verification reading decides a pass: an echoed PASS, a failed run or a run that collected no tests cannot count.
        const verification = verificationEvidence(result.blocks, workspace.path);
        const passed = result.status === 'completed' && evidence.length > 0
          && verification.check?.passed === true && /^PASS\b/.test(result.text.trim());
        return { status: passed ? 'passed' : (result.status === 'completed' && evidence.length ? 'failed' : 'blocked'),
          isolation: 'worktree', version: workspace.branch, steps: comparison.acceptance, result: result.text.trim().slice(0, 2500) || '试跑没有可用结果',
          gaps: passed ? '另见试跑结论及证据'
            : verification.check ? `检查未通过：${verification.check.label}`
            : evidence.length ? '未取得可核对的通过检查' : '未取得可核对的工具结果',
          evidence: evidence.length ? evidence : [`工作树 ${workspace.branch}：${result.status}`] };
      } finally { workspace.release(); }
    },
    authorize(claim) {
      const ctx = context(claim.scope);
      const { tools } = allowedTools(ctx, claim.task.role, claim.task.mode !== 'read');
      if (claim.task.mode === 'write' && !claim.writePaths?.length) return false;
      return claim.task.tools.length > 0 && claim.task.tools.every(tool => tools.includes(tool)
        && (claim.task.mode === 'write' ? !shellTools.has(tool) : !['edit', 'write'].includes(tool)));
    },
    async dispatch(claim, signal) {
      const ctx = context(claim.scope);
      const key = workspaceState(claim.scope);
      const saved = chat.getState<{ id: string; path: string; branch: string; digest: string }>(key);
      const manager = worktrees();
      const reuse = saved?.digest === claim.digest;
      const workspace = reuse ? await manager.retainChild(saved.id, ctx.conversation.project, saved.path, saved.branch)
        : await manager.createChild(ctx.conversation.project, claim.scope.runId, '已审批调研实施');
      if (!workspace) return 'uncertain';
      try {
        if (!reuse) chat.setState(key, { id: workspace.id, path: workspace.path, branch: workspace.branch, digest: claim.digest });
        if (signal.aborted) return 'uncertain';
        if (!host.allowsProduction(claim.scope, claim.executionId)) return 'uncertain';
        const result = await child(ctx, claim.task.role, workspace.path, claim.task.tools, [
          '只执行当前任务，以已审批的 plan.md 为界。独立验收应实际运行检查，并先给出命令和输出；没有实际通过的检查就写 FAIL。用中文报告，首行写 PASS 或 FAIL。',
          claim.plan, JSON.stringify(claim.task), JSON.stringify(claim.dependencies),
        ].join('\n'), signal, claim);
        const tools = result.blocks.filter(block => block.kind === 'tool' && block.status === 'done');
        const relevant = claim.task.mode === 'write' ? ['edit', 'write'] : claim.task.mode === 'verify' ? ['bash', 'powershell'] : claim.task.tools;
        const checked = tools.some(block => block.kind === 'tool' && relevant.includes(block.name));
        // A verify task passes only on a real successful check; an echoed PASS, a failed run or a run that collected no tests stays a failure.
        const verification = claim.task.mode === 'verify' ? verificationEvidence(result.blocks, workspace.path) : null;
        const passed = result.status === 'completed' && checked && /^PASS\b/.test(result.text.trim())
          && (claim.task.mode !== 'verify' || verification?.check?.passed === true);
        const receipt = { status: signal.aborted ? 'cancelled' as const : passed ? 'passed' as const : 'failed' as const,
          handoff: { artifacts: [workspace.path], conclusion: result.text.trim().slice(0, 1800) || '未得到任务结论',
            evidence: tools.map(block => block.kind === 'tool' ? `${block.name}: ${String(block.result ?? '').slice(0, 300)}` : '').slice(0, 12),
            gaps: claim.task.mode === 'verify' && verification?.check?.passed !== true
              ? [verification?.check ? `验收任务没有实际通过的检查：${verification.check.label}` : '验收任务没有运行任何可核对的检查']
              : !checked ? ['未收到该任务要求的实际工具证据'] : [] } };
        chat.setState(receiptState(claim), receipt);
        return receipt;
      } finally { workspace.release(); }
    },
    async lookupReceipt(scope, executionId) {
      return chat.getState<import('./research-workflow.ts').ResearchReceipt>(receiptState({scope, executionId})) ?? 'unknown';
    },
    roleSource(scope, role) {
      const ctx = liveContext(scope);
      return ctx ? roleProvenance(ctx, role) : '会话不可用';
    },
  });

  const options: ResearchHttpOptions = {
    store, host,
    resolveProject(id) { const c = chat.getConversation(id); return c && operators.has(c.origin) ? projectId(c.project) : null; },
    roleSource(scope, role) {
      const ctx = liveContext(scope);
      return ctx ? roleProvenance(ctx, role) : '会话不可用';
    },
    async advance(scope, digest) { return withLiveContext(scope, signal => host.advance(scope, digest, signal)); },
    confirmOperator(intent, req) {
      const { sessionId, runId } = intent.scope;
      const ticket = req.headers['x-trutina-research-approval'];
      if (!approvalSecret || typeof ticket !== 'string') return null;
      const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(ticket);
      if (!match) return null;
      const stamp = Number(match[1]);
      if (Math.abs(Date.now() - stamp) > 60_000) return null;
      const digest = intent.action === 'cancel' ? '' : intent.plan.digest;
      const expected = createHmac('sha256', approvalSecret).update(JSON.stringify([sessionId, runId, intent.action, digest, stamp])).digest();
      return timingSafeEqual(expected, Buffer.from(match[2]!, 'hex')) ? '本机桌面操作员' : null;
    },
  };

  const extension: ChatExtension = {
    name: 'research-workflow',
    promptSections: ctx => operators.has(ctx.conversation.origin) ? [
      'For technically uncertain changes with multiple viable choices, start research_workflow before implementation. Delegate independent public evidence gathering. Explain alternatives in Chinese, trial each candidate under the same acceptance, submit plan.md, and stop for the operator. After explicit approval, ask the read-only orchestrator role to propose the implementation and verification dependencies, then submit a leaf task graph with an independent test step and ask the operator to dispatch it from the research panel. Never use direct changes to bypass a pending research review.',
    ] : [],
    toolGuard(ctx, name, args) {
      if (!mutating.has(name) || !operators.has(ctx.conversation.origin)) return;
      const running = store.list(projectId(ctx.conversation.project), ctx.conversation.id).find(item => ['research', 'awaiting_approval', 'approved', 'executing', 'blocked'].includes(item.status));
      if (!running) return;
      if (running.status === 'approved' && name === 'Agent' && args.subagent_type === 'orchestrator') return;
      if (running.status === 'research' && name === 'Agent' && ['researcher', 'deep-researcher', 'explore', 'logic-analyst', 'architect'].includes(String(args.subagent_type))) return;
      return '本会话有调研方案等待审批或宿主派发。请使用调研工作流处理方案。';
    },
    tools: ctx => operators.has(ctx.conversation.origin) ? [{
      name: 'research_workflow', label: '调研与方案审核',
      description: 'For materially uncertain engineering changes. Actions: get; start {question,comparison:{input,budget,acceptance}}; alternatives {candidates:[{id,title,rationale,conditions,tradeoff,evidence:[{kind,source,observedAt,finding}]}]}; trial {candidateId}; plan {plan:{recommendation,rationale,scope,acceptance,resources,rollback,markdown,writePaths}}; graph {digest,tasks:[{id,role,mode,dependsOn,tools,goal,acceptance}]}. Provide Chinese public text. Graph requires human-approved plan digest. Use workflowId to resume a prior workflow in this conversation.',
      parameters: Type.Object({ workflowId: Type.Optional(Type.String()), action: Type.String(), data: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }),
      async execute(_id, raw) {
        if (!canUse(ctx)) throw new ResearchWorkflowError(403, '只允许桌面编程会话运行研究流程');
        const args = raw as { workflowId?: string; action: string; data?: Record<string, unknown> };
        const runId = args.workflowId ?? ctx.turnId();
        if (args.action === 'start' && store.list(projectId(ctx.conversation.project), ctx.conversation.id).some(item => item.scope.runId !== runId && ['research', 'awaiting_approval', 'approved', 'executing', 'blocked'].includes(item.status))) throw new ResearchWorkflowError(409, '请先处理本会话已开启的调研');
        if (args.action === 'plan' && !Array.isArray((args.data?.plan as { writePaths?: unknown } | undefined)?.writePaths)) throw new ResearchWorkflowError(400, '请在方案中列出将修改的项目相对文件路径。');
        if (!runId) throw new ResearchWorkflowError(409, '缺少当前运行');
        const scope = { projectId: projectId(ctx.conversation.project), sessionId: ctx.conversation.id, runId };
        if (args.action === 'start' && runId !== ctx.turnId()) throw new ResearchWorkflowError(403, '必须在当前轮次创建研究流程');
        const key = scopeKey(scope);
        if (contexts.has(key)) throw new ResearchWorkflowError(409, '相同研究流程正在处理');
        contexts.set(key, ctx);
        try {
          const before = await host.recover(scope);
          const result = await host.modelAction(scope, { ...args.data, action: args.action } as ResearchModelAction);
            ctx.upsertBlock({ kind: 'notice', id: 'research:' + runId, text: `调研流程 · ${runId} · ${store.get(scope)?.status ?? before?.status ?? '未创建'}` });
          return { content: [{ type: 'text', text: JSON.stringify(store.get(scope) ?? result).slice(0, 26000) }], details: { workflowId: runId } };
        } finally { contexts.delete(key); }
      },
    }] : [],
  };
  return { options, extension };
}
