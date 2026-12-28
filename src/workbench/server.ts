/** Serve the frozen local workbench UI, its capability-bound task API and the chat API. */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { physicalEntries } from '../chat/native-engine.ts';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { redact } from '../security/policy.ts';
import { fileURLToPath } from 'node:url';
import { listProjectFolders } from './folders.ts';
import { listFiles, previewFile, previewHtml, downloadFile, mediaFile, openLocalFile, projectBranch, projectDiff } from './explorer.ts';
import type { ChatHttp, ChatHttpContext, ChatHttpHelpers } from '../chat/http.ts';
import { loadMiniApps, miniAppPrefix, type MiniApps } from '../plugins/miniapps.ts';

export type WorkbenchAction = 'approve' | 'run' | 'verify' | 'accept' | 'followup' | 'cancel' | 'rework' | 'reconcile';

export interface WorkbenchController {
  hasActiveTasks?(): boolean;
  list(): unknown | Promise<unknown>;
  inspect(id: string): unknown | Promise<unknown>;
  create(args: Record<string, unknown>): unknown | Promise<unknown>;
  act(id: string, action: WorkbenchAction, args: Record<string, unknown>): unknown | Promise<unknown>;
}

export interface StartWorkbenchOptions {
  /**
   * Defaults to HARNESS_PORT, then HARNESS_WORKBENCH_PORT, then 17321 (0 picks a free port); a busy port falls forward
   * 9 times (20 times with HARNESS_DESKTOP=1, whose window origin and localStorage depend on the port), then to 0.
   */
  port?: number;
  /** Chat stack served under /api/chat/*; omitted means those routes return 404. */
  chat?: ChatHttpContext;
  /** Desktop only. Signed static assets can be served while the API warms up. */
  initializeChat?: () => Promise<ChatHttpContext>;
  /** SSE keep-alive interval, 15 seconds unless a test shortens it. */
  ssePingMs?: number;
  desktopUpdateKey?: string;
}

export interface WorkbenchHandle {
  apiReady?: Promise<void>;
  url: string;
  close(): Promise<void>;
}

class HttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 500;

  constructor(status: HttpError['status'], message: string) {
    super(message);
    this.status = status;
  }
}

/** Let the controller select the HTTP status for an expected business failure. */
export class WorkbenchApiError extends HttpError {
  constructor(status: 400 | 404 | 409, message: string) {
    super(status, message);
  }
}

const host = '127.0.0.1';
const defaultPort = 17321;
const maximumBodyBytes = 1_048_576;
const maximumAssetBytes = 5 * 1024 * 1024;
const sourceDirectory = dirname();
const workbenchDirectory = resolve(sourceDirectory, '../../workbench');
const contentTypes: ReadonlyMap<string, string> = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
]);
const classicAssets = ['app.js', 'app.css', 'explorer.js', 'explorer.css'];

type Asset = { data: Buffer; type: string };

/** Ports that browsers and fetch refuse to contact (WHATWG Fetch "bad port" list). */
const blockedPorts = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
export function isBlockedHttpPort(port: number): boolean { return blockedPorts.has(port); }

/** Return the directory containing this source file without relying on import.meta.dirname. */
function dirname(): string {
  const pathname = fileURLToPath(import.meta.url);
  return pathname.slice(0, Math.max(pathname.lastIndexOf('/'), pathname.lastIndexOf('\\')));
}

/** Resolve the requested or configured port before any socket is opened. */
function initialPort(requested: number | undefined): number {
  const configured = process.env.HARNESS_PORT || process.env.HARNESS_WORKBENCH_PORT;
  const port = requested ?? (configured !== undefined && configured !== '' ? Number(configured) : defaultPort);
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error('workbench port must be an integer from 0 to 65535');
  }
  return port;
}

/** Start a loopback server and return its one-time browser entry URL. */
export async function startWorkbench(controller: WorkbenchController, options?: StartWorkbenchOptions): Promise<WorkbenchHandle> {
  return serveWorkbench(controller, await loadStaticFiles(), options);
}

/** Keep the exact bytes checked by the desktop renderer for the lifetime of its server. */
export async function prepareDesktopWorkbench() {
  const assets = await loadStaticFiles();
  const entry = assets.get('index.html');
  if (!entry || !entry.data.length) throw new Error('无法核对工作台首页');
  return {
    entry: entry.data.toString('base64'),
    start: (controller: WorkbenchController, options: StartWorkbenchOptions) => serveWorkbench(controller, assets, options),
  };
}

/** Bind only after the caller has authorized the frozen assets. */
async function serveWorkbench(controller: WorkbenchController, assets: Map<string, Asset>, options?: StartWorkbenchOptions): Promise<WorkbenchHandle> {
  const port = initialPort(options?.port);
  const capability = randomBytes(32).toString('hex');
  const state:{context?:ChatHttpContext; chat:ChatHttp|null; apps:MiniApps|null}={chat:null,apps:null};
  async function attach(context:ChatHttpContext) {
    const [apps,api]=await Promise.all([loadMiniApps(),import('../chat/http.ts')]);
    // Commit the three dependencies together. No request can see a partial stack.
    state.chat=api.createChatHttp(context,{pingMs:options?.ssePingMs});
    state.context=context;
    state.apps=apps;
  }
  if(options?.chat)await attach(options.chat);
  let apiReady:Promise<void>|undefined;
  let startWarmup:(()=>void)|undefined;
  const active = new Set<Promise<void>>();
  const writes = new Set<Promise<void>>();
  const updateKey = options?.desktopUpdateKey;
  let updating = false;
  const server = createServer((request, response) => {
    if (request.url === '/api/desktop-update' && updateKey) {
      const received = request.headers['x-trutina-update'];
      const token = typeof received === 'string' ? Buffer.from(received) : Buffer.alloc(0);
      if (request.headers.host !== expectedHost(response) || token.length !== updateKey.length || !timingSafeEqual(token, Buffer.from(updateKey))) {
        sendJson(403, { error: '仅桌面宿主可准备更新' }, response, request);
      } else if (request.method === 'DELETE') {
        updating = false;
        state.context?.engine.setDesktopUpdatePending?.(false);
        sendJson(200, { ok: true }, response, request);
      } else if (request.method !== 'POST') {
        sendJson(405, { error: 'method not allowed' }, response, request);
      } else if (updating || writes.size || controller.hasActiveTasks?.() || state.context?.engine.setDesktopUpdatePending?.(true) !== true) {
        sendJson(409, { error: '有任务或请求尚未结束，请完成后再更新' }, response, request);
      } else {
        updating = true;
        sendJson(200, { ok: true }, response, request);
      }
      return;
    }
    // The long-lived chat subscription posts its resume cursor, but never mutates state.
    const chatSubscription = request.method === 'POST' && request.url === '/api/chat/events';
    const writesApi = !chatSubscription && request.url?.startsWith('/api/') && !['GET', 'HEAD'].includes(request.method ?? '');
    if (updating && writesApi) { sendJson(409, { error: '应用正在更新，请重新打开后继续' }, response, request); return; }
    const serve=()=>handleRequest(controller,state.chat,capability,assets,state.apps,request,response,state.context);
    // Do not replay mutations after a delayed boot or after their caller has gone away.
    const pending=apiReady&&!state.context;
    if(pending&&writesApi){sendJson(409,{error:'服务正在初始化，请稍后重试'},response,request);return;}
    if(pending && startWarmup){
      // The first document is already attested. Flush it before module evaluation
      // monopolizes the event loop. An API-first client must never wait for a page.
      if(request.method==='GET' && request.url==='/')response.once('finish',startWarmup);
      else if(request.url?.startsWith('/api/')||request.url?.startsWith(miniAppPrefix))startWarmup();
    }
    const work = pending && (request.url?.startsWith('/api/')||request.url?.startsWith(miniAppPrefix))
      ? apiReady!.then(()=>response.destroyed?undefined:serve(),()=>{
        if(!response.destroyed)sendJson(500,{error:'服务启动失败'},response,request);
      }) : serve();
    active.add(work);
    if (writesApi) writes.add(work);
    void work.finally(() => { active.delete(work); writes.delete(work); });
  });

  const tries = process.env.HARNESS_DESKTOP === '1' ? 21 : 10;
  const candidates = port === 0 ? [0] : [...Array.from({ length: tries }, (_, i) => port + i).filter((p) => p <= 65_535 && !isBlockedHttpPort(p)), 0];
  for (const [index, candidate] of candidates.entries()) {
    try {
      await listenLoopback(server, candidate);
      break;
    } catch (error) {
      const busy = error instanceof Object && Reflect.get(error, 'code') === 'EADDRINUSE';
      if (!busy || index === candidates.length - 1) { state.chat?.close(); throw error; }
    }
  }

  const address = server.address();
  if (address === null || typeof address === 'string') {
    state.chat?.close();
    server.closeAllConnections();
    await closeServer(server);
    throw new Error('workbench server did not expose a TCP port');
  }

  const origin = `http://${host}:${address.port}`;
  let closing: Promise<void> | null = null;
  if(options?.initializeChat&&!options.chat){
    const initialize=options.initializeChat;
    apiReady=new Promise<void>(resolve=>{
      // Bound the rendezvous if no window arrives. The usual path starts on flush.
      const deadline=setTimeout(()=>startWarmup?.(),120);
      startWarmup=()=>{clearTimeout(deadline);startWarmup=undefined;resolve();};
    }).then(initialize).then(attach);
    void apiReady.catch(()=>{}); // failure is delivered through the handle and pending reads
  }
  const close = async () => { startWarmup?.(); await apiReady?.catch(()=>{}); state.chat?.close(); await closeWorkbench(server); await Promise.allSettled([...active]); };
  return {
    ...(apiReady?{apiReady}:{}),
    url: `${origin}/#key=${capability}`,
    close: () => (closing ??= close()),
  };
}

/** Windows can allocate a browser-blocked port. Close every rejected draw, including the last retry. */
export async function listenLoopback(server: Server, requested = 0): Promise<void> {
  const port = initialPort(requested);
  const retries = port === 0 ? 20 : 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await listen(server, port);
    const address = server.address();
    if (!address || typeof address === 'string') {
      await closeWorkbench(server);
      throw new Error('workbench server did not expose a TCP port');
    }
    if (!isBlockedHttpPort(address.port)) return;
    await closeServer(server);
  }
  throw new Error('workbench could not obtain a browser-safe loopback port');
}

/** Listen once on a port, reporting the bind error instead of emitting it. */
function listen(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (error: Error) => { server.off('listening', onListening); rejectPromise(error); };
    const onListening = () => { server.off('error', onError); resolvePromise(); };
    server.once('error', onError);
    server.once('listening', onListening);
    try { server.listen(port, host); }
    catch (error) {
      server.off('listening', onListening);
      server.off('error', onError);
      rejectPromise(error);
    }
  });
}

/** Validate the raw filter list before URLSearchParams can silently discard empty entries or repair bad UTF-8. */
function allowsUsageFilters(url: string): boolean {
  const route = '/api/chat/insights/usage-center?';
  if (!url.startsWith(route) || url.length - route.length > 4096 || url.includes('#')) return false;
  const seen = new Set<string>();
  for (const field of url.slice(route.length).split('&')) {
    const match = /^(days|channel|agent|model)=([^=]+)$/u.exec(field);
    if (!match || seen.has(match[1]!)) return false;
    const key = match[1]!;
    seen.add(key);
    let value: string;
    try { value = decodeURIComponent(match[2]!.replace(/\+/g, ' ')); }
    catch { return false; }
    if (!value.trim() || value.length > 512 || /\p{Cc}/u.test(value)) return false;
    if (key === 'days' && !['7', '30', '90', '371'].includes(value)) return false;
  }
  return true;
}

/** Classify and dispatch one request while keeping all errors as JSON responses. */
async function handleRequest(controller: WorkbenchController, chat: ChatHttp | null, capability: string, assets: ReadonlyMap<string, Asset>, miniApps: MiniApps | null, request: IncomingMessage, response: ServerResponse, context?: ChatHttpContext): Promise<void> {
  try {
    if (typeof request.headers.host !== 'string' || request.headers.host !== expectedHost(response)) {
      throw new HttpError(403, 'unexpected Host header');
    }
    if (typeof request.url !== 'string' || !request.url.startsWith('/') || request.url.includes('..')) {
      throw new HttpError(400, 'invalid request target');
    }

    const target = new URL(request.url, `http://${host}`);
    // Query strings are allowed only on routes that consume them.
    const learningQuery = target.pathname === '/api/chat/learning/runs' && /^\?limit=\d{1,3}$/.test(target.search);
    const insightsQuery = request.method === 'GET' && /^\/api\/chat\/insights\/(?:cost|skills|retro|profile)$/.test(target.pathname)
      && target.search.length <= 256;
    const automationQuery = request.method === 'GET' && /^\/api\/chat\/(?:automation|why\/[a-f0-9]{64})$/.test(target.pathname)
      && target.search.length <= 384;
    const knowledgeQuery = request.method === 'GET' && target.pathname === '/api/chat/knowledge'
      && /^\?(?:sessionId|projectId)=[^&=]{1,384}$/u.test(target.search);
    // Only the authenticated project timeline accepts a single keyset cursor.
    const historyQuery = request.method === 'GET'
      && /^\/api\/chat\/conversations\/[a-zA-Z0-9_-]{1,128}\/project-history\?before=\d{1,16}$/.test(request.url);
    const layoutQuery = request.method === 'GET' && request.url === '/?view=legacy';
    const usageQuery = request.method === 'GET' && allowsUsageFilters(request.url);
    if (request.url.includes('?') && !layoutQuery && !usageQuery && !learningQuery
      && !insightsQuery && !automationQuery && !knowledgeQuery && !historyQuery) {
      throw new HttpError(404, 'unknown route');
    }

    if (target.pathname.startsWith(miniAppPrefix)) {
      const asset = miniApps?.assets.get(target.pathname);
      if (!asset) throw new HttpError(404, 'unknown route');
      if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
      setSecurityHeaders(response);
      if (asset.policy) response.setHeader('Content-Security-Policy', asset.policy(expectedOrigin(response)));
      response.setHeader('Content-Type', asset.type);
      response.setHeader('Content-Length', asset.data.length);
      response.end(request.method === 'HEAD' ? undefined : asset.data);
      return;
    }
    if (!target.pathname.startsWith('/api/')) {
      serveStaticFile(target.pathname, assets, request, response, miniApps?.catalog);
      return;
    }

    const method = request.method ?? '';
    if (target.pathname.startsWith('/api/chat/')) {
      const pairedRoute = /^\/api\/chat\/remote\/(claim|device\/(?:list|read|send|abort|approval))$/.test(target.pathname);
      if (!pairedRoute) requireApiAuthorization(request, capability);
      else if (method !== 'POST') throw new HttpError(405, 'method not allowed');
      const allowsPut = method === 'PUT' && (target.pathname === '/api/chat/memory'
        || /^\/api\/chat\/automation\/rules\/[^/]+$/.test(target.pathname));
      if (allowsPut || method === 'POST' || method === 'PATCH' || method === 'DELETE') await requirePostRequest(request, response);
      else if (method === 'GET') requireLocalOriginForGet(request, response);
      else throw new HttpError(405, 'method not allowed');
      if (target.pathname === '/api/chat/plugins/miniapps' && miniApps) {
        if (method !== 'GET') throw new HttpError(405, 'method not allowed');
        await sendSuccess(miniApps.catalog, response, request);
        return;
      }
      if (chat === null || !await chat.handle(target.pathname, request, response, chatHelpers(request, response))) {
        throw new HttpError(404, 'unknown route');
      }
      return;
    }
    const explorer=/^\/api\/explorer\/(list|preview|html|media|download|open|git|branch)$/.exec(target.pathname);
    if(explorer){
      requireApiAuthorization(request,capability);
      if(method!=='POST')throw new HttpError(405,'method not allowed');
      await requirePostRequest(request,response);
      const args=await readJsonObject(request);
      const op=explorer[1];
      if(op==='download'){
        requireBodyKeys(args,['conversation','path']);
        if(!context)throw new HttpError(404,'chat unavailable');
        const id=requiredString(args,'conversation'), path=requiredString(args,'path');
        const bytes=await callController(()=>{
          const {conversation}=context.engine.getConversation(id);
          if(conversation.origin&&conversation.origin!=='user')throw new Error('仅可下载本机用户会话的产物');
          return downloadFile(conversation.project,path,context.settings.get().protectedRoots);
        }) as Buffer;
        setSecurityHeaders(response);
        response.setHeader('Cache-Control','no-store');
        response.setHeader('Content-Disposition','attachment');
        response.setHeader('Content-Type','application/octet-stream');
        response.setHeader('Content-Length',bytes.length);
        response.end(bytes);return;
      }
      if(op==='html'){
        requireBodyKeys(args,['conversation','path']);
        if(!context)throw new HttpError(404,'chat unavailable');
        const id=requiredString(args,'conversation'), path=requiredString(args,'path');
        const preview=await callController(()=>{
          const {conversation}=context.engine.getConversation(id);
          if(conversation.origin && conversation.origin!=='user')throw new Error('仅可预览用户会话的文件');
          return previewHtml(conversation.project,path,context.settings.get().protectedRoots);
        });
        await sendSuccess(preview,response,request);return;
      }
      const extra=op==='list'?['offset']:op==='media'?['page']:op==='open'?['mode']:[];
      const projectOnly=op==='git' || op==='branch';
      requireBodyKeys(args,projectOnly?['project']:['project','path',...extra]);
      const project=requiredString(args,'project');
      const path=projectOnly?'':requiredString(args,'path');
      if(op==='media'){
        const page=args.page??1;
        if(typeof page!=='number')throw new HttpError(400,'invalid page');
        const file=await callController(()=>mediaFile(project,path,page)) as Awaited<ReturnType<typeof mediaFile>>;
        setSecurityHeaders(response);response.setHeader('Content-Type',file.mime);response.setHeader('Content-Length',file.bytes.length);response.end(file.bytes);return;
      }
      const result=await callController(()=>{
        if(op==='branch')return projectBranch(project);
        if(op==='git')return projectDiff(project);
        if(op==='preview')return previewFile(project,path);
        if(op==='open')return openLocalFile(project,path,requiredString(args,'mode'));
        const offset=args.offset??0;if(typeof offset!=='number')throw new HttpError(400,'invalid offset');
        return listFiles(project,path,offset);
      });
      await sendSuccess(result,response,request);return;
    }
    if (target.pathname === '/api/tasks') {
      requireApiAuthorization(request, capability);
      if (method === 'GET') {
        requireLocalOriginForGet(request, response);
        await sendSuccess(await callController(() => controller.list()), response, request);
        return;
      }
      if (method === 'POST') {
        await requirePostRequest(request, response);
        const body = await readJsonObject(request);
        validateCreateBody(body);
        await sendSuccess(await callController(() => controller.create(body)), response, request);
        return;
      }
      throw new HttpError(405, 'method not allowed');
    }

    if (target.pathname === '/api/folders') {
      requireApiAuthorization(request, capability);
      if (method !== 'POST') throw new HttpError(405, 'method not allowed');
      await requirePostRequest(request, response);
      const body = await readJsonObject(request);
      const folderPath = validateFolderBody(body);
      await sendSuccess(await callController(() => listProjectFolders(folderPath)), response, request);
      return;
    }

    const detailMatch = /^\/api\/tasks\/([^/]+)$/.exec(target.pathname);
    if (detailMatch) {
      requireApiAuthorization(request, capability);
      if (method !== 'GET') throw new HttpError(405, 'method not allowed');
      requireLocalOriginForGet(request, response);
      const id = taskId(detailMatch[1] ?? '');
      const detail = await callController(() => controller.inspect(id));
      requireDetail(detail);
      await sendSuccess(detail, response, request);
      return;
    }

    const actionMatch = /^\/api\/tasks\/([^/]+)\/(approve|run|verify|accept|followup|cancel|rework|reconcile)$/.exec(target.pathname);
    if (actionMatch) {
      requireApiAuthorization(request, capability);
      if (method !== 'POST') throw new HttpError(405, 'method not allowed');
      await requirePostRequest(request, response);
      const id = taskId(actionMatch[1] ?? '');
      const action = actionMatch[2] as WorkbenchAction;
      const body = await readJsonObject(request);
      const args = validateActionBody(action, body);
      const detail = await callController(() => controller.act(id, action, args));
      requireDetail(detail);
      await sendSuccess(detail, response, request);
      return;
    }

    throw new HttpError(404, 'unknown route');
  } catch (error) {
    const failure = error instanceof HttpError ? error : new HttpError(500, 'workbench server error');
    if (!response.headersSent) {
      sendJson(failure.status, { error: failure.message }, response, request);
    } else {
      response.destroy();
    }
  }
}

/** Bind the shared request helpers for the chat router after authorization succeeded. */
function chatHelpers(request: IncomingMessage, response: ServerResponse): ChatHttpHelpers {
  return {
    readJson: (limit) => readJsonObject(request, limit),
    send: (result) => sendSuccess(result, response, request),
    call: (operation) => callController(operation) as Promise<Awaited<ReturnType<typeof operation>>>,
    fail: (status, message) => { throw new HttpError(status, message); },
    securityHeaders: () => setSecurityHeaders(response),
  };
}

/** Compute the only Host value accepted for this listening socket. */
function expectedHost(response: ServerResponse): string {
  const socket = response.socket;
  const port = socket?.remotePort === undefined ? undefined : socket.localPort;
  return `${host}:${port ?? ''}`;
}

/** Reject API requests without the exact capability bearer token. */
function requireApiAuthorization(request: IncomingMessage, capability: string): void {
  const authorization = request.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    throw new HttpError(401, 'missing bearer capability');
  }
  const supplied = Buffer.from(authorization.slice(7), 'utf8');
  const expected = Buffer.from(capability, 'utf8');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new HttpError(401, 'invalid bearer capability');
  }
}

/** Reject browser GET calls that originate outside the returned loopback entry. */
function requireLocalOriginForGet(request: IncomingMessage, response: ServerResponse): void {
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== expectedOrigin(response)) {
    throw new HttpError(403, 'foreign Origin is not allowed');
  }
}

/** Require the browser POST contract before reading any request body. */
async function requirePostRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || origin !== expectedOrigin(response)) {
    throw new HttpError(403, 'POST requires the exact workbench Origin');
  }
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || contentType !== 'application/json') {
    throw new HttpError(415, 'POST requires application/json');
  }
}

/** Read a bounded JSON object and stop before unbounded request bodies. */
async function readJsonObject(request: IncomingMessage, limit = maximumBodyBytes): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let byteLength = 0;
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteLength += part.length;
    if (byteLength > limit) {
      request.pause();
      throw new HttpError(413, 'request body is too large');
    }
    chunks.push(part);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'request body must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object');
  }

  return Object.fromEntries(Object.entries(parsed));
}

/** Validate task creation fields at the HTTP boundary, leaving task semantics to the controller. */
function validateCreateBody(body: Record<string, unknown>): void {
  requireBodyKeys(body, ['project', 'prompt', 'kind', 'files', 'cases', 'modelId']);
  requiredString(body, 'project');
  requiredString(body, 'prompt');
  const kind = requiredString(body, 'kind');
  if (kind !== 'read' && kind !== 'large') throw new HttpError(400, 'kind must be read or large');
  stringArray(body, 'files');
  stringArray(body, 'cases');
  if (body.modelId !== undefined && typeof body.modelId !== 'string') {
    throw new HttpError(400, 'modelId must be a string');
  }
}

/** Validate the fixed folder request before passing it to the dedicated folder module. */
function validateFolderBody(body: Record<string, unknown>): string {
  requireBodyKeys(body, ['path']);
  return requiredString(body, 'path');
}

/** Validate the fixed action payload and return the controller arguments. */
function validateActionBody(action: WorkbenchAction, body: Record<string, unknown>): Record<string, unknown> {
  if(action==='cancel'){requireBodyKeys(body,['runId']);return {runId:requiredString(body,'runId')};}
  if(action==='followup'){requireBodyKeys(body,['question']); return {question:requiredString(body,'question')};}
  if(action==='rework'){requireBodyKeys(body,['note']); return {note:requiredString(body,'note')};}
  if (action === 'approve') {
    requireBodyKeys(body, ['specHash']);
    return { specHash: requiredString(body, 'specHash') };
  }
  if (action === 'accept') {
    requireBodyKeys(body, ['note']);
    return { note: requiredString(body, 'note') };
  }
  requireBodyKeys(body, []);
  return {};
}

/** Reject unknown fields so POST payloads stay small and predictable. */
function requireBodyKeys(body: Record<string, unknown>, allowedKeys: readonly string[]): void {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new HttpError(400, `unexpected body field: ${key}`);
  }
}

/** Read a required JSON string without coercing controller inputs. */
function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string') throw new HttpError(400, `${key} must be a string`);
  return value;
}

/** Read a required JSON array of strings without accepting mixed file lists. */
function stringArray(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new HttpError(400, `${key} must be an array of strings`);
  }
  return value;
}

/** Convert one URL path segment to a task ID or report the route as unknown. */
function taskId(encodedId: string): string {
  try {
    const id = decodeURIComponent(encodedId);
    if (id === '' || id.includes('/')) throw new Error('invalid id');
    return id;
  } catch {
    throw new HttpError(404, 'unknown task ID');
  }
}

/** Wrap controller failures so expected business errors keep meaningful status codes. */
async function callController(operation: () => unknown | Promise<unknown>): Promise<unknown> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const status = error instanceof Object ? Reflect.get(error, 'status') : undefined;
    const safeStatus = status === 403 ? 403 : status === 400 || status === 404 || status === 409 ? status : 409;
    const rawMessage = error instanceof Error && error.message !== '' ? error.message : 'controller request failed';
    const message = truncateMessage(redact(rawMessage));
    throw new HttpError(safeStatus, message);
  }
}

/** Keep controller failures short and free of secrets before returning them to the browser. */
function truncateMessage(message: string): string {
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

/** Distinguish a missing task detail from a successful empty response. */
function requireDetail(detail: unknown): void {
  if (detail === null || detail === undefined) throw new HttpError(404, 'unknown task ID');
}

/** Map a URL path to a frozen asset: '/' is the chat UI and '/classic/' the strict-mode workbench. */
function serveStaticFile(pathname: string, assets: ReadonlyMap<string, Asset>, request: IncomingMessage, response: ServerResponse, miniApps?: MiniApps['catalog']): void {
  const method = request.method ?? '';
  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed');
  if (pathname === '/classic') {
    // Relative asset links in the classic page only resolve correctly under the trailing slash.
    setSecurityHeaders(response);
    response.setHeader('Location', '/classic/');
    response.writeHead(308);
    response.end();
    return;
  }

  let name: string;
  try {
    name = decodeURIComponent(pathname.slice(1));
  } catch {
    throw new HttpError(404, 'unknown route');
  }
  if (name === '' || name.endsWith('/')) name += 'index.html';
  const asset = assets.get(name);
  if (!asset) throw new HttpError(404, 'unknown route');
  const frames = name === 'index.html' && miniApps?.length
    ? miniApps.map(app => expectedOrigin(response) + app.preview).join(' ') : undefined;
  setSecurityHeaders(response, frames);
  response.setHeader('Content-Type', asset.type);
  response.setHeader('Content-Length', asset.data.length);
  response.writeHead(200);
  response.end(method === 'HEAD' ? undefined : asset.data);
}

/** Freeze operator code at startup so workspace edits cannot replace a live approval page. */
async function loadStaticFiles(): Promise<Map<string, Asset>> {
  const root = await realpath(workbenchDirectory);
  const assets = new Map<string, Asset>();
  const walk = async (directory: string): Promise<void> => {
    // Bound outstanding reads on Windows while retaining the same frozen byte map.
    const entries=await physicalEntries(directory);
    const visit=async(entry:typeof entries[number])=>{
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) return;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) { await walk(full); return; }
      const type = contentTypes.get(extname(entry.name).toLowerCase());
      if (!entry.isFile() || type === undefined) return;
      const file = await realpath(full);
      const path = relative(root, file);
      if (path === '' || path.startsWith('..') || isAbsolute(path)) throw new Error('工作台资源路径无效');
      if ((await stat(file)).size > maximumAssetBytes) return;
      assets.set(path.split(sep).join('/'), { data: await readFile(file), type });
    };
    for(let i=0;i<entries.length;i+=12)await Promise.all(entries.slice(i,i+12).map(visit));
  };
  await walk(root);
  const classic = assets.get('classic/index.html');
  if (classic) {
    // Absolute links to the classic assets would otherwise load the chat UI's files of the same name.
    const pattern = new RegExp(`((?:href|src)=["'])/(${classicAssets.map((name) => name.replace('.', '\\.')).join('|')})(["'])`, 'g');
    assets.set('classic/index.html', { ...classic, data: Buffer.from(classic.data.toString('utf8').replace(pattern, '$1/classic/$2$3'), 'utf8') });
  }
  return assets;
}

/** Serialize a successful controller result without wrapping or transforming it. */
async function sendSuccess(result: unknown, response: ServerResponse, request: IncomingMessage): Promise<void> {
  const payload = JSON.stringify(result);
  if (payload === undefined) throw new HttpError(500, 'workbench server error');
  sendJson(200, payload, response, request);
}

/** Write a JSON response with local-only default security headers. */
function sendJson(status: number, payload: string | Record<string, unknown>, response: ServerResponse, request: IncomingMessage): void {
  if (response.destroyed) return;
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  setSecurityHeaders(response);
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
  response.writeHead(status);
  response.end(request.method === 'HEAD' ? undefined : body);
}

/** Apply no-store and containment headers to every response. */
function setSecurityHeaders(response: ServerResponse, frames = "'none'"): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options','nosniff');
  response.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; object-src 'none'; frame-src ${frames}; frame-ancestors 'none'; base-uri 'none'`);
  response.setHeader('Referrer-Policy', 'no-referrer');
}

/** Resolve the expected browser origin from the active listening socket. */
function expectedOrigin(response: ServerResponse): string {
  const port = response.socket?.localPort;
  if (port === undefined) throw new HttpError(500, 'workbench server error');
  return `http://${host}:${port}`;
}

/** Close the listener and active sockets, tolerating repeated close calls. */
async function closeWorkbench(server: Server): Promise<void> {
  const closePromise = new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((error) => {
      if (error === undefined) resolvePromise();
      else rejectPromise(error);
    });
  });
  server.closeAllConnections();
  await closePromise;
}

/** Await a server close without exposing callback-only errors to callers. */
function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((error) => {
      if (error === undefined) resolvePromise();
      else rejectPromise(error);
    });
  });
}
