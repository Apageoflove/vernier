/** Record host-owned verification runs and resolve evidence against the current workspace snapshot. */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkItemCheckRun } from './work-items.ts';

export type WorkItemCheckScope = Pick<WorkItemCheckRun, 'projectId' | 'itemId' | 'taskId' | 'checkTaskId' | 'itemRevision'>;
export type WorkItemCheckSnapshot = {
  sourceDigest: string;
  protectionDigest: string;
  environmentDigest: string;
};
export type WorkItemCheckExecution = { argv: readonly string[]; exitCode: number | null };
export type WorkItemCheckRunRecord = {
  runId: string;
  scope: WorkItemCheckScope;
  status: 'pending' | 'passed' | 'failed' | 'expired' | 'uncertified';
  startedAt: string;
  startedSnapshot: WorkItemCheckSnapshot;
  finishedAt: string | null;
  finishedSnapshot: WorkItemCheckSnapshot | null;
  execution: WorkItemCheckExecution | null;
  observation?: WorkItemCheckObservation;
};
/** Runner-observed test evidence; a bare exit code can never certify a pass. */
export type WorkItemCheckObservation =
  | { kind: 'node-test'; passed: number; failed: number }
  | { kind: 'exit-code' };
type ReadSnapshot = (scope: Readonly<WorkItemCheckScope>) => WorkItemCheckSnapshot | null;
type RunRow = Record<string, unknown>;

/** Accept only the item identifiers and approved revision that the host resolved. */
function normalizeScope({ projectId, itemId, taskId, checkTaskId, itemRevision }: WorkItemCheckScope): WorkItemCheckScope {
  if (![projectId, itemId, taskId, checkTaskId].every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) ||
      !Number.isSafeInteger(itemRevision) || itemRevision <= 0) {
    throw new Error('Invalid work item check scope');
  }
  return { projectId, itemId, taskId, checkTaskId, itemRevision };
}

/** Copy the actual argument vector, preserving boundaries without creating a shell command. */
function normalizeExecution(execution: WorkItemCheckExecution | null): WorkItemCheckExecution | null {
  if (execution === null) return null;
  if (!Array.isArray(execution.argv)) throw new Error('Invalid work item check execution argv');
  const argv = Array.from(execution.argv);
  const { exitCode } = execution;
  if (!argv.length || argv.some(part => typeof part !== 'string' || part.includes('\0')) || !argv[0].trim() ||
      (exitCode !== null && !Number.isSafeInteger(exitCode))) {
    throw new Error('Invalid work item check execution');
  }
  return { argv, exitCode };
}

/** Capture only the expected digest fields, with absent or unreadable snapshots failing closed. */
function capture(readSnapshot: ReadSnapshot, scope: WorkItemCheckScope): WorkItemCheckSnapshot | null {
  try {
    const snapshot = readSnapshot(Object.freeze({ ...scope }));
    if (!snapshot) return null;
    const { sourceDigest, protectionDigest, environmentDigest } = snapshot;
    if (![sourceDigest, protectionDigest, environmentDigest]
      .every(digest => typeof digest === 'string' && digest.trim().length > 0 && !digest.includes('\0'))) return null;
    return { sourceDigest, protectionDigest, environmentDigest };
  } catch {
    return null;
  }
}

/** Check all three independently captured digests. */
function matches(snapshot: WorkItemCheckSnapshot | null, expected: WorkItemCheckSnapshot): boolean {
  return !!snapshot && snapshot.sourceDigest === expected.sourceDigest &&
    snapshot.protectionDigest === expected.protectionDigest && snapshot.environmentDigest === expected.environmentDigest;
}

/** Read the durable observation without refreshing or rewriting any stored values. */
function toRecord(row: RunRow): WorkItemCheckRunRecord {
  const status = row.status;
  if (status !== 'pending' && status !== 'passed' && status !== 'failed' && status !== 'expired' && status !== 'uncertified') {
    throw new Error('Invalid stored work item check run status');
  }
  return {
    runId: String(row.run_id), status,
    scope: JSON.parse(String(row.scope_json)),
    startedAt: String(row.started_at),
    startedSnapshot: JSON.parse(String(row.started_snapshot_json)),
    finishedAt: typeof row.finished_at === 'string' ? row.finished_at : null,
    finishedSnapshot: typeof row.finished_snapshot_json === 'string' ? JSON.parse(row.finished_snapshot_json) : null,
    execution: typeof row.execution_json === 'string' ? JSON.parse(row.execution_json) : null,
    ...(typeof row.observation_json === 'string' ? { observation: JSON.parse(row.observation_json) } : {}),
  };
}

/** Create a host-internal check-run store on the same database used for work item acceptance. */
export function createWorkItemCheckRuns({ db, readSnapshot }: { db: DatabaseSync; readSnapshot: ReadSnapshot }) {
  db.exec(`CREATE TABLE IF NOT EXISTS work_item_check_runs (
    run_id TEXT PRIMARY KEY NOT NULL, scope_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','passed','failed','expired','uncertified')),
    started_at TEXT NOT NULL, started_snapshot_json TEXT NOT NULL,
    finished_at TEXT, finished_snapshot_json TEXT, execution_json TEXT,
    CHECK((status = 'pending') = (finished_at IS NULL)),
    CHECK(status <> 'passed' OR (finished_snapshot_json IS NOT NULL AND execution_json IS NOT NULL))
  )`);
  // Additive migration keeps existing rows and their sealed statuses untouched.
  const columns = db.prepare(`SELECT name FROM pragma_table_info('work_item_check_runs')`).all()
    .map(row => String((row as Record<string, unknown>).name));
  if (!columns.includes('observation_json')) {
    db.exec(`ALTER TABLE work_item_check_runs ADD COLUMN observation_json TEXT`);
  }
  const tableSql = String((db.prepare(`SELECT sql FROM sqlite_master WHERE name='work_item_check_runs'`).get() as Record<string, unknown>).sql);
  if (!tableSql.includes('uncertified')) {
    // SQLite cannot alter a CHECK in place; rebuild inside one transaction, copying every stored byte.
    // Roll back on any failure so no half-migrated schema or orphaned temp table is left behind.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE work_item_check_runs_migrated (
        run_id TEXT PRIMARY KEY NOT NULL, scope_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','passed','failed','expired','uncertified')),
        started_at TEXT NOT NULL, started_snapshot_json TEXT NOT NULL,
        finished_at TEXT, finished_snapshot_json TEXT, execution_json TEXT, observation_json TEXT,
        CHECK((status = 'pending') = (finished_at IS NULL)),
        CHECK(status <> 'passed' OR (finished_snapshot_json IS NOT NULL AND execution_json IS NOT NULL))
      )`);
      db.exec(`INSERT INTO work_item_check_runs_migrated SELECT run_id, scope_json, status, started_at, started_snapshot_json,
        finished_at, finished_snapshot_json, execution_json, observation_json FROM work_item_check_runs`);
      db.exec(`DROP TABLE work_item_check_runs`);
      db.exec(`ALTER TABLE work_item_check_runs_migrated RENAME TO work_item_check_runs`);
      db.exec('COMMIT');
    } catch (migrationError) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw migrationError;
    }
  }
  const byId = db.prepare('SELECT * FROM work_item_check_runs WHERE run_id = ?');
  const insert = db.prepare(`INSERT INTO work_item_check_runs (run_id, scope_json, status, started_at, started_snapshot_json)
    VALUES (?, ?, 'pending', ?, ?)`);
  const finalize = db.prepare(`UPDATE work_item_check_runs SET status=?, finished_at=?, finished_snapshot_json=?, execution_json=?, observation_json=?
    WHERE run_id=? AND status='pending'`);

  /** Obtain the writer lock before observing snapshots and honor the caller's enclosing transaction. */
  function write<Result>(operation: () => Result): Result {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT work_item_check_run' : 'BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec(nested ? 'RELEASE work_item_check_run' : 'COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO work_item_check_run; RELEASE work_item_check_run' : 'ROLLBACK');
      throw error;
    }
  }

  return {
    /** Issue a distinct run ID after capturing the host snapshot before execution. */
    begin(input: WorkItemCheckScope): WorkItemCheckRunRecord {
      const scope = normalizeScope(input);
      return write(() => {
        const startedSnapshot = capture(readSnapshot, scope);
        if (!startedSnapshot) throw new Error('Host check start snapshot is unavailable');
        const runId = randomUUID();
        const startedAt = new Date().toISOString();
        insert.run(runId, JSON.stringify(scope), startedAt, JSON.stringify(startedSnapshot));
        return { runId, scope, status: 'pending', startedAt, startedSnapshot,
          finishedAt: null, finishedSnapshot: null, execution: null };
      });
    },

    /** Seal once with host-observed execution, or replay the identical finalization without another observation. */
    finish(input: { runId: string; scope: WorkItemCheckScope; execution: WorkItemCheckExecution | null;
      observation?: WorkItemCheckObservation }): WorkItemCheckRunRecord {
      const scopeJson = JSON.stringify(normalizeScope(input.scope));
      const execution = normalizeExecution(input.execution);
      const executionJson = execution && JSON.stringify(execution);
      const observation = input.observation;
      if (!(observation !== undefined && (observation.kind === 'exit-code' ||
          (observation.kind === 'node-test' && Number.isSafeInteger(observation.passed) && observation.passed >= 0 &&
            Number.isSafeInteger(observation.failed) && observation.failed >= 0)))) {
        throw new Error('Invalid work item check observation');
      }
      const observationJson = observation && JSON.stringify(observation);
      return write(() => {
        const row = byId.get(input.runId);
        if (!row) throw new Error('Work item check run not found');
        if (row.scope_json !== scopeJson) throw new Error('Work item check run scope mismatch');
        const run = toRecord(row);
        if (run.status !== 'pending') {
          if (row.execution_json !== executionJson ||
              (observationJson !== undefined && (row.observation_json ?? null) !== observationJson)) {
            throw new Error('Work item check run already finalized');
          }
          return run;
        }
        const finishedSnapshot = capture(readSnapshot, run.scope);
        const finishedAt = new Date().toISOString();
        // Certification always requires a zero exit plus a positive node-test observation;
        // a bare exit code or missing observation can never certify a pass.
        const certified = execution?.exitCode === 0 && observation !== undefined &&
          observation.kind === 'node-test' && observation.passed > 0 && observation.failed === 0;
        const status = execution?.exitCode !== 0 ? 'failed'
          : !matches(finishedSnapshot, run.startedSnapshot) ? 'expired'
          : certified ? 'passed' : 'uncertified';
        const saved = finalize.run(status, finishedAt, finishedSnapshot && JSON.stringify(finishedSnapshot),
          executionJson, observationJson ?? null, run.runId);
        if (saved.changes !== 1) throw new Error('Work item check run already finalized');
        return { ...run, execution, finishedAt, finishedSnapshot, status,
          ...(observation ? { observation } : {}) };
      });
    },

    /** Expose the immutable original observation for host audit, including failed and expired runs. */
    getRun(runId: string): WorkItemCheckRunRecord | null {
      const row = byId.get(runId);
      return row ? toRecord(row) : null;
    },

    /** Resolve only successful runs that still match the current host snapshot. */
    readCheckRun(runId: string): (WorkItemCheckRun & WorkItemCheckSnapshot) | null {
      const row = byId.get(runId);
      if (!row || row.status !== 'passed') return null;
      const run = toRecord(row);
      if (!run.execution || run.execution.exitCode !== 0 ||
          !run.observation || run.observation.kind !== 'node-test' || run.observation.passed <= 0 || run.observation.failed !== 0 ||
          !matches(run.finishedSnapshot, run.startedSnapshot) ||
          !matches(capture(readSnapshot, run.scope), run.startedSnapshot)) return null;
      return { ...run.scope, ...run.startedSnapshot, command: JSON.stringify(run.execution.argv), exitCode: 0 };
    },
  };
}
