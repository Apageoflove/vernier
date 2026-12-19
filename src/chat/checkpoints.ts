/** Per-turn file snapshots for edit/write tools, with hash-checked undo. */
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isPlatformAbsolute, pathApi, pathKey, samePath } from '../platform.ts';
import { canonicalFile } from '../security/policy.ts';
import { withUndoRollback } from './checkpoint-rollback.ts';
import { changePreview, type FileChange } from '../pi/progress.ts';
import type { TurnChangeBlock, TurnFileRestoreInput } from './types.ts';

export type CheckpointEntry = {
  path: string;
  existed: boolean;
  via?: 'shell';
  /** Snapshot file name inside the turn directory, null when the file was created by the turn. */
  originalFile: string | null;
  originalHash: string | null;
  /** Hash after the last write in this turn; null until finalized or when the file was removed. */
  afterHash: string | null;
  /** True when the file no longer existed when the entry was last finalized (a shell command deleted it). */
  removed?: boolean;
};
export type CheckpointManifest = { files: CheckpointEntry[] };
type ManifestRecord = { path: string; [key: string]: unknown };
export type RewindPoint = { id: string; restoredPaths?: ReadonlySet<string>; shellPaths?: ReadonlySet<string> };
export type RewindOmission = { turnId: string; path?: string; reason: string; blocking?: boolean };
export type RewindTarget = {
  path: string; project: string; expected: string | null; target: string | null; source: string | null; mode?: number;
};
export type RewindPlan = {
  files: { turnId: string; path: string; via: 'tool' | 'shell'; before: string | null; after: string | null }[];
  omissions: RewindOmission[]; conflicts: string[]; changes: RewindTarget[];
  turns: Record<string, { restored: string[]; conflicts: string[] }>;
};

/** Snapshot handle for one running turn. */
export interface TurnCheckpoint {
  /** Save the original file once per turn; call before a write. */
  record(path: string): void;
  /** Save an original taken earlier (a shell snapshot); null means the file did not exist. No-op when already recorded. */
  recordOriginal(path: string, original: Buffer | null): void;
  /** True when the path already has an entry in this turn. */
  has(path: string): boolean;
  /** Update the post-write hash and return the net change for this turn. */
  finalize(path: string, onlyIfChanged?: boolean): FileChange | null;
  /** Absolute paths touched in this turn. */
  paths(): string[];
}

export interface Checkpoints {
  retired(conversationId: string, turnId: string): boolean;
  retire(conversationId: string, turns: string[]): string[];
  forTurn(conversationId: string, turnId: string): TurnCheckpoint;
  /** Verify all originals, endpoint continuity and live paths without writing anything. */
  plan(conversationId: string, points: RewindPoint[], projectFor: (path: string) => string): RewindPlan;
  /** Undo the given turns newest-first, stopping the whole selection on any conflict. */
  undo(conversationId: string, turnIdsNewestFirst: string[]): { restored: string[]; conflicts: string[]; turns: Record<string, { restored: string[]; conflicts: string[] }> };
  /** Check the persisted file list even when the later turn has no rendered change block. */
  recordedPath(conversationId: string, turnId: string, matches: (path: string) => boolean): boolean;
  /** Read one non-retired turn's manifest for the detail view, without opening any snapshots or workspace files. */
  fileRestorePaths(conversationId: string, turnId: string): ReadonlySet<string>;
  /** Apply one finalized manifest entry, leaving the legacy undo transaction independent. */
  restoreFile(input: {
    conversationId: string; turnId: string; project: string; path: string;
    direction: TurnFileRestoreInput['direction']; previousState: TurnChangeBlock['fileRestore'];
  }): { changed: boolean; state?: TurnChangeBlock['fileRestore'] };
  /** Delete every snapshot of a conversation. */
  remove(conversationId: string): void;
}

const previewLimit = 1_000_000;
const manifestName = 'manifest.json';
const retirementNames = ['retired.json', 'retiring.json'];

/** Store snapshots under <runtime>/chat/checkpoints/<conversation>/<turn>/. */
export function createCheckpoints(runtime: string): Checkpoints {
  /** Resolve an existing storage root without creating anything on a restore retry. */
  const turnDir = (conversationId: string, turnId: string, createRuntime = true) => {
    safeId(conversationId); safeId(turnId);
    if (createRuntime) mkdirSync(runtime, { recursive: true });
    return canonicalFile(runtime, join('chat', 'checkpoints', conversationId, turnId), { write: true });
  };
  const retired = (dir: string) => retirementNames.some(name => existsSync(join(dir, name)));
  const load = (dir: string): CheckpointManifest => {
    if (retired(dir)) throw new Error('这一轮的检查点已清理');
    if (!existsSync(join(dir, manifestName))) return { files: [] };
    return JSON.parse(readFileSync(join(dir, manifestName), 'utf8')) as CheckpointManifest;
  };
  const save = (dir: string, manifest: CheckpointManifest) => {
    mkdirSync(dir, { recursive: true });
    const temp = join(dir, `manifest-${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(manifest, null, 2), { flag: 'wx', flush: true });
      renameSync(temp, join(dir, manifestName));
    } finally { rmSync(temp, { force: true }); }
  };
  const find = (manifest: CheckpointManifest, path: string) => manifest.files.find((f) => samePath(f.path, path));

  /** Load the manifest container without letting a malformed row conceal other captures. */
  function readRows(dir: string, name: string): unknown[] {
    const file = canonicalFile(runtime, join(dir, name));
    if (!regularFile(file)) return [];
    const manifest: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!manifest || typeof manifest !== 'object' || !('files' in manifest) || !Array.isArray(manifest.files)) {
      throw new Error('逐文件检查点清单损坏');
    }
    return manifest.files;
  }

  /** Read the ownership data before trusting a persisted path or hash. */
  function readEntry(entry: unknown): ManifestRecord {
    if (!entry || typeof entry !== 'object' || !('path' in entry) || typeof entry.path !== 'string') {
      throw new Error('逐文件检查点路径记录损坏');
    }
    return { ...entry, path: entry.path };
  }

  /** Strict readers that grant individual restore or ownership require the whole manifest to parse. */
  function readEntries(dir: string, name: string): ManifestRecord[] {
    return readRows(dir, name).map(readEntry);
  }

  /** Fold repeated paths newest-first before checking their single live endpoint. */
  function plan(conversationId: string, points: RewindPoint[], projectFor: (path: string) => string, allowRetry = false): RewindPlan {
    const result: RewindPlan = { files: [], changes: [], conflicts: [], omissions: [], turns: {} };
    const paths = new Map<string, { change: RewindTarget; steps: string[] }>();
    const conflicts = new Set<string>();
    for (const point of points) {
      result.turns[point.id] = { restored: [], conflicts: [] };
      const seen = new Set<string>();
      let entries: unknown[];
      let dir: string;
      try {
        dir = turnDir(conversationId, point.id, false);
        if (retired(dir)) throw new Error('所选范围包含已清理的检查点');
        entries = readRows(dir, manifestName);
      } catch (error) {
        result.omissions.push({ turnId: point.id, reason: String(error), blocking: true });
        continue;
      }
      for (const [index, row] of entries.entries()) {
        let path: string | undefined;
        try {
          const entry = readEntry(row);
          path = entry.path;
          const key = pathKey(path);
          if (!isPlatformAbsolute(path)) throw new Error('清单缺少绝对路径');
          if (seen.has(key)) throw new Error('同一检查点重复记录了此文件');
          seen.add(key);
          const project = projectFor(path);
          canonicalFile(project, path, { write: true });
          const endpoints = finalizedEndpoints(entry, index);
          if (!endpoints) {
            const incomplete = entry.afterHash === null && entry.removed === undefined;
            result.omissions.push({ turnId: point.id, path, reason: incomplete ? '快照尚未收尾' : '快照端点损坏', blocking: !incomplete });
            continue;
          }
          const { before, after } = endpoints;
          const source = before === null ? null : canonicalFile(runtime, join(dir, `${index}.orig`));
          if (source && (!regularFile(source) || hashFile(source, true) !== before)) throw new Error('检查点原件校验失败');
          const via = entry.via === 'shell' || point.shellPaths?.has(key) ? 'shell' : 'tool';
          result.files.push({ turnId: point.id, path, via, before, after });
          const expected = point.restoredPaths?.has(key) ? before : after;
          const previous = paths.get(key);
          if (previous && previous.change.target !== expected) conflicts.add(path);
          const item = previous ?? { change: { project, path, expected, target: before, source }, steps: [] };
          item.change.target = before;
          item.change.source = source;
          if (before !== expected) item.steps.push(point.id);
          paths.set(key, item);
        } catch (error) {
          result.omissions.push({ turnId: point.id, path, reason: String(error), blocking: true });
        }
      }
    }
    let entirelyRestored = allowRetry && !conflicts.size;
    for (const { change, steps } of paths.values()) {
      try {
        const current = workspaceFile(change.project, change.path);
        change.mode = current.mode;
        if (current.hash !== change.target) entirelyRestored = false;
        if (current.hash !== change.expected) conflicts.add(change.path);
        if (change.expected !== change.target) result.changes.push(change);
        for (const id of steps) result.turns[id]!.restored.push(change.path);
      } catch (error) {
        result.omissions.push({ turnId: steps[0] ?? points[0]!.id, path: change.path, reason: String(error), blocking: true });
      }
    }
    for (const omission of result.omissions) {
      if (omission.path && paths.has(pathKey(omission.path))) omission.blocking = true;
    }
    if (entirelyRestored && !result.omissions.some(item => item.blocking)) {
      result.changes = [];
      for (const own of Object.values(result.turns)) own.restored = [];
      return result;
    }
    result.conflicts = [...conflicts];
    if (result.conflicts.length || result.omissions.some(item => item.blocking)) {
      for (const own of Object.values(result.turns)) {
        own.conflicts = own.restored.filter(path => conflicts.has(path));
        own.restored = [];
      }
      result.changes = [];
    }
    return result;
  }

  /** Retire the new redo snapshot along with the original file for this entry. */
  function prepareRetirement(conversationId: string, turnId: string) {
    const dir = turnDir(conversationId, turnId);
    const done = canonicalFile(runtime, join(dir, 'retired.json'));
    if (existsSync(done)) return null;
    const marker = canonicalFile(runtime, join(dir, 'retiring.json'));
    const manifest = canonicalFile(runtime, join(dir, manifestName));
    const pending = existsSync(marker);
    if (pending && existsSync(manifest)) throw new Error('检查点状态冲突');
    if (!pending && !existsSync(manifest)) return null;
    const { files } = JSON.parse(readFileSync(pending ? marker : manifest, 'utf8')) as CheckpointManifest;
    const originals: string[] = [];
    for (const [index, entry] of files.entries()) {
      const after = canonicalFile(runtime, join(dir, `${index}.after`));
      if (regularFile(after)) originals.push(after);
      if (entry.originalFile === null && entry.existed === false) continue;
      if (entry.originalFile !== `${index}.orig` || entry.existed !== true) throw new Error('检查点原件名称异常');
      const original = canonicalFile(runtime, join(dir, entry.originalFile));
      if (pending && !existsSync(original)) continue;
      if (hashFile(original) !== entry.originalHash) throw new Error('检查点原件校验失败');
      originals.push(original);
    }
    return { turnId, done, manifest, pending, marker, originals };
  }

  return {
    retired(conversationId, turnId) {
      try { return retired(turnDir(conversationId, turnId, false)); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
        throw error;
      }
    },
    retire(conversationId, turns) {
      // Validate the entire selection before the first destructive operation.
      const plans = turns.map(id => prepareRetirement(conversationId, id)).filter(plan => plan !== null);
      for (const { done, manifest, pending, marker, originals } of plans) {
        // Commit loss of undo before unlinking. A retry resumes using the same manifest.
        if (!pending) renameSync(manifest, marker);
        for (const original of originals) unlinkSync(original);
        renameSync(marker, done);
      }
      return plans.map(plan => plan.turnId);
    },
    forTurn(conversationId, turnId) {
      const dir = turnDir(conversationId, turnId);
      return {
        record(path) {
          const absolute = pathApi.resolve(path);
          const manifest = load(dir);
          if (find(manifest, absolute)) return;
          const existed = existsSync(absolute);
          let originalFile: string | null = null;
          if (existed) {
            originalFile = `${manifest.files.length}.orig`;
            mkdirSync(dir, { recursive: true });
            copyFileSync(absolute, join(dir, originalFile));
          }
          manifest.files.push({ path: absolute, existed, originalFile, originalHash: originalFile ? hashFile(join(dir, originalFile)) : null, afterHash: null });
          save(dir, manifest);
        },
        recordOriginal(path, original) {
          const absolute = pathApi.resolve(path);
          const manifest = load(dir);
          if (find(manifest, absolute)) return;
          let originalFile: string | null = null;
          if (original) {
            originalFile = `${manifest.files.length}.orig`;
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, originalFile), original);
          }
          manifest.files.push({ path: absolute, existed: original !== null, originalFile, originalHash: original ? hashBytes(original) : null, afterHash: null, via: 'shell' });
          save(dir, manifest);
        },
        has(path) { return !!find(load(dir), pathApi.resolve(path)); },
        finalize(path, onlyIfChanged = false) {
          const absolute = pathApi.resolve(path);
          const manifest = load(dir);
          const entry = find(manifest, absolute);
          if (!entry) return null;
          const current = existsSync(absolute) ? hashFile(absolute) : null;
          if (onlyIfChanged && entry.removed !== undefined && entry.afterHash === current) return null;
          if (entry.afterHash !== current) {
            // A continued turn can replace the recorded endpoint. Its previous redo bytes then expire.
            const redo = canonicalFile(runtime, join(dir, `${manifest.files.indexOf(entry)}.after`));
            if (regularFile(redo)) unlinkSync(redo);
          }
          entry.afterHash = current;
          entry.removed = entry.afterHash === null;
          save(dir, manifest);
          const before = entry.originalFile ? readText(join(dir, entry.originalFile)) : '';
          const after = existsSync(absolute) ? readText(absolute) : '';
          const previewState = typeof before !== 'string' ? before.state : typeof after !== 'string' ? after.state : undefined;
          const preview: FileChange = typeof before === 'string' && typeof after === 'string'
            ? changePreview(absolute, before, after)
            : { path: absolute, line: 1, before: '', after: '', truncated: true, previewState };
          return { ...preview, path: absolute, net: true, created: !entry.existed, reverted: entry.afterHash === entry.originalHash };
        },
        paths() { return load(dir).files.map((f) => f.path); },
      };
    },
    plan,
    undo(conversationId, turnIds) {
      const batch = plan(conversationId, turnIds.map(id => ({ id })), dirname, true);
      const invalid = batch.omissions.find(item => item.blocking);
      if (invalid) throw new Error(invalid.reason);
      return withUndoRollback(runtime, remember => {
        for (const change of batch.changes) {
          remember(change.path, backup => {
            if (workspaceFile(change.project, change.path).hash === change.expected) return;
            applyRewindFile({ ...change, expected: change.target, target: change.expected, source: backup });
          });
          applyRewindFile(change);
        }
        return { restored: batch.changes.map(change => change.path), conflicts: batch.conflicts, turns: batch.turns };
      });
    },
    recordedPath(conversationId, turnId, matches) {
      const dir = turnDir(conversationId, turnId, false);
      return [manifestName, ...retirementNames].some(name => readEntries(dir, name).some(entry => matches(entry.path)));
    },
    fileRestorePaths(conversationId, turnId) {
      const seen = new Set<string>(), paths = new Set<string>();
      try {
        const dir = turnDir(conversationId, turnId, false);
        for (const [index, entry] of readEntries(dir, manifestName).entries()) {
          const key = pathKey(entry.path);
          if (seen.has(key)) {
            paths.delete(key);
            continue;
          }
          seen.add(key);
          const endpoints = finalizedEndpoints(entry, index);
          if (endpoints && endpoints.before !== endpoints.after && isPlatformAbsolute(entry.path)) paths.add(key);
        }
      } catch {
        // An unreadable or malformed manifest cannot advertise restore, but the history is still readable.
        paths.clear();
      }
      return paths;
    },
    restoreFile({ conversationId, turnId, project, path, direction, previousState }) {
      const dir = turnDir(conversationId, turnId, false);
      if (retired(dir)) throw new Error('这一轮的检查点已清理');
      const entries = readEntries(dir, manifestName);
      const matches = entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => samePath(entry.path, path));
      if (matches.length !== 1) throw new Error('选中的变更缺少唯一匹配的检查点');
      const { entry, index } = matches[0]!;
      const endpoints = finalizedEndpoints(entry, index);
      if (!endpoints) throw new Error('逐文件检查点尚未收尾或清单损坏');
      const { before, after } = endpoints;
      if (before === after) throw new Error('该检查点没有可还原的实际变更');

      const original = before === null ? null : canonicalFile(runtime, join(dir, `${index}.orig`));
      if (original && (!regularFile(original) || hashFile(original, true) !== before)) throw new Error('检查点原件校验失败');
      const redo = canonicalFile(runtime, join(dir, `${index}.after`), { write: true });
      const hasRedo = !!regularFile(redo);
      if (hasRedo && hashFile(redo, true) !== (after ?? emptyHash)) throw new Error('重做副本校验失败');
      if (previousState !== undefined && !hasRedo) throw new Error('重做副本缺失');

      const expected = direction === 'restore' ? after : before;
      const target = direction === 'restore' ? before : after;
      const state = direction === 'restore' ? 'restored' : 'reapplied';
      const current = workspaceFile(project, path);
      if (current.hash === target) return { changed: false, state: hasRedo ? state : undefined };
      if (current.hash !== expected) throw new Error('文件内容与检查点冲突，请先核对工作区');
      if (direction === 'reapply' && !hasRedo) throw new Error('没有可用的重做副本，请先还原此变更');

      // The persisted, verified after snapshot also records the intent for a retry after a process restart.
      const recheck = () => {
        if (workspaceFile(project, path).hash !== expected) throw new Error('文件内容与检查点冲突，请先核对工作区');
      };
      if (!hasRedo) {
        stageFile(redo, after === null ? null : path, after ?? emptyHash, recheck, 0o600);
      }
      if (target === null) {
        recheck();
        unlinkSync(path);
      } else {
        const source = direction === 'restore' ? original! : redo;
        stageFile(path, source, target, recheck, current.mode ?? regularFile(source)?.mode);
      }
      return { changed: true, state };
    },
    remove(conversationId) {
      safeId(conversationId);
      mkdirSync(runtime, { recursive: true });
      const dir = canonicalFile(runtime, join('chat', 'checkpoints', conversationId), { write: true });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const emptyHash = hashBytes(Buffer.alloc(0));

/** Read endpoint hashes from the manifest, where null is an explicit absence and undefined is incomplete. */
function finalizedEndpoints(entry: ManifestRecord, index: number): { before: string | null; after: string | null } | undefined {
  const before = entry.existed === true && entry.originalFile === `${index}.orig` && isHash(entry.originalHash)
    ? entry.originalHash : entry.existed === false && entry.originalFile === null && entry.originalHash === null ? null : undefined;
  const after = entry.removed === true && entry.afterHash === null
    ? null : (entry.removed === undefined || entry.removed === false) && isHash(entry.afterHash) ? entry.afterHash : undefined;
  return before === undefined || after === undefined ? undefined : { before, after };
}

/** Check the expected SHA-256 representation before using a manifest value. */
function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** Distinguish absence from links, directories and unreadable files. */
function regularFile(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink > 1)) throw new Error('路径必须是无链接的普通文件');
  return entry;
}

/** Keep the single-file operation inside an existing physical parent with no link hops. */
export function workspaceFile(project: string, path: string): { hash: string | null; mode?: number } {
  canonicalFile(project, path, { write: true });
  const parent = dirname(path);
  if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) throw new Error('文件所在目录已不存在或不是目录');
  const entry = regularFile(path);
  const physical = realpathSync.native(entry ? path : parent);
  if (!samePath(entry ? path : parent, physical)) throw new Error('文件路径已重定向');
  return entry ? { hash: hashFile(path, true), mode: entry.mode } : { hash: null };
}

/** Open only a regular file, rechecking the opened handle after the path checks. */
function openRegularFile(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile() || entry.nlink > 1) throw new Error('打开的路径必须是无链接的普通文件');
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Flush and hash a private sibling before renaming it over the destination on the same volume. */
export function stageFile(destination: string, source: string | null, expected: string, recheck: () => void, mode?: number): void {
  recheck();
  const temporary = join(dirname(destination), `.harness-file-restore-${randomUUID()}.tmp`);
  const output = openSync(temporary, 'wx', mode);
  try {
    try {
      if (source !== null) {
        const input = openRegularFile(source);
        const chunk = Buffer.allocUnsafe(64 * 1024);
        try {
          let bytes: number;
          while ((bytes = readSync(input, chunk)) > 0) writeFileSync(output, chunk.subarray(0, bytes));
        } finally { closeSync(input); }
      }
      fsyncSync(output);
    } finally { closeSync(output); }
    if (hashFile(temporary, true) !== expected) throw new Error('暂存文件校验失败，原文件未改动');
    // The last content check narrows the external edit window. Rename is atomic but this is not a filesystem CAS.
    recheck();
    renameSync(temporary, destination);
  } finally { rmSync(temporary, { force: true }); }
}

/** Change a single live endpoint after verifying its bytes immediately before replacement. */
export function applyRewindFile(change: RewindTarget): void {
  const recheck = () => {
    if (workspaceFile(change.project, change.path).hash !== change.expected) throw new Error(`文件内容与检查点冲突：${change.path}`);
  };
  if (change.target === null) { recheck(); unlinkSync(change.path); }
  else {
    if (!change.source) throw new Error('缺少恢复副本');
    stageFile(change.path, change.source, change.target, recheck, change.mode ?? regularFile(change.source)?.mode);
  }
}

/** Restrict private directory names to a single safe component. */
function safeId(id: string): void {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error(`invalid checkpoint id: ${id}`);
}

/** Stream the hash so large checkpoints do not have to fit in memory. */
function hashFile(path: string, requireRegular = false): string {
  const hash = createHash('sha256'), chunk = Buffer.allocUnsafe(64 * 1024);
  const fd = requireRegular ? openRegularFile(path) : openSync(path, 'r');
  try {
    let bytes: number;
    while ((bytes = readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, bytes));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}
function hashBytes(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

function readText(path: string): string | { state: NonNullable<FileChange['previewState']> } {
  try {
    if (statSync(path).size > previewLimit) return { state: 'oversize' };
    const buffer = readFileSync(path);
    if (buffer.length > previewLimit) return { state: 'oversize' };
    if (buffer.includes(0) || !isUtf8(buffer)) return { state: 'binary' };
    return buffer.toString('utf8');
  } catch { return { state: 'io-error' }; }
}
