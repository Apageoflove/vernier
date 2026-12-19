import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { agentDeniedRoots, inWorkZone, withProtectedFloor, dataRoot, findGit, gitDirectoryArgs, isInsidePath, pathKey, samePath } from '../platform.ts';
import { worktreeIndices } from './worktree-index.ts';
import { checkProjectPath } from './projects.ts';
import { repoConfigSafe } from './permissions.ts';
import { childEnv } from './child-env.ts';
import { ownsPath, parseOwnedPatterns } from './ownership.ts';
import { canonicalFile } from '../security/policy.ts';
import type { ChatEngine } from './types.ts';

const run = promisify(execFile);
type Workspace = { id: string; conversationId: string; repoRoot: string; parentPath?: string; path: string; branch: string; baseRef: string; baseCommit: string; state: string };
type Body = Record<string, unknown>;
const managedId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const managedMarker = 'harness-managed-child';
const managedBaseRef = (id: string) => `refs/harness/managed-bases/${id}`;
const maxPatchBytes = 1_000_000;
function missingStashIdentity(error: unknown) {
  const { code, stderr } = error as { code?: number; stderr?: unknown };
  return code === 128 && typeof stderr === 'string'
    && /^(?:Author|Committer) identity unknown\r?$/m.test(stderr)
    && /^fatal: (?:unable to auto-detect email address|no (?:email|name) was given and auto-detection is disabled)\b/m.test(stderr);
}
export type ManagedChildRequest = {
  id: string;
  parentConversationId: string;
  title: string;
  ownedPaths: readonly string[];
  roleLeases: readonly string[];
  expectedHead?: string;
};
export type ManagedChildAdmission =
  | { status: 'admitted'; replayed: boolean; workspace: Workspace; release(): void }
  | { status: 'rejected'; reason: string }
  | { status: 'ambiguous'; reason: string };
type ManagedIntent = Omit<Workspace, 'conversationId' | 'state' | 'parentPath'> & {
  parentPath: string; request: string; token: string; baseTree: string | null;
};

function present(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** A conversation whose current turn has not ended: running, waiting for an approval, or waiting for an answer (C2). */
export function turnActive(conversation: {lastStatus: string} | undefined): boolean {
  const status = conversation?.lastStatus;
  return status === 'running' || status === 'awaiting-approval' || status === 'awaiting-answer';
}

export function createWorktrees(db: DatabaseSync, engine: Pick<ChatEngine, 'createConversation'> & Partial<Pick<ChatEngine, 'listConversations'>>, runtime: string, protectedRoots: () => readonly string[]) {
  db.exec(`CREATE TABLE IF NOT EXISTS worktrees (id TEXT PRIMARY KEY, conversationId TEXT NOT NULL, repoRoot TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE, branch TEXT NOT NULL, baseRef TEXT NOT NULL, baseCommit TEXT NOT NULL, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS managed_child_worktrees (id TEXT PRIMARY KEY, request TEXT NOT NULL, token TEXT NOT NULL,
    repoRoot TEXT NOT NULL, parentPath TEXT NOT NULL, path TEXT NOT NULL UNIQUE, branch TEXT NOT NULL,
    baseRef TEXT NOT NULL, baseCommit TEXT NOT NULL)`);
  if (!db.prepare('PRAGMA table_info(managed_child_worktrees)').all().some(c => c.name === 'baseTree')) db.exec('ALTER TABLE managed_child_worktrees ADD COLUMN baseTree TEXT');
  if (!db.prepare('PRAGMA table_info(worktrees)').all().some(c => c.name === 'parentPath')) db.exec('ALTER TABLE worktrees ADD COLUMN parentPath TEXT');
  const root = join(dataRoot(), 'worktrees');
  const activeChildren = new Set<string>();
  const managedChildren = new Map<string, number>();
  for (const row of db.prepare("SELECT rowid,path FROM worktrees WHERE state!='discarded'").all()) worktreeIndices.set(pathKey(String(row.path)), Number(row.rowid));
  const locks = new Map<string, Promise<unknown>>();
  function checked(path: unknown) {
    const result = checkProjectPath(path, { runtime, protectedRoots: protectedRoots() });
    if (!result.ok) throw new Error(result.reason);
    return result.path;
  }
  function gitInvocation(cwd: string, args: string[]) {
    const bin = findGit();
    if (!bin) throw new Error('未找到 Git');
    const argv = [...gitDirectoryArgs(cwd), '-c', `core.hooksPath=${join(runtime, 'empty-worktree-hooks')}`, '-c', 'core.fsmonitor=false', ...args];
    const env = childEnv(process.env, { GIT_TERMINAL_PROMPT:'0', GIT_MERGE_AUTOEDIT:'no' });
    if (args[0] === 'stash' && args[1] === 'create') Object.assign(env, { LC_ALL: 'C', LANGUAGE: 'C' });
    const options = {cwd, windowsHide:true, timeout:120000, env};
    return { bin, argv, options };
  }
  async function git(cwd: string, ...args: string[]) {
    const { bin, argv, options } = gitInvocation(cwd, args);
    if (args[0] === 'diff' && args.includes('--no-textconv')) {
      // Keep one extra byte as a truncation marker; drain stdout so large diffs cannot exhaust memory.
      const child = spawn(bin, argv, {...options, stdio:['ignore','pipe','ignore']});
      const chunks: Buffer[] = []; let size = 0;
      child.stdout.on('data', (chunk: Buffer) => {
        const keep = chunk.subarray(0, Math.max(0, maxPatchBytes + 1 - size));
        if (keep.length) { chunks.push(keep); size += keep.length; }
      });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error('无法读取 Git 差异')));
      });
      return Buffer.concat(chunks).toString('utf8');
    }
    const result = await run(bin, argv, {...options, maxBuffer:8 * 1024 * 1024});
    return result.stdout;
  }
  async function managedOverlay(source: string, head: string) {
    if ((await git(source, 'ls-files', '--unmerged', '-z')).length) throw new Error('父检出包含未解决的 Git 冲突');
    const { bin, argv, options } = gitInvocation(source, ['diff', '--binary', '--no-ext-diff', '--no-textconv',
      '--no-color', '--no-renames', '--no-relative', '--ignore-submodules=none', '--submodule=short',
      '--src-prefix=a/', '--dst-prefix=b/', head, '--']);
    const { stdout } = await run(bin, argv, {...options, encoding:'buffer', maxBuffer:maxPatchBytes});
    // Applying a gitlink does not reproduce a submodule working tree.
    if (/^(?:(?:new file|deleted file|old|new) mode 160000|index [0-9a-f]+\.\.[0-9a-f]+ 160000)\r?$/m.test(stdout.toString('latin1'))) {
      throw new Error('父检出包含无法复制的 Git 子模块改动');
    }
    return stdout;
  }
  async function applyManagedOverlay(path: string, patch: Buffer) {
    const { bin, argv, options } = gitInvocation(path, ['apply', '--index', '--whitespace=nowarn', '-']);
    const child = spawn(bin, argv, {...options, stdio:['pipe', 'ignore', 'ignore']});
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdin.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('无法应用父检出的 Git 差异')));
      child.stdin.end(patch);
    });
  }
  async function checkedManagedBase(intent: ManagedIntent, path: string) {
    if (!intent.baseTree) return intent.baseCommit;
    if ((await git(path, 'rev-parse', '--verify', `${managedBaseRef(intent.id)}^{tree}`)).trim() !== intent.baseTree) {
      throw new Error('托管工作树的快照基线已变更');
    }
    return intent.baseTree;
  }
  async function locked<T>(repo: string, task: () => Promise<T>) {
    const key = pathKey(repo);
    const pending = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(task);
    locks.set(key, pending);
    try { return await pending; } finally { if (locks.get(key) === pending) locks.delete(key); }
  }
  function writableLocation(path: string) {
    if (!inWorkZone(path, withProtectedFloor(protectedRoots())) || agentDeniedRoots(runtime).write.some(p => isInsidePath(p, path))) throw new Error('工作树位置在保护范围内');
  }
  function managedDir(path: string) {
    writableLocation(path);
    if (!samePath(checked(dirname(path)), dirname(path))) throw new Error('工作树父目录发生重定向');
    mkdirSync(path, { recursive: true });
    if (!samePath(checked(path), path)) throw new Error('工作树目录发生重定向');
  }
  async function records(repo: string) {
    return (await git(repo, 'worktree', 'list', '--porcelain', '-z')).split('\0\0').map(r => r.split('\0'));
  }
  async function registeredGitDir(w: Pick<Workspace, 'path' | 'repoRoot' | 'branch'>, requireRegularMetadata = false) {
    if (!existsSync(w.path) || !samePath(checked(w.path), w.path)) return null;
    const dot = join(w.path, '.git');
    if (requireRegularMetadata && !lstatSync(dot).isFile()) return null;
    const pointer = /^gitdir: ([^\r\n]+)\s*$/.exec(readFileSync(dot, 'utf8'));
    if (!pointer) return null;
    const gitDir = realpathSync.native(resolve(w.path, pointer[1]!));
    if (!samePath(dirname(gitDir), join(w.repoRoot, '.git', 'worktrees'))) return null;
    if (requireRegularMetadata && ['gitdir', 'commondir'].some(name => !lstatSync(join(gitDir, name)).isFile())) return null;
    if (!samePath(resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim()), dot)) return null;
    if (!samePath(resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()), join(w.repoRoot, '.git'))) return null;
    return (await records(checked(w.repoRoot))).some(fields => fields[0]?.startsWith('worktree ') && samePath(fields[0].slice(9), w.path) && fields.includes(`branch refs/heads/${w.branch}`)) ? gitDir : null;
  }
  async function registered(w: Workspace) {
    return Boolean(await registeredGitDir(w));
  }
  function groupFor(repo: string) {
    return join(root, `${basename(repo)}-${createHash('sha1').update(pathKey(repo)).digest('hex').slice(0, 8)}`);
  }
  async function snapshotChild(source: string) {
    if ((await git(source, 'ls-files', '--others', '--exclude-standard')).trim()) {
      throw new Error('并行写入前请先提交父检出中未跟踪的文件');
    }
    return (await git(source, 'stash', 'create')).trim();
  }
  function plan(repo: string, body: Body, child?: {agentId:string}) {
    const title = String(body.title || basename(repo)).slice(0, 200);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32).replace(/^-+|-+$/g, '') || 'task';
    const id = typeof body.id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(body.id) ? body.id : randomUUID();
    const name = child ? `${slug}-${id.slice(0, 6)}--sub-${child.agentId.slice(-6)}` : `${slug}-${id.slice(0, 6)}`;
    const branch = `harness/${name}`;
    const group = groupFor(repo);
    return {title,id,name,branch,group,path:join(group,name)};
  }
  async function preview(body: Body) {
    const repo = checked(body.repoRoot);
    if (!repoConfigSafe(repo) || isInsidePath(repo, root) || isInsidePath(root, repo)) throw new Error('请选择独立工作树以外的 Git 主检出');
    if (!samePath((await git(repo, 'rev-parse', '--show-toplevel')).trim(), repo)) throw new Error('请选择 Git 仓库根目录');
    const baseRef = (await git(repo, 'symbolic-ref', '--short', 'HEAD')).trim();
    await git(repo, 'rev-parse', '--verify', 'HEAD');
    const workspace = plan(repo, body); writableLocation(workspace.path);
    // A worktree starts from HEAD, so uncommitted work in the main checkout would not be visible there.
    const dirty = Boolean((await git(repo, 'status', '--porcelain')).trim());
    return {...workspace,baseRef,dirty};
  }
  async function create(body: Body, child?: { parentPath: string; agentId: string }) {
    const parent = child ? checked(child.parentPath) : undefined;
    const parentRow = parent ? (db.prepare('SELECT * FROM worktrees WHERE state != ?').all('discarded') as Workspace[]).find(w => samePath(w.path, parent)) : undefined;
    const repo = checked(parentRow?.repoRoot ?? body.repoRoot);
    if (isInsidePath(repo, root) || isInsidePath(root, repo)) throw new Error('仓库和工作树管理目录不能嵌套');
    return locked(repo, async () => {
      if (!repoConfigSafe(repo)) throw new Error('请选择使用安全 Git 配置的主检出');
      if (!samePath((await git(repo, 'rev-parse', '--show-toplevel')).trim(), repo)) throw new Error('请选择 Git 仓库根目录');
      if (parentRow && !await registered(parentRow)) throw new Error('父工作树已变更');
      const source = parent ?? repo;
      const baseRef = String(body.baseRef ?? (await git(source, 'symbolic-ref', '--short', 'HEAD')).trim());
      await git(repo, 'check-ref-format', `refs/heads/${baseRef}`);
      const head = (await git(repo, 'rev-parse', '--verify', `refs/heads/${baseRef}^{commit}`)).trim();
      const snapshot = child ? await snapshotChild(source) : '';
      const baseCommit = snapshot || head;
      const {title,id,name,branch,group} = plan(repo,body,child);
      managedDir(root); managedDir(group);
      const path = join(group, name);
      writableLocation(path);
      const count = db.prepare("SELECT count(*) AS n FROM worktrees WHERE repoRoot=? AND state='active'").get(repo);
      if (Number(count?.n) >= 4) throw new Error('此仓库已有四个活动工作树，请先完成或丢弃一个');
      await git(repo, 'worktree', 'add', '-b', branch, path, baseCommit);
      db.exec('SAVEPOINT create_worktree');
      try {
        const conversation = engine.createConversation({ project: path, title });
        const workspace = { id, conversationId: conversation.id, repoRoot: repo, parentPath: parent, path, branch, baseRef, baseCommit, state: 'active' };
        const saved = db.prepare('INSERT INTO worktrees (id,conversationId,repoRoot,path,branch,baseRef,baseCommit,state,parentPath) VALUES (?,?,?,?,?,?,?,?,?)').run(id, conversation.id, repo, path, branch, baseRef, baseCommit, 'active', parent ?? null);
        db.exec('RELEASE create_worktree');
        worktreeIndices.set(pathKey(path), Number(saved.lastInsertRowid));
        return { workspace, conversation };
      } catch (error) { db.exec('ROLLBACK TO create_worktree; RELEASE create_worktree'); await git(repo, 'worktree', 'remove', path); throw error; }
    });
  }
  const managedIntent = (id: string) => db.prepare('SELECT * FROM managed_child_worktrees WHERE id=?').get(id) as ManagedIntent | undefined;
  const worktree = (id: string) => db.prepare('SELECT * FROM worktrees WHERE id=?').get(id) as Workspace | undefined;
  const ambiguous = (reason: string): ManagedChildAdmission => ({ status: 'ambiguous', reason });

  function writerPatterns(values: readonly string[], parent: string) {
    const patterns = parseOwnedPatterns(values, parent);
    if (!patterns.length || patterns.some(pattern => {
      const parts = pattern.raw.split(/[\\/]/);
      return !isInsidePath(parent, pattern.prefix) || parts.includes('..') || parts.some(part => /^(?:\.git[ .]*|git~\d+)$/i.test(part));
    })) throw new Error('写入文件和角色租约必须位于父检出中');
    return patterns;
  }

  async function reconcileManaged(intent: ManagedIntent, title: string, replayed: boolean): Promise<ManagedChildAdmission> {
    const { id, token, repoRoot, parentPath, path, branch, baseRef, baseCommit } = intent;
    writableLocation(path);
    const gitDir = await registeredGitDir(intent, true);
    if (!gitDir || present(join(gitDir, 'config.worktree'))) {
      return ambiguous('无法验证托管工作树的独立 Git 检出');
    }
    const marker = join(gitDir, managedMarker);
    if (!present(marker) || !lstatSync(marker).isFile() || readFileSync(marker, 'utf8') !== token) {
      return ambiguous('无法验证托管工作树的来源');
    }
    const base = await checkedManagedBase(intent, path);
    let workspace = worktree(id);
    if (workspace) {
      const conversation = engine.listConversations?.().find(c => c.id === workspace?.conversationId);
      if (workspace.state !== 'active' || !workspace.parentPath || !samePath(workspace.parentPath, parentPath)
        || !samePath(workspace.path, path) || !samePath(workspace.repoRoot, repoRoot) || workspace.branch !== branch
        || workspace.baseRef !== baseRef || workspace.baseCommit !== baseCommit || !conversation || !samePath(conversation.project, path)) {
        return ambiguous('无法验证托管工作树的活动会话绑定');
      }
    } else {
      if (engine.listConversations?.().some(c => samePath(c.project, path))) {
        return ambiguous('未登记的托管工作树已有会话');
      }
      if ((await git(path, 'rev-parse', '--verify', 'HEAD')).trim() !== baseCommit) {
        return ambiguous('未绑定的托管工作树已有改动');
      }
      if (intent.baseTree) {
        if ((await git(path, 'write-tree')).trim() !== base || (await git(path, 'ls-files', '--others', '-z')).length) {
          return ambiguous('未绑定的托管工作树已有改动');
        }
        await git(path, 'diff', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', base, '--');
      } else if ((await git(path, 'status', '--porcelain', '--ignored')).trim()) {
        return ambiguous('未绑定的托管工作树已有改动');
      }
      let notify: (() => void) | undefined;
      db.exec('SAVEPOINT bind_managed_child');
      try {
        const conversation = engine.createConversation({ project: path, title }, callback => { notify = callback; });
        if (!samePath(conversation.project, path)) throw new Error('工作树会话路径不匹配');
        workspace = { id, conversationId: conversation.id, repoRoot, parentPath, path, branch, baseRef, baseCommit, state: 'active' };
        const saved = db.prepare('INSERT INTO worktrees (id,conversationId,repoRoot,path,branch,baseRef,baseCommit,state,parentPath) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(id, conversation.id, repoRoot, path, branch, baseRef, baseCommit, 'active', parentPath);
        db.exec('RELEASE bind_managed_child');
        worktreeIndices.set(pathKey(path), Number(saved.lastInsertRowid));
      } catch (error) {
        db.exec('ROLLBACK TO bind_managed_child; RELEASE bind_managed_child');
        throw error;
      }
      notify?.();
    }
    managedChildren.set(id, (managedChildren.get(id) ?? 0) + 1);
    let released = false;
    return { status: 'admitted', workspace: { ...workspace }, replayed, release() {
      if (released) return;
      released = true;
      const count = managedChildren.get(id) ?? 0;
      if (count > 1) managedChildren.set(id, count - 1); else managedChildren.delete(id);
    } };
  }

  /** The supervisor supplies a stable ID and path leases relative to the parent checkout. */
  async function createManagedChild(input: ManagedChildRequest): Promise<ManagedChildAdmission> {
    const reject = (reason: string): ManagedChildAdmission => ({ status: 'rejected', reason });
    if (typeof input.id !== 'string' || !managedId.test(input.id)) return reject('托管工作树需要有效的稳定 UUID');
    try {
      const previous = managedIntent(input.id);
      const parentConversation = engine.listConversations?.().find(c => c.id === input.parentConversationId);
      if (previous && JSON.parse(previous.request)[0] !== input.parentConversationId) return reject('稳定 UUID 已用于不同的父会话');
      if (!parentConversation) return previous ? ambiguous('已预留工作树的父会话不可用') : reject('找不到父会话');
      const parent = checked(parentConversation.project);
      const owned = writerPatterns(input.ownedPaths, parent);
      const leases = writerPatterns(input.roleLeases, parent);
      // Exact glob equality and directory containment are sufficient proofs. Partial glob matches are not.
      if (owned.some(pattern => !leases.some(lease => lease.normalized === pattern.normalized || (!lease.glob && ownsPath([lease], pattern.prefix))))) {
        return reject('声明的写入文件超出了继承的角色租约');
      }
      const title = input.title.trim();
      const normalized = (patterns: typeof owned) => [...new Set(patterns.map(pattern => pattern.normalized))].sort();
      const request = JSON.stringify([input.parentConversationId, pathKey(parent), title, normalized(owned), normalized(leases),
        ...(input.expectedHead ? [input.expectedHead] : [])]);
      if (previous && previous.request !== request) return reject('稳定 UUID 已用于不同的托管工作树请求');
      const parentRow = (db.prepare("SELECT * FROM worktrees WHERE state='active'").all() as Workspace[]).find(w => samePath(w.path, parent));
      const repo = checked(parentRow?.repoRoot ?? parent);
      if (isInsidePath(repo, root) || isInsidePath(root, repo)) throw new Error('仓库和工作树管理目录不能嵌套');
      return await locked(repo, async () => {
        const intent = managedIntent(input.id);
        if (intent && intent.request !== request) return reject('稳定 UUID 已用于不同的托管工作树请求');
        if (!repoConfigSafe(repo) || !samePath((await git(repo, 'rev-parse', '--show-toplevel')).trim(), repo)) {
          throw new Error('请选择使用安全 Git 配置的仓库根目录');
        }
        if (parentRow) {
          const parentGitDir = await registeredGitDir(parentRow, true);
          if (worktree(parentRow.id)?.state !== 'active' || !parentGitDir
            || present(join(parentGitDir, 'config.worktree'))) throw new Error('父工作树已变更');
        }
        if (intent) {
          if (!samePath(intent.repoRoot, repo)) return ambiguous('父检出已关联到不同的仓库');
          if (input.expectedHead && (await git(parent, 'rev-parse', '--verify', 'HEAD')).trim() !== input.expectedHead) {
            return ambiguous('父检出的 HEAD 已变更');
          }
          return reconcileManaged(intent, title.slice(0, 200), true);
        }
        if (worktree(input.id)) return reject('稳定 UUID 已用于已有工作树');
        const baseRef = (await git(parent, 'symbolic-ref', '--short', 'HEAD')).trim();
        const head = (await git(parent, 'rev-parse', '--verify', 'HEAD')).trim();
        if (input.expectedHead && input.expectedHead !== head) return reject('父检出的 HEAD 已变更');
        const group = groupFor(repo);
        const name = `managed-${input.id}`;
        const path = join(group, name), branch = `harness/${name}`;
        managedDir(root); managedDir(group); writableLocation(path);
        const entries = await records(repo);
        if (present(path) || entries.some(fields => fields[0]?.startsWith('worktree ') && samePath(fields[0].slice(9), path))
          || (await git(repo, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`)).trim()) {
          return reject('托管工作树路径或分支已被占用');
        }
        const count = db.prepare(`SELECT count(*) AS n FROM (
          SELECT id FROM worktrees WHERE repoRoot=? AND state='active'
          UNION ALL SELECT id FROM managed_child_worktrees m WHERE repoRoot=? AND NOT EXISTS (SELECT 1 FROM worktrees w WHERE w.id=m.id)
        )`).get(repo, repo);
        if (Number(count?.n) >= 4) return reject('此仓库已有四个活动或待核对的工作树');
        let snapshot = '';
        let overlay: Buffer | undefined;
        try { snapshot = await snapshotChild(parent); }
        catch (error) {
          if (!missingStashIdentity(error)) throw error;
          overlay = await managedOverlay(parent, head);
        }
        if ((await git(parent, 'rev-parse', '--verify', 'HEAD')).trim() !== head) return reject('父检出的 HEAD 已变更');
        const baseCommit = snapshot || head;
        const token = randomUUID();
        const reserved = db.prepare('INSERT INTO managed_child_worktrees (id,request,token,repoRoot,parentPath,path,branch,baseRef,baseCommit) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
          .run(input.id, request, token, repo, parent, path, branch, baseRef, baseCommit);
        if (!reserved.changes) return reject('稳定 UUID 已用于不同的托管工作树请求');
        const pending: ManagedIntent = { id: input.id, request, token, repoRoot: repo, parentPath: parent, path, branch, baseRef, baseCommit, baseTree: null };
        // Reserve before any checkout operation. Leave uncertain results in place for inspection.
        if (!samePath(checked(group), group)) throw new Error('工作树父目录发生重定向');
        mkdirSync(path);
        if (!samePath(checked(path), path)) throw new Error('工作树目录发生重定向');
        await git(repo, 'worktree', 'add', '-b', branch, path, baseCommit);
        const gitDir = await registeredGitDir(pending, true);
        if (!gitDir || present(join(gitDir, 'config.worktree'))) throw new Error('工作树未登记');
        if (overlay?.length) {
          await applyManagedOverlay(path, overlay);
          const baseTree = (await git(path, 'write-tree')).trim();
          await git(path, 'update-ref', managedBaseRef(input.id), baseTree, '');
          db.prepare('UPDATE managed_child_worktrees SET baseTree=? WHERE id=? AND token=?').run(baseTree, input.id, token);
          pending.baseTree = baseTree;
        }
        if ((await git(parent, 'rev-parse', '--verify', 'HEAD')).trim() !== head) throw new Error('父检出的 HEAD 已变更');
        writeFileSync(join(gitDir, managedMarker), token, { flag: 'wx' });
        return reconcileManaged(pending, title.slice(0, 200), false);
      });
    } catch (error) {
      if (managedIntent(input.id)) return ambiguous('无法核对托管工作树或会话绑定，请检查已有检出及分支');
      return reject(error instanceof Error ? error.message : '无法准备托管工作树');
    }
  }

  async function managedDiff(id: string, allowed: readonly string[]) {
    const w = worktree(id);
    const intent = managedIntent(id);
    if (!w || !intent || w.state !== 'active') throw new Error('找不到活动的托管工作树');
    return locked(w.repoRoot, async () => {
      if (!repoConfigSafe(checked(w.repoRoot)) || !await registered(w)) throw new Error('托管工作树已变更');
      const base = await checkedManagedBase(intent, w.path);
      const tracked = (await git(w.path, 'diff', '--name-only', '--no-renames', '-z', base, '--')).split('\0').filter(Boolean);
      const created = (await git(w.path, 'ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean);
      const patterns = writerPatterns(allowed, w.path);
      const ignored = (await git(w.path, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z')).split('\0').filter(Boolean);
      if (ignored.some(path => ownsPath(patterns, resolve(w.path, path)))) throw new Error('授权范围内含有 Git 忽略文件，需要人工核验');
      if (!tracked.length && !created.length) throw new Error('没有可供核验的工作树差异');
      if ([...tracked, ...created].some(path => !ownsPath(patterns, resolve(w.path, path)))) throw new Error('差异包含未授权路径');
      const patch = await git(w.path, 'diff', '--binary', '--no-ext-diff', '--no-textconv', base, '--');
      let size = Buffer.byteLength(patch);
      if (size > 1_000_000) throw new Error('差异超过核验上限');
      const additions = [];
      for (const path of created) {
        const physical = canonicalFile(w.path, path);
        const stat = lstatSync(physical);
        if (!samePath(physical, resolve(w.path, path)) || !stat.isFile() || stat.nlink !== 1 || stat.size + size > 1_000_000) {
          throw new Error('新增文件超出核验范围');
        }
        const contents = readFileSync(physical);
        size += contents.byteLength;
        if (size > 1_000_000) throw new Error('差异超过核验上限');
        const sha256 = createHash('sha256').update(contents).digest('hex');
        additions.push({ path, sha256, text: contents.includes(0) ? null : contents.toString('utf8'), bytes: contents.byteLength });
      }
      return { files: [...tracked, ...created].join('\n'), patch: patch + (additions.length ? '\n' + JSON.stringify(additions) : ''),
        truncated: additions.some(entry => entry.text === null) };
    });
  }

  async function list() {
    const rows = db.prepare('SELECT * FROM worktrees ORDER BY rowid DESC').all() as Workspace[];
    const workspaces = await Promise.all(rows.map(async w => ({ ...w, state: w.state === 'discarded' || await registered(w).catch(() => false) ? w.state : 'missing' })));
    const known = new Set(rows.map(w => pathKey(w.path)));
    const orphans: string[] = [];
    if (existsSync(root) && samePath(checked(root), root)) for (const g of readdirSync(root, { withFileTypes: true })) {
      if (!g.isDirectory()) continue;
      for (const entry of readdirSync(join(root, g.name), { withFileTypes: true })) {
        const path = join(root, g.name, entry.name);
        if (entry.isDirectory() && !known.has(pathKey(path))) orphans.push(path);
      }
    }
    return { workspaces, orphans };
  }
  async function operate(id: string, operation: string, body: Body) {
    const lookup = () => db.prepare('SELECT * FROM worktrees WHERE id=?').get(id) as Workspace | undefined;
    const initial = lookup();
    if (!initial) throw new Error('找不到工作树');
    return locked(initial.repoRoot, async () => {
      const w = lookup()!;
      const repo = checked(w.repoRoot);
      if (!repoConfigSafe(repo)) throw new Error('仓库 Git 配置已变更');
      if (!isInsidePath(root, w.path) || w.state === 'discarded') throw new Error('工作树已不可用');
      const intent = managedIntent(id);
      if (operation === 'restore' && !existsSync(w.path)) {
        if (intent?.baseTree) throw new Error('无法从分支恢复带有父检出快照的托管工作树');
        writableLocation(w.path); managedDir(root); managedDir(dirname(w.path));
        const entries = (await records(repo)).filter(r => r.includes(`branch refs/heads/${w.branch}`));
        if (entries.some(r => !samePath(r[0]!.slice(9), w.path) || r.some(f => f.startsWith('locked')))) throw new Error('分支已被占用或锁定');
        await git(repo, 'worktree', 'add', ...(entries.length ? ['--force'] : []), w.path, w.branch);
        return { workspace: w };
      }
      if (!await registered(w)) throw new Error('工作树或分支已变更');
      if (operation === 'diff') {
        const base = intent ? await checkedManagedBase(intent, w.path) : w.baseCommit;
        const changes = await git(w.path, 'diff', '--name-status', base, '--');
        const other = (await git(w.path, 'ls-files', '--others', '--exclude-standard')).trimEnd();
        const files = [changes.trimEnd(), other && other.split('\n').map(p => '?? ' + p).join('\n')].filter(Boolean).join('\n');
        const patch = await git(w.path, 'diff', '--no-ext-diff', '--no-textconv', base, '--');
        return { files, patch: Buffer.from(patch).subarray(0, 1000000).toString('utf8'), truncated: Buffer.byteLength(patch) > 1000000 };
      }
      if (operation === 'commit') {
        const owner = engine.listConversations?.().find(c => c.id === w.conversationId);
        if (turnActive(owner)) throw new Error('请先结束工作树会话的当前轮次');
        if (activeChildren.has(id) || managedChildren.has(id)) throw new Error('子代理仍在此工作树中运行');
        if (!(await git(w.path, 'status', '--porcelain')).trim()) throw new Error('工作树没有可提交的改动');
        const message = typeof body.message === 'string' && body.message.trim() ? body.message.trim().slice(0, 200) : `执衡工作树 ${w.branch}`;
        await git(w.path, 'add', '-A');
        await git(w.path, 'commit', '-m', message);
        return { ok: true };
      }
      const action = body.action;
      if (operation !== 'finish' || body.confirm !== `${id}:${action}`) throw new Error('请先确认此次操作');
      const conversation = engine.listConversations?.().find(c => c.id === w.conversationId);
      if (turnActive(conversation)) throw new Error('请先结束工作树会话的当前轮次');
      if (activeChildren.has(id) || managedChildren.has(id)) throw new Error('子代理仍在此工作树中运行');
      if (action === 'discard') {
        if ((await git(w.path, 'status', '--porcelain', '--ignored')).trim()) throw new Error('工作树有未提交或忽略的文件，请先处理');
        await git(repo, 'worktree', 'remove', w.path);
        worktreeIndices.delete(pathKey(w.path));
      } else if (action === 'push') {
        await git(repo, 'push', '-u', 'origin', `refs/heads/${w.branch}:refs/heads/${w.branch}`);
        return { ok: true };
      } else if (action === 'merge' || action === 'squash') {
        const target = w.parentPath ? checked(w.parentPath) : repo;
        const expectedHead: unknown = intent ? JSON.parse(intent.request)[5] : undefined;
        if (typeof expectedHead === 'string' && (await git(target, 'rev-parse', '--verify', 'HEAD')).trim() !== expectedHead) {
          throw new Error('父检出的 HEAD 已变更，需要重新核验');
        }
        if (w.parentPath && !samePath(target, repo)) {
          const parent = (db.prepare('SELECT * FROM worktrees WHERE path=?').get(target) as Workspace | undefined);
          if (!parent || !await registered(parent)) throw new Error('父工作树已变更');
        }
        if ((await git(w.path, 'status', '--porcelain')).trim()) throw new Error('请先提交工作树的改动');
        if ((await git(target, 'symbolic-ref', '--short', 'HEAD')).trim() !== w.baseRef || (await git(target, 'status', '--porcelain')).trim()) throw new Error('主检出必须干净且位于基分支');
        for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
          if (existsSync((await git(target, 'rev-parse', '--path-format=absolute', '--git-path', marker)).trim())) throw new Error('主检出有未完成的 Git 操作');
        }
        try {
          await git(target, 'merge', '--no-overwrite-ignore', ...(action === 'merge' ? ['--no-ff', '--no-edit'] : ['--squash']), w.branch);
          if (action === 'squash' && (await git(target, 'diff', '--cached', '--name-only')).trim()) await git(target, 'commit', '-m', `合并 ${w.branch}`);
        } catch (error) {
          const conflicts = (await git(target, 'diff', '--name-only', '--diff-filter=U')).trim();
          if (action === 'squash') await git(target, 'reset', '--merge', 'HEAD');
          else if (existsSync((await git(target, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD')).trim())) await git(target, 'merge', '--abort');
          if (conflicts) throw new Error(`合并冲突：${conflicts}`);
          // Missing identity can stop Git before it populates the unmerged index.
          if (/identity unknown|unable to auto-detect email/i.test(String(error))) {
            try { await git(target, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', w.branch); }
            catch (probe) {
              const result = probe as { code?: number; stdout?: string };
              const paths = result.stdout?.split('\0').slice(1).filter(Boolean);
              if (result.code === 1 && paths?.length) throw new Error(`合并冲突：${paths.join('、')}。Git 提交者身份也未配置。`, { cause: error });
            }
          }
          throw error;
        }
      } else throw new Error('不支持的操作');
      db.prepare('UPDATE worktrees SET state=? WHERE id=?').run(action === 'discard' ? 'discarded' : 'merged', id);
      return { ok: true };
    });
  }
  async function retainChild(id: string, parentPath: string, expectedPath: string, expectedBranch: string) {
    const workspace = worktree(id);
    if (!workspace) return null;
    return locked(workspace.repoRoot, async () => {
      const current = worktree(id);
      if (!current || current.state !== 'active' || activeChildren.has(id) || !current.parentPath
        || !samePath(current.parentPath, parentPath) || !samePath(current.path, expectedPath)
        || current.branch !== expectedBranch || !await registered(current).catch(() => false)) return null;
      activeChildren.add(id);
      return { ...current, release: () => activeChildren.delete(id) };
    });
  }
  return { preview, create: (body: Body) => create(body), list, operate, retainChild, createManagedChild, managedDiff, async createChild(parentPath: string, agentId: string, title: string) {
    const {workspace} = await create({repoRoot: parentPath, title}, {parentPath, agentId});
    activeChildren.add(workspace.id);
    return { ...workspace, release: () => activeChildren.delete(workspace.id) };
  } };
}
