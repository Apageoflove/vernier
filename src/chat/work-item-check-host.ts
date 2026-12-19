/** Assemble host-owned work item verification from explicitly configured native runners. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { projectStore, type Project } from './projects.ts';
import type { ChatStore } from './types.ts';
import { createWorkItems } from './work-items.ts';
import { createWorkItemCheckService } from './work-item-check-service.ts';
import { createWorkItemNodeChecker, workItemNodePlan } from './work-item-check-node.ts';
import { loadWorkItemCheckPolicy } from './work-item-check-policy.ts';
import type { WorkItemCheckRunRecord, WorkItemCheckScope } from './work-item-check-runs.ts';

/** Bind a toolchain binary to the evidence without making it available to project code. */
function fileFingerprint(path: string): string {
  if (!isAbsolute(path)) throw new Error('The host checker executable path must be absolute');
  const resolved = fs.realpathSync.native(path);
  const info = fs.statSync(resolved);
  if (!info.isFile() || info.size < 1 || info.size > 256 * 1024 * 1024) {
    throw new Error('Invalid host checker executable');
  }
  return createHash('sha256').update(fs.readFileSync(resolved)).digest('hex');
}

/** The public HTTP handler can request only configured check task IDs for a registered project. */
export function assembleWorkItemChecks(runtime: string, store: ChatStore, canAccessProject: (project: Project) => boolean,
  env: NodeJS.ProcessEnv = process.env) {
  const policy = loadWorkItemCheckPolicy(runtime);
  const executor = process.platform === 'win32' ? env.HARNESS_WINDOWS_MXC_EXE?.trim() : undefined;
  const executable = env.HARNESS_WORK_ITEM_CHECK_NODE?.trim() || (process.versions.electron ? '' : process.execPath);
  const native = policy && executor && executable && /^node(?:\.exe)?$/i.test(basename(executable))
    ? { executor, executable, digest: createHash('sha256').update(policy.digest)
      .update(fileFingerprint(executor)).update(fileFingerprint(executable)).digest('hex') }
    : null;
  const service = createWorkItemCheckService({
    db: store.db, canAccessProject, runtimeRoot: runtime,
    protectionFiles: [], outputDirectories: [], projectPolicy: root => policy?.forProject(root) ?? null,
    environment: { platform: process.platform, arch: process.arch, nodeVersion: process.versions.node,
      ...(native ? { toolchainDigest: native.digest } : {}) },
    ...(native ? { checker: createWorkItemNodeChecker({ ...native, runtimeRoot: runtime }) } : {}),
  });
  const ports = { readCheckRun: service.readCheckRun, listCheckRuns: service.listCheckRuns };
  if (!native || !policy) return ports;
  const projects = projectStore(store.db);
  const items = createWorkItems({ db: store.db, canAccessProject });
  const inFlight = new Map<string, Promise<WorkItemCheckRunRecord>>();

  /** Map only a current approved check with an exact host-allowlisted test path. */
  function configured(projectId: string, itemId: string) {
    const project = projects.get(projectId);
    if (!project || !canAccessProject(project)) return [];
    const tests = policy?.forProject(project.path)?.tests;
    if (!tests) return [];
    const item = items.get({ projectId, itemId });
    if (!item || item.status !== 'open' || item.archivedAt !== null) return [];
    return item.tasks.filter(task => task.kind === 'check' && tests.has(task.originalText));
  }

  return {
    ...ports,
    configuredChecks: (projectId: string, itemId: string) => configured(projectId, itemId).map(check => check.id),
    async runCheck(scope: WorkItemCheckScope) {
      const task = configured(scope.projectId, scope.itemId).find(entry => entry.id === scope.checkTaskId);
      if (!task) throw new Error('This work item test is not configured on the host');
      const key = JSON.stringify([scope.projectId, scope.itemId, scope.taskId, scope.checkTaskId, scope.itemRevision]);
      const pending = inFlight.get(key);
      if (pending) return pending;
      const run = service.runCheck(scope, workItemNodePlan(task.originalText, native.executable));
      inFlight.set(key, run);
      try { return await run; } finally { inFlight.delete(key); }
    },
  };
}
