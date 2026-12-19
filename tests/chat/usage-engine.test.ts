/** End-to-end usage metering: a real engine run with a faux provider emits one usage_step per model step. */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import { reviewExtension } from '../../src/chat/review.ts';
import { usageLedger } from '../../src/chat/usage.ts';
import type { ChatEvent, ChatExtension, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-usage-engine-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

function catalog(faux: FauxProviderHandle): ModelCatalog {
  const info: ModelInfo = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime, id) => {
      assert.equal(id, info.id);
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(faux.provider);
      return r.getModel('faux', 'faux-1');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

let caseId = 0;
function setup(extensions: ChatExtension[] = []) {
  const dir = join(root, `case-${++caseId}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'faux-1', reasoning: true, input: ['text'] }] });
  const bus = createEventBus();
  const events: ChatEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  const engine = createChatEngine({ runtime, store, bus, models: catalog(faux), settings: () => settings, extensions });
  const conversation = engine.createConversation({ project, permission: 'auto-edit' });
  return { faux, bus, events, store, engine, conversation, settings };
}

const turnDone = (events: ChatEvent[]) => events.find((e) => e.type === 'turn' && e.turn.status === 'done');

async function until(fn: () => boolean, ms = 15000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('a turn with a tool call records one usage_step per model step with live summaries', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path: 'missing.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('读不到这个文件。')]),
  ]);
  await env.engine.send(env.conversation.id, { text: '读文件' });
  await until(() => !!turnDone(env.events));
  const steps = env.events.filter((e) => e.type === 'usage_step');
  assert.equal(steps.length, 2);
  assert.ok(steps.every((e) => e.type === 'usage_step' && e.summary.conversationId === env.conversation.id));
  const [one, two] = steps.map((e) => (e.type === 'usage_step' ? e : null));
  assert.deepEqual([one?.step.step, two?.step.step], [1, 2]);
  const billed = (s: { input: number; cacheRead: number; cacheWrite: number }) => s.input + s.cacheRead + s.cacheWrite;
  assert.ok(billed(one!.step) > 0 && one!.step.llmMs !== null && one!.step.ttftMs !== null);
  assert.ok(billed(two!.step) > 0 && two!.step.toolMs >= 0);
  assert.equal(one!.summary.steps, 1);
  assert.equal(two!.summary.steps, 2);
  assert.equal(two!.summary.turns, 1);
  assert.equal(two!.summary.context?.contextWindow, 128000);
  assert.equal(two!.summary.context?.windowKnown, true);
  assert.ok(two!.summary.context!.usedTokens! > 0);
  // Rows persist in the store's database.
  const persisted = usageLedger(env.store.db).summary(env.conversation.id, { contextWindow: 128000 });
  assert.equal(persisted.steps, 2);
  await env.engine.close();
  env.store.db.close();
});

test('a plain text turn still emits usage_live while streaming', async () => {
  const env = setup();
  env.faux.setResponses([fauxAssistantMessage([fauxText('好'.repeat(200))])]);
  await env.engine.send(env.conversation.id, { text: '打个招呼' });
  await until(() => !!turnDone(env.events));
  assert.ok(env.events.some((e) => e.type === 'usage_live'));
  const last = env.events.filter((e) => e.type === 'usage_step').at(-1);
  assert.ok(last?.type === 'usage_step' && last.summary.output > 0);
  await env.engine.close();
  env.store.db.close();
});

test('a turn budget waits before dispatch and approval resumes the same request once', async () => {
  const env = setup();
  try {
    assert.equal(env.settings.engine.turnBudgetTokens, 0);
    env.settings.engine.turnBudgetTokens = 1;
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('read', { path: 'missing' }), { stopReason: 'toolUse' }), fauxAssistantMessage('observed')]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: 'read' });
    const pending = () => env.store.getTurn(turnId)?.blocks.find(b => b.kind === 'approval' && b.decision === 'pending');
    await until(() => !!pending());
    const card = pending(); assert.ok(card?.kind === 'approval');
    assert.equal(card.toolName, 'turn_budget');
    assert.equal(env.faux.state.callCount, 1);
    assert.equal(usageLedger(env.store.db).steps(env.conversation.id).length, 1);
    env.engine.resolveApproval(card.approvalId, 'allow');
    await until(() => !!turnDone(env.events), 4000).catch(() => { throw Error(JSON.stringify(env.store.getTurn(turnId)?.blocks)); });
    assert.equal(env.faux.state.callCount, 2);
    assert.deepEqual(usageLedger(env.store.db).steps(env.conversation.id).map(s => [s.turnId, s.step]), [[turnId, 1], [turnId, 2]]);
  } finally { await env.engine.close(); env.store.db.close(); }
});

test('main, Agent and deferred review keep separate reported usage while another turn runs', async () => {
  const env = setup([subagentExtension({ throttleMs: 0 }), reviewExtension()]);
  let completeReview!: () => void;
  const wait = new Promise<void>(resolve => { completeReview = resolve; });
  let reviewing = false;
  try {
    env.settings.learning.correctionsOnly = true;
    env.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('Agent', { description: 'check', subagent_type: 'explore', task: 'inspect', done_means: 'report' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('RESULT: PASS'), fauxAssistantMessage('observed'),
      async () => { reviewing = true; await wait; return fauxAssistantMessage('无需保存。'); },
      fauxAssistantMessage('second'),
    ]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '错了，请检查' });
    await until(() => reviewing);
    assert.ok(turnDone(env.events), JSON.stringify(env.store.getTurn(turnId)?.blocks));
    const second = await env.engine.runToCompletion(env.conversation.id, {text:'hello'});
    completeReview();
    const ledger = usageLedger(env.store.db);
    await until(() => ledger.steps(env.conversation.id).some(s => s.stage === 'review'));
    const steps = ledger.steps(env.conversation.id).filter(s => s.turnId === turnId);
    assert.deepEqual(steps.map(s => s.stage), ['main', 'child', 'main', 'review']);
    const tokens = (s: typeof steps[number]) => s.input + s.output + s.cacheRead + s.cacheWrite;
    const u = env.store.getTurn(turnId)!.usage!;
    assert.deepEqual([u.totalTokens, u.childTokens, u.reviewTokens], [tokens(steps[0]!) + tokens(steps[2]!), tokens(steps[1]!), tokens(steps[3]!)]);
    assert.ok(env.events.some(e => e.type === 'usage' && e.turnId === turnId && e.usage.reviewTokens === u.reviewTokens));
    assert.equal(second.turn.usage?.reviewTokens, undefined);
    const card = env.store.getTurn(turnId)!.blocks.find(b => b.kind === 'subagent');
    assert.ok(card?.kind === 'subagent');
    assert.deepEqual([card.startupTokens, card.totalTokens], [steps[1]!.input + steps[1]!.cacheRead + steps[1]!.cacheWrite, u.childTokens]);
    assert.equal(ledger.periodTokens(new Date(Date.now() - 7 * 86400_000), 'review'), u.reviewTokens);
    assert.equal(ledger.summary(env.conversation.id).todayTokens, ledger.steps(env.conversation.id).reduce((n,s) => n + tokens(s), 0));
    assert.ok(steps.every(s => s.cost === null));
  } finally { completeReview(); await env.engine.close(); env.store.db.close(); }
});

test('a budget-blocked automatic review can run once manually after increasing the budget', async () => {
  const review = reviewExtension();
  const env = setup([review]);
  try {
    env.settings.engine.turnBudgetTokens = 1;
    env.faux.setResponses([fauxAssistantMessage('收到'), fauxAssistantMessage('无需保存。')]);
    const { turn } = await env.engine.runToCompletion(env.conversation.id, { text: '错了' });
    await review.idle();
    const ledger = usageLedger(env.store.db);
    assert.equal(env.faux.state.callCount, 1);
    assert.equal(ledger.steps(env.conversation.id).length, 1);
    env.settings.engine.turnBudgetTokens = 0;
    const ctx = env.engine.extensionContext!(env.conversation.id, turn.id);
    const summary = { turn, assistantText: '收到', toolCount: 0, userTurnIndex: 1 };
    assert.equal((await review.reviewNow(ctx, summary)).outcome, 'nothing');
    assert.equal((await review.reviewNow(ctx, summary)).outcome, 'skipped:already-reviewed');
    assert.deepEqual(ledger.steps(env.conversation.id).map(s => s.stage), ['main', 'review']);
    assert.equal(env.faux.state.callCount, 2);
  } finally { await env.engine.close(); env.store.db.close(); }
});

test('denying a budget pause dispatches nothing and continue reuses the same turn', async () => {
  const env = setup();
  try {
    env.settings.engine.turnBudgetTokens = 1;
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('read', { path: 'missing' }), { stopReason: 'toolUse' }), fauxAssistantMessage('继续后的答复')]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '读文件' });
    const pending = () => env.store.getTurn(turnId)?.blocks.find(b => b.kind === 'approval' && b.decision === 'pending');
    await until(() => !!pending());
    const approval = pending(); assert.ok(approval?.kind === 'approval');
    env.engine.resolveApproval(approval.approvalId, 'deny');
    await until(() => env.store.getTurn(turnId)?.status === 'aborted');
    assert.equal(env.faux.state.callCount, 1);
    assert.equal(usageLedger(env.store.db).steps(env.conversation.id).length, 1);
    env.settings.engine.turnBudgetTokens = 0;
    assert.equal((await env.engine.continue(env.conversation.id)).turnId, turnId);
    await until(() => env.store.getTurn(turnId)?.status === 'done');
    assert.equal(env.faux.state.callCount, 2);
    assert.equal(usageLedger(env.store.db).steps(env.conversation.id).length, 2);
  } finally { await env.engine.close(); env.store.db.close(); }
});

test('two child sessions and the main continuation share one budget approval', async () => {
  const env = setup();
  let release!: () => void;
  const waitForAll = new Promise<void>(resolve => { release = resolve; });
  const reply = async () => { await waitForAll; return fauxAssistantMessage('observed'); };
  try {
    env.settings.engine.turnBudgetTokens = 1;
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('read', {path:'missing'}), {stopReason:'toolUse'}), reply, reply, reply]);
    const { turnId } = await env.engine.send(env.conversation.id, {text:'read'});
    const pending = () => env.store.getTurn(turnId)?.blocks.find(b => b.kind === 'approval' && b.decision === 'pending');
    await until(() => !!pending());
    const ctx = env.engine.extensionContext!(env.conversation.id, turnId);
    const child = () => ctx.spawnChild({systemPrompt:'Reply briefly.', prompt:'inspect', tools:[], cwd:env.conversation.project, permission:'ask', modelId:'faux/faux-1'});
    const both = Promise.all([child(), child()]);
    const card = pending(); assert.ok(card?.kind === 'approval');
    env.engine.resolveApproval(card.approvalId, 'allow');
    await until(() => env.faux.state.callCount === 4);
    release();
    const results = await both;
    await until(() => !!turnDone(env.events));
    const turn = env.store.getTurn(turnId)!;
    assert.equal(turn.blocks.filter(b => b.kind === 'approval').length, 1);
    assert.equal(turn.usage!.childTokens, results.reduce((n,c) => n + c.usage!.totalTokens, 0));
    const stages = usageLedger(env.store.db).steps(env.conversation.id).map(s => s.stage).sort();
    assert.deepEqual(stages, ['child', 'child', 'main', 'main']);
  } finally { release(); await env.engine.close(); env.store.db.close(); }
});

test('a partially executed background review resumes at its next request', async () => {
  const review = reviewExtension();
  const env = setup([review]);
  try {
    env.faux.setResponses([fauxAssistantMessage('收到'), () => {
      env.settings.engine.turnBudgetTokens = 1;
      return fauxAssistantMessage(fauxToolCall('skill_view', {name:'missing'}), {stopReason:'toolUse'});
    }, fauxAssistantMessage('无需保存。')]);
    const { turn } = await env.engine.runToCompletion(env.conversation.id, {text:'错了'});
    const pending = () => env.store.getTurn(turn.id)?.blocks.find(b => b.kind === 'approval' && b.decision === 'pending');
    await until(() => !!pending());
    const card = pending(); assert.ok(card?.kind === 'approval');
    assert.equal(env.faux.state.callCount, 2);
    env.engine.resolveApproval(card.approvalId,'allow');
    await review.idle();
    const steps = usageLedger(env.store.db).steps(env.conversation.id);
    assert.deepEqual(steps.map(s => s.stage), ['main','review','review']);
    assert.equal(env.faux.state.callCount, 3);
    assert.equal(env.store.getTurn(turn.id)?.status, 'done');
  } finally { await env.engine.close(); env.store.db.close(); }
});
