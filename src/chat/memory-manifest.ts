import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathKey } from '../platform.ts';

export const managerSource = 'repository:package.json#packageManager';
const manager = /^(?:npm|pnpm|yarn|bun)@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
const maxBytes = 65536;

export function manifestManager(text: string) {
  if (Buffer.byteLength(text) > maxBytes) return;
  try {
    const value = JSON.parse(text)?.packageManager;
    if (typeof value === 'string' && manager.test(value)) return value;
  } catch { /* incomplete or invalid manifest */ }
}

export function declaredManager(entry: {type: string; text: string}) {
  if (entry.type !== 'fact') return;
  const value = /^packageManager\s*[:=]\s*(\S+)$/.exec(entry.text.trim())?.[1];
  return value && manager.test(value) ? value : undefined;
}

/** Compare the physical root manifest with the open descriptor around a bounded read. */
export function currentManager(project: string) {
  const path = join(project, 'package.json');
  let fd: number | undefined;
  try {
    if (pathKey(realpathSync.native(path)) !== pathKey(path)) return;
    const before = lstatSync(path, {bigint:true});
    if (!before.isFile() || before.size > maxBytes) return;
    const matches = (st: typeof before) => st.isFile() && st.dev === before.dev && st.ino === before.ino &&
      st.size === before.size && st.mtimeNs === before.mtimeNs && st.ctimeNs === before.ctimeNs;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!matches(fstatSync(fd, {bigint:true}))) return;
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== Number(before.size) || !matches(fstatSync(fd, {bigint:true})) ||
        !matches(lstatSync(path, {bigint:true})) || pathKey(realpathSync.native(path)) !== pathKey(path)) return;
    return manifestManager(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, count)));
  } catch { return; } finally { if (fd !== undefined) closeSync(fd); }
}
