/** Fail-closed path primitives for the implicit loaders: project rules and role profiles. */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { pathApi } from '../platform.ts';

/** Metadata of a path as it exists on disk, without following a link; missing paths read as absent. */
export function lstatOrNull(path: string) {
  try { return lstatSync(path); } catch { return null; }
}

/** Same on-disk object, tolerating volumes that report no inode or device number. */
export function sameObject(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return (a.ino === 0 || b.ino === 0 || a.ino === b.ino) && (a.dev === 0 || b.dev === 0 || a.dev === b.dev);
}

/**
 * `dir` as a real directory reached from the trusted `root` without crossing a link, or null. `root` is the
 * boundary the user or host chose; every segment below it must be a plain directory, never a symbolic link,
 * a junction or any other reparse point, and a path that leaves `root` is refused.
 */
export function realDirectoryUnder(root: string, dir: string): string | null {
  const probe = probeDirectoryUnder(root, dir);
  return probe.kind === 'ok' ? probe.dir : null;
}

/**
 * Why a directory below a trusted root is usable or not: `ok` with its canonical path, `missing` when a
 * segment does not exist at all, `refused` when a segment is a link, another type, or lies outside `root`.
 */
export type DirectoryProbe = { kind: 'ok'; dir: string } | { kind: 'missing' } | { kind: 'refused'; path: string };

export function probeDirectoryUnder(root: string, dir: string): DirectoryProbe {
  const from = pathApi.resolve(root);
  const relative = pathApi.relative(from, pathApi.resolve(dir));
  if (relative === '') return { kind: 'ok', dir: from };
  if (relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) return { kind: 'refused', path: pathApi.resolve(dir) };
  let current = from;
  for (const segment of relative.split(pathApi.sep).filter(Boolean)) {
    const next = pathApi.join(current, segment);
    const stat = lstatOrNull(next);
    if (!stat) return { kind: 'missing' };
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { kind: 'refused', path: next };
    current = next;
  }
  return { kind: 'ok', dir: current };
}

/** True when `path` itself is a plain directory: present, not a link, not a file. */
export function isPlainDirectory(path: string): boolean {
  const stat = lstatOrNull(path);
  return !!stat && !stat.isSymbolicLink() && stat.isDirectory();
}

/**
 * Bytes of a plain regular file, read through the descriptor it was identified by. Null when the path is
 * missing, a link, another type, or was replaced between the check and the read, so a loader never returns
 * content that came from somewhere else.
 */
export function readPlainFile(file: string): { buffer: Buffer; mtimeMs: number } | null {
  const link = lstatOrNull(file);
  if (!link || link.isSymbolicLink() || !link.isFile()) return null;
  const handle = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(handle);
    if (!opened.isFile() || !sameObject(opened, link) || opened.size !== link.size) return null;
    return { buffer: readFileSync(handle), mtimeMs: opened.mtimeMs };
  } finally {
    closeSync(handle);
  }
}
