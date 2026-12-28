import { SettingsResourceError } from './settings-resources.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isTurnId, type WhyTurn } from './why.ts';
import { handleAutomationRequest } from './automation-http.ts';
import { missionRequest, missionSubscription } from './mission-control-http.ts';
import { missionWriter } from './mission-live-stream.ts';
import type { LiveFrame } from './mission-live.ts';
import type { MissionControl } from './mission-control.ts';
import { handleResearchWorkflowRequest } from './research-workflow-http.ts';
import { handleInsightsRequest, isInsightsPath, type InsightsService } from './insights-http.ts';
import type { createWorkbenchAutomation } from './automation.ts';
import { ReadOnlySkillError } from './skill-settings.ts';
import { SupervisorPolicyError, type readSupervisorPolicy, type replaceSupervisorPolicy } from './supervisor-config.ts';
/** Chat API routes, SSE event stream, secret masking and file suggestions for the workbench server. */
import { createReadStream } from 'node:fs';
import { opendir, realpath, lstat, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defaultProtectedRoots, inWorkZone, isPlatformAbsolute, isWindows, normalizeProtectedRoots, pathApi, samePath, withProtectedFloor } from '../platform.ts';
import { previewHtml } from '../workbench/explorer.ts';
import { canonicalFile } from '../security/policy.ts';
import { handleLearningRequest, isLearningPath, sendWithLocalLearning, type LearningService } from './learning-http.ts';
import { issueTokenForOperator } from './merge-guard.ts';
import { desktopUpdateOffer } from './update-offer.ts';
import { MAX_VIDEO_BASE64 } from './native-video.ts';
import type { ProviderTools } from './models.ts';
import { handleProjectsRequest, isProjectsPath, type ProjectsService } from './projects.ts';
import { handleAssistantRequest, isAssistantPath, type AssistantService } from './assistant.ts';
import { normalizeBaseUrl } from './provider-url.ts';
import { BUILD_KICKOFF, CHANGE_KICKOFF, VIDEO_KICKOFF } from './flows.ts';
import { defaultFeatureFlags, FEATURE_FLAG_NAMES, THINKING_LEVELS } from './types.ts';
import type {
  Attachment, VideoFrame, BotSettings, BotStatus, ChatEngine, ChatEvent, ChatSettings, CronJob, CronSchedule, CustomProvider,
  EventBus, ModelCatalog, PermissionMode, ProviderTemplateId, ThinkingLevel,
} from './types.ts';

type MaybePromise<T> = T | Promise<T>;
type Body = Record<string, unknown>;

/** `template` is text the composer inserts in place of the command. */
export type SlashCommand = { name: string; description: string; action: 'client' | 'server'; template?: string };
export type AgentSummary = { name: string; description: string; source: string; enabledByDefault: boolean; enabled: boolean; modelHint: string; model: string; modelSource?: string };
export type SkillSummary = { name: string; description: string; source: string };
export type MemoryContent = { memory: string; user: string; revision: string };
export type MemoryPatch = Partial<Pick<MemoryContent, "memory" | "user">> & { expectedRevision: string };
export type SuggestedFile = { path: string; kind: 'file' | 'folder' };

/** Services the chat routes need; `createChatStack(runtime)` returns a value assignable to this. */
export type ChatHttpContext = {
  automation?: ReturnType<typeof createWorkbenchAutomation>;
  missionControl?: MissionControl;
  research?: ReturnType<typeof import('./research-service.ts').researchService>['options'];
  knowledge?: ReturnType<typeof import('./rag-integration.ts').createKnowledgeIntegration>['handle'];
  /** 我的执衡: health, cost, skill usage, retros, profile, rule single source (/api/chat/insights/*). */
  insights?: InsightsService;
  supervisor?: Pick<ReturnType<typeof import('./supervisor.ts').createSupervisor>, 'list' | 'handoff' | 'writerGrant' | 'mode' | 'retry'> & Partial<Pick<ReturnType<typeof import('./supervisor.ts').createSupervisor>,'graph'|'graphDiff'>>;
  supervisorPolicy?: { read(): ReturnType<typeof readSupervisorPolicy>; replace(revision: number, value: unknown): ReturnType<typeof replaceSupervisorPolicy> };
  plugins?: ReturnType<typeof import('../plugins/market.ts').createPlugins>;
  why?(conversationId: string, turnId: string): WhyTurn | null;
  storage?: ReturnType<typeof import('./checkpoint-storage.ts').checkpointStorage>;
  engine: ChatEngine;
  models: ModelCatalog;
  settings: { get(): ChatSettings; update(patch: Partial<ChatSettings>): ChatSettings };
  /** `since(seq)` returns buffered events with a larger seq; without it the HTTP layer keeps its own buffer. */
  bus: EventBus & { replay?(session: string): import('./journal.ts').JournalEvent[]; since?(seq: number): ChatEvent[] };
  cron?: {
    mausRoles?(): {id: string; name: string; soul: string}[];
    importMaus?(role: unknown, routine?: unknown): { roleId: string; jobId?: string };
    list(): MaybePromise<CronJob[]>;
    save(input: Partial<CronJob>): MaybePromise<CronJob>;
    remove(id: string): MaybePromise<unknown>;
    runNow(id: string): MaybePromise<unknown>;
  };
  bot?: { status(): BotStatus; applySettings?(settings: BotSettings): MaybePromise<unknown> };
  memory: { read(): MaybePromise<MemoryContent>; write(patch: MemoryPatch): MaybePromise<MemoryContent> };
  /** Memory entries, undo, learning runs, manual review and import (/api/chat/memory/*, /api/chat/learning/*). */
  learning?: LearningService;
  memoryProposals?: ReturnType<typeof import('./memory-proposals.ts').memoryProposals>;
  videoLessons?: ReturnType<typeof import('./video-lessons.ts').videoLessons>;
  skillSettings?: (path:string, body:Record<string,unknown>) => Promise<unknown>;
  skills: { list(): MaybePromise<SkillSummary[]> };
  listProjectsRecent?(): string[];
  suggestFiles?(project: string, query: string): Promise<SuggestedFile[]>;
  commands?(): SlashCommand[];
  /** Subagent profiles for the settings page. */
  agents?(): AgentSummary[];
  providerTemplates?(): unknown;
  /** Video suite: the user's decision on preview and final cards, and project files for thumbnails and players. */
  video?: {
    decide(input: { conversationId: string; slug: string; stage: 'preview' | 'final'; decision: 'approve' | 'revise' | 'cancel'; note?: string; style?: string }): Promise<unknown>;
    file(path: string): { path: string; mime: string; size: number };
  };
  /** Project list (/api/chat/projects*). */
  projects?: ProjectsService;
  /** Operator-controlled project items and evidence (/api/chat/work-items/*). */
  dispatchApproval?:ReturnType<typeof import('./host-boundary.ts').desktopGrant>['summary'];
  settingsResource?:(action:string,body:Body)=>unknown;
  isolated?: ReturnType<typeof import('./isolated.ts').isolatedDesktop>;
  workItems?: ReturnType<typeof import('./work-items-http.ts').createWorkItemsHttp>;
  bunny?: import('./bunny.ts').Bunny;
  remote?: ReturnType<typeof import('./remote-devices.ts').remoteDevices>;
  worktrees?: ReturnType<typeof import('./worktrees.ts').createWorktrees>;
  /** Whole-conversation usage for the composer stats row (/api/chat/conversations/:id/usage). */
  usage?: { summary(conversationId: string): MaybePromise<unknown>; details?(conversationId:string):MaybePromise<unknown> };
  /** Assistant mode: settings, assistant conversations and the daily digest (/api/chat/assistant*). */
  assistant?: AssistantService;
  mausRooms?: ReturnType<typeof import('./maus-rooms.ts').createMausRooms>;
  /** Draft provider checks, model list fetch and proxy setting (/api/chat/providers/check|models, /api/chat/proxy). */
  providerTools?: ProviderTools;
  version?: string;
};

/** Request primitives supplied by server.ts after its Host, bearer and Origin checks. */
export type ChatHttpHelpers = {
  readJson(limit?: number): Promise<Body>;
  send(result: unknown): Promise<void>;
  call<T>(operation: () => T | Promise<T>): Promise<T>;
  fail(status: 400 | 403 | 404 | 405 | 409 | 413 | 500, message: string): never;
  securityHeaders(): void;
};

export type ChatHttp = {
  /** Resolve true when the path belongs to the chat API and a response was produced. */
  handle(pathname: string, request: IncomingMessage, response: ServerResponse, helpers: ChatHttpHelpers): Promise<boolean>;
  /** End every open SSE stream. */
  close(): void;
};

class InputError extends Error {
  readonly status: 400 | 403 | 404 | 405;
  constructor(status: 400 | 403 | 404 | 405, message: string) { super(message); this.status = status; }
}

const permissions: readonly PermissionMode[] = ['ask', 'auto-edit', 'full', 'all'];
const thinkingLevels = THINKING_LEVELS;
const templateIds: readonly ProviderTemplateId[] = ['openai', 'anthropic', 'deepseek', 'zhipu', 'moonshot', 'dashscope', 'siliconflow', 'openrouter', 'volcengine', 'minimax', 'ollama', 'gemini', 'custom'];
const apis: readonly CustomProvider['api'][] = ['openai-completions', 'openai-responses', 'anthropic-messages'];
const sendBodyBytes = 16 * 1024 * 1024;
const sseBufferLimit = 8 * 1024 * 1024;
const skipDirectories = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target', '__pycache__']);
const builtinCommands: readonly SlashCommand[] = [
  { name: '/new', description: '新会话', action: 'client' },
  { name: '/compact', description: '压缩上下文', action: 'server' },
  { name: '/model', description: '切换模型', action: 'client' },
  { name: '/clear', description: '新会话并沿用当前项目', action: 'client' },
  { name: '/undo', description: '撤销上一轮', action: 'server' },
  { name: '/memory', description: '打开记忆', action: 'client' },
  { name: '/skills', description: '列出技能', action: 'client' },
  { name: '/cron', description: '打开定时任务', action: 'client' },
  { name: '/plugins', description: '打开插件市场', action: 'client' },
  { name: '/settings', description: '设置', action: 'client' },
  { name: '/strict', description: '打开严格模式工作台', action: 'client' },
  { name: '/build', description: '新项目 0→1：spec → plan → 脚手架 → 切片 → 测试 → verify', action: 'client', template: BUILD_KICKOFF },
  { name: '/change', description: '改现有项目 1→n：explore → plan → 实现 → 回归 → review', action: 'client', template: CHANGE_KICKOFF },
  { name: '/video', description: '做视频：video-director 先给预览卡（风格帧、动画小样、预算），确认后再制作', action: 'client', template: VIDEO_KICKOFF },
];
const packageVersion = readFile(new URL('../../package.json', import.meta.url), 'utf8')
  .then((text) => { const version: unknown = JSON.parse(text).version; return typeof version === 'string' ? version : '0.0.0'; })
  .catch(() => '0.0.0');

const cache = new WeakMap<ChatHttpContext, ChatHttp>();

/** Route one /api/chat/* request through a router cached per context. */
export function handleChatRequest(ctx: ChatHttpContext, request: IncomingMessage, response: ServerResponse, helpers: ChatHttpHelpers): Promise<boolean> {
  let router = cache.get(ctx);
  if (!router) { router = createChatHttp(ctx); cache.set(ctx, router); }
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  return router.handle(pathname, request, response, helpers);
}

/** Build the chat router; the server owns its lifetime and closes it on shutdown. */
import { createPromptOptimizer } from './prompt-optimize.ts';
import { handlePromptOptimizeRequest } from './prompt-optimize-http.ts';

export function createChatHttp(ctx: ChatHttpContext, options: { pingMs?: number } = {}): ChatHttp {
  const optimizePrompt = createPromptOptimizer(ctx.models);
  const pingMs = options.pingMs ?? 15_000;
  const streams = new Set<ServerResponse>();
  const local = ctx.bus.since ? null : localBuffer(ctx.bus);
  const replay = (seq: number): ChatEvent[] => ctx.bus.since ? ctx.bus.since(seq) : local!.since(seq);

  const settingsView = () => maskSettings(ctx.settings.get());
  const botView = () => ({ settings: maskBot(ctx.settings.get().bot), status: ctx.bot?.status() ?? { enabled: false, channels: [] } });
  const memoryView = async (saved?: MemoryContent) => {
    const [content, skills] = await Promise.all([saved ?? ctx.memory.read(), ctx.skills.list()]);
    return { ...content, skills: skills.map(({ name, description, source }) => ({ name, description, source })) };
  };
  const providersView = () => ctx.models.listProviders().map(maskProvider);
  const requireCron = () => { if (!ctx.cron) throw new InputError(404, 'cron is not available'); return ctx.cron; };
  const commands = async (): Promise<SlashCommand[]> => {
    if (ctx.commands) return ctx.commands();
    const skills = await ctx.skills.list();
    const extra = skills.filter((skill) => /^[\w.-]{1,64}$/.test(skill.name) && !builtinCommands.some((c) => c.name === `/${skill.name}`))
      .map((skill): SlashCommand => ({ name: `/${skill.name}`, description: skill.description || `执行技能 ${skill.name}`, action: 'client' }));
    return [...builtinCommands, ...extra];
  };
  const recentProjects = (conversations:ReturnType<typeof ctx.engine.listConversations>) => ctx.listProjectsRecent ? ctx.listProjectsRecent() : recentProjectsOf(conversations.map((c) => ({ project: c.project, at: c.updatedAt })));

  /** Share connection lifetime and the outbound buffer limit across chat and mission streams. */
  async function stream(response: ServerResponse, h: ChatHttpHelpers,
    start: (write: (value: unknown, retryPage?: () => void) => unknown, stop: () => void) => () => void, live = false): Promise<void> {
    h.securityHeaders();
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.writeHead(200);
    response.flushHeaders();
    const write = (text: string) => {
      if (response.writableEnded || response.destroyed) return;
      const flushed = response.write(text);
      if (!flushed && response.writableLength > sseBufferLimit) { response.end(); response.destroy?.(); }
    };
    streams.add(response);
    const writer = live ? missionWriter(response) : null;
    const ping = setInterval(writer ? writer.ping : () => write(': ping\n\n'), pingMs);
    await new Promise<void>((done) => {
      let closed = false;
      let unsubscribe: (() => void) | undefined;
      const cleanup = () => { if (closed) return; closed = true; clearInterval(ping); writer?.close(); unsubscribe?.(); streams.delete(response); done(); };
      response.once('close', cleanup);
      try {
        unsubscribe = start((value, retryPage) => writer ? writer.write(value as LiveFrame, retryPage) : write(`data: ${JSON.stringify(value)}\n\n`), () => response.end());
        if (closed) unsubscribe();
      } catch { response.end(); cleanup(); }
      if (response.destroyed || response.writableEnded) cleanup();
    });
  }

  /** Subscribe before replay to preserve ordering for both legacy numeric and scoped cursors. */
  async function events(body: Body, response: ServerResponse, h: ChatHttpHelpers): Promise<void> {
    only(body, ['since']);
    if (body.since && typeof body.since === 'object' && 'mission' in body.since) {
      return stream(response, h, missionSubscription(ctx.missionControl, ctx.bus, body.since, h),
        'live' in body.since && body.since.live === true);
    }
    const since = body.since === undefined ? undefined : int(body.since, 'since', 0, Number.MAX_SAFE_INTEGER);
    return stream(response, h, send => {
      let last = since ?? -1;
      let pending: ChatEvent[] | null = [];
      const write = (event: ChatEvent) => {
        if (event.visibility === 'private') return;
        if (typeof event.seq === 'number') { if (event.seq <= last) return; last = event.seq; }
        send(maskEvent(event));
      };
      const off = ctx.bus.subscribe(event => { if (pending) pending.push(event); else write(event); });
      try {
        if (since !== undefined) for (const event of replay(since)) write(event);
        for (const event of pending) write(event);
      } catch (error) { off(); throw error; }
      pending = null;
      return off;
    });
  }

  /** Dispatch a request that already passed server-level checks. */
  async function route(pathname: string, method: string, request: IncomingMessage, response: ServerResponse, h: ChatHttpHelpers): Promise<boolean> {
    if (ctx.settingsResource && pathname.startsWith('/api/chat/settings-resources/')) {
      if (method!=='POST')return h.fail(405,'仅支持桌面提交');
      const action=pathname.slice('/api/chat/settings-resources/'.length);
      try {await h.send(ctx.settingsResource(action,await h.readJson(65536)));}
      catch(error){
        if(error instanceof SettingsResourceError)return h.fail(error.status===409?409:error.status===404?404:400,error.message);
        throw error;
      }
      return true;
    }
    if (ctx.isolated && (pathname.startsWith('/api/chat/isolated/')||pathname==='/api/chat/library') &&
        await ctx.isolated.handle(pathname,method,h,response)) return true;
    if (await handlePromptOptimizeRequest(optimizePrompt, pathname, method, h)) return true;
    if (await ctx.knowledge?.(pathname, request, h)) return true;
    if (await handleResearchWorkflowRequest(ctx.research, pathname, request, h)) return true;
    if (await handleAutomationRequest(ctx.automation, pathname, method, h, request.url)) return true;
    if (await missionRequest(ctx.missionControl, pathname, method, h)) return true;
    if (isInsightsPath(pathname)) return handleInsightsRequest(ctx.insights, pathname, method, request, h);
    const post = method === 'POST';
    const body = async (limit?: number) => h.readJson(limit);
    const get = () => { if (post) throw new InputError(405, 'method not allowed'); };
    const postOnly = () => { if (!post) throw new InputError(405, 'method not allowed'); };
    if (ctx.skillSettings && /^\/api\/chat\/(skills|hooks)(?:\/|$)/.test(pathname)) {
      const action = pathname.slice('/api/chat/'.length);
      if (method !== (action.includes('/') ? 'POST' : 'GET')) throw new InputError(405,'method not allowed');
      const input = post ? await body(512 * 1024) : {};
      try { await h.send(await ctx.skillSettings(action,input)); } catch(error) { throw new InputError(error instanceof ReadOnlySkillError ? 403 : 400,(error as Error).message); }
      return true;
    }
    if (isLearningPath(pathname)) return ctx.learning ? handleLearningRequest(ctx.learning, pathname, method, request, h) : false;
    if (pathname === '/api/chat/plugins' || pathname.startsWith('/api/chat/plugins/')) {
      const plugins = ctx.plugins;
      if (!plugins) throw new InputError(404,'插件服务不可用');
      if (pathname === '/api/chat/plugins') { if (method !== 'GET') throw new InputError(405,'method not allowed'); await h.send(plugins.list()); return true; }
      postOnly();
      const input = await body(32768);
      const action = pathname.slice('/api/chat/plugins/'.length);
      const id = String(input.id ?? '');
      const result = await h.call(async () => {
        if (action === 'weekly') return plugins.weekly(input);
        if (action.startsWith('panel-')) return plugins.panel(id,action,input);
        if (action === 'inspect') return plugins.inspect(String(input.path));
        if (action === 'import') return plugins.import(String(input.path), String(input.hash), input.trust === true);
        if (action === 'test') return plugins.run(id);
        return plugins.change(id,action,input);
      });
      await h.send(result); return true;
    }
    if (isProjectsPath(pathname)) return ctx.projects ? handleProjectsRequest(ctx.projects, pathname, method, h) : false;
    if (await ctx.workItems?.(pathname, request, h)) return true;
    if (pathname === '/api/chat/bunny') {
      postOnly();
      const data = await body();
      const service = ctx.bunny;
      if (!service) return h.fail(404,'Bunny 不可用');
      const scope = {projectId:str(data.projectId,'projectId',200,1),conversationId:str(data.conversationId,'conversationId',200,1)};
      const op = oneOf(data.op,'op',['library','create','assign','run','handoff'] as const);
      const result = await h.call(() => {
        if (ctx.engine.getConversation(scope.conversationId).conversation.origin !== 'user') throw Error('请使用本地项目会话');
        const fields = ['op','projectId','conversationId'];
        if (op==='library') { only(data,fields); return service.library(scope); }
        if (op==='create') {
          only(data,[...fields,'name','context','audience']);
          return service.createSpace({...scope,name:str(data.name,'name',120,1),
            ...(data.context ? {context:str(data.context,'context',8000)}:{}),
            ...(data.audience ? {audience:str(data.audience,'audience',512,1)}:{})});
        }
        if (op==='assign') {
          only(data,[...fields,'spaceId','itemId','targetConversationId']);
          return service.assign({...scope,spaceId:str(data.spaceId,'spaceId',200,1),itemId:str(data.itemId,'itemId',200,1),
            ...(data.targetConversationId ? {targetConversationId:str(data.targetConversationId,'targetConversationId',200,1)}:{})});
        }
        const request={...scope,assignmentId:str(data.assignmentId,'assignmentId',200,1)};
        if (op==='handoff') {
          only(data,[...fields,'assignmentId','toConversationId']);
          return service.handoff({...request,toConversationId:str(data.toConversationId,'toConversationId',200,1)});
        }
        only(data,[...fields,'assignmentId']);
        const job=service.start(request);
        // The attempt owns its durable failed state. Do not reissue it on client disconnect.
        void job.result.catch(()=>undefined);
        return {runId:job.runId};
      });
      await h.send(result);
      return true;
    }
    if (pathname === '/api/chat/assistant/rooms' || pathname.startsWith('/api/chat/assistant/rooms/')) {
      const rooms = ctx.mausRooms;
      if (!rooms) throw new InputError(404, '房间服务不可用');
      if (pathname === '/api/chat/assistant/rooms') { get(); await h.send(rooms.list()); return true; }
      postOnly();
      const action = pathname.slice('/api/chat/assistant/rooms/'.length);
      if (action !== 'create' && action !== 'get' && action !== 'send' && action !== 'importGroup') return false;
      const input = await body(96 * 1024);
      await h.send(await h.call(() => rooms[action](input)));
      return true;
    }
    if (isAssistantPath(pathname)) return ctx.assistant ? handleAssistantRequest(ctx.assistant, pathname, method, h) : false;
    if (pathname.startsWith('/api/chat/remote/') && ctx.remote) {
      const remote = ctx.remote;
      postOnly(); const input = await body(65536);
      const action = pathname.slice('/api/chat/remote/'.length);
      if (action === 'status') await h.send(remote.status());
      else if (action === 'start') await h.send(await h.call(() => remote.start()));
      else if (action === 'change') { await h.call(() => remote.change(input.id, input.role)); await h.send({ ok: true }); }
      else if (action === 'claim') await h.send(await h.call(() => remote.claim(input.id, input.code, input.name)));
      else if (action.startsWith('device/')) await h.send(await h.call(() => remote.access(request.headers.authorization ?? '', action.slice(7), input)));
      else return false;
      return true;
    }
    if (pathname === '/api/chat/supervisor/policy') {
      const policy = ctx.supervisorPolicy;
      if (!policy) return false;
      if (method === 'GET') { await h.send(policy.read()); return true; }
      postOnly();
      const input = await body(32768);
      const revision = typeof input.expectedRevision === 'number' ? input.expectedRevision : -1;
      try { await h.send(policy.replace(revision, input.policy)); }
      catch (error) {
        if (!(error instanceof SupervisorPolicyError)) throw error;
        h.fail(['revision-conflict', 'invalid-state'].includes(error.code) ? 409 : 400, error.message);
      }
      return true;
    }
    if (pathname === '/api/chat/worktrees' || pathname.startsWith('/api/chat/worktrees/')) {
      const service = ctx.worktrees;
      if (!service) return false;
      if (pathname === '/api/chat/worktrees') { if (method !== 'GET') h.fail(405, 'method not allowed'); await h.send(await h.call(service.list)); return true; }
      postOnly();
      const input = await body();
      if (pathname === '/api/chat/worktrees/preview') await h.send(await h.call(() => service.preview(input)));
      else if (pathname === '/api/chat/worktrees/create') await h.send(await h.call(() => service.create(input)));
      else {
        const match = /^\/api\/chat\/worktrees\/([a-f0-9-]+)\/(diff|finish|restore|commit)$/.exec(pathname);
        if (!match) return false;
        await h.send(await h.call(() => service.operate(match[1]!, match[2]!, input)));
      }
      return true;
    }
    const jobsRoute=/^\/api\/chat\/conversations\/([^/]+)\/background-jobs$/.exec(pathname);
    if(jobsRoute&&ctx.engine.backgroundJobs){
      get();
      await h.send(await h.call(()=>ctx.engine.backgroundJobs!(segment(jobsRoute[1]!))));
      return true;
    }
    const supervisorRoute = /^\/api\/chat\/conversations\/([^/]+)\/supervisor(?:\/(handoff|writer-grant|mode|retry|graph|graph-diff))?$/.exec(pathname);
    if (supervisorRoute) {
      const service = ctx.supervisor;
      if (!service) return false;
      const id = segment(supervisorRoute[1]!);
      if (supervisorRoute[2] === 'graph' && service.graph) {
        if(method==='GET'){await h.send(await h.call(()=>service.graph!(id)));return true;}
        postOnly();const input=await body(65536);
        only(input,['action','id','graphId','revision','policy','grant','goal','nodes','task','version']);
        await h.send(await h.call(()=>service.graph!(id,input)));
      } else if(supervisorRoute[2]==='graph-diff' && service.graphDiff){
        postOnly();const input=await body(512);only(input,['runId']);
        await h.send(await h.call(()=>service.graphDiff!(id,str(input.runId,'runId',80,1))));
      } else if (supervisorRoute[2] === 'mode') {
        if (method === 'GET') { await h.send(await h.call(() => service.mode(id))); return true; }
        postOnly(); const input = await body(1024);
        only(input, ['enabled']);
        if (typeof input.enabled !== 'boolean') throw new InputError(400, '总管模式参数无效');
        const { enabled } = input;
        await h.send(await h.call(() => service.mode(id, enabled)));
      } else if (supervisorRoute[2] === 'writer-grant') {
        if (method === 'GET') { await h.send(await h.call(() => service.writerGrant(id))); return true; }
        postOnly(); const input = await body(12288);
        only(input, ['expectedRevision', 'paths']);
        if (typeof input.expectedRevision !== 'number' || !Array.isArray(input.paths)) throw new InputError(400, '写入授权参数无效');
        const { expectedRevision, paths } = input;
        await h.send(await h.call(() => service.writerGrant(id, { expectedRevision, paths })));
      } else if (supervisorRoute[2] === 'retry') {
        postOnly(); const input = await body(1024);
        only(input, ['runId', 'tier']);
        const { tier } = input;
        if (tier !== 'T1' && tier !== 'T2' && tier !== 'T3') throw new InputError(400, '重试档位无效');
        await h.send(await h.call(() => service.retry(id, { runId: str(input.runId, 'runId', 80, 1), tier })));
      } else if (supervisorRoute[2] === 'handoff') {
        postOnly(); const input = await body(1024);
        only(input, ['runId']);
        await h.send(await h.call(() => service.handoff(id, str(input.runId, 'runId', 80, 1))));
      } else {
        get(); await h.send(await h.call(() => service.list(id)));
      }
      return true;
    }
    const ownerEntriesRoute = /^\/api\/chat\/conversations\/([^/]+)\/owner-memory-entries$/.exec(pathname);
    if (ownerEntriesRoute) {
      if (method !== 'GET') throw new InputError(405, 'method not allowed');
      const service = ctx.memoryProposals;
      if (!service) throw new InputError(404, '记忆列表不可用');
      await h.send({ entries: await h.call(() => service.entries(segment(ownerEntriesRoute[1]!))) });
      return true;
    }
    const bindingRoute = /^\/api\/chat\/conversations\/([^/]+)\/memory-bindings$/.exec(pathname);
    if (bindingRoute) {
      if (!ctx.memoryProposals) throw new InputError(404, '记忆绑定不可用');
      const service = ctx.memoryProposals;
      const id = segment(bindingRoute[1]!);
      if (method === 'GET') await h.send(await h.call(() => service.bindings(id).list()));
      else {
        postOnly();
        const input = await body();
        only(input, ['bot', 'bound']);
        const bot = str(input.bot, 'bot', 64, 64), bound = bool(input.bound, 'bound');
        await h.send(await h.call(() => service.bindings(id).change(bot, bound)));
      }
      return true;
    }
    const proposalRoute = /^\/api\/chat\/conversations\/([^/]+)\/memory-proposals$/.exec(pathname);
    if (proposalRoute) {
      const service = ctx.memoryProposals;
      if (!service) throw new InputError(404, '记忆审批不可用');
      const conversation = segment(proposalRoute[1]!);
      if (method === 'GET') await h.send({ proposals: await h.call(() => service.list(conversation)) });
      else {
        postOnly();
        const input = await body();
        only(input, ['id', 'decision', 'scope']);
        const id = str(input.id, 'id', 512, 1);
        const scope = str(input.scope, 'scope', 32768, 1);
        const decision = oneOf(input.decision, 'decision', ['approve', 'reject'] as const);
        await h.send(await h.call(() => service.decide(conversation, id, decision, scope)));
      }
      return true;
    }
    const whyRoute = /^\/api\/chat\/conversations\/([^/]+)\/turns\/([^/]+)\/why$/.exec(pathname);
    if (whyRoute) {
      if (method !== 'GET') throw new InputError(405, 'method not allowed');
      const conversationId = segment(whyRoute[1]!);
      const turnId = segment(whyRoute[2]!);
      if (!isTurnId(turnId)) throw new InputError(400, 'Expected a stable turn UUID');
      let result;
      try { result = ctx.why?.(conversationId, turnId); }
      catch (error) {
        // Underlying exception text can include database paths or journal content.
        const name = error instanceof SyntaxError ? 'invalid journal JSON' : 'storage read failed';
        console.error(`why projection: ${name}`);
        return h.fail(500, 'Unable to read turn evidence');
      }
      if (!result) throw new InputError(404, 'No visible turn found');
      await h.send(result);
      return true;
    }
    const sourceRoute = /^\/api\/chat\/conversations\/([^/]+)\/memory\/source\/([^/]+)$/.exec(pathname);
    if (sourceRoute) {
      if (method !== 'GET') throw new InputError(405, 'method not allowed');
      const ref = sourceRoute[2]!;
      const event = /^[a-f0-9]{64}$/.test(ref) ? ctx.engine.memorySource?.(segment(sourceRoute[1]!), ref) : null;
      if (!event) throw new InputError(404, '没有可查看的出处事件');
      await h.send(event);
      return true;
    }
    const injectionSession = /^\/api\/chat\/conversations\/([^/]+)\/injections(?:\/([^/]+))?$/.exec(pathname);
    if (injectionSession) {
      if (method !== 'GET' && (method !== 'PATCH' || injectionSession[2])) throw new InputError(405, 'method not allowed');
      const id = segment(injectionSession[1]!);
      const turnId = injectionSession[2] ? segment(injectionSession[2]) : undefined;
      let patch: { key: string; enabled: boolean } | undefined;
      if (method === 'PATCH') {
        const input = await body();
        only(input, ['key', 'enabled']);
        patch = {key: str(input.key, 'key', 128, 1), enabled: bool(input.enabled, 'enabled')};
      }
      const view = await h.call(() => ctx.engine.sessionInjections?.(id, turnId, patch));
      if (!view) throw new InputError(404, '找不到会话、轮次或可调整的注入项');
      await h.send(view);
      return true;
    }
    const memorySession = /^\/api\/chat\/conversations\/([^/]+)\/memory$/.exec(pathname);
    if (memorySession) {
      const id = segment(memorySession[1]!);
      if (method !== 'GET' && method !== 'PATCH') throw new InputError(405, 'method not allowed');
      const engine = ctx.engine as ChatEngine & { sessionMemory?(id: string, enabled?: boolean): MaybePromise<unknown> };
      if (!engine.sessionMemory) throw new InputError(404, '会话记忆不可用');
      let enabled: boolean | undefined;
      if (method === 'PATCH') {
        const input = await body();
        only(input, ['enabled']);
        enabled = bool(input.enabled, 'enabled');
      }
      await h.send(await h.call(() => engine.sessionMemory!(id, enabled)));
      return true;
    }
    const rewindPreview = /^\/api\/chat\/conversations\/([^/]+)\/rewind\/preview$/.exec(pathname);
    if (rewindPreview) {
      postOnly();
      const input = await body();
      only(input, ['turnId']);
      const id = segment(rewindPreview[1]!);
      const turnId = str(input.turnId, 'turnId', 80, 1);
      if (!ctx.engine.previewRewind) throw new InputError(404, '回溯预览不可用');
      await h.send(await h.call(() => ctx.engine.previewRewind!(id, turnId))); return true;
    }
    const actionsRoute = /^\/api\/chat\/conversations\/([^/]+)\/(ledger|rewind)$/.exec(pathname);
    if (actionsRoute) {
      const [, id, action] = actionsRoute;
      if (action === 'ledger' && ctx.engine.ledger) {
        if (!['GET', 'POST', 'PATCH'].includes(method)) throw new InputError(405, 'method not allowed');
        const input = method === 'GET' ? {} : await body();
        await h.send({ items: await h.call(() => ctx.engine.ledger!(id, method, input)) }); return true;
      }
      if (action === 'rewind' && ctx.engine.messageAction) {
        postOnly();
        const input = await body(sendBodyBytes);
        only(input, ['mode', 'turnId', 'messageId', 'text', 'attachments', 'stopRunning', 'revertFiles', 'revision']);
        if (input.attachments !== undefined) {
          if (input.mode !== 'edit') fail('只有编辑消息时可更改附件');
          input.attachments = sendInput({text:input.text,attachments:input.attachments}).attachments;
        }
        if (input.revision !== undefined) str(input.revision, 'revision', 64, 64);
        const conversationId = segment(id!);
        await h.send(await h.call(() => ctx.engine.messageAction!(conversationId, input))); return true;
      }
    }
    if (method !== 'GET' && !post && !(method === 'PUT' && pathname === '/api/chat/memory')) throw new InputError(405, 'method not allowed');

    switch (pathname) {
      case '/api/chat/storage': {
        if (!ctx.storage) throw new InputError(404, 'storage unavailable');
        if (post) {
          const input = await body();
          if (input.action === 'policy' && typeof input.enabled === 'boolean') ctx.storage.policy(input.enabled);
          else if (input.action === 'clean' && typeof input.id === 'string' && typeof input.updatedAt === 'string') {
            try { ctx.storage.clean(input.id, input.updatedAt); } catch (error) { h.fail(409, (error as Error).message); }
          } else throw new InputError(400, 'invalid storage action');
        } else get();
        await h.send(await ctx.storage.view());
        return true;
      }
      case '/api/chat/bootstrap': {
        get();
        // Fold recent projects from the same snapshot instead of re-reading every conversation.
        const conversations=ctx.engine.listConversations();
        await h.send({ ...(ctx.dispatchApproval&&{dispatchApproval:ctx.dispatchApproval}), settings: settingsView(), protectedRootsFloor: defaultProtectedRoots(), models: ctx.models.list(), relayOrder: Object.freeze([...(ctx.models.relayOrder ?? [])]), conversations, recentProjects: recentProjects(conversations), projects: ctx.projects?.list() ?? [], commands: await commands(), agents: ctx.agents?.() ?? [], version: ctx.version ?? await packageVersion });
        return true;
      }
      case '/api/chat/replay': {
        postOnly();
        const input = await body();
        only(input, ['session_id']);
        const id = str(input.session_id, 'session_id', 256, 1);
        if (!ctx.bus.replay) return h.fail(404, 'Replay unavailable');
        await h.send(ctx.bus.replay(id));
        return true;
      }
      case '/api/chat/events': { postOnly(); await events(await body(), response, h); return true; }
      case '/api/chat/import-transcript': {
        postOnly();
        const input = await body(4 * 1024 * 1024 + 8192);
        only(input, ['project', 'bundle']);
        if (!ctx.engine.importTranscript) fail('会话导入不可用');
        await h.send(await h.call(() => ctx.engine.importTranscript!(input.bundle, project(input.project))));
        return true;
      }
      case '/api/chat/conversations': {
        postOnly();
        const input = await body();
        only(input, ['project', 'title', 'modelId', 'autoRoute', 'permission']);
        const create: Parameters<ChatEngine['createConversation']>[0] = { project: project(input.project) };
        if (input.title !== undefined) create.title = str(input.title, 'title', 200);
        if (input.autoRoute !== undefined) create.autoRoute = oneOf(input.autoRoute, 'autoRoute', ['manual','balanced','fast','deep'] as const);
        if (input.modelId !== undefined) create.modelId = strOrNull(input.modelId, 'modelId', 300);
        if (input.permission !== undefined) create.permission = oneOf(input.permission, 'permission', permissions);
        const created = await h.call(() => ctx.engine.createConversation(create));
        if (ctx.projects && (created.origin ?? 'user') === 'user') { try { ctx.projects.touch(created.project); } catch { /* the list is a convenience */ } }
        await h.send(created);
        return true;
      }
      case '/api/chat/search': {
        postOnly();
        const input = await body();
        only(input, ['query']);
        const query = str(input.query, 'query', 500);
        await h.send({ hits: await h.call(() => ctx.engine.search(query)) });
        return true;
      }
      case '/api/chat/settings': {
        postOnly();
        const {__base,...incoming}=await body();
        const patch = settingsPatch(incoming, ctx.settings.get());
        const etag=request.headers?.['x-settings-base'];
        if(etag!==undefined){
          const view=settingsView() as unknown as Body;
          const fields=Object.keys(incoming).sort().map(key=>[key,view[key]]);
          if(etag!==createHash('sha256').update(JSON.stringify(fields)).digest('hex'))
            return h.fail(409,'该设置已被其他窗口更新，请重新载入后再保存');
        }
        if(__base!==undefined){
          const base=obj(__base,'__base'), current=settingsView() as unknown as Body;
          // Validate and persist in the same synchronous operation. Bot credentials never re-enter the view.
          for(const key of Object.keys(incoming)){
            if(!isDeepStrictEqual(base[key],current[key]))return h.fail(409,'该设置已被其他窗口更新，请重新载入后再保存');
          }
        }
        await h.call(() => ctx.settings.update(patch));
        if (patch.bot) await h.call(() => ctx.bot?.applySettings?.(ctx.settings.get().bot));
        await h.send(settingsView());
        return true;
      }
      case '/api/chat/models/refresh': {
        postOnly(); only(await body(), []);
        await h.send({ models: await h.call(() => ctx.models.refresh()), error: ctx.models.lastError?.() ?? null });
        return true;
      }
      case '/api/chat/providers': {
        get();
        await h.send({ providers: providersView(), templates: ctx.providerTemplates?.() ?? [] });
        return true;
      }
      case '/api/chat/providers/save': {
        postOnly();
        const incoming = providerInput(await body());
        const stored = ctx.models.listProviders().find((p) => p.id === incoming.id);
        await h.call(() => ctx.models.saveProvider(restoreProvider(incoming, stored)));
        await h.send({ providers: providersView() });
        return true;
      }
      case '/api/chat/providers/delete': {
        postOnly();
        const id = idBody(await body());
        await h.call(() => ctx.models.deleteProvider(id));
        await h.send({ providers: providersView() });
        return true;
      }
      case '/api/chat/providers/test': {
        postOnly();
        const id = idBody(await body());
        await h.send(await h.call(() => ctx.models.testProvider(id)));
        return true;
      }
      case '/api/chat/providers/normalize': {
        postOnly();
        const input = await body();
        only(input, ['baseUrl', 'api']);
        await h.send(normalizeBaseUrl(str(input.baseUrl, 'baseUrl', 1000), oneOf(input.api, 'api', apis)));
        return true;
      }
      case '/api/chat/providers/diagnose': {
        postOnly();
        const tools = ctx.providerTools;
        if (!tools) throw new InputError(404, 'provider tools are not available');
        const input = await body();
        only(input, ['provider', 'modelId', 'confirmBilling']);
        // Stages 2-4 send real chat requests; a stray or replayed call must not bill the user.
        if (input.confirmBilling !== true) throw new InputError(400, 'confirmBilling must be true: the diagnosis sends billable chat requests');
        const draft = draftProvider(obj(input.provider, 'provider'), ctx.models.listProviders());
        const modelId = str(input.modelId, 'modelId', 300, 1);
        await h.send(await h.call(() => tools.diagnose(draft, modelId)));
        return true;
      }
      case '/api/chat/providers/check':
      case '/api/chat/providers/models': {
        postOnly();
        const tools = ctx.providerTools;
        if (!tools) throw new InputError(404, 'provider tools are not available');
        const input = await body();
        only(input, pathname.endsWith('/check') ? ['provider', 'modelId'] : ['provider', 'fetch']);
        const draft = draftProvider(obj(input.provider, 'provider'), ctx.models.listProviders());
        if (pathname.endsWith('/check')) {
          const modelId = input.modelId === undefined ? undefined : str(input.modelId, 'modelId', 300);
          await h.send(await h.call(() => tools.check(draft, modelId)));
        } else {
          await h.send(await h.call(() => tools.models(draft, input.fetch === undefined ? true : bool(input.fetch, 'fetch'))));
        }
        return true;
      }
      case '/api/chat/proxy': {
        const tools = ctx.providerTools;
        if (!tools) throw new InputError(404, 'proxy settings are not available');
        if (post) { const input = await body(); await h.send(await h.call(() => tools.setProxy(input))); }
        else await h.send(tools.proxy());
        return true;
      }
      case '/api/chat/files/suggest': {
        postOnly();
        const input = await body();
        only(input, ['project', 'query']);
        const root = project(input.project);
        const query = str(input.query, 'query', 200);
        await h.send({ files: await h.call(() => ctx.suggestFiles ? ctx.suggestFiles(root, query) : suggestFiles(root, query)) });
        return true;
      }
      case '/api/chat/memory': {
        if (post || method === 'PUT') {
          const input = await body();
          only(input, ['memory', 'user', 'expectedRevision']);
          const patch: MemoryPatch = { expectedRevision: str(input.expectedRevision, 'expectedRevision', 256, 1) };
          if (input.memory !== undefined) patch.memory = str(input.memory, 'memory', 500_000);
          if (input.user !== undefined) patch.user = str(input.user, 'user', 500_000);
          const saved = await h.call(() => ctx.memory.write(patch));
          await h.send(await h.call(() => memoryView(saved)));
          return true;
        }
        await h.send(await h.call(memoryView));
        return true;
      }
      case '/api/chat/cron': {
        get();
        const cron = requireCron();
        await h.send({ jobs: await h.call(() => cron.list()), ...(cron.mausRoles ? {roles:cron.mausRoles()} : {}) });
        return true;
      }
      case '/api/chat/cron/maus-import': {
        postOnly();
        const cron = requireCron();
        if (!cron.importMaus) throw new InputError(404, 'MausBot import unavailable');
        const input = await body();
        only(input, ['role','routine']);
        await h.send(await h.call(() => cron.importMaus!(input.role, input.routine)));
        return true;
      }
      case '/api/chat/cron/save': {
        postOnly();
        const cron = requireCron();
        const input = cronInput(await body());
        await h.send(await h.call(() => cron.save(input)));
        return true;
      }
      case '/api/chat/cron/delete':
      case '/api/chat/cron/run': {
        postOnly();
        const cron = requireCron();
        const id = idBody(await body());
        await h.call(() => pathname.endsWith('/run') ? cron.runNow(id) : cron.remove(id));
        await h.send({ ok: true });
        return true;
      }
      case '/api/chat/video/lessons': {
        postOnly();
        const service = ctx.videoLessons;
        if (!service) throw new InputError(404, 'video lessons unavailable');
        const input = await body();
        only(input, ['conversationId', 'slug', 'id', 'decision']);
        const conversation = str(input.conversationId, 'conversationId', 200, 1);
        const slug = str(input.slug, 'slug', 64, 1);
        if (input.id === undefined && input.decision === undefined) {
          await h.send(await h.call(() => service.list(conversation, slug)));
        } else {
          const id = str(input.id, 'id', 64, 64);
          const decision = oneOf(input.decision, 'decision', ['approve', 'reject'] as const);
          await h.send(await h.call(() => service.decide(conversation, slug, id, decision)));
        }
        return true;
      }
      case '/api/chat/video/decision': {
        postOnly();
        if (!ctx.video) throw new InputError(404, 'video suite is not available');
        const input = await body();
        only(input, ['conversationId', 'slug', 'stage', 'decision', 'note', 'style']);
        const decision = {
          conversationId: str(input.conversationId, 'conversationId', 200, 1), slug: str(input.slug, 'slug', 64, 1),
          stage: oneOf(input.stage, 'stage', ['preview', 'final'] as const), decision: oneOf(input.decision, 'decision', ['approve', 'revise', 'cancel'] as const),
          ...(input.note !== undefined ? { note: str(input.note, 'note', 4000) } : {}),
          ...(input.style !== undefined ? { style: str(input.style, 'style', 8) } : {}),
        };
        const video = ctx.video;
        await h.send(await h.call(() => video.decide(decision)));
        return true;
      }
      case '/api/chat/video/file': {
        postOnly();
        if (!ctx.video) throw new InputError(404, 'video suite is not available');
        const input = await body();
        only(input, ['path']);
        const requested = str(input.path, 'path', 4000, 1);
        const video = ctx.video;
        const file = await h.call(() => video.file(requested));
        h.securityHeaders();
        response.setHeader('Content-Type', file.mime);
        response.setHeader('Content-Length', String(file.size));
        response.setHeader('Cache-Control', 'no-store');
        response.writeHead(200);
        await new Promise<void>((done) => {
          const stream = createReadStream(file.path);
          stream.on('error', () => { response.destroy(); done(); });
          response.on('close', () => { stream.destroy(); done(); });
          stream.on('end', () => done());
          stream.pipe(response);
        });
        return true;
      }
      case '/api/chat/bot': {
        if (post) {
          const current = ctx.settings.get().bot;
          const next = botPatch(await body(), current);
          await h.call(() => ctx.settings.update({ bot: next }));
          await h.call(() => ctx.bot?.applySettings?.(ctx.settings.get().bot));
        }
        await h.send(botView());
        return true;
      }
    }

    const approval = /^\/api\/chat\/approvals\/([^/]+)$/.exec(pathname);
    if (approval) {
      postOnly();
      const approvalId = segment(approval[1] ?? '');
      const input = await body();
      only(input, ['decision', 'mergeToken']);
      const decision = oneOf(input.decision, 'decision', ['allow', 'allow_always', 'deny'] as const);
      // A3: the operator may attach a one-time merge token; anything else in this field is refused rather than ignored.
      const token = input.mergeToken === undefined ? undefined : str(input.mergeToken, 'mergeToken', 400, 1);
      await h.call(() => ctx.engine.resolveApproval(approvalId, decision, token));
      await h.send({ ok: true });
      return true;
    }

    // A3: minting a merge token requires the secret the process was started with, so the agent cannot reach it.
    const mergeToken = /^\/api\/chat\/merge-guard\/token$/.exec(pathname);
    if (mergeToken) {
      postOnly();
      const input = await body();
      only(input, ['command', 'project', 'secret']);
      const command = str(input.command, 'command', 8000, 1);
      const projectPath = project(input.project);
      const request = await h.call(() => issueTokenForOperator({ command, project: projectPath, secret: input.secret }));
      await h.send({ request });
      return true;
    }

    // The staged-update offer, so the top-left button can say whether there is anything to install. Read-only.
    if (pathname === '/api/chat/desktop-update/offer') {
      get();
      await h.send(await h.call(() => desktopUpdateOffer()));
      return true;
    }

    const usage = /^\/api\/chat\/conversations\/([^/]+)\/usage(\/requests)?$/.exec(pathname);
    if (usage && ctx.usage) {
      get();
      const usageId = segment(usage[1] ?? '');
      await h.send(await h.call(() => usage[2] && ctx.usage!.details ? ctx.usage!.details(usageId) : ctx.usage!.summary(usageId)));
      return true;
    }

    const conversation = /^\/api\/chat\/conversations\/([^/]+)(?:\/(project-history|handoff|export-text|update|delete|send|abort|undo|restore-file|compact|continue|html-preview|project-guidance|revoke-session-grants|steer-queue|steer-withdraw|steer-edit|steer-reorder))?$/.exec(pathname);
    if (!conversation) return false;
    const id = segment(conversation[1] ?? '');
    const action = conversation[2];
    if (action === 'project-history') {
      get();
      if (!ctx.engine.projectHistory) fail('项目历史不可用');
      const cursor = Number(new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('before'));
      if (!Number.isSafeInteger(cursor) || cursor < 0) fail('无效的历史位置');
      await h.send(await h.call(() => ctx.engine.projectHistory!(id,cursor)));
      return true;
    }
    if(action==='handoff'){
      if(request.method==='POST'){
        postOnly();
        const fields=await body(128*1024);
        only(fields,['stamp','brief','modelId']);
        if(!ctx.engine.continueInNew)fail('接续功能不可用');
        const stamp=str(fields.stamp,'stamp',64,64),brief=str(fields.brief,'brief',24000,1);
        const modelId=fields.modelId==null?null:str(fields.modelId,'modelId',300,1);
        await h.send(await h.call(()=>ctx.engine.continueInNew!(id,stamp,brief,modelId)));
        return true;
      }
      get();
      if(!ctx.engine.handoff)fail('接续功能不可用');
      await h.send(await h.call(()=>ctx.engine.handoff!(id)));
      return true;
    }
    if (action === 'export-text') {
      get();
      if (!ctx.engine.exportTranscript) fail('会话导出不可用');
      await h.send(await h.call(() => ctx.engine.exportTranscript!(id)));
      return true;
    }
    if (action === undefined) {
      get();
      await h.send(await h.call(() => ctx.engine.getConversation(id)));
      return true;
    }
    postOnly();
    const input = await body(action === 'send' ? sendBodyBytes : undefined);
    switch (action) {
      case 'update': await h.send(await h.call(() => ctx.engine.updateConversation(id, conversationPatch(input)))); return true;
      case 'delete': only(input, []); await h.call(() => ctx.engine.deleteConversation(id)); await h.send({ ok: true }); return true;
      case 'send': { const message = sendInput(input); await h.send(await h.call(() => sendWithLocalLearning(ctx, request, id, message))); return true; }
      case 'steer-queue': {
        only(input, []);
        if (!ctx.engine.steerQueue) fail('运行中引导队列不可用');
        await h.send({ entries: ctx.engine.steerQueue(id) });
        return true;
      }
      case 'steer-withdraw': {
        only(input, ['steerId']);
        if (!ctx.engine.withdrawSteer) fail('运行中引导队列不可用');
        await h.send({ ok: await h.call(() => ctx.engine.withdrawSteer!(id, str(input.steerId, 'steerId', 200, 1))) });
        return true;
      }
      case 'steer-edit': {
        only(input, ['steerId', 'text', 'mode']);
        if (!ctx.engine.editSteer) fail('运行中引导队列不可用');
        const patch: { text?: string; mode?: 'steer' | 'followUp' } = {};
        if (input.text !== undefined) patch.text = str(input.text, 'text', 200_000);
        if (input.mode !== undefined) patch.mode = oneOf(input.mode, 'mode', ['steer', 'followUp'] as const);
        await h.send({ entry: await h.call(() => ctx.engine.editSteer!(id, str(input.steerId, 'steerId', 200, 1), patch)) });
        return true;
      }
      case 'steer-reorder': {
        only(input, ['orderedIds']);
        if (!ctx.engine.reorderSteer) fail('运行中引导队列不可用');
        if (!Array.isArray(input.orderedIds) || input.orderedIds.length > 200) fail('orderedIds must be an array of at most 200 ids');
        const orderedIds = input.orderedIds.map((value: unknown) => str(value, 'orderedIds[]', 200, 1));
        await h.send({ moved: await h.call(() => ctx.engine.reorderSteer!(id, orderedIds)) });
        return true;
      }
      case 'project-guidance': {
        if (!ctx.engine.projectGuidance) fail('项目偏好不可用');
        const action = oneOf(input.action, 'action', ['view','learning','routing','remember','revoke'] as const);
        only(input, action === 'view' ? ['action'] : ['action', action === 'learning' ? 'enabled' : action === 'routing' ? 'mode' : 'id']);
        const change = action === 'view' ? undefined : action === 'routing'
          ? {action, mode:oneOf(input.mode,'mode',['shadow','auto','off'] as const)} as const : action === 'learning'
          ? { action, enabled: bool(input.enabled, 'enabled') } as const : {action, id: str(input.id, 'id', 64, 64)} as const;
        await h.send(await h.call(() => ctx.engine.projectGuidance!(id, change)));
        return true;
      }
      case 'revoke-session-grants':
        only(input, []);
        if (!ctx.engine.revokeSessionGrants) fail('会话授权管理不可用');
        await h.call(() => ctx.engine.revokeSessionGrants!(id));
        await h.send({ ok: true });
        return true;
      case 'abort': only(input, []); await h.call(() => ctx.engine.abort(id)); await h.send({ ok: true }); return true;
      case 'continue': {
        only(input, ['turnId', 'modelId']);
        const turnId = input.turnId === undefined ? undefined : str(input.turnId, 'turnId', 200, 1);
        const modelId = input.modelId === undefined ? undefined : str(input.modelId, 'modelId', 300, 1);
        await h.send(await h.call(() => ctx.engine.continue(id, turnId, modelId))); return true;
      }
      case 'undo': {
        only(input, ['turnId', 'revision']);
        const turnId = str(input.turnId, 'turnId', 200, 1);
        const revision = input.revision === undefined ? undefined : str(input.revision, 'revision', 64, 64);
        await h.send(await h.call(() => ctx.engine.undo(id, turnId, revision)));
        return true;
      }
      case 'restore-file': {
        only(input, ['turnId', 'blockId', 'direction']);
        const turnId = str(input.turnId, 'turnId', 80, 1);
        const blockId = str(input.blockId, 'blockId', 32_780, 1);
        const direction = oneOf(input.direction, 'direction', ['restore', 'reapply'] as const);
        if (!ctx.engine.restoreFile) fail('逐文件还原不可用', 404);
        await h.send(await h.call(() => ctx.engine.restoreFile!(id, { turnId, blockId, direction })));
        return true;
      }
      default: only(input, []); await h.call(() => ctx.engine.compact(id)); await h.send({ ok: true }); return true;
    }
  }

  return {
    async handle(pathname, request, response, h) {
      if (!pathname.startsWith('/api/chat/')) return false;
      try {
        return await route(pathname, request.method ?? '', request, response, h);
      } catch (error) {
        if (error instanceof InputError) h.fail(error.status, error.message);
        throw error;
      }
    },
    close() {
      for (const stream of streams) stream.end();
      streams.clear();
      local?.stop();
    },
  };
}

/** Keep the last 1000 bus events for replay when the bus has no history of its own. */
function localBuffer(bus: EventBus) {
  const events: ChatEvent[] = [];
  let counter = 0;
  const stop = bus.subscribe((event) => {
    events.push(typeof event.seq === 'number' ? event : { ...event, seq: ++counter });
    if (events.length > 1000) events.shift();
  });
  return { since: (seq: number) => events.filter((event) => (event.seq ?? 0) > seq), stop };
}

/** Most recent first, unique (case-insensitive), at most 12. */
export function recentProjectsOf(entries: Array<{ project: string; at: string }>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of [...entries].sort((a, b) => b.at.localeCompare(a.at))) {
    const key = entry.project.toLowerCase();
    if (!entry.project || seen.has(key)) continue;
    seen.add(key);
    result.push(entry.project);
    if (result.length === 12) break;
  }
  return result;
}

// ---- secret masking ----

/** Show at most the first 3 and last 4 characters of a secret. */
export function maskKey(key: string): string {
  if (key === '') return '';
  if (key.length < 12) return '…';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
}

function isMasked(value: string): boolean { return value.includes('…'); }

/** Return the stored secret when the client echoed back its masked form; any other masked value is rejected. */
function keepSecret(incoming: string, stored: string | undefined, label: string): string {
  if (!isMasked(incoming)) return incoming;
  if (stored !== undefined && incoming === maskKey(stored)) return stored;
  throw new InputError(400, `${label} 是打码后的值，与已保存的不一致，请重新填写`);
}

function originOf(url: string): string {
  try { return new URL(url).origin.toLowerCase(); } catch { return ''; }
}

const sensitiveHeader = /auth|key|token|secret|cookie/i;

/** Mask the provider key and any credential-like header values. */
export function maskProvider(provider: CustomProvider): CustomProvider {
  const headers = Object.fromEntries(Object.entries(provider.headers ?? {}).map(([name, value]) => [name, sensitiveHeader.test(name) ? maskKey(value) : value]));
  return { ...provider, apiKey: maskKey(provider.apiKey), headers };
}

/** Undo masking on a provider sent back by the client. */
export function restoreProvider(incoming: CustomProvider, stored: CustomProvider | undefined): CustomProvider {
  const maskedHeaders = Object.entries(incoming.headers).some(([name, value]) => sensitiveHeader.test(name) && isMasked(value));
  if (stored && (isMasked(incoming.apiKey) || maskedHeaders) && originOf(stored.baseUrl) !== originOf(incoming.baseUrl)) {
    throw new InputError(400, '服务地址变了，请重新填写 API Key');
  }
  const headers = Object.fromEntries(Object.entries(incoming.headers).map(([name, value]) => [name, sensitiveHeader.test(name) ? keepSecret(value, stored?.headers?.[name], name) : value]));
  return { ...incoming, apiKey: keepSecret(incoming.apiKey, stored?.apiKey, 'apiKey'), headers };
}

/** Replace the password of a proxy URL such as http://user:pass@host with ***. */
export function maskProxy(proxy: string): string {
  try {
    const url = new URL(proxy);
    if (!url.password) return proxy;
    url.password = '***';
    return url.toString().replace(/\/$/, proxy.endsWith('/') ? '/' : '');
  } catch { return proxy; }
}

/** Mask channel credentials in bot settings. */
export function maskBot(bot: BotSettings): BotSettings {
  return { ...bot, channels: bot.channels.map((channel) => channel.kind === 'feishu'
    ? { ...channel, appSecret: maskKey(channel.appSecret) }
    : { ...channel, token: maskKey(channel.token), proxy: maskProxy(channel.proxy) }) };
}

/**
 * Undo masking on bot channels. A masked secret is restored only when exactly one stored secret of the same kind
 * (and, for Feishu, the same appId) masks to it; ambiguous or unknown masked values are rejected.
 */
export function restoreBot(incoming: BotSettings, stored: BotSettings): BotSettings {
  const unmask = (masked: string, candidates: string[], label: string): string => {
    if (!isMasked(masked)) return masked;
    const matches = [...new Set(candidates.filter((secret) => maskKey(secret) === masked))];
    if (matches.length === 1) return matches[0]!;
    throw new InputError(400, matches.length ? `${label} 有多个已保存的值都对应这个打码值，请重新填写` : `${label} 是打码后的值，与已保存的不一致，请重新填写`);
  };
  return {
    ...incoming,
    channels: incoming.channels.map((channel) => {
      if (channel.kind === 'feishu') {
        const candidates = stored.channels.flatMap((c) => (c.kind === 'feishu' && c.appId === channel.appId ? [c.appSecret] : []));
        return { ...channel, appSecret: unmask(channel.appSecret, candidates, '飞书 appSecret') };
      }
      const candidates = stored.channels.flatMap((c) => (c.kind === 'telegram' ? [c.token] : []));
      const proxies = stored.channels.flatMap((c) => (c.kind === 'telegram' && maskProxy(c.proxy) === channel.proxy ? [c.proxy] : []));
      const proxy = channel.proxy.includes(':***@') ? (proxies.length === 1 ? proxies[0]! : fail('代理地址里的密码是打码值，请重新填写')) : channel.proxy;
      return { ...channel, token: unmask(channel.token, candidates, 'Telegram token'), proxy };
    }),
  };
}

/** Settings leave the server only with bot secrets masked. */
export function maskSettings(settings: ChatSettings): ChatSettings {
  return { ...settings, bot: maskBot(settings.bot) };
}

/** Mask secrets inside events before they reach the browser. */
function maskEvent(event: ChatEvent): ChatEvent {
  return event.type === 'settings' ? { ...event, settings: maskSettings(event.settings) } : event;
}

// ---- input validation ----

function fail(message: string, status: 400 | 404 = 400): never { throw new InputError(status, message); }

const imageMimes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
const videoMimes = ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v'] as const;
const maxVideoFrames = 8;
/** Images plus video keyframes in one message; providers get stricter above 20 pictures per request. */
const maxPictures = 20;

function base64(value: unknown, name: string, max: number): string {
  const data = str(value, name, max, 1);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) fail(`${name} must be base64`);
  return data;
}

function obj(value: unknown, name: string): Body {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${name} must be an object`);
  return value as Body;
}

function only(body: Body, allowed: readonly string[], name = 'body'): void {
  for (const key of Object.keys(body)) if (!allowed.includes(key)) fail(`unexpected ${name} field: ${key}`);
}

function str(value: unknown, name: string, max: number, min = 0): string {
  if (typeof value !== 'string') fail(`${name} must be a string`);
  if (value.length > max) fail(`${name} is too long`);
  if (value.length < min) fail(`${name} must not be empty`);
  return value;
}

function strOrNull(value: unknown, name: string, max: number): string | null {
  return value === null ? null : str(value, name, max);
}

function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') fail(`${name} must be a boolean`);
  return value;
}

function int(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) fail(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function oneOf<T extends string>(value: unknown, name: string, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) fail(`${name} must be one of ${values.join(', ')}`);
  return value as T;
}

function strArray(value: unknown, name: string, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value) || value.length > maxItems) fail(`${name} must be an array of at most ${maxItems} strings`);
  return value.map((item, index) => str(item, `${name}[${index}]`, maxLength));
}

function record(value: unknown, name: string, maxEntries: number, maxLength: number): Record<string, string> {
  const input = obj(value, name);
  const entries = Object.entries(input);
  if (entries.length > maxEntries) fail(`${name} has too many entries`);
  return Object.fromEntries(entries.map(([key, item]) => [str(key, `${name} key`, 200, 1), str(item, `${name}.${key}`, maxLength)]));
}

/** An absolute local path without traversal; the engine performs the physical checks. */
function project(value: unknown): string {
  const path = str(value, 'project', 1000, 1);
  if (!isProjectPath(path)) fail('project must be an absolute local path');
  return path;
}

/** Absolute local path outside the default protected roots, no traversal, and on Windows no alternate data stream. */
function isProjectPath(path: string): boolean {
  return isPlatformAbsolute(path) && !(isWindows && /:/.test(path.slice(2))) && !path.split(/[\\/]/).includes('..') && inWorkZone(path);
}

function segment(encoded: string): string {
  let id: string;
  try { id = decodeURIComponent(encoded); } catch { fail('unknown id', 404); }
  if (!/^[\w.:-]{1,200}$/.test(id)) fail('unknown id', 404);
  return id;
}

function idBody(body: Body): string {
  only(body, ['id']);
  return str(body.id, 'id', 200, 1);
}

function conversationPatch(body: Body): Parameters<ChatEngine['updateConversation']>[1] {
  only(body, ['title', 'pinned', 'archived', 'modelId', 'autoRoute', 'permission', 'thinking', 'unread', 'project', 'expectedRevision']);
  const patch: Parameters<ChatEngine['updateConversation']>[1] = {};
  if (body.expectedRevision !== undefined) patch.expectedRevision = int(body.expectedRevision,'expectedRevision',0,Number.MAX_SAFE_INTEGER);
  if (body.title !== undefined) patch.title = str(body.title, 'title', 200);
  if (body.pinned !== undefined) patch.pinned = bool(body.pinned, 'pinned');
  if (body.archived !== undefined) patch.archived = bool(body.archived, 'archived');
  if (body.autoRoute !== undefined) patch.autoRoute = oneOf(body.autoRoute, 'autoRoute', ['manual','balanced','fast','deep'] as const);
  if (body.modelId !== undefined) patch.modelId = strOrNull(body.modelId, 'modelId', 300);
  if (body.permission !== undefined) patch.permission = oneOf(body.permission, 'permission', permissions);
  if (body.thinking !== undefined) patch.thinking = oneOf(body.thinking, 'thinking', thinkingLevels);
  if (body.unread !== undefined) patch.unread = bool(body.unread, 'unread');
  if (body.project !== undefined) patch.project = project(body.project);
  return patch;
}

function sendInput(body: Body): Parameters<ChatEngine['send']>[1] {
  // `mode` / `clientMsgId` are the plan's own spellings of `delivery` / `requestId`, normalised here to the
  // engine's fields; `coalesce` sets the boundary size. An unknown value of any of them is refused rather
  // than silently defaulted, and an explicit `delivery` / `requestId` wins over the alias.
  only(body, ['text', 'attachments', 'delivery', 'excludedSkills', 'requestId', 'mode', 'clientMsgId', 'coalesce', 'planAction', 'questionId', 'knowledgeLibraryIds', 'scope']);
  const message: Parameters<ChatEngine['send']>[1] = { text: str(body.text, 'text', 200_000) };
  if (body.scope !== undefined) {
    message.scope = oneOf(body.scope, 'scope', ['read', 'main', 'read-main'] as const);
    if (body.planAction !== undefined || body.questionId !== undefined || body.mode !== undefined ||
        body.delivery !== undefined || body.coalesce !== undefined) fail('本轮范围只能用于普通发送');
  }
  if (body.knowledgeLibraryIds !== undefined) {
    if (body.planAction !== undefined || body.questionId !== undefined) fail('计划决定和定向回答不能附加知识库');
    message.knowledgeLibraryIds = strArray(body.knowledgeLibraryIds, 'knowledgeLibraryIds', 8, 160);
  }
  if (body.questionId !== undefined) {
    if (body.planAction !== undefined) fail('不能同时提交计划决定和定向回答');
    message.questionId = str(body.questionId, 'questionId', 200, 1);
  }
  if (body.planAction !== undefined) {
    const action = obj(body.planAction, 'planAction');
    only(action, ['kind', 'turnId'], 'planAction');
    message.planAction = { kind: oneOf(action.kind, 'planAction.kind', ['approve', 'dismiss'] as const),
      turnId: str(action.turnId, 'planAction.turnId', 200, 1) };
  }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (body.requestId !== undefined) {
    if (typeof body.requestId !== 'string' || !uuid.test(body.requestId)) fail('requestId must be a UUID');
    message.requestId = body.requestId.toLowerCase();
  }
  if (body.clientMsgId !== undefined) {
    if (typeof body.clientMsgId !== 'string' || !uuid.test(body.clientMsgId)) fail('clientMsgId must be a UUID');
    if (message.requestId === undefined) message.requestId = body.clientMsgId.toLowerCase();
  }
  if (body.mode !== undefined) {
    const mode = oneOf(body.mode, 'mode', ['steer', 'queue'] as const);
    if (body.delivery === undefined) message.delivery = mode === 'queue' ? 'followUp' : 'steer';
  }
  if (body.coalesce !== undefined) message.coalesce = oneOf(body.coalesce, 'coalesce', ['all', 'one'] as const);
  if (body.excludedSkills !== undefined) {
    if (!Array.isArray(body.excludedSkills) || body.excludedSkills.length > 64) fail('excludedSkills must be an array of at most 64 names');
    message.excludedSkills=body.excludedSkills.map(name=>str(name,'skill name',64,1));
  }
  if (body.attachments !== undefined) {
    if (!Array.isArray(body.attachments) || body.attachments.length > 20) fail('attachments must be an array of at most 20 items');
    if (body.attachments.length && message.questionId !== undefined) fail('定向回答不能包含附件');
    message.attachments = body.attachments.map((item, index): Attachment => {
      const a = obj(item, `attachments[${index}]`);
      const at = a.textOffset === undefined ? undefined : int(a.textOffset, 'textOffset', 0, message.text.length);
      if (at && /[\uD800-\uDBFF]/.test(message.text[at - 1]!) && /[\uDC00-\uDFFF]/.test(message.text[at] ?? '')) fail('附件位置不能拆开字符');
      const position = at === undefined ? {} : {textOffset:at};
      if (a.kind === 'file') {
        only(a, ['kind', 'path', 'textOffset'], 'attachment');
        return { kind: 'file', path: str(a.path, 'attachment path', 4000, 1), ...position };
      }
      if (a.kind === 'image') {
        only(a, ['kind', 'name', 'mime', 'dataBase64', 'path', 'width', 'height', 'reference','textOffset'], 'attachment');
        const image: Extract<Attachment, { kind: 'image' }> = { kind: 'image', name: str(a.name, 'attachment name', 200), mime: oneOf(a.mime, 'attachment mime', imageMimes), dataBase64: base64(a.dataBase64, 'attachment data', 15_000_000) };
        if (typeof a.reference === 'string' && /^@图片[1-9]\d{0,5}$/u.test(a.reference)) image.reference = a.reference;
        if (a.path !== undefined) image.path = str(a.path, 'attachment path', 4000, 1);
        if (a.width !== undefined) image.width = int(a.width, 'attachment width', 1, 8000);
        if (a.height !== undefined) image.height = int(a.height, 'attachment height', 1, 8000);
        return { ...image, ...position };
      }
      if (a.kind === 'video') {
        only(a, ['kind', 'name', 'mime', 'path', 'sizeBytes', 'durationSec', 'frames', 'original','textOffset'], 'attachment');
        if (!Array.isArray(a.frames) || a.frames.length > maxVideoFrames) fail(`video frames must be an array of at most ${maxVideoFrames} items`);
        const durationSec = a.durationSec;
        if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec < 0) fail('video durationSec must be a non-negative number');
        const frames = a.frames.map((raw, i): VideoFrame => {
          const frame = obj(raw, `frames[${i}]`);
          only(frame, ['atSec', 'mime', 'dataBase64'], 'frame');
          const atSec = frame.atSec;
          if (typeof atSec !== 'number' || !Number.isFinite(atSec) || atSec < 0) fail('frame atSec must be a non-negative number');
          return { atSec, mime: oneOf(frame.mime, 'frame mime', ['image/jpeg'] as const), dataBase64: base64(frame.dataBase64, 'frame data', 2_000_000) };
        });
        let original: { scope: string; dataBase64: string } | undefined;
        if (a.original !== undefined) {
          const upload = obj(a.original, 'original');
          only(upload, ['scope', 'dataBase64'], 'original');
          original = { scope: str(upload.scope, 'video destination', 64, 64), dataBase64: base64(upload.dataBase64, 'video data', MAX_VIDEO_BASE64) };
        }
        return {
          ...position, ...(original ? { original } : {}), kind: 'video', name: str(a.name, 'attachment name', 200), mime: oneOf(a.mime, 'attachment mime', videoMimes),
          path: str(a.path, 'attachment path', 4000, 1), sizeBytes: int(a.sizeBytes, 'video sizeBytes', 0, Number.MAX_SAFE_INTEGER), durationSec, frames,
        };
      }
      return fail('attachment kind must be file, image or video');
    });
    if (message.attachments.filter(a => a.kind === 'video' && a.original).length > 2) fail('一条消息最多两个原视频');
    const pictures = message.attachments.reduce((n, a) => n + (a.kind === 'image' ? 1 : a.kind === 'video' ? a.frames.length : 0), 0);
    if (pictures > maxPictures) fail(`一条消息最多 ${maxPictures} 张图片（含视频关键帧）`);
  }
  if (message.planAction) {
    if (message.text !== '' || message.attachments?.length) fail('计划决定只接受空文本，不能包含附件');
  } else if (message.questionId !== undefined) {
    if (!message.text.trim()) fail('回答不能为空');
  } else if (message.text.trim() === '' && !message.attachments?.length) fail('text must not be empty');
  if (body.delivery !== undefined) message.delivery = oneOf(body.delivery, 'delivery', ['steer', 'followUp'] as const);
  return message;
}

/** Validate a partial settings object, merging nested sections with the current values. */
function settingsPatch(body: Body, current: ChatSettings): Partial<ChatSettings> {
  only(body, ['defaultModelId', 'permission', 'thinking', 'theme', 'language', 'fontSize', 'sendKey', 'shell', 'commandAllowlist', 'protectedRoots', 'subagents', 'learning', 'compaction', 'engine', 'cron', 'bot', 'media', 'steer', 'composer', 'features']);
  const patch: Partial<ChatSettings> = {};
  if (body.features !== undefined) {
    const f = obj(body.features, 'features');
    only(f, FEATURE_FLAG_NAMES, 'features');
    const next = { ...defaultFeatureFlags(), ...current.features };
    for (const name of FEATURE_FLAG_NAMES) if (f[name] !== undefined) next[name] = bool(f[name], `features.${name}`);
    patch.features = next;
  }
  if (body.steer !== undefined) {
    const s = obj(body.steer, 'steer');
    only(s, ['preempt', 'preemptDebounceMs', 'preemptTimeoutMs', 'pendingApproval'], 'steer');
    const next = { ...(current.steer ?? { preempt: 'auto', preemptDebounceMs: 400 }) };
    if (s.preempt !== undefined) next.preempt = oneOf(s.preempt, 'steer.preempt', ['auto', 'boundary'] as const);
    if (s.preemptDebounceMs !== undefined) next.preemptDebounceMs = int(s.preemptDebounceMs, 'steer.preemptDebounceMs', 0, 60_000);
    if (s.preemptTimeoutMs !== undefined) next.preemptTimeoutMs = int(s.preemptTimeoutMs, 'steer.preemptTimeoutMs', 1, 60_000);
    if (s.pendingApproval !== undefined) next.pendingApproval = oneOf(s.pendingApproval, 'steer.pendingApproval', ['cancel', 'keep'] as const);
    patch.steer = next;
  }
  if (body.composer !== undefined) {
    const c = obj(body.composer, 'composer');
    only(c, ['whileRunning'], 'composer');
    if (c.whileRunning !== undefined) patch.composer = { ...current.composer, whileRunning: oneOf(c.whileRunning, 'composer.whileRunning', ['steer', 'queue'] as const) };
  }
  if (body.defaultModelId !== undefined) patch.defaultModelId = strOrNull(body.defaultModelId, 'defaultModelId', 300);
  if (body.permission !== undefined) patch.permission = oneOf(body.permission, 'permission', permissions);
  if (body.thinking !== undefined) patch.thinking = oneOf(body.thinking, 'thinking', thinkingLevels);
  if (body.language !== undefined) patch.language = oneOf(body.language, 'language', ['zh-CN','en'] as const);
  if (body.theme !== undefined) patch.theme = oneOf(body.theme, 'theme', ['system', 'light', 'dark'] as const);
  if (body.fontSize !== undefined) patch.fontSize = int(body.fontSize, 'fontSize', 10, 32);
  if (body.sendKey !== undefined) patch.sendKey = oneOf(body.sendKey, 'sendKey', ['enter', 'ctrl-enter'] as const);
  if (body.shell !== undefined) patch.shell = oneOf(body.shell, 'shell', ['powershell', 'bash'] as const);
  if (body.commandAllowlist !== undefined) patch.commandAllowlist = strArray(body.commandAllowlist, 'commandAllowlist', 500, 200);
  if (body.protectedRoots !== undefined) {
    const roots = normalizeProtectedRoots(strArray(body.protectedRoots, 'protectedRoots', 100, 1000));
    if (!roots) fail(isWindows ? 'protectedRoots entries must be absolute paths such as C:\\Windows' : 'protectedRoots entries must be absolute paths such as /etc');
    patch.protectedRoots = withProtectedFloor(roots);
  }
  if (body.subagents !== undefined) {
    const s = obj(body.subagents, 'subagents');
    only(s, ['enabled', 'maxParallel', 'models', 'agents', 'verifyGate'], 'subagents');
    const next = { ...current.subagents };
    if (s.enabled !== undefined) next.enabled = bool(s.enabled, 'subagents.enabled');
    if (s.maxParallel !== undefined) next.maxParallel = int(s.maxParallel, 'subagents.maxParallel', 1, Number.MAX_SAFE_INTEGER);
    if (s.models !== undefined) next.models = record(s.models, 'subagents.models', 50, 300);
    if (s.agents !== undefined) {
      const agents = obj(s.agents, 'subagents.agents');
      if (Object.keys(agents).length > 100) fail('subagents.agents has too many entries');
      for (const [name, on] of Object.entries(agents)) {
        if (!/^[\w.-]{1,64}$/.test(name)) fail('subagents.agents keys must be agent names');
        bool(on, `subagents.agents.${name}`);
      }
      next.agents = agents as Record<string, boolean>;
    }
    if (s.verifyGate !== undefined) next.verifyGate = bool(s.verifyGate, 'subagents.verifyGate');
    patch.subagents = next;
  }
  if (body.learning !== undefined) {
    const s = obj(body.learning, 'learning');
    only(s, ['memory', 'skills', 'review', 'correctionsOnly', 'reviewModelId', 'nudgeInterval', 'memoryTokenBudget', 'requireAudienceApproval'], 'learning');
    const next = { ...current.learning };
    if (s.memory !== undefined) next.memory = bool(s.memory, 'learning.memory');
    if (s.skills !== undefined) next.skills = bool(s.skills, 'learning.skills');
    if (s.review !== undefined) next.review = bool(s.review, 'learning.review');
    if (s.correctionsOnly !== undefined) next.correctionsOnly = bool(s.correctionsOnly, 'learning.correctionsOnly');
    if (s.reviewModelId !== undefined) next.reviewModelId = strOrNull(s.reviewModelId, 'learning.reviewModelId', 300);
    if (s.requireAudienceApproval !== undefined) next.requireAudienceApproval = bool(s.requireAudienceApproval, 'learning.requireAudienceApproval');
    if (s.memoryTokenBudget !== undefined) next.memoryTokenBudget = int(s.memoryTokenBudget, 'learning.memoryTokenBudget', 1, 32768);
    if (s.nudgeInterval !== undefined) next.nudgeInterval = int(s.nudgeInterval, 'learning.nudgeInterval', 0, 10_000);
    patch.learning = next;
  }
  if (body.compaction !== undefined) {
    const s = obj(body.compaction, 'compaction');
    only(s, ['enabled', 'thresholdPercent'], 'compaction');
    const next = { ...current.compaction };
    if (s.enabled !== undefined) next.enabled = bool(s.enabled, 'compaction.enabled');
    if (s.thresholdPercent !== undefined) next.thresholdPercent = int(s.thresholdPercent, 'compaction.thresholdPercent', 10, 100);
    patch.compaction = next;
  }
  if (body.engine !== undefined) {
    const s = obj(body.engine, 'engine');
    only(s, ['shellTimeoutSec', 'allowNonUtf8Edits', 'postEditTypeCheck', 'fallbackModelId', 'fallbackAfter', 'turnBudgetTokens'], 'engine');
    const next = { ...current.engine };
    if (s.shellTimeoutSec !== undefined) next.shellTimeoutSec = int(s.shellTimeoutSec, 'engine.shellTimeoutSec', 1, 86_400);
    if (s.allowNonUtf8Edits !== undefined) next.allowNonUtf8Edits = bool(s.allowNonUtf8Edits, 'engine.allowNonUtf8Edits');
    if (s.postEditTypeCheck !== undefined) next.postEditTypeCheck = bool(s.postEditTypeCheck, 'engine.postEditTypeCheck');
    if (s.fallbackModelId !== undefined) next.fallbackModelId = strOrNull(s.fallbackModelId, 'engine.fallbackModelId', 300);
    if (s.turnBudgetTokens !== undefined) next.turnBudgetTokens = int(s.turnBudgetTokens, 'engine.turnBudgetTokens', 0, 1_000_000_000);
    if (s.fallbackAfter !== undefined) next.fallbackAfter = int(s.fallbackAfter, 'engine.fallbackAfter', 1, 20);
    patch.engine = next;
  }
  if (body.cron !== undefined) {
    const s = obj(body.cron, 'cron');
    only(s, ['enabled'], 'cron');
    patch.cron = { ...current.cron, ...(s.enabled !== undefined ? { enabled: bool(s.enabled, 'cron.enabled') } : {}) };
  }
  if (body.bot !== undefined) patch.bot = botPatch(obj(body.bot, 'bot'), current.bot);
  if (body.media !== undefined) {
    const s = obj(body.media, 'media');
    only(s, ['projectsRoot'], 'media');
    const root = s.projectsRoot === null || s.projectsRoot === '' ? null : str(s.projectsRoot, 'media.projectsRoot', 1000, 1);
    if (root !== null && (!isProjectPath(root) || !inWorkZone(root, patch.protectedRoots ?? current.protectedRoots))) fail('media.projectsRoot must be an absolute local path outside the protected roots');
    patch.media = { projectsRoot: root };
  }
  return patch;
}

/** Optional per-channel fields shared by every bot channel kind. */
function channelExtras(c: Body): { broadcastGroups?: boolean; id?: string } {
  return {
    ...(c.broadcastGroups !== undefined ? { broadcastGroups: bool(c.broadcastGroups, 'broadcastGroups') } : {}),
    ...(c.id !== undefined ? { id: str(c.id, 'id', 100) } : {}),
  };
}

/** Validate partial bot settings and return the full merged object with secrets restored. */
function botPatch(body: Body, current: BotSettings): BotSettings {
  only(body, ['enabled', 'name', 'persona', 'modelId', 'project', 'channels', 'access'], 'bot');
  const next: BotSettings = { ...current };
  if (body.enabled !== undefined) next.enabled = bool(body.enabled, 'bot.enabled');
  if (body.name !== undefined) next.name = str(body.name, 'bot.name', 100);
  if (body.persona !== undefined) next.persona = str(body.persona, 'bot.persona', 20_000);
  if (body.modelId !== undefined) next.modelId = strOrNull(body.modelId, 'bot.modelId', 300);
  if (body.project !== undefined) next.project = body.project === '' ? '' : project(body.project);
  if (body.access !== undefined) next.access = oneOf(body.access, 'bot.access', ['read', 'edit'] as const);
  if (body.channels !== undefined) {
    if (!Array.isArray(body.channels) || body.channels.length > 10) fail('bot.channels must be an array of at most 10 items');
    next.channels = body.channels.map((item, index): BotSettings['channels'][number] => {
      const c = obj(item, `bot.channels[${index}]`);
      const allowUsers = strArray(c.allowUsers, 'allowUsers', 500, 200);
      if (c.kind === 'feishu') {
        only(c, ['kind', 'enabled', 'appId', 'appSecret', 'allowUsers', 'broadcastGroups', 'id'], 'channel');
        return { kind: 'feishu', enabled: bool(c.enabled, 'enabled'), appId: str(c.appId, 'appId', 200), appSecret: str(c.appSecret, 'appSecret', 500), allowUsers, ...channelExtras(c) };
      }
      if (c.kind === 'telegram') {
        only(c, ['kind', 'enabled', 'token', 'proxy', 'allowUsers', 'broadcastGroups', 'id'], 'channel');
        return { kind: 'telegram', enabled: bool(c.enabled, 'enabled'), token: str(c.token, 'token', 500), proxy: str(c.proxy, 'proxy', 500), allowUsers, ...channelExtras(c) };
      }
      return fail('channel kind must be feishu or telegram');
    });
  }
  return restoreBot(next, current);
}

/** Validate a complete custom provider definition. */
function providerInput(body: Body): CustomProvider {
  only(body, ['id', 'name', 'template', 'api', 'baseUrl', 'apiKey', 'headers', 'models', 'enabled', 'nativeVideo']);
  const id = str(body.id, 'id', 64, 1);
  if (!/^[A-Za-z0-9][\w-]*$/.test(id)) fail('id may contain letters, digits, _ and -');
  const baseUrl = str(body.baseUrl, 'baseUrl', 500, 1);
  let url: URL;
  try { url = new URL(baseUrl); } catch { fail('baseUrl must be a URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('baseUrl must use http or https');
  if (!Array.isArray(body.models) || body.models.length > 500) fail('models must be an array of at most 500 items');
  const models = body.models.map((item, index): CustomProvider['models'][number] => {
    const m = obj(item, `models[${index}]`);
    only(m, ['id', 'label', 'contextWindow', 'maxOutputTokens', 'reasoning', 'vision', 'video', 'toolCall', 'manual', 'sources'], 'model');
    const model: CustomProvider['models'][number] = { id: str(m.id, 'model id', 300, 1) };
    if (m.label !== undefined) model.label = str(m.label, 'model label', 200);
    if (m.contextWindow !== undefined) model.contextWindow = int(m.contextWindow, 'contextWindow', 1, 100_000_000);
    if (m.maxOutputTokens !== undefined) model.maxOutputTokens = int(m.maxOutputTokens, 'maxOutputTokens', 1, 100_000_000);
    if (m.reasoning !== undefined) model.reasoning = bool(m.reasoning, 'reasoning');
    if (m.vision !== undefined) model.vision = bool(m.vision, 'vision');
    if (m.video !== undefined) model.video = bool(m.video, 'video');
    if (m.toolCall !== undefined) model.toolCall = bool(m.toolCall, 'toolCall');
    if (m.manual !== undefined) model.manual = bool(m.manual, 'manual');
    if (m.sources !== undefined) {
      const out: NonNullable<CustomProvider['models'][number]['sources']> = {};
      for (const [key, value] of Object.entries(obj(m.sources, 'sources'))) {
        const field = oneOf(key, 'sources key', ['contextWindow', 'maxOutputTokens', 'vision', 'video', 'toolCall', 'reasoning'] as const);
        out[field] = oneOf(value, `sources.${key}`, ['auto', 'user'] as const);
      }
      model.sources = out;
    }
    return model;
  });
  return {
    id, name: str(body.name, 'name', 100, 1), template: oneOf(body.template, 'template', templateIds), api: oneOf(body.api, 'api', apis),
    ...(body.nativeVideo !== undefined ? { nativeVideo: bool(body.nativeVideo, 'nativeVideo') } : {}),
    baseUrl, apiKey: str(body.apiKey, 'apiKey', 4000), headers: record(body.headers ?? {}, 'headers', 50, 4000), models, enabled: bool(body.enabled, 'enabled'),
  };
}

/**
 * An unsaved provider from the settings form with masked secrets restored from the saved provider of the same id
 * (only on the same origin, as for save). Field validation happens in the catalog.
 */
function draftProvider(input: Body, stored: CustomProvider[]): Body {
  only(input, ['id', 'name', 'template', 'api', 'baseUrl', 'apiKey', 'headers', 'models', 'enabled', 'nativeVideo'], 'provider');
  const id = input.id === undefined ? '' : str(input.id, 'id', 64);
  const apiKey = input.apiKey === undefined ? '' : str(input.apiKey, 'apiKey', 4000);
  const headers = input.headers === undefined ? {} : record(input.headers, 'headers', 50, 4000);
  const restored = restoreProvider({ ...(input as unknown as CustomProvider), baseUrl: str(input.baseUrl, 'baseUrl', 1000), apiKey, headers }, stored.find((p) => p.id === id));
  return { ...input, apiKey: restored.apiKey, headers: restored.headers };
}

const timeOfDay = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** Validate a cron job draft; scheduler-owned fields are rejected. */
function cronInput(body: Body): Partial<CronJob> {
  only(body, ['id', 'name', 'prompt', 'schedule', 'timeZone', 'enabled', 'project', 'modelId', 'access', 'overlap', 'timeoutMinutes', 'deliver', 'conversationId']);
  const job: Partial<CronJob> = {};
  if (body.id !== undefined) job.id = str(body.id, 'id', 200, 1);
  if (body.name !== undefined) job.name = str(body.name, 'name', 200, 1);
  if (body.prompt !== undefined) job.prompt = str(body.prompt, 'prompt', 50_000, 1);
  if (body.schedule !== undefined) job.schedule = schedule(obj(body.schedule, 'schedule'));
  if (body.timeZone !== undefined) job.timeZone = str(body.timeZone, 'timeZone', 100, 1);
  if (body.enabled !== undefined) job.enabled = bool(body.enabled, 'enabled');
  if (body.project !== undefined) job.project = project(body.project);
  if (body.modelId !== undefined) job.modelId = strOrNull(body.modelId, 'modelId', 300);
  if (body.access !== undefined) job.access = oneOf(body.access, 'access', ['read', 'edit'] as const);
  if (body.overlap !== undefined) job.overlap = oneOf(body.overlap, 'overlap', ['skip', 'queue'] as const);
  if (body.timeoutMinutes !== undefined) job.timeoutMinutes = int(body.timeoutMinutes, 'timeoutMinutes', 1, 1440);
  if (body.deliver !== undefined) job.deliver = oneOf(body.deliver, 'deliver', ['conversation', 'bot'] as const);
  if (body.conversationId !== undefined) job.conversationId = strOrNull(body.conversationId, 'conversationId', 200);
  return job;
}

function schedule(s: Body): CronSchedule {
  switch (s.type) {
    case 'once': {
      only(s, ['type', 'at'], 'schedule');
      const at = str(s.at, 'schedule.at', 100, 1);
      if (Number.isNaN(Date.parse(at))) fail('schedule.at must be a date');
      return { type: 'once', at };
    }
    case 'interval': only(s, ['type', 'everyMinutes'], 'schedule'); return { type: 'interval', everyMinutes: int(s.everyMinutes, 'schedule.everyMinutes', 1, 525_600) };
    case 'daily': {
      only(s, ['type', 'time'], 'schedule');
      const time = str(s.time, 'schedule.time', 5);
      if (!timeOfDay.test(time)) fail('schedule.time must be HH:MM');
      return { type: 'daily', time };
    }
    case 'weekly': {
      only(s, ['type', 'time', 'weekdays'], 'schedule');
      const time = str(s.time, 'schedule.time', 5);
      if (!timeOfDay.test(time)) fail('schedule.time must be HH:MM');
      if (!Array.isArray(s.weekdays) || s.weekdays.length === 0 || s.weekdays.length > 7) fail('schedule.weekdays must list 1 to 7 days');
      return { type: 'weekly', time, weekdays: s.weekdays.map((day) => int(day, 'weekday', 0, 6)) };
    }
    case 'cron': only(s, ['type', 'expression'], 'schedule'); return { type: 'cron', expression: str(s.expression, 'schedule.expression', 200, 1) };
    default: return fail('schedule.type is invalid');
  }
}

// ---- file suggestions ----

/** Score a fuzzy subsequence match of query in path; null when not all characters appear in order. */
export function fuzzyScore(path: string, query: string): number | null {
  const p = path.toLowerCase();
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (q === '') return 0;
  let score = 0;
  let previous = -2;
  let from = 0;
  for (const ch of q) {
    const at = p.indexOf(ch, from);
    if (at < 0) return null;
    score += 1;
    if (at === previous + 1) score += 5;
    if (at === 0 || '/\\_-. '.includes(p[at - 1] ?? '')) score += 8;
    previous = at;
    from = at + 1;
  }
  const base = p.slice(p.lastIndexOf('/') + 1);
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  if (stem === q || base === q) score += 40;
  if (base.startsWith(q)) score += 30;
  if (base.includes(q)) score += 50;
  else if (p.includes(q)) score += 20;
  return score - p.length * 0.1 - (p.split('/').length - 1);
}

/** Walk a project (depth 8, 20k entries, common build folders skipped) and rank paths for a query. */
export async function suggestFiles(project: string, query: string, limits: { depth?: number; entries?: number; results?: number } = {}): Promise<SuggestedFile[]> {
  const maxDepth = limits.depth ?? 8, maxEntries = limits.entries ?? 20_000, maxResults = limits.results ?? 50;
  if (typeof project !== 'string' || !isProjectPath(project)) {
    throw Object.assign(new Error('项目目录须为绝对路径'), { status: 400 });
  }
  const root = pathApi.resolve(project);
  let physical: string;
  try { physical = await realpath(root); } catch { throw Object.assign(new Error('项目目录不存在'), { status: 404 }); }
  if (!samePath(physical, root) || !(await lstat(root)).isDirectory()) throw Object.assign(new Error('项目须为实际目录'), { status: 400 });
  const found: SuggestedFile[] = [];
  const queue: Array<{ directory: string; rel: string; depth: number }> = [{ directory: root, rel: '', depth: 0 }];
  walk: while (queue.length > 0) {
    const { directory, rel, depth } = queue.shift()!;
    if (rel !== '') {
      try { canonicalFile(root, directory); } catch { continue; }
    }
    let handle;
    try { handle = await opendir(directory); } catch { continue; }
    for await (const entry of handle) {
      if (entry.isSymbolicLink()) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirectories.has(entry.name)) continue;
        found.push({ path, kind: 'folder' });
        if (depth + 1 < maxDepth) queue.push({ directory: pathApi.join(directory, entry.name), rel: path, depth: depth + 1 });
      } else if (entry.isFile()) {
        found.push({ path, kind: 'file' });
      } else continue;
      if (found.length >= maxEntries) break walk;
    }
  }
  const scored = found.flatMap((file) => { const score = fuzzyScore(file.path, query); return score === null ? [] : [{ file, score }]; });
  scored.sort((a, b) => b.score - a.score || a.file.path.length - b.file.path.length || a.file.path.localeCompare(b.file.path));
  return scored.slice(0, maxResults).map((item) => item.file);
}
