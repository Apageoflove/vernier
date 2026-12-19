import type { IncomingMessage } from 'node:http';
import type { ChatHttpHelpers } from './http.ts';
import type { ResearchHost } from './research-workflow-host.ts';
import { projectAcceptance, ResearchWorkflowError, type ResearchDecision, type ResearchPlan, type ResearchScope, type ResearchWorkflowStore } from './research-workflow.ts';

export type ResearchOperatorIntent = { scope: ResearchScope; action: ResearchDecision; plan: ResearchPlan }
  | { scope: ResearchScope; action: 'cancel' };

export type ResearchHttpOptions = {
  store: ResearchWorkflowStore;
  host?: Pick<ResearchHost, 'cancelAsOperator' | 'acceptance'>;
  /** Resolve the actual project of an authorized user session from server-side state. */
  resolveProject: (sessionId: string, request: IncomingMessage) => string | null | Promise<string | null>;
  /** Verify trusted user interaction (for example, a host-native approval prompt). Fail closed when absent. */
  confirmOperator?: (intent: ResearchOperatorIntent, request: IncomingMessage) => string | null | Promise<string | null>;
  /** Reconcile and advance an approved run from the product route; the request stays pending while children run. */
  advance?: (scope: ResearchScope, digest: string) => Promise<unknown>;
  /** Where each role comes from; the page shows this instead of inventing an owner. */
  roleSource?: (scope: ResearchScope, role: string) => string;
};

const route = /^\/api\/chat\/conversations\/([^/]+)\/research(?:\/([^/]+)(?:\/(plan|decision|cancel|acceptance|advance))?)?$/;

/** Register inside the authenticated local Workbench dispatcher. Model tools do not receive this handler. */
export async function handleResearchWorkflowRequest(options: ResearchHttpOptions | undefined, pathname: string,
  request: IncomingMessage, h: ChatHttpHelpers): Promise<boolean> {
  const match = route.exec(pathname);
  if (!match) return false;
  if (!options) h.fail(404, '调研工作流未启用');
  const action = match[3];
  const write = action === 'decision' || action === 'cancel' || action === 'advance';
  if (request.method !== (write ? 'POST' : 'GET')) h.fail(405, 'method not allowed');
  try {
    const sessionId = decodeURIComponent(match[1]!);
    const projectId = await options.resolveProject(sessionId, request);
    if (!projectId) h.fail(404, '找不到该会话');
    if (!match[2]) {
      // The product route lists runs by acceptance projection, so a reopened session still knows the next item.
      await h.send(options.store.list(projectId, sessionId).map(workflow => projectAcceptance(workflow,
        role => options.roleSource?.(workflow.scope, role) ?? '未登记')));
      return true;
    }
    const scope = { projectId, sessionId, runId: decodeURIComponent(match[2]) };
    const workflow = options.store.get(scope);
    if (!workflow) h.fail(404, '找不到该运行的调研工作流');
    const plan = workflow.plans.at(-1);
    if (action === 'plan') {
      if (!plan) h.fail(404, '当前没有方案');
      await h.send(plan);
    } else if (action === 'acceptance') {
      await h.send(options.host?.acceptance(scope) ?? projectAcceptance(workflow, role => options.roleSource?.(scope, role) ?? '未登记'));
    } else if (action === 'advance') {
      // Operator-driven only: the host reconciles a reopened run and then runs what the approved version makes ready.
      if (!options.advance) h.fail(409, '当前宿主没有调度执行');
      if (workflow.status === 'cancelled') h.fail(409, '该工作流已取消');
      if (!plan || plan.decision?.action !== 'approve') h.fail(403, '正式实施需要当前方案的人工审批');
      const body = await h.readJson(1024);
      if (!body || Object.keys(body).length !== 1 || typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest)) {
        h.fail(400, '需要当前获批方案摘要');
      }
      const current = options.store.get(scope)?.plans.at(-1);
      if (!current || current.digest !== body.digest || current.digest !== plan.digest) h.fail(409, '方案版本已变更，请重新读取 plan.md');
      await h.send(await options.advance(scope, current.digest));
    } else if (action === 'decision') {
      const body = await h.readJson(1024);
      if (!body || Object.keys(body).length !== 2 || !Object.hasOwn(body, 'decision') || typeof body.digest !== 'string'
        || !/^[a-f0-9]{64}$/.test(body.digest) || (body.decision !== 'approve' && body.decision !== 'reject' && body.decision !== 'revise')) {
        h.fail(400, '需要当前方案摘要和有效审批动作');
      }
      if (!plan || plan.digest !== body.digest) h.fail(409, '方案版本已变更，请重新读取 plan.md');
      if (plan.decision?.action === body.decision) {
        await h.send(workflow);
        return true;
      }
      if (workflow.status !== 'awaiting_approval') h.fail(409, '当前方案已处理');
      const operatorId = await options.confirmOperator?.({ scope, action: body.decision, plan }, request);
      if (!operatorId) h.fail(403, '需要从可信界面人工确认方案');
      await h.send(options.store.decideAsOperator(scope, plan.digest, body.decision, operatorId));
    } else if (action === 'cancel') {
      if (workflow.status === 'cancelled') {
        await h.send(workflow);
        return true;
      }
      const operatorId = await options.confirmOperator?.({ scope, action: 'cancel' }, request);
      if (!operatorId) h.fail(403, '需要人工确认取消');
      await h.send(options.host ? options.host.cancelAsOperator(scope) : options.store.cancelAsOperator(scope));
    } else {
      await h.send(workflow);
    }
  } catch (error) {
    if (error instanceof URIError) h.fail(400, '无效的会话或运行标识');
    if (error instanceof ResearchWorkflowError) h.fail(error.status, error.message);
    throw error;
  }
  return true;
}
