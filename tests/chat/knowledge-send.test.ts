/** Exercises selected knowledge through the authenticated send route and the actual model context. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import {
  fauxAssistantMessage as answer, fauxProvider, fauxToolCall, type Context, type TranscriptContext,
} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { createKnowledgeIntegration } from '../../src/chat/rag-integration.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { defaultFeatureFlags, type ModelCatalog, type ModelInfo } from '../../src/chat/types.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Serve a real chat engine and catalog with a deterministic in-process provider. */
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpRoot, 'knowledge-send-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project'), otherProject = join(root, 'other');
  mkdirSync(project); mkdirSync(otherProject);
  const previousVectorRoot = process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
  process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT = join(root, 'missing-vector-model');
  const settings = defaultSettings();
  settings.features = { ...defaultFeatureFlags(), planGate: true };
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'knowledge-send', contextWindow: 128000, input: ['text'] }] });
  const info: ModelInfo = { id: 'fake/knowledge-send', label: 'Offline knowledge', source: 'custom',
    providerId: 'fake', api: 'openai-completions', toolCall: true, reasoning: false, vision: false,
    contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const models: ModelCatalog = {
    list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async rt => { assert.ok(rt instanceof ModelRuntime); rt.registerNativeProvider(faux.provider); return rt.getModel('fake', 'knowledge-send'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };

  /** Open the real services on the same paths so continuation tests can restart the engine. */
  async function open() {
    const store = openChatStore(runtime), bus = createEventBus(), knowledge = createKnowledgeIntegration(runtime, store);
    const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: [knowledge.extension],
      selectKnowledgeLibraries: knowledge.selectLibraries });
    const server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) }, {
      port: 0, chat: { bus, engine, models, settings: { get: () => settings, update: () => settings },
        memory: { read: () => ({ memory: '', user: '', revision: '' }), write: () => ({ memory: '', user: '', revision: '' }) },
        skills: { list: () => [] } },
    });
    const url = new URL(server.url), token = new URLSearchParams(url.hash.slice(1)).get('key');
    assert.ok(token);
    return { store, knowledge, engine, server, url, token };
  }

  let session = await open();
  /** Stop all writers before reopening or removing this fixture's private directory. */
  async function close() {
    await session.server.close();
    await session.engine.close();
    await session.knowledge.service.close();
    session.store.db.close();
  }
  t.after(async () => {
    try { await close(); }
    finally {
      if (previousVectorRoot === undefined) delete process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT;
      else process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT = previousVectorRoot;
      assert.equal(dirname(root), tmpRoot);
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
  const projects = projectStore(session.store.db);
  const local = { ownerId: 'local-operator', projectId: projects.insert({ path: project }).id, management: true };
  const foreign = { ...local, projectId: projects.insert({ path: otherProject }).id };
  const { id } = session.engine.createConversation({ project });
  const { id: assistantId } = session.engine.createConversation({ project, origin: 'assistant:main' });
  const visible = session.knowledge.service.importDocument(local, {
    libraryId: 'selected', filename: 'visible-catalog.md', markdown: '# VISIBLE_HEADING\ncheckpoint VISIBLE_BODY',
    category: 'PRIVATE_CATEGORY', tags: ['PRIVATE_TAG'], authority: 'authoritative',
  }).document;
  const outside = session.knowledge.service.importDocument(local, {
    libraryId: 'outside', filename: 'unselected-catalog.md', markdown: '# Outside\ncheckpoint OUTSIDE_BODY',
  }).document;
  session.knowledge.service.importDocument(foreign, {
    libraryId: 'foreign', filename: 'foreign-catalog.md', markdown: '# Outside project\ncheckpoint FOREIGN_BODY',
  });
  session.knowledge.service.importDocument(foreign, {
    libraryId: 'selected', filename: 'same-name-other-project.md', markdown: '# Outside project\ncheckpoint FOREIGN_BODY',
  });
  return {
    id, assistantId, faux, root, runtime, local, visible, outside,
    get store() { return session.store; },
    get knowledge() { return session.knowledge.service; },
    get engine() { return session.engine; },
    async reopen() { await close(); session = await open(); },
    /** Send via the same Host, Origin and bearer checks as the workbench. */
    post(body: unknown, path = `conversations/${id}/send`) {
      const { url, token } = session;
      return fetch(`${url.origin}/api/chat/${path}`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, origin: url.origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    },
    /** Wait for the terminal state and explicitly resolve any expected tool approvals. */
    async ended(turnId: string, approveKnowledge = false) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const turn = session.store.getTurn(turnId);
        if (turn?.endedAt && turn.status !== 'running') return turn;
        if (approveKnowledge) {
          for (const block of turn?.blocks ?? []) {
            if (block.kind === 'approval' && block.decision === 'pending') {
              assert.match(block.toolName, /^knowledge_(?:search|read)$/u);
              assert.match(block.summary, /知识库/u);
              session.engine.resolveApproval(block.approvalId, 'allow');
            }
          }
        }
        await delay(15);
      }
      throw new Error(`Timed out waiting for turn ${turnId}`);
    },
  };
}

/** Read one successful send receipt without losing error diagnostics. */
async function accepted(request: Promise<Response>) {
  const response = await request, body = await response.text();
  assert.equal(response.status, 200, body);
  const receipt = JSON.parse(body);
  assert.equal(typeof receipt.turnId, 'string');
  return receipt as { turnId: string; duplicate?: true };
}

/** Assert a readable rejection at the authenticated route. */
async function rejected(request: Promise<Response>, status: number, reason: RegExp) {
  const response = await request, body = await response.text();
  assert.equal(response.status, status, body);
  assert.match(JSON.parse(body).error, reason);
}

/** Include the authored message and all host-added user-role messages. */
function userParts(context: TranscriptContext): string[] {
  return context.messages.flatMap(message => {
    if (message.role !== 'user') return [];
    return typeof message.content === 'string' ? [message.content]
      : message.content.flatMap(part => part.type === 'text' ? [part.text] : []);
  });
}

/** Read the model-visible tool result, keyed by the exact scripted call. */
function toolResult(context: TranscriptContext, callId: string) {
  const result = context.messages.find(message => message.role === 'toolResult' && message.toolCallId === callId);
  assert.ok(result && result.role === 'toolResult', `Missing result for ${callId}`);
  assert.equal(result.isError, false);
  const part = result.content.find(item => item.type === 'text');
  assert.ok(part?.type === 'text');
  return JSON.parse(part.text);
}

test('send injects a bounded catalog data block only into the selected turn’s model requests', async t => {
  const f = await fixture(t);
  const calls: TranscriptContext[] = [];
  f.faux.setResponses(Array.from({ length: 2 }, () => (context: TranscriptContext) => {
    calls.push(structuredClone(context));
    return answer('已核对当前输入。');
  }));
  const text = '请核对 checkpoint。';
  const { turnId } = await accepted(f.post({ text, knowledgeLibraryIds: ['selected', 'selected'] }));
  const first = await f.ended(turnId);
  assert.equal(first.status, 'done');
  assert.equal(first.userText, text);
  assert.equal(first.messages?.[0]?.text, text);
  assert.deepEqual(first.knowledgeLibraryIds, ['selected']);
  const parts = userParts(calls[0]);
  assert.equal(parts.filter(part => part === text).length, 1, JSON.stringify(parts));
  const catalogs = parts.filter(part => part.startsWith('<knowledge_library_catalog>'));
  assert.equal(catalogs.length, 1);
  const catalog = /^<knowledge_library_catalog>\n[^\n]*参考数据[^\n]*\n([^\n]+)\n<\/knowledge_library_catalog>$/u.exec(catalogs[0]);
  assert.ok(catalog, catalogs[0]);
  assert.deepEqual(JSON.parse(catalog[1]), {
    libraryIds: ['selected'],
    files: [{ libraryId: 'selected', filename: 'visible-catalog.md', version: 1, authority: 'authoritative' }],
    truncated: false,
  });
  assert.doesNotMatch(JSON.stringify(calls[0]), /VISIBLE_HEADING|VISIBLE_BODY|PRIVATE_CATEGORY|PRIVATE_TAG|unselected-catalog|same-name-other-project|foreign-catalog/u);
  const { systemPrompt, messages }: Context = calls[0];
  assert.doesNotMatch(systemPrompt ?? '', /visible-catalog\.md/u);
  const systems = messages.filter(message => message.role === 'system');
  assert.ok(systems.length);
  assert.doesNotMatch(JSON.stringify(systems), /visible-catalog\.md/u);

  const transcripts = join(f.runtime, 'chat', 'sessions', f.id);
  const files = readdirSync(transcripts).filter(file => file.endsWith('.jsonl'));
  assert.ok(files.length);
  assert.doesNotMatch(files.map(file => readFileSync(join(transcripts, file), 'utf8')).join('\n'), /visible-catalog\.md/u);
  const next = await accepted(f.post({ text: '下一轮不附目录。' }));
  await f.ended(next.turnId);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(calls[1]), /visible-catalog\.md/u);
});

test('selected, empty and absent ID lists keep search and precise reads in their own scopes', async t => {
  const f = await fixture(t);
  const hits = await f.knowledge.search(f.local, 'checkpoint', { keywordOnly: true });
  const cite = (documentId: string) => {
    const hit = hits.hits.find(candidate => candidate.documentId === documentId);
    assert.ok(hit);
    const { version, sectionId } = hit;
    return { documentId, version, sectionId };
  };
  const selected = cite(f.visible.id), outside = cite(f.outside.id);
  const search = (id: string) => fauxToolCall('knowledge_search', { query: 'checkpoint' }, { id });
  const read = (id: string, citation: typeof selected) => fauxToolCall('knowledge_read', citation, { id });
  const results: TranscriptContext[] = [];
  const capture = (context: TranscriptContext) => { results.push(structuredClone(context)); return answer('检索已结束。'); };
  f.faux.setResponses([
    answer([search('scoped'), read('selected-read', selected), read('outside-read', outside)], { stopReason: 'toolUse' }), capture,
    answer([search('empty'), read('empty-read', selected)], { stopReason: 'toolUse' }), capture,
    answer([search('legacy'), read('legacy-read', outside)], { stopReason: 'toolUse' }), capture,
  ]);
  for (const selection of [{ knowledgeLibraryIds: ['selected'] }, { knowledgeLibraryIds: [] }, {}]) {
    const { turnId } = await accepted(f.post({ text: '检索 checkpoint。', ...selection }));
    assert.equal((await f.ended(turnId, true)).status, 'done');
  }
  assert.deepEqual(toolResult(results[0], 'scoped').hits.map((hit: { documentId: string }) => hit.documentId), [f.visible.id]);
  assert.match(toolResult(results[0], 'selected-read').text, /VISIBLE_BODY/u);
  assert.equal(toolResult(results[0], 'outside-read'), null);
  assert.deepEqual(toolResult(results[1], 'empty').hits, []);
  assert.equal(toolResult(results[1], 'empty-read'), null);
  assert.deepEqual(new Set(toolResult(results[2], 'legacy').hits.map((hit: { documentId: string }) => hit.documentId)),
    new Set([f.visible.id, f.outside.id]));
  assert.match(toolResult(results[2], 'legacy-read').text, /OUTSIDE_BODY/u);
});

test('send validates syntax and ACL independently before accepting a turn or disclosing a catalog', async t => {
  const f = await fixture(t);
  for (const ids of [null, 'selected', ['selected', 4], Array(9).fill('selected')]) {
    await rejected(f.post({ text: '核对', knowledgeLibraryIds: ids }), 400, /knowledgeLibraryIds|知识/u);
  }
  for (const ids of [['foreign'], ['selected', 'missing']]) {
    await rejected(f.post({ text: '核对', knowledgeLibraryIds: ids }), 409, /当前会话可用的知识库/u);
  }
  await rejected(f.post({ text: '核对', knowledgeLibraryIds: ['selected'] }, `conversations/${f.assistantId}/send`), 409, /Coding/u);
  await assert.rejects(f.engine.send(f.id, { text: '核对', knowledgeLibraryIds: ['foreign'] }), /当前会话可用的知识库/u);
  assert.equal(f.store.listTurns(f.id).length, 0);
  assert.equal(f.faux.state.callCount, 0);
});

test('plan, decisions and active delivery cannot reuse the send selection', async t => {
  const f = await fixture(t);
  const knowledgeLibraryIds = ['selected'];
  await rejected(f.post({ text: '/plan 核对', knowledgeLibraryIds }), 409, /计划/u);
  await rejected(f.post({ text: '', planAction: { kind: 'approve', turnId: randomUUID() }, knowledgeLibraryIds }), 400, /知识/u);
  await rejected(f.post({ text: '是', questionId: randomUUID(), knowledgeLibraryIds }), 400, /知识/u);
  const release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  f.faux.setResponses([async () => { started.resolve(); await release.promise; return answer('本轮结束。'); }]);
  const input = { text: '本轮有范围。', requestId: randomUUID(), knowledgeLibraryIds };
  const { turnId } = await accepted(f.post(input));
  try {
    await started.promise;
    assert.deepEqual(await accepted(f.post(input)), { turnId, duplicate: true });
    await rejected(f.post({ text: '改变选择', delivery: 'steer', knowledgeLibraryIds }), 409, /空闲/u);
    await rejected(f.post({ text: '延后发送', mode: 'queue', knowledgeLibraryIds: [] }), 409, /空闲/u);
    assert.deepEqual(f.engine.steerQueue?.(f.id), []);
  } finally { release.resolve(); }
  assert.equal((await f.ended(turnId)).messages?.length, 1);
});

