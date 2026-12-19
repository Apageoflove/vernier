import { spawn } from 'node:child_process';
import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { minimalChildEnv } from '../child-env.ts';

export const entry = fileURLToPath(new URL('./writer.mjs', import.meta.url));
const ipc = fileURLToPath(new URL('./ipc.mjs', import.meta.url));
const lockName = '.writer.lock';
const sessionName = 'writer.jsonl';

export function samePath(left, right) {
  if (process.platform === 'win32') return resolve(left).toLowerCase() === resolve(right).toLowerCase();
  return resolve(left) === resolve(right);
}

function contains(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function canonical(path, directory, label) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error(`${label} requires an absolute path`);
  const actual = await realpath(path);
  if (actual.includes('*')) throw new Error('Wildcard paths are invalid for writer launch');
  const stat = await lstat(actual);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(`Invalid ${label}`);
  return actual;
}

export async function prepareLaunch({ node, fallbackNode, sdk, adapter, sessionDir, supportReadPaths = [] }) {
  const primary = node ?? process.execPath;
  const candidates = [...new Set([primary, fallbackNode].filter(Boolean))];
  if (!candidates.length) throw new Error('Electron writer requires a trusted standalone Node executable');
  const sdkPath = await canonical(sdk, true, 'Pi SDK directory');
  const adapterPath = await canonical(adapter, false, 'writer adapter');
  const directory = await canonical(sessionDir, true, 'assigned session directory');
  if (!samePath(directory, sessionDir)) throw new Error('Assigned session directory resolves through a link');
  const readPaths = [sdkPath, adapterPath, await realpath(entry), await realpath(ipc)];
  for (const path of supportReadPaths) readPaths.push(await canonical(path, (await lstat(path)).isDirectory(), 'support path'));
  if (readPaths.some(path => contains(directory, path) || contains(path, directory))) {
    throw new Error('Assigned session storage overlaps writer read paths');
  }
  const lock = join(directory, lockName);
  const file = join(directory, sessionName);
  const lockFile = await open(lock, 'wx').catch(error => {
    if (error.code === 'EEXIST') throw new Error(`Writer session already locked: ${directory}`);
    throw error;
  });
  async function release() {
    await lockFile.close();
    await unlink(lock);
  }
  try {
    for (const name of await readdir(directory)) {
      if (name === lockName) continue;
      if (name !== sessionName) throw new Error(`Unexpected entry in assigned writer session directory: ${name}`);
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1) throw new Error('Writer session file must be a private regular file');
    }
    // Pi opens an empty file as a new session and immediately persists its header.
    const seed = await open(file, 'ax');
    await seed.close();
  } catch (error) {
    if (error.code !== 'EEXIST') { await release(); throw error; }
  }
  return { candidates, sdk: sdkPath, adapter: adapterPath, directory, file, readPaths, release };
}

export async function launch(layout, candidate) {
  const executable = await canonical(candidate, false, 'trusted Node executable');
  const flags = ['--permission', ...[...new Set([...layout.readPaths, layout.directory])]
    .map(path => `--allow-fs-read=${path}`), `--allow-fs-write=${layout.directory}`];
  const child = spawn(executable, [...flags, entry, layout.directory], {
    cwd: layout.directory, env: minimalChildEnv({
      HOME: layout.directory, USERPROFILE: layout.directory,
      NODE_DISABLE_COMPILE_CACHE: '1', PI_OFFLINE: '1',
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    }),
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'json',
  });
  return { child, executable, flags };
}