import { sourceLens, changedHazards } from './source-lens.ts';
import { placeImageReferences } from './engine-input.ts';
/** Pi tool lifecycle, permission checks and read/write proofs shared by chat and child sessions. */
import type { ToolCallEvent } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.js';
import { createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createWriteToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { getToolPath } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/tools-manager.js';
import { existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { canonicalFile, redact } from '../security/policy.ts';
import { isEnvFile, maskEnvValues, scanForWrite, scanStagedForCommit, commitRefusal, writeRefusal } from '../security/secret-scan.ts';
import { escapeReservedTags } from '../security/tag-guard.ts';
import { isInsidePath, pathApi, pathKey, requireBash } from '../platform.ts';
import { registryChecks } from '../plugins/market.ts';
import { BACKGROUND_TOOL } from './background.ts';
import { observeBenchmarkShell } from './benchmark-iteration.ts';
import { encodingLabel } from './encoding.ts';
import type { Run } from './engine.ts';
import type { Sink } from './engine-stream.ts';
import { openRequirements, requirementPrompt, type requirementLedger } from './requirements-ledger.ts';
import { mergeGuardForToolCall } from './merge-guard.ts';
import { approvalTargets, commandPrefix, decide, destructiveImpact, matchesAllowlist, readOnlyToolNames, resolveToolPath, withIsolatedGitConfig } from './permissions.ts';
import { approvedPrefixes } from './project-guidance.ts';
import { projectEditTool } from './project-edit.ts';
import { checkedFileEncoding, projectReadTool } from './project-read.ts';
import { projectBashTool, projectPowerShellTool, type ShellControl, type ShellObserver } from './project-shell.ts';
import type { ExecutionBackend } from '../execution/backend.ts';
import { createWindowsShellBackend, installedShellExecutor } from '../execution/windows-shell.ts';
import { renderSystemDelta } from './prompt-cache.ts';
import { RULE_DIR, loadRuleFile, type ProjectRules } from './prompts.ts';
import { RoundProgress } from './round-progress.ts';
import { withShellPrelude } from './shell-env.ts';
import { shellNeedsIsolation } from './shell-isolation.ts';
import type { ShadowSnapshot } from './shadow.ts';
import { currentIndex } from './skill-router.ts';
import { ToolLoop, restoreAuthorizedTools } from './tool-recovery.ts';
import type { ApprovalImpact, ChatExtension, ChatSettings, ChatStore, EventBus, PermissionMode, ToolDefinition } from './types.ts';
import { runHooks, type HookRun } from './user-hooks.ts';
import type { RegisterToolHooks } from './writer-tools.ts';
import { createBreaker, type Breaker } from './breaker.ts';
import { limits } from './limits.ts';
import { HANDOFF_LAST_KEY, HANDOFF_STATE_KEY, handoffPrompt, type HandoffMark } from './handoff.ts';

export type HookTarget = {
  conversationId: string;
  project: () => string;
  mode: () => PermissionMode;
  run: () => Run | null;
  access: () => 'read' | 'edit';
  sink: () => Sink | null;
  /** Shell the session's shell tool and background_shell use. */
  shell: () => 'powershell' | 'bash';
  writes: Map<string, string>;
  denied: Set<string>;
  /** Directories whose nested rule file was already appended to a tool result in this session. */
  injectedRules: Set<string>;
  /** Current trusted environment for a layered Coding session. */
  systemEnvironment?: () => string;
  memoryPrompt?: () => string;
  observedRead?: (path: string, text: string, callId: string) => Promise<void>;
  approvalMemoryNote?: () => string;
  pinnedState?: (tools: string[], visibleText?: string[], rules?: ProjectRules | null) => string;
  /** A live parent may approve a single operation in its own project. */
  child?: boolean;
  agentId?: string;
  routeIsolatedApproval?: (tool: string) => boolean;
  requireApproval?: (tool: string) => string | undefined;
  recipientModel?: string;
  ownerId?: string | null;
  onNoProgress?: () => void;
  /** Subagent file ownership: a returned reason denies the edit/write. */
  writeGuard?: (path: string) => string | null;
  /** Called before a child's first writing shell command (ownership snapshot). */
  beforeShellWrite?: () => Promise<void>;
  managedWrites?: boolean;
  managedReads?: boolean;
  /** Extension gate checked for every tool call; a returned reason denies it. */
  toolGuard?: (toolName: string, args: Record<string, unknown>) => string | null;
  /** The one-time human merge token the operator attached to this tool call, if any. */
  mergeToken?: (toolCallId: string) => string | undefined;
  /**
   * S3: lets the engine reach a shell command that is still running, so the operator can skip it without
   * disturbing the turn or any sibling tool call.
   */
  shellControl?: ShellControl;
  /**
   * F3: where this session's shell commands run. Absent means the local backend, which is what the shell
   * tool did before F3. The backend is an executor only: it is reached after the permission verdict, the A3
   * merge gate and the A4 secret scan, and it can never approve, allow or scan anything itself.
   */
  executionBackend?: () => ExecutionBackend | undefined;
};

type ToolHooksOptions = {
  interactiveShellApproval?: boolean;
  desktopShell?: boolean;
  runtime: string;
  store: ChatStore;
  bus: EventBus;
  settings: () => ChatSettings;
  skillLibrary?: ChatExtension['skillLibrary'];
  profiled: (conversationId: string) => boolean;
  requirements: ReturnType<typeof requirementLedger>;
  now: () => string;
  location: (conversationId: string) => { turnId: string | null };
  injection: (conversationId: string, source: string, entry: string, content: string | undefined, target: HookTarget, ownerTurnId?: string | null) => void;
  rulesInjection: (conversationId: string, name: string, text: string, target: HookTarget) => void;
  hookNotice: (conversationId: string, run: Run | null, entry: HookRun, agentId?: string) => void;
  requestApproval: (run: Run, toolName: string, summary: string, impact?: ApprovalImpact, allowAlwaysPrefix?: string, context?: import('./types.ts').ApprovalContext) => Promise<{ decision: 'allow' | 'allow_always' | 'deny'; voided: boolean; expired?: boolean }>;
  turnShadow: (run: Run) => Promise<ShadowSnapshot | null>;
  refreshShellChanges: (run: Run) => Promise<void>;
  waitForOperator?: (run: Run) => Promise<void>;
};

export function createToolHooks(options: ToolHooksOptions) {
  const { runtime, store, bus, skillLibrary, profiled, requirements, now, location, injection,
    rulesInjection, hookNotice, requestApproval, turnShadow, refreshShellChanges } = options;
  type Grant = { project: string; tool: string; prefix: string; command: string | null };
  const argumentIndependentGrants = new Set(['get-random', 'expr']);
  function sessionGrants(id: string): Grant[] { return store.getState<Grant[]>(`chat:scoped-grants:${id}`) ?? []; }
  // C1: one circuit breaker per conversation, shared by the parent run and its children. The counts live in
  // <runtime>/chat/breakers/<conversationId>.json so a backend restart does not hand a stuck loop a fresh
  // set of chances. A user steer resets the counts: the operator has just changed the plan.
  const breakers = new Map<string, Breaker>();
  function breakerFor(conversationId: string): Breaker {
    let breaker = breakers.get(conversationId);
    if (!breaker) { breaker = createBreaker({runtime, key: conversationId}); breakers.set(conversationId, breaker); }
    return breaker;
  }
  function resetBreaker(conversationId: string, reason: string): void {
    breakerFor(conversationId).reset(reason);
  }

  /**
   * Trutina rule files (.harness/rules.md) of subdirectories between a touched file and the project root,
   * once per session. The project's own rule directory is never treated as a nested scope.
   */
  function nestedRules(target: HookTarget, rawPath: string): string | null {
    const project = target.project();
    let file: string;
    try { file = resolveToolPath(project, rawPath); } catch { return null; }
    if (!isInsidePath(project, file)) return null;
    const parts: string[] = [];
    for (let dir = pathApi.dirname(file); isInsidePath(project, dir) && pathKey(dir) !== pathKey(project); dir = pathApi.dirname(dir)) {
      const key = pathKey(dir);
      // Touching the rule file itself must not make its own .harness directory a rule-bearing scope.
      if (pathApi.basename(dir).toLowerCase() !== RULE_DIR && !target.injectedRules.has(key)) {
        target.injectedRules.add(key);
        const rules = loadRuleFile(dir, 4096, project);
        if (rules) rulesInjection(target.conversationId, rules.name, rules.text.trim(), target);
        if (rules) parts.unshift(`【子目录规则 ${pathApi.relative(project, rules.file)}】\n${rules.text.trim()}`);
      }
      if (pathApi.dirname(dir) === dir) break;
    }
    return parts.length ? parts.join('\n\n') : null;
  }

  function toolHooks(target: HookTarget, toolNames: readonly string[], customTools: ToolDefinition[], remoteWriter = false): RegisterToolHooks {
    return (pi) => {
      const loop = new ToolLoop();
      let progress = new RoundProgress();
      let proseOnly=false;
      // Pi can change arguments and call IDs on each retry. Count host refusals per round.
      let blockedSignature='';
      let deniedRounds = 0;
      let denial = '', isolationMissing = false;
      const rawResults = new Map<string,Parameters<RoundProgress['finish']>[0][number]>();
      const savedLoopKey = `tool-loop:${target.conversationId}`;
      const inspected = new Set<string>();
      function pause(id:string, reason:string, abort:()=>void, hookName='ToolLoop') {
        const run = target.run();
        bus.emit({type:'hook_fired',conversationId:target.conversationId,agent_id:target.agentId,
          payload:{hook:hookName,outcome:'pause',turnId:target.child ? target.ownerId : run?.turn.id}});
        target.sink()?.upsert({kind:'notice',id:`hook:loop:${id}`,text:reason});
        if (run && !target.child) {
          // Phase A / B1: deliberately NOT interruptRequested. A ToolLoop pause is the engine stopping the
          // turn itself, so classifyAbortReason must not report it as the operator pressing stop, and it
          // must not report it as a model error either: the loop stopped a repeated call on purpose.
          run.userAborted = true;
          run.loopPaused = true;
          store.setState(savedLoopKey,{turnId:run.turn.id,calls:loop.pausedCalls()});
        }
        abort();
      }
      pi.on('turn_end',(event,ctx) => {
        if (event.message.role !== 'assistant') return;
        // Pi converts unknown names and schema failures directly to paired results before tool_call.
        for (const call of event.message.content) {
          if (call.type !== 'toolCall' || inspected.has(call.id)) continue;
          if (!event.toolResults.some(result => result.toolCallId === call.id && result.isError)) continue;
          const reason = loop.check(call.name,call.arguments);
          if (reason) { pause(call.id,reason,()=>ctx.abort()); return; }
        }
        const results = event.toolResults.map(r=>rawResults.get(r.toolCallId) ?? r);
        // A final answer can take longer than the idle threshold. With no tool
        // results there is no failed attempt to count and nothing left to abort.
        proseOnly=!results.length && !event.message.content.some(part=>part.type==='toolCall');
        if (proseOnly) return;
        const onlyLedger=results.length && results.every(r=>r.toolName==='ledger_read'||r.toolName==='ledger_update');
        if (!target.child && onlyLedger) {
          const remaining = openRequirements(requirements.list(target.conversationId));
          const signature=remaining.length && remaining.every(row=>row.status==='blocked')
            ?JSON.stringify(remaining.map(row=>[row.id,row.revision])):'';
          const unchanged=event.toolResults.some(r=>r.toolName==='ledger_update' && !r.isError && (r.details as {changed?:boolean})?.changed===false);
          if (signature && (unchanged||signature===blockedSignature)) {
            pause(event.messageEntryId,'已暂停 · 剩余需求均受阻，重复更新未提供新证据。请补充条件后继续。',()=>ctx.abort(),'NoProgress');
            return;
          }
          blockedSignature=signature;
        } else blockedSignature='';
        const stalled = progress.finish(results);
        if (denial && !target.child && !target.run()?.loopPaused) {
          if (++deniedRounds >= 2 || isolationMissing) {
            target.onNoProgress?.();
            pause(event.messageEntryId, '已暂停 · ' + denial + '。已停止自动重试，避免继续消耗用量。', () => ctx.abort(), 'NoProgress');
            return;
          }
        } else deniedRounds = 0;
        if (stalled) {
          target.onNoProgress?.();
          pause(event.messageEntryId,stalled,()=>ctx.abort(),'NoProgress');
          return;
        }
        // C1 breaker: same error across rounds (2nd prompts, 3rd refuses), consecutive timeouts, and
        // wall-clock staleness. Children do not count: a child's own stall is the supervisor's call.
        if (!target.child) {
          const seen = progress.observed();
          const timedOut = results.some(r => r.isError && (Array.isArray(r.content) ? r.content : []).some(
            part => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string' && /Command timed out after \d+(?:\.\d+)? seconds/.test(part.text)));
          const verdict = breakerFor(target.conversationId).record(seen.fresh ? {freshEvidence: true} : timedOut ? {timedOut: true} : {signature: seen.diagnostic || undefined});
          if (verdict.verdict === 'refuse') {
            target.onNoProgress?.();
            pause(event.messageEntryId,verdict.reason,()=>ctx.abort(),'Breaker');
            return;
          }
          if (verdict.verdict === 'prompt') target.sink()?.upsert({kind:'notice',id:`hook:breaker:${event.messageEntryId}`,text:verdict.reason});
        }
      });
      const validateRegistry = async (source:string) => {
        const allowed = target.run()?.textOnlyQuestions ? [] : target.access() === 'read' ? toolNames.filter(n => readOnlyToolNames.includes(n)) : toolNames;
        const changed = restoreAuthorizedTools(pi,allowed);
        const turnId = target.child ? target.ownerId : target.run()?.turn.id;
        if (changed) bus.emit({type:'tool_registry_changed',conversationId:target.conversationId,agent_id:target.agentId,payload:{source,...changed,turnId}});
        for (const tool of customTools) if (allowed.includes(tool.name)) await registryChecks.get(tool)?.(source);
      };
      pi.on('turn_start', async () => { denial = ''; isolationMissing = false; rawResults.clear(); inspected.clear(); loop.beginRound(); await validateRegistry('turn_start'); });
      pi.on('session_compact', async () => { loop.compacted(); await validateRegistry('session_compact'); });
      const pendingReads = new Map<string, { path: string; version?: string; args:unknown }>();
      if (remoteWriter) {
        const find = createFindToolDefinition(target.project());
        const grep = createGrepToolDefinition(target.project());
        const ls = createLsToolDefinition(target.project());
        if (toolNames.includes('find')) pi.registerTool({ ...find, execute(...args) {
          if (!getToolPath('fd')) throw new Error('找不到本地 fd，请使用 ls 或 read。');
          return find.execute(...args);
        } });
        if (toolNames.includes('grep')) pi.registerTool({ ...grep, execute(...args) {
          if (!getToolPath('rg')) throw new Error('找不到本地 rg，请使用 read。');
          return grep.execute(...args);
        } });
        if (toolNames.includes('ls')) pi.registerTool(ls);
        for (const tool of customTools) if (tool.name === 'report') pi.registerTool(tool);
      }
      const preparedShells = new Map<string, {run: Run; original: string; prepared: string}>();
      const observeShell: ShellObserver | undefined = target.child ? undefined : (id, command, cwd) => {
        const prepared = preparedShells.get(id);
        preparedShells.delete(id);
        if (!prepared || prepared.prepared !== command || prepared.run !== target.run()) return;
        const complete = observeBenchmarkShell({store, runtime, conversationId:target.conversationId,
          project:target.project(), protectedRoots:options.settings().protectedRoots}, id, prepared.original, cwd);
        if (complete) return (output, success) => { prepared.run.benchmarkReceipt = complete(output, success); };
      };
      // F3: the session's backend, or the local one when none was given. Reading it once per session keeps a
      // backend that is replaced mid-session from silently changing where a call runs; `executionBackend` is a
      // getter, so a session built before the backend existed still gets the local one.
      const backend = target.executionBackend?.();
      const isolationRequired = process.platform === 'win32' && !backend;
      const mxcExecutor = isolationRequired ? process.env.HARNESS_WINDOWS_MXC_EXE?.trim()
        ?? (options.desktopShell ? installedShellExecutor() : undefined) : undefined;
      const mxcRuntime = isolationRequired ? process.env.HARNESS_DATA_ROOT?.trim() || runtime : undefined;
      const isolated = mxcExecutor && mxcRuntime
        ? createWindowsShellBackend({ executor: mxcExecutor, runtimeRoot: mxcRuntime, bash: requireBash, desktop: options.desktopShell,
          protectedRoots: () => [runtime, ...options.settings().protectedRoots] }) : undefined;
      const isolatedCalls = new Map<string, string>();
      const shellControl: ShellControl = { ...target.shellControl, backend(id, command) {
        const expected = isolatedCalls.get(id);
        if (expected === undefined) return undefined;
        if (expected !== command || !isolated) throw new Error('命令与已授权的隔离执行请求不一致');
        return isolated;
      } };
      if (toolNames.includes('bash')) pi.registerTool(projectBashTool(target.project(), observeShell, shellControl, backend));
      if (toolNames.includes('powershell')) pi.registerTool(projectPowerShellTool(target.project(), observeShell, shellControl, backend));
      const remote = backend?.files;
      if (remote && toolNames.includes('read')) {
        const base = projectReadTool(target.project());
        pi.registerTool({...base, async execute(id, input, signal) {
          signal?.throwIfAborted();
          const path = pendingReads.get(id)?.path;
          if (!path) throw new Error('缺少 SSH 读取授权');
          const bytes = await remote.readFile(path);
          signal?.throwIfAborted();
          const text = new TextDecoder('utf8',{fatal:true}).decode(bytes);
          const start = Math.max(0,(input.offset ?? 1)-1);
          const lines = text.split(/\r?\n/);
          const end = Math.min(lines.length,start+Math.min(1000,input.limit ?? 1000));
          const page = lines.slice(start,end).join('\n');
          return {content:[{type:'text' as const,text:page.slice(0,64000) +
            (page.length>64000 || end<lines.length ? '\n[远端内容已截断]' : '')}],details:undefined};
        }});
      } else if (toolNames.includes('read')) pi.registerTool(projectReadTool(target.project(), id => pendingReads.get(id)?.path, async (id, path, text) => {
        const read = pendingReads.get(id);
        if (read?.version && read.version === fileVersion(path)) await target.observedRead?.(path, text, id);
      }));
      const writeProofs = new Map<string, { path: string; version?: string; authorized?:()=>boolean }>();
      const managedGuard = target.managedWrites ? (path: string, id: string, signal?: AbortSignal) => {
        let reason = target.writeGuard?.(path) ?? null;
        if (!reason && remoteWriter) {
          const proof = writeProofs.get(id);
          if (signal?.aborted || target.access() !== 'edit' || !proof || pathKey(proof.path) !== pathKey(path) || proof.version !== fileVersion(path)) {
            reason = '写入授权或文件版本已变化，请重新读取当前文件。';
          }
        }
        if (reason && remoteWriter) target.denied.add(id);
        return reason;
      } : undefined;
      if (toolNames.includes('edit')) pi.registerTool(projectEditTool(target.project(), managedGuard));
      if (remote && toolNames.includes('write')) {
        const base = createWriteToolDefinition(target.project());
        pi.registerTool({...base, async execute(id,input,signal) {
          const proof = writeProofs.get(id);
          writeProofs.delete(id);
          signal?.throwIfAborted();
          if (!proof || target.access() !== 'edit' || pathKey(resolveToolPath(target.project(),input.path)) !== pathKey(proof.path)) {
            throw new Error('SSH 写入目标或授权已变化');
          }
          if(!proof.version || !remote.version || await remote.version(proof.path)!==proof.version)
            throw Error('SSH 写入目标版本已变化，须重新审批。');
          signal?.throwIfAborted();
          if(!proof.authorized?.())throw Error('SSH 写入授权已变化');
          await remote.writeFile(proof.path,input.content,proof.version);
          return {content:[{type:'text' as const,text:'已写入 SSH 隔离目录，远端修改不在本地回溯范围内。'}],details:undefined};
        }});
      } else if (managedGuard && toolNames.includes('write')) {
        const base = createWriteToolDefinition(target.project());
        pi.registerTool({ ...base, execute(id, input, signal, update, ctx) {
          const checked = (path: string) => {
            const reason = managedGuard(path, id, signal);
            if (reason) throw new Error(reason);
            return path;
          };
          const tool = createWriteToolDefinition(target.project(), { operations: {
            async mkdir(dir) {
              const file = checked(resolveToolPath(ctx.cwd, input.path));
              if (pathKey(pathApi.dirname(file)) !== pathKey(dir)) throw new Error('Writer target changed');
              await mkdir(dir, { recursive: true });
            },
            async writeFile(path, content) { await writeFile(checked(path), content); },
          } });
          return tool.execute(id, input, signal, update, ctx);
        } });
      }
      const pendingOperations = new Map<string, string>();
      const readVersions = new Map<string, string>();
      function fileVersion(path: string): string | undefined {
        const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
        return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      }
      const hook = (event: Parameters<typeof runHooks>[1], extra: {tool?:string;args?:unknown;result?:unknown} = {}) => runHooks(store,event,{
        project:target.project(), conversationId:target.conversationId, turnId:target.child ? target.ownerId ?? null : target.run()?.turn.id ?? null, ...extra,
      },Boolean(target.child) || target.access() === 'read' || /^(bot|cron):/.test(store.getConversation(target.conversationId)?.origin ?? ''),entry=>hookNotice(target.conversationId,target.run(),entry,target.agentId),target.run()?.turn,Boolean(target.child));
      let sessionNote = '';
      pi.on('session_start', async () => { sessionNote = (await hook('SessionStart')).text; });
      pi.on('session_shutdown', async () => { await hook('SessionEnd'); });
      pi.on('session_before_compact', async event => {
        const turnId = target.child ? target.ownerId ?? null : target.run()?.turn.id ?? null;
        const result = await hook('PreCompact');
        if (result.blocked) return {cancel:true};
        injection(target.conversationId,'hook','PreCompact',result.text,target,turnId);
        if (target.pinnedState) {
          bus.emit({type:'hook_fired',conversationId:target.conversationId,payload:{hook:'compaction-guard',outcome:'preserve',turnId:location(target.conversationId).turnId}});
        }
        if (result.text) event.preparation.messagesToSummarize.push({role:'user',content:result.text,timestamp:Date.now()});
      });
      pi.on('before_agent_start', event => {
        // Pi reuses these hooks across prompts. A prior user request is never a retry of this one.
        blockedSignature='';
        deniedRounds = 0;
        progress = new RoundProgress();proseOnly=false;
        const saved = target.child ? undefined : store.getState<{turnId:string;calls:string[]}>(savedLoopKey);
        loop.resetPrompt(saved && saved.turnId === target.run()?.turn.id ? saved.calls : []);
        readVersions.clear();
        pendingReads.clear();
        preparedShells.clear();
        pendingOperations.clear();
        writeProofs.clear();
        const run = target.run();
        const startNote = !target.child && run?.injectionOptOuts.has('hook:SessionStart') ? '' : sessionNote;
        const skills = run?.skillContext ?? [];
        const policies = target.child ? [] : run?.expertPolicy ?? [];
        // C5: deliver the handoff nudge once, if the previous turn armed it. Taking it clears the mark.
        const handoff = target.child ? null : (() => {
          const mark = store.getState<HandoffMark>(HANDOFF_STATE_KEY(target.conversationId));
          if (!mark) return null;
          store.setState(HANDOFF_STATE_KEY(target.conversationId), undefined);
          store.setState(HANDOFF_LAST_KEY(target.conversationId), mark);
          const text = handoffPrompt(mark.contextTokens, mark.contextWindow);
          injection(target.conversationId, 'handoff', 'due', text, target);
          return text;
        })();
        const content = [startNote, handoff, ...skills.map(skill => skill.text), ...policies.map(policy => policy.text),
          target.child ? '' : run?.submissionContext].filter(Boolean).join('\n\n');
        for (const policy of policies) injection(target.conversationId, 'expert', policy.id, policy.text, target);
        injection(target.conversationId,'hook','SessionStart',startNote,target);
        for (const skill of skills) injection(target.conversationId,'skills',`activation:${skill.name}`,skill.text,target);
        if (!target.child) injection(target.conversationId,'hook','UserPromptSubmit',run?.submissionContext,target);
        sessionNote = '';
        const index = !target.child && skillLibrary && !run?.injectionOptOuts.has('skills:index') && !profiled(target.conversationId)
          ? currentIndex(runtime, run?.live?.model.contextWindow ?? 128000, skillLibrary, run?.injectionOptOuts) : '';
        const skillIndex = index ? '\n\n可检索的技能\n' + index : '';
        if (skillIndex) injection(target.conversationId,'skills','index',skillIndex,target);
        const delta = renderSystemDelta(target.systemEnvironment?.() ?? '');
        const systemPrompt = event.systemPrompt + skillIndex + (delta ? '\n\n' + delta : '');
        return {systemPrompt,...(content ? {message:{customType:'harness-activation',content,display:false,details:{turnId:run?.turn.id}}} : {})};
      });
      pi.on('context', event => {
        const messages=event.messages.filter(m=>m.role!=='custom' || m.customType!=='harness-activation' || (m.details as {turnId?:string})?.turnId===target.run()?.turn.id);
        let changed = messages.length !== event.messages.length;
        const updated = messages.map(message => {
          if (message.role !== 'user' || !Array.isArray(message.content)) return message;
          const content = placeImageReferences(message.content);
          if (content === message.content) return message;
          changed = true;
          return { ...message, content };
        });
        if (changed) return { messages: updated };
      });
      pi.on('agent_before_settle', async (_event,ctx) => {
        const result = await hook('Stop'), run = target.run();
        if (!run) return;
        if (!target.child) {
          run.completionBlockReason = result.blockedBy === 'builtin:completion-gate' ? result.text : undefined;
          // Ledger and coverage share one turn-end follow-up. A claim on its reply is final.
          if (run.completionBlockReason && run.access === 'edit' && (run.inEndCheckFollowUp ||
              run.turn.paragraphCoverage?.length || openRequirements(requirements.list(run.conversationId)).length)) return;
        }
        if (!result.blocked) return;
        // Only a Stop hook that actually requires another attempt turns a prose
        // response into a replan. Keep the original three-attempt ceiling.
        if(proseOnly && !run.completionBlockReason)progress.blockedReply();
        proseOnly=false;
        const stalled = !run.completionBlockReason && progress.replanReason();
        if (stalled) { pause(run.turn.id,stalled,()=>ctx.abort(),'NoProgress'); return; }
        run.stopBlocks = (run.stopBlocks ?? 0) + 1;
        run.sink.upsert({kind:'notice',id:`hook:stop:${run.stopBlocks}`,text:run.stopBlocks <= limits.stopHookReruns ? result.text : 'Stop 钩子已达本轮三次续跑上限'});
        if (run.stopBlocks <= limits.stopHookReruns) injection(target.conversationId,'hook','Stop',result.text,target);
        if (run.stopBlocks <= limits.stopHookReruns) return {continue:true,entries:[{type:'custom_message',customType:'hook-stop',display:false,content:result.text}]};
      });
      if (!target.child) pi.on('context', event => {
        if (target.access() !== 'edit') return;
        const priorUserText = new Set<string>();
        for (const message of event.messages) {
          if (message.role !== 'user') continue;
          if (typeof message.content === 'string') priorUserText.add(message.content.trim());
          else for (const part of message.content) if (part.type === 'text') priorUserText.add(part.text.trim());
        }
        const text = requirementPrompt(requirements.list(target.conversationId), priorUserText);
        injection(target.conversationId,'ledger','requirements',text,target);
        if (text) return { messages: [...event.messages, { role: 'user', content: text, timestamp: Date.now() }] };
      });
      async function checkToolCall(event:ToolCallEvent, abort:()=>void, rewritten=false):Promise<{block:true;reason:string}|undefined> {
        const run = target.run();
        if(run?.textOnlyQuestions)return {block:true,reason:'本轮要求纯文字作答，禁止调用工具。'};
        const authority=run?.intent?.revision;
        const stale=()=>!!run&&(!!run.pendingRevision||run.intent?.kind==='cancel'||run.intent?.revision!==authority);
        if (run?.operatorGate) await options.waitForOperator?.(run);
        if (run?.pendingRevision || run?.intent?.kind==='cancel') return {block:true,reason:'旧意图已失效，等待当前修订重新规划。'};
        const input = event.input as Record<string, unknown>;
        const settings = options.settings();
        const isShell = event.toolName === 'powershell' || event.toolName === 'bash';
        if (isShell && !rewritten && !target.child && run) {
          preparedShells.delete(event.toolCallId);
          run.benchmarkReceipt = undefined;
        }
        const backgroundStart = event.toolName === BACKGROUND_TOOL && input.action === 'start';
        const shellName = backgroundStart ? target.shell() : event.toolName;
        // background_shell start is judged exactly like the same command in the shell tool, run from its cwd.
        const decisionArgs = backgroundStart ? { command: backgroundDecisionCommand(shellName, input) } : input;
        const command = String(decisionArgs.command ?? '').trim();
        const grants = target.child || backgroundStart ? [] : sessionGrants(target.conversationId)
          .filter(grant => grant.project === pathKey(target.project()) && grant.tool === shellName && (grant.command === null || grant.command === command))
          .map(grant => grant.prefix);
        if (isShell && run?.manualProject && !target.child && !backgroundStart) {
          grants.push(...approvedPrefixes(store, target.project(), store.getConversation(target.conversationId)?.origin ?? '', shellName, command));
        }
        const mode = target.mode();
        if (isShell && !rewritten) isolatedCalls.delete(event.toolCallId);
        const host = store.getConversation(target.conversationId);
        const permissionRevision = host?.permissionRevision ?? 0;
        const contain = isolationRequired && (mode === 'all' || options.interactiveShellApproval) &&
          (isShell || backgroundStart) && (shellName === 'bash' || shellName === 'powershell') &&
          shellNeedsIsolation(command, shellName);
        let verdict = decide({
          tool: backgroundStart ? shellName : event.toolName, args: decisionArgs, mode, project: target.project(),
          restrictPublicSearch: !!remote || host?.origin !== 'user' || !run?.manualProject || !!target.managedReads,
          confirmExternalWrites: options.interactiveShellApproval,
          sessionAllowlist: grants, settingsAllowlist: settings.commandAllowlist,
          access: target.access(), protectedRoots: settings.protectedRoots, runtime,
        });
        const origin = store.getConversation(target.conversationId)?.origin ?? '';
        const requireKnowledgeConsent = ['knowledge_search', 'knowledge_read'].includes(event.toolName) && /^(?:user|assistant(?::.*)?)$/.test(origin);
        const forceApproval = requireKnowledgeConsent
          ? `获准的知识库资料将交给本次模型 ${target.recipientModel ?? run?.turn.modelId ?? '（当前模型）'} 处理。`
          : target.requireApproval?.(event.toolName);
        const priorEffects=run?.completedBeforeResume;
        // A distinct missing file can be completed without repeating a previous write.
        // Shell effects and legacy receipts with no reliable target remain conservative.
        const priorShell = priorEffects && ['bash','powershell',BACKGROUND_TOOL,'run_commands'].some(name => priorEffects.has(name));
        const priorWrite = priorEffects?.has('write') || priorEffects?.has('edit');
        const repeatedFile = verdict.category==='write' && priorWrite && run?.turn.blocks.some(block => {
          if (block.kind!=='tool' || block.status!=='done' || !['write','edit'].includes(block.name)) return false;
          const path = (block.args as {path?:unknown} | null)?.path;
          if (typeof path!=='string' || !verdict.path || /…（共|REDACTED|\*\*\*/iu.test(path)) return true;
          try { return pathKey(resolveToolPath(target.project(),path))===pathKey(verdict.path); }
          catch { return true; }
        });
        const recheck = priorEffects?.size && (
          (isShell || backgroundStart) && (priorShell || priorWrite) ||
          verdict.category==='write' && (priorShell || repeatedFile) ||
          (verdict.destructive || verdict.category==='other' && !readOnlyToolNames.includes(event.toolName) &&
            !['ledger_update','ask_user'].includes(event.toolName)) && priorEffects.has(event.toolName));
        if (recheck && verdict.decision!=='deny') {
          verdict={...verdict,decision:'ask',reason:'接续前已有同类操作成功，请核对是否会重复产生副作用。'+verdict.reason};
        }
        if (forceApproval && verdict.decision !== 'deny') verdict = { ...verdict, decision: 'ask', reason: forceApproval };
        if (remote && verdict.decision !== 'deny' && (isShell || verdict.category === 'write')) {
          verdict = {...verdict,decision:'ask',reason:'SSH 远端操作，无法通过本地快照撤销'};
        }
        if (verdict.destructive && verdict.decision !== 'allow') {
          const turnId = target.child ? target.ownerId ?? null : run?.turn.id ?? null;
          const { toolCallId, toolName } = event;
          bus.emit({ type: 'hook_fired', conversationId: target.conversationId, agent_id: target.agentId,
            payload: { hook: 'destructive-operation-gate', outcome: verdict.decision, toolCallId, toolName, turnId } });
          target.sink()?.upsert({ kind: 'notice', id: `hook:permission:${toolCallId}`,
            text: `权限门：${toolName} ${verdict.decision === 'deny' ? '已拒绝' : '需要确认'}` });
        }
        const nativeFile = ['read', 'write', 'edit'].includes(event.toolName);
        const operation = JSON.stringify([event.toolName, nativeFile && verdict.path ? pathKey(verdict.path) : input]);
        const failures = !target.child && run ? (run.unresolvedToolFailures ??= new Map()) : undefined;
        const deny = (reason: string, trackFailure = true) => {
          if (trackFailure) failures?.set(operation, { name: event.toolName, denied: true });
          if (trackFailure && (isShell || backgroundStart || verdict.decision === 'deny')) denial = reason;
          target.denied.add(event.toolCallId);
          const sink = target.sink();
          const block = sink?.get(`tool:${event.toolCallId}`);
          if (sink && block?.kind === 'tool') sink.upsert({ ...block, status: 'denied', result: reason, endedAt: now() });
          return { block: true as const, reason };
        };
        if (verdict.decision === 'deny') return deny(`权限策略拒绝：${verdict.reason}`);
        if (remote && (backgroundStart || ['edit','grep','ls','find','powershell'].includes(event.toolName)
          || (target.child && (isShell || verdict.category === 'write')))) return deny('当前 SSH 项目不允许此工具回退到本机执行');
        // Only the main interactive coding session can replace containment with explicit, single-use consent.
        // Background jobs, remote sessions and unattended runs keep the fail-closed route.
        const oneShot = contain && !isolated && !backgroundStart && !remote && !target.child
          && options.interactiveShellApproval && run?.manualProject && origin === 'user' && target.access() === 'edit';
        if (oneShot) {
          verdict = { ...verdict, decision: 'ask', reason: 'Windows 隔离不可用。仅本次允许在本机前台执行，命令可能更改项目外的文件。' + (verdict.decision === 'ask' ? ' ' + verdict.reason : '') };
        } else if (contain && (backgroundStart || !isolated)) {
          isolationMissing = true;
          return deny(backgroundStart ? '后台命令需要隔离，请改用前台 Shell 并逐次确认'
            : target.child ? '子代理缺少 Windows 隔离后端，命令未执行。读取和检索请改用 read、grep、find、ls。若需运行脚本，向主会话报告待验证项，请勿重试。'
            : '全部权限模式需要 Windows 隔离后端，当前未配置，命令没有执行。切换为手动确认后可逐次审批');
        }
        if (target.managedReads && verdict.category === 'read' && verdict.path) {
          const project = target.project();
          try {
            const path = canonicalFile(project, verdict.path);
            if (pathApi.relative(project, path).split(pathApi.sep).some(part => /^(?:\.git[ .]*|git~\d+)$/i.test(part))) {
              return deny('禁止读取 Git 元数据');
            }
          } catch { return deny('托管子代理只能读取其工作目录内的文件'); }
        }
        const ownership = verdict.category === 'write' && verdict.path ? target.writeGuard?.(verdict.path) : null;
        if (ownership) return deny(`文件归属限制：${ownership}`);
        const guarded = target.toolGuard?.(event.toolName, input);
        if (guarded) return deny(guarded);
        inspected.add(event.toolCallId);
        if (!rewritten) {
          const read = event.toolName === 'read' ? verdict.path : undefined;
          const reason = loop.check(event.toolName,input,read,read ? fileVersion(read) : undefined);
          if (reason) {
            pause(event.toolCallId,reason,abort);
            return deny(reason,false);
          }
        }
        if (verdict.category === 'write' && verdict.path && !settings.engine.allowNonUtf8Edits && existsSync(verdict.path)) {
          let encoding;
          try { encoding = await checkedFileEncoding(verdict.path, run?.controller.signal); }
          catch (error) { return deny(message(error)); }
          if (!encoding.utf8) {
            return deny(`文件 ${verdict.path} 不是 UTF-8 编码（检测为 ${encodingLabel[encoding.encoding]}），直接用 ${event.toolName} 修改会损坏其中的中文或其他非 ASCII 字符。`
              + '先向用户确认：是把文件转换成 UTF-8 再编辑，还是保持原编码（用 shell 按原编码读写）。用户同意转换后，用 shell 显式转换编码，再编辑。');
          }
        }
        const existingWrite = verdict.category === 'write' && verdict.path && existsSync(verdict.path);
        // A4: a credential must not reach a file. The content is scanned before the write runs, so the key never
        // lands on disk; an exempted project path is not scanned.
        if (verdict.category === 'write' && verdict.path) {
          const content = writeContent(event.toolName, input);
          if (content) {
            const scan = scanForWrite(target.project(), verdict.path, content);
            if (scan.findings.length) return deny(`[SECRET_SCAN] ${writeRefusal(verdict.path, scan.findings)}`);
          }
        }
        const requireCurrentRead = () => {
          if (remote || verdict.category !== 'write' || !verdict.path) return;
          const version = fileVersion(verdict.path);
          if (version && readVersions.get(pathKey(verdict.path)) !== version) {
            return deny('请先用 read 读取 ' + verdict.path + ' 的当前内容，再调用 ' + event.toolName + '。', false);
          }
        };
        // Even after an upgrade, the same rejected operation must receive a fresh decision.
        const prior = failures?.get(operation);
        let priorFailure = prior?.denied ? prior : undefined;
        if (failures?.size && (existingWrite || verdict.destructive || (verdict.category === 'shell' && verdict.decision === 'ask'))) {
          for (const [key, failure] of failures) {
            // A native retry still has to pass the target version and edit checks.
            if (mode === 'all' && verdict.decision === 'allow' && !failure.denied) continue;
            if (!existingWrite || key !== operation || failure.denied) priorFailure = failure;
          }
          const missingRead = requireCurrentRead();
          if (missingRead) return missingRead;
        }
        const grantKey = `chat:grant-epoch:${target.conversationId}`;
        const grantGeneration = store.getState<number>(grantKey) ?? 0;
        const project = target.project();
        const scope = target.access();
        const selectionChanged = () => options.interactiveShellApproval &&
          (target.mode()!==mode || (store.getConversation(target.conversationId)?.permissionRevision ?? 0)!==permissionRevision);
        const revoked = () => selectionChanged() || target.project()!==project || target.access()!==scope ||
          (store.getState<number>(grantKey) ?? 0)!==grantGeneration;
        let approvalValid: (()=>boolean) | undefined;
        let remoteVersion:string|undefined;
        if (verdict.decision === 'ask' || priorFailure) {
          if (target.child && (!run || (pathKey(run.project) !== pathKey(target.project())
            && !target.routeIsolatedApproval?.(event.toolName)))) return deny('[PERMISSION_CHILD_SCOPE] 子代理无法在此工作目录发起审批。请向主会话报告所需操作。');
          if (!run || run.controller.signal.aborted) return deny('[PERMISSION_CANCELLED] 操作已取消。');
          const impact = verdict.destructive ? safeImpact(String(decisionArgs.command ?? ''), target.project()) : undefined;
          const failureNote = priorFailure ? `本轮先前的 ${priorFailure.name} 操作${priorFailure.denied ? '被拒绝' : '失败'}。请核对本次操作依赖的前置步骤是否已成功。\n` : '';
          const reason = verdict.decision === 'ask' && event.toolName !== 'video_media_dispatch' ? `审批原因：${verdict.reason}\n` : '';
          const memoryNote = (verdict.destructive || event.toolName === 'video_media_dispatch') ? target.approvalMemoryNote?.() ?? '' : '';
          const details = event.toolName === 'video_media_dispatch'
            ? JSON.stringify(store.getState(`video:media:${target.conversationId}:${input.request}`) ?? '无有效请求')
            : approvalDetails(event.toolName, input, verdict.path);
          const summary = reason + failureNote + memoryNote + details + impactText(impact);
          const prefix = !recheck && !oneShot && isShell && !remote && !target.child && !priorFailure && verdict.category === 'shell' && !verdict.destructive ? commandPrefix(String(input.command ?? '')) : '';
          const allowAlwaysPrefix = prefix && matchesAllowlist(String(decisionArgs.command ?? ''), [prefix], {
            project: target.project(), protectedRoots: settings.protectedRoots, runtime, tool: shellName,
          }) ? prefix : undefined;
          const source = target.child ? `子代理 ${target.agentId ?? ''} · 工作目录 ${target.project()}\n` : '';
          // Compare the original input in memory. Only the redacted command enters the transcript.
          const original = JSON.stringify(input);
          if(remote && verdict.path && verdict.category==='write'){
            if(!remote.version)return deny('SSH 后端无法核对远端目标版本，已停止写入。');
            try{remoteVersion=await remote.version(verdict.path);}
            catch{return deny('无法取得 SSH 目标版本，已停止写入。');}
            if(!remoteVersion || stale() || revoked() || run.controller.signal.aborted)
              return deny('SSH 版本或授权不可用。');
          }
          const destinations=(isShell || backgroundStart) && options.interactiveShellApproval
            ? approvalTargets(command,project) : {paths:[],dynamic:false};
          if(destinations.dynamic)return deny('写入或删除目标由命令动态计算，无法绑定审批。请展开为明确路径后重新提交。');
          if(remote && destinations.paths.length)return deny('远端命令无法绑定文件版本，请使用带版本核对的独立写入工具。');
          const affected = [...new Set([verdict.path,...destinations.paths,...(impact?.targets ?? [])].filter((p):p is string=>!!p))];
          const snapshot = () => remote ? [] : affected.map(p=>fileVersion(pathApi.resolve(project,p)));
          const versions = snapshot();
          approvalValid = () => !revoked() && JSON.stringify(input) === original &&
            snapshot().every((v,i)=>v===versions[i]);
          const context: import('./types.ts').ApprovalContext = {
            mode, permissionRevision, scope:target.child?'子代理':scope==='read'?'只读':remote?'远端':'主会话',
            project:redact(project), toolCallId:event.toolCallId,
            isolation:oneShot?'one-shot':contain?'required':'ordinary',
            ...((isShell || backgroundStart) ? {command:redact(String(input.command ?? ''))} : {}),
          };
          const displayImpact = impact ? {...impact,targets:affected.map(t=>redact(t))}
            : destinations.paths.length ? {files:null,capped:false,targets:destinations.paths.map(t=>redact(t))} : undefined;
          const { decision: answer, voided, expired } = await requestApproval(run, event.toolName, source + summary, displayImpact, allowAlwaysPrefix, context);
          if (revoked()) return deny('权限或授权范围已变化，原审批作废，请重新核对。');
          if (answer === 'deny' || run.controller.signal.aborted) {
            // S3 (T09): a steer voided this approval, so the refusal must say so. Telling the model the user
            // clicked deny would misattribute the decision and invite it to ask again.
            if (expired) return deny('[PERMISSION_EXPIRED] 审批已过期，本次操作未执行。重新提交时需要新审批。');
            if (voided) return deny('[PERMISSION_VOIDED_BY_STEER] 用户在你等待审批期间发来了新的补充说明，这次审批因此作废，操作没有执行。请按新的补充说明继续，不要重做这次操作。');
            return deny('[PERMISSION_DENIED] 用户拒绝了这次操作。请停止该操作并说明阻塞原因。');
          }
          if (run.operatorGate) await options.waitForOperator?.(run);
          if(stale() || !approvalValid())return deny('审批期间用户目标、操作或文件版本已更新，旧审批作废。');
          const invalidated = target.toolGuard?.(event.toolName, input);
          if (invalidated) return deny(invalidated);
          if (answer === 'allow_always' && allowAlwaysPrefix && (store.getState<number>(grantKey) ?? 0) === grantGeneration) {
            const id = target.conversationId;
            const project = pathKey(target.project());
            const list = sessionGrants(id);
            const scopedCommand = argumentIndependentGrants.has(allowAlwaysPrefix.toLowerCase()) ? null : command;
            if (!list.some(grant => grant.project === project && grant.tool === shellName && grant.prefix === allowAlwaysPrefix && grant.command === scopedCommand)) {
              store.setState(`chat:scoped-grants:${id}`, [...list, { project, tool: shellName, prefix: allowAlwaysPrefix, command: scopedCommand }]);
              store.setState(`chat:allowlist:${id}`, [...new Set([...list.map(grant => grant.prefix), allowAlwaysPrefix])]);
            }
          }
        }
        // A3: merging into a protected branch and rewriting published history are never authorized by ordinary
        // approval, by a permission mode, by the allowlist or by a session grant. This sits after the ask branch and
        // before any execution, so it covers every path that reaches here: a granted approval, full/all mode, and an
        // allowlisted prefix alike. Only a one-time human token bound to this command and this HEAD opens it.
        if (isShell || backgroundStart) {
          const guarded = mergeGuardForToolCall({ command, project: target.project(), mode, token: target.mergeToken?.(event.toolCallId) });
          if (guarded) return deny(`[MERGE_GUARD] ${guarded.reason}`);
          // A4: a credential must not reach a commit. The index is read before the command runs, so nothing is
          // staged or committed; an exempted project path is not scanned.
          const staged = scanStagedForCommit(target.project(), command);
          if (staged && staged.files.length) return deny(`[SECRET_SCAN] ${commitRefusal(staged)}`);
        }
        if(!rewritten) {
          const pre = await hook('PreToolUse',{tool:event.toolName,args:input});
          if (pre.blocked) return deny(pre.text);
          if (pre.updatedInput) {
            for(const key of Object.keys(input)) delete input[key];
            Object.assign(input,pre.updatedInput);
            return checkToolCall(event,abort,true);
          }
          if (remoteWriter) return checkToolCall(event,abort,true);
        }
        if(stale() || revoked() || (approvalValid && !approvalValid()))return deny('工具准备期间目标或权限已更新，请重新取证。');
        if (verdict.path && event.toolName === 'read') {
          const version = fileVersion(verdict.path);
          pendingReads.set(event.toolCallId, { path: verdict.path, version, args:structuredClone(input) });
        }
        const missingRead = requireCurrentRead();
        if (missingRead) return missingRead;
        // Only compare the user's authorized replacement or a new file. Reading
        // another path to reconstruct a patch here would expand the tool's access.
        if(run?.automatic&&!remote&&verdict.category==='write'&&verdict.path){
          const old=event.toolName==='edit'?input.oldText??input.oldString??input.old_string:!existingWrite?'':undefined;
          const next=event.toolName==='edit'?input.newText??input.newString??input.new_string:input.content;
          if(typeof old==='string'&&typeof next==='string'){
            const issues=changedHazards(verdict.path,old,next);
            if(issues.length)return deny('改动检查未通过（相对行号）：'+issues.join('，'));
          }
        }
        if (remote && verdict.category === 'write' && verdict.path) {
          writeProofs.set(event.toolCallId, {path:verdict.path,version:remoteVersion,
            authorized:()=>!stale()&&!revoked()&&!!approvalValid?.()});
          return undefined;
        }
        if (remoteWriter && verdict.category === 'write' && verdict.path) {
          writeProofs.set(event.toolCallId, { path: verdict.path, version: fileVersion(verdict.path) });
        }
        if (verdict.category === 'write' && verdict.path && run) {
          try { run.checkpoint.record(verdict.path); } catch (error) { return deny(`无法保存撤销快照：${message(error)}`); }
          target.writes.set(event.toolCallId, verdict.path);
        }
        if ((isShell || backgroundStart) && typeof input.command === 'string') {
          // Allowlisted commands are read-only or test runners; anything else may write and gets an undo snapshot first.
          if (!remote && verdict.reason !== '命令在白名单中' && target.access() === 'edit') {
            const sink = run?.sink;
            sink?.toolStart();
            try {
              if (run) await turnShadow(run);
              await target.beforeShellWrite?.();
            } finally { sink?.toolEnd(); }
          }
          if (run?.controller.signal.aborted || revoked() || (approvalValid && !approvalValid()))
            return deny('操作或授权已变化，命令没有执行。');
          // pi runs the same args object it handed to this hook.
          let command = input.command;
          if (verdict.isolateGitConfig) command = withIsolatedGitConfig(shellName, command);
          if (isShell) {
            if (!remote) command = withShellPrelude(event.toolName, command, target.project());
            if (contain && !oneShot) isolatedCalls.set(event.toolCallId, command);
            if (!target.child && run) preparedShells.set(event.toolCallId, {run, original:input.command, prepared:command});
            if (input.timeout === undefined || input.timeout === null) input.timeout = settings.engine.shellTimeoutSec;
          }
          input.command = command;
        }
        if(stale())return deny('当前操作没有新修订的授权，已取消执行。');
        const dispatch = target.sink()?.get('tool:'+event.toolCallId);
        if (dispatch?.kind==='tool') target.sink()?.upsert({...dispatch,dispatchedAt:now()});
        if (failures) pendingOperations.set(event.toolCallId, operation);
        return undefined;
      }
      pi.on('tool_call', (event,ctx)=>checkToolCall(event,()=>ctx.abort()));
      pi.on('tool_result', async (event) => {
        writeProofs.delete(event.toolCallId);
        preparedShells.delete(event.toolCallId);
        isolatedCalls.delete(event.toolCallId);
        rawResults.set(event.toolCallId,{toolName:event.toolName,isError:event.isError,content:event.content,structuredContent:event.structuredContent});
        const operation = pendingOperations.get(event.toolCallId);
        if (operation !== undefined) {
          pendingOperations.delete(event.toolCallId);
          const failures = target.run()?.unresolvedToolFailures;
          if (event.isError) failures?.set(operation, { name: event.toolName, denied: false });
          else failures?.delete(operation);
        }
        const read = pendingReads.get(event.toolCallId);
        if (read) {
          pendingReads.delete(event.toolCallId);
          if (!event.isError && read.version && (!remoteWriter || fileVersion(read.path) === read.version)) {
            readVersions.set(pathKey(read.path), read.version);
            loop.readSucceeded(read.path,read.args,read.version);
          }
        }
        // A4: an environment file's values never enter the transcript, even when the file already holds a real key.
        // A5: everything a tool returns is data the agent merely read. Reserved tags in it are escaped here, at the
        // single point where external text enters the transcript, so no read file or fetched page can forge a
        // <system>, <memory> or <user_steer> frame. The bytes are otherwise untouched.
        const safeContent = (event.content as Array<{ type: string; text?: string }>).map((part) => (part.type === 'text' && typeof part.text === 'string'
          ? { ...part, text: escapeReservedTags(part.text) } : part));
        if (!event.isError && (event.toolName === 'read') && isEnvFile(String((event as unknown as { input?: { path?: unknown } }).input?.path ?? ''))) {
          const masked = safeContent.map((part) => (part.type === 'text' && typeof part.text === 'string'
            ? { ...part, text: maskEnvValues(part.text) } : part));
          return { content: masked as never[] };
        }
        const info = event as unknown as { toolName?: string; isError?: boolean; input?: Record<string, unknown>; content: Array<{ type: string; text?: string }> };
        const post = await hook('PostToolUse',{tool:info.toolName,args:info.input,result:info.content});
        injection(target.conversationId,'hook','PostToolUse',post.text,target);
        const extra: string[] = post.text ? [escapeReservedTags(post.text)] : [];
        const active=target.run();
        if(active && !target.child) {
          active.consecutiveToolErrors=info.isError ? (active.consecutiveToolErrors ?? 0)+1 : 0;
          if(active.consecutiveToolErrors===limits.consecutiveToolErrorsPromptAt) extra.push('连续两次工具失败。先复现最小失败，核对错误输出和环境，提出可验证的根因，再修改并重跑同一检查。');
        }
        const name = info.toolName ?? '';
        if(active?.automatic && !info.isError && (name==='read'||name==='write')){
          const content=name==='write'?String(info.input?.content??''):safeContent.map(p=>p.text??'').join('\n');
          const hint=sourceLens(String(info.input?.path??''),content,Number(info.input?.offset??1),name==='write');
          if(hint)extra.push(escapeReservedTags(hint));
        }
        if (!target.child && (name === 'powershell' || name === 'bash')) {
          const run = target.run();
          if (run) await refreshShellChanges(run);
        }
        if ((name === 'powershell' || name === 'bash') && info.isError) {
          const text = info.content.map((part) => (part.type === 'text' ? part.text ?? '' : '')).join('\n');
          const hit = /Command timed out after (\d+(?:\.\d+)?) seconds/.exec(text);
          if (hit) {
            extra.push(`【命令超时】这条命令运行超过 ${hit[1]} 秒，已结束它和它启动的进程；本轮继续，上面是超时前的输出。`
              + '需要更久就传更大的 timeout（秒）；dev server、watch 这类不会退出的命令改用 background_shell。'
              + `(Command timed out after ${hit[1]} s; only this command was stopped.)`);
          }
        }
        if ((name === 'read' || name === 'edit' || name === 'write') && !info.isError && typeof info.input?.path === 'string') {
          const nested = nestedRules(target, info.input.path);
          if (nested) extra.push(nested);
        }
        // The escaped text is what the model sees; anything appended by this hook is escaped too.
        return { content: [...safeContent, ...(extra.length ? [{ type: 'text' as const, text: `\n\n${extra.join('\n\n')}` }] : [])] as never[] };
      });
    };
  }
  return Object.assign(toolHooks, {resetBreaker, beginUserTurn:(id:string)=>breakerFor(id).beginUserTurn()});
}

/** The text a write or edit tool would put on disk, or null when the call carries no content. */
function writeContent(tool: string, args: Record<string, unknown>): string | null {
  if (tool === 'write' && typeof args.content === 'string') return args.content;
  if (tool === 'edit') {
    const parts = [args.newString, args.new_string, args.content].filter((part): part is string => typeof part === 'string');
    return parts.length ? parts.join('\n') : null;
  }
  return null;
}

function approvalDetails(tool: string, args: Record<string, unknown>, path: string | undefined): string {
  if (tool === 'knowledge_search') return `检索词：${redact(String(args.query ?? '')).slice(0, 180)}`;
  if (tool === 'knowledge_read') return `资料：${redact(String(args.documentId ?? ''))} · v${String(args.version ?? '')}`;
  if (tool === 'paper_lookup') return 'Crossref · '+String(args.mode)+' · '+redact(String(args.query??'')).slice(0,180)+(args.year?' · '+String(args.year):'');
  if (tool === 'public_research_search') return `查询词：${redact(String(args.query ?? '')).slice(0, 180)}`;
  if (tool === 'plugin_call') return `${redact(JSON.stringify(args.arguments ?? {})).slice(0, 4000)}`;
  if (tool === 'powershell' || tool === 'bash' || tool === BACKGROUND_TOOL) return `运行命令：${redact(String(args.command ?? '')).slice(0, 500)}`;
  if (tool === 'edit') return `修改文件：${path ?? ''}`;
  if (tool === 'write') return `写入文件：${path ?? ''}`;
  return path ? `${tool}：${path}` : tool;
}

/** The command a background_shell start is judged as: the same command run after changing into its cwd. */
function backgroundDecisionCommand(shell: string, input: Record<string, unknown>): string {
  const command = String(input.command ?? '');
  const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  if (!cwd) return command;
  const quoted = shell === 'powershell' ? `'${cwd.replace(/'/g, "''")}'` : `'${cwd.replace(/'/g, "'\\''")}'`;
  return `cd ${quoted}; ${command}`;
}

function safeImpact(command: string, project: string): ApprovalImpact | undefined {
  try { return destructiveImpact(command, project) ?? undefined; } catch { return undefined; }
}

function impactText(impact: ApprovalImpact | undefined): string {
  if (!impact) return '';
  if (impact.files === null) return '；影响的文件数未知';
  return `；会影响约 ${impact.files}${impact.capped ? '+' : ''} 个文件`;
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
