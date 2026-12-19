/** Coordinate workspace restores and SQLite branch selection across errors and process restarts. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isInsidePath, pathKey, samePath } from '../platform.ts';
import { canonicalFile } from '../security/policy.ts';
import { applyRewindFile, stageFile, workspaceFile, type Checkpoints, type RewindTarget } from './checkpoints.ts';
import type { ChatStore, Turn } from './types.ts';

type Branch = { leaf: string | null; visibleIds: string[] };
type Intent = {
  version: 1; operationId: string; conversationId: string; checkpoint: string; turnIds: string[];
  branch: Branch | null; project: string; phase: 'preparing' | 'applying' | 'committed';
  files: Pick<RewindTarget, 'path' | 'expected' | 'target' | 'mode'>[];
};
type Recovery = { conversationId: string; checkpoint?: string; operationId?: string; status: 'rolled-back' | 'committed' | 'pending'; reason?: string };
const prefix = 'chat:rewind:';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const nullableHash = (value: unknown) => value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');

/** Check persisted fields before interpreting indexes as backup names or touching any workspace path. */
function isIntent(value: unknown, id: string): value is Intent {
  return record(value) && value.version === 1 && value.conversationId === id && typeof value.operationId === 'string'
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.operationId) && typeof value.project === 'string'
    && typeof value.checkpoint === 'string' && strings(value.turnIds) && ['preparing', 'applying', 'committed'].includes(String(value.phase))
    && (value.branch === null || (record(value.branch) && (value.branch.leaf === null || typeof value.branch.leaf === 'string') && strings(value.branch.visibleIds)))
    && Array.isArray(value.files) && value.files.every(file => record(file) && typeof file.path === 'string'
      && nullableHash(file.expected) && nullableHash(file.target) && file.expected !== file.target
      && (file.mode === undefined || (typeof file.mode === 'number' && Number.isInteger(file.mode) && file.mode >= 0)));
}

/** Build one coordinator for the runtime that owns this conversation store. */
export function createRewind({ runtime, store, checkpoints, authorize }: {
  runtime: string; store: ChatStore; checkpoints: Checkpoints; authorize?: (project: string, path: string) => void;
}) {
  /** Serialize stages across users of this database, including startup recovery. */
  function transaction<T>(work: () => T): T {
    store.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); store.db.exec('COMMIT'); return result; }
    catch (error) { store.db.exec('ROLLBACK'); throw error; }
  }

  /** Read the durable operation for this conversation, including a corrupt marker. */
  function pending(id: string): Intent | null {
    const row = store.db.prepare('SELECT json FROM state WHERE key = ?').get(prefix + id);
    if (!row) return null;
    const value: unknown = typeof row.json === 'string' ? JSON.parse(row.json) : null;
    if (!isIntent(value, id)) throw new Error('回溯恢复意图损坏，需核对恢复记录');
    return value;
  }

  /** Deny overlapping mutations while a writer still owns the journal or needs operator recovery. */
  function assertReady(id: string): void {
    const project = store.getConversation(id)?.project;
    for (const other of intentIds()) {
      const root = store.getConversation(other)?.project;
      if (id === other || (project && root && (isInsidePath(root, project) || isInsidePath(project, root)))) {
        throw new Error(`工作区有待恢复的回溯操作，请先完成恢复（${other}）`);
      }
    }
  }

  /** Enumerate only the coordinator's SQLite keys; retired conversations cannot drive arbitrary paths. */
  function intentIds(): string[] {
    return store.db.prepare('SELECT key FROM state WHERE key GLOB ? ORDER BY key').all(prefix + '*')
      .flatMap(row => typeof row.key === 'string' ? [row.key.slice(prefix.length)] : []);
  }

  /** Apply the live project policy at both the forward and compensation boundaries. */
  function projectFor(project: string, path: string): string {
    if (!isInsidePath(project, path) || samePath(project, path) || isInsidePath(runtime, path)) throw new Error('文件不属于可还原的工作区');
    authorize?.(project, path);
    canonicalFile(project, path, { write: true });
    return project;
  }

  /** Inspect the active branch, including manifest-only files and historical capture failure notices. */
  function describe(id: string, checkpoint: string) {
    const conversation = store.getConversation(id);
    if (!conversation) throw new Error('找不到回溯会话');
    const active = store.listTurns(id);
    const start = active.findIndex(turn => turn.id === checkpoint);
    if (start < 0) throw new Error('检查点不在当前会话分支');
    const selected = active.slice(start).filter(turn => !turn.undone).reverse();
    const plan = checkpoints.plan(id, selected.map(turn => {
      const changes = turn.blocks.filter(block => block.kind === 'change');
      return { id: turn.id, shellPaths: new Set(changes.filter(block => block.via === 'shell').map(block => pathKey(block.change.path))),
        restoredPaths: new Set(changes.filter(block => block.fileRestore === 'restored' || (turn.withdrawnAt && block.change.reverted))
          .map(block => pathKey(block.change.path))) };
    }), path => projectFor(conversation.project, path));
    for (const turn of selected) {
      const known = new Set([...plan.files, ...plan.omissions]
        .filter(row => row.turnId === turn.id && row.path).map(row => pathKey(row.path!)));
      for (const block of turn.blocks) {
        if (block.kind === 'change' && !known.has(pathKey(block.change.path))) {
          const overlaps = plan.files.some(file => samePath(file.path, block.change.path));
          plan.omissions.push({ turnId: turn.id, path: block.change.path, reason: '历史变更缺少文件快照', blocking: overlaps });
        }
        if (block.kind === 'notice' && /^notice:(?:shadow(?:$|[-:])|git$|checkpoint:)/.test(block.id)) {
          plan.omissions.push({ turnId: turn.id, reason: block.text });
        }
      }
    }
    // A later owner can write the same bytes; a matching digest alone cannot authorize undoing its work.
    const selectedIds = new Set(selected.map(turn => turn.id));
    const times = new Map(selected.map(turn => [turn.id, Date.parse(turn.startedAt)]));
    const owners = new Map<string, { path: string; since: number }>();
    for (const file of plan.files) {
      const key = pathKey(file.path), startTime = times.get(file.turnId);
      owners.set(key, { path: file.path, since: Math.min(owners.get(key)?.since ?? Infinity,
        startTime !== undefined && Number.isFinite(startTime) ? startTime : -Infinity) });
    }
    const collisions = new Set(plan.conflicts);
    if (owners.size) for (const other of store.listConversations()) {
      let afterCheckpoint = false;
      for (const candidate of store.listTurns(other.id, true)) {
        if (candidate.id === checkpoint) afterCheckpoint = true;
        if (selectedIds.has(candidate.id) || candidate.undone) continue;
        const ended = Date.parse(candidate.endedAt ?? candidate.startedAt);
        const matches = (path: string) => {
          const owner = owners.get(pathKey(path));
          if (owner && (afterCheckpoint || !Number.isFinite(ended) || (other.id === id ? ended > owner.since : ended >= owner.since))) {
            collisions.add(owner.path);
          }
          return false;
        };
        for (const block of candidate.blocks) if (block.kind === 'change') matches(block.change.path);
        try { checkpoints.recordedPath(other.id, candidate.id, matches); }
        catch (error) {
          if (isInsidePath(conversation.project, other.project) || isInsidePath(other.project, conversation.project)) {
            plan.omissions.push({ turnId: candidate.id, reason: `无法验证相邻轮次的文件归属（${String(error)}）`, blocking: true });
          }
        }
      }
    }
    plan.conflicts = [...collisions];
    const revision = digest(JSON.stringify([id, checkpoint, active.map(turn => turn.id), selected.map(turn => turn.id),
      active[start]!.piLeafBefore, store.getState(`chat:branch:${id}`), plan.files, plan.omissions, plan.conflicts]));
    return { conversation, active, start, selected, plan, revision };
  }

  /** Project only public checkpoint metadata; backups and recovery file names stay private. */
  function preview(id: string, checkpoint: string) {
    const { selected, plan, revision } = describe(id, checkpoint);
    const intent = pending(id);
    return { checkpoint, turnIds: selected.map(turn => turn.id), files: plan.files, omissions: plan.omissions, conflicts: plan.conflicts, revision,
      pending: intent ? { operationId: intent.operationId, checkpoint: intent.checkpoint, phase: intent.phase } : null };
  }

  /** Only remove known names in the unique operation's private directory. */
  function clean(intent: Intent): void {
    const dir = journalDir(intent);
    if (!existsSync(dir)) return;
    const owned = new Set(intent.files.flatMap((_, index) => [`${index}.bak`, `${index}.touched`]));
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (!item.isFile() || (!owned.has(item.name) && !/^\.harness-file-restore-[a-f0-9-]{36}\.tmp$/.test(item.name))) {
        throw new Error('恢复目录含非本次操作的文件');
      }
      unlinkSync(canonicalFile(runtime, join(dir, item.name)));
    }
    rmdirSync(dir);
  }

  /** Resolve the operation namespace without trusting a path from the journal. */
  function journalDir(intent: Intent): string {
    return canonicalFile(runtime, join('chat', 'rewinds', intent.operationId), { write: true });
  }

  /** Compare the durable owner after acquiring the writer lock for each stage. */
  function requireOwner(intent: Intent): void {
    const current = pending(intent.conversationId);
    if (current?.operationId !== intent.operationId || current.phase !== intent.phase) throw new Error('回溯操作的恢复状态已改变');
  }

  /** Restore only files whose verified backups were armed before a write. Keep human edits on every retry. */
  function recoverOne(id: string): Recovery {
    try {
      const result = transaction<Recovery>(() => {
        const intent = pending(id);
        if (!intent) return { conversationId: id, status: 'rolled-back' };
        const dir = journalDir(intent), issues: string[] = [];
        if (intent.phase === 'applying') {
          const conversation = store.getConversation(id);
          if (!conversation || !samePath(conversation.project, intent.project)) throw new Error('原会话工作区已改变');
          for (let index = intent.files.length - 1; index >= 0; index--) {
            const item = intent.files[index]!;
            try {
              const armed = canonicalFile(runtime, join(dir, `${index}.touched`));
              const backup = canonicalFile(runtime, join(dir, `${index}.bak`));
              if (!existsSync(armed)) {
                if (!existsSync(backup)) throw new Error('恢复副本缺失');
                continue;
              }
              const project = projectFor(conversation.project, item.path);
              if (!intent.turnIds.some(turnId => checkpoints.recordedPath(id, turnId, path => samePath(path, item.path)))) {
                throw new Error('恢复路径缺少原检查点归属');
              }
              const current = workspaceFile(project, item.path).hash;
              if (current !== item.expected) {
                if (current !== item.target) throw new Error('恢复期间文件内容已改变');
                applyRewindFile({ project, path: item.path, expected: current, target: item.expected, source: armed, mode: item.mode });
              }
              renameSync(armed, backup);
            } catch (error) { issues.push(`${item.path}（${String(error)}）`); }
          }
        }
        const identity = { conversationId: id, checkpoint: intent.checkpoint, operationId: intent.operationId };
        if (issues.length) return { ...identity, status: 'pending', reason: issues.join('\n') };
        // Record the all-compensated boundary before removing backups, so cleanup itself is retryable.
        if (intent.phase === 'applying') {
          intent.phase = 'preparing';
          store.setState(prefix + id, intent);
        }
        return { ...identity, status: intent.phase === 'committed' ? 'committed' : 'rolled-back' };
      });
      if (result.operationId && result.status !== 'pending') disposeFinished(id, result.operationId);
      return result;
    } catch (error) {
      return { conversationId: id, status: 'pending', reason: String(error) };
    }
  }

  /** Reclaim committed or compensated backups under the same SQLite writer lock as a new operation. */
  function disposeFinished(id: string, operationId: string): void {
    transaction(() => {
      const intent = pending(id);
      if (intent?.operationId !== operationId || intent.phase === 'applying') return;
      clean(intent);
      store.setState(prefix + id, undefined);
    });
  }

  /** Update FTS visibility, turn undo flags and the pi session leaf in the file operation's final transaction. */
  function saveBoundary(id: string, selected: Turn[], plan: ReturnType<Checkpoints['plan']>, branch?: Branch): void {
    const visible = branch && new Set(branch.visibleIds), affected = new Set(selected.map(turn => turn.id));
    const stamp = new Date().toISOString();
    for (const turn of store.listTurns(id, true)) {
      const withdrew = affected.has(turn.id);
      const hidden = visible ? !visible.has(turn.id) : !!turn.hidden;
      if (!withdrew && hidden === !!turn.hidden) continue;
      if (withdrew) {
        turn.undone = true;
        turn.withdrawnAt = stamp;
        const restored = new Set(plan.turns[turn.id]!.restored.map(pathKey));
        for (const block of turn.blocks) {
          if (block.kind === 'change' && restored.has(pathKey(block.change.path))) block.change = { ...block.change, reverted: true };
        }
      }
      if (hidden !== !!turn.hidden) turn.hidden = hidden;
      store.saveTurn(turn);
    }
    if (branch) store.setState(`chat:branch:${id}`, { leaf: branch.leaf });
  }

  /** Persist intent and pre-call bytes before changing workspace files or the selected branch. */
  function apply(id: string, checkpoint: string, options: { branch?: Branch; revision?: string } = {}) {
    const { intent, plan, selected, revision } = transaction(() => {
      assertReady(id);
      const { conversation, active, start, selected, plan, revision } = describe(id, checkpoint);
      if (plan.conflicts.length) throw new Error(`文件内容与检查点冲突，本次回溯已停止：\n${plan.conflicts.join('\n')}`);
      const invalid = plan.omissions.find(item => item.blocking);
      if (invalid) throw new Error(`${invalid.path ?? invalid.turnId}：${invalid.reason}`);
      if (selected.some(turn => turn.status === 'running')) throw new Error('所选轮次尚未结束');
      if (options.revision !== undefined && options.revision !== revision) throw new Error('回溯预览已过期，请刷新后重试');
      if (options.branch && (active[start]!.piLeafBefore !== options.branch.leaf
        || JSON.stringify(active.slice(0, start).map(turn => turn.id)) !== JSON.stringify(options.branch.visibleIds))) {
        throw new Error('检查点与会话分支不匹配');
      }
      const intent: Intent = { version: 1, operationId: randomUUID(), conversationId: id, checkpoint, project: conversation.project,
        turnIds: selected.map(turn => turn.id), branch: options.branch ?? null, phase: 'preparing',
        files: plan.changes.map(({ path, expected, target, mode }) => ({ path, expected, target, mode })) };
      store.setState(prefix + id, intent);
      return { intent, plan, selected, revision };
    });
    const dir = journalDir(intent);
    try {
      transaction(() => {
        requireOwner(intent);
        if (plan.changes.length) mkdirSync(dir, { recursive: true });
        for (const [index, change] of plan.changes.entries()) {
          const recheck = () => {
            if (workspaceFile(change.project, change.path).hash !== change.expected) throw new Error(`文件内容冲突：${change.path}`);
          };
          stageFile(join(dir, `${index}.bak`), change.expected === null ? null : change.path, change.expected ?? digest(''), recheck, 0o600);
        }
        store.setState(prefix + id, { ...intent, phase: 'applying' });
      });
      intent.phase = 'applying';
      transaction(() => {
        requireOwner(intent);
        if (describe(id, checkpoint).revision !== revision) throw new Error('回溯预览已改变，请重新检查文件和会话');
        for (const [index, change] of plan.changes.entries()) {
          // The renamed backup survives even when the process dies inside the next workspace operation.
          renameSync(join(dir, `${index}.bak`), join(dir, `${index}.touched`));
          applyRewindFile(change);
        }
        for (const change of plan.changes) {
          if (workspaceFile(change.project, change.path).hash !== change.target) throw new Error(`恢复期间文件内容已改变：${change.path}`);
        }
        saveBoundary(id, selected, plan, options.branch);
        store.setState(prefix + id, { ...intent, phase: 'committed' });
      });
    } catch (error) {
      const recovery = pending(id)?.operationId === intent.operationId ? recoverOne(id) : null;
      if (recovery?.status === 'pending') throw new Error(`回溯等待恢复（${intent.operationId}）：${recovery.reason}`, { cause: error });
      throw error;
    }
    const result = { operationId: intent.operationId, restored: plan.changes.map(change => change.path), conflicts: [] as string[] };
    try { disposeFinished(id, intent.operationId); return result; }
    catch (error) { return { ...result, cleanupPending: String(error) }; }
  }

  return { preview, apply, pending, assertReady, recover: () => intentIds().map(recoverOne) };
}
