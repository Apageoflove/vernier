/** Run the terminal and JSON-lines clients against the same bounded host. */
import { mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { Harness, validateDirectory } from './host/workflow.ts';
import { runPreferences, seedPreferenceCandidates } from './host/preferences.ts';
import { UsageLedger } from './phase2/usage-ledger.ts';
import { canonicalFile, redact } from './security/policy.ts';
import { assertHarnessLocation, dataRoot, readDataPointer, samePath } from './platform.ts';
import { pruneScratch } from './runtime-budget.ts';
import type { Interaction } from './pi/progress.ts';
import type { ChatHttpContext } from './chat/http.ts';

const localRoot = dataRoot();
// Following the desktop pointer also means using the desktop's runtime, so both share conversations and memory.
const pointer = process.env.HARNESS_DATA_ROOT?.trim() ? null : readDataPointer();
const defaultRuntime = pointer?.runtime && samePath(pointer.dataRoot, localRoot) ? pointer.runtime : join(localRoot, 'harness');
const desktop = process.env.HARNESS_DESKTOP === '1';
const actions = 'doctor, new, kickoff, kickoff-show, approve, start, status, events, replay, receipt, read, edit, turn, context, run-case, accept-read, finish, recover, memory-seed, memory-propose, memory-confirm, memory-revoke, memory-list, memory-import-preview, memory-import-apply, usage, core, rules-plan, rules-apply, skill, mcp-list, mcp-call, rtk-read';
type Arguments = Record<string, unknown>;
type Client = 'cli' | 'terminal' | 'rpc';

function validateRuntime(requested: string): string {
  const root = validateDirectory(localRoot);
  const runtime = canonicalFile(root, requested);
  if (samePath(runtime, root)) throw new Error('runtime must be a subdirectory of the data root');
  return runtime;
}

/** Validate the runtime before creating task, temporary, or cache files. */
function prepareRuntime(requested: string, onSweep?: (work: () => void) => void): string {
  const scratch = process.env.TRUTINA_RUNTIME_SCRATCH;
  delete process.env.TRUTINA_RUNTIME_SCRATCH;
  const isolated = desktop && scratch && process.platform === 'win32' && /^[a-f0-9]{64}$/.test(process.env.TRUTINA_BUILD_ID ?? '');
  const profile = process.env.PORTABLE_EXECUTABLE_DIR;
  const trial = [requested, localRoot, process.env.HARNESS_DATA_ROOT, profile, scratch].some(value => /trutina-trial/i.test(value ?? ''));
  if (trial) {
    // Bind both roots before creating anything. A stray trial variable must never select the daily cache.
    const match = /^(E:\\agent\\codex\\tmp\\trutina-trial-[a-f0-9]{32})\\profile\\trutina-data\\runtime$/.exec(requested);
    if (!isolated || !match || profile !== join(match[1], 'profile') || localRoot !== join(profile, 'trutina-data') ||
        process.env.HARNESS_DATA_ROOT !== localRoot || scratch !== join(match[1], 'scratch', 'backend')) {
      throw new Error('试验运行目录与临时目录不匹配');
    }
    for (const dir of [requested, scratch]) canonicalFile('E:\\agent\\codex\\tmp', dir);
    if (validateDirectory(profile) !== profile || validateDirectory(scratch) !== scratch) throw new Error('试验目录已重定向');
    if (process.env.HARNESS_MAGPIE_URL !== 'http://127.0.0.1:1') throw new Error('试验网关未隔离');
    // Only this dedicated backend process is offline. The catalog refreshes automatically on startup.
    globalThis.fetch = async () => { throw new Error('离线试验已阻止后端访问网络'); };
  } else if (isolated && (scratch !== 'E:\\agent\\codex\\tmp\\trutina-desktop\\backend' || !samePath(scratch,validateDirectory(scratch)))) {
    throw new Error('启动临时目录与固定位置不符');
  }
  mkdirSync(assertHarnessLocation(localRoot, 'data root'), { recursive: true });
  const requestedPath = validateRuntime(requested);
  mkdirSync(requestedPath, { recursive: true });
  const runtime = validateRuntime(requestedPath);
  if (trial && (runtime !== requested || validateDirectory(runtime) !== requested)) throw new Error('试验运行目录已重定向');
  const volatile = isolated ? scratch : runtime;
  for (const [key, folder] of Object.entries({
    HOME: 'home', USERPROFILE: 'home', APPDATA: 'home/roaming', LOCALAPPDATA: 'home/local',
    TEMP: 'temp', TMP: 'temp', TMPDIR: 'temp', XDG_CACHE_HOME: 'cache', XDG_CONFIG_HOME: 'config',
    XDG_STATE_HOME: 'data', XDG_DATA_HOME: 'data', npm_config_cache: 'cache/npm', PI_CODING_AGENT_DIR: 'pi',
  })) {
    const path = canonicalFile(folder === 'temp' || folder.startsWith('cache') ? volatile : runtime, folder, { write: true });
    mkdirSync(path, { recursive: true });
    process.env[key] = path;
  }
  // Each trial has a new random root and must never prune previously existing files.
  if (!trial) {
    const sweep = () => { pruneScratch(join(volatile, 'temp')); };
    if (onSweep) onSweep(sweep);
    else sweep();
  }
  return runtime;
}

/** Parse an incoming object, leaving all user data untyped until checked. */
function object(value: unknown): Arguments {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected a JSON object');
  return Object.fromEntries(Object.entries(value));
}

/** Read a required string without implicitly coercing JSON values. */
function string(args: Arguments, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  return value;
}

/** Parse an explicit list of filenames. */
function paths(args: Arguments, key: string): string[] {
  const value = args[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) throw new Error(`${key} must be an array of strings`);
  return value;
}

/** Serialize host actions across CLI processes without leaving a stale file lock after a crash. */
async function withLease<T>(runtime: string, action: () => Promise<T>): Promise<T> {
  const lock = new DatabaseSync(canonicalFile(runtime, 'operation.sqlite', { write: true }), { timeout: 5000 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
    try {
      const result = await action();
      lock.exec('COMMIT');
      return result;
    } catch (error) {
      lock.exec('ROLLBACK');
      throw error;
    }
  } finally {
    lock.close();
  }
}

/** Dispatch one command without exposing approval, test injection, or arbitrary shell to a model. */
async function dispatch(runtime: string, client: Client, action: string, args: Arguments, interaction?: Interaction): Promise<unknown> {
  if (action === 'replay') {
    if (client === 'rpc') throw new Error('replay requires a human operator');
    const { replaySession } = await import('./chat/journal.ts');
    return replaySession(runtime, string(args, 'session_id'));
  }
  if (action === 'why') {
    if (client === 'rpc') throw new Error('why requires a human operator');
    if (Object.keys(args).some(key => key !== 'turn_id')) throw new Error('why only accepts turn_id');
    const { readWhy } = await import('./chat/read-why.ts');
    const { isTurnId } = await import('./chat/why.ts');
    const turnId = string(args, 'turn_id');
    if (!isTurnId(turnId)) throw new Error('Expected a stable turn UUID');
    let result;
    try { result = readWhy(runtime, turnId); }
    catch { throw new Error('Unable to read turn evidence'); }
    if (!result) throw new Error('No visible turn found');
    return result;
  }
  if (action === 'doctor') {
    const { diagnosePlatform } = await import('./diagnostics.ts');
    return {
      runtime, node: process.version, directShell: false, approval: 'human-only',
      projectWrites: 'scoped text files outside protected roots', dataRoot: localRoot,
      diagnostics: await diagnosePlatform(runtime),
    };
  }
  if (client === 'rpc' && ['approve', 'edit', 'accept-read', 'recover', 'rules-plan', 'rules-apply', 'skill', 'mcp-list', 'mcp-call', 'rtk-read'].includes(action)) {
    throw new Error(`${action} requires a human operator in the terminal`);
  }
  return withLease(runtime, async () => {
    if (action === 'memory-import-preview' || action === 'memory-import-apply') {
      if (client === 'rpc') throw new Error(`${action} requires a human operator in the terminal`);
      const { previewMemoryImport, applyMemoryImport } = await import('./host/memory-import.ts');
      const name = 'memory-manifest.json';
      if (action === 'memory-import-preview') return previewMemoryImport(runtime, name);
      return applyMemoryImport(runtime, name, { hash: string(args, 'hash'), confirmedBy: string(args, 'confirmedBy'), confirmedAt: string(args, 'confirmedAt') });
    }
    if (action === 'core') {
      const { tinyCoreGuidance } = await import('./phase2/rules.ts');
      const text = tinyCoreGuidance();
      return { text, bytes: Buffer.byteLength(text, 'utf8') };
    }
    if (action === 'rules-plan' || action === 'rules-apply') {
      const { planRuleSync, applyRuleSync } = await import('./phase2/rules.ts');
      if (!Array.isArray(args.targets)) throw new Error('targets must be an array');
      const targets = args.targets.map((entry) => {
        const item = object(entry);
        const client = string(item, 'client');
        if (client !== 'codex' && client !== 'zcode') throw new Error('unsupported rule sync client');
        return { client, path: string(item, 'path') } as const;
      });
      const input = { runtime, rules: { intent: { kind: 'read' } as const }, targets };
      if (action === 'rules-apply') return await applyRuleSync({ ...input, planHash: string(args, 'planHash') });
      const { approved, planHash, backupDirectory, targets: items } = await planRuleSync(input);
      return { approved, planHash, backupDirectory, targets: items };
    }
    if (action === 'skill') {
      const { loadSkillResource } = await import('./phase2/resources.ts');
      const name = string(args, 'name');
      const asset = await loadSkillResource(process.env.HARNESS_SKILLS_HUB || 'E:/LLMLocal/mcp/skills-hub', { names: [name] }, name);
      return { ...asset, text: redact(asset.text) };
    }
    if (action === 'mcp-list' || action === 'mcp-call') {
      const { listMcpTools, callMcpTool } = await import('./phase2/mcp.ts');
      const endpoint = string(args, 'endpoint');
      const key = /^http:\/\/127\.0\.0\.1:3425\/mcp\/magpie\//.test(endpoint) ? process.env.MAGPIE_API_KEY : undefined;
      const fetcher: typeof fetch | undefined = key ? (url, init) => {
        if (String(url) !== endpoint) throw new Error('configured Magpie token is bound to the requested endpoint');
        const headers = new Headers(init?.headers);
        headers.set('authorization', `Bearer ${key}`);
        return fetch(url, { ...init, headers, redirect: 'error' });
      } : undefined;
      if (action === 'mcp-list') return await listMcpTools({ endpoint, fetcher });
      return await callMcpTool({ endpoint, fetcher, tool: string(args, 'tool'), arguments: object(args.arguments ?? {}), allowedTools: paths(args, 'allowedTools') });
    }
    if (action === 'usage') {
      const ledger = new UsageLedger(canonicalFile(runtime, 'usage.sqlite', { write: true }));
      try { return ledger.report(args.id === undefined ? undefined : string(args, 'id')); }
      finally { ledger.close(); }
    }
    if (action === 'memory-seed') {
      if (client === 'rpc') throw new Error('memory-seed requires a human operator');
      return { candidates: seedPreferenceCandidates(runtime) };
    }
    if (action === 'memory-propose' || action === 'memory-confirm' || action === 'memory-revoke' || action === 'memory-list') {
      return runPreferences(runtime, action, args, client);
    }
    const host = new Harness(runtime);
    try {
      const id = string(args, 'id');
      switch (action) {
        case 'new': {
          const kind = string(args, 'kind');
          if (kind !== 'read' && kind !== 'small' && kind !== 'large') throw new Error('unknown task kind');
          if (args.webFlow !== undefined && typeof args.webFlow !== 'boolean') throw new Error('webFlow must be boolean');
          for (const flag of ['requireRed', 'inheritRegression'] as const) {
            if (args[flag] !== undefined && typeof args[flag] !== 'boolean') throw new Error(`${flag} must be boolean`);
          }
          // Relaxing the failing-test rule is an operator decision; RPC clients keep the strict default.
          if (args.requireRed === false && client === 'rpc') throw new Error('requireRed=false requires a human operator');
          return host.create({
            id, kind, prompt: string(args, 'prompt'), project: string(args, 'project'), files: paths(args, 'files'), cases: paths(args, 'cases'),
            webFlow: args.webFlow === true,
            ...(typeof args.requireRed === 'boolean' ? { requireRed: args.requireRed } : {}),
            // Direct CLI use keeps the original cumulative regression list unless explicitly disabled.
            inheritRegression: typeof args.inheritRegression === 'boolean' ? args.inheritRegression : client !== 'terminal',
          });
        }
        case 'kickoff': return { id, specHash: host.kickoff(id, string(args, 'spec')) };
        case 'kickoff-show': return host.kickoffSpec(id);
        case 'approve': return host.approve(id, string(args, 'specHash'));
        case 'start': return host.start(id);
        case 'status': return host.status(id);
        case 'events': return host.events(id);
        case 'receipt': return host.receipt(id);
        case 'context': {
          const budget = args.budget ?? 12_000;
          if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < 1 || budget > 128_000) throw new Error('context budget must be 1..128000 bytes');
          const { contextForTask } = await import('./host/turn.ts');
          return await contextForTask(host, id, budget, { decisions: paths(args, 'decisions'), errors: paths(args, 'errors'), pending: paths(args, 'pending') });
        }
        case 'read': return host.read(id, string(args, 'path'));
        case 'rtk-read': {
          const file = host.read(id, string(args, 'path'));
          const { rtkRead } = await import('./phase2/rtk.ts');
          return await rtkRead(runtime, file.path);
        }
        case 'edit':
          await host.edit(id, string(args, 'path'), string(args, 'text'), args.expectedHash === null ? null : string(args, 'expectedHash'));
          return host.status(id);
        case 'turn': {
          const role = string(args, 'role');
          if (role !== 'lead' && role !== 'executor') throw new Error('unknown turn role');
          const modelId = args.modelId === undefined ? undefined : string(args, 'modelId');
          const fixtureText = args.fixtureText === undefined ? undefined : string(args, 'fixtureText');
          if (args.includePreferences !== undefined && typeof args.includePreferences !== 'boolean') throw new Error('includePreferences must be boolean');
          const { runTurn } = await import('./host/turn.ts');
          return await runTurn(host, { id, role, modelId, fixtureText, client, includePreferences: args.includePreferences === true, interaction });
        }
        case 'run-case': {
          const actor = string(args, 'actor');
          if (actor !== 'executor' && actor !== 'verifier' && actor !== 'lead') throw new Error('unknown evidence actor');
          return await host.runCase(id, string(args, 'case'), actor);
        }
        case 'accept-read': return host.acceptRead(id, string(args, 'note'));
        case 'finish': return host.finish(id);
        case 'recover': {
          const mode = string(args, 'mode');
          if (mode !== 'interrupt' && mode !== 'reconcile') throw new Error('unknown recovery mode');
          return host.recover(id, mode);
        }
        default: throw new Error('unknown action');
      }
    } finally { host.close(); }
  });
}

/** Print errors without allowing captured credentials into the transcript. */
function errorMessage(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(0, 1000);
}

/** Open a line-based terminal or an RPC service over standard streams. */
async function serve(runtime: string, client: 'terminal' | 'rpc'): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  if (client === 'terminal') process.stdout.write(`Harness · ${runtime}\n${actions}\n`);
  for await (const line of lines) {
    if (!line.trim()) continue;
    if (client === 'terminal' && line.trim() === 'quit') break;
    let id: string | number | null = null;
    try {
      if (line.length > 1_500_000) throw new Error('input exceeds 1.5 MB');
      const shortcut = client === 'terminal' && line.trim() === 'doctor';
      const request = shortcut ? { action: 'doctor' } : object(JSON.parse(line));
      if (typeof request.id === 'string' || typeof request.id === 'number') id = request.id;
      const result = await dispatch(runtime, client, string(request, 'action'), object(request.args ?? {}));
      process.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ id, ok: false, error: errorMessage(error) })}\n`);
    }
  }
  lines.close();
}

type WorkbenchChat = ChatHttpContext & { close(): Promise<void> };

/** Block before opening user data, models, timers or sockets until the selector accepts this build. */
async function checkDesktopLaunch() {
  const candidate = process.env.TRUTINA_BUILD_ID;
  const { prepareDesktopWorkbench } = await import('./workbench/server.ts');
  // Only pure code loading overlaps the static read barrier. No workspace opens before TRUTINA_START.
  const {entry,start} = await prepareDesktopWorkbench();
  const engine = new URL('./chat/engine.ts', import.meta.url);
  const backend = createHash('sha256').update(readFileSync(engine)).digest('hex');
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const timer = setTimeout(() => lines.close(), 105000);
  try {
    process.stdout.write('TRUTINA_PROBE ' + JSON.stringify({ backend, entry }) + '\n');
    // The shell is hashing the immutable page in another process. Load the remaining
    // code in this gap, but keep constructors, data access and sockets behind START.
    const [answer] = await Promise.all([
      lines[Symbol.asyncIterator]().next(), import('./workbench/controller.ts'), import('./chat/http.ts'),
    ]);
    if (answer.done || answer.value !== 'TRUTINA_START' ||
        createHash('sha256').update(readFileSync(engine)).digest('hex') !== backend) {
      throw new Error('启动确认无效，未打开工作区');
    }
  } finally {
    clearTimeout(timer);
    lines.close();
  }
  // Bind only this successful handshake, never a later launch in the same process.
  const runBuild = candidate === process.env.TRUTINA_BUILD_ID && /^[a-f0-9]{64}$/.test(candidate ?? '') ? candidate : undefined;
  return { start, runBuild };
}
async function loadWorkbenchChat(runtime: string, runBuild?: string): Promise<WorkbenchChat> {
  const { createChatStack } = await import('./chat/index.ts');
  return createChatStack(runtime, runBuild);
}

/** Process CLI arguments before loading any provider or reading workspace files. */
export async function main(args: string[], loadChat: (runtime: string, runBuild?: string) => Promise<WorkbenchChat | undefined> = loadWorkbenchChat): Promise<void> {
  const runtimeOption = args[0] === '--runtime';
  if (runtimeOption && !args[1]) throw new Error('--runtime requires a directory below the data root');
  const requested = runtimeOption ? args[1] : defaultRuntime;
  const [action = 'help', input, ...extra] = runtimeOption ? args.slice(2) : args;
  if (action === 'help' || action === '--help') {
    process.stdout.write(`harness [--runtime ${defaultRuntime}] <action> [json]\n${actions}, interactive, rpc, workbench [--open]\nharness [--runtime <dir>] why <turn-uuid>\n`);
    return;
  }
  if (action === 'why') {
    if (!input || extra.length) throw new Error('usage: harness [--runtime <dir>] why <turn-uuid>');
    const result = await dispatch(validateRuntime(requested), 'cli', 'why', { turn_id: input });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const launch = action === 'workbench' && desktop && process.env.TRUTINA_PROBE === '1'
    ? await checkDesktopLaunch() : undefined;
  delete process.env.TRUTINA_PROBE;
  // Do not start an unbounded scratch walk before a signed desktop can take
  // input. Queue only the already validated scratch path for this launch.
  let maintenance: (() => void) | undefined;
  const runtime = prepareRuntime(requested, launch?.runBuild ? job => { maintenance = job; } : undefined);
  if (action === 'workbench') {
    if (input !== undefined && input !== '--open') throw new Error('workbench accepts --open');
    const { WorkbenchController } = await import('./workbench/controller.ts');
    const { startWorkbench } = await import('./workbench/server.ts');
    const desktopUpdateKey = process.env.HARNESS_DESKTOP_UPDATE_KEY;
    delete process.env.HARNESS_DESKTOP_UPDATE_KEY;
    const controller = new WorkbenchController(runtime, (command, data, interaction) => dispatch(runtime, 'terminal', command, data, interaction));
    let chat: WorkbenchChat | undefined;
    const initializeChat=async()=>{
      chat=await loadChat(runtime,launch?.runBuild);
      if(!chat)throw new Error('对话引擎不可用');
      return chat;
    };
    try {
      if(!launch)chat = await loadChat(runtime);
    } catch (error) {
      // Only a missing chat module degrades to the strict workbench; any other startup failure is fatal.
      if (launch || !(error instanceof Object && Reflect.get(error, 'code') === 'ERR_MODULE_NOT_FOUND')) { await controller.close(); throw error; }
      process.stderr.write(`对话引擎未加载，仅提供严格模式工作台：${errorMessage(error)}\n`);
    }
    const server = await (launch?.start ?? startWorkbench)(controller, { chat, desktopUpdateKey, ...(launch?{initializeChat}:{}) }).catch(async (error: unknown) => {
      try { await chat?.close(); } finally { await controller.close(); }
      throw error;
    });
    let maintenanceTimer: ReturnType<typeof setTimeout> | undefined;
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      clearTimeout(maintenanceTimer);
      try { await server.close(); } finally { try { await chat?.close(); } finally { await controller.close(); } }
    };
    // Start the renderer as soon as the static route is authenticated. The CLI
    // still owns startup until the stack settles, including cleanup on failure.
    if (desktop) process.stdout.write(`HARNESS_READY ${server.url}\n`);
    try { await server.apiReady; }
    catch (error) { await shutdown(); throw error; }
    if (maintenance) maintenanceTimer = setTimeout(maintenance, 5000).unref();
    process.once('SIGINT', () => { void shutdown().catch(() => { process.exitCode = 1; }); });
    process.once('SIGTERM', () => { void shutdown().catch(() => { process.exitCode = 1; }); });
    if (desktop) {
      // The desktop shell closes stdin to stop the backend; signals are unreliable for child processes on Windows.
      const stop = () => {
        void shutdown().catch((error: unknown) => { process.stderr.write(`${errorMessage(error)}\n`); process.exitCode = 1; })
          .finally(() => process.exit());
      };
      if (process.stdin.readableEnded || process.stdin.destroyed) return stop();
      process.stdin.once('end', stop);
      process.stdin.once('close', stop);
      process.stdin.resume();
      return;
    }
    process.stdout.write(`Trutina工作台（本机操作员链接）\n${server.url}\n`);
    if (input === '--open') {
      const { openWorkbenchWindow } = await import('./workbench/window.ts');
      if (!await openWorkbenchWindow(runtime, server.url, () => { void shutdown().catch(() => { process.exitCode = 1; }); })) process.stdout.write('请在本机浏览器中打开上方链接。\n');
    }
    return;
  }
  if (action === 'rpc' || action === 'interactive') {
    await serve(runtime, action === 'rpc' ? 'rpc' : 'terminal');
    return;
  }
  const result = await dispatch(runtime, 'cli', action, input ? object(JSON.parse(input)) : {});
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (import.meta.main) main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exitCode = 1;
  // A failed desktop start must exit even if a half-started subsystem left a handle open.
  if (desktop) process.exit(1);
});
