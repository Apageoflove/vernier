import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathKey } from '../platform.ts';
import { projectManifestFacts, readActiveMemoryEntry, type MemoryEntry } from './memory-files.ts';
import type { Conversation } from './types.ts';
import { canReadMemoryScope, supportsHighImpact, policyRecord, createMemoryPolicy, type MemoryIdentity } from './memory-policy.ts';
import { manifestManager, declaredManager, managerSource } from './memory-manifest.ts';

export function repositoryMemory(runtime: string, grant: () => MemoryIdentity | null, turn: () => string | undefined) {
  let observed: { turn: string; scope: string; value: string } | undefined;
  function contradicts(entry: MemoryEntry) {
    const previous = declaredManager(entry);
    return !!previous && !!observed && observed.turn === turn() && observed.scope === entry.scope && previous !== observed.value;
  }
  async function observe(path: string, text: string, callId: string) {
    const host = grant(), turnId = turn();
    if (!turnId || !host?.projectId || host.mode !== 'coding' || pathKey(path) !== pathKey(join(host.projectId, 'package.json')) || text.length > 65536) return;
    try { if (pathKey(realpathSync.native(path)) !== pathKey(path)) return; } catch { return; }
    const value = manifestManager(text);
    if (!value) return;
    const scope = `project:${host.projectId}` as const;
    observed = {turn:turnId, scope, value};
    if (host.readOnly) return;
    // Include active targets hidden from retrieval by an earlier pending correction.
    const entries = projectManifestFacts(runtime, scope);
    const policy = createMemoryPolicy(runtime);
    for (const row of entries) {
      if (row.status !== 'active' || !contradicts(row)) continue;
      if (entries.some(candidate => candidate.status === 'proposed' && candidate.source_events.includes(managerSource) &&
          candidate.supersedes.includes(row.id) && declaredManager(candidate) === value)) continue;
      await policy.submit(host, {scope, type:'fact', source_kind:'observed', text:`packageManager: ${value}`,
        source_events:[...row.source_events, managerSource, turnId, `turn:${turnId}/tool:${callId}`]}, {repositoryConflictIds:[row.id]});
    }
  }
  function approvalNote(viewer: Conversation) {
    const host = grant();
    const usage = viewer.memoryUsage;
    if (!host || !usage || usage.turnId !== turn()) return '';
    const excluded = viewer.lastMemoryInjection?.entries.some(({scope}, index) => {
      if (!canReadMemoryScope(host, scope)) return true;
      const row = readActiveMemoryEntry(runtime, scope, usage.ids[index]!, new Set([scope]))?.entry;
      return !row || !policyRecord(row) || !supportsHighImpact(host, [row], contradicts(row) ? [row.id] : []);
    });
    return excluded ? '本轮参考记忆含未经核实的信息，不能作为本次操作的授权。\n' : '';
  }
  return {observe, contradicts, approvalNote};
}
