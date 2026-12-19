/** Historical compatibility: legacy evidence source projection, strict runId acceptance, and unavailable projects. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ChatHttpHelpers } from '../../src/chat/http.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { openChatStore } from '../../src/chat/store.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import { createWorkItemCheckService } from '../../src/chat/work-item-check-service.ts';
import { createWorkItemsHttp } from '../../src/chat/work-items-http.ts';
import { tmpRoot } from '../helpers/platform.ts';

const tasks = [
  { kind: 'task', id: 'task-1', originalText: '交付输出', doneWhen: '检查通过' },
  { kind: 'check', id: 'check-1', taskId: 'task-1', originalText: '运行检查', doneWhen: '退出码为零' },
] as const;
const stamp = '2026-12-12T00:00:00.000Z';

/** Own a real project, its chat store, and one approved item; the checker port stays unassembled. */
function fixture(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpRoot, 'http-compat-')));
  const runtime = join(base, 'runtime');
  const projectRoot = join(base, 'project');
  fs.mkdirSync(runtime);
  fs.mkdirSync(projectRoot);
  fs.writeFileSync(join(projectRoot, 'source.ts'), 'export const value = 1;\n');
  const store = openChatStore(runtime);
  const project = projectStore(store.db).insert({ path: projectRoot });
  const service = createWorkItemCheckService({
    db: store.db, canAccessProject: candidate => candidate.id === project.id,
    runtimeRoot: runtime, protectionFiles: [], outputDirectories: [],
    environment: { platform: 'win32', arch: 'x64', nodeVersion: '24.16.0' },
  });
  const handle = createWorkItemsHttp({ store, canAccessProject: candidate => candidate.id === project.id,
    readCheckRun: service.readCheckRun, listCheckRuns: service.listCheckRuns });
  t.after(() => {
    store.db.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  return { base, runtime, projectRoot, store, project, service, handle };
}

/** Invoke the adapter exactly as the authenticated dispatcher would. */
async function route(handle: ReturnType<typeof createWorkItemsHttp>, path: string, method = 'GET', body: Record<string, unknown> = {}) {
  const socket = new Socket();
  const request = new IncomingMessage(socket);
  request.method = method;
  let payload: unknown;
  const helpers: ChatHttpHelpers = {
    readJson: async () => body, send: async value => { payload = value; },
    async call(operation) { return await operation(); },
    fail(status, message) { throw Object.assign(new Error(message), { status }); },
    securityHeaders() {},
  };
  try {
    const handled = await handle(path, request, helpers);
    return { status: handled ? 200 : 404, payload };
  } catch (error) {
    if (!(error instanceof Error) || !('status' in error)) throw error;
    return { status: (error as { status: number }).status, payload: { error: error.message } };
  } finally {
    socket.destroy();
  }
}

/** Persist one genuine stored round under the project, as the historical picker would have seen it. */
function persistTurn(env: ReturnType<typeof fixture>, overrides: Partial<Turn> = {}) {
  const conversation: Conversation = {
    id: randomUUID(), title: '历史检查轮次', project: env.projectRoot, mode: 'chat', modelId: null,
    permission: 'ask', createdAt: stamp, updatedAt: stamp, lastStatus: 'idle',
    thinking: 'medium', pinned: false, archived: false, origin: 'user', unread: false,
  };
  const turn: Turn = {
    id: randomUUID(), conversationId: conversation.id, userText: '逐项核对', modelId: null, status: 'done',
    attachments: [], usage: null, startedAt: stamp, endedAt: stamp, undone: false, blocks: [],
    verification: { state: 'passed', checks: [{ toolId: 'check-tool', command: 'fixture check', exitCode: 0 }] },
    ...overrides,
  };
  env.store.saveConversation(conversation);
  env.store.saveTurn(turn);
  return { conversation, turn };
}

/** Approve the fixture item through the public revision flow. */
async function approveItem(env: ReturnType<typeof fixture>) {
  const base = `/api/chat/work-items/${env.project.id}`;
  const created = await route(env.handle, base + '/revisions', 'POST', {
    requestId: 'create', expectedRevision: 0, change: { kind: 'create', title: '兼容事项', tasks: [...tasks] },
  });
  assert.equal(created.status, 200);
  const itemId = (created.payload as { itemId: string }).itemId;
  assert.equal((await route(env.handle, base + '/revisions/create/approve', 'POST', { confirmed: true })).status, 200);
  return { base, itemId, detail: `${base}/items/${itemId}`, accept: `${base}/items/${itemId}/tasks/task-1/accept` };
}

test('legacy evidence picker and receipt source project stored rounds for review only', async t => {
  const env = fixture(t);
  const { base, itemId, detail } = await approveItem(env);
  const { conversation, turn } = persistTurn(env);

  const picker = await route(env.handle, base + '/evidence');
  assert.equal(picker.status, 200);
  const evidence = (picker.payload as { evidence: { turnId: string; result: string }[] }).evidence;
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0]?.turnId, turn.id);
  assert.equal(evidence[0]?.result, 'verified');

  // Seed a historical legacy receipt exactly as the old acceptance path recorded it.
  env.store.db.prepare(`UPDATE work_item_tasks SET accepted_check_id='check-1', evidence_ref=?,
    accepted_revision=1, accepted_at=? WHERE project_id=? AND item_id=? AND id='task-1'`)
    .run(`chat-turn:${turn.id}`, stamp, env.project.id, itemId);
  const projected = await route(env.handle, detail);
  assert.equal(projected.status, 200);
  const payload = projected.payload as {
    acceptances: { provenance: string; source: { turnId: string; conversationId: string; result: string } | null }[];
    item: { tasks: { kind: string; acceptanceState?: string; accepted?: boolean }[] };
  };
  const legacy = payload.acceptances.find(entry => entry.provenance === 'legacy');
  assert.ok(legacy?.source);
  assert.equal(legacy.source.turnId, turn.id);
  assert.equal(legacy.source.conversationId, conversation.id);
  assert.equal(legacy.source.result, 'verified');
  const task = payload.item.tasks.find(entry => entry.kind === 'task');
  assert.equal(task?.acceptanceState, 'unverified');
  assert.equal(task?.accepted, false);

  // A withdrawn round keeps the receipt readable but its source resolves to null.
  env.store.saveTurn({ ...turn, withdrawnAt: stamp });
  const withdrawn = await route(env.handle, detail);
  const withdrawnLegacy = (withdrawn.payload as { acceptances: { provenance: string; source: unknown }[] })
    .acceptances.find(entry => entry.provenance === 'legacy');
  assert.equal(withdrawnLegacy?.source, null);
  assert.equal((await route(env.handle, base + '/evidence')).status, 200);
  assert.deepEqual((await route(env.handle, base + '/evidence')).payload, { evidence: [] });
});

test('POST accept strictly requires expectedRevision and runId; a stored turnId can never impersonate a run', async t => {
  const env = fixture(t);
  const { accept, detail } = await approveItem(env);
  const { turn } = persistTurn(env);

  assert.equal((await route(env.handle, accept, 'POST', { expectedRevision: 1, checkTaskId: 'check-1', turnId: turn.id })).status, 400);
  assert.equal((await route(env.handle, accept, 'POST', { expectedRevision: 1, runId: turn.id })).status, 404);
  assert.equal((await route(env.handle, accept, 'POST', { expectedRevision: 1, runId: turn.id, turnId: turn.id })).status, 400);
  assert.equal((await route(env.handle, accept, 'POST', { expectedRevision: 1 })).status, 400);
  assert.equal((await route(env.handle, accept, 'POST', { runId: turn.id })).status, 400);
  const after = await route(env.handle, detail);
  const task = (after.payload as { item: { tasks: { kind: string; acceptanceState?: string }[] } })
    .item.tasks.find(entry => entry.kind === 'task');
  assert.equal(task?.acceptanceState, 'pending');
});

test('a vanished project path still returns the formal ledger but issuance fails closed', async t => {
  const env = fixture(t);
  const { base, itemId, detail } = await approveItem(env);
  assert.equal((await route(env.handle, detail)).status, 200);
  assert.equal((await route(env.handle, base)).status, 200);

  fs.rmSync(env.projectRoot, { recursive: true, force: true });
  const list = await route(env.handle, base);
  assert.equal(list.status, 200);
  // The formal ledger still returns the item list; the vanished path does not throw.
  assert.ok(Array.isArray((list.payload as { items: unknown[] }).items));
  const got = await route(env.handle, detail);
  assert.equal(got.status, 200);
  const evidence = await route(env.handle, base + '/evidence');
  assert.equal(evidence.status, 200);

  // Issuance fails closed while the project directory is unavailable; no run is written.
  const scope = { projectId: env.project.id, itemId, taskId: 'task-1', checkTaskId: 'check-1', itemRevision: 1 };
  await assert.rejects(() => env.service.runCheck(scope, { argv: [process.execPath, '-e', 'process.exit(0)'] }),
    /port|assembled/i);
  assert.equal(env.service.listCheckRuns({ projectId: env.project.id, itemId }).length, 0);
});
