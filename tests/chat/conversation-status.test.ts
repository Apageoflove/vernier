/** Verify the conversation status view over persisted turns and an offline engine stream. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, loadSettings, openChatStore } from '../../src/chat/store.ts';
import type { Conversation, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const stamp = '2026-12-10T08:00:00.000Z';

/** Use an isolated runtime and Pi's in-process provider without network access. */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpRoot, 'conversation-status-'));
  const project = join(dir, 'project');
  const runtime = join(dir, 'runtime');
  mkdirSync(project);
  writeFileSync(join(project, 'fixture.txt'), 'offline tool evidence');
  const store = openChatStore(runtime);
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{ id: 'status', contextWindow: 128000 }] });
  const info: ModelInfo = { id: 'fake/status', label: 'Status', source: 'custom', providerId: 'fake', api: 'openai-completions',
    toolCall: true, reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const models: ModelCatalog = {
    list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async (rt) => { assert.ok(rt instanceof ModelRuntime); rt.registerNativeProvider(faux.provider); return rt.getModel('fake', 'status'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  let engine: ReturnType<typeof createChatEngine> | undefined;
  t.after(async () => {
    await engine?.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    bus, faux, project, settings, store,
    start: () => engine = createChatEngine({ runtime, store, bus, models, settings: settings.get }),
  };
}

/** Seed the stored shape from before the feature existed. */
function seedConversation(f: ReturnType<typeof fixture>, id: string, lastStatus: Conversation['lastStatus'] = 'idle') {
  f.store.saveConversation({ id, lastStatus, project: f.project, title: id, modelId: null, mode: 'chat',
    permission: 'ask', thinking: 'medium', origin: 'user', pinned: false, archived: false, unread: true, createdAt: stamp, updatedAt: stamp });
}

/** Save visible and hidden history in transcript order, which can differ from timestamp order. */
function seedTurn(f: ReturnType<typeof fixture>, conversationId: string, suffix: string, patch: Partial<Turn> = {}) {
  f.store.saveTurn({ id: `${conversationId}-${suffix}`, conversationId, userText: 'fixture', status: 'done',
    attachments: [], modelId: null, blocks: [], usage: null, startedAt: stamp, endedAt: stamp, undone: false, ...patch });
}

test('bootstrap derives status from the newest visible stored turn, including recovered history', t => {
  const f = fixture(t);
  const expectIdle: Array<[string, Partial<Turn>]> = [
    ['incomplete', { status: 'incomplete' }],
    ['aborted', { status: 'aborted' }],
    ['unconfirmed', { outcome: 'unconfirmed' }],
    ['unverified', { verification: { state: 'unverified', checks: [] } }],
    ['failed-check', { verification: { state: 'failed', checks: [] } }],
    ['undone', { undone: true }],
  ];
  for (const [id, patch] of expectIdle) {
    seedConversation(f, id);
    seedTurn(f, id, 'older');
    seedTurn(f, id, 'latest', { startedAt: '2026-12-09T08:00:00.000Z', ...patch });
    seedTurn(f, id, 'hidden', { hidden: true });
  }
  seedConversation(f, 'completed');
  seedTurn(f, 'completed', 'visible');
  seedTurn(f, 'completed', 'hidden', { status: 'incomplete', hidden: true });
  seedConversation(f, 'empty');
  seedConversation(f, 'errored', 'error');
  seedTurn(f, 'errored', 'visible', { status: 'error' });
  seedConversation(f, 'recovered', 'awaiting-answer');
  seedTurn(f, 'recovered', 'older');
  seedTurn(f, 'recovered', 'running', { status: 'running', endedAt: null, blocks: [
    { kind: 'question', id: 'q', questionId: 'old-question', question: 'still here?' },
  ] });
  f.settings.update({ features: { conversationStatus: true } });
  const engine = f.start();

  const byId = new Map(engine.listConversations().map(c => [c.id, c]));
  for (const id of [...expectIdle.map(([id]) => id), 'recovered', 'empty']) {
    assert.deepEqual(byId.get(id)?.statusView, { kind: 'idle' }, id);
  }
  assert.deepEqual(byId.get('completed')?.statusView, { kind: 'done' });
  assert.deepEqual(byId.get('errored')?.statusView, { kind: 'error' });
  assert.equal(f.store.getConversation('recovered')?.lastStatus, 'idle');
  assert.equal(f.store.getTurn('recovered-running')?.status, 'aborted');
  assert.equal(f.store.getConversation('completed')?.statusView, undefined);
  for (const [id, c] of byId) assert.deepEqual(engine.getConversation(id).conversation.statusView, c.statusView, id);
});

test('reading and renaming a finished conversation return and stream the same opt-in status', t => {
  const f = fixture(t);
  seedConversation(f, 'legacy');
  seedTurn(f, 'legacy', 'done');
  const engine = f.start();
  assert.equal(engine.listConversations()[0]?.statusView, undefined);
  assert.equal(engine.getConversation('legacy').conversation.statusView, undefined);

  f.settings.update({ features: { conversationStatus: true } });
  const marked = engine.updateConversation('legacy', { unread: false });
  const renamed = engine.updateConversation('legacy', { title: '已改名' });
  assert.equal(marked.unread, false);
  assert.equal(renamed.title, '已改名');
  for (const c of [marked, renamed, engine.listConversations()[0], engine.getConversation('legacy').conversation]) {
    assert.deepEqual(c?.statusView, { kind: 'done' });
    assert.equal(c?.lastStatus, 'idle');
  }
  const enabledEvents = f.bus.since(0).flatMap(e => e.type === 'conversation' ? [e.conversation] : []);
  assert.deepEqual(enabledEvents, [marked, renamed]);
  assert.equal(f.store.getConversation('legacy')?.statusView, undefined);

  f.settings.update({ features: { conversationStatus: false } });
  const final = engine.updateConversation('legacy', { title: '关闭后' });
  assert.equal(final.statusView, undefined);
  assert.equal(engine.listConversations()[0]?.statusView, undefined);
  assert.deepEqual(engine.getConversation('legacy').conversation, final);
  const event = f.bus.since(0).at(-1);
  assert.equal(event?.type, 'conversation');
  assert.deepEqual(event.conversation, final);
});

test('stream projects running, approvals, questions and completion without changing legacy fields', async t => {
  const f = fixture(t);
  f.settings.update({ features: { conversationStatus: true } });
  const engine = f.start();
  const c = engine.createConversation({ project: f.project, modelId: 'fake/status', permission: 'ask' });
  assert.deepEqual(c.statusView, { kind: 'idle' });
  f.faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('write', { path: 'pending.txt', content: 'requires approval' }),
      fauxToolCall('ask_user', { question: '继续吗？' }),
    ], { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('read', { path: 'fixture.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('已读取。'), fauxAssistantMessage('已读取。'),
  ]);
  const { turnId } = await engine.send(c.id, { text: '检查 fixture.txt' });
  const views = () => f.bus.since(0).flatMap(e => e.type === 'conversation' && e.conversation.id === c.id ? [e.conversation] : []);
  // Pi prepares guarded tool calls before executing the question from the same batch.
  await t.waitFor(() => assert.equal(views().at(-1)?.statusView?.kind, 'awaiting-approval'), { timeout: 25000 });
  assert.ok(views().some(view => view.statusView?.kind === 'running'));
  const approvalView = views().at(-1)?.statusView;
  assert.ok(approvalView?.kind === 'awaiting-approval');
  const [approval] = approvalView.decisions;
  assert.deepEqual(approval, { kind: 'approval', turnId, requestId: approval?.requestId });
  assert.ok(approval.requestId);
  engine.resolveApproval(approval.requestId, 'deny');
  await t.waitFor(() => assert.equal(views().at(-1)?.statusView?.kind, 'awaiting-answer'), { timeout: 8000 });
  const questionView = views().at(-1)?.statusView;
  assert.ok(questionView?.kind === 'awaiting-answer');
  const [question] = questionView.decisions;
  assert.deepEqual(question, { kind: 'question', turnId, requestId: question?.requestId });
  assert.ok(question.requestId);
  assert.deepEqual(engine.listConversations()[0]?.statusView, questionView);
  assert.deepEqual(engine.getConversation(c.id).conversation.statusView, questionView);
  assert.equal(f.store.getConversation(c.id)?.lastStatus, 'awaiting-answer');
  await engine.send(c.id, { text: '继续' });
  await t.waitFor(() => assert.deepEqual(views().at(-1)?.statusView, { kind: 'done' }), { timeout: 10000 });
  assert.equal(engine.getConversation(c.id).turns.at(-1)?.status, 'done');
  assert.equal(f.store.getConversation(c.id)?.lastStatus, 'idle');
});
