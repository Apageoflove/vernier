import { declaredManager, currentManager, managerSource } from './memory-manifest.ts';
import { createHash } from 'node:crypto';
import { readMemoryFiles, commitMemoryFiles, type MemoryEntry, type ScopeFilter } from './memory-files.ts';

export type MemoryScope = 'global' | `project:${string}` | `bot:${string}` | `shared:${string}`;
export type PolicyEntry = {
  id: string; scope: MemoryScope; type: 'fact' | 'preference' | 'decision' | 'lesson' | 'state';
  source_kind: 'stated' | 'observed' | 'inferred'; source_events: string[]; agent_id: string; mode: string;
  status: 'active' | 'proposed' | 'superseded' | 'archived'; supersedes: string[]; verify_by?: string;
  created: string; updated: string; text: string;
};

/** Construct on the host for each request. Grant IDs are the suffixes of their respective scopes. */
export interface MemoryIdentity {
  projectId?: string; agentId: string; mode: string; sharedScopes: readonly string[];
  hasDirectedAudience?: (id: string) => boolean; global?: boolean; sharedOnly?: boolean; preferencesOnly?: boolean; readOnly?: boolean; canApprove?: boolean;
}

export function canReadMemoryScope(host: MemoryIdentity, scope: string): boolean {
  if (!host.agentId || !host.mode) return false;
  if (scope.startsWith('shared:')) return scope.length > 7 && host.sharedScopes.includes(scope.slice(7)) &&
    (scope === 'shared:user' || !host.hasDirectedAudience || host.hasDirectedAudience(scope.slice(7)));
  if (host.sharedOnly) return false;
  return (scope === 'global' && host.global === true) || scope === `bot:${host.agentId}` ||
    (!!host.projectId && scope === `project:${host.projectId}`);
}

export function canWriteMemoryScope(host: MemoryIdentity, scope: string): boolean {
  return !host.readOnly && (scope !== 'shared:user' || host.mode === 'coding' || host.canApprove === true) && canReadMemoryScope(host, scope);
}

type MemoryAudienceFields = Pick<MemoryEntry, 'scope' | 'type' | 'source_kind' | 'status'>;

function audience(host: MemoryIdentity, entry: MemoryAudienceFields): boolean {
  return canReadMemoryScope(host, entry.scope) && !(entry.scope === 'global' && entry.source_kind === 'inferred') && ((!host.preferencesOnly && entry.scope !== 'shared:user') || entry.type === 'preference');
}

export function visibleMemoryEntries<T extends MemoryAudienceFields>(host: MemoryIdentity, entries: readonly T[]): T[] {
  return entries.filter(entry => entry.status === 'active' && audience(host, entry));
}

/** Supply evidence relevant to this action and any IDs contradicted by repository checks. */
export function supportsHighImpact(host: MemoryIdentity, evidence: readonly PolicyEntry[], repositoryConflicts: readonly string[] = []): boolean {
  return visibleMemoryEntries(host, evidence).some(entry => entry.source_kind !== 'inferred' &&
    entry.source_events.length > 0 && (!entry.verify_by || Date.parse(entry.verify_by) > Date.now()) && !repositoryConflicts.includes(entry.id));
}

export type MemoryDraft = Pick<PolicyEntry, 'scope' | 'type' | 'source_kind' | 'source_events' | 'text' | 'verify_by'> & { supersedes?: string[] };
type Snapshot = { revision: string; entries: MemoryEntry[] };
type Change = { expectedRevision: string; upserts: PolicyEntry[]; idempotencyKey?: string; beforePublish?: () => void };
export interface MemoryPolicyStore {
  readMemoryFiles(runtime: string, include?: ScopeFilter): Snapshot | Promise<Snapshot>;
  commitMemoryFiles(runtime: string, change: Change, include?: ScopeFilter): Promise<Snapshot>;
}

export class MemoryPolicyError extends Error {
  get status() { return this.code === 'denied' ? 403 : this.code === 'invalid' ? 400 : 409; }
  readonly code: 'denied' | 'invalid' | 'conflict';
  constructor(code: MemoryPolicyError['code'], message: string) { super(message); this.code = code; }
}
function deny(): never { throw new MemoryPolicyError('denied', 'Memory operation outside host grant'); }
function conflict(): never { throw new MemoryPolicyError('conflict', 'Review the current proposal and targets'); }
function normalized(text: string) { return text.normalize('NFC').trim().replace(/\s+/gu, ' '); }
function unique(values: readonly string[]) { return [...new Set(values)].sort(); }
function digest(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

function targetsFor(host: MemoryIdentity, entries: PolicyEntry[], scope: MemoryScope, ids: string[]) {
  return ids.map(id => {
    const target = entries.find(entry => entry.id === id && entry.scope === scope && audience(host, entry));
    if (!target || target.status !== 'active') conflict();
    return target;
  });
}

type Plan = { entry: PolicyEntry; upserts: PolicyEntry[]; verify?: () => void };
export function policyRecord(entry: MemoryEntry): entry is PolicyEntry {
  return (entry.scope === 'global' || /^(project|bot|shared):[\s\S]+$/.test(entry.scope)) &&
    ['fact', 'preference', 'decision', 'lesson', 'state'].includes(entry.type) &&
    ['stated', 'observed', 'inferred'].includes(entry.source_kind) &&
    ['active', 'proposed', 'archived', 'superseded'].includes(entry.status);
}

export function createMemoryPolicy(runtime: string, store: MemoryPolicyStore = { readMemoryFiles, commitMemoryFiles }) {
  async function mutate(include: ScopeFilter, plan: (entries: PolicyEntry[]) => Plan): Promise<PolicyEntry> {
    for (let attempt = 0; ; attempt++) {
      const snapshot = await store.readMemoryFiles(runtime, include);
      const { entry, upserts, verify } = plan(snapshot.entries.filter(policyRecord));
      if (!upserts.length) return entry;
      try {
        const result = await store.commitMemoryFiles(runtime, { expectedRevision: snapshot.revision, upserts,
          beforePublish() { if (upserts.some(row => !include(row.scope))) deny(); verify?.(); },
        }, include);
        const saved = result.entries.find(row => row.scope === entry.scope && row.id === entry.id);
        if (!saved || !policyRecord(saved)) throw new Error('Committed memory absent from snapshot');
        return saved;
      } catch (error) {
        const e = error as { code?: string; status?: number };
        if (attempt >= 5 || !(e.status === 409 || ['conflict', 'revision_conflict', 'EBUSY', 'EAGAIN'].includes(e.code ?? ''))) throw error;
        await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)));
      }
    }
  }

  async function submit(host: MemoryIdentity, draft: MemoryDraft, options: {
    sessionEnd?: boolean; requireReview?: boolean; requireAudienceApproval?: boolean; repositoryConflictIds?: string[]; idempotencyKey?: string;
  } = {}) {
    if (!canWriteMemoryScope(host, draft.scope) || ((host.preferencesOnly || draft.scope === 'shared:user') && draft.type !== 'preference') ||
        (draft.scope === 'global' && draft.source_kind === 'inferred')) deny();
    if (!['stated', 'observed', 'inferred'].includes(draft.source_kind) || !['fact', 'preference', 'decision', 'lesson', 'state'].includes(draft.type) ||
        typeof draft.text !== 'string' || !normalized(draft.text) || !Array.isArray(draft.source_events) || !draft.source_events.length ||
        draft.source_events.some(event => typeof event !== 'string' || !event.trim())) {
      throw new MemoryPolicyError('invalid', 'Expected a typed memory with text and source events');
    }
    const supersedes = unique([...(draft.supersedes ?? []), ...(options.repositoryConflictIds ?? [])]);
    const events = unique(draft.source_events);
    const proposed = draft.scope === 'shared:user' || options.sessionEnd || options.requireReview || supersedes.length > 0 ||
      (options.requireAudienceApproval !== false && (draft.scope === 'global' || draft.scope.startsWith('shared:')));
    const text = normalized(draft.text);
    const content = (sources: string[]) => [draft.type, text, draft.source_kind, sources, supersedes, draft.verify_by ?? null];
    const requestId = (key: unknown) => 'mem-' + digest([host.agentId, host.mode, draft.scope, key]).slice(0, 32);
    const id = requestId(options.idempotencyKey ?? content(events));
    const sameProposal = (row: PolicyEntry) => row.scope === draft.scope && row.agent_id === host.agentId && row.mode === host.mode &&
      row.type === draft.type && row.source_kind === draft.source_kind && normalized(row.text) === text &&
      row.verify_by === draft.verify_by && JSON.stringify(unique(row.supersedes)) === JSON.stringify(supersedes);
    // Implicit IDs hash their initial sorted batch. Keep that prefix intact when adding evidence
    // so legacy rows remain distinguishable from explicit request keys after reopening the ledger.
    function implicit(row: PolicyEntry) {
      const sources = row.source_events;
      for (let size = 1; size <= sources.length; size++) {
        if (size > 1 && sources[size - 2]! >= sources[size - 1]!) break;
        if (requestId(content(sources.slice(0, size))) === row.id) return true;
      }
      return false;
    }
    return mutate(scope => scope === draft.scope && canWriteMemoryScope(host, scope), entries => {
      const previous = entries.find(row => row.id === id && row.scope === draft.scope);
      if (previous) {
        if (!sameProposal(previous) || (options.idempotencyKey !== undefined &&
          JSON.stringify(unique(previous.source_events)) !== JSON.stringify(events))) conflict();
        return { entry: previous, upserts: [] };
      }
      if (options.idempotencyKey === undefined) {
        const matches = entries.filter(row => sameProposal(row) && implicit(row));
        const retry = matches.find(row => events.every(event => row.source_events.includes(event)));
        if (retry) return { entry: retry, upserts: [] };
        const existing = matches.find(row => row.status === 'active') ?? matches.find(row => row.status === 'proposed');
        if (existing) {
          // Approval already superseded the targets of an active replacement.
          if (existing.status === 'proposed') targetsFor(host, entries, draft.scope, supersedes);
          const added = events.filter(event => !existing.source_events.includes(event));
          const entry = { ...existing, source_events: [...existing.source_events, ...added], updated: new Date().toISOString() };
          return { entry, upserts: [entry] };
        }
      }
      targetsFor(host, entries, draft.scope, supersedes);
      const now = new Date().toISOString();
      const entry: PolicyEntry = { id, type: draft.type, scope: draft.scope, source_kind: draft.source_kind,
        text: draft.text.trim(), source_events: events, supersedes, agent_id: host.agentId, mode: host.mode,
        status: proposed ? 'proposed' : 'active', created: now, updated: now };
      if (draft.verify_by !== undefined) entry.verify_by = draft.verify_by;
      const repository = options.repositoryConflictIds?.length && draft.source_events.includes(managerSource);
      const stale = repository ? entries.filter(row => row.status === 'proposed' && row.scope === draft.scope &&
        row.source_events.includes(managerSource) && row.text !== entry.text && row.supersedes.some(id => supersedes.includes(id))) : [];
      return { entry, upserts: [...stale.map(row => ({...row, status:'archived' as const, updated:now})), entry],
        verify: repository ? () => {
          if (!host.projectId || currentManager(host.projectId) !== declaredManager(entry)) conflict();
        } : undefined };
    });
  }

  async function decide(host: MemoryIdentity, id: string, decision: 'approve' | 'reject', scope?: string, authorizedManifest?: () => boolean) {
    if (!host.canApprove || host.readOnly) deny();
    if (decision !== 'approve' && decision !== 'reject') throw new MemoryPolicyError('invalid', 'Unknown decision');
    return mutate(candidate => canReadMemoryScope(host, candidate) && (scope === undefined || scope === candidate), entries => {
      const matches = entries.filter(entry => entry.id === id && (scope === undefined || entry.scope === scope) && audience(host, entry));
      if (matches.length > 1) conflict();
      const [proposal] = matches;
      if (!proposal || (proposal.scope === 'global' && proposal.source_kind === 'inferred')) deny();
      const repository = decision === 'approve' && proposal.source_events.includes(managerSource);
      const verify = () => {
        if (!repository) return;
        if (!host.projectId || proposal.scope !== 'project:' + host.projectId || !authorizedManifest?.()) deny();
        const expected = declaredManager(proposal);
        if (!expected || currentManager(host.projectId) !== expected) conflict();
      };
      verify();
      const status = decision === 'approve' ? 'active' : 'archived';
      if (proposal.status === status || (decision === 'approve' && proposal.status === 'superseded')) return { entry: proposal, upserts: [] };
      if (proposal.status !== 'proposed') conflict();
      const now = new Date().toISOString();
      const targets = decision === 'approve' ? targetsFor(host, entries, proposal.scope, proposal.supersedes) : [];
      const entry = { ...proposal, status, updated: now } satisfies PolicyEntry;
      return { entry, verify, upserts: [...targets.map(target => ({ ...target, status: 'superseded' as const, updated: now })), entry] };
    });
  }

  async function proposals(host: MemoryIdentity) {
    if (!host.canApprove || host.readOnly) deny();
    const { entries } = await store.readMemoryFiles(runtime, scope => canReadMemoryScope(host, scope));
    return entries.filter(policyRecord).filter(entry => entry.status === 'proposed' && audience(host, entry))
      .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
  }
  return { submit, decide, proposals };
}
