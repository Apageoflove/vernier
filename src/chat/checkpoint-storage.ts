/** Measure checkpoint storage and retire eligible archives outside active recovery. */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createCheckpoints } from './checkpoints.ts';
import { createRewind } from './rewind.ts';
import type { ChatStore, Conversation, EventBus } from './types.ts';

const month = 30 * 86_400_000;
const policyKey = 'chat:cleanup-archived-checkpoints';

/** Count logical file bytes under this runtime. Never follow directory links. */
async function measure(runtime: string) {
  const bytes = { sqlite: 0, sessions: 0, checkpoints: 0, shadow: 0, other: 0 };
  async function visit(dir: string, relative: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), name = relative + entry.name;
      try {
        if (entry.isDirectory()) await visit(path, name + '/');
        if (!entry.isFile()) continue;
        const size = (await lstat(path)).size;
        const category = name.startsWith('chat/sessions/') ? 'sessions' : /^(?:chat\/checkpoints\/|chat\/rewinds\/)/.test(name) ? 'checkpoints'
          : name.startsWith('chat/shadow/') ? 'shadow' : /\.sqlite(?:-(?:wal|shm|journal))?$/.test(name) ? 'sqlite' : 'other';
        bytes[category] += size;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  await visit(runtime, '');
  return bytes;
}

export function checkpointStorage(runtime: string, store: ChatStore, bus?: EventBus, isBusy?: (id: string) => boolean) {
  const checkpoints = createCheckpoints(runtime);
  const rewind = createRewind({ runtime, store, checkpoints });
  const enabled = () => store.getState(policyKey) === true;
  const expired = (c: Conversation) => Math.max(Date.parse(c.archivedAt ?? ''), Date.parse(c.updatedAt)) <= Date.now() - month;
  // Check eligibility and retire without yielding within the engine's single runtime owner.
  function clean(id: string, updatedAt: string) {
    rewind.assertReady(id);
    const c = store.getConversation(id);
    if (isBusy?.(id) || c?.archived !== true || c.updatedAt !== updatedAt || !['idle', 'error'].includes(c.lastStatus)) throw new Error('会话状态已改变，请刷新后重试');
    const turns = store.listTurns(id, true);
    if (turns.some(t => t.status === 'running' || t.conversationId !== id)) throw new Error('会话有运行中的轮次或记录异常');
    const removed = new Set(checkpoints.retire(id, turns.map(turn => turn.id)));
    for (const turn of turns) {
      if (!turn.hidden && removed.has(turn.id)) bus?.emit({ type: 'turn', turn: { ...turn, checkpointRetired: true } });
    }
  }
  function sweep() {
    if (!enabled()) return;
    for (const c of store.listConversations()) {
      if (!c.archived || !expired(c)) continue;
      try { clean(c.id, c.updatedAt); } catch (error) { console.warn('归档检查点清理跳过', c.id, (error as Error).message); }
    }
  }
  return {
    sweep,
    async view() {
      const bytes = await measure(runtime);
      return { bytes, runtime, enabled: enabled(), archived: store.listConversations().filter(c => c.archived).map(c => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, expired: expired(c) })) };
    },
    clean,
    policy(value: boolean) { store.setState(policyKey, value); },
  };
}
