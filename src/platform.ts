/** Platform rules shared by every module: data root, path comparison, protected write roots and external tool lookup. */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { posix, win32 } from 'node:path';

export const isWindows = process.platform === 'win32';
/** Path functions for the host platform; Windows paths compare case-insensitively, Linux paths exactly. */
export const pathApi: typeof win32 = isWindows ? win32 : posix;
/** Limit Git ownership exceptions to the selected physical directory. */
export function gitDirectoryArgs(directory: string): string[] {
  const physical = realpathSync.native(directory).split(pathApi.sep).join('/');
  if (physical.endsWith('/*')) throw new Error('Git cannot trust this path literally');
  return ['-c', 'safe.directory=', '-c', `safe.directory=${physical}`];
}

/**
 * Former Windows default on the original development machine. Kept only as an external import source for
 * src/chat/memory-import.ts; it is never a data-root default and never written to.
 */
export const legacyDataRoot = 'E:/agent/codex';

/** File the desktop shell writes with its resolved data root so the dev entry points can share it. */
export const DATA_POINTER_FILE = 'current-data-root.json';

/**
 * The environment as it was when this module loaded. The prepared runtime rewrites HOME, USERPROFILE and APPDATA
 * for its child tools (src/cli.ts), so the platform default and the pointer locations must not follow the live
 * environment: a later dataRoot() call has to resolve to the same root as the one the process started with.
 */
const startupEnv: NodeJS.ProcessEnv = { ...process.env };

/** The caller's object as given, or the startup snapshot when the live environment is passed. */
function platformEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env === process.env ? startupEnv : env;
}

/** The account profile directory named by `env`, else the OS account; never the runtime's rewritten home. */
function accountHome(env: NodeJS.ProcessEnv): string {
  const value = (isWindows ? env.USERPROFILE ?? env.HOME : env.HOME ?? env.USERPROFILE)?.trim();
  if (value && isPlatformAbsolute(value)) return pathApi.resolve(value);
  const account = (() => { try { return userInfo().homedir; } catch { return ''; } })();
  return account || homedir();
}

/** %APPDATA% when it is a local absolute path, else <profile>\AppData\Roaming. */
function windowsAppData(env: NodeJS.ProcessEnv): string {
  const appData = env.APPDATA?.trim();
  return appData && isPlatformAbsolute(appData) ? win32.resolve(appData) : win32.join(accountHome(env), 'AppData', 'Roaming');
}

/** ${XDG_CONFIG_HOME|XDG_DATA_HOME} when absolute, else <profile>/<fallback>. */
function posixBase(env: NodeJS.ProcessEnv, variable: 'XDG_CONFIG_HOME' | 'XDG_DATA_HOME', fallback: string): string {
  const value = env[variable]?.trim();
  return value && posix.isAbsolute(value) ? posix.resolve(value) : posix.join(accountHome(env), fallback);
}

/**
 * Where to look for the desktop pointer: HARNESS_DATA_POINTER (harness.cmd sets it from the installer's registry
 * entry), then the Trutina and legacy configuration locations.
 */
export function dataPointerCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const explicit = env.HARNESS_DATA_POINTER?.trim();
  if (explicit && isPlatformAbsolute(explicit)) out.push(pathApi.resolve(explicit));
  const source = platformEnv(env);
  if (isWindows) {
    const base = windowsAppData(source);
    for (const name of ['Trutina', 'ZhihengHarness']) out.push(win32.join(base, name, DATA_POINTER_FILE));
  } else {
    const base = posixBase(source, 'XDG_CONFIG_HOME', '.config');
    for (const name of ['trutina', 'zhiheng-harness']) out.push(posix.join(base, name, DATA_POINTER_FILE));
  }
  return out;
}

export type DataPointer = { file: string; dataRoot: string; runtime: string | null };

/** First readable pointer whose data root is an existing directory; its runtime is kept only when inside that root. */
export function readDataPointer(env: NodeJS.ProcessEnv = process.env): DataPointer | null {
  for (const file of dataPointerCandidates(env)) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    const root = typeof record.dataRoot === 'string' ? record.dataRoot.trim() : '';
    if (!isPlatformAbsolute(root) || !isDirectory(root)) continue;
    const dataRoot = pathApi.resolve(root);
    const runtimeValue = typeof record.runtime === 'string' ? record.runtime.trim() : '';
    const runtime = isPlatformAbsolute(runtimeValue) && isInsidePath(dataRoot, runtimeValue) && !samePath(dataRoot, runtimeValue) ? pathApi.resolve(runtimeValue) : null;
    return { file, dataRoot, runtime };
  }
  return null;
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/**
 * The OS application-data directory the desktop shell falls back to, with no configuration and no pointer:
 * %APPDATA%\Trutina on Windows and ${XDG_DATA_HOME:-~/.local/share}/trutina on Linux. The prior proper Trutina name
 * (ZhihengHarness / zhiheng-harness) is used only when it already exists and the current one does not. Pure path
 * computation: nothing is created, nothing is migrated, and no development-machine directory is consulted.
 */
export function platformDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const source = platformEnv(env);
  if (isWindows) {
    const base = windowsAppData(source);
    const current = win32.join(base, 'Trutina');
    const legacy = win32.join(base, 'ZhihengHarness');
    return !isDirectory(current) && isDirectory(legacy) ? legacy : current;
  }
  const base = posixBase(source, 'XDG_DATA_HOME', posix.join('.local', 'share'));
  const current = posix.join(base, 'trutina');
  const legacy = posix.join(base, 'zhiheng-harness');
  return !isDirectory(current) && isDirectory(legacy) ? legacy : current;
}

/**
 * HARNESS_DATA_ROOT, else the desktop pointer (readDataPointer), else platformDataRoot(env).
 */
export function dataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.HARNESS_DATA_ROOT?.trim();
  if (configured) return pathApi.resolve(configured);
  const pointer = readDataPointer(env);
  if (pointer) return pointer.dataRoot;
  return platformDataRoot(env);
}

/** Comparable form of an absolute path: resolved, no trailing separator, lower-cased on Windows. */
export function pathKey(path: string): string {
  const resolved = pathApi.resolve(path);
  const root = pathApi.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return isWindows ? trimmed.toLowerCase() : trimmed;
}

export function samePath(a: string, b: string): boolean { return pathKey(a) === pathKey(b); }

/** True when `path` equals `root` or lies below it. */
export function isInsidePath(root: string, path: string): boolean {
  const a = pathKey(root), b = pathKey(path);
  if (a === b) return true;
  return b.startsWith(a.endsWith(pathApi.sep) ? a : a + pathApi.sep);
}

/** Absolute for this platform; on Windows also a drive path, never UNC or drive-relative. */
export function isPlatformAbsolute(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) return false;
  if (isWindows) return /^[A-Za-z]:[\\/]/.test(path);
  return path.startsWith('/');
}

const linuxProtected = ['/etc', '/usr', '/boot', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/opt', '/var', '/srv', '/sys', '/proc', '/dev', '/root', '/snap'];

/**
 * Platform default for the protectedRoots setting, also the floor the setting can only extend. Windows: SystemRoot,
 * ProgramFiles, ProgramFiles(x86), ProgramData when present, plus C:\ when the data root is on another drive and either
 * HARNESS_DATA_ROOT is unset (the pointer or the platform default decides the root) or HARNESS_PROTECT_SYSTEM_DRIVE=1.
 * Linux: system directories, minus any that contain the home directory (root's home is /root). A data root inside a
 * protected root is refused at startup, never unprotected.
 */
export function defaultProtectedRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const data = dataRoot(env);
  const roots: string[] = [];
  if (isWindows) {
    for (const name of ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
      const value = env[name]?.trim();
      if (value && isPlatformAbsolute(value) && existsSync(value)) roots.push(win32.resolve(value));
    }
    const protectSystemDrive = !env.HARNESS_DATA_ROOT?.trim() || env.HARNESS_PROTECT_SYSTEM_DRIVE === '1';
    if (protectSystemDrive && !/^c:/i.test(data)) roots.push('C:\\');
  } else {
    roots.push(...linuxProtected);
  }
  const home = isWindows ? null : accountHome(platformEnv(env));
  const kept = roots.filter((root) => !(home && isInsidePath(root, home)));
  return [...new Map(kept.map((root) => [pathKey(root), root])).values()];
}

/** Parse a user-supplied protectedRoots list: absolute platform paths only, deduplicated, at most 100. */
export function normalizeProtectedRoots(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out = new Map<string, string>();
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!isPlatformAbsolute(trimmed) || trimmed.length > 1000) return null;
    const resolved = pathApi.resolve(trimmed);
    out.set(pathKey(resolved), resolved);
  }
  return [...out.values()].slice(0, 100);
}

/** The platform defaults followed by `roots`, deduplicated; the defaults keep their spelling. */
export function withProtectedFloor(roots: readonly string[] | null | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Map<string, string>();
  for (const root of [...defaultProtectedRoots(env), ...(roots ?? [])]) if (!out.has(pathKey(root))) out.set(pathKey(root), root);
  return [...out.values()];
}

/**
 * Locations the agent may never touch, whatever the project or permission mode: `read` (the runtime with settings,
 * database and keys, Electron's profile, and the engine's own runtime) is refused for reads and writes; `write` adds
 * location.json, HARNESS_LOCATION_FILE (where the desktop shell keeps it), the data-root pointer files and HARNESS_APP_ROOT
 * (the installed backend code).
 */
export function agentDeniedRoots(runtime?: string, env: NodeJS.ProcessEnv = process.env): { read: string[]; write: string[] } {
  const data = dataRoot(env);
  const read = [pathApi.join(data, 'runtime'), pathApi.join(data, 'electron')];
  if (runtime) read.push(pathApi.resolve(runtime));
  const write = [...read, pathApi.join(data, 'location.json'), pathApi.join(data, DATA_POINTER_FILE), ...dataPointerCandidates(env)];
  write.push(...['plugins', 'tools', 'releases', 'desktop-update.json', 'local-release-selector.sqlite', 'local-release-selector.sqlite-journal',
    'local-release-selector.sqlite-wal', 'local-release-selector.sqlite-shm'].map(name => pathApi.join(data, name)));
  const app = env.HARNESS_APP_ROOT?.trim();
  if (app && isPlatformAbsolute(app)) write.push(pathApi.resolve(app));
  const location = env.HARNESS_LOCATION_FILE?.trim();
  if (location && isPlatformAbsolute(location)) write.push(pathApi.resolve(location), pathApi.join(pathApi.dirname(pathApi.resolve(location)), DATA_POINTER_FILE));
  return { read, write };
}

export function isProtectedPath(path: string, roots: readonly string[] = defaultProtectedRoots()): boolean {
  return roots.some((root) => isInsidePath(root, path));
}

/** A local path (never UNC or a device path) outside every protected root. */
export function inWorkZone(path: string, roots: readonly string[] = defaultProtectedRoots()): boolean {
  const resolved = pathApi.resolve(path);
  const local = isWindows ? /^[A-Za-z]:\\/.test(resolved) : resolved.startsWith('/') && !resolved.startsWith('//');
  return local && !isProtectedPath(resolved, roots);
}

/**
 * Accept an absolute path the harness may create files under: platform-absolute, not UNC, no traversal,
 * and outside every default protected root. Returns the resolved path.
 */
export function assertHarnessLocation(path: string, label = 'path'): string {
  if (typeof path !== 'string' || !isPlatformAbsolute(path)) throw new Error(`${label} must be an absolute local path`);
  if (isWindows && /:/.test(path.slice(2))) throw new Error(`${label} contains an alternate data stream`);
  const resolved = pathApi.resolve(path);
  if (isProtectedPath(resolved)) throw new Error(`${label} is inside a protected root: ${resolved}`);
  return resolved;
}

/** Last-resort Git, Bash and Python locations on the original development machine. */
export const legacyTools = {
  git: 'E:/Must_System/Git/Git/cmd/git.exe',
  bash: 'E:/Must_System/Git/Git/bin/bash.exe',
  python: 'E:/Must_System/Anaconda/python.exe',
} as const;

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** Search PATH for the first executable named one of `names` (PATHEXT on Windows). */
export function whichSync(names: readonly string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const pathValue = env.PATH ?? env.Path ?? '';
  const directories = pathValue.split(isWindows ? ';' : ':').map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const extensions = isWindows ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : [''];
  for (const directory of directories) {
    if (!pathApi.isAbsolute(directory)) continue;
    for (const name of names) {
      const hasExtension = isWindows && /\.[a-z0-9]+$/i.test(name);
      for (const extension of hasExtension ? [''] : extensions) {
        const candidate = pathApi.join(directory, name + extension);
        if (isFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

/** Environment variable, then PATH, then the fixed path passed by the caller (null when there is none). */
export function findTool(envName: string, names: readonly string[], legacy: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env[envName]?.trim();
  if (configured) return isFile(configured) ? pathApi.resolve(configured) : null;
  const found = whichSync(names, env);
  if (found) return found;
  return legacy && isFile(legacy) ? legacy : null;
}

export function findGit(env: NodeJS.ProcessEnv = process.env): string | null {
  return findTool('HARNESS_GIT', ['git'], isWindows ? legacyTools.git : null, env);
}

export function findPython(env: NodeJS.ProcessEnv = process.env): string | null {
  return findTool('HARNESS_PYTHON', isWindows ? ['python'] : ['python3', 'python'], isWindows ? legacyTools.python : null, env);
}

/**
 * HARNESS_RTK, then PATH. A candidate counts only when HARNESS_RTK_SHA256 pins its hash; an unpinned PATH entry or
 * HARNESS_RTK makes rtk unavailable. No personal Codex path is consulted.
 */
export function findRtk(env: NodeJS.ProcessEnv = process.env): string | null {
  const usable = (path: string | null) => !!path && rtkPinnedHash(env) !== null;
  if (env.HARNESS_RTK?.trim()) {
    const configured = findTool('HARNESS_RTK', ['rtk'], null, env);
    return usable(configured) ? configured : null;
  }
  const onPath = whichSync(['rtk'], env);
  return usable(onPath) ? onPath : null;
}

/** HARNESS_RTK_SHA256 as lower-case hex, or null when unset or malformed. */
export function rtkPinnedHash(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.HARNESS_RTK_SHA256?.trim().toLowerCase() ?? '';
  return /^[0-9a-f]{64}$/.test(value) ? value : null;
}

/** Bash for the bash tool: HARNESS_BASH, then Git Bash on Windows (PATH, legacy) or /bin/bash on Linux. */
function bashCandidates(env: NodeJS.ProcessEnv): string[] {
  const configured = env.HARNESS_BASH?.trim();
  if (configured) return [pathApi.resolve(configured)];
  const dirs = (env.PATH ?? env.Path ?? '').split(pathApi.delimiter).map(d => d.trim().replace(/^"|"$/g, '')).filter(d => pathApi.isAbsolute(d));
  if (!isWindows) return ['/bin/bash', ...dirs.map(d => pathApi.join(d, 'bash'))];
  const git = whichSync(['git'], env);
  const candidates = git ? ['bin', 'usr/bin'].map(bin => pathApi.resolve(pathApi.dirname(git), '..', bin, 'bash.exe')) : [];
  const windows = env.SystemRoot ?? 'C:\\Windows';
  for (const dir of dirs) {
    if (!['System32', 'Sysnative'].some(name => samePath(dir, pathApi.join(windows, name)))) candidates.push(pathApi.join(dir, 'bash.exe'));
  }
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (base) candidates.push(pathApi.join(base, 'Git', 'bin', 'bash.exe'));
  }
  return [...new Set([...candidates, legacyTools.bash])];
}

export function findBash(env: NodeJS.ProcessEnv = process.env): string | null {
  return bashCandidates(env).find(isFile) ?? null;
}

export function requireBash(env: NodeJS.ProcessEnv = process.env): string {
  const failures: string[] = [];
  for (const path of bashCandidates(env)) {
    try {
      if (statSync(path).isFile()) return path;
      failures.push(`${path} (not a file)`);
    } catch (error) { failures.push(`${path} (${(error as NodeJS.ErrnoException).code})`); }
  }
  throw new Error(`Bash unavailable. Check HARNESS_BASH. Probed:\n${failures.join('\n')}`);
}

/** Directory holding playwright/ and browsers/: HARNESS_PLAYWRIGHT_ROOT, then the product-owned <dataRoot>/harness/tools. */
export function findPlaywrightRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const has = (root: string) => existsSync(pathApi.join(root, 'playwright', 'node_modules', '@playwright', 'test'));
  const configured = env.HARNESS_PLAYWRIGHT_ROOT?.trim();
  if (configured) return has(configured) ? pathApi.resolve(configured) : null;
  const product = pathApi.join(dataRoot(env), 'harness', 'tools');
  return has(product) ? product : null;
}

/** Default chat shell: PowerShell on Windows, bash elsewhere. */
export function defaultShell(): 'powershell' | 'bash' { return isWindows ? 'powershell' : 'bash'; }
