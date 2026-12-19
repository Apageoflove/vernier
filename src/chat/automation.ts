import { readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalFile } from '../security/policy.ts';
import { pathKey } from '../platform.ts';
import { openLocalAutomationHost, HostError, type AutomationScope, type LocalCheckpoint, type ModelRequest } from '../host/local-automation.ts';
import { checkProjectPath, projectStore } from './projects.ts';
import { isProfileEnabled, listAgentProfiles } from './subagents.ts';
import { findSkill } from './skills.ts';
import { loopbackModelOrigin } from './proxy.ts';
import { readSupervisorPolicy, resolveSupervisorModel } from './supervisor-config.ts';
import { digest, isLocalTrigger, type InputEvent } from '../automation/rules.ts';
import { createLocalTriggers } from './automation-triggers.ts';
import { journalSources } from './journal.ts';
import { indexTransaction } from './journal-source-index.ts';
import { readWhy } from './read-why.ts';
import type { ChatEngine, ChatSettings, ChatStore, Conversation, EventBus, ModelCatalog, Turn } from './types.ts';

// Workbench's loopback bearer identifies the sole operator of this runtime.
export const automationOperator = 'workbench-owner';
const batchSize = 50;

function stableId(domain: string, runId: string) {
  const value = digest(domain, runId);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-8${value.slice(13, 16)}-8${value.slice(17, 20)}-${value.slice(20, 32)}`;
}

export type OverviewContext = { scope?: 'session' | 'project' | 'all'; conversationId?: string; projectId?: string };

type DispatchOptions = {
  engine: Pick<ChatEngine, 'runAutomationText'>;
  models: Pick<ModelCatalog, 'get' | 'listProviders'>;
  settings: () => ChatSettings;
};

export function createWorkbenchAutomation(runtime: string, store: ChatStore, bus: EventBus, dispatch?: DispatchOptions) {
  const changed = () => bus.emit({ type: 'automation_changed', visibility: 'session' });
  const sessionId = (runId: string) => stableId('workbench-automation-session/v1', runId);
  const turnId = (runId: string) => stableId('workbench-automation-turn/v1', runId);

  function record({ runId, rule, event }: LocalCheckpoint, stepKey: string, checkpointDigest: string) {
    const id = sessionId(runId);
    const receipt = `automation:record:${stepKey}`;
    const result = { checkpointDigest, resultDigest: digest('workbench-automation-record/v1', [id, turnId(runId), checkpointDigest]) };
    if (!store.getState(receipt)) {
      const at = new Date().toISOString();
      const title = `自动化 · ${rule.id}`;
      const conversation: Conversation = {
        id, title, project: runtime, origin: `automation:${runId}`, modelId: null, mode: 'chat', permission: 'ask',
        thinking: 'off', pinned: false, archived: false, createdAt: at, updatedAt: at, lastStatus: 'idle', unread: false,
      };
      const turn: Turn = {
        id: turnId(runId), conversationId: id, userText: `${event.type} · ${event.subject}`, attachments: [],
        modelId: null, status: 'done', usage: null, startedAt: at, endedAt: at, undone: false,
        blocks: [{ kind: 'text', id: 'local-record', text: rule.target.prompt ?? `规则目标技能：${rule.target.skill}` }],
      };
      // The normal ChatStore write methods use nested savepoints. The receipt and effect commit together.
      indexTransaction(store.db, () => {
        if ([store.getConversation(id), store.getTurn(turn.id)].some(Boolean)) throw new Error('Automation record identifier already exists');
        store.saveConversation(conversation);
        store.saveTurn(turn);
        store.setState(receipt, result);
      });
    }
    const conversation = store.getConversation(id);
    const turn = store.getTurn(turnId(runId));
    if (conversation && turn) {
      const index = journalSources(runtime, store.db);
      if (!index.byLaunch(turn.id)) bus.emit({ type: 'turn_launched', conversationId: id,
        payload: { turnId: turn.id, triggerKind: 'automation', runId, ruleVersion: rule.version } });
      if (!index.byTurn(turn.id)) bus.emit({ type: 'turn', turn });
    }
    return result;
  }

  function resolve({ rule, event }: LocalCheckpoint): ModelRequest | null {
    if (!dispatch) return null;
    const project = projectStore(store.db).get(rule.target.project);
    const settings = dispatch.settings();
    if (!project || project.path.startsWith('\\')) return null;
    const checked = checkProjectPath(project.path, { protectedRoots: settings.protectedRoots, runtime });
    if (!checked.ok || checked.warning || checked.path.startsWith('\\') || pathKey(checked.path) !== pathKey(project.path)) return null;

    const sourceId = event.attributes.conversationId;
    const indexed = event.source === 'workbench' && event.type === 'conversation.created' && typeof sourceId === 'string'
      ? journalSources(runtime, store.db).byEvent(event.id) : null;
    const local = indexed?.type === 'conversation' && indexed.session_id === sourceId && Date.parse(indexed.ts) === event.occurredAt;
    const wake = event.source === 'automation' && event.type === 'run.completed';
    const origin = local ? store.getConversation(indexed.session_id) : wake ? store.getConversation(sessionId(event.id)) : null;
    const expectedOrigin = wake ? `automation:${event.id}` : 'user';
    const localSource = isLocalTrigger(event.source, event.type) ? event.attributes.projectId === project.id : false;
    if (!localSource) {
      if (!origin || origin.origin !== expectedOrigin || pathKey(origin.project) !== pathKey(checked.path)) return null;
    }

    const role = listAgentProfiles(runtime, checked.path).find(profile => profile.name === rule.target.role);
    if (!role || !isProfileEnabled(role, settings) || (role.group && role.role !== 'lead')) return null;
    const roleRoot = role.source === 'project' ? checked.path : role.source === 'user' ? runtime : dirname(role.path);
    const rolePath = canonicalFile(roleRoot, role.path);
    const skill = rule.target.skill ? findSkill(runtime, rule.target.skill, { externalRoots: [] }) : null;
    if (rule.target.skill && !skill) return null;
    const skillPath = skill ? canonicalFile(skill.source === 'runtime' ? runtime : dirname(skill.dir), skill.path) : null;
    if (skillPath && statSync(skillPath).size > 32_768) return null;
    const skillText = skillPath ? readFileSync(skillPath, 'utf8') : '';
    if (Buffer.byteLength(skillText) > 32_768 || Buffer.byteLength(role.systemPrompt) > 32_768) return null;

    const modelId = resolveSupervisorModel(readSupervisorPolicy(store).policy, rule.target.tier, '');
    const model = modelId && dispatch.models.get(modelId);
    if (!model || model.id !== modelId) return null;
    const provider = model.source === 'custom' ? dispatch.models.listProviders().find(item => item.id === model.providerId && item.enabled) : null;
    if (!provider || provider.apiKey || Object.keys(provider.headers).length) return null;
    const modelOrigin = loopbackModelOrigin(provider.baseUrl);
    if (!modelOrigin) return null;
    const routeDigest = digest('workbench-automation-model-route/v1', [
      origin?.id ?? event.id, origin?.origin ?? event.source, role.source, rolePath, skill?.source ?? null, skillPath, model.source, model.providerId, model.api,
      provider.baseUrl, model.contextWindow, model.maxOutputTokens,
    ]);
    return { project: checked.path, modelId: model.id, origin: modelOrigin, routeDigest,
      text: rule.target.prompt ?? `Follow the approved skill ${skill!.name} and return a text response.`,
      systemPrompt: [role.systemPrompt, skillText, 'Return a text response. No tools or workspace files are available.'].filter(Boolean).join('\n\n') };
  }

  async function runModel(checkpoint: LocalCheckpoint, request: ModelRequest, checkpointDigest: string, signal: AbortSignal) {
    const { runId, rule } = checkpoint;
    const id = sessionId(runId);
    const turn = turnId(runId);
    signal.throwIfAborted();
    if (!dispatch || store.getConversation(id) || store.getTurn(turn)) return null;
    const at = new Date().toISOString();
    store.saveConversation({ id, title: `自动化 · ${rule.id}`, project: request.project, origin: `automation:${runId}`,
      modelId: request.modelId, mode: 'chat', permission: 'ask', thinking: 'off', pinned: false, archived: false,
      createdAt: at, updatedAt: at, lastStatus: 'idle', unread: false });
    const result = await dispatch.engine.runAutomationText(id, {
      turnId: turn, text: request.text, modelId: request.modelId, systemPrompt: request.systemPrompt, signal, tier: rule.target.tier,
      modelOrigin: request.origin,
      validateRoute: () => {
        const current = resolve(checkpoint);
        return current !== null && current.routeDigest === request.routeDigest && current.modelId === request.modelId
          && current.text === request.text && current.systemPrompt === request.systemPrompt;
      },
      launch: { triggerKind: 'automation', runId, ruleVersion: rule.version },
    });
    if (result.turn.status !== 'done' || result.turn.id !== turn || result.turn.conversationId !== id || result.turn.modelId !== request.modelId) return null;
    return { checkpointDigest, resultDigest: digest('workbench-automation-model-result/v1', [id, turn, checkpointDigest, result.text]) };
  }

  function usage(runId: string) {
    const usage = store.getTurn(turnId(runId))?.usage;
    return { tokens: usage?.totalTokens ?? null,
      cost: usage?.costUSD == null ? null : { amount: usage.costUSD, currency: 'USD' } };
  }

  const projects = projectStore(store.db);
  const hasWorktrees = store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'worktrees' AND type = 'table'");
  let worktreeBySession: ReturnType<typeof store.db.prepare> | undefined;
  function conversationProject(conversation: Conversation) {
    if (!worktreeBySession && hasWorktrees.get()) {
      worktreeBySession = store.db.prepare('SELECT path, repoRoot FROM worktrees WHERE conversationId = ?');
    }
    const worktree = worktreeBySession?.all(conversation.id)
      .find(row => pathKey(String(row.path)) === pathKey(conversation.project));
    return projects.byPath(worktree ? String(worktree.repoRoot) : conversation.project);
  }

  function eventLocation(event: InputEvent) {
    const unlinked = { projectId: null, sourceSessionId: null, sourceConversationId: null, sourceTurnId: null };
    if (event.source === 'workbench' && event.type === 'conversation.created') {
      const indexed = journalSources(runtime, store.db).byEvent(event.id);
      if (indexed?.type === 'conversation' && indexed.session_id === event.attributes.conversationId
        && Date.parse(indexed.ts) === event.occurredAt) {
        const source = store.getConversation(indexed.session_id);
        if (source) return { ...unlinked, projectId: conversationProject(source)?.id ?? null,
          sourceSessionId: source.id, sourceConversationId: source.id };
      }
    }
    const projectId = event.attributes.projectId;
    if (isLocalTrigger(event.source, event.type) && typeof projectId === 'string' && projects.get(projectId)) {
      return { ...unlinked, projectId };
    }
    return unlinked;
  }

  const host = openLocalAutomationHost(runtime, {
    ...(dispatch ? { model: { resolve, run: runModel, usage } } : {}),
    approver: automationOperator, authorize: actor => actor === automationOperator, record, sessionId,
    conversationId: id => store.getConversation(id)?.id ?? null,
    resultTurnId: runId => {
      const turn = store.getTurn(turnId(runId));
      return turn?.conversationId === sessionId(runId) && !turn.hidden ? turn.id : null;
    },
    eventLocation, knownProject: id => projects.get(id) !== null,
  });

  function ingestSources() {
    const rows = journalSources(runtime, store.db).automationAfter(host.sourceCursor(), batchSize);
    let added = false;
    for (const row of rows) {
      const admitted = host.ingest({ id: row.event_id, source: 'workbench', type: 'conversation.created', subject: 'local-workspace',
        occurredAt: Date.parse(row.ts), hop: 0, attributes: { conversationId: row.session_id } });
      if (!admitted.replayed) added = true;
      host.advanceSource(row.seq);
    }
    if (added) changed();
    return rows.length;
  }

  function pump() {
    try { ingestSources(); }
    finally { advanceRuns(); }
  }

  function advanceRuns() {
    host.tick();
    const pending = host.readOutbox();
    if (!pending.length) return;
    for (const event of pending) {
      if (event.type === 'run.completed') host.ingestCompletion(event.runId, event.at);
    }
    const consumer = 'automation:outbox-seq';
    const latest = pending.at(-1)!.seq;
    if (latest > (store.getState<number>(consumer) ?? 0)) {
      // Commit the consumer watermark before acknowledging the producer. Reconnecting SSE clients read the current snapshot.
      store.setState(consumer, latest);
      changed();
    }
    for (const event of pending) host.ackOutbox(event.seq, event.eventKey);
  }

  const triggers = createLocalTriggers({ runtime, store,
    rules: host.currentRules,
    protectedRoots: () => dispatch?.settings().protectedRoots ?? [],
    emit(event) { if (!host.ingest(event).replayed) changed(); },
  });
  let triggerFault = false;
  const triggerTimer = setInterval(() => {
    void triggers.poll().then(() => { triggerFault = false; }, error => {
      if (!triggerFault) console.warn('本机触发器读取规则失败', error instanceof Error ? error.name : 'unknown error');
      triggerFault = true;
    });
  }, 2000);
  triggerTimer.unref();
  let loggedError = false;
  const timer = setInterval(() => {
    try { pump(); loggedError = false; }
    catch (error) {
      if (!loggedError) console.error('Local Workbench automation tick failed', error instanceof Error ? error.name : 'unknown error');
      loggedError = true;
    }
  }, 250);
  timer.unref();
  function automationRun(conversation: Conversation) {
    const runId = /^automation:([a-f0-9]{64})$/.exec(conversation.origin)?.[1];
    return runId && sessionId(runId) === conversation.id ? runId : null;
  }

  function projectFor(actor: string, conversation: Conversation) {
    const runId = automationRun(conversation);
    const projectId = runId ? host.projectForRun(actor, runId) : null;
    return (projectId ? projects.get(projectId) : null) ?? conversationProject(conversation);
  }

  function scopeFor(actor: string, context: OverviewContext) {
    if (actor !== automationOperator) throw new HostError(403, 'Automation access denied');
    const anchor = context.conversationId ? store.getConversation(context.conversationId) : null;
    const project = anchor ? projectFor(actor, anchor) : !context.conversationId && context.projectId
      ? projects.get(context.projectId) : null;
    const scope: AutomationScope = context.scope === 'session' ? { kind: 'session', id: anchor?.id ?? null }
      : context.scope === 'project' ? { kind: 'project', id: project?.id ?? null } : { kind: 'all' };
    return { scope, anchor, project };
  }

  function overview(actor: string, context: OverviewContext = {}) {
    const { scope, anchor, project } = scopeFor(actor, context);
    const snapshot = host.overview(actor, scope);
    const conversations = scope.kind === 'session' ? anchor ? [anchor] : []
      : scope.kind === 'all' || scope.id ? store.listConversations() : [];
    const scoped = new Map(conversations.flatMap(conversation => {
      const linked = projectFor(actor, conversation);
      if (scope.kind === 'project' && linked?.id !== scope.id) return [];
      const runId = automationRun(conversation);
      return [[conversation.id, { conversation, projectId: linked?.id ?? null, generated: runId ? turnId(runId) : null }]] as const;
    }));
    const sources = JSON.stringify([...scoped].map(([id, { generated }]) => ({ id, generated })));
    const turnRows = `FROM turns t JOIN json_each(?) s ON t.conversation_id = json_extract(s.value, '$.id')`;
    const visible = `t.id IS NOT json_extract(s.value, '$.generated')
      AND COALESCE(json_extract(t.json, '$.hidden'), 0) = 0`;
    const turns = store.db.prepare(`SELECT t.json ${turnRows} WHERE ${visible}
      ORDER BY COALESCE(json_extract(t.json, '$.endedAt'), t.started_at) DESC, t.id LIMIT ?`)
      .all(sources, batchSize).map(row => {
        const turn = JSON.parse(String(row.json)) as Turn;
        const { conversation, projectId } = scoped.get(turn.conversationId)!;
        // A running turn is waiting on the operator while an approval is pending or a question (C2) is open.
        const waiting = turn.status === 'running' && turn.blocks.some(block =>
          (block.kind === 'approval' && block.decision === 'pending') || (block.kind === 'question' && block.answer === undefined));
        const startedAt = Date.parse(turn.startedAt);
        const updatedAt = Date.parse(turn.endedAt ?? turn.startedAt);
        return { kind: 'chat' as const, id: turn.id, turnId: turn.id, conversationId: turn.conversationId,
          projectId, title: conversation.title, origin: conversation.origin,
          ...(turn.status==='aborted'&&turn.blocks.some(b=>b.id.startsWith('hook:loop:'))?{paused:true}:{}),
          state: waiting ? 'waiting' : turn.status === 'done' ? 'completed' : turn.status === 'error' ? 'failed' : turn.status,
          updatedAt, modelId: turn.modelId, elapsedMs: Math.max(0, (turn.endedAt ? updatedAt : snapshot.asOf) - startedAt),
          tokens: turn.usage?.totalTokens ?? null, cost: turn.usage?.costUSD == null ? null : { amount: turn.usage.costUSD, currency: 'USD' },
          agents: turn.blocks.flatMap(block => block.kind === 'subagent' ? [{ id: block.agentId, role: block.agentType,
            status: block.status, verdict: block.verdict }] : []),
          verification: turn.verification?.state ?? null };
      });
    const chatApprovals = store.db.prepare(`SELECT t.id, t.conversation_id, t.started_at, b.value AS block
      ${turnRows} JOIN json_each(t.json, '$.blocks') b
      WHERE ${visible} AND json_extract(t.json, '$.status') = 'running'
        AND json_extract(b.value, '$.kind') = 'approval' AND json_extract(b.value, '$.decision') = 'pending'
      ORDER BY t.started_at DESC, t.id, b.key LIMIT ?`)
      .all(sources, batchSize).map(row => {
        const block = JSON.parse(String(row.block)) as Extract<Turn['blocks'][number], { kind: 'approval' }>;
        return { id: block.approvalId, action: block.toolName, summary: block.summary, turnId: String(row.id),
          conversationId: String(row.conversation_id), createdAt: Date.parse(String(row.started_at)) };
      });
    const runs = [...snapshot.runs.map(run => ({ ...run, kind: 'automation' as const })), ...turns]
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).slice(0, batchSize);
    return { ...snapshot, runs, chatApprovals, scope: { kind: scope.kind, conversationId: anchor?.id ?? null,
      projectId: project?.id ?? null, label: scope.kind === 'session' ? anchor?.title ?? null : scope.kind === 'project' ? project?.name ?? null : null } };
  }

  return {
    overview,
    dryRun(actor: string, request: Parameters<typeof host.dryRun>[1]) {
      if (ingestSources() === batchSize) throw new HostError(409, 'Event catch-up is in progress. Retry the preview shortly');
      return host.dryRun(actor, request);
    },
    save(actor: string, id: string, request: Parameters<typeof host.save>[2]) {
      // Cut over rules only after previously committed source events have used the current rule set.
      if (ingestSources() === batchSize) throw new HostError(409, 'Event catch-up is in progress. Retry the save shortly');
      const result = host.save(actor, id, request);
      changed();
      return result;
    },
    decide: host.decide,
    why(actor: string, runId: string, context: OverviewContext = {}) {
      const run = host.why(actor, runId, scopeFor(actor, context).scope);
      const evidence = run.conversationId ? readWhy(runtime, turnId(runId), run.conversationId) : null;
      return { ...run, evidence };
    },
    close() { clearInterval(timer); clearInterval(triggerTimer); triggers.close(); host.close(); },
  };
}