/** Bind authorized memory snapshots, retrieval tools and source receipts to the current host. */
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { redact } from '../security/policy.ts';
import { memoryInjectionKey } from './injection-settings.ts';
import { readActiveMemoryEntry, type MemoryEntry } from './memory-files.ts';
import type { MemoryRetrieval } from './memory-retrieval.ts';
import { memoryHost } from './memory-host.ts';
export { memoryHost } from './memory-host.ts';
import { bindMemorySources, issueToolSources, upgradeOpaqueReceipts, type Evidence } from './memory-source.ts';
import { renderScopedMemory, searchMemoryAsync, DEFAULT_MEMORY_TOKEN_BUDGET } from './memory-index.ts';
import { canReadMemoryScope, type MemoryIdentity } from './memory-policy.ts';
import type { ChatStore, Conversation, MemoryInjection, ToolDefinition } from './types.ts';

function scopesFor(host: MemoryIdentity) {
  return ['global', `project:${host.projectId}`, `bot:${host.agentId}`, ...host.sharedScopes.map(id => `shared:${id}`)]
    .filter(scope => canReadMemoryScope(host, scope));
}

export function visibleMemoryInjection(viewer: Conversation, store: ChatStore): MemoryInjection | null {
  const snapshot = viewer.lastMemoryInjection;
  if (!snapshot) return null;
  const host = memoryHost(viewer, 'read', store);
  const visible = ({ scope }: { scope: string }) => host !== null ? canReadMemoryScope(host, scope) : false;
  return { ...snapshot, scopes: snapshot.scopes.filter(visible), entries: snapshot.entries.filter(visible).map(({sourceSeq, ...entry}) => entry) };
}

/** Await from an authorized turn before the synchronous prompt hook. Rendering resolves active entries afresh. */
export async function preparePinnedMemory(runtime: string, host: MemoryIdentity, query: string,
  retrieval: MemoryRetrieval, exclude?: (entry: MemoryEntry) => boolean) {
  if (!retrieval.preparable) return;
  await searchMemoryAsync(runtime,scopesFor(host),query,undefined,{retrieval,exclude,preferencesOnly:host.preferencesOnly});
}

export function pinnedMemory(runtime: string, host: MemoryIdentity, query: string, store: ChatStore, viewer: Conversation, tokenBudget = DEFAULT_MEMORY_TOKEN_BUDGET, exclude?: (entry: MemoryEntry) => boolean, retrieval?: MemoryRetrieval) {
  const budgetBytes = tokenBudget * 4;
  const scopes = scopesFor(host);
  const snapshot: MemoryInjection = { bytes: 0, budgetBytes, scopes: scopes.map(scope => ({ scope, bytes: 0 })), entries: [] };
  const evidence: Evidence[] = [];
  const { text, ids, tokens } = renderScopedMemory(runtime, scopes, query, tokenBudget, {
    retrieval, exclude, preferencesOnly: host.preferencesOnly, budgetBytes, omitSourceIds: true,
    emitted(scope, segment) {
      snapshot.scopes.find(row => row.scope === scope)!.bytes += Buffer.byteLength(segment);
    },
    included(entry) {
      const receipt = { scope: entry.scope, text: entry.text, switchKey: memoryInjectionKey(viewer.id, entry.scope, entry.id) };
      snapshot.entries.push(receipt);
      evidence.push({receipt, ids: entry.source_events});
    },
  });
  bindMemorySources(runtime, store, viewer, host, evidence);
  snapshot.bytes = Buffer.byteLength(text);
  return { text, snapshot, ids, tokens };
}

export function migrateMemorySources(runtime: string, store: ChatStore, viewer: Conversation) {
  const entries = viewer.lastMemoryInjection?.entries;
  if (!entries) return false;
  const upgraded = upgradeOpaqueReceipts(runtime, store, viewer, entries);
  if (!entries.some(row => 'sourceEventId' in row || 'sourceSessionId' in row)) return upgraded;
  const host = memoryHost(viewer, 'read', store);
  const evidence: Evidence[] = [];
  for (const [index, receipt] of entries.entries()) {
    const legacyId = receipt.sourceEventId, session = receipt.sourceSessionId;
    delete receipt.sourceEventId;
    delete receipt.sourceSessionId;
    const id = viewer.memoryUsage?.ids[index];
    if (!host || !id || !legacyId || !canReadMemoryScope(host, receipt.scope)) continue;
    const note = readActiveMemoryEntry(runtime, receipt.scope, id, new Set([receipt.scope]))?.entry;
    if (note && (!host.preferencesOnly || note.type === 'preference')) evidence.push({receipt, ids: note.source_events, session, legacyId});
  }
  if (host) bindMemorySources(runtime, store, viewer, host, evidence);
  return true;
}

export function memoryReadTools(runtime: string, grant: () => MemoryIdentity | null, exclude?: (entry: MemoryEntry) => boolean, retrieval?: MemoryRetrieval, context?: {store: ChatStore; conversationId: string; turnId: () => string | undefined}): ToolDefinition[] {
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} });
  function output(host: MemoryIdentity, notes: MemoryEntry[], search: boolean) {
    const viewer = context?.store.getConversation(context.conversationId), turn = context?.turnId();
    const refs = viewer && turn && context ? issueToolSources(runtime, context.store, viewer, host, turn, notes) : [];
    const rows = notes.map((note,index) => ({id:note.id, scope:note.scope,
      text:search ? redact(note.text).slice(0,160) : redact(note.text), ...(refs[index] ? {sourceRef:refs[index]} : {})}));
    return {...result(search ? rows : rows[0]), details:{memorySources:rows.flatMap(row => row.sourceRef ? [{id:row.id, sourceRef:row.sourceRef}] : [])}};
  }
  return [{
    name: 'memory_search', label: 'Search memory', description: 'Search authorized active notes by query. Returns IDs and previews.',
    parameters: Type.Object({ query: Type.String() }),
    async execute(_id, args) {
      const host = grant();
      if (!host || !args || typeof args !== 'object' || !('query' in args) || typeof args.query !== 'string') return result([]);
      const rows = await searchMemoryAsync(runtime, scopesFor(host), args.query, undefined, { retrieval, exclude, preferencesOnly: host.preferencesOnly });
      const current = grant();
      if (!current) return result([]);
      const allowed = new Set(scopesFor(current));
      return output(current, rows.filter(row => allowed.has(row.scope) && !exclude?.(row) && (!current.preferencesOnly || row.type === 'preference')), true);
    },
  }, {
    name: 'memory_read', label: 'Read memory', description: 'Read an active authorized note by ID.',
    parameters: Type.Object({ id: Type.String(), scope: Type.Optional(Type.String()) }),
    async execute(_id, args) {
      const host = grant();
      if (!host || !args || typeof args !== 'object' || !('id' in args) || typeof args.id !== 'string') return result(null);
      const allowed = new Set(scopesFor(host));
      const scopes = 'scope' in args && typeof args.scope === 'string' ? [args.scope] : [...allowed];
      const matches = scopes.flatMap(scope => readActiveMemoryEntry(runtime, scope, String(args.id), allowed)?.entry ?? []);
      if (matches.length !== 1) return result(null);
      const row = matches[0]!;
      if (exclude?.(row) || (host.preferencesOnly && row.type !== 'preference')) return result(null);
      return output(host, [row], false);
    },
  }];
}
