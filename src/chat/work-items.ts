/** Persist scoped local work items, approved revisions, and host-recorded task acceptance in the chat database. */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { projectStore, type Project } from './projects.ts';
import { readSpecRequirement, visibleRequirementRows, type RequirementLink, type SpecEvidence } from './spec-evidence.ts';

type ProjectScope = { projectId: string };
type ItemScope = ProjectScope & { itemId: string };
type RevisionScope = ProjectScope & { requestId: string };
type TaskScope = ItemScope & { taskId: string };
type TaskWords = { id: string; originalText: string; doneWhen: string };
type OriginalTask = TaskWords & { kind: 'task'; requirementId?: string; requirementRevision?: number };
type TaskLink = RequirementLink & { taskId: string };
type CheckTask = TaskWords & { kind: 'check'; taskId: string };

export type WorkItemTaskInput = OriginalTask | CheckTask;
type AcceptanceState = SpecEvidence['acceptanceState'];
export type WorkItemTask = (OriginalTask & { accepted: boolean; acceptanceState: AcceptanceState; requirementOutdated?: true }) | CheckTask;
export type WorkItem = {
  id: string; projectId: string; title: string; revision: number; status: 'open' | 'closed';
  createdAt: string; updatedAt: string; archivedAt: string | null;
};
export type WorkItemDetail = WorkItem & { tasks: WorkItemTask[] };
export type WorkItemChange =
  | { kind: 'create'; title: string; tasks: readonly WorkItemTaskInput[] }
  | { kind: 'revise'; itemId: string; title?: string; addTasks?: readonly WorkItemTaskInput[]; linkRequirements?: readonly TaskLink[] }
  | { kind: 'close'; itemId: string }
  | { kind: 'archive'; itemId: string };
export type WorkItemProposal = RevisionScope & { expectedRevision: number; change: WorkItemChange };
type RevisionRecord = WorkItemProposal & { itemId: string; proposedAt: string };
export type AppliedWorkItemRevision = RevisionRecord & { status: 'applied'; appliedRevision: number; appliedAt: string };
export type WorkItemRevision = (RevisionRecord & { status: 'pending' }) | AppliedWorkItemRevision;
export type WorkItemCheckRun = TaskScope & {
  checkTaskId: string; itemRevision: number; command: string; exitCode: number | null;
  sourceDigest: string; protectionDigest: string;
};
/** Resolve one durable, host-owned run on the same SQLite snapshot, returning no record for unavailable runs. */
export type ReadWorkItemCheckRun = (runId: string) => WorkItemCheckRun | null | undefined;
export type WorkItemAcceptanceInput = TaskScope & { expectedRevision: number; runId: string };
type Receipt = TaskScope & Partial<RequirementLink> & { checkTaskId: string; revision: number; acceptedAt: string };
export type VerifiedWorkItemAcceptance = Receipt & {
  runId: string; command: string; exitCode: 0; sourceDigest: string; protectionDigest: string;
};
export type WorkItemAcceptance = VerifiedWorkItemAcceptance | (Receipt & { evidenceRef: string });

const errorStatus = {
  'invalid-input': 400,
  'project-out-of-scope': 403,
  'not-found': 404,
  'evidence-not-found': 404,
  'evidence-conflict': 409,
  'revision-conflict': 409,
  'request-conflict': 409,
  'task-conflict': 409,
  'item-inactive': 409,
  'unaccepted-tasks': 409,
} as const;
type ErrorCode = keyof typeof errorStatus;
type Row = Record<string, unknown>;

export class WorkItemError extends Error {
  override readonly name = 'WorkItemError';
  readonly code: ErrorCode;
  readonly status: (typeof errorStatus)[ErrorCode];
  readonly pendingTaskIds?: readonly string[];

  /** Keep state conflicts machine-readable and include actionable task IDs on a refused close. */
  constructor(code: ErrorCode, message: string, pendingTaskIds?: readonly string[]) {
    super(message);
    this.code = code;
    this.status = errorStatus[code];
    if (pendingTaskIds) this.pendingTaskIds = pendingTaskIds;
  }
}

/** Reject invalid input or state with the error expected by local callers. */
function requireWorkItem(condition: unknown, code: ErrorCode, message: string): asserts condition {
  if (!condition) throw new WorkItemError(code, message);
}

/** Require the identifier shape used by registered projects and durable requests. */
function identifier(value: unknown): string {
  requireWorkItem(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value),
    'invalid-input', '事项标识无效');
  return value;
}

/** Validate meaningful UTF-8 text and preserve the exact wording. */
function wording(value: unknown, label: string): string {
  requireWorkItem(hasWording(value), 'invalid-input', `${label}不能为空且必须是有效文本`);
  return value;
}

/** Check that evidence and task wording are nonblank, lossless UTF-8. */
function hasWording(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0') &&
    Buffer.from(value).toString('utf8') === value;
}

/** Validate the revision on which a proposal or acceptance was made. */
function revisionNumber(value: number): number {
  requireWorkItem(Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER,
    'invalid-input', '修订号无效');
  return value;
}

/** Read only the declared own fields of a request object. */
function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): Row {
  requireWorkItem(value !== null && typeof value === 'object' && !Array.isArray(value), 'invalid-input', '事项请求字段无效');
  const row: Row = Object.fromEntries(Object.entries(value));
  requireWorkItem(required.every(key => Object.hasOwn(row, key)) &&
    Object.keys(row).every(key => required.includes(key) || optional.includes(key)), 'invalid-input', '事项请求字段无效');
  return row;
}

/** Omitted versions refer only to the first wording, never a moving "latest" version. */
function parseLink(row: Row): RequirementLink {
  const revision = Object.hasOwn(row, 'requirementRevision') ? revisionNumber(row.requirementRevision as number) : 1;
  requireWorkItem(revision > 0, 'invalid-input', '需求修订号无效');
  return { requirementId: identifier(row.requirementId), requirementRevision: revision };
}

/** Parse task declarations without admitting acceptance claims in a proposal. */
function parseTasks(value: unknown): WorkItemTaskInput[] {
  requireWorkItem(Array.isArray(value) && value.length > 0, 'invalid-input', '任务列表不能为空');
  return Array.from(value, entry => {
    const row = fields(entry, ['kind', 'id', 'originalText', 'doneWhen'], ['taskId', 'requirementId', 'requirementRevision']);
    const words = { id: identifier(row.id), originalText: wording(row.originalText, '任务原话'), doneWhen: wording(row.doneWhen, '完成条件') };
    const linked = Object.hasOwn(row, 'requirementId') || Object.hasOwn(row, 'requirementRevision');
    if (row.kind === 'check' && !linked) return { ...words, kind: 'check', taskId: identifier(row.taskId) };
    requireWorkItem(row.kind === 'task' && !Object.hasOwn(row, 'taskId'), 'invalid-input', '原任务声明无效');
    return { ...words, kind: 'task', ...(linked ? parseLink(row) : {}) };
  });
}

/** Normalize proposal shape for exact replay comparisons and later application. */
function parseChange(value: unknown): WorkItemChange {
  const row = fields(value, ['kind'], ['itemId', 'title', 'tasks', 'addTasks', 'linkRequirements']);
  switch (row.kind) {
    case 'create': {
      fields(row, ['kind', 'title', 'tasks']);
      const tasks = parseTasks(row.tasks);
      requireWorkItem(tasks.some(task => task.kind === 'task'), 'invalid-input', '创建事项至少需要一项原任务');
      return { kind: 'create', title: wording(row.title, '事项标题'), tasks };
    }
    case 'revise': {
      fields(row, ['kind', 'itemId'], ['title', 'addTasks', 'linkRequirements']);
      const title = Object.hasOwn(row, 'title') ? wording(row.title, '事项标题') : undefined;
      const addTasks = Object.hasOwn(row, 'addTasks') ? parseTasks(row.addTasks) : undefined;
      let linkRequirements: TaskLink[] | undefined;
      if (Object.hasOwn(row, 'linkRequirements')) {
        requireWorkItem(Array.isArray(row.linkRequirements) && row.linkRequirements.length, 'invalid-input', '需求关联不能为空');
        linkRequirements = Array.from(row.linkRequirements, entry => {
          const link = fields(entry, ['taskId', 'requirementId', 'requirementRevision']);
          return { taskId: identifier(link.taskId), ...parseLink(link) };
        });
      }
      requireWorkItem(title !== undefined || addTasks || linkRequirements, 'invalid-input', '修订内容不能为空');
      return { kind: 'revise', itemId: identifier(row.itemId),
        ...(title !== undefined ? { title } : {}), ...(addTasks ? { addTasks } : {}),
        ...(linkRequirements ? { linkRequirements } : {}) };
    }
    case 'close':
    case 'archive':
      fields(row, ['kind', 'itemId']);
      return { kind: row.kind, itemId: identifier(row.itemId) };
    default:
      throw new WorkItemError('invalid-input', '未知的事项修订类型');
  }
}

/** Convert a constrained SQLite work item row into the public projection. */
function toItem(row: Row): WorkItem {
  if (row.status !== 'open' && row.status !== 'closed') throw new Error('Invalid stored work item status');
  return { id: String(row.id), projectId: String(row.project_id), title: String(row.title), revision: Number(row.revision),
    status: row.status, createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    archivedAt: typeof row.archived_at === 'string' ? row.archived_at : null };
}

/** Expose task wording and acceptance status while keeping evidence references in host receipts. */
function toTask(row: Row, acceptanceState: AcceptanceState, link?: RequirementLink): WorkItemTask {
  const words = { id: String(row.id), originalText: String(row.original_text), doneWhen: String(row.done_when) };
  if (row.kind === 'check') return { ...words, kind: 'check', taskId: String(row.checks_task_id) };
  if (row.kind === 'task') return { ...words, ...link, kind: 'task', accepted: acceptanceState === 'accepted', acceptanceState };
  throw new Error('Invalid stored work item task kind');
}

/** Reconstruct a proposal using only its durable fields and commit receipt. */
function toRevision(row: Row): WorkItemRevision {
  const record: RevisionRecord = {
    projectId: String(row.project_id), itemId: String(row.item_id), requestId: String(row.request_id),
    expectedRevision: Number(row.expected_revision), proposedAt: String(row.proposed_at),
    change: parseChange(JSON.parse(String(row.change_json))),
  };
  return typeof row.applied_at === 'string'
    ? { ...record, status: 'applied', appliedRevision: Number(row.applied_revision), appliedAt: row.applied_at }
    : { ...record, status: 'pending' };
}

/** Read an older receipt without assigning provenance that it never recorded. */
function toAcceptance(row: Row | undefined): WorkItemAcceptance | null {
  if (!row || typeof row.accepted_at !== 'string') return null;
  return { projectId: String(row.project_id), itemId: String(row.item_id), taskId: String(row.id),
    checkTaskId: String(row.accepted_check_id), evidenceRef: String(row.evidence_ref),
    revision: Number(row.accepted_revision), acceptedAt: row.accepted_at };
}

/** Interpret a receipt written by the host-bound acceptance path. */
function toVerifiedAcceptance(row: Row): VerifiedWorkItemAcceptance {
  return { projectId: String(row.project_id), itemId: String(row.item_id), taskId: String(row.task_id),
    checkTaskId: String(row.check_task_id), revision: Number(row.accepted_revision), acceptedAt: String(row.accepted_at),
    runId: String(row.run_id), command: String(row.command), exitCode: 0,
    sourceDigest: String(row.source_digest), protectionDigest: String(row.protection_digest) };
}

/** Verify the run scope and outcome before recording or relying on its receipt. */
function matchesRun(run: WorkItemCheckRun | null | undefined, scope: TaskScope, revision: number): run is WorkItemCheckRun & { exitCode: 0 } {
  return !!run && run.projectId === scope.projectId && run.itemId === scope.itemId && run.taskId === scope.taskId &&
    run.itemRevision === revision && run.exitCode === 0 && hasWording(run.command) &&
    hasWording(run.sourceDigest) && hasWording(run.protectionDigest);
}

/** Reject duplicate task IDs and resolve each check against original tasks in the same item. */
function validateTaskLinks(current: readonly WorkItemTask[], added: readonly WorkItemTaskInput[]) {
  const kinds = new Map(current.map(task => [task.id, task.kind]));
  for (const task of added) {
    requireWorkItem(!kinds.has(task.id), 'task-conflict', '同一事项中的任务 ID 必须唯一');
    kinds.set(task.id, task.kind);
  }
  for (const task of added) {
    if (task.kind === 'check') requireWorkItem(kinds.get(task.taskId) === 'task', 'task-conflict', '检查必须关联同一事项的原任务');
  }
}

/** Open an item service on the existing chat handle and enforce the caller's current project scope. */
export function createWorkItems({ db, canAccessProject, readCheckRun }: {
  db: DatabaseSync; canAccessProject: (project: Project) => boolean; readCheckRun?: ReadWorkItemCheckRun;
}) {
  const projects = projectStore(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_items (
      project_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
      status TEXT NOT NULL CHECK(status IN ('open','closed')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      archived_at TEXT, PRIMARY KEY(project_id, id)
    );
    CREATE TABLE IF NOT EXISTS work_item_revisions (
      project_id TEXT NOT NULL, request_id TEXT NOT NULL, item_id TEXT NOT NULL,
      expected_revision INTEGER NOT NULL CHECK(expected_revision >= 0), change_json TEXT NOT NULL, proposed_at TEXT NOT NULL,
      applied_revision INTEGER, applied_at TEXT, PRIMARY KEY(project_id, request_id),
      CHECK((applied_revision IS NULL) = (applied_at IS NULL))
    );
    CREATE TABLE IF NOT EXISTS work_item_tasks (
      project_id TEXT NOT NULL, item_id TEXT NOT NULL, id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('task','check')),
      original_text TEXT NOT NULL CHECK(length(trim(original_text)) > 0),
      done_when TEXT NOT NULL CHECK(length(trim(done_when)) > 0), checks_task_id TEXT,
      accepted_check_id TEXT, evidence_ref TEXT, accepted_revision INTEGER, accepted_at TEXT,
      PRIMARY KEY(project_id, item_id, id),
      FOREIGN KEY(project_id, item_id) REFERENCES work_items(project_id, id),
      FOREIGN KEY(project_id, item_id, checks_task_id) REFERENCES work_item_tasks(project_id, item_id, id)
        DEFERRABLE INITIALLY DEFERRED,
      FOREIGN KEY(project_id, item_id, accepted_check_id) REFERENCES work_item_tasks(project_id, item_id, id),
      CHECK((kind = 'check') = (checks_task_id IS NOT NULL)),
      CHECK((accepted_at IS NULL AND accepted_check_id IS NULL AND evidence_ref IS NULL AND accepted_revision IS NULL)
         OR (kind = 'task' AND accepted_at IS NOT NULL AND accepted_check_id IS NOT NULL AND evidence_ref IS NOT NULL
             AND accepted_revision IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS work_item_acceptance_receipts (
      project_id TEXT NOT NULL, item_id TEXT NOT NULL, task_id TEXT NOT NULL, check_task_id TEXT NOT NULL,
      accepted_revision INTEGER NOT NULL CHECK(accepted_revision > 0), accepted_at TEXT NOT NULL,
      run_id TEXT PRIMARY KEY NOT NULL, command TEXT NOT NULL, exit_code INTEGER NOT NULL CHECK(exit_code = 0),
      source_digest TEXT NOT NULL, protection_digest TEXT NOT NULL,
      FOREIGN KEY(project_id, item_id, task_id) REFERENCES work_item_tasks(project_id, item_id, id),
      FOREIGN KEY(project_id, item_id, check_task_id) REFERENCES work_item_tasks(project_id, item_id, id)
    );
    CREATE INDEX IF NOT EXISTS work_item_receipts_by_task
      ON work_item_acceptance_receipts(project_id, item_id, task_id, accepted_revision);
    CREATE TABLE IF NOT EXISTS work_item_requirement_links (
      project_id TEXT NOT NULL, item_id TEXT NOT NULL, task_id TEXT NOT NULL,
      item_revision INTEGER NOT NULL CHECK(item_revision > 0), requirement_id TEXT NOT NULL,
      requirement_revision INTEGER NOT NULL CHECK(requirement_revision > 0),
      PRIMARY KEY(project_id,item_id,task_id,item_revision),
      FOREIGN KEY(project_id,item_id,task_id) REFERENCES work_item_tasks(project_id,item_id,id)
    );
    CREATE INDEX IF NOT EXISTS work_item_links_by_requirement ON work_item_requirement_links(requirement_id);
  `);
  const itemRow = db.prepare('SELECT * FROM work_items WHERE project_id=? AND id=?');
  const itemRows = db.prepare(`SELECT * FROM work_items WHERE project_id=? AND (archived_at IS NULL OR ?)
    ORDER BY updated_at DESC, id`);
  const taskRow = db.prepare('SELECT * FROM work_item_tasks WHERE project_id=? AND item_id=? AND id=?');
  const taskRows = db.prepare('SELECT * FROM work_item_tasks WHERE project_id=? AND item_id=? ORDER BY rowid');
  const linkRow = db.prepare(`SELECT requirement_id, requirement_revision FROM work_item_requirement_links
    WHERE project_id=? AND item_id=? AND task_id=? AND item_revision<=? ORDER BY item_revision DESC LIMIT 1`);
  const insertLink = db.prepare('INSERT INTO work_item_requirement_links VALUES(?,?,?,?,?,?)');
  const revisionRow = db.prepare('SELECT * FROM work_item_revisions WHERE project_id=? AND request_id=?');
  const approvedClose = db.prepare(`SELECT expected_revision FROM work_item_revisions
    WHERE project_id=? AND item_id=? AND applied_at IS NOT NULL AND json_extract(change_json, '$.kind')='close'
    ORDER BY applied_revision DESC LIMIT 1`);
  const insertRevision = db.prepare(`INSERT INTO work_item_revisions
    (project_id, request_id, item_id, expected_revision, change_json, proposed_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const applyRevision = db.prepare(`UPDATE work_item_revisions SET applied_revision=?, applied_at=?
    WHERE project_id=? AND request_id=? AND applied_at IS NULL`);
  const insertItem = db.prepare(`INSERT INTO work_items (project_id, id, title, revision, status, created_at, updated_at)
    VALUES (?, ?, ?, 1, 'open', ?, ?)`);
  const updateItem = db.prepare(`UPDATE work_items SET title=?, status=?, archived_at=?, revision=revision+1, updated_at=?
    WHERE project_id=? AND id=? AND revision=?`);
  const insertTask = db.prepare(`INSERT INTO work_item_tasks
    (project_id, item_id, id, kind, original_text, done_when, checks_task_id) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const receiptByRun = db.prepare('SELECT * FROM work_item_acceptance_receipts WHERE run_id=?');
  // Optional durable probe: distinguishes a drifted host run from evidence that was never recorded.
  const runExists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_item_check_runs'`);
  let runProbe: ReturnType<DatabaseSync['prepare']> | null = null;
  function runsRecorded(runId: string): boolean {
    if (!runExists.get()) return false;
    runProbe ??= db.prepare('SELECT 1 FROM work_item_check_runs WHERE run_id=?');
    return !!runProbe.get(runId);
  }
  const receiptsByTask = db.prepare(`SELECT * FROM work_item_acceptance_receipts
    WHERE project_id=? AND item_id=? AND task_id=? ORDER BY accepted_revision, rowid`);
  const insertReceipt = db.prepare(`INSERT INTO work_item_acceptance_receipts
    (project_id, item_id, task_id, check_task_id, accepted_revision, accepted_at, run_id, command, exit_code,
      source_digest, protection_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  /** Hold one snapshot for reads and obtain a writer lock before checking revision and task state. */
  function transaction<T>(mode: 'read' | 'write', run: () => T): T {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT work_items_operation' : mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const value = run();
      db.exec(nested ? 'RELEASE work_items_operation' : 'COMMIT');
      return value;
    } catch (error) {
      if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO work_items_operation; RELEASE work_items_operation' : 'ROLLBACK');
      throw error;
    }
  }

  /** Look up the actual registered project on every operation, including idempotent replay. */
  function checkProject(id: string) {
    const project = projects.get(identifier(id));
    requireWorkItem(project && canAccessProject(project) === true, 'project-out-of-scope', '项目不在当前事项范围内');
    return project;
  }

  /** Look up the link as it stood then, so later approvals never rewrite a receipt's ancestry. */
  function linkAt(projectId: string, itemId: string, taskId: string, revision: number): RequirementLink | undefined {
    const row = linkRow.get(projectId, itemId, taskId, revision);
    return row ? { requirementId: String(row.requirement_id), requirementRevision: Number(row.requirement_revision) } : undefined;
  }

  /** Resolve a proposed link at proposal and approval, and again before accepting or closing. */
  function currentLink(projectId: string, link: RequirementLink): boolean {
    return readSpecRequirement(db, checkProject(projectId).path, link.requirementId)?.revision === link.requirementRevision;
  }

  /** Collect explicit links, including refreshes of existing tasks without mutating their original wording. */
  function linksFor(change: WorkItemChange): TaskLink[] {
    const tasks = change.kind === 'create' ? change.tasks : change.kind === 'revise' ? change.addTasks ?? [] : [];
    const links = tasks.flatMap(task => task.kind === 'task' && task.requirementId
      ? [{ taskId: task.id, requirementId: task.requirementId, requirementRevision: task.requirementRevision! }] : []);
    return change.kind === 'revise' ? links.concat(change.linkRequirements ?? []) : links;
  }

  /** Keep receipts in their original order, including any acceptance the legacy row carried. */
  function acceptanceHistory(projectId: string, itemId: string, task: Row): WorkItemAcceptance[] {
    const legacy = toAcceptance(task);
    const verified = receiptsByTask.all(projectId, itemId, String(task.id)).map(row => ({
      ...toVerifiedAcceptance(row), ...linkAt(projectId, itemId, String(task.id), Number(row.accepted_revision)),
    }));
    return legacy ? [legacy, ...verified] : verified;
  }

  /** Compare a recorded receipt with its durable host source and the item's original/check task link. */
  function isValidated(receipt: VerifiedWorkItemAcceptance): boolean {
    const run = readCheckRun?.(receipt.runId);
    if (!matchesRun(run, receipt, receipt.revision) || run.checkTaskId !== receipt.checkTaskId ||
      run.command !== receipt.command || run.sourceDigest !== receipt.sourceDigest ||
      run.protectionDigest !== receipt.protectionDigest) return false;
    const check = taskRow.get(receipt.projectId, receipt.itemId, receipt.checkTaskId);
    return check?.kind === 'check' && check.checks_task_id === receipt.taskId;
  }

  /** Distinguish missing, superseded and unverifiable evidence against the approved revision. */
  function acceptanceState(receipts: readonly WorkItemAcceptance[], revision: number, passedClose = false): AcceptanceState {
    const receipt = receipts.at(-1);
    if (!receipt) return 'pending';
    if (receipt.revision !== revision) return 'outdated';
    if (!('runId' in receipt)) return 'unverified';
    if (passedClose) return 'accepted';
    if (receipt.requirementId) {
      if (!currentLink(receipt.projectId, { requirementId: receipt.requirementId,
        requirementRevision: receipt.requirementRevision! })) return 'outdated';
    }
    // A host receipt whose durable run no longer matches the current fingerprint is outdated, not merely unverified.
    const run = readCheckRun?.(receipt.runId);
    if (!run && runsRecorded(receipt.runId)) return 'outdated';
    return isValidated(receipt) ? 'accepted' : 'unverified';
  }

  /** Read an item and its receipt history in the same transaction used by its detail projection. */
  function detailSnapshot({ projectId, itemId }: ItemScope, liveSpec = false) {
    return transaction('read', () => {
      checkProject(projectId);
      const row = itemRow.get(projectId, identifier(itemId));
      if (!row) return null;
      const item = toItem(row);
      // Close and archive advance the item revision. The recorded close identifies the revision that passed.
      const close = item.status === 'closed' ? approvedClose.get(projectId, itemId) : undefined;
      const revision = close ? Number(close.expected_revision) : item.revision;
      const receiptGroups: WorkItemAcceptance[][] = [];
      const tasks = taskRows.all(projectId, itemId).map(task => {
        if (task.kind === 'check') return toTask(task, 'pending');
        const receipts = acceptanceHistory(projectId, itemId, task);
        if (receipts.length) receiptGroups.push(receipts);
        const link = linkAt(projectId, itemId, String(task.id), revision);
        const frozen = !!close && !liveSpec;
        if (!frozen && link && !currentLink(projectId, link)) {
          return { ...toTask(task, 'outdated', link), requirementOutdated: true as const };
        }
        return toTask(task, acceptanceState(receipts, revision, frozen), link);
      });
      return { item: { ...item, tasks }, receiptGroups, taskRevision: revision };
    });
  }

  /** Validate an item mutation against the recorded version and its current task links. */
  function changeTarget(projectId: string, change: WorkItemChange, expectedRevision: number) {
    const seen = new Set<string>();
    for (const link of linksFor(change)) {
      requireWorkItem(!seen.has(link.taskId) && currentLink(projectId, link), 'task-conflict', '需求不可用或修订已变化');
      seen.add(link.taskId);
    }
    if (change.kind === 'create') {
      requireWorkItem(expectedRevision === 0, 'revision-conflict', '创建事项的修订号必须为 0');
      validateTaskLinks([], change.tasks);
      return null;
    }
    const row = itemRow.get(projectId, change.itemId);
    requireWorkItem(row, 'not-found', '找不到这个事项');
    const item = toItem(row);
    requireWorkItem(item.revision === expectedRevision, 'revision-conflict', '事项已更新，请重新读取');
    requireWorkItem(item.archivedAt === null && (item.status === 'open' || change.kind === 'archive'),
      'item-inactive', '事项已关闭或归档');
    if (change.kind === 'revise' && change.addTasks) {
      validateTaskLinks(taskRows.all(projectId, item.id).map(task => toTask(task, 'pending')), change.addTasks);
    }
    if (change.kind === 'revise') {
      for (const link of change.linkRequirements ?? []) {
        const previous = linkAt(projectId, item.id, link.taskId, expectedRevision);
        requireWorkItem(taskRow.get(projectId, item.id, link.taskId)?.kind === 'task' &&
          (!previous || (previous.requirementId === link.requirementId && previous.requirementRevision !== link.requirementRevision)),
          'task-conflict', '只能关联已有原任务或更新同一需求的修订');
      }
    }
    return item;
  }

  /** Insert the approved declarations in their original order. Deferred references allow checks to appear first. */
  function addTasks(projectId: string, itemId: string, tasks: readonly WorkItemTaskInput[]) {
    for (const task of tasks) insertTask.run(projectId, itemId, task.id, task.kind, task.originalText, task.doneWhen,
      task.kind === 'check' ? task.taskId : null);
  }

  return {
    /** Reuse the live acceptance projection, exposing only receipt IDs of this conversation's own tasks. */
    readSpecEvidence(conversationId: string): SpecEvidence[] {
      return transaction('read', () => {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_requirements'").get()) return [];
        const chat = db.prepare("SELECT json_extract(json,'$.project') AS path FROM conversations WHERE id=?").get(conversationId);
        const project = typeof chat?.path === 'string' ? projects.byPath(chat.path) : null;
        if (!project || !canAccessProject(project)) return [];
        const links = db.prepare(`SELECT DISTINCT l.item_id, l.requirement_id FROM work_item_requirement_links l
          JOIN (${visibleRequirementRows} AND r.conversation=?) v ON v.id=l.requirement_id WHERE l.project_id=?`)
          .all(conversationId, project.id);
        const ids = new Set(links.map(row => String(row.requirement_id)));
        const results: SpecEvidence[] = [];
        for (const itemId of new Set(links.map(row => String(row.item_id)))) {
          // Closing freezes the audit, while the live requirement must still match today's candidate.
          const detail = detailSnapshot({ projectId: project.id, itemId }, true);
          if (!detail) continue;
          const latest = new Map(detail.receiptGroups.map(group => [group[0]!.taskId, group.at(-1)!]));
          for (const task of detail.item.tasks) {
            if (task.kind !== 'task' || !task.requirementId || !ids.has(task.requirementId)) continue;
            const receipt = latest.get(task.id);
            results.push({ projectId: project.id, itemId, taskId: task.id, itemRevision: detail.taskRevision,
              requirementId: task.requirementId, requirementRevision: task.requirementRevision!,
              acceptanceState: task.acceptanceState,
              ...(receipt && 'runId' in receipt && receipt.requirementId === task.requirementId &&
                receipt.requirementRevision === task.requirementRevision ? { checkTaskId: receipt.checkTaskId, runId: receipt.runId,
                receiptRevision: receipt.revision } : {}) });
          }
        }
        return results;
      });
    },

    /** List an authorized project's items with archived entries excluded by default. */
    list({ projectId, includeArchived }: ProjectScope & { includeArchived?: boolean }): WorkItem[] {
      return transaction('read', () => {
        checkProject(projectId);
        return itemRows.all(projectId, includeArchived === true ? 1 : 0).map(toItem);
      });
    },

    /** Read an item and its task list from the same database snapshot. */
    get({ projectId, itemId }: ItemScope): WorkItemDetail | null {
      return detailSnapshot({ projectId, itemId })?.item ?? null;
    },

    /** Expose the detail and its historical receipts under one read snapshot. */
    getWithAcceptanceHistory(scope: ItemScope) {
      const detail = detailSnapshot(scope);
      return detail && { item: detail.item, receiptGroups: detail.receiptGroups };
    },

    /** Recover a pending proposal or its durable commit receipt by the original request ID. */
    getRevision({ projectId, requestId }: RevisionScope): WorkItemRevision | null {
      return transaction('read', () => {
        checkProject(projectId);
        const row = revisionRow.get(projectId, identifier(requestId));
        return row ? toRevision(row) : null;
      });
    },

    /** Store an immutable proposal; the project and request ID form its idempotency key. */
    proposeRevision(input: WorkItemProposal): WorkItemRevision {
      return transaction('write', () => {
        const { projectId, requestId } = input;
        checkProject(projectId);
        identifier(requestId);
        const expectedRevision = revisionNumber(input.expectedRevision);
        const change = parseChange(input.change);
        const serialized = JSON.stringify(change);
        const row = revisionRow.get(projectId, requestId);
        if (row) {
          requireWorkItem(row.expected_revision === expectedRevision && row.change_json === serialized,
            'request-conflict', '同一个请求 ID 已记录不同的事项修订');
          return toRevision(row);
        }
        changeTarget(projectId, change, expectedRevision);
        const record: WorkItemRevision = { projectId, requestId, expectedRevision, change, status: 'pending',
          itemId: change.kind === 'create' ? randomUUID() : change.itemId, proposedAt: new Date().toISOString() };
        insertRevision.run(projectId, requestId, record.itemId, expectedRevision, serialized, record.proposedAt);
        return record;
      });
    },

    /** Commit the stored proposal and mark it applied within the same SQLite transaction. */
    approveRevision({ projectId, requestId }: RevisionScope): AppliedWorkItemRevision {
      return transaction('write', () => {
        checkProject(projectId);
        const row = revisionRow.get(projectId, identifier(requestId));
        requireWorkItem(row, 'not-found', '找不到这个事项修订');
        const record = toRevision(row);
        if (record.status === 'applied') return record;
        const { change, expectedRevision, itemId } = record;
        const item = changeTarget(projectId, change, expectedRevision);
        const stamp = new Date().toISOString();
        let appliedRevision = expectedRevision + 1;
        if (change.kind === 'create') {
          insertItem.run(projectId, itemId, change.title, stamp, stamp);
          addTasks(projectId, itemId, change.tasks);
        } else {
          requireWorkItem(item && item.id === itemId, 'revision-conflict', '事项修订目标无效');
          if (change.kind === 'close') {
            const pendingTaskIds = taskRows.all(projectId, itemId)
              .filter(task => task.kind === 'task' &&
                acceptanceState(acceptanceHistory(projectId, itemId, task), expectedRevision) !== 'accepted')
              .map(task => String(task.id));
            if (pendingTaskIds.length) throw new WorkItemError('unaccepted-tasks', '请先逐条验收原任务', pendingTaskIds);
          }
          if (change.kind === 'revise' && change.title === item.title && !change.addTasks && !change.linkRequirements) {
            appliedRevision = expectedRevision;
          } else {
            const updated = updateItem.run(change.kind === 'revise' ? change.title ?? item.title : item.title,
              change.kind === 'close' ? 'closed' : item.status, change.kind === 'archive' ? stamp : null,
              stamp, projectId, itemId, expectedRevision);
            requireWorkItem(updated.changes === 1, 'revision-conflict', '事项已更新，请重新读取');
            if (change.kind === 'revise' && change.addTasks) addTasks(projectId, itemId, change.addTasks);
          }
        }
        for (const link of linksFor(change)) {
          insertLink.run(projectId, itemId, link.taskId, appliedRevision, link.requirementId, link.requirementRevision);
        }
        const applied = applyRevision.run(appliedRevision, stamp, projectId, requestId);
        requireWorkItem(applied.changes === 1, 'revision-conflict', '事项修订已更新');
        return { ...record, status: 'applied', appliedRevision, appliedAt: stamp };
      });
    },

    /** Record an authorized host's successful check against its exact original task. */
    recordTaskAcceptance(input: WorkItemAcceptanceInput): VerifiedWorkItemAcceptance {
      return transaction('write', () => {
        const { projectId, itemId, taskId } = input;
        checkProject(projectId);
        const revision = revisionNumber(input.expectedRevision);
        const runId = identifier(input.runId);
        const item = itemRow.get(projectId, identifier(itemId));
        requireWorkItem(item, 'not-found', '找不到这个事项');
        const task = taskRow.get(projectId, itemId, identifier(taskId));
        requireWorkItem(task?.kind === 'task', 'task-conflict', '验收目标必须是同一事项内的原任务');
        const link = linkAt(projectId, itemId, taskId, revision);
        requireWorkItem(!link || currentLink(projectId, link), 'evidence-conflict', '需求已变化，请先确认新的任务修订');
        const previousRow = receiptByRun.get(runId);
        if (previousRow) {
          const previous = toVerifiedAcceptance(previousRow);
          requireWorkItem(previous.projectId === projectId && previous.itemId === itemId && previous.taskId === taskId &&
            previous.revision === revision, 'evidence-conflict', '证据运行与原任务或修订不匹配');
          // The historical receipt remains available on GET. Replaying POST cannot certify a stale spec.
          const current = linkAt(projectId, itemId, taskId, Number(item.revision));
          requireWorkItem(!current || (item.revision === revision && isValidated(previous)),
            'evidence-conflict', '验收证据已过期，请重新检查');
          return { ...previous, ...link };
        }
        requireWorkItem(item.revision === revision, 'revision-conflict', '事项已更新，请重新读取');
        requireWorkItem(item.status === 'open' && item.archived_at === null, 'item-inactive', '事项已关闭或归档');
        const run = readCheckRun?.(runId);
        requireWorkItem(run, 'evidence-not-found', '找不到宿主记录的检查运行');
        requireWorkItem(matchesRun(run, input, revision) && typeof run.checkTaskId === 'string',
          'evidence-conflict', '检查运行缺少出处、未通过或与当前修订不匹配');
        const { checkTaskId, command, exitCode, sourceDigest, protectionDigest } = run;
        const check = taskRow.get(projectId, itemId, checkTaskId);
        requireWorkItem(check?.kind === 'check' && check.checks_task_id === taskId,
          'evidence-conflict', '检查运行未绑定该原任务对应的检查任务');
        requireWorkItem(acceptanceState(acceptanceHistory(projectId, itemId, task), revision) !== 'accepted',
          'task-conflict', '该原任务在当前修订已登记另一条有效验收记录');
        const acceptedAt = new Date().toISOString();
        insertReceipt.run(projectId, itemId, taskId, checkTaskId, revision, acceptedAt, runId, command, exitCode,
          sourceDigest, protectionDigest);
        return { projectId, itemId, taskId, checkTaskId, runId, revision, ...link, acceptedAt, command, exitCode,
          sourceDigest, protectionDigest };
      });
    },

    /** Retrieve the host evidence receipt separately from item and task projections. */
    getTaskAcceptance({ projectId, itemId, taskId }: TaskScope): WorkItemAcceptance | null {
      return transaction('read', () => {
        checkProject(projectId);
        const task = taskRow.get(projectId, identifier(itemId), identifier(taskId));
        return task ? acceptanceHistory(projectId, itemId, task).at(-1) ?? null : null;
      });
    },
  };
}
