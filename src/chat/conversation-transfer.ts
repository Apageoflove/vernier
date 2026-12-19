import { randomUUID } from 'node:crypto';
import { pathKey } from '../platform.ts';
import type { ChatStore, Conversation, Turn } from './types.ts';

const format = 'zhiheng-chat-text-v1';
export const transferBytes = 4 * 1024 * 1024;
type Entry = { user: string; assistant: string; at: string };
type Transcript = { format: string; sourceId: string; title: string; turns: Entry[] };

function checkSize(bundle: Transcript) {
  if (Buffer.byteLength(JSON.stringify(bundle)) > transferBytes || bundle.turns.length > 20000) throw new Error('会话超过 4 MiB 或 20000 轮');
  return bundle;
}

export function exportTranscript(c: Conversation, turns: Turn[]): Transcript {
  if ((c.origin ?? 'user') !== 'user' || (c.mode ?? 'chat') !== 'chat') throw new Error('仅支持普通用户对话');
  if (turns.some(t => t.status === 'running')) throw new Error('请等待当前轮次结束');
  return checkSize({ format, sourceId: c.id, title: c.title, turns: turns.filter(t => !t.hidden).map(t => ({
    user: t.messages?.length ? t.messages.map(m => m.text).join('\n') : t.userText,
    assistant: t.blocks.flatMap(b => b.kind === 'text' ? [b.text] : []).join('\n'), at: t.startedAt,
  })) });
}

export function importTranscript(store: ChatStore, input: unknown, project: string): Conversation {
  const b = input as Transcript | null;
  if (!b || b.format !== format || typeof b.title !== 'string' || typeof b.sourceId !== 'string' || !/^[\w-]{1,128}$/.test(b.sourceId)
    || !Array.isArray(b.turns) || !b.turns.every(t => t && typeof t.user === 'string'
      && typeof t.assistant === 'string' && typeof t.at === 'string' && Number.isFinite(Date.parse(t.at)))) throw new Error('无效的执衡会话文字文件');
  checkSize(b);
  const id = randomUUID(), now = new Date().toISOString();
  const c: Conversation = { id, title: b.title.slice(0, 200), project, modelId: null, permission: 'ask', mode: 'chat',
    thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: now, updatedAt: now, lastStatus: 'idle', unread: false };
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const key = `chat:import:${JSON.stringify([b.sourceId, pathKey(project)])}`;
    const existing = store.getState<string>(key);
    if (existing && store.getConversation(existing)) throw new Error('该项目已有此会话的导入副本');
    store.saveConversation(c);
    for (const entry of b.turns) {
      const at = new Date(entry.at).toISOString();
      store.saveTurn({ id: randomUUID(), conversationId: id, userText: entry.user, attachments: [], modelId: null,
        status: 'done', blocks: [{ kind: 'text', id: randomUUID(), text: entry.assistant }], usage: null, startedAt: at, endedAt: at, undone: false });
    }
    store.setState(key, id);
    const context = b.turns.map(t => `用户：${t.user}\n助手：${t.assistant}`).join('\n');
    store.setState(`chat:import-context:${id}`, context.slice(-24000));
    store.db.exec('COMMIT');
    return c;
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}
