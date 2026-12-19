import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isInsidePath } from '../platform.ts';

/** Caller identities must come from trusted coordinator context. */
export interface SupervisorOwner {
  kind: 'owner';
  conversationId: string;
  projectId: string | null;
  rootRunId: string;
}

export interface SupervisorChildIdentity extends Omit<SupervisorOwner, 'kind'> {
  kind: 'child';
  runId: string;
}

type Caller = SupervisorOwner | SupervisorChildIdentity;
export interface SupervisorRootBudget {
  maxChildren?: number;
  tokenBudget: number;
  costBudgetMicros?: number;
}

export interface SupervisorAllocation {
  requestId: string;
  task: string;
  context?: string;
  baseline: string;
  model: string;
  tier: string;
  role: string;
  reservedTokens: number;
  reservedCostMicros?: number;
  /** Canonical paths authorized by the coordinator. */
  allowedPaths: readonly string[];
  verifyRunId?: string;
  verificationFingerprint?: string;
}

export interface SupervisorSettlement {
  outcome: 'succeeded' | 'failed' | 'cancelled';
  actualTokens: number;
  actualCostMicros?: number;
  result: string;
}

export interface SupervisorChildRun extends SupervisorAllocation {
  runId: string;
  rootRunId: string;
  parentRunId: string;
  depth: 1;
  conversationId: string;
  projectId: string | null;
  status: 'allocated' | 'running' | 'interrupted' | 'settled';
  settlement?: SupervisorSettlement;
}

export interface SupervisorMessage {
  sender: string;
  model?: string;
  body: string;
}

export interface SupervisorChunk extends SupervisorMessage {
  sequence: number;
  kind: 'message' | 'lifecycle';
  at: string;
}

export const SUPERVISOR_TRANSCRIPT_LIMITS = Object.freeze({ messages: 128, bodyBytes: 8192, labelBytes: 256 });

type RootSettings = SupervisorRootBudget & { maxChildren: number };
type Scope = [conversationId: string, projectId: string, rootRunId: string];
type RunKey = [...Scope, runId: string];
type RunRow = {
  run_id: string;
  parent_id: string | null;
  request_id: string | null;
  spec: string;
  status: 'root' | SupervisorChildRun['status'];
  settlement: string | null;
};

function bounded(value: string, field: string, maxBytes: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)
      || Buffer.byteLength(value) > maxBytes) {
    throw new Error(`Invalid supervisor ${field} (maximum ${maxBytes} UTF-8 bytes)`);
  }
  return value;
}

function units(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid supervisor ${field}`);
  return value;
}

function scope(caller: Caller): Scope {
  return [bounded(caller.conversationId, 'conversation ID', 256),
    caller.projectId === null ? '' : bounded(caller.projectId, 'project ID', 256), bounded(caller.rootRunId, 'root run ID', 256)];
}

function ownerScope(owner: SupervisorOwner): Scope {
  if (owner.kind !== 'owner') throw new Error('Supervisor owner identity required');
  return scope(owner);
}

function targetKey(caller: Caller, runId: string): RunKey {
  if (caller.kind !== 'owner' && (caller.kind !== 'child' || caller.runId !== runId || caller.rootRunId === runId)) {
    throw new Error('Supervisor run not found in caller scope');
  }
  return [...scope(caller), bounded(runId, 'run ID', 256)];
}

function rootRun(owner: SupervisorOwner, spec: string) {
  const { conversationId, projectId, rootRunId } = owner;
  const settings: RootSettings = JSON.parse(spec);
  return { ...settings, conversationId, projectId, rootRunId, runId: rootRunId, parentRunId: null, depth: 0 as const };
}

function childRun(key: RunKey, row: RunRow): SupervisorChildRun {
  const [conversationId, projectId, rootRunId, runId] = key;
  if (row.status === 'root' || row.parent_id === null || row.request_id === null) throw new Error('Supervisor child run required');
  const spec: Omit<SupervisorAllocation, 'requestId'> = JSON.parse(row.spec);
  return { ...spec, runId, rootRunId, parentRunId: row.parent_id, depth: 1, conversationId, projectId: projectId || null,
    requestId: row.request_id, status: row.status, ...(row.settlement === null ? {} : { settlement: JSON.parse(row.settlement) }) };
}

function allocationSpec(input: SupervisorAllocation): Omit<SupervisorAllocation, 'requestId'> {
  if (!Array.isArray(input.allowedPaths) || input.allowedPaths.length > 128) throw new Error('Invalid supervisor allowed paths');
  const allowedPaths = [...new Set(Array.from(input.allowedPaths, path => bounded(path, 'allowed path', 4096)))].sort();
  return {
    task: bounded(input.task, 'task', 16384),
    context: input.context === undefined || input.context === '' ? undefined : bounded(input.context, 'context', 16384, true),
    baseline: bounded(input.baseline, 'baseline', 1024).trim(),
    model: bounded(input.model, 'model', SUPERVISOR_TRANSCRIPT_LIMITS.labelBytes).trim(),
    tier: bounded(input.tier, 'tier', 256).trim(),
    role: bounded(input.role, 'role', 256).trim(),
    reservedTokens: units(input.reservedTokens, 'reserved tokens'),
    reservedCostMicros: input.reservedCostMicros === undefined ? undefined : units(input.reservedCostMicros, 'reserved cost'),
    allowedPaths,
    verifyRunId: input.verifyRunId === undefined ? undefined : bounded(input.verifyRunId, 'verification target', 80),
    verificationFingerprint: input.verificationFingerprint === undefined ? undefined : bounded(input.verificationFingerprint, 'verification fingerprint', 64),
  };
}

/** A synchronous ledger on the same SQLite connection as ChatStore. */
export function supervisorLedger(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervisor_runs (
      conversation_id TEXT NOT NULL, project_id TEXT NOT NULL, root_id TEXT NOT NULL, run_id TEXT NOT NULL,
      parent_id TEXT, request_id TEXT, spec TEXT NOT NULL, status TEXT NOT NULL, settlement TEXT,
      PRIMARY KEY(conversation_id, project_id, root_id, run_id),
      UNIQUE(conversation_id, project_id, root_id, request_id),
      FOREIGN KEY(conversation_id, project_id, root_id, parent_id)
        REFERENCES supervisor_runs(conversation_id, project_id, root_id, run_id),
      CHECK ((run_id = root_id AND parent_id IS NULL AND request_id IS NULL AND status = 'root') OR
             (run_id <> root_id AND parent_id IS NOT NULL AND parent_id = root_id AND request_id IS NOT NULL
              AND status IN ('allocated', 'running', 'interrupted', 'settled'))),
      CHECK ((status = 'settled') = (settlement IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS supervisor_chunks (
      conversation_id TEXT NOT NULL, project_id TEXT NOT NULL, root_id TEXT NOT NULL, run_id TEXT NOT NULL,
      sequence INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('message', 'lifecycle')),
      sender TEXT NOT NULL, model TEXT, body TEXT NOT NULL, at TEXT NOT NULL,
      PRIMARY KEY(conversation_id, project_id, root_id, run_id, sequence),
      FOREIGN KEY(conversation_id, project_id, root_id, run_id)
        REFERENCES supervisor_runs(conversation_id, project_id, root_id, run_id)
    );
  `);

  const inScope = 'conversation_id = ? AND project_id = ? AND root_id = ?';
  const exact = `${inScope} AND run_id = ?`;
  const find = db.prepare(`SELECT * FROM supervisor_runs WHERE ${exact}`);
  const byRequest = db.prepare(`SELECT * FROM supervisor_runs WHERE ${inScope} AND request_id = ?`);
  const children = db.prepare(`SELECT * FROM supervisor_runs WHERE ${inScope} AND parent_id = ? ORDER BY rowid`);
  const writers = db.prepare(`SELECT spec FROM supervisor_runs WHERE project_id = ?
    AND status IN ('allocated', 'running') AND json_extract(spec, '$.role') = 'writer'`);
  const abandoned = db.prepare("SELECT conversation_id, project_id, root_id, run_id FROM supervisor_runs WHERE status = 'running'");
  const insert = db.prepare('INSERT INTO supervisor_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)');
  const update = db.prepare(`UPDATE supervisor_runs SET status = ?, settlement = ? WHERE ${exact}`);
  const nextSequence = db.prepare(`SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM supervisor_chunks WHERE ${exact}`);
  const insertChunk = db.prepare('INSERT INTO supervisor_chunks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const readChunks = db.prepare(`SELECT sequence, kind, sender, model, body, at FROM supervisor_chunks
    WHERE ${exact} AND sequence > ? ORDER BY sequence`);
  const pruneMessages = db.prepare(`DELETE FROM supervisor_chunks WHERE ${exact} AND kind = 'message'
    AND sequence < (SELECT sequence FROM supervisor_chunks WHERE ${exact} AND kind = 'message'
      ORDER BY sequence DESC LIMIT 1 OFFSET ?)`);

  function transaction<T>(fn: () => T): T {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT supervisor_ledger_write' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec(nested ? 'RELEASE supervisor_ledger_write' : 'COMMIT');
      return result;
    } catch (error) {
      db.exec(nested ? 'ROLLBACK TO supervisor_ledger_write; RELEASE supervisor_ledger_write' : 'ROLLBACK');
      throw error;
    }
  }

  function get(key: RunKey): RunRow {
    const row = find.get(...key) as RunRow | undefined;
    if (!row) throw new Error('Supervisor run not found in caller scope');
    return row;
  }

  function append(key: RunKey, kind: SupervisorChunk['kind'], message: SupervisorMessage): SupervisorChunk {
    const sequence = nextSequence.get(...key)!.next as number;
    const chunk = { ...message, sequence, kind, at: new Date().toISOString() };
    insertChunk.run(...key, sequence, kind, chunk.sender, chunk.model ?? null, chunk.body, chunk.at);
    if (kind === 'message') pruneMessages.run(...key, ...key, SUPERVISOR_TRANSCRIPT_LIMITS.messages - 1);
    return chunk;
  }

  function receipt(key: RunKey, body: string) {
    append(key, 'lifecycle', { sender: 'supervisor', body });
  }
  return {
    openRoot(owner: SupervisorOwner, budget: SupervisorRootBudget) {
      const key: RunKey = [...ownerScope(owner), owner.rootRunId];
      const maxChildren = budget.maxChildren === undefined ? 4 : budget.maxChildren;
      if (!Number.isInteger(maxChildren) || maxChildren < 3 || maxChildren > 5) throw new Error('Invalid supervisor child limit (3–5)');
      const settings: RootSettings = { maxChildren, tokenBudget: units(budget.tokenBudget, 'token budget'),
        costBudgetMicros: budget.costBudgetMicros === undefined ? undefined : units(budget.costBudgetMicros, 'cost budget') };
      const spec = JSON.stringify(settings);
      return transaction(() => {
        const prior = find.get(...key);
        if (prior && prior.spec !== spec) throw new Error('Supervisor root replay mismatch');
        if (!prior) {
          insert.run(...key, null, null, spec, 'root');
          receipt(key, 'root_opened');
        }
        return rootRun(owner, spec);
      });
    },

    getRoot(owner: SupervisorOwner) {
      return rootRun(owner, get([...ownerScope(owner), owner.rootRunId]).spec);
    },

    findRequest(owner: SupervisorOwner, requestId: string): SupervisorChildRun | undefined {
      const boundary = ownerScope(owner);
      const row = byRequest.get(...boundary, bounded(requestId, 'request ID', 256)) as RunRow | undefined;
      return row ? childRun([...boundary, row.run_id], row) : undefined;
    },

    allocate(owner: SupervisorOwner, input: SupervisorAllocation, budget?: SupervisorRootBudget): { run: SupervisorChildRun; replayed: boolean } {
      const boundary = ownerScope(owner);
      const requestId = bounded(input.requestId, 'request ID', 256);
      const spec = allocationSpec(input);
      const serialized = JSON.stringify(spec);
      return transaction(() => {
        const root: RootSettings = JSON.parse(get([...boundary, owner.rootRunId]).spec);
        const settings = budget ?? root;
        const prior = byRequest.get(...boundary, requestId) as RunRow | undefined;
        if (prior) {
          if (prior.spec !== serialized) throw new Error('Supervisor allocation replay mismatch');
          return { run: childRun([...boundary, prior.run_id], prior), replayed: true };
        }
        const existing = children.all(...boundary, owner.rootRunId) as RunRow[];
        if (existing.filter(row => row.status !== 'settled').length >= (settings.maxChildren ?? 4)) throw new Error('Supervisor child slot limit reached');
        if (spec.role === 'writer' && spec.allowedPaths.length) {
          for (const row of writers.all(boundary[1])) {
            const active = JSON.parse(String(row.spec)) as SupervisorAllocation;
            if (active.allowedPaths.some(path => spec.allowedPaths.some(claim => isInsidePath(path, claim) || isInsidePath(claim, path)))) {
              throw new Error('Supervisor writer lease overlaps an active run');
            }
          }
        }
        let tokens = BigInt(spec.reservedTokens);
        let cost = BigInt(spec.reservedCostMicros ?? 0);
        for (const row of existing) {
          const run = childRun([...boundary, row.run_id], row);
          tokens += BigInt(run.settlement?.actualTokens ?? run.reservedTokens);
          const usedCost = run.settlement?.actualCostMicros ?? run.reservedCostMicros;
          if (settings.costBudgetMicros !== undefined && usedCost === undefined) throw new Error('Supervisor historical cost is unknown');
          cost += BigInt(usedCost ?? 0);
        }
        if (tokens > BigInt(settings.tokenBudget)) throw new Error('Supervisor token budget exceeded');
        if (settings.costBudgetMicros !== undefined) {
          if (spec.reservedCostMicros === undefined) throw new Error('Supervisor cost reservation required');
          if (cost > BigInt(settings.costBudgetMicros)) throw new Error('Supervisor cost budget exceeded');
        }
        const key: RunKey = [...boundary, randomUUID()];
        insert.run(...key, owner.rootRunId, requestId, serialized, 'allocated');
        receipt(key, 'allocated');
        return { run: childRun(key, get(key)), replayed: false };
      });
    },

    listChildren(owner: SupervisorOwner): SupervisorChildRun[] {
      const boundary = ownerScope(owner);
      get([...boundary, owner.rootRunId]);
      return (children.all(...boundary, owner.rootRunId) as RunRow[]).map(row => childRun([...boundary, row.run_id], row));
    },

    /** Dispatch only after a true claim commits. A claimed run cannot claim again. */
    claim(child: SupervisorChildIdentity): boolean {
      if (child.kind !== 'child') throw new Error('Supervisor child identity required');
      const key = targetKey(child, child.runId);
      return transaction(() => {
        if (get(key).status !== 'allocated') return false;
        update.run('running', null, ...key);
        receipt(key, 'running');
        return true;
      });
    },

    /** The exclusive runtime owner calls this before admitting any new work. */
    recoverAbandonedRuns(): number {
      return transaction(() => {
        const rows = abandoned.all() as Array<{ conversation_id: string; project_id: string; root_id: string; run_id: string }>;
        for (const row of rows) {
          const key: RunKey = [row.conversation_id, row.project_id, row.root_id, row.run_id];
          update.run('interrupted', null, ...key);
          receipt(key, 'interrupted');
        }
        return rows.length;
      });
    },

    /** Call once the coordinator determines that a running dispatch was abandoned. */
    interrupt(owner: SupervisorOwner, runId: string): SupervisorChildRun {
      const key: RunKey = [...ownerScope(owner), bounded(runId, 'run ID', 256)];
      return transaction(() => {
        const run = childRun(key, get(key));
        if (run.status === 'interrupted') return run;
        if (run.status !== 'running') throw new Error('Only a running supervisor child can be interrupted');
        update.run('interrupted', null, ...key);
        receipt(key, 'interrupted');
        return childRun(key, get(key));
      });
    },

    settle(caller: Caller, runId: string, input: SupervisorSettlement): SupervisorChildRun {
      const key = targetKey(caller, runId);
      if (!['succeeded', 'failed', 'cancelled'].includes(input.outcome)) throw new Error('Invalid supervisor settlement outcome');
      const settlement: SupervisorSettlement = { outcome: input.outcome, actualTokens: units(input.actualTokens, 'actual tokens'),
        actualCostMicros: input.actualCostMicros === undefined ? undefined : units(input.actualCostMicros, 'actual cost'),
        result: bounded(input.result, 'result', SUPERVISOR_TRANSCRIPT_LIMITS.bodyBytes, true) };
      const serialized = JSON.stringify(settlement);
      return transaction(() => {
        const row = get(key);
        const run = childRun(key, row);
        if (run.status === 'settled') {
          if (row.settlement !== serialized) throw new Error('Supervisor settlement replay mismatch');
          return run;
        }
        if (run.status === 'allocated' && (settlement.outcome !== 'cancelled' || settlement.actualTokens !== 0 || settlement.actualCostMicros !== 0)) {
          throw new Error('An unclaimed supervisor child may only be cancelled with zero usage and cost');
        }
        update.run('settled', serialized, ...key);
        receipt(key, `settled:${settlement.outcome}`);
        return childRun(key, get(key));
      });
    },

    appendMessage(caller: Caller, runId: string, message: SupervisorMessage): SupervisorChunk {
      const key = targetKey(caller, runId);
      const { labelBytes, bodyBytes } = SUPERVISOR_TRANSCRIPT_LIMITS;
      const payload: SupervisorMessage = { sender: bounded(message.sender, 'sender', labelBytes),
        body: bounded(message.body, 'message body', bodyBytes, true) };
      if (message.model !== undefined) payload.model = bounded(message.model, 'model', labelBytes);
      return transaction(() => {
        get(key);
        return append(key, 'message', payload);
      });
    },

    appendReceipt(caller: Caller, runId: string, message: Pick<SupervisorMessage, 'sender' | 'body'>): SupervisorChunk {
      const key = targetKey(caller, runId);
      return transaction(() => {
        get(key);
        return append(key, 'lifecycle', { sender: bounded(message.sender, 'sender', SUPERVISOR_TRANSCRIPT_LIMITS.labelBytes),
          body: bounded(message.body, 'receipt body', SUPERVISOR_TRANSCRIPT_LIMITS.bodyBytes) });
      });
    },

    readTranscript(caller: Caller, runId: string, afterSequence = 0): SupervisorChunk[] {
      const key = targetKey(caller, runId);
      get(key);
      return readChunks.all(...key, units(afterSequence, 'transcript cursor')).map(row => {
        const { model, ...chunk } = row as Omit<SupervisorChunk, 'model'> & { model: string | null };
        return model === null ? chunk : { ...chunk, model };
      });
    },
  };
}
