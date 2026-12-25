/**
 * Write roots: where this process and its children may write. Reads are never restricted here.
 *
 * Two verdicts, deliberately different in strength:
 *  - `systemDriveWriteRefusal` is absolute and unconditional: the system drive (`C:\`) is read-only for every
 *    writer, in every permission mode, whatever HARNESS_PROTECT_SYSTEM_DRIVE says. This is the rule the permission
 *    layer enforces.
 *  - `writeRootRefusal` is the full allowlist (project root, the harness root, the data root) used for child
 *    processes and reported by `doctor`. It is stricter than the permission ladder on purpose: an agent may still
 *    be asked about a write to another drive, but a child we start is confined to these roots.
 *
 * The roots come from the startup environment, so a child that rewrites HOME/USERPROFILE/APPDATA for its own
 * tools cannot silently move the allowlist onto the system drive.
 */
import { dataRoot, defaultProtectedRoots, isWindows, pathApi } from '../platform.ts';

/** The system drive on Windows, where the OS, installed programs and user profiles live. */
export const SYSTEM_DRIVE_ROOT = isWindows ? pathApi.resolve(pathApi.parse(process.env.SystemDrive || 'C:').root) : '/';

// POSIX uses a single tree: treating every descendant of / as the OS drive blocks all edits.
const readOnlyRoots = isWindows ? [SYSTEM_DRIVE_ROOT] : defaultProtectedRoots();
function protectedWriteTarget(path: string): boolean {
  return (!isWindows && path === '/') || readOnlyRoots.some(root => isRootOf(root, path));
}

const pinnedDataRoot = pathApi.resolve(dataRoot());

/**
 * The directory that holds the data root and every other harness working directory (`F:\harness` on this machine).
 * HARNESS_WRITE_ROOT overrides it; otherwise it is the data root's parent, unless that is a drive root.
 */
function resolveHarnessRoot(): string {
  const configured = process.env.HARNESS_WRITE_ROOT?.trim();
  if (configured && pathApi.isAbsolute(configured)) return pathApi.resolve(configured);
  const parent = pathApi.dirname(pinnedDataRoot);
  return parent === pathApi.parse(pinnedDataRoot).root ? pinnedDataRoot : parent;
}

const pinnedHarnessRoot = resolveHarnessRoot();
const pinnedScratchRoot = pathApi.join(pinnedHarnessRoot, 'tmp');

/** `<harness root>/tmp`: the only scratch directory children and tools may use. */
export function scratchRoot(): string {
  return pinnedScratchRoot;
}

/** `<harness root>/cache`: package-manager, build and browser caches. */
export function cacheRoot(): string {
  return pathApi.join(pinnedHarnessRoot, 'cache');
}

/** The data root this process was started with, whatever the live environment says now. */
export function writeDataRoot(): string {
  return pinnedDataRoot;
}

/** The harness root this process was started with. */
export function harnessRoot(): string {
  return pinnedHarnessRoot;
}

/** Roots a child process may write, deduplicated. A relative or missing project adds nothing. */
export function writeRoots(project?: string): string[] {
  const roots = [pinnedHarnessRoot, pinnedDataRoot, pinnedScratchRoot];
  if (project && pathApi.isAbsolute(project)) roots.push(pathApi.resolve(project));
  return [...new Map(roots.map((root) => [isWindows ? root.toLowerCase() : root, root])).values()];
}

/**
 * True when `root` is `path` itself or a real ancestor of it. A shared string prefix is not containment, so
 * `F:\harness\proj-other` is not inside `F:\harness\proj`.
 */
function isRootOf(root: string, path: string): boolean {
  const relative = pathApi.relative(root, path);
  return relative === '' || (!relative.startsWith('..') && !pathApi.isAbsolute(relative));
}

function resolveTarget(target: string, project?: string): string | null {
  if (typeof target !== 'string' || !target.trim()) return null;
  try { return pathApi.resolve(project ?? process.cwd(), target); } catch { return null; }
}

/** True for the Windows system drive or a protected POSIX system path. */
export function isSystemDrivePath(target: string, project?: string): boolean {
  const resolved = resolveTarget(target, project);
  return resolved !== null && protectedWriteTarget(resolved);
}

/** True when `target` lies inside the write roots; a relative path resolves against `project` (or the cwd). */
export function insideWriteRoots(target: string, project?: string): boolean {
  const resolved = resolveTarget(target, project);
  return resolved !== null && !protectedWriteTarget(resolved) && writeRoots(project).some((root) => isRootOf(root, resolved));
}

export type WriteRootRefusal = { reason: string; path: string; roots: string[] };

/** Unconditional: the system drive is never writable. Null when the path is anywhere else. */
export function systemDriveWriteRefusal(target: string, project?: string): WriteRootRefusal | null {
  const resolved = resolveTarget(target, project);
  if (resolved === null) return { reason: '写入被拒：路径无法解析', path: String(target), roots: writeRoots(project) };
  if (!protectedWriteTarget(resolved)) return null;
  if (!isWindows) return { reason: `写入被拒：受保护的系统目录（${resolved}）`, path: resolved, roots: writeRoots(project) };
  return { reason: `写入被拒：${SYSTEM_DRIVE_ROOT} 是系统盘，只读不写（${resolved}）`, path: resolved, roots: writeRoots(project) };
}

/** The full allowlist verdict for child processes: null when writable, otherwise why it is refused. */
export function writeRootRefusal(target: string, project?: string): WriteRootRefusal | null {
  const resolved = resolveTarget(target, project);
  if (resolved === null) return { reason: '写入被拒：路径无法解析', path: String(target), roots: writeRoots(project) };
  const refusal = systemDriveWriteRefusal(resolved, project);
  if (refusal) return refusal;
  const roots = writeRoots(project);
  if (!roots.some((root) => isRootOf(root, resolved))) {
    return { reason: `写入被拒：不在允许的写入根内（${resolved}）`, path: resolved, roots };
  }
  return null;
}

/** One line per root for `doctor`, plus the platform-specific read-only roots. */
export function describeWriteRoots(project?: string): string[] {
  const writable = writeRoots(project).filter(root => !protectedWriteTarget(root));
  return [...writable.map(root => `可写 ${root}`), ...readOnlyRoots.map(root => `只读 ${root}`)];
}
