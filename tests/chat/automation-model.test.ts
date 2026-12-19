import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { createWorkbenchAutomation, automationOperator } from '../../src/chat/automation.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { createEventBus, loadSettings, openChatStore } from '../../src/chat/store.ts';
import { defaultSupervisorPolicy, replaceSupervisorPolicy } from '../../src/chat/supervisor-config.ts';
import type { ChatEngine, ModelInfo, Turn } from '../../src/chat/types.ts';

const model: ModelInfo = { id: 'custom:fixture/exact-text', label: 'Fixture', source: 'custom', providerId: 'fixture',
  api: 'openai-completions', toolCall: false, reasoning: false, vision: false, contextWindow: 16_000, maxOutputTokens: 500, pricing: null };
const actor = automationOperator;

async function until<T>(probe: () => T, ready: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 70; attempt++) {
    const value = probe();
    if (ready(value)) return value;
    await setTimeout(50);
  }
  throw new Error('Automation state transition timed out');
}

test('the Workbench model action binds owner approval to the exact text request across restarts', { timeout: 20_000 }, async t => {
  const data = process.env.HARNESS_DATA_ROOT ?? join(import.meta.dirname, '..', '..', 'test-data');
  mkdirSync(data, { recursive: true });
  const scratch = mkdtempSync(join(data, 'automation-model-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  const roleDir = join(project, '.harness', 'agents');
  const skillDir = join(runtime, 'chat', 'skills', 'fixture-skill');
  mkdirSync(roleDir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(roleDir, 'fixture-role.md'), '---\nname: fixture-role\ndescription: Test role\nenabled: true\n---\nRespond as the fixture role.');
  const skillPath = join(skillDir, 'SKILL.md');
  const skill = (instruction: string) => writeFileSync(skillPath, `---\nname: fixture-skill\ndescription: Test skill\n---\n${instruction}`);
  skill('Follow the version one skill.');
  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime, db: store.db, origin: id => store.getConversation(id)?.origin });
  const settings = loadSettings(runtime, bus);
  const registered = projectStore(store.db).insert({ path: project });
  replaceSupervisorPolicy(store, 0, { ...defaultSupervisorPolicy(), tierModels: { T1: model.id, T2: 'inherit', T3: 'inherit' }, modelAllowlist: [model.id] });
  const calls: Array<{ id: string; input: Parameters<ChatEngine['runAutomationText']>[1] }> = [];
  let interrupt = false;
  const engine = { async runAutomationText(id: string, input: Parameters<ChatEngine['runAutomationText']>[1]) {
    calls.push({ id, input });
    if (interrupt) await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }));
    input.signal?.throwIfAborted();
    const at = new Date().toISOString();
    const turn: Turn = { id: input.turnId, conversationId: id, userText: input.text, attachments: [], modelId: input.modelId,
      status: 'done', startedAt: at, endedAt: at, undone: false, blocks: [{ kind: 'text', id: 'fixture', text: 'fake output' }],
      usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, costUSD: null, contextWindow: null, contextTokens: null } };
    store.saveTurn(turn);
    bus.emit({ type: 'turn_launched', conversationId: id, payload: { ...input.launch!, turnId: turn.id } });
    bus.emit({ type: 'turn', turn });
    return { turn, text: 'fake output' };
  } };
  let baseUrl = 'http://127.0.0.1:44229/v1';
  let apiKey = '';
  const options = { engine, models: { get: (id: string) => id === model.id ? model : null, listProviders: () => [{ id: 'fixture', name: 'Fixture', template: 'custom' as const, api: model.api,
    baseUrl, apiKey, headers: {}, models: [], enabled: true }] }, settings: settings.get };
  const open = () => createWorkbenchAutomation(runtime, store, bus, options);
  let host = open();
  t.after(() => { host.close(); store.db.close(); rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); });
  const draft = { id: 'model-fixture', enabled: true, trigger: { source: 'workbench', type: 'conversation.created', equals: {} },
    target: { project: registered.id, role: 'fixture-role', tier: 'T1', prompt: 'approved prompt', skill: 'fixture-skill', dispatch: 'local.model' },
    approvalActions: ['local.model'], coalesceSeconds: 0, hopLimit: 0 } as const;
  assert.throws(() => host.dryRun(actor, { expected: null, draft: { ...draft, approvalActions: [] } }), /approvalActions/u);
  const report = host.dryRun(actor, { expected: null, draft });
  assert.equal(report.estimate.cost, null);
  host.save(actor, draft.id, { expected: null, draft, previewId: report.previewId });
  assert.equal(calls.length, 0);
  function source(id: string, path = project) {
    const at = new Date().toISOString();
    const conversation = { id, project: path, mode: 'chat', origin: 'user', permission: 'ask', thinking: 'off', modelId: null,
      title: 'Raw event content must stay local', pinned: false, archived: false, createdAt: at, updatedAt: at, lastStatus: 'idle', unread: false } as const;
    store.saveConversation(conversation);
    bus.emit({ type: 'conversation', conversation, created: true });
  }
  const overview = () => host.overview(actor);
  const why = (id: string) => host.why(actor, id);
  async function awaitingApproval(id: string) {
    source(id);
    return (await until(overview, value => value.approvals.length === 1)).approvals[0];
  }
  const first = await awaitingApproval('00000000-0000-4000-8000-000000000001');
  function approve(approval: typeof first) {
    return host.decide(actor, approval.digest, { runId: approval.runId, stepId: approval.stepId, decision: 'approve' });
  }
  assert.equal(first.action, 'local.model');
  assert.equal(why(first.runId).route?.modelId, model.id);
  assert.equal(why(first.runId).tokens, null);
  assert.equal(JSON.parse(why(first.runId).trigger.raw!).type, 'conversation.created');
  assert.throws(() => host.decide('another-owner', first.digest, { runId: first.runId, stepId: first.stepId, decision: 'approve' }), /denied/u);
  assert.equal(calls.length, 0);
  host.close();
  host = open();
  assert.equal(overview().approvals[0].digest, first.digest);
  approve(first);
  approve(first);
  const done = await until(() => why(first.runId), value => value.result.status === 'completed');
  assert.equal(done.tokens, 3);
  assert.equal(done.cost, null);
  assert.equal(done.evidence?.launch.runId, first.runId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.modelId, model.id);
  assert.equal(calls[0].input.text, 'approved prompt');
  assert.match(calls[0].input.systemPrompt, /fixture role/u);
  assert.match(calls[0].input.systemPrompt, /version one skill/u);
  assert.doesNotMatch(calls[0].input.systemPrompt, /Raw event content|local-workspace|conversation\.created/u);

  const drift = await awaitingApproval('00000000-0000-4000-8000-000000000002');
  host.close();
  skill('Follow the modified skill.');
  host = open();
  approve(drift);
  const refused = await until(() => why(drift.runId), value => value.result.status === 'failed');
  assert.ok(refused.steps.some(step => step.detail === 'model-request-drift'));
  assert.equal(refused.conversationId, null);
  assert.equal(calls.length, 1);

  const claimed = await awaitingApproval('00000000-0000-4000-8000-000000000003');
  interrupt = true;
  approve(claimed);
  await until(() => calls.length, count => count === 2);
  host.close();
  const ledger = new DatabaseSync(join(runtime, 'automation.sqlite'));
  try { ledger.prepare('UPDATE automation_execution_runs SET lease_until = 0 WHERE run_id = ?').run(claimed.runId); }
  finally { ledger.close(); }
  host = open();
  const parked = await until(() => why(claimed.runId), value => value.result.status === 'parked');
  assert.ok(parked.steps.some(step => step.detail === 'external-outcome-unknown'));
  assert.equal(calls.length, 2);

  const unregistered = join(scratch, 'unregistered');
  mkdirSync(unregistered);
  source('00000000-0000-4000-8000-000000000004', unregistered);
  await until(overview, value => value.runs.length === 4 && value.runs.some(run => run.state === 'failed' && run.id !== drift.runId));
  assert.equal(overview().approvals.length, 0);
  assert.equal(calls.length, 2);

  const denied = await awaitingApproval('00000000-0000-4000-8000-000000000005');
  host.decide(actor, denied.digest, { runId: denied.runId, stepId: denied.stepId, decision: 'reject' });
  assert.equal(why(denied.runId).result.status, 'failed');
  assert.equal(why(denied.runId).conversationId, null);

  const credentialsChanged = await awaitingApproval('00000000-0000-4000-8000-000000000007');
  apiKey = 'fixture-changed-key';
  approve(credentialsChanged);
  assert.ok((await until(() => why(credentialsChanged.runId), value => value.result.status === 'failed')).steps
    .some(step => step.detail === 'model-request-drift'));
  assert.equal(calls.length, 2);
  apiKey = '';
  baseUrl = 'https://provider.invalid/v1';
  source('00000000-0000-4000-8000-000000000008');
  await until(overview, value => value.runs.length === 7 && value.runs.filter(run => run.state === 'failed').length === 5);
  assert.equal(overview().approvals.length, 0);
  assert.equal(calls.length, 2);
  baseUrl = 'http://127.0.0.1:44229/v1';

  replaceSupervisorPolicy(store, 1, { ...defaultSupervisorPolicy(), modelAllowlist: [model.id] });
  source('00000000-0000-4000-8000-000000000006');
  await until(overview, value => value.runs.length === 8 && value.runs.filter(run => run.state === 'failed').length === 6);
  assert.equal(overview().approvals.length, 0);
  assert.equal(calls.length, 2);
});
