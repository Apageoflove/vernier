/** Verifies that attaching knowledge narrows model access to a bounded, current catalog. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus } from '../../src/chat/events.ts';
import { openKnowledge, type KnowledgeContext } from '../../src/chat/knowledge.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { createKnowledgeIntegration, type KnowledgeConversationContext } from '../../src/chat/rag-integration.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { Conversation, ModelCatalog } from '../../src/chat/types.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

const admin: KnowledgeContext = { ownerId: 'local-operator', projectId: 'p1', management: true };
const model: KnowledgeContext = {
  ownerId: 'local-operator', projectId: 'p1', purpose: 'model', allowModelUse: true, sessionId: 'session-a',
};

/** Cleans up only the test's own directory beneath the configured scratch root. */
function removeFixture(runtime: string): void {
  assert.equal(dirname(resolve(runtime)), resolve(tmpRoot));
  rmSync(runtime, { recursive: true, force: true });
}

/** Uses the real catalog with no embedding runtime. */
function catalogFixture(t: TestContext) {
  const runtime = mkdtempSync(join(tmpRoot, 'attachment-catalog-'));
  const service = openKnowledge(runtime, { embedder: null });
  t.after(async () => {
    await service.close();
    removeFixture(runtime);
  });
  return service;
}

test('describes selected libraries with only stable file metadata', t => {
  const service = catalogFixture(t);
  service.importDocument(admin, {
    libraryId: 'zeta', filename: 'last.md', markdown: '# PRIVATE_HEADING\nPRIVATE_BODY',
    category: 'PRIVATE_CATEGORY', tags: ['PRIVATE_TAG'], authority: 'authoritative',
  });
  service.importDocument(admin, { libraryId: 'alpha', filename: 'b.md', markdown: 'second body' });
  service.importDocument(admin, { libraryId: 'alpha', filename: 'a.md', markdown: 'first body' });
  service.importDocument({ ...admin, projectId: 'p2' }, {
    libraryId: 'alpha', filename: 'a.md', markdown: 'other project',
  });
  const expected = {
    libraryIds: ['alpha', 'zeta'],
    files: [
      { libraryId: 'alpha', filename: 'a.md', version: 1, authority: 'reference' },
      { libraryId: 'alpha', filename: 'b.md', version: 1, authority: 'reference' },
      { libraryId: 'zeta', filename: 'last.md', version: 1, authority: 'authoritative' },
    ],
    truncated: false,
  };
  assert.deepEqual(service.describeLibraries(model, ['zeta', 'alpha', 'alpha']), expected);
  assert.deepEqual(service.describeLibraries(model, ['alpha', 'zeta']), expected);
});

test('caps selection at eight input IDs and directory entries at twenty across all libraries', t => {
  const service = catalogFixture(t);
  const ids = Array.from({ length: 9 }, (_, index) => `lib-${index}`);
  for (const libraryId of ids) {
    service.importDocument(admin, { libraryId, filename: '00.md', markdown: 'first' });
  }
  for (let index = 21; index > 0; index--) {
    service.importDocument(admin, { libraryId: 'lib-0', filename: `${String(index).padStart(2, '0')}.md`, markdown: `body ${index}` });
  }
  const manifest = service.describeLibraries(model, ids.slice(0, 8).reverse());
  assert.deepEqual(manifest.libraryIds, ids.slice(0, 8));
  assert.equal(manifest.truncated, true);
  assert.deepEqual(manifest.files.map(entry => [entry.libraryId, entry.filename]),
    Array.from({ length: 20 }, (_, index) => ['lib-0', `${String(index).padStart(2, '0')}.md`]));
  for (const malformed of [ids, Array(9).fill('lib-0'), ['lib-0', 3], null, undefined]) {
    assert.throws(() => service.describeLibraries(model, malformed), { code: 'invalid-input' });
  }
  assert.throws(() => service.describeLibraries(model, ['lib-0', 'unavailable']), { code: 'not-found' });
});

test('requires model consent and current ACL for every selected library', t => {
  const service = catalogFixture(t);
  const visible = service.importDocument(admin, { libraryId: 'own', filename: 'own.md', markdown: 'local' }).document;
  service.importDocument({ ...admin, projectId: 'p2' }, { libraryId: 'other', filename: 'other.md', markdown: 'elsewhere' });
  service.importDocument(admin, {
    libraryId: 'bot', filename: 'bot.md', markdown: 'unavailable', scope: { kind: 'bot', botIds: ['bot:feishu:v2:example'] },
  });
  assert.throws(() => service.describeLibraries({ ...model, allowModelUse: false }, ['own']), { code: 'forbidden' });
  assert.throws(() => service.describeLibraries({ ...model, allowModelUse: undefined }, []), { code: 'forbidden' });
  assert.throws(() => service.describeLibraries({ ...model, botId: 'bot:feishu:v2:example' }, ['bot']), { code: 'forbidden' });
  assert.throws(() => service.describeLibraries(admin, ['own']), { code: 'forbidden' });
  for (const unavailable of ['other', 'bot', 'missing']) {
    assert.throws(() => service.describeLibraries(model, ['own', unavailable]), {
      code: 'not-found', message: '找不到当前会话可用的知识库。',
    });
  }
  assert.throws(() => service.describeLibraries({ ...model, libraryIds: ['other'] }, ['own']), { code: 'not-found' });
  assert.deepEqual(service.describeLibraries(model, []), { libraryIds: [], files: [], truncated: false });
  service.update(admin, visible.id, { active: false });
  assert.throws(() => service.describeLibraries(model, ['own']), { code: 'not-found' });
});

type ActiveRun = ReturnType<NonNullable<KnowledgeConversationContext['run']>>;
type SearchResult = Awaited<ReturnType<ReturnType<typeof openKnowledge>['search']>>;

/** Gives the production extension real project and conversation rows with a controllable run callback. */
function integrationFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpRoot, 'attachment-integration-'));
  const runtime = join(root, 'runtime');
  const previousVectorRoot = process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
  process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT = join(root, 'missing-vector-model');
  const chat = openChatStore(runtime);
  const projects = projectStore(chat.db);
  const integration = createKnowledgeIntegration(runtime, chat);
  t.after(async () => {
    try {
      await integration.service.close();
    } finally {
      chat.db.close();
      if (previousVectorRoot === undefined) delete process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
      else process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT = previousVectorRoot;
      removeFixture(root);
    }
  });
  const bus = createEventBus();
  const settings = defaultSettings();
  const unavailable = () => assert.fail('The knowledge tools must run without a model catalog');
  const models: ModelCatalog = {
    list: unavailable, get: unavailable, refresh: unavailable, pick: unavailable, register: unavailable,
    listProviders: unavailable, saveProvider: unavailable, deleteProvider: unavailable, testProvider: unavailable,
    start: unavailable, stop: unavailable,
  };
  /** Creates a real project and a stored conversation for a specific origin. */
  function addSession(id: string, origin = 'user', projectName = id) {
    const path = join(root, projectName);
    mkdirSync(path, { recursive: true });
    const project = projects.insert({ path });
    const conversation: Conversation = {
      id, origin, project: path, title: id, modelId: null, mode: 'chat', permission: 'auto-edit',
      thinking: 'off', pinned: false, archived: false, lastStatus: 'idle', unread: false,
      createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z',
    };
    chat.saveConversation(conversation);
    return { conversation, project };
  }
  /** Runs the real search/read tool functions on the given conversation. */
  function tools(conversation: Conversation, run?: KnowledgeConversationContext['run'], turnId: () => string | null = () => 'turn-1') {
    const ctx: KnowledgeConversationContext = {
      conversation, store: chat, runtime, bus, settings, models, run, turnId,
      access: () => 'edit', upsertBlock: unavailable, spawnChild: unavailable,
    };
    const available = integration.extension.tools?.(ctx) ?? [];
    return async <T>(name: string, args: object): Promise<T> => {
      const tool = available.find(tool => tool.name === name);
      assert.ok(tool, `Missing tool ${name}`);
      const result = await tool.execute('call-1', args, undefined, undefined, undefined as never);
      const content = result.content[0];
      assert.equal(content?.type, 'text');
      return JSON.parse(content.text);
    };
  }
  return { ...integration, chat, runtime, bus, settings, models, addSession, tools };
}

test('the authenticated attachment route previews only the stored Coding project and obeys live ACLs', async t => {
  const library = integrationFixture(t);
  const { conversation, project } = library.addSession('http-local');
  const { project: foreign } = library.addSession('http-foreign');
  const { conversation: assistant } = library.addSession('http-assistant', 'assistant:main', 'http-local');
  const context = { ...admin, projectId: project.id };
  const document = library.service.importDocument(context, {
    libraryId: 'guide', filename: 'local.md', markdown: '# Private title\nPrivate body',
  }).document;
  library.service.importDocument({ ...admin, projectId: foreign.id }, {
    libraryId: 'guide', filename: 'foreign.md', markdown: '# Foreign title\nForeign body',
  });
  const { runtime, chat: store, bus, models, settings } = library;
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings });
  try {
    const board = await startWorkbench({ list: () => [], inspect: () => null, create: () => null, act: () => null }, {
      port: 0, chat: { engine, bus, models, settings: { get: () => settings, update: () => settings },
        memory: { read: () => assert.fail('Catalog test must not read memory'), write: () => assert.fail('Catalog test must not write memory') },
        knowledge: library.handle, skills: { list: () => [] } },
    });
    try {
      const url = new URL(board.url);
      const key = new URLSearchParams(url.hash.slice(1)).get('key');
      assert.ok(key);
      const catalogUrl = new URL('/api/chat/knowledge', url);
      catalogUrl.searchParams.set('sessionId', conversation.id);
      const headers = { authorization: `Bearer ${key}`, origin: url.origin };
      const catalog = await fetch(catalogUrl, { headers });
      const catalogBody = await catalog.text();
      assert.equal(catalog.status, 200, catalogBody);
      const catalogResult = JSON.parse(catalogBody);
      assert.equal(catalogResult.projectId, project.id);
      assert.ok(catalogResult.items.some((item: { libraryId: string }) => item.libraryId === 'guide'));
      assert.equal((await fetch(catalogUrl)).status, 401);
      assert.equal((await fetch(catalogUrl, { headers: { ...headers, origin: 'https://outside.invalid' } })).status, 403);
      for (const search of [`${catalogUrl.search}&sessionId=other`, `${catalogUrl.search}&extra=1`, `?sessionId=${'x'.repeat(385)}`]) {
        const invalid = new URL(catalogUrl);
        invalid.search = search;
        const response = await fetch(invalid, { headers });
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: 'unknown route' });
      }
      /** Exercise the same authenticated HTTP path and JSON validation used by the picker. */
      const preview = (body: object) => fetch(new URL('/api/chat/knowledge/attachment', url), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const selection = { sessionId: conversation.id, libraryIds: ['guide'] };
      const response = await preview(selection);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      assert.deepEqual(JSON.parse(body), {
        sessionId: conversation.id, projectId: project.id, libraryIds: ['guide'],
        files: [{ libraryId: 'guide', filename: 'local.md', version: 1, authority: 'reference' }], truncated: false,
      });
      assert.equal((await preview({ libraryIds: ['guide'] })).status, 400);
      assert.equal((await preview({ ...selection, libraryIds: ['guide', 1] })).status, 400);
      assert.equal((await preview({ ...selection, sessionId: assistant.id })).status, 404);
      library.service.update(context, document.id, { active: false });
      assert.equal((await preview(selection)).status, 404);
      const empty = await preview({ ...selection, libraryIds: [] });
      assert.equal(empty.status, 200);
      assert.deepEqual(await empty.json(), { sessionId: conversation.id, projectId: project.id, libraryIds: [], files: [], truncated: false });
    } finally {
      await board.close();
    }
  } finally {
    await engine.close();
  }
});

test('selects for the stored local Coding conversation and derives its project in the host', t => {
  const library = integrationFixture(t);
  const { conversation: a, project: projectA } = library.addSession('local-a');
  const { conversation: b, project: projectB } = library.addSession('local-b');
  const assistant = library.addSession('assistant', 'assistant:main', 'local-a').conversation;
  const bot = library.addSession('bot', 'bot:feishu:v2:example', 'local-a').conversation;
  library.service.importDocument({ ...admin, projectId: projectA.id }, {
    libraryId: 'shared-name', filename: 'local.md', markdown: 'local data',
  });
  library.service.importDocument({ ...admin, projectId: projectB.id }, {
    libraryId: 'shared-name', filename: 'remote.md', markdown: 'remote data',
  });
  const select = (sessionId: string) => library.selectLibraries({ sessionId, libraryIds: ['shared-name'], allowModelUse: true });
  const selection = select(a.id);
  assert.equal(selection.sessionId, a.id);
  assert.equal(selection.projectId, projectA.id);
  assert.deepEqual(selection.libraryIds, ['shared-name']);
  assert.deepEqual(selection.files.map(file => file.filename), ['local.md']);
  assert.deepEqual(select(b.id).files.map(file => file.filename), ['remote.md']);
  for (const sessionId of [assistant.id, bot.id, 'unknown']) {
    assert.throws(() => select(sessionId), { code: 'not-found' });
  }
  for (const allowModelUse of [false, undefined]) {
    assert.throws(() => library.selectLibraries({ sessionId: a.id, libraryIds: [], allowModelUse }), { code: 'forbidden' });
  }
});

test('distinguishes absent, explicitly empty, stale and valid run selections without widening search or read', async t => {
  const library = integrationFixture(t);
  const { conversation, project } = library.addSession('current');
  const peer = library.addSession('peer', 'user', 'current').conversation;
  const other = library.addSession('other').conversation;
  const selected = library.service.importDocument({ ...admin, projectId: project.id }, {
    filename: 'selected.md', libraryId: 'explicit', markdown: '# Selected\ncheckpoint',
  }).document;
  const unselected = library.service.importDocument({ ...admin, projectId: project.id }, {
    filename: 'unselected.md', libraryId: 'implicit', markdown: '# Unselected\ncheckpoint',
  }).document;
  let run: ActiveRun = {};
  const call = library.tools(conversation, () => run);
  const search = () => call<SearchResult>('knowledge_search', { query: 'checkpoint' });
  const legacy = await library.tools(conversation)<SearchResult>('knowledge_search', { query: 'checkpoint' });
  assert.deepEqual(new Set(legacy.hits.map(hit => hit.documentId)), new Set([selected.id, unselected.id]));
  assert.deepEqual(await search(), legacy);
  const unselectedCitation = legacy.hits.find(hit => hit.documentId === unselected.id);
  assert.ok(unselectedCitation);
  const select = (libraryIds: string[]) => library.selectLibraries({ sessionId: conversation.id, libraryIds, allowModelUse: true });
  assert.throws(() => select(['missing']), { code: 'not-found' });
  run = { knowledgeSelection: select([]), allowModelUse: true };
  assert.deepEqual((await search()).hits, []);
  assert.equal(await call('knowledge_read', unselectedCitation), null);
  const knowledgeSelection = select(['explicit']);
  run = { knowledgeSelection, allowModelUse: true };
  const restricted = await search();
  assert.deepEqual(restricted.hits.map(hit => hit.documentId), [selected.id]);
  assert.equal(restricted.status.mode, 'keyword');
  assert.equal(restricted.status.vector, 'model-missing');
  assert.equal(restricted.status.degraded, true);
  const citation = restricted.hits[0];
  assert.ok(citation);
  assert.equal((await call<{ text: string }>('knowledge_read', citation)).text, '# Selected\ncheckpoint');
  assert.equal(await call('knowledge_read', unselectedCitation), null);
  for (const wrongConversation of [peer, other]) {
    await assert.rejects(library.tools(wrongConversation, () => run)('knowledge_read', citation), { code: 'not-found' });
  }
  run = { knowledgeSelection, allowModelUse: false };
  await assert.rejects(search(), { code: 'forbidden' });
  run = null;
  await assert.rejects(search(), { code: 'not-found' });
});

test('rechecks authorization when a selected search is pending and when the source is read again', async t => {
  const library = integrationFixture(t);
  const { conversation, project } = library.addSession('active');
  const projectAdmin = { ...admin, projectId: project.id };
  const visible = library.service.importDocument(projectAdmin, {
    filename: 'visible.md', libraryId: 'picked', markdown: '# checkpoint\nstill visible',
  }).document;
  const revoked = library.service.importDocument(projectAdmin, {
    filename: 'revoked.md', libraryId: 'picked', markdown: '# checkpoint\nmust not be shared after revocation',
  }).document;
  const knowledgeSelection = library.selectLibraries({ sessionId: conversation.id, libraryIds: ['picked'], allowModelUse: true });
  const call = library.tools(conversation, () => ({ knowledgeSelection, allowModelUse: true }));
  const search = () => call<SearchResult>('knowledge_search', { query: 'checkpoint' });
  const first = await search();
  const staleCitation = first.hits.find(hit => hit.documentId === revoked.id);
  assert.ok(staleCitation);
  const pending = search();
  library.service.update(projectAdmin, revoked.id, { active: false });
  assert.deepEqual((await pending).hits.map(hit => hit.documentId), [visible.id]);
  assert.equal(await call('knowledge_read', staleCitation), null);
  library.service.update(projectAdmin, visible.id, { active: false });
  await assert.rejects(search(), { code: 'not-found' });
  await assert.rejects(call('knowledge_read', staleCitation), { code: 'not-found' });
});

test('drops the result of an in-flight search when its run or project changes', async t => {
  const library = integrationFixture(t);
  const { conversation, project } = library.addSession('original');
  const { project: other } = library.addSession('new-project');
  library.service.importDocument({ ...admin, projectId: project.id }, {
    filename: 'first.md', libraryId: 'shared-name', markdown: '# checkpoint\noriginal project',
  });
  library.service.importDocument({ ...admin, projectId: other.id }, {
    filename: 'second.md', libraryId: 'shared-name', markdown: '# checkpoint\nnew project',
  });
  const knowledgeSelection = library.selectLibraries({ sessionId: conversation.id, libraryIds: ['shared-name'], allowModelUse: true });
  let currentTurn = 'turn-1';
  const call = library.tools(conversation, () => ({ knowledgeSelection, allowModelUse: true }), () => currentTurn);
  const search = () => call<SearchResult>('knowledge_search', { query: 'checkpoint' });
  const pendingRun = search();
  currentTurn = 'turn-2';
  await assert.rejects(pendingRun, { code: 'not-found' });
  const pendingProject = search();
  library.chat.saveConversation({ ...conversation, project: other.path });
  await assert.rejects(pendingProject, { code: 'not-found' });
});
