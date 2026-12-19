import { createHash } from 'node:crypto';
import { pathKey } from '../platform.ts';
import { MemoryPolicyError } from './memory-policy.ts';
import type { ChatStore, Conversation } from './types.ts';

export type MemoryBotIdentity = { channel: string; accountId: string; chatId: string; project: string; senderId: string; isGroup: boolean };
function digest(parts: string[]) { return createHash('sha256').update(JSON.stringify(parts)).digest('hex'); }
const initialized = new WeakSet<ChatStore>();
function tables(store: ChatStore) {
  if (!initialized.has(store)) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS memory_bot_attestations (
      conversation TEXT PRIMARY KEY, principal TEXT NOT NULL, channel TEXT NOT NULL, account TEXT NOT NULL, chat TEXT NOT NULL, home TEXT NOT NULL, sender TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS memory_bot_principal ON memory_bot_attestations(principal);
      CREATE TABLE IF NOT EXISTS memory_project_bindings (
      project TEXT NOT NULL, principal TEXT NOT NULL, audience TEXT NOT NULL UNIQUE, PRIMARY KEY(project,principal));`);
    initialized.add(store);
  }
  return store.db;
}

/** Trusted ingress only: call after platform authentication and sender allowlisting, before running the turn. */
export function registerMemoryBot(store: ChatStore, conversationId: string, identity: MemoryBotIdentity) {
  const {channel, accountId, chatId, project, senderId, isGroup} = identity;
  const conversation = store.getConversation(conversationId);
  if (!conversation || !['telegram','feishu'].includes(channel) || typeof isGroup !== 'boolean' ||
      ![accountId, chatId, project, senderId].every(s => typeof s === 'string' && s.trim() && s.length <= 32768) ||
      pathKey(conversation.project) !== pathKey(project)) throw new MemoryPolicyError('denied', '无效渠道身份');
  const audience = isGroup ? 'group' : 'private';
  const principal = digest([channel, accountId, pathKey(project), audience, chatId, senderId]);
  if (conversation.origin !== `bot:${channel}:v2:${audience}:${principal}`) throw new MemoryPolicyError('denied', '渠道身份与会话不一致');
  // Group ingress may attest its origin, but group members never inherit a private binding.
  if (isGroup) return;
  const db = tables(store);
  db.prepare('INSERT INTO memory_bot_attestations VALUES (?,?,?,?,?,?,?) ON CONFLICT(conversation) DO NOTHING')
    .run(conversationId, principal, channel, accountId, chatId, pathKey(project), senderId);
  if (db.prepare('SELECT principal FROM memory_bot_attestations WHERE conversation=?').get(conversationId)?.principal !== principal) {
    throw new MemoryPolicyError('denied', '渠道身份变化，请建立新会话');
  }
  return principal;
}

export function directedAudiences(store: ChatStore, conversation: Conversation) {
  const db = tables(store);
  if ((conversation.origin ?? 'user') === 'user') return db.prepare('SELECT audience FROM memory_project_bindings WHERE project=? ORDER BY audience')
    .all(pathKey(conversation.project)).map(row => String(row.audience));
  if (!conversation.origin.startsWith('bot:')) return [];
  return db.prepare(`SELECT b.audience FROM memory_project_bindings b JOIN memory_bot_attestations i USING(principal)
    WHERE i.conversation=? AND i.home=? ORDER BY b.audience`).all(conversation.id, pathKey(conversation.project)).map(row => String(row.audience));
}
export function verifiedMemoryBot(store: ChatStore, conversation: Conversation) {
  return tables(store).prepare(`SELECT principal FROM memory_bot_attestations WHERE conversation=? AND home=?
    AND ? = 'bot:' || channel || ':v2:private:' || principal`).get(conversation.id, pathKey(conversation.project), conversation.origin)?.principal as string | undefined;
}

export function projectMemoryBindings(store: ChatStore, conversationId: string) {
  const conversation = store.getConversation(conversationId);
  if (!conversation || (conversation.origin ?? 'user') !== 'user') throw new MemoryPolicyError('denied', '请选择项目中的桌面对话');
  const project = pathKey(conversation.project), db = tables(store);
  function list() {
    return {project:conversation!.project, bots:db.prepare(`SELECT DISTINCT i.principal AS id, i.channel, i.account, i.chat, i.home, i.sender, b.audience
      FROM memory_bot_attestations i LEFT JOIN memory_project_bindings b ON i.principal=b.principal AND b.project=?
      ORDER BY i.channel,i.account,i.chat`).all(project)};
  }
  function change(id: string, bind: boolean) {
    if (!db.prepare('SELECT 1 FROM memory_bot_attestations WHERE principal=?').get(id)) throw new MemoryPolicyError('invalid', '请选择已验证的机器人');
    if (bind) db.prepare('INSERT OR IGNORE INTO memory_project_bindings VALUES (?,?,?)').run(project,id,'pair-'+digest([project,id]));
    else db.prepare('DELETE FROM memory_project_bindings WHERE project=? AND principal=?').run(project,id);
    return list();
  }
  return {list, change};
}

export function describeAudiences(store: ChatStore, scopes: readonly string[]) {
  const query = tables(store).prepare(`SELECT b.project, i.channel, i.account, i.chat, i.sender FROM memory_project_bindings b
    JOIN memory_bot_attestations i USING(principal) WHERE b.audience=? LIMIT 1`);
  return scopes.flatMap(id => {
    if (id === 'user') return [];
    const row = query.get(id);
    return row ? [{ audience:`shared:${id}`, project:String(row.project), channel:String(row.channel), account:String(row.account), chat:String(row.chat), sender:String(row.sender) }] : [];
  });
}
