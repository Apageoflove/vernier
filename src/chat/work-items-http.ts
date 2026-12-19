/** Expose local project work items through the authenticated Workbench chat dispatcher. */
import type { IncomingMessage } from 'node:http';
import { samePath } from '../platform.ts';
import type { ChatHttpHelpers } from './http.ts';
import { projectStore, type Project } from './projects.ts';
import type { ChatStore, Conversation, Turn } from './types.ts';
import { isTurnId } from './why.ts';
import { createWorkItems, WorkItemError, type ReadWorkItemCheckRun, type WorkItemAcceptance, type WorkItemChange } from './work-items.ts';
import type { ListWorkItemCheckRuns } from './work-item-check-service.ts';
import type { WorkItemCheckRunRecord, WorkItemCheckScope } from './work-item-check-runs.ts';

type Helpers = Pick<ChatHttpHelpers, 'readJson' | 'send' | 'fail'>;
type Options = {
  store: ChatStore; canAccessProject(project: Project): boolean;
  readCheckRun?: ReadWorkItemCheckRun;
  listCheckRuns?: ListWorkItemCheckRuns;
  configuredChecks?: (projectId: string, itemId: string) => readonly string[];
  runCheck?: (scope: WorkItemCheckScope) => Promise<WorkItemCheckRunRecord>;
};

const root = /^\/api\/chat\/work-items\/([^/]+)(?:\/(.+))?$/;
const revision = /^revisions\/([^/]+)(\/approve)?$/;
const detail = /^items\/([^/]+)(?:\/tasks\/([^/]+)\/accept)?$/;
const issue = /^items\/([^/]+)\/tasks\/([^/]+)\/checks\/([^/]+)\/run$/;
const evidencePrefix = 'chat-turn:';
type LegacyEvidence = {
  turnId: string; conversationId: string; title: string; endedAt: string;
  result: 'verified' | 'command-exit-zero';
};

/** Bound and validate decoded path identifiers before they enter the service. */
function id(segment: string, h: Helpers): string {
  const decoded = decodeURIComponent(segment);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(decoded)) h.fail(400, '无效的事项标识');
  return decoded;
}

/** Refuse ambiguous mutations and bind the project and target solely to the route. */
function requires(body: Record<string, unknown>, keys: readonly string[], h: Helpers): void {
  if (Object.keys(body).length !== keys.length || !keys.every(key => Object.hasOwn(body, key))) {
    h.fail(400, '无效的事项请求字段');
  }
}

/** Create a route handler for use only after the server's Host, capability and Origin guards. */
export function createWorkItemsHttp({ store, canAccessProject, readCheckRun, listCheckRuns, configuredChecks, runCheck }: Options) {
  const projects = projectStore(store.db);
  const items = createWorkItems({ db: store.db, canAccessProject, readCheckRun });

  /** A success badge alone supplies no proof; require the host's recorded verification or command exit. */
  function turnEvidence(conversation: Conversation, turn: Turn): LegacyEvidence | null {
    const verification = turn.verification;
    if (turn.status !== 'done' || !turn.endedAt || turn.hidden || turn.undone || turn.withdrawnAt ||
      turn.outcome === 'unconfirmed' || !verification || verification.state === 'failed' ||
      verification.checks.some(check => check.exitCode !== 0)) return null;
    if (verification.state !== 'passed' && verification.checks.length === 0) return null;
    return {
      turnId: turn.id, conversationId: conversation.id, title: conversation.title, endedAt: turn.endedAt,
      result: verification.state === 'passed' ? 'verified' : 'command-exit-zero',
    };
  }

  /** Resolve ancestry from stored rows so an evidence reference cannot point into another project. */
  function resolveEvidence(project: Project, turnId: string): LegacyEvidence | null {
    const turn = store.getTurn(turnId);
    const conversation = turn && store.getConversation(turn.conversationId);
    return turn && conversation && samePath(conversation.project, project.path) ? turnEvidence(conversation, turn) : null;
  }

  /** Review-only picker of recent verified rounds from this project; it grants no acceptance. */
  function recentEvidence(project: Project): LegacyEvidence[] {
    const evidence: LegacyEvidence[] = [];
    for (const conversation of store.listConversations()) {
      if (!samePath(conversation.project, project.path)) continue;
      for (const turn of store.listTurns(conversation.id).reverse()) {
        const source = turnEvidence(conversation, turn);
        if (source) evidence.push(source);
        if (evidence.length === 30) return evidence;
      }
    }
    return evidence;
  }

  /** Expose receipt provenance; legacy receipts keep a review-only source back to their stored round. */
  function projectReceipt(project: Project, receipt: WorkItemAcceptance) {
    const { projectId, itemId, taskId, checkTaskId, revision, acceptedAt } = receipt;
    const facts = { projectId, itemId, taskId, checkTaskId, revision, acceptedAt };
    if ('runId' in receipt) return { ...facts, source: null, provenance: 'host-check-run', runId: receipt.runId,
      ...(receipt.requirementId ? { requirementId: receipt.requirementId, requirementRevision: receipt.requirementRevision } : {}) };
    const turnId = receipt.evidenceRef.startsWith(evidencePrefix) ? receipt.evidenceRef.slice(evidencePrefix.length) : '';
    return { ...facts, provenance: 'legacy', source: isTurnId(turnId) ? resolveEvidence(project, turnId) : null };
  }

  /** Dispatch only work item requests and pass domain failures through the standard HTTP envelope. */
  return async function handleWorkItemsRequest(pathname: string, request: IncomingMessage, h: Helpers): Promise<boolean> {
    const match = root.exec(pathname);
    if (!match) return false;

    /** Require the exact HTTP method before reading a mutation body. */
    function method(expected: 'GET' | 'POST'): void {
      if (request.method !== expected) h.fail(405, 'method not allowed');
    }

    /** Return the success payload through the same response helper as other chat endpoints. */
    async function send(value: unknown): Promise<true> {
      await h.send(value);
      return true;
    }

    try {
      const projectId = id(match[1], h);
      const project = projects.get(projectId);
      if (!project || canAccessProject(project) !== true) h.fail(403, '项目不在当前事项范围内');
      const path = match[2] ?? '';

      if (path === '') {
        method('GET');
        return await send({ items: items.list({ projectId, includeArchived: true }) });
      }
      if (path === 'evidence') {
        method('GET');
        // Review-only historical compatibility: stored verified rounds, never an acceptance grant.
        return await send({ evidence: recentEvidence(project) });
      }
      if (path === 'revisions') {
        method('POST');
        const body = await h.readJson(64 * 1024);
        requires(body, ['requestId', 'expectedRevision', 'change'], h);
        const { requestId, expectedRevision, change } = body;
        if (typeof requestId !== 'string' || typeof expectedRevision !== 'number' || !change || typeof change !== 'object') {
          h.fail(400, '需要请求 ID、当前修订号和变更内容');
        }
        // The service validates every change variant and task before inspecting or persisting it.
        return await send(items.proposeRevision({ projectId, requestId, expectedRevision, change: change as WorkItemChange }));
      }

      const proposal = revision.exec(path);
      if (proposal) {
        const requestId = id(proposal[1], h);
        if (!proposal[2]) {
          method('GET');
          const receipt = items.getRevision({ projectId, requestId });
          if (!receipt) h.fail(404, '找不到这个事项修订');
          return await send(receipt);
        }
        method('POST');
        const body = await h.readJson(1024);
        requires(body, ['confirmed'], h);
        if (body.confirmed !== true) h.fail(400, '请先确认这项变更');
        return await send(items.approveRevision({ projectId, requestId }));
      }

      const checkRun = issue.exec(path);
      if (checkRun) {
        method('POST');
        const itemId = id(checkRun[1], h);
        const taskId = id(checkRun[2], h);
        const checkTaskId = id(checkRun[3], h);
        const body = await h.readJson(1024);
        requires(body, ['expectedRevision'], h);
        const { expectedRevision } = body;
        if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
          h.fail(400, '需要当前事项修订号');
        }
        const item = items.get({ projectId, itemId });
        if (!item) h.fail(404, '找不到这个事项');
        if (item.status !== 'open' || item.archivedAt || item.revision !== expectedRevision) {
          h.fail(409, '事项已变化，请刷新后重新执行检查');
        }
        if (item.tasks.some(task => task.kind === 'task' && task.id === taskId && task.requirementOutdated)) {
          h.fail(409, '需求已变化，请先确认新的任务修订');
        }
        if (!item.tasks.some(task => task.kind === 'check' && task.id === checkTaskId && task.taskId === taskId) ||
            !runCheck || !configuredChecks?.(projectId, itemId).includes(checkTaskId)) {
          h.fail(404, '这个检查没有宿主执行配置');
        }
        const { runId, status } = await runCheck({ projectId, itemId, taskId, checkTaskId, itemRevision: expectedRevision });
        return await send({ runId, status });
      }

      const target = detail.exec(path);
      if (!target) return false;
      const itemId = id(target[1], h);
      if (!target[2]) {
        method('GET');
        const detail = items.getWithAcceptanceHistory({ projectId, itemId });
        if (!detail) h.fail(404, '找不到这个事项');
        const { item, receiptGroups } = detail;
        const acceptances = receiptGroups.flatMap(receipts => receipts.slice(-1).map(receipt => projectReceipt(project, receipt)));
        const checkRuns = listCheckRuns?.({ projectId, itemId }) ?? [];
        return await send({ item, acceptances, acceptanceHistory: receiptGroups.flat().map(receipt => projectReceipt(project, receipt)),
          checkRuns, ...(runCheck && configuredChecks ? { configuredChecks: configuredChecks(projectId, itemId) } : {}) });
      }

      method('POST');
      const taskId = id(target[2], h);
      const body = await h.readJson(4096);
      // Acceptance binds only to a host-issued run; a stored turnId can never impersonate one.
      requires(body, ['expectedRevision', 'runId'], h);
      const { expectedRevision, runId } = body;
      if (typeof expectedRevision !== 'number' || typeof runId !== 'string') {
        h.fail(400, '需要当前修订号和宿主检查运行 ID');
      }
      const receipt = items.recordTaskAcceptance({ projectId, itemId, taskId, expectedRevision, runId });
      return await send(projectReceipt(project, receipt));
    } catch (error) {
      if (error instanceof URIError) h.fail(400, '无效的事项标识');
      if (error instanceof WorkItemError) h.fail(error.status, error.message);
      throw error;
    }
  };
}
