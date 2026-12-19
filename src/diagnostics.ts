/** Fixed local probes for doctor. The report contains only validated versions and fixed hints. */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { defaultShell, findBash, findGit, findPython, whichSync } from './platform.ts';
import { childEnv } from './chat/child-env.ts';
import { describeWriteRoots } from './security/write-roots.ts';

type Check = { status: 'ok'; version?: string } | { status: 'missing' | 'failed' | 'timeout'; hint: string };

const toolTimeout = 2500;
const backendTimeout = 5000;
const windows = process.platform === 'win32';

function powershell(env: NodeJS.ProcessEnv): string | null {
  const installedPwsh = env.ProgramFiles && join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
  const systemShell = env.SystemRoot && join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return whichSync(['pwsh.exe'], env)
    ?? (installedPwsh && existsSync(installedPwsh) ? installedPwsh : null)
    ?? whichSync(['powershell.exe'], env)
    ?? (systemShell && existsSync(systemShell) ? systemShell : null);
}

/** Keep OS startup paths and the prepared runtime's home and temp paths. */
function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {
    HOME: env.HOME, USERPROFILE: env.USERPROFILE, APPDATA: env.APPDATA, LOCALAPPDATA: env.LOCALAPPDATA,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_DATA_HOME: env.XDG_DATA_HOME, XDG_CACHE_HOME: env.XDG_CACHE_HOME,
    POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off', LC_ALL: 'C',
  };
  for (const key of ['SystemRoot', 'SystemDrive', 'WINDIR']) if (env[key]) safe[key] = env[key];
  return childEnv(safe, { ELECTRON_RUN_AS_NODE: env.ELECTRON_RUN_AS_NODE });
}

function probe(exe: string | null, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number,
  expected: RegExp, hint: string): Promise<Check> {
  if (!exe) return Promise.resolve({ status: 'missing', hint });
  return new Promise((resolve) => {
    const child = execFile(exe, args, { cwd, env, timeout, killSignal: 'SIGKILL', maxBuffer: 4096, windowsHide: true }, (error, stdout) => {
      if (error) return resolve({ status: error.killed ? 'timeout' : 'failed', hint });
      const output = expected.exec(stdout.trim());
      resolve(output ? { status: 'ok', ...(output[1] ? { version: output[1] } : {}) } : { status: 'failed', hint });
    });
    child.stdin?.end();
  });
}

function checkSqlite(): Check {
  try {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec("CREATE VIRTUAL TABLE smoke USING fts5(text, tokenize='trigram')");
      const version = db.prepare('SELECT sqlite_version() AS version').get()?.version;
      if (typeof version === 'string') return { status: 'ok', version };
    } finally { db.close(); }
  } catch { /* Report failure without exposing driver errors. */ }
  return { status: 'failed', hint: 'Check that this Node build includes node:sqlite with FTS5 trigram support.' };
}

export async function diagnosePlatform(runtime: string, env: NodeJS.ProcessEnv = process.env) {
  // Windows Store aliases may prompt or open the Store instead of returning a version.
  const storeAlias = /[\\/]Microsoft[\\/]WindowsApps(?:[\\/]|"|$)/i;
  const tools = windows ? { ...env, PATH: (env.PATH ?? env.Path ?? '').split(delimiter)
    .filter((dir) => !storeAlias.test(dir.trim())).join(delimiter) } : env;
  const pythonPath = findPython(tools);
  const pythonExe = windows && storeAlias.test(pythonPath ?? '') ? null : pythonPath;
  const safeEnv = childEnvironment(env);
  const [git, shell, python, backend] = await Promise.all([
    probe(findGit(tools), ['--version'], runtime, safeEnv, toolTimeout, /^git version ([\w.-]+)$/,
      'Check HARNESS_GIT or Git on PATH.'),
    windows
      ? probe(powershell(tools), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
        runtime, safeEnv, toolTimeout, /^(\d+(?:\.\d+){1,3})$/, 'Check PowerShell on PATH or in its standard install directory.')
      : probe(findBash(tools), ['--noprofile', '--norc', '--version'], runtime, safeEnv, toolTimeout,
        /^GNU bash, version ([\w.()-]+)/, 'Check HARNESS_BASH or Bash on this host.'),
    probe(pythonExe, ['-I', '-S', '-B', '--version'], runtime, safeEnv, toolTimeout, /^Python (3\.\d+\.\d+[\w.+-]*)$/,
      'Check HARNESS_PYTHON or Python 3 on PATH.'),
    probe(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url)], runtime,
      { ...safeEnv, ELECTRON_RUN_AS_NODE: env.ELECTRON_RUN_AS_NODE }, backendTimeout, /^workbench-ok$/,
      'Check that the local workbench files and loopback HTTP are available.'),
  ]);
  return {
    node: { status: 'ok', version: process.versions.node, platform: process.platform, arch: process.arch },
    writeRoots: describeWriteRoots(),
    sqlite: checkSqlite(), git, shell: { name: defaultShell(), ...shell }, python,
    backend: { scope: 'strict-workbench-loopback', ...backend },
  };
}

/** Run the real strict workbench in a timed child on an ephemeral loopback port. */
async function checkBackend(): Promise<void> {
  const { startWorkbench } = await import('./workbench/server.ts');
  const unavailable = () => { throw new Error('doctor does not access task data'); };
  const server = await startWorkbench({ list: unavailable, inspect: unavailable, create: unavailable, act: unavailable }, { port: 0 });
  try {
    const { port } = new URL(server.url);
    const response = await fetch(`http://127.0.0.1:${port}/classic/`, {
      method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(toolTimeout),
    });
    if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/html')) throw new Error('workbench response invalid');
  } finally { await server.close(); }
  process.stdout.write('workbench-ok\n');
}

if (import.meta.main) checkBackend().catch(() => { process.exitCode = 1; });
