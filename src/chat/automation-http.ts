import { HostError, type ApprovalRequest, type PreviewRequest } from '../host/local-automation.ts';
import { RuleConflict } from '../host/automation-rule-file.ts';
import { automationOperator, type createWorkbenchAutomation, type OverviewContext } from './automation.ts';
import type { ChatHttpHelpers } from './http.ts';

type Body = Record<string, unknown>;
const root = '/api/chat/automation';
const limit = 64 * 1024;
const rulePath = /^\/api\/chat\/automation\/rules\/([^/]+)$/;
const approvalPath = /^\/api\/chat\/automation\/approvals\/([^/]+)$/;
const whyPath = /^\/api\/chat\/why\/([^/]+)$/;

function exact(value: unknown, keys: readonly string[]): asserts value is Body {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new HostError(400, 'Invalid automation request fields');
  }
}

function previewRequest(body: Body, saving: boolean) {
  exact(body, saving ? ['expected', 'draft', 'previewId'] : ['expected', 'draft']);
  if (body.expected !== null) exact(body.expected, ['version', 'hash']);
  exact(body.draft, ['id', 'enabled', 'trigger', 'target', 'coalesceSeconds', 'approvalActions', 'hopLimit']);
  return body as Body & PreviewRequest & { previewId: string };
}

function overviewContext(query: URLSearchParams): OverviewContext {
  const scope = query.get('scope') ?? 'all';
  const conversationId = query.get('conversationId') ?? undefined;
  const projectId = query.get('projectId') ?? undefined;
  if (scope !== 'all' && scope !== 'session' && scope !== 'project') throw new HostError(400, 'Invalid automation scope');
  const validId = (id: string | undefined) => id === undefined || /^[a-zA-Z0-9_-]{1,160}$/.test(id);
  if (!validId(conversationId) || !validId(projectId) || (conversationId && projectId)
    || [...query.keys()].some(key => !['scope', 'conversationId', 'projectId'].includes(key) || query.getAll(key).length !== 1)) {
    throw new HostError(400, 'Invalid automation scope context');
  }
  return { scope, conversationId, projectId };
}

export async function handleAutomationRequest(service: ReturnType<typeof createWorkbenchAutomation> | undefined,
  path: string, method: string, h: ChatHttpHelpers, url?: string) {
  const overview = path === root;
  const dryRun = path === `${root}/rules/dry-run` && method !== 'PUT';
  const save = !dryRun ? rulePath.exec(path) : null;
  const approval = approvalPath.exec(path);
  const why = whyPath.exec(path);
  if (![overview, dryRun, save, approval, why].some(Boolean)) return false;
  if (!service) h.fail(404, 'Automation is not available');
  const expectedMethod = overview || why ? 'GET' : save ? 'PUT' : 'POST';
  if (method !== expectedMethod) h.fail(405, 'method not allowed');
  // Only the server's authenticated local chat dispatcher reaches this handler.
  const actor = automationOperator;
  const body = expectedMethod === 'GET' ? null : await h.readJson(limit);
  try {
    const context = () => overviewContext(new URL(url ?? path, 'http://127.0.0.1').searchParams);
    if (overview) await h.send(service.overview(actor, context()));
    else if (why) await h.send(service.why(actor, decodeURIComponent(why[1]!), context()));
    else if (dryRun) await h.send(service.dryRun(actor, previewRequest(body!, false)));
    else if (save) await h.send(service.save(actor, decodeURIComponent(save[1]!), previewRequest(body!, true)));
    else if (approval) {
      exact(body, ['runId', 'stepId', 'decision']);
      await h.send(service.decide(actor, decodeURIComponent(approval[1]!), body as ApprovalRequest));
    }
  } catch (error) {
    if (error instanceof RuleConflict) h.fail(409, error.message);
    if (error instanceof HostError) {
      if (error.status === 403 || error.status === 404 || error.status === 409) h.fail(error.status, error.message);
      if (error.status === 400) h.fail(400, error.message);
    }
    if (error instanceof TypeError || error instanceof URIError) h.fail(400, 'Invalid automation request');
    console.error('Local Workbench automation request failed', error instanceof Error ? error.name : 'unknown error');
    throw new Error('Unable to read or update local automation');
  }
  return true;
}