/**
 * Shadow git snapshots of a project, kept under <runtime>/chat/shadow/<projectHash>, so file changes made by shell
 * commands can be listed and undone. Works for projects that are not git repositories; the project's own .git,
 * global and system git config are never used.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, opendirSync, openSync,
  readFileSync, readSync, realpathSync, statSync, writeFileSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { findGit, gitDirectoryArgs, isInsidePath, isPlatformAbsolute, isWindows, pathApi, pathKey } from '../platform.ts';
import { childEnv } from './child-env.ts';
import { canonicalFile } from '../security/policy.ts';
import type { FileChange } from '../pi/progress.ts';
import type { TurnCheckpoint } from './checkpoints.ts';

/** The historical `commit` field accepts either an older commit or a private tree object ID. */
export type ShadowSnapshot = { commit: string; project: string; gitDir: string; files: number };
export type ShadowSkip = { skipped: string };
export type ShadowChange = { path: string; status: 'A' | 'M' | 'D' };

export type ShadowOptions = {
  runtime: string;
  git?: string | null;
  maxFiles?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** Absolute directories never snapshotted even when inside the project (the harness runtime and data). */
  exclude?: readonly string[];
};

/** Directories skipped in every snapshot on top of the project's .gitignore files. */
export const defaultShadowIgnores = ['node_modules/', '.venv/', 'venv/', 'dist/', 'build/', '.next/', 'target/', '__pycache__/', '.git/', '.pytest_cache/', '.mypy_cache/', '.turbo/', '.cache/'];

export interface Shadow {
  snapshot(project: string): Promise<ShadowSnapshot | ShadowSkip>;
  /** Paths (relative, forward slashes) that differ between the snapshot and the work tree now. */
  changes(snapshot: ShadowSnapshot): Promise<ShadowChange[]>;
  /** File content in the snapshot, or null when it did not exist there. */
  original(snapshot: ShadowSnapshot, relativePath: string): Promise<Buffer | null>;
}

/** Persist reliable shell edits independently so an unreadable original cannot hide later files. */
export async function captureShadowFiles(options: {
  shadow: Shadow; snapshot: ShadowSnapshot; checkpoint: TurnCheckpoint; limit: number;
  include: (path: string) => boolean; changed: (change: FileChange) => void; omitted: (path: string, reason: string) => void;
}): Promise<number> {
  const { shadow, snapshot, checkpoint } = options;
  let captured = 0, capped = 0;
  for (const change of await shadow.changes(snapshot)) {
    const path = pathApi.resolve(snapshot.project, ...change.path.split('/'));
    if (!options.include(path)) continue;
    if (captured >= options.limit) { capped++; continue; }
    try {
      canonicalFile(snapshot.project, path);
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (current && (!current.isFile() || current.nlink !== 1)) throw new Error('文件不是普通的独立文件');
      const original = change.status === 'A' ? null : await shadow.original(snapshot, change.path);
      if (original === null && change.status !== 'A') throw new Error('无法读取命令执行前的原件');
      checkpoint.recordOriginal(path, original);
      const finalized = checkpoint.finalize(path);
      if (!finalized) throw new Error('文件快照未收尾');
      options.changed(finalized);
      captured++;
    } catch (error) { options.omitted(path, error instanceof Error ? error.message : String(error)); }
  }
  return capped;
}

const devNull = isWindows ? 'NUL' : '/dev/null';

type SmallTree = { digest: string; tree: string; files: Map<string, string>; repository: string };

/** Bind reuse to the original private index, loose empty tree, repository controls and physical directories. */
function emptyIdentity(project: string, gitDir: string, tree: string, options: ShadowOptions): string | null {
  try {
    const exe = options.git === undefined ? findGit() : options.git;
    if (!exe || tree.length !== 40 || process.env.GIT_TEMPLATE_DIR || process.env.GIT_INDEX_VERSION) return null;
    const stamp = createHash('sha256').update(JSON.stringify([project, gitDir, exe, options.exclude, defaultShadowIgnores]));
    const objects = join(gitDir, 'objects');
    for (const path of [project,gitDir,join(gitDir,'info'),objects,join(objects,'info'),join(objects,tree.slice(0,2)),join(gitDir,'refs')]) {
      const st = lstatSync(path,{bigint:true});
      if (!st.isDirectory() || pathKey(realpathSync.native(path)) !== pathKey(path)) return null;
      accessSync(path, constants.R_OK | constants.X_OK | (path === project ? 0 : constants.W_OK));
      stamp.update([st.dev,st.ino,st.mode,st.ctimeNs,st.mtimeNs].join(':') + '\0');
    }
    for (const name of ['config','HEAD','index','info/exclude','objects/' + tree.slice(0,2) + '/' + tree.slice(2)]) {
      const path = canonicalFile(gitDir, name);
      const st = lstatSync(path,{bigint:true});
      if (!st.isFile() || st.nlink !== 1n || st.size > 65536n) return null;
      const bytes = readFileSync(path);
      if (!unchangedEntry(st,lstatSync(path,{bigint:true}))) return null;
      stamp.update([st.dev,st.ino,st.mode,st.ctimeNs,st.size].join(':') + '\0').update(bytes);
    }
    accessSync(exe, constants.X_OK);
    const binary = statSync(exe,{bigint:true});
    return stamp.update([binary.dev,binary.ino,binary.ctimeNs,binary.size].join(':')).digest('hex');
  } catch { return null; }
}

/** Match Git's unfiltered object format only to verify that write-tree captured the bytes we saw. */
function objectId(kind: 'blob' | 'tree', bytes: Buffer) {
  return createHash('sha1').update(kind + ' ' + bytes.length + '\0').update(bytes).digest();
}

/** Metadata can disqualify an unstable read but never substitutes for reading the file. */
function unchangedEntry(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Bound both enumeration and reads. Reject anything not explicitly present in the original Git listing. */
function smallTree(project: string, gitDir: string, listed: readonly string[], options: ShadowOptions): SmallTree | null {
  if (!isPlatformAbsolute(project) || listed.length > 64 || existsSync(join(gitDir, 'info', 'attributes'))
      || process.env.GIT_ATTR_SOURCE || process.env.GIT_CONFIG_PARAMETERS) return null;
  // A safe.directory exception only affects ownership checks. Other overrides may change the indexed bytes.
  const count = process.env.GIT_CONFIG_COUNT ?? '0';
  if (!/^\d{1,2}$/.test(count)) return null;
  for (let i = 0; i < Number(count); i++) if (process.env['GIT_CONFIG_KEY_' + i] !== 'safe.directory') return null;
  const names = new Set(listed);
  if (names.size !== listed.length) return null;
  const files = new Map<string, string>();
  const digest = createHash('sha256');
  let entries = 0, remaining = Math.min(1024 * 1024, options.maxBytes ?? Infinity);
  /** A sorted record includes the exact Git path, file type, mode and raw byte hash. */
  function scan(dir: string, prefix: string, depth: number): Buffer {
    const before = lstatSync(dir, {bigint:true});
    if (!before.isDirectory() || depth > 8 || pathKey(realpathSync.native(dir)) !== pathKey(dir)
        || options.exclude?.some(root => isInsidePath(root, dir))) throw Error('目录不适合快速核对');
    digest.update(JSON.stringify([prefix, Number(before.mode)]));
    const children: string[] = [];
    const handle = opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        const name = entry.name;
        if (++entries > 96 || /^\.|[. ]$|[\\:\u0000-\u001f\ufffd]|^git~\d/i.test(name)
            || defaultShadowIgnores.includes(name.toLowerCase() + '/')) throw Error('包含特殊目录项');
        children.push(name);
      }
    } finally { handle.closeSync(); }
    const records: { order: Buffer; bytes: Buffer }[] = [];
    for (const name of children.sort()) {
      const path = join(dir, name), relative = prefix + name;
      const info = lstatSync(path, {bigint:true});
      if (info.isDirectory()) {
        const id = scan(path, relative + '/', depth + 1);
        if (!unchangedEntry(info, lstatSync(path, {bigint:true}))) throw Error('子目录发生变化');
        records.push({order:Buffer.from(name + '/'), bytes:Buffer.concat([Buffer.from('40000 ' + name + '\0'), id])});
        continue;
      }
      if (!info.isFile() || info.nlink !== 1n || !names.delete(relative) || info.size > remaining
          || options.exclude?.some(root => isInsidePath(root, path))) throw Error('文件不适合快速核对');
      const fd = openSync(canonicalFile(project, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const bytes = Buffer.alloc(Number(info.size));
      try {
        if (!unchangedEntry(info, fstatSync(fd, {bigint:true})) || readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length
            || !unchangedEntry(info, fstatSync(fd, {bigint:true}))) throw Error('读取时文件发生变化');
      } finally { closeSync(fd); }
      if (!unchangedEntry(info, lstatSync(path, {bigint:true}))) throw Error('文件已替换');
      remaining -= bytes.length;
      const hash = createHash('sha256').update(bytes).digest('hex');
      files.set(relative, hash);
      digest.update(JSON.stringify([relative, Number(info.mode), hash]));
      const mode = info.mode & 0o100n ? '100755' : '100644';
      records.push({order:Buffer.from(name), bytes:Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), objectId('blob',bytes)])});
    }
    if ((!records.length && depth) || !unchangedEntry(before, lstatSync(dir, {bigint:true}))) throw Error('目录无法与 Git 树对应');
    records.sort((a,b) => a.order.compare(b.order));
    return objectId('tree', Buffer.concat(records.map(r => r.bytes)));
  }
  try {
    const repo = lstatSync(gitDir,{bigint:true});
    if (!repo.isDirectory() || pathKey(realpathSync.native(gitDir)) !== pathKey(gitDir)) return null;
    const repository = [repo.dev, repo.ino, repo.birthtimeNs].join(':');
    accessSync(gitDir, constants.R_OK | constants.W_OK | constants.X_OK);
    accessSync(canonicalFile(gitDir,'HEAD'), constants.R_OK);
    accessSync(canonicalFile(gitDir,'config'), constants.R_OK);
    if (existsSync(join(gitDir,'index.lock'))) return null;
    const tree = scan(project, '', 0).toString('hex');
    return names.size ? null : { digest: digest.digest('hex'), tree, files, repository };
  } catch { return null; }
}

export function createShadow(options: ShadowOptions): Shadow {
  const maxFiles = options.maxFiles ?? 20_000;
  const maxBytes = options.maxBytes ?? 300 * 1024 * 1024;
  const timeout = options.timeoutMs ?? 60_000;
  const queues = new Map<string, Promise<unknown>>();
  const baselines = new WeakMap<ShadowSnapshot, SmallTree & { project: string; gitDir: string }>();
  const empty = new Map<string, { identity: string; proof: SmallTree }>();

  const gitDirOf = (project: string) => join(options.runtime, 'chat', 'shadow', createHash('sha256').update(pathKey(project)).digest('hex').slice(0, 16));

  function env(): NodeJS.ProcessEnv {
    const next: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(next)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|COMMON_DIR)$/i.test(key)) delete next[key];
    return childEnv(next, {
      GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    });
  }

  function git(gitDir: string, project: string, args: string[]): Promise<{ stdout: Buffer }> {
    const exe = options.git === undefined ? findGit() : options.git;
    if (!exe) return Promise.reject(new Error('找不到 git'));
    const flags = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`,
      '-c', 'core.quotepath=false', '-c', 'core.longpaths=true', '-c', 'gc.auto=0', '-c', 'core.untrackedCache=false', ...gitDirectoryArgs(gitDir),
      '-c', 'core.bigFileThreshold=16m', `--git-dir=${gitDir}`, `--work-tree=${project}`];
    return new Promise((resolve, reject) => {
      execFile(exe, [...flags, ...args], { cwd: project, env: env(), timeout, windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args[0]} 失败：${String(stderr || error.message).slice(0, 400)}`));
        else resolve({ stdout });
      });
    });
  }

  /** One git operation at a time per shadow repository; the shared index cannot be used concurrently. */
  function serial<T>(gitDir: string, job: () => Promise<T>): Promise<T> {
    const previous = queues.get(gitDir) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(job);
    queues.set(gitDir, next);
    void next.catch(() => undefined).then(() => { if (queues.get(gitDir) === next) queues.delete(gitDir); });
    return next;
  }

  function writeExcludes(gitDir: string, project: string) {
    const lines = [...defaultShadowIgnores];
    for (const root of options.exclude ?? []) {
      if (!isInsidePath(project, root) || pathKey(root) === pathKey(project)) continue;
      lines.push('/' + pathApi.relative(project, root).split(pathApi.sep).join('/') + '/');
    }
    mkdirSync(join(gitDir, 'info'), { recursive: true });
    writeFileSync(join(gitDir, 'info', 'exclude'), lines.join('\n') + '\n', 'utf8');
  }

  async function ensureRepo(gitDir: string, project: string) {
    if (!existsSync(join(gitDir, 'HEAD'))) {
      mkdirSync(gitDir, { recursive: true });
      await git(gitDir, project, ['init', '-q']);
    }
    writeExcludes(gitDir, project);
  }

  const split0 = (buffer: Buffer) => buffer.toString('utf8').split('\0').filter(Boolean);

  return {
    snapshot(project) {
      const gitDir = gitDirOf(project);
      return serial(gitDir, async () => {
        const prior = empty.get(gitDir);
        if (prior) {
          const { proof, identity } = prior;
          if (smallTree(project, gitDir, [], options)?.digest === proof.digest &&
              emptyIdentity(project, gitDir, proof.tree, options) === identity &&
              smallTree(project, gitDir, [], options)?.digest === proof.digest) {
            const snapshot = { commit: proof.tree, project, gitDir, files: 0 };
            baselines.set(snapshot, { ...proof, project, gitDir });
            return snapshot;
          }
          empty.delete(gitDir);
        }
        const fresh = !existsSync(gitDir);
        await ensureRepo(gitDir, project);
        const listed = split0((await git(gitDir, project, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).stdout);
        if (listed.length > maxFiles) return { skipped: `项目文件太多（${listed.length} 个，上限 ${maxFiles}）` };
        let bytes = 0;
        for (const name of listed) {
          try { bytes += statSync(join(project, name)).size; } catch { /* deleted meanwhile */ }
          if (bytes > maxBytes) return { skipped: `项目文件太大（超过 ${Math.round(maxBytes / 1024 / 1024)}MB）` };
        }
        const before = smallTree(project, gitDir, listed, options);
        await git(gitDir, project, ['add', '-A', '--', '.']);
        let tree = (await git(gitDir, project, ['write-tree'])).stdout.toString('utf8').trim();
        let after = before && smallTree(project, gitDir, listed, options);
        if (before && after?.digest === before.digest && tree !== before.tree && tree.length === 40) {
          // Same size and mtime can fool the private index. Force tracked files through Git's clean path again.
          await git(gitDir, project, ['add', '--renormalize', '--', '.']);
          tree = (await git(gitDir, project, ['write-tree'])).stdout.toString('utf8').trim();
          after = smallTree(project, gitDir, listed, options);
        }
        const snapshot = { commit: tree, project, gitDir, files: listed.length };
        if (before && after?.digest === before.digest && before.repository === after.repository && before.tree === tree) {
          baselines.set(snapshot, { ...before, project, gitDir });
          if (fresh && !listed.length) {
            const identity = emptyIdentity(project, gitDir, tree, options);
            if (identity) {
              if (empty.size >= 64) empty.clear();
              empty.set(gitDir, { identity, proof: before });
            }
          }
        }
        return snapshot;
      });
    },
    changes(snapshot) {
      return serial(snapshot.gitDir, async () => {
        const base = baselines.get(snapshot);
        const live = base && base.project === snapshot.project && base.gitDir === snapshot.gitDir &&
          base.tree === snapshot.commit && base.files.size === snapshot.files
          ? smallTree(snapshot.project, snapshot.gitDir, [...base.files.keys()], options) : null;
        const prior = empty.get(snapshot.gitDir);
        if (live && live.digest === base?.digest && live.repository === base.repository && (!prior ||
            prior.identity === emptyIdentity(snapshot.project, snapshot.gitDir, snapshot.commit, options))) {
          try {
            const index = canonicalFile(snapshot.gitDir,'index');
            accessSync(index, constants.R_OK);
            const stat = lstatSync(index);
            if (stat.isFile() && stat.nlink === 1) return [];
          } catch { /* Let Git rebuild the private index or report the host error. */ }
        }
        empty.delete(snapshot.gitDir);
        writeExcludes(snapshot.gitDir, snapshot.project);
        await git(snapshot.gitDir, snapshot.project, ['add', '-A', '--', '.']);
        const diff = ['diff', '--cached', '--name-status', '--no-renames', '-z', snapshot.commit];
        let parts = split0((await git(snapshot.gitDir, snapshot.project, diff)).stdout);
        if (live && base && [...live.files].some(([path, hash]) => base.files.get(path) !== hash && !parts.some((p,i) => i % 2 === 1 && p === path))) {
          await git(snapshot.gitDir, snapshot.project, ['add', '--renormalize', '--', '.']);
          parts = split0((await git(snapshot.gitDir, snapshot.project, diff)).stdout);
        }
        const out: ShadowChange[] = [];
        for (let i = 0; i + 1 < parts.length; i += 2) {
          const status = parts[i]!.charAt(0);
          out.push({ path: parts[i + 1]!, status: status === 'A' ? 'A' : status === 'D' ? 'D' : 'M' });
        }
        return out;
      });
    },
    original(snapshot, relativePath) {
      return serial(snapshot.gitDir, async () => {
        try { return (await git(snapshot.gitDir, snapshot.project, ['cat-file', 'blob', `${snapshot.commit}:${relativePath}`])).stdout; } catch { return null; }
      });
    },
  };
}
