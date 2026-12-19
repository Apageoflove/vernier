/** Trusted host service: typed check issuance, observed execution, and scope-bound evidence reads. */
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { projectStore, type Project } from './projects.ts';
import { captureWorkItemCheckImage, captureWorkItemCheckSnapshot, type WorkItemCheckSnapshotInput } from './work-item-check-snapshot.ts';
import { createWorkItemCheckRuns, type WorkItemCheckObservation, type WorkItemCheckRunRecord,
  type WorkItemCheckScope, type WorkItemCheckSnapshot } from './work-item-check-runs.ts';
import { createWorkItems, type ReadWorkItemCheckRun } from './work-items.ts';

/** Host-selected execution plan: only the argument vector, never caller-supplied receipts. */
export type WorkItemCheckPlan = { argv: readonly string[] };
export type WorkItemCheckListEntry = {
  runId: string; taskId: string; checkTaskId: string; itemRevision: number;
  finishedAt: string | null; status: 'passed' | 'failed' | 'expired' | 'uncertified';
};
export type ListWorkItemCheckRuns = (scope: { projectId: string; itemId: string }) => WorkItemCheckListEntry[];
/** Trusted adapter port: observes execution against a disposable image supplied by the host. */
export type WorkItemChecker = (request: {
  scope: Readonly<WorkItemCheckScope>; imageRoot: string; argv: readonly string[];
}) => Promise<{ exitCode: number | null; observation: WorkItemCheckObservation }>;
type Options = {
  db: DatabaseSync;
  canAccessProject(project: Project): boolean;
  runtimeRoot: string;
  protectionFiles: readonly string[];
  outputDirectories: readonly string[];
  environment: WorkItemCheckSnapshotInput['environment'];
  projectPolicy?: (projectRoot: string) => Pick<WorkItemCheckSnapshotInput, 'protectionFiles' | 'outputDirectories'> | null;
  limits?: WorkItemCheckSnapshotInput['limits'];
  checker?: WorkItemChecker;
  maxListedRuns?: number;
};

const shellExecutables = /^(?:cmd|powershell|pwsh|bash|sh|zsh|fish|dash|ksh|csh|tcsh|wscript|cscript)(?:\.exe|\.cmd|\.bat)?$/i;
const listCeiling = 200;

/** Reject shell dispatch and empty vectors before anything is executed. */
function validateArgv(argv: readonly string[]): string[] {
  if (!Array.isArray(argv) || !argv.length || argv.some(part => typeof part !== 'string' || part.includes('\0')) ||
      !argv[0]!.trim()) {
    throw new Error('Invalid check argv');
  }
  const executable = argv[0]!.split(/[\\/]/).pop() ?? '';
  if (shellExecutables.test(executable) || /\.(?:bat|cmd|ps1)$/i.test(executable)) {
    throw new Error('Shell command dispatch is not a trusted check');
  }
  return [...argv];
}

/** Accept only well-formed observation claims from the trusted port. */
function validateObservation(observation: WorkItemCheckObservation): WorkItemCheckObservation {
  if (observation.kind === 'exit-code') return { kind: 'exit-code' };
  if (observation.kind === 'node-test' && Number.isSafeInteger(observation.passed) && observation.passed >= 0 &&
      Number.isSafeInteger(observation.failed) && observation.failed >= 0) {
    return { kind: 'node-test', passed: observation.passed, failed: observation.failed };
  }
  throw new Error('Invalid check observation');
}

/** Open the trusted issuance service on the same chat database used by items and runs. */
export function createWorkItemCheckService(options: Options) {
  const { db, canAccessProject } = options;
  const projects = projectStore(db);
  const items = createWorkItems({ db, canAccessProject });
  const checker = options.checker;
  const maxListedRuns = Math.min(Math.max(1, options.maxListedRuns ?? 50), listCeiling);
  // One fingerprint per synchronous read burst keeps a detail projection from re-walking the project per run;
  // the cache never survives an await, so issuance and final capture always observe fresh state.
  const snapshotCache = new Map<string, WorkItemCheckSnapshot | null>();
  let cacheArmed = false;

  /** Use one host policy for the live fingerprint and the private execution image. */
  function snapshotInput(projectRoot: string): WorkItemCheckSnapshotInput {
    const scoped = options.projectPolicy?.(projectRoot);
    return { projectRoot, runtimeRoot: options.runtimeRoot, protectionFiles: options.protectionFiles,
      outputDirectories: options.outputDirectories, ...scoped, environment: options.environment, limits: options.limits };
  }

  /** Re-resolve the registered local project identity on every snapshot read; never trust caller paths. */
  function readSnapshot(scope: Readonly<WorkItemCheckScope>) {
    const project = projects.get(scope.projectId);
    if (!project || canAccessProject(project) !== true) return null;
    if (cacheArmed && snapshotCache.has(scope.projectId)) return snapshotCache.get(scope.projectId) ?? null;
    let snapshot: WorkItemCheckSnapshot | null = null;
    try {
      const physical = fs.realpathSync.native(project.path);
      snapshot = captureWorkItemCheckSnapshot(snapshotInput(physical));
    } catch {
      snapshot = null;
    }
    if (cacheArmed) snapshotCache.set(scope.projectId, snapshot);
    return snapshot;
  }

  const runs = createWorkItemCheckRuns({ db, readSnapshot });
  const itemRuns = db.prepare(`SELECT run_id FROM work_item_check_runs
    WHERE json_extract(scope_json, '$.projectId') = ? AND json_extract(scope_json, '$.itemId') = ?
    ORDER BY started_at DESC, rowid DESC LIMIT ?`);

  /** Require the current open, unarchived item at the exact revision with the declared check link. */
  function requireIssuable(scope: WorkItemCheckScope): void {
    const detail = items.get({ projectId: scope.projectId, itemId: scope.itemId });
    if (!detail) throw new Error('Work item check scope is not in the current project scope');
    if (detail.status !== 'open' || detail.archivedAt !== null) {
      throw new Error('Work item is closed or archived; check issuance is refused');
    }
    if (detail.revision !== scope.itemRevision) {
      throw new Error('Work item check revision does not match the current revision');
    }
    const task = detail.tasks.find(entry => entry.id === scope.taskId);
    const check = detail.tasks.find(entry => entry.id === scope.checkTaskId);
    if (!task || task.kind !== 'task' || !check || check.kind !== 'check' || check.taskId !== scope.taskId) {
      throw new Error('Work item check link does not bind the declared original task');
    }
  }

  return {
    /** Issue, execute through the trusted port, and seal one run; only observed passes become evidence. */
    async runCheck(scope: WorkItemCheckScope, plan: WorkItemCheckPlan): Promise<WorkItemCheckRunRecord> {
      // Fail closed before any snapshot read, database write, or execution when no trusted port is assembled.
      if (!checker) throw new Error('Trusted checker port is not assembled; check issuance is refused');
      requireIssuable(scope);
      const argv = Object.freeze(validateArgv(plan.argv));
      const project = projects.get(scope.projectId);
      if (!project || canAccessProject(project) !== true) {
        throw new Error('Work item check scope is not in the current project scope');
      }
      let projectRoot: string;
      try {
        projectRoot = fs.realpathSync.native(project.path);
      } catch {
        throw new Error('Project directory is unavailable; check issuance is refused');
      }
      const started = runs.begin(scope);
      let exitCode: number | null = null;
      let observed: WorkItemCheckObservation = { kind: 'exit-code' };
      try {
        const image = captureWorkItemCheckImage(snapshotInput(projectRoot));
        try {
          const expected = started.startedSnapshot;
          if (image.snapshot.sourceDigest !== expected.sourceDigest ||
            image.snapshot.protectionDigest !== expected.protectionDigest ||
            image.snapshot.environmentDigest !== expected.environmentDigest) {
            throw new Error('Check image fingerprint does not match the issued run');
          }
          const result = await checker({ scope: Object.freeze({ ...started.scope }), imageRoot: image.root, argv });
          exitCode = result.exitCode;
          observed = validateObservation(result.observation);
        } finally {
          image.dispose();
        }
      } catch {
        exitCode = null;
        observed = { kind: 'exit-code' };
      }
      // The item may have been revised, closed, or archived while the trusted checker was running.
      let drifted = false;
      try {
        requireIssuable(scope);
      } catch {
        drifted = true;
      }
      const execution = { argv, exitCode };
      // A scope that stopped being current during execution can never certify; the raw exit stays auditable.
      const observation = drifted ? { kind: 'exit-code' as const } : observed;
      return runs.finish({ runId: started.runId, scope: started.scope, execution, observation });
    },

    /** Durable audit view, including failed and expired runs. */
    getRun: runs.getRun,

    /** Evidence resolves only passed runs whose fingerprints still match the current snapshot. */
    readCheckRun: runs.readCheckRun as ReadWorkItemCheckRun,

    /** List bounded final runs for one authorized item, re-verifying passed fingerprints right now. */
    listCheckRuns({ projectId, itemId }: { projectId: string; itemId: string }): WorkItemCheckListEntry[] {
      const project = projects.get(projectId);
      if (!project || canAccessProject(project) !== true) return [];
      if (!items.get({ projectId, itemId })) return [];
      const entries: WorkItemCheckListEntry[] = [];
      cacheArmed = true;
      snapshotCache.clear();
      try {
        for (const row of itemRuns.all(projectId, itemId, maxListedRuns)) {
          const run = runs.getRun(String((row as Record<string, unknown>).run_id));
          if (!run || run.status === 'pending' || !run.finishedAt) continue;
          const status = run.status === 'passed' && !runs.readCheckRun(run.runId) ? 'expired' : run.status;
          entries.push({ runId: run.runId, taskId: run.scope.taskId, checkTaskId: run.scope.checkTaskId,
            itemRevision: run.scope.itemRevision, finishedAt: run.finishedAt, status });
        }
      } finally {
        cacheArmed = false;
        snapshotCache.clear();
      }
      return entries;
    },
  };
}
