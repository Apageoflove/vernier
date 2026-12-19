/** Open the local workbench in an installed Chromium app window using its own profile under the runtime (Windows only; elsewhere the caller prints the URL). */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalFile } from '../security/policy.ts';
import { childEnv } from '../chat/child-env.ts';

/** A browser that exits this soon after launch handed the URL to an already running instance. */
const handOffMs = 8_000;

/** Return false when the operator should open the printed loopback URL manually. */
export async function openWorkbenchWindow(runtime: string, url: string, onExit: () => void): Promise<boolean> {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((root): root is string => !!root);
  const candidates = ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'];
  const executable = candidates.flatMap((candidate) => roots.map((root) => join(root, candidate))).find(existsSync);
  if (!executable) return false;
  const profile = canonicalFile(runtime, 'workbench-browser', { write: true });
  mkdirSync(profile, { recursive: true });
  // The browser keeps its own profile under the runtime, but its temp and cache never leave the F drive.
  const base: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'HOME','USERPROFILE','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','XDG_DATA_HOME']) if (process.env[key]) base[key] = process.env[key];
  const env = childEnv(base);
  const child = spawn(executable, [`--app=${url}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--disable-background-networking', '--disable-breakpad'], {
    env, cwd: runtime, shell: false, detached: true, stdio: 'ignore', windowsHide: false,
  });
  const launchedAt = Date.now();
  return new Promise((resolve) => {
    child.once('spawn', () => {
      child.once('exit', () => { if (Date.now() - launchedAt >= handOffMs) onExit(); });
      child.unref();
      resolve(true);
    });
    child.once('error', () => resolve(false));
  });
}
