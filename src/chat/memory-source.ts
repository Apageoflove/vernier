import { createHash, randomBytes } from 'node:crypto';
import { readActiveMemoryEntry, type MemoryEntry } from './memory-files.ts';
import { memoryHost } from './memory-host.ts';
import { pathKey } from '../platform.ts';
import type { SourceEvent } from './journal-source-index.ts';
import { journalSources } from './journal.ts';
import { canReadMemoryScope, type MemoryIdentity } from './memory-policy.ts';
import type { ChatStore, Conversation, MemoryInjection } from './types.ts';

type Receipt = MemoryInjection['entries'][number];
export type Evidence = { receipt: Receipt; ids: string[]; session?: string; legacyId?: string };

function authorized(store: ChatStore, viewer: Conversation, event: SourceEvent, host: MemoryIdentity, scope: string) {
  const source = store.getConversation(event.session_id);
  if (!source || source.archived || viewer.archived || viewer.memoryEnabled === false || source.memoryEnabled === false) return false;
  const sourceHost = memoryHost(source, 'read', store);
  if (!sourceHost || !canReadMemoryScope(sourceHost, scope) || !canReadMemoryScope(host, scope)) return false;
  const crossPair = /^shared:pair-[a-f0-9]{64}$/.test(scope) &&
    ((host.mode === 'coding' && sourceHost.mode === 'bot') || (host.mode === 'bot' && sourceHost.mode === 'coding')) &&
    host.hasDirectedAudience?.(scope.slice(7)) && sourceHost.hasDirectedAudience?.(scope.slice(7));
  if (!crossPair && ((viewer.origin ?? 'user') !== (source.origin ?? 'user') || pathKey(viewer.project) !== pathKey(source.project) ||
    viewer.permission !== source.permission || sourceHost.mode !== host.mode || sourceHost.agentId !== host.agentId ||
    (viewer.mode ?? 'chat') !== (source.mode ?? 'chat'))) return false;
  const turnId = event.turn_id;
  if (typeof turnId !== 'string') return true;
  const turn = store.getTurn(turnId);
  return turn && turn.conversationId === source.id && !turn.hidden && !turn.undone;
}

function reference(viewer: Conversation, receipt: Receipt, event: Pick<SourceEvent, 'event_id' | 'session_id'>) {
  return createHash('sha256').update(JSON.stringify([viewer.id, viewer.origin, viewer.project, viewer.permission,
    receipt.scope, receipt.text, event.session_id, event.event_id])).digest('hex');
}

export function bindMemorySources(runtime: string, store: ChatStore, viewer: Conversation, host: MemoryIdentity, evidence: Evidence[]) {
  if (!evidence.some(item => item.ids.some(Boolean))) return;
  const index = journalSources(runtime, store.db);
  for (const item of evidence) {
    if (!canReadMemoryScope(host, item.receipt.scope)) continue;
    const ids = [...new Set(item.ids.filter(Boolean))];
    // An explicit journal ID wins over historical turn IDs, even when both occur in the same entry.
    for (const lookup of [index.byEvent, index.byTurn]) {
      const candidates = ids.map(lookup).filter((row): row is SourceEvent => row !== undefined).sort((a,b) => a.seq-b.seq);
      const hit = candidates.find(row => (!item.session || item.session === row.session_id) &&
        (!item.legacyId || item.legacyId === row.event_id || (row.type === 'turn' && row.turn_id === item.legacyId)) &&
        authorized(store, viewer, row, host, item.receipt.scope));
      if (hit) {
        item.receipt.sourceSeq = hit.seq;
        item.receipt.sourceRef = reference(viewer, item.receipt, hit);
        break;
      }
    }
  }
}

/** Pre-index opaque receipts contain a one-way digest with no lookup key. Upgrade only at startup. */
export function upgradeOpaqueReceipts(runtime: string, store: ChatStore, viewer: Conversation, entries: Receipt[]) {
  const pending = entries.filter(entry => entry.sourceRef && !entry.sourceSeq);
  if (!pending.length) return false;
  for (const row of journalSources(runtime, store.db).visibleKeys()) {
    for (const entry of pending) {
      if (!entry.sourceSeq && reference(viewer, entry, row) === entry.sourceRef) entry.sourceSeq = row.seq;
    }
  }
  for (const entry of pending) if (!entry.sourceSeq) delete entry.sourceRef;
  return true;
}

type ToolReceipt = { scope: string; note: string; seq: number; fingerprint: string; turn: string };
const initialized = new WeakSet<ChatStore>();
function toolReceipts(store: ChatStore) {
  if (!initialized.has(store)) {
    const db = store.db;
    db.exec('SAVEPOINT tool_receipt_schema');
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS memory_tool_receipts (
        ref TEXT PRIMARY KEY, viewer TEXT NOT NULL, turn TEXT NOT NULL, scope TEXT NOT NULL,
        note TEXT NOT NULL, seq INTEGER NOT NULL, fingerprint TEXT NOT NULL)`);
      if (db.prepare('PRAGMA table_info(memory_tool_receipts)').all().some(column => column.name === 'expires')) {
        db.exec(`DROP INDEX IF EXISTS memory_tool_expiry;
          ALTER TABLE memory_tool_receipts DROP COLUMN expires;
          DELETE FROM memory_tool_receipts WHERE NOT EXISTS (
            SELECT 1 FROM turns WHERE turns.id=memory_tool_receipts.turn AND turns.conversation_id=memory_tool_receipts.viewer)`);
      }
      // Conversation deletion also deletes its turns through the existing store transaction.
      db.exec(`CREATE INDEX IF NOT EXISTS memory_tool_turn ON memory_tool_receipts(turn);
        CREATE TRIGGER IF NOT EXISTS memory_tool_turn_deleted AFTER DELETE ON turns BEGIN
          DELETE FROM memory_tool_receipts WHERE turn=OLD.id;
        END;
        RELEASE tool_receipt_schema`);
    } catch (error) {
      db.exec('ROLLBACK TO tool_receipt_schema; RELEASE tool_receipt_schema');
      throw error;
    }
    initialized.add(store);
  }
  return store.db;
}

export function issueToolSources(runtime: string, store: ChatStore, viewer: Conversation, host: MemoryIdentity, turn: string, notes: MemoryEntry[]) {
  const evidence = notes.map(note => ({receipt: {scope:note.scope, text:note.id} as Receipt, ids:note.source_events}));
  bindMemorySources(runtime, store, viewer, host, evidence);
  const db = toolReceipts(store);
  const insert = db.prepare('INSERT INTO memory_tool_receipts VALUES (?,?,?,?,?,?,?)');
  return evidence.map(({receipt}) => {
    if (!receipt.sourceSeq || !receipt.sourceRef) return undefined;
    const ref = randomBytes(32).toString('hex');
    insert.run(ref,viewer.id,turn,receipt.scope,receipt.text,receipt.sourceSeq,receipt.sourceRef);
    return ref;
  });
}

function resolveToolSource(runtime: string, store: ChatStore, viewer: Conversation, host: MemoryIdentity, ref: string) {
  const grant = toolReceipts(store).prepare(`SELECT scope,note,seq,fingerprint,turn FROM memory_tool_receipts
    WHERE ref=? AND viewer=?`).get(ref, viewer.id) as ToolReceipt | undefined;
  if (!grant || !canReadMemoryScope(host,grant.scope)) return null;
  const turn = store.getTurn(grant.turn);
  if (!turn || turn.hidden || turn.undone || turn.conversationId !== viewer.id) return null;
  const row = journalSources(runtime, store.db).bySeq(grant.seq);
  if (!row || !authorized(store,viewer,row,host,grant.scope) ||
    reference(viewer,{scope:grant.scope,text:grant.note},row) !== grant.fingerprint) return null;
  const note = readActiveMemoryEntry(runtime,grant.scope,grant.note,new Set([grant.scope]))?.entry;
  if (!note || (host.preferencesOnly && note.type !== 'preference')) return null;
  if (!note.source_events.includes(row.event_id) && !(row.type === 'turn' && row.turn_id && note.source_events.includes(row.turn_id))) return null;
  return {seq:row.seq,type:row.type,ts:row.ts};
}

export function resolveMemorySource(runtime: string, store: ChatStore, viewer: Conversation, host: MemoryIdentity, ref: string) {
  const receipt = viewer.lastMemoryInjection?.entries.find(entry => entry.sourceRef === ref);
  if (!receipt) return resolveToolSource(runtime, store, viewer, host, ref);
  if (!receipt.sourceSeq || !canReadMemoryScope(host, receipt.scope)) return null;
  const row = journalSources(runtime, store.db).bySeq(receipt.sourceSeq);
  if (!row || reference(viewer, receipt, row) !== ref || !authorized(store, viewer, row, host, receipt.scope)) return null;
  return { seq: row.seq, type: row.type, ts: row.ts };
}
