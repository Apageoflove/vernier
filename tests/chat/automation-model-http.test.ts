import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { createWorkbenchAutomation } from '../../src/chat/automation.ts';
import { createChatStack } from '../../src/chat/index.ts';
import type { Conversation, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { WhyTurn } from '../../src/chat/why.ts';
import { listenLoopback, startWorkbench } from '../../src/workbench/server.ts';

const controller = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };
const automation = '/api/chat/automation';

type Automation = ReturnType<typeof createWorkbenchAutomation>;
type ReplyTurn = Pick<Turn, 'id' | 'conversationId' | 'modelId' | 'status' | 'userText'> & {
  blocks: Extract<TurnBlock, { kind: 'text' }>[];
  usage: NonNullable<Turn['usage']>;
};

async function waitFor<T>(probe: () => Promise<T>, ready: (value: T) => boolean) {
  let latest: T | undefined;
  for (let attempt = 0; attempt < 80; attempt++) {
    latest = await probe();
    if (ready(latest)) return latest;
    await setTimeout(50);
  }
  assert.fail(`Automation state transition timed out: ${JSON.stringify(latest)}`);
}

test('authenticated Workbench approval dispatches one SDK request to the configured loopback model', { timeout: 20_000 }, async t => {
  const root = process.env.HARNESS_DATA_ROOT ?? join(import.meta.dirname, '..', '..', 'test-data');
  mkdirSync(root, { recursive: true });
  const scratch = mkdtempSync(join(root, 'automation-model-http-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  const roleDir = join(project, '.harness', 'agents');
  mkdirSync(roleDir, { recursive: true });
  const instruction = 'Use the approved fixture role.';
  writeFileSync(join(roleDir, 'fixture-role.md'), `---\nname: fixture-role\ndescription: Test role\nenabled: true\n---\n${instruction}\n`);

  const requested = 'requested-text';
  const selected = `custom:loopback/${requested}`;
  const reported = 'upstream/served-text';
  const prompt = 'Return the approved fixture reply.';
  const reply = 'Reply from the loopback fixture.';
  const privateTitle = 'Private trigger title 318c7b91';
  let redirect = false;
  const calls: Array<{ method?: string; path?: string; raw: string }> = [];
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, path: req.url, raw: Buffer.concat(chunks).toString() });
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    if (redirect) { res.writeHead(307, { location: '/unexpected-follow' }).end(); return; }
    const base = { id: 'loopback-response', object: 'chat.completion.chunk', model: reported };
    const data = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(data({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }) +
      data({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) + 'data: [DONE]\n\n');
  });
  let stack: Awaited<ReturnType<typeof createChatStack>> | undefined;
  let workbench: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  let entry: URL;
  let providerOrigin: string;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== providerOrigin && url.origin !== entry?.origin) {
      return Promise.reject(new Error('Only the Workbench and provider fixture origins are allowed'));
    }
    return originalFetch(input, init);
  };

  async function open() {
    stack = await createChatStack(runtime);
    workbench = await startWorkbench(controller, { port: 0, chat: stack });
    entry = new URL(workbench.url);
  }
  async function close() {
    try { await workbench?.close(); }
    finally {
      try { await stack?.close(); }
      finally { stack?.store.db.close(); stack = undefined; workbench = undefined; }
    }
  }
  t.after(async () => {
    try { await close(); }
    finally {
      globalThis.fetch = originalFetch;
      provider.closeAllConnections();
      await new Promise<void>(resolve => provider.close(() => resolve()));
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await listenLoopback(provider);
  const address = provider.address();
  assert.ok(address && typeof address === 'object');
  providerOrigin = `http://127.0.0.1:${address.port}`;

  async function request(path: string, { method = 'GET', body, status = 200, authorized = true }:
    { method?: string; body?: unknown; status?: number; authorized?: boolean } = {}) {
    const key = new URLSearchParams(entry.hash.slice(1)).get('key');
    assert.ok(key);
    const headers = new Headers({ origin: entry.origin, 'content-type': 'application/json' });
    if (authorized) headers.set('authorization', `Bearer ${key}`);
    const res = await fetch(new URL(path, entry), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    assert.equal(res.status, status, `${method} ${path}: ${text}`);
    return JSON.parse(text);
  }
  const post = (path: string, body: unknown) => request(path, { method: 'POST', body });
  const overview = (): Promise<ReturnType<Automation['overview']>> => request(automation);
  const why = (runId: string) => request(`/api/chat/why/${runId}`);
  const create = () => post('/api/chat/conversations', { project, title: privateTitle });
  type Approval = { digest: string; runId: string; stepId: string };
  const decide = ({ digest, runId, stepId }: Approval, decision: 'approve' | 'reject', authorized = true) =>
    request(`${automation}/approvals/${digest}`, { method: 'POST', body: { runId, stepId, decision }, authorized, status: authorized ? 200 : 401 });

  await open();
  await post('/api/chat/providers/save', { id: 'loopback', name: 'Loopback', template: 'custom', api: 'openai-completions',
    baseUrl: `${providerOrigin}/v1`, enabled: true, apiKey: '', headers: {},
    models: [{ id: requested, toolCall: true, contextWindow: 16_000, maxOutputTokens: 500 }] });
  const { project: registered } = await post('/api/chat/projects', { path: project });
  const policyPath = '/api/chat/supervisor/policy';
  const { revision, policy } = await request(policyPath);
  await post(policyPath, { expectedRevision: revision, policy: { ...policy, tierModels: { ...policy.tierModels, T2: selected }, modelAllowlist: [selected] } });
  const draft = { id: 'approved-model', enabled: true, trigger: { source: 'workbench', type: 'conversation.created', equals: {} },
    target: { project: registered.id, role: 'fixture-role', tier: 'T2', prompt, dispatch: 'local.model' },
    coalesceSeconds: 0, approvalActions: ['local.model'], hopLimit: 0 };
  const body = { expected: null, draft };
  const { previewId } = await post(`${automation}/rules/dry-run`, body);
  await request(`${automation}/rules/${draft.id}`, { method: 'PUT', body: { ...body, previewId } });

  const source = await create();
  const pending = await waitFor(overview, result => result.approvals.length === 1);
  const [approval] = pending.approvals;
  assert.equal(approval.action, 'local.model');
  const awaiting = await why(approval.runId);
  assert.equal(awaiting.result.status, 'waiting');
  assert.equal(awaiting.route.modelId, selected);
  assert.equal(awaiting.conversationId, null);
  assert.equal(JSON.parse(awaiting.trigger.raw).attributes.conversationId, source.id);
  assert.ok(!awaiting.trigger.raw.includes(privateTitle));
  assert.equal(calls.length, 0);
  await decide(approval, 'approve', false);
  assert.equal((await why(approval.runId)).result.status, 'waiting');
  assert.equal(calls.length, 0);

  await decide(approval, 'approve');
  const completed = await waitFor(() => why(approval.runId), result => result.result.status === 'completed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/v1/chat/completions');
  const payload = JSON.parse(calls[0].raw);
  assert.equal(payload.model, requested);
  assert.ok(payload.tools === undefined || (Array.isArray(payload.tools) && payload.tools.length === 0));
  assert.equal(payload.messages.length, 2);
  const [system, user] = payload.messages;
  assert.equal(system.role, 'system');
  assert.ok(system.content.startsWith(`${instruction}\n\n`));
  assert.ok(system.content.endsWith('Return a text response. No tools or workspace files are available.'));
  assert.deepEqual(user, { role: 'user', content: prompt });
  for (const raw of [source.id, privateTitle, awaiting.trigger.id, 'conversation.created', 'local-workspace']) {
    assert.ok(raw);
    assert.ok(!calls[0].raw.includes(raw), `Trigger data leaked to inference: ${raw}`);
  }

  const id = completed.conversationId;
  assert.ok(id);
  const conversationPath = `/api/chat/conversations/${id}`;
  const record: { conversation: Pick<Conversation, 'origin'>; turns: ReplyTurn[] } = await request(conversationPath);
  assert.equal(record.conversation.origin, `automation:${approval.runId}`);
  assert.equal(record.turns.length, 1);
  const [turn] = record.turns;
  assert.match(turn.id, /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/u);
  assert.equal(turn.conversationId, id);
  assert.equal(turn.modelId, selected);
  assert.equal(turn.status, 'done');
  assert.equal(turn.userText, prompt);
  assert.deepEqual(turn.blocks.map(({ kind, text }) => ({ kind, text })), [{ kind: 'text', text: reply }]);
  assert.equal(turn.usage.totalTokens, 110);
  const whyPath = `${conversationPath}/turns/${turn.id}/why`;
  const evidence: WhyTurn = await request(whyPath);
  assert.deepEqual(completed.evidence, evidence);
  assert.equal(evidence.launch.trigger, 'automation');
  assert.equal(evidence.launch.runId, approval.runId);
  assert.equal(evidence.launch.ruleVersion, 1);
  assert.deepEqual(evidence.routes.items.map(({ modelId, selectedModel, tier, triggerCode, reason, modelEvidence }) =>
    [modelId, selectedModel, tier, triggerCode, reason, modelEvidence]), [
    [selected, null, 'T2', 'automation-rule', 'approved automation rule', null],
    [reported, selected, 'T2', 'automation-response', null, 'provider-reported'],
  ]);

  await close();
  const ledger = new DatabaseSync(join(runtime, 'automation.sqlite'));
  try {
    assert.equal(ledger.prepare('UPDATE local_automation_source SET cursor = 0 WHERE cursor > 0').run().changes, 1);
  } finally { ledger.close(); }
  await open();
  await decide(approval, 'approve');
  await create();
  // Admission of the newer event proves the source pump processed the replayed event first.
  const replayed = await waitFor(overview, result => result.approvals.length === 1);
  const [denied] = replayed.approvals;
  assert.notEqual(denied.runId, approval.runId);
  const sourceEvents = replayed.events.filter(event => event.source === 'workbench' && event.type === 'conversation.created');
  assert.equal(sourceEvents.length, 2);
  assert.ok(sourceEvents.some(event => event.id === awaiting.trigger.id && event.outcomes.some(outcome => outcome.runId === approval.runId)));
  assert.ok(sourceEvents.some(event => event.id !== awaiting.trigger.id && event.outcomes.some(outcome => outcome.runId === denied.runId)));
  assert.equal(replayed.runs.length, 2);
  assert.equal(replayed.runs.find(run => run.id === approval.runId)?.conversationId, id);
  assert.deepEqual((await request(conversationPath)).turns, [turn]);
  assert.deepEqual(await request(whyPath), evidence);
  assert.equal(calls.length, 1);
  await decide(denied, 'reject');
  const rejected = await waitFor(() => why(denied.runId), result => result.result.status === 'failed');
  assert.equal(rejected.conversationId, null);
  assert.equal((await overview()).approvals.length, 0);
  assert.equal(calls.length, 1);

  redirect = true;
  await create();
  const redirected = (await waitFor(overview, result => result.approvals.length === 1)).approvals[0];
  await decide(redirected, 'approve');
  const blocked: ReturnType<Automation['why']> = await waitFor(() => why(redirected.runId), result => result.result.status === 'failed');
  assert.ok(blocked.steps.some(step => step.detail === 'model-dispatch-failed'));
  assert.deepEqual(calls.map(call => call.path), ['/v1/chat/completions', '/v1/chat/completions']);
});
