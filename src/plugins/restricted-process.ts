// Trusted host only. Launch through the prepared Windows AppContainer bridge or fail closed.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { minimalChildEnv } from '../chat/child-env.ts';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { OrchestralProcess } from './orchestral-media.ts';

/** Shared pipe type. Plugin protocol adapters never import a process launcher at runtime. */
export type RestrictedChild = ChildProcessWithoutNullStreams;
export const programRoot = 'E:\\agent\\codex\\tmp\\trutina-plugins\\program';
export const workRoot = 'E:\\agent\\codex\\tmp\\trutina-plugins\\work';
const host = join(programRoot, '.host');
// Updated only after reviewing the bridge source. A packaged backend need not ship the compiler inputs.
const sourceHash = '91797eeca62b3555bd2971545bff36d94c0bc5877eef8f5a9f61561b1b56a0e2';
const cacheKeys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CACHE_HOME', 'npm_config_cache'];
const switches = { HARNESS_PROTECT_SYSTEM_DRIVE: '1', NODE_DISABLE_COMPILE_CACHE: '1' };

/** Require an existing canonical descendant with no aliases, streams, links or device names. */
function checkedPath(path: string, root: string, file: boolean): string {
  if (typeof path !== 'string' || !/^e:[\\/]/i.test(path) || path.slice(3).split(/[\\/]/).some(part =>
    !part || /[:*?"<>|\x00-\x1f]|[. ]$|^(?:aux|nul|prn|con|com\d|lpt\d)(?:\.|$)/iu.test(part))) throw Error();
  const full = resolve(path);
  if (!full.toLowerCase().startsWith(root.toLowerCase() + '\\')) throw Error();
  for (let p = full; p !== dirname(p); p = dirname(p)) {
    const entry = lstatSync(p);
    if (file && p === full ? !entry.isFile() || entry.nlink !== 1 || !entry.size : !entry.isDirectory()) throw Error();
  }
  if (realpathSync.native(full).toLowerCase() !== full.toLowerCase()) throw Error();
  return full;
}

/** Verify host artifacts before spawn. The bridge rehashes the program while holding a non-shareable write lock. */
function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Return the bridge's binary pipes, shared directly with its only job member. Never spawn the target as a fallback. */
export function restrictedLaunch(spec: OrchestralProcess): ChildProcessWithoutNullStreams {
  if (spec.signal?.aborted) throw Error('cancelled');
  try {
    if (process.platform !== 'win32' || !(spec.signal instanceof AbortSignal) || !Array.isArray(spec.args)
      || spec.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw Error();
    const cwd = checkedPath(spec.cwd, workRoot, false);
    const executable = checkedPath(spec.executable, programRoot, true);
    const key = relative(programRoot, executable).toLowerCase();
    if (!['node.exe', 'ffmpeg.exe', 'ffprobe.exe'].includes(key)) throw Error();
    const bridge = checkedPath(join(host, 'plugin-sandbox.exe'), host, true);
    const manifest = checkedPath(join(host, 'pins.json'), host, true);
    const pins = JSON.parse(readFileSync(manifest, 'utf8'));
    const pin = pins.tools[key];
    if (pins.profile !== 'Trutina.Plugins.Local.v1' || !/^S-1-15-2(?:-\d+){7}$/.test(pins.packageSid)
      || !Object.hasOwn(pins.tools, key) || typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin)
      || digest(bridge) !== pins.bridge || pins.source !== sourceHash)
      throw Error();

    // The sandbox has no volume-root listing rights. Pin entry paths here so Node needn't lstat E:\ on import.
    const args = [...spec.args];
    if (key === 'node.exe') {
      for (const arg of args) {
        if (arg === '--') break;
        if (/\.mjs$/iu.test(arg)) checkedPath(arg, programRoot, true);
      }
      args.unshift('--preserve-symlinks', '--preserve-symlinks-main');
    }

    // Keep the privileged bridge out of the plugin cwd and never inherit the host or a caller's loader options.
    const env: Record<string, string> = { ...switches, SystemRoot: process.env.SystemRoot! };
    if (!env.SystemRoot) throw Error();
    for (const name of cacheKeys) env[name] = host;
    for (const [name, value] of Object.entries(spec.env)) {
      if (cacheKeys.includes(name) ? value !== spec.cwd : !Object.hasOwn(switches, name) || value !== '1') throw Error();
    }
    const child = spawn(bridge, [executable, cwd, pin, ...args], {
      cwd: host, env: minimalChildEnv(env, {}), stdio: 'pipe', windowsHide: true, shell: false, timeout: 125_000,
    });
    // Killing the bridge closes the only job handle, including during suspended startup.
    const abort = () => { child.kill('SIGKILL'); };
    spec.signal.addEventListener('abort', abort, { once: true });
    child.once('close', () => spec.signal.removeEventListener('abort', abort));
    if (spec.signal.aborted) abort();
    return child;
  } catch { throw Error('isolation_required'); }
}
