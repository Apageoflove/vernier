/** Exercise the authenticated dispatcher adapter against real work item and chat rows. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ChatHttpHelpers } from '../../src/chat/http.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { openChatStore } from '../../src/chat/store.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import { createWorkItemsHttp } from '../../src/chat/work-items-http.ts';
import type { WorkItemCheckRun } from '../../src/chat/work-items.ts';
import { tmpRoot } from '../helpers/platform.ts';

const tasks = [
  { kind: 'task', id: 'original-1', originalText: '保留任务原话', doneWhen: '验证文件内容' },
  { kind: 'task', id: 'original-2', originalText: '验证第二步', doneWhen: '运行回归测试' },
  { kind: 'check', id: 'check-1', taskId: 'original-1', originalText: '检查文件', doneWhen: '结果一致' },
  { kind: 'check', id: 'check-2', taskId: 'original-2', originalText: '检查回归', doneWhen: '退出码为零' },
];
const stamp = '2026-12-11T00:00:00.000Z';

/** Give the adapter the real store and the same checked request/response seam as the chat router. */
function fixture(t: TestContext) {
  const temp = realpathSync(tmpRoot);
  const runtime = mkdtempSync(join(temp, 'work-items-http-'));
  const store = openChatStore(runtime);
  t.after(() => {
    store.db.close();
    assert.equal(dirname(realpathSync(runtime)), temp);
    rmSync(runtime, { recursive: true, force: true, maxRetries: 5 });
  });
  const projects = projectStore(store.db);
  const alpha = projects.insert({ path: join(runtime, 'alpha') });
  const beta = projects.insert({ path: join(runtime, 'beta') });
  const restricted = projects.insert({ path: join(runtime, 'restricted') });
  const runs = new Map<string, WorkItemCheckRun>();
  const handle = createWorkItemsHttp({ store, canAccessProject: project => project.id !== restricted.id,
    readCheckRun: runId => runs.get(runId) });

  /** Invoke only the route adapter, after the surrounding dispatcher would check authentication. */
  async function route(path: string, method = 'GET', body: Record<string, unknown> = {}) {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = method;
    let payload: unknown;
    const helpers: ChatHttpHelpers = {
      readJson: async () => body, send: async value => { payload = value; },
      async call(operation) { return await operation(); },
      fail(status, message) { throw Object.assign(new Error(message), { status }); },
      securityHeaders() {},
    };
    try {
      const handled = await handle(path, req, helpers);
      return { status: handled ? 200 : 404, payload };
    } catch (error) {
      if (!(error instanceof Error) || !('status' in error)) throw error;
      return { status: error.status, payload: { error: error.message } };
    } finally {
      socket.destroy();
    }
  }
  return { store, alpha, beta, restricted, route, runs };
}

/** Supply only the fields persisted by a completed chat round that ran a check. */
function verifiedTurn(project: string, overrides: Partial<Turn> = {}): { conversation: Conversation; turn: Turn } {
  const conversation: Conversation = {
    id: randomUUID(), title: '真实检查来源', project, mode: 'chat', modelId: null,
    permission: 'ask', createdAt: stamp, updatedAt: stamp, lastStatus: 'idle',
    thinking: 'medium', pinned: false, archived: false, origin: 'user', unread: false,
  };
  const turn: Turn = {
    id: randomUUID(), conversationId: conversation.id, userText: '逐项核对', modelId: null, status: 'done',
    attachments: [], usage: null, startedAt: stamp, endedAt: stamp, undone: false, blocks: [],
    verification: { state: 'none', checks: [{ toolId: 'check-tool', command: 'fixture check', exitCode: 0 }] },
    ...overrides,
  };
  return { conversation, turn };
}

/** Store a genuine fixture round under its registered project before exercising evidence routes. */
function persistTurn(env: ReturnType<typeof fixture>, project: string, overrides: Partial<Turn> = {}) {
  const { conversation, turn } = verifiedTurn(project, overrides);
  env.store.saveConversation(conversation);
  env.store.saveTurn(turn);
  return { conversation, turn };
}

test('list, preview, and approval require an exact scoped request and keep replays idempotent', async t => {
  const { alpha, beta, restricted, route } = fixture(t);
  const base = `/api/chat/work-items/${alpha.id}`;
  assert.deepEqual(await route(base), { status: 200, payload: { items: [] } });
  assert.equal((await route(`/api/chat/work-items/${restricted.id}`)).status, 403);
  assert.equal((await route('/api/chat/work-items/unregistered')).status, 403);
  assert.equal((await route('/api/chat/work-items/%2Fescape')).status, 400);
  assert.equal((await route(base, 'POST')).status, 405);

  const input = { requestId: 'new', expectedRevision: 0, change: { kind: 'create', title: '待确认', tasks } };
  const preview = await route(base + '/revisions', 'POST', input);
  assert.equal(preview.status, 200);
  assert.ok(preview.payload && typeof preview.payload === 'object' && 'itemId' in preview.payload);
  const { itemId } = preview.payload;
  assert.equal(typeof itemId, 'string');
  assert.ok('status' in preview.payload && preview.payload.status === 'pending');
  assert.deepEqual(await route(base + '/revisions/new'), preview);
  assert.equal((await route(base + `/items/${itemId}`)).status, 404);
  assert.equal((await route(base + '/revisions/new/approve', 'POST')).status, 400);
  assert.equal((await route(base + '/revisions/new/approve', 'POST', { confirmed: true, expectedRevision: 1 })).status, 400);
  assert.equal((await route(`/api/chat/work-items/${beta.id}/revisions/new/approve`, 'POST', { confirmed: true })).status, 404);

  const approved = await route(base + '/revisions/new/approve', 'POST', { confirmed: true });
  assert.equal(approved.status, 200);
  assert.deepEqual(await route(base + '/revisions/new/approve', 'POST', { confirmed: true }), approved);
  assert.equal((await route(base + `/items/${itemId}`)).status, 200);
  assert.equal((await route(`/api/chat/work-items/${beta.id}/items/${itemId}`)).status, 404);
  assert.deepEqual(await route(`/api/chat/work-items/${beta.id}`), { status: 200, payload: { items: [] } });
});

test('acceptance requires a persisted host run bound to every scope field and the current revision', async t => {
  const env = fixture(t);
  const { alpha, beta, route, runs } = env;
  const unscoped = persistTurn(env, alpha.path);
  const base = `/api/chat/work-items/${alpha.id}`;
  const evidence = await route(base + '/evidence');
  assert.equal(evidence.status, 200);
  const picker = (evidence.payload as { evidence: { turnId: string; result: string }[] }).evidence;
  assert.equal(picker.length, 1);
  assert.equal(picker[0]?.turnId, unscoped.turn.id);
  assert.equal(picker[0]?.result, 'command-exit-zero');

  const created = await route(base + '/revisions', 'POST', {
    requestId: 'new', expectedRevision: 0, change: { kind: 'create', title: '证据门禁', tasks },
  });
  assert.ok(created.payload && typeof created.payload === 'object' && 'itemId' in created.payload);
  const itemId = created.payload.itemId;
  assert.ok(typeof itemId === 'string');
  const confirmed = { confirmed: true };
  assert.equal((await route(base + '/revisions/new/approve', 'POST', confirmed)).status, 200);
  const detail = `${base}/items/${itemId}`;
  const accept = `${detail}/tasks/original-1/accept`;
  const acceptance = { expectedRevision: 1, runId: 'scoped-host-run' };
  const run: WorkItemCheckRun = { projectId: alpha.id, itemId, taskId: 'original-1', checkTaskId: 'check-1',
    itemRevision: 1, command: 'fixture verification', exitCode: 0,
    sourceDigest: 'fixture-source-digest', protectionDigest: 'fixture-protection-digest' };
  assert.equal((await route(accept, 'POST', { ...acceptance, checkTaskId: 'check-1' })).status, 400);
  // A stored turnId cannot impersonate a runId; extra fields are rejected before evidence lookup.
  assert.equal((await route(accept, 'POST', { expectedRevision: 1, checkTaskId: 'check-1', turnId: unscoped.turn.id })).status, 400);
  assert.equal((await route(accept, 'POST', { ...acceptance, runId: unscoped.turn.id })).status, 404);
  assert.equal((await route(accept, 'POST', acceptance)).status, 404);
  for (const change of [{ projectId: beta.id }, { itemId: 'elsewhere' }, { taskId: 'original-2' },
    { checkTaskId: 'check-2' }, { itemRevision: 2 }, { exitCode: 1 }, { exitCode: null },
    { command: '' }, { sourceDigest: '' }, { protectionDigest: '' }]) {
    runs.set(acceptance.runId, { ...run, ...change });
    assert.equal((await route(accept, 'POST', acceptance)).status, 409, JSON.stringify(change));
  }
  runs.set(acceptance.runId, run);
  const recorded = await route(accept, 'POST', acceptance);
  assert.equal(recorded.status, 200);
  assert.deepEqual(await route(accept, 'POST', acceptance), recorded);
  assert.equal((await route(`${detail}/tasks/original-2/accept`, 'POST', acceptance)).status, 409);
  assert.doesNotMatch(JSON.stringify(recorded.payload), /fixture verification/);
  assert.match(JSON.stringify((await route(detail)).payload), /"acceptanceState":"accepted"/);

  assert.equal((await route(base + '/revisions', 'POST', {
    requestId: 'update', expectedRevision: 1, change: { kind: 'revise', itemId, title: '验收要求修订' },
  })).status, 200);
  assert.equal((await route(base + '/revisions/update/approve', 'POST', confirmed)).status, 200);
  const stale = await route(detail);
  assert.match(JSON.stringify(stale.payload), /"acceptanceState":"outdated"/);
  assert.match(JSON.stringify(stale.payload), /"acceptanceHistory":\[/);
  assert.match(JSON.stringify(stale.payload), /scoped-host-run/);
  assert.deepEqual(await route(accept, 'POST', acceptance), recorded);
  assert.equal((await route(accept, 'POST', { ...acceptance, expectedRevision: 2 })).status, 409);

  const close = await route(base + '/revisions', 'POST', {
    requestId: 'close', expectedRevision: 2, change: { kind: 'close', itemId },
  });
  assert.equal(close.status, 200);
  assert.equal((await route(base + '/revisions/close/approve', 'POST', confirmed)).status, 409);
  runs.set('fresh-host-run', { ...run, itemRevision: 2 });
  assert.equal((await route(accept, 'POST', { expectedRevision: 2, runId: 'fresh-host-run' })).status, 200);
  assert.equal((await route(base + '/revisions/close/approve', 'POST', confirmed)).status, 409);
  runs.set('another-host-run', { ...run, itemRevision: 2, taskId: 'original-2', checkTaskId: 'check-2' });
  assert.equal((await route(`${detail}/tasks/original-2/accept`, 'POST', { expectedRevision: 2, runId: 'another-host-run' })).status, 200);
  assert.equal((await route(base + '/revisions/close/approve', 'POST', confirmed)).status, 200);
  const closed = JSON.stringify((await route(detail)).payload);
  assert.match(closed, /"status":"closed"/);
  assert.match(closed, /"acceptanceState":"accepted"/);
  assert.match(closed, /fresh-host-run/);
  assert.match(closed, /scoped-host-run/);
});
