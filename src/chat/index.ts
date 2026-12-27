import { readWhy } from './read-why.ts';
import { nativeToolsExtension } from './native-tools.ts';
import { createWorkbenchAutomation } from './automation.ts';
import { checkpointStorage } from './checkpoint-storage.ts';
import { createSupervisor } from './supervisor.ts';
import { readSupervisorPolicy, replaceSupervisorPolicy } from './supervisor-config.ts';
import { projectLanguageSettings } from './project-language-settings.ts';
import { benchmarkIteration } from './benchmark-iteration.ts';
import { skillSettings } from './skill-settings.ts';
/** Assemble the chat-first engine, its extensions, scheduler and bot for one runtime directory. */
import { createEventBus, openChatStore, loadSettings } from './store.ts';
import { createPlugins } from '../plugins/market.ts';
import { createChatEngine } from './engine.ts';
import { sshProjectBinding } from '../execution/ssh-project.ts';
import { createModelCatalog, type CreateModelCatalogOptions } from './models.ts';
import type { DirectKey, DirectPermit } from './direct-route.ts';
import type { DispatchGrant, DispatchHealth } from './request-dispatch.ts';
import type { Admission } from './adaptive-capacity.ts';
import { changeEntry, memoryEntries, memoryExtension, migrateLegacyMemory, readMemoryDraft, undoMemory, writeMemoryDraft } from './memory.ts';
import { applyImport, scanImportSources } from './memory-import.ts';
import { restorePublicPreferenceReview } from './memory-files.ts';
import { memoryProposals, memoryProposalExtension } from './memory-proposals.ts';
import { learningRuns } from './learning.ts';
import { usageLedger } from './usage.ts';
import type { LearningService } from './learning-http.ts';
import { createLearningReplay } from './learning-replay.ts';
import { acquireRuntimeLock } from './runtime-lock.ts';
import { skillsExtension, listSkills } from './skills.ts';
import { searchExtension } from './search.ts';
import { researchTools } from './paper-research.ts';
import { publicResearchExtension } from './public-research.ts';
import { researchService } from './research-service.ts';
import { createKnowledgeIntegration } from './rag-integration.ts';
import { holdUnverifiedReviews, reviewExtension } from './review.ts';
import { listAgentCatalog, subagentExtension } from './subagents.ts';
import { disciplineExtension } from './discipline.ts';
import { createCronScheduler, cronTool } from './cron.ts';
import { createBot } from './bot/index.ts';
import { createPairingCore } from './bot/pairing.ts';
import { createExtensionHost } from '../runtime/extension-host.ts';
import { observationSink } from './observation-sink.ts';
import { createBunny } from './bunny.ts';
import { PROVIDER_TEMPLATES } from './provider-templates.ts';
import { createProjectsService, projectStore } from './projects.ts';
import { createMissionControl } from './mission-control.ts';
import { createWorkItemsHttp } from './work-items-http.ts';
import { createWorkItems } from './work-items.ts';
import { assembleWorkItemChecks } from './work-item-check-host.ts';
import { remoteDevices } from './remote-devices.ts';
import { createWorktrees } from './worktrees.ts';
import { installFetchRouter } from './proxy.ts';
import { applyMediaEnv, discoverMediaTools } from './media-tools.ts';
import { createVideoMedia } from './video-media.ts';
import { videoLessons } from './video-lessons.ts';
import { createVideoService, mediaProjectsRoot, videoSuite } from './video.ts';
import { createMausRooms, mausRoomExtension } from './maus-rooms.ts';
import { assistantExtension, assistantHome, createAssistantService } from './assistant.ts';
import { createDigestService } from './assistant-digest.ts';
import { createInsights } from './insights/index.ts';
import { createSettingsResources } from './settings-resources.ts';
import { isolatedDesktop } from './isolated.ts';
import { desktopGrant, endpointGate, hostGrant, readDesktopGrant } from './host-boundary.ts';
import type { ChatExtension, ChatStore, ChatEngine, Turn } from './types.ts';

/** Build every chat service; the returned object is the context the HTTP layer expects. */
export async function createChatStack(runtime: string, runBuild?: string, observeRoute?: ShadowObserver, routing?:DirectHost) {
  const lock = acquireRuntimeLock(runtime, { exclusive: true });
  let store: ChatStore | undefined;
  const startup:{rollback?:()=>void}={};
  try {
    store = openChatStore(runtime);
    return await buildStack(runtime, lock.release, store, startup, runBuild, observeRoute, routing);
  } catch (error) {
    try { startup.rollback?.(); } finally {
      try { store?.db.close(); } finally { lock.release(); }
    }
    throw error;
  }
}

/** Host-only configuration. A saved provider never grants consent to automatic cross-provider use. */
export type DirectHost={
  directOnly:boolean;
  order?:readonly string[];
  /** Explicit consent for fresh catalog reads. Shadow observation by itself never opts in. */
  refreshImports?:boolean;
  attestation?:CreateModelCatalogOptions['attestation'];
  configure?:(keys:readonly DirectKey[])=>
    |{mode:'shadow';offers:readonly DirectPermit[];health?:Pick<DispatchHealth['gate'],'available'>}
    |{mode:'primary';health:DispatchHealth;admission?:Admission;
      approval:{conversationId:string;project:string;digest:string;grant:DispatchGrant}};
};

type ShadowObserver = import('./adaptive-host.ts').AdaptiveHost['observe'];
async function buildStack(runtime: string, releaseLock: () => void, store: ChatStore, startup:{rollback?:()=>void}, runBuild?: string, observeRoute?: ShadowObserver, routing?:DirectHost) {
  const bus = createEventBus({ runtime, db: store.db, origin: id => store.getConversation(id)?.origin });
  await holdUnverifiedReviews(runtime,store);
  await migrateLegacyMemory(runtime, id => store.getConversation(id));
  if (!store.getState('memory:public-preference-review:v1')) {
    await restorePublicPreferenceReview(runtime);
    store.setState('memory:public-preference-review:v1', true);
  }
  const settings = loadSettings(runtime, bus);
  const gate = endpointGate();
  const previous=gate.offline?undefined:readDesktopGrant();
  const initial=previous??hostGrant();
  const order=[...(routing?.order??[])];
  const models = createModelCatalog({ runtime, bus, gate, directOnly:routing?.directOnly,
    checkedMagpie:process.env.HARNESS_DESKTOP==='1' && !routing?.directOnly,
    attestation:routing?.attestation,
    ...(order.length>1?{relayPolicy:JSON.stringify({version:1,order})}:{}) });
  // pi's provider clients call the global fetch, so custom-provider chat requests follow the proxy setting too.
  const uninstallProxy = installFetchRouter((url) => models.tools.proxyFor(url),
    gate.offline && process.env.HARNESS_DESKTOP==='1' ? ()=>gate('plugin') : undefined);
  startup.rollback=()=>{try{models.stop();}finally{uninstallProxy();}};
  if(routing?.refreshImports&&!gate.offline)await models.prepareDirect(order);
  const keys=order.flatMap(id=>models.directKey?.(id)??[]);
  const plan=routing?.configure?.(structuredClone(keys));
  if(routing?.configure&&(!plan||!['primary','shadow'].includes(plan.mode)))throw Error('直连策略无效');
  if(plan?.mode==='primary'&&(gate.offline||initial.requestGrant||!plan.health?.gate||
      !plan.approval.grant.terms.some(t=>t.direct)||
      plan.approval.grant.terms.some(t=>t.direct?!keys.some(key=>key.id===t.direct!.id):
        routing?.directOnly||t.provider!=='magpie'||!order.includes(t.id))))
    throw Error('直连配置与目录、离线状态或已有授权不符');
  const authority=plan?.mode==='primary'?desktopGrant(JSON.stringify(plan.approval)):previous;
  const grant=authority??initial;
  const strategy=plan?.mode==='primary'?
    {adaptive:{mode:'primary' as const,observe:observeRoute},health:plan.health,admission:plan.admission,
      turnPolicy:{mode:'primary-only' as const,order}}:
    observeRoute?{adaptive:{mode:'shadow' as const,observe:observeRoute,
      ...(plan?.mode==='shadow'?{shadowDirect:structuredClone(plan.offers),shadowHealth:plan.health}:{})}}:{};
  const isolated=isolatedDesktop(runtime,store,bus,gate);
  // The scheduler needs the engine and the engine's tool list needs the scheduler, so the cron tool binds late.
  let scheduler: ReturnType<typeof createCronScheduler> | null = null;
  const cronExtension: ChatExtension = {
    name: 'cron',
    // Automated conversations must not schedule further automated work.
    tools: (ctx) => (scheduler && settings.get().cron.enabled && !/^(bot|cron|automation):/.test(ctx.conversation.origin)
      ? [cronTool(scheduler, { project: ctx.conversation.project, modelId: ctx.conversation.modelId ?? undefined, timeZone: 'Asia/Shanghai', isReadTurn: () => ctx.access() === 'read' })]
      : []),
  };
  const review = reviewExtension();
  // Shells started by agents inherit these cache variables, so media tools never fill the system drive.
  const mediaTools = discoverMediaTools();
  applyMediaEnv(mediaTools);
  const plugins = createPlugins(runtime);
  const videoMedia = createVideoMedia(plugins);
  const video = videoSuite({ getSettings: () => settings.get(), media: () => mediaTools, providers: videoMedia.providers, mediaChannel: videoMedia });
  let worktrees: ReturnType<typeof createWorktrees>;
  const research = researchService(store, () => worktrees, id => engine.extensionContext?.(id) ?? null,
    (id, work) => engine.runResearchAdvance!(id, work));
  const knowledge = createKnowledgeIntegration(runtime, store);
  const publicSearch = publicResearchExtension(runtime);
  const supervisor = createSupervisor({ store, bus, runtime, memoryEnabled: () => settings.get().learning.memory,
    busy: id => engine.isBusy?.(id) ?? false, workspace: input => worktrees.createManagedChild(input),
    retryContext: (id, turnId) => engine.extensionContext?.(id, turnId),
    workspaceDiff: (id, paths) => worktrees.managedDiff(id, paths) });
  supervisor.recoverAbandonedRuns();
  const extensions: ChatExtension[] = [memoryExtension(), memoryProposalExtension(settings.get), skillsExtension(), searchExtension(), publicSearch, researchTools(), knowledge.extension, review, subagentExtension({
    contextTools: (ctx, profile) => [...knowledge.childTools(ctx), ...(['deep-researcher', 'researcher'].includes(profile.name) ? publicSearch.tools?.(ctx) ?? [] : [])],
    createWriterWorkspace: (...args) => worktrees.createChild(...args), getSettings: () => settings.get(), groups: { video: video.group } }), video.extension, cronExtension, disciplineExtension()];
  extensions.push(isolated.extension, plugins.extension, supervisor.extension, nativeToolsExtension(), research.extension, benchmarkIteration());
  extensions.push(mausRoomExtension, assistantExtension({ store, settings: () => settings.get(), scheduler: () => scheduler }));
  // Both HTTP and the ledger must verify receipts against the same live host policy.
  const protectedRoots = () => settings.get().protectedRoots;
  const projects = createProjectsService({ store, runtime, protectedRoots });
  const canAccessItemProject: Parameters<typeof assembleWorkItemChecks>[2] = project => projects.check(project.path).ok;
  const checks = assembleWorkItemChecks(runtime, store, canAccessItemProject);
  const { readSpecEvidence } = createWorkItems({ db: store.db, canAccessProject: canAccessItemProject, readCheckRun: checks.readCheckRun });
  const engine = createChatEngine({ ...strategy, desktopShell: true, interactiveShellApproval: true, runtime, store, bus, models, runBuild, settings: () => settings.get(), extensions, readSpecEvidence, ...grant, checkGrant:authority?.guard, gate, intentPolicy:'versioned',
    executionBackend: sshProjectBinding(),
    memoryAdapter:knowledge.memoryAdapter, selectKnowledgeLibraries: knowledge.selectLibraries });
  worktrees = createWorktrees(store.db, engine, runtime, () => settings.get().protectedRoots);
  // F4: one pairing core for the whole stack. A code issued from the Workbench's remote-device page pairs an
  // IM chat too (`/pair <code>`), so the operator carries one five-minute code to whichever surface is at hand.
  const pairing = createPairingCore();
  const bot = createBot({ engine, store, bus, settings, pairing });
  // F4: the IM gateway's bus subscription is owned by the F1 ExtensionHost, so it is released on disposal
  // rather than left as an anonymous listener on the bus.
  const host = createExtensionHost({ bus });
  const observation = observationSink(bus);
  host.register(observation.definition);
  host.register({id:'isolated-plugins',kind:'execution',start(ctx){ctx.registerDisposable(isolated.close);}});
  host.register(bot.gateway().definition());
  scheduler = createCronScheduler({ engine, store, bus, settings: () => settings.get(), deliver: async (text: string) => { await bot.broadcast(text); } });
  const digest = createDigestService({ store, engine, bus, settings: () => settings.get(), home: () => assistantHome(runtime), broadcast: (text) => bot.broadcast(text) });
  const storage = checkpointStorage(runtime, store, bus, engine.isBusy);
  if(!runBuild)storage.sweep();
  const registeredProjects = projectStore(store.db);
  const missionControl = createMissionControl({
    store, bus, engine,
    latestPlugin:isolated.latest,
    projectIdFor: conversation => registeredProjects.byPath(conversation.project)?.id ?? null,
    botSettings: () => settings.get().bot,
  });
  bot.gateway().attachMissionControl(missionControl);
  const bunny = createBunny({store,engine,bus,canAccessProject:canAccessItemProject});
  bot.attachBunny(bunny);
  const workItems = createWorkItemsHttp({ store, canAccessProject: canAccessItemProject,
    ...checks });
  const language = projectLanguageSettings(runtime, store, protectedRoots);
  const skills = skillSettings(runtime, store, protectedRoots);
  const automation = createWorkbenchAutomation(runtime, store, bus, { engine, models, settings: settings.get });
  const insights = createInsights({ runtime, store, bus, models, settings: () => settings.get(), engine, skills: () => listSkills(runtime) });
  insights.sections.observer = {get:observation.snapshot};
  if (!gate.offline) {
    models.start();
    if(!runBuild){scheduler.start();insights.start();}
  }
  await host.start();
  const background=()=>{
    if(runBuild)storage.sweep();
    if(!gate.offline){
      if(runBuild){scheduler?.start();insights.start();}
      bot.start();
      digest.start();
    }
  };
  // Online model discovery and permission enforcement remain active at admission.
  const warmup=runBuild?setTimeout(background,1500):undefined;
  if(!warmup)background();
  warmup?.unref();
  const hostedLearning = hostLearningReplay({runtime,store,bus,projects},
    learningService(runtime,store,engine,()=>settings.get().learning.review,review));
  const retention = setInterval(storage.sweep, 60 * 60_000);
  retention.unref();
  return {
    engine, models, settings, bus, store, storage, cron: scheduler, bot, plugins, videoMedia, supervisor, automation, insights, research: research.options, knowledge: knowledge.handle,
    why: (conversationId: string, turnId: string) => readWhy(runtime, turnId, conversationId),
    supervisorPolicy: { read: () => readSupervisorPolicy(store), replace: (revision: number, value: unknown) => replaceSupervisorPolicy(store, revision, value) },
    memory: { read: () => readMemoryDraft(runtime), write: (patch: Parameters<typeof writeMemoryDraft>[1]) => writeMemoryDraft(runtime, patch) },
    skillSettings: (path:string, body:Record<string,unknown>) => path.startsWith('hooks/lsp/') ? language.handle(path, body) : skills(path, body),
    skills: { list: () => listSkills(runtime) },
    memoryProposals: memoryProposals(runtime, store, settings.get),
    learning: hostedLearning.learning,
    providerTemplates: () => PROVIDER_TEMPLATES,
    providerTools: models.tools,
    projects, workItems, missionControl, bunny, isolated, dispatchApproval:authority?.summary, settingsResource:createSettingsResources(store,settings),
    worktrees, remote: remoteDevices(engine, Date.now, id => !store.getConversation(id)?.origin?.startsWith('automation:'), pairing),
    agents: () => listAgentCatalog(runtime, settings.get()),
    videoLessons: videoLessons(runtime, store, () => mediaProjectsRoot(settings.get())),
    video: createVideoService({ store, engine, settings: () => settings.get() }),
    mausRooms: createMausRooms(store, engine, () => assistantHome(runtime)),
    assistant: createAssistantService({ engine, store, settings, runtime, digest, scheduler }),
    usage: {
      details(id:string) {
        if (!store.getConversation(id)) throw Object.assign(new Error('找不到这个对话'),{status:404});
        const ledger=usageLedger(store.db,bus);
        const steps=ledger.steps(id);
        // Only the explicit disclosure loads request data. Never send turn text or tool arguments here.
        const timings=store.db.prepare("SELECT id,json_extract(json,'$.timing') AS timing FROM turns WHERE conversation_id=?").all(id)
          .map(row=>({turnId:row.id,timing:typeof row.timing==='string'?JSON.parse(row.timing):null}));
        return {conversationId:id,steps,timings};
      },
      summary(id: string) {
        const conversation = store.getConversation(id);
        if (!conversation) throw Object.assign(new Error('找不到这个对话'), { status: 404 });
        return usageLedger(store.db, bus).summary(id, conversation.modelId ? models.get(conversation.modelId) : null);
      },
    },
    async close() {
      clearTimeout(warmup);
      clearInterval(retention);
      const failures: unknown[] = [];
      const stops = [hostedLearning.close, () => insights.close(), () => automation.close(), () => language.close(), () => digest.stop(), () => bot.stop(), () => scheduler?.stop(),
        () => host.dispose(), () => bunny.close(), () => missionControl.close(),
        () => models.stop(), () => plugins.close(), uninstallProxy, () => supervisor.close(), () => engine.close(), () => knowledge.service.close()];
      try {
        for (const stop of stops) {
          try { await stop(); } catch (error) { failures.push(error); }
        }
      } finally { releaseLock(); }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, '关闭聊天服务时出现多个错误');
    },
  };
}

function lastText(turn: Turn): string {
  for (let i = turn.blocks.length - 1; i >= 0; i--) { const b = turn.blocks[i]!; if (b.kind === 'text' && b.text.trim()) return b.text; }
  return '';
}

/** Attach replay to the authenticated learning surface and retain its shutdown hook outside HTTP. */
export function hostLearningReplay(host:Parameters<typeof createLearningReplay>[0], service:LearningService) {
  const {localSend,replay,close} = createLearningReplay(host);
  return {learning:{...service,localSend,replay},close};
}

/** Memory entry editing, undo, run log, manual review and import for the learning page. */
function learningService(runtime: string, store: ChatStore, engine: ChatEngine, reviewEnabled: () => boolean, review: ReturnType<typeof reviewExtension>): LearningService {
  const notFound = (message: string) => Object.assign(new Error(message), { status: 404 });
  return {
    entries: () => memoryEntries(runtime),
    change: (target, change) => changeEntry(runtime, target, change, { meta: { source: 'user' } }),
    undo: (target) => undoMemory(runtime, target),
    reviewTokens7d: () => usageLedger(store.db).periodTokens(new Date(Date.now() - 7 * 86400_000), 'review'),
    runs: (limit) => learningRuns(store.db).list(limit),
    importScan: roots => scanImportSources(roots),
    importApply: (items) => applyImport(runtime, items),
    reviewEnabled,
    async reviewNow(conversationId) {
      const conversation = conversationId ? store.getConversation(conversationId) : store.listConversations().find((c) => (c.origin ?? 'user') === 'user') ?? null;
      if (!conversation) throw notFound(conversationId ? '找不到这个对话' : '还没有可以回顾的对话');
      const turns = store.listTurns(conversation.id);
      const index = turns.findLastIndex((t) => t.status !== 'running' && !t.undone);
      const turn = turns[index];
      if (!turn) throw notFound('这个对话还没有完成的轮次');
      if (!engine.extensionContext) throw notFound('引擎不支持立即回顾');
      const ctx = engine.extensionContext(conversation.id, turn.id);
      const summary = { turn, assistantText: lastText(turn), toolCount: turn.blocks.filter((b) => b.kind === 'tool').length, userTurnIndex: index + 1 };
      return { ...(await review.reviewNow(ctx, summary)), conversationId: conversation.id };
    },
  };
}
