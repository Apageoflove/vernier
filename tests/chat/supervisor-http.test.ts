import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import { defaultSupervisorPolicy, readSupervisorPolicy, replaceSupervisorPolicy } from '../../src/chat/supervisor-config.ts';
import { supervisorLedger, type SupervisorOwner } from '../../src/chat/supervisor-ledger.ts';
import { createSupervisor } from '../../src/chat/supervisor.ts';
import { pathKey } from '../../src/platform.ts';
import { startWorkbench, type WorkbenchController } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('supervisor HTTP requires a local capability and scopes grants and runs to the conversation', async t => {
  const scratch = mkdtempSync(join(tmpRoot, 'harness-supervisor-http-'));
  const project = join(scratch, 'shared project');
  const runtime = join(scratch, 'runtime');
  let store: ReturnType<typeof openChatStore> | undefined;
  let supervisor: ReturnType<typeof createSupervisor> | undefined;
  let server: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  t.after(async () => {
    await server?.close();
    await supervisor?.close();
    store?.db.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  mkdirSync(project);
  writeFileSync(join(project, 'owned.txt'), 'fixture\n');
  writeFileSync(join(scratch, 'outside.txt'), 'outside the project\n');
  const chatStore = store = openChatStore(runtime);
  const bus = createEventBus();
  const ownerId = 'owner';
  const otherId = 'other';
  const legacy = 'legacy-room';
  const now = new Date().toISOString();
  for (const id of [ownerId, otherId, legacy]) {
    chatStore.saveConversation({ id, project, title: id, modelId: null, mode: 'chat', permission: 'ask', thinking: 'medium',
      pinned: false, archived: false, origin: id === legacy ? 'assistant:maus-room:fixture' : 'user', createdAt: now, updatedAt: now, lastStatus: 'idle', unread: false });
  }
  supervisor = createSupervisor({
    store: chatStore, bus, runtime,
    async workspace() { assert.fail('HTTP authorization must not create a checkout'); },
    async workspaceDiff() { assert.fail('a denied handoff must not read the checkout'); },
  });
  const chat: Pick<ChatHttpContext, 'bus' | 'supervisor' | 'supervisorPolicy'> = { bus, supervisor, supervisorPolicy: {
    read: () => readSupervisorPolicy(chatStore),
    replace: (revision: number, value: unknown) => replaceSupervisorPolicy(chatStore, revision, value),
  } };
  const controller: WorkbenchController = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };
  server = await startWorkbench(controller, { port: 0, chat: chat as ChatHttpContext });
  const entry = new URL(server.url);
  const key = new URLSearchParams(entry.hash.slice(1)).get('key');
  assert.ok(key);
  const auth = { authorization: `Bearer ${key}` };
  const postHeaders = { origin: entry.origin, 'content-type': 'application/json' };
  const get = (path: string, headers: HeadersInit = auth) => fetch(entry.origin + path, { headers });
  const post = (path: string, value: unknown, headers: HeadersInit = { ...postHeaders, ...auth }) =>
    fetch(entry.origin + path, { method: 'POST', headers, body: JSON.stringify(value) });
  const json = async (request: Promise<Response>, status = 200) => {
    const response = await request;
    const body = await response.text();
    assert.equal(response.status, status, `${response.url}: ${body}`);
    return JSON.parse(body);
  };

  const policyPath = '/api/chat/supervisor/policy';
  const supervisorPath = (id: string) => `/api/chat/conversations/${id}/supervisor`;
  const grantPath = (id: string) => `${supervisorPath(id)}/writer-grant`;
  const handoffPath = (id: string) => `${supervisorPath(id)}/handoff`;
  const retryPath = (id: string) => `${supervisorPath(id)}/retry`;
  const model = 'fixture/local';
  const policy = { ...defaultSupervisorPolicy(), mode: 'auto', modelAllowlist: [model], tierModels: { T1: model, T2: 'inherit', T3: 'inherit' } };
  const policyUpdate = { expectedRevision: 0, policy };
  const grantUpdate = { expectedRevision: 0, paths: ['owned.txt'] };
  const emptyGrant = { revision: 0, paths: [] };

  await t.test('GET and POST require the server capability and POST requires the exact Origin', async () => {
    for (const path of [policyPath, grantPath(ownerId), supervisorPath(ownerId)]) await json(get(path, {}), 401);
    await json(post(policyPath, policyUpdate, postHeaders), 401);
    await json(post(grantPath(ownerId), grantUpdate, postHeaders), 401);
    await json(post(handoffPath(ownerId), { runId: 'fixture-run' }, postHeaders), 401);
    const retry = { runId: 'fixture-run', tier: 'T2' };
    await json(post(retryPath(ownerId), retry, postHeaders), 401);
    await json(post(retryPath(ownerId), retry, { ...auth, ...postHeaders, origin: 'http://example.invalid' }), 403);
    await json(get(retryPath(ownerId)), 405);
    await json(post(retryPath(ownerId), { ...retry, modelId: 'unapproved' }), 400);
    await json(post(retryPath(ownerId), { ...retry, tier: 'free-form' }), 400);
    await json(post(grantPath(ownerId), grantUpdate, { ...auth, ...postHeaders, origin: 'http://example.invalid' }), 403);
  });

  await t.test('policy starts at its defaults and rejects a stale replacement', async () => {
    assert.deepEqual(await json(get(policyPath)), { revision: 0, policy: defaultSupervisorPolicy() });
    const saved = { revision: 1, policy };
    assert.deepEqual(await json(post(policyPath, policyUpdate)), saved);
    await json(post(policyPath, { expectedRevision: 0, policy: { ...policy, mode: 'locked' } }), 409);
    assert.deepEqual(await json(get(policyPath)), saved);
  });

  await t.test('new supervisor routes reject writes for legacy-owned conversations', async () => {
    const path = join(runtime, 'chat', 'chat.sqlite');
    const digest = () => [path, path + '-wal'].map(file => existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);
    const before = digest();
    const route = supervisorPath(legacy) + '/mode';
    const response = await fetch(entry.origin + route, { method: 'PATCH', headers: { ...postHeaders, ...auth }, body: '{"enabled":true}' });
    assert.equal(response.status, 405);
    await json(post(route, { enabled: true }), 404);
    assert.deepEqual(digest(), before);
    assert.equal(chatStore.getConversation(legacy)?.origin, 'assistant:maus-room:fixture');
  });

  await t.test('writer grants are exact to the conversation and can be revoked with an empty list', async () => {
    assert.deepEqual(await json(get(grantPath(ownerId))), emptyGrant);
    const granted = { revision: 1, paths: grantUpdate.paths };
    assert.deepEqual(await json(post(grantPath(ownerId), grantUpdate)), granted);
    assert.deepEqual(await json(get(grantPath(ownerId))), granted);
    assert.deepEqual(await json(get(grantPath(otherId))), emptyGrant);
    await json(post(grantPath(ownerId), { expectedRevision: 0, paths: [] }), 409);
    await json(post(grantPath(ownerId), { expectedRevision: 1, paths: ['../outside.txt'] }), 400);
    assert.deepEqual(await json(get(grantPath(ownerId))), granted);
    const revoked = { revision: 2, paths: [] };
    assert.deepEqual(await json(post(grantPath(ownerId), { expectedRevision: 1, paths: [] })), revoked);
    assert.deepEqual(await json(get(grantPath(ownerId))), revoked);
    assert.deepEqual(await json(get(grantPath(otherId))), emptyGrant);
  });

  await t.test('listing an absent root is empty and a run cannot be handed off by another owner', async () => {
    assert.deepEqual(await json(get(supervisorPath(ownerId))), { root: null, runs: [] });
    const ledger = supervisorLedger(chatStore.db);
    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const projectId = digest(pathKey(realpathSync.native(project)));
    // Seed both roots through the ledger so the denial tests run ownership without launching a provider.
    const openRoot = (conversationId: string) => {
      const owner: SupervisorOwner = { kind: 'owner', conversationId, projectId, rootRunId: digest([conversationId, projectId]).slice(0, 40) };
      ledger.openRoot(owner, { tokenBudget: 1000 });
      return owner;
    };
    const owner = openRoot(ownerId);
    const other = openRoot(otherId);
    const { run } = ledger.allocate(owner, { requestId: 'writer', task: 'Edit the owned file.', baseline: 'fixture-head',
      model, tier: 'T2', role: 'writer', reservedTokens: 100, allowedPaths: ['owned.txt'] });

    const listing = await json(get(supervisorPath(ownerId)));
    assert.equal(listing.root.rootRunId, owner.rootRunId);
    assert.deepEqual(listing.runs.map((item: { runId: string }) => item.runId), [run.runId]);
    const otherListing = await json(get(supervisorPath(otherId)));
    assert.equal(otherListing.root.rootRunId, other.rootRunId);
    assert.deepEqual(otherListing.runs, []);

    const writer = { ...owner, kind: 'child' as const, runId: run.runId };
    assert.ok(ledger.claim(writer));
    ledger.settle(writer, run.runId, { outcome: 'failed', result: 'write failed', actualTokens: 1, actualCostMicros: 0 });
    const retry = { runId: run.runId, tier: 'T3' };
    assert.match((await json(post(retryPath(ownerId), retry), 409)).error, /原始只读探索运行/);
    await json(post(retryPath(otherId), retry), 404);
    const body = { runId: run.runId };
    assert.match((await json(post(handoffPath(ownerId), body), 409)).error, /需要已完成的写入子运行/);
    assert.match((await json(post(handoffPath(otherId), body), 409)).error, /运行不存在或当前会话无权访问/);
  });
});
