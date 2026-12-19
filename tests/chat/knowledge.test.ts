import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge, type KnowledgeContext } from '../../src/chat/knowledge.ts';
import { MAX_KNOWLEDGE_BYTES, splitKnowledgeMarkdown } from '../../src/chat/knowledge-markdown.ts';
import type { KnowledgeEmbedder } from '../../src/chat/knowledge-vector.ts';

const admin: KnowledgeContext = { ownerId: 'owner', management: true };
const project = (projectId: string) => ({ ...admin, projectId });
const human = (ownerId = 'owner', projectId?: string): KnowledgeContext => ({ ownerId, projectId });
const bot = (botId: string) => ({ ...human(), botId });
const md = (filename: string, markdown: string) => ({ filename, markdown });
function fixture(t: TestContext, embedder: KnowledgeEmbedder | null = null) {
  const dir = mkdtempSync(join(tmpRoot, 'knowledge-'));
  const stores = [openKnowledge(dir, { embedder })];
  t.after(async () => {
    for (const store of stores) await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store: stores[0]!, reopen() { const store = openKnowledge(dir, { embedder }); stores.push(store); return store; } };
}

test('preserves source lines, offsets, heading hierarchy, fenced code and tables', () => {
  const input = '\uFEFF# Guide\r\n\r\nInstall\r\n-------\r\n```md\r\n### inside fence\r\n```\r\n| A | B |\r\n|---|---|\r\n| c | d |\r\n# Next ###\r\nFinal\r\n';
  const parts = splitKnowledgeMarkdown(input);
  assert.deepEqual(parts.map(x => [x.headingPath, x.startLine, x.endLine]), [[['Guide'], 1, 2], [['Guide', 'Install'], 3, 10], [['Next'], 11, 12]]);
  assert.equal(parts.map(x => x.text).join(''), input);
  assert.ok(parts[1]!.text.includes('### inside fence'));
  const long = '🧪'.repeat(8000);
  const divided = splitKnowledgeMarkdown(long);
  assert.ok(divided.every(part => part.text.length <= 5600 && part.startLine === 1 && part.endLine === 1));
  assert.equal(divided.map(part => part.text).join(''), long);
});

test('retains an exact original, deduplicates by hash in the same ACL, and rejects unsafe or invalid input', async t => {
  const { store, dir, reopen } = fixture(t);
  const source = '\uFEFF# 安装\r\n调用 `Cloud::open_session` 于版本 v1.2。\r\n';
  const first = store.importDocument(project('p1'), { ...md('guide.md', source), category: '开发/安装', tags: ['开发', '客户端', '开发'] });
  assert.equal(first.duplicate, false);
  assert.deepEqual(first.document.scope, { kind: 'project', projectId: 'p1' });
  assert.deepEqual(first.document.tags, ['客户端', '开发']);
  assert.equal(readFileSync(join(dir, 'knowledge', 'originals', first.document.id, '1.md'), 'utf8'), source);
  assert.equal(store.importDocument(project('p1'), md('other.md', source)).document.id, first.document.id);
  assert.notEqual(store.importDocument(project('p2'), md('guide.md', source)).document.id, first.document.id);
  assert.equal(store.importDocument(admin, md('guide.md', source)).document.scope.kind, 'private');
  for (const input of [md('../a.md', source), md('a.txt', source), md('a.md', 'bad\0content'), md('a.md', '\uD800'), md('a.md', '中'.repeat(MAX_KNOWLEDGE_BYTES))]) {
    assert.throws(() => store.importDocument(admin, input), { code: 'invalid-input' });
  }
  assert.throws(() => store.importDocument(human(), md('other.md', source)), { code: 'forbidden' });
  assert.throws(() => store.importDocument(project('p1'), { ...md('wrong.md', source), scope: { kind: 'project', projectId: 'p2' } }), { code: 'invalid-input' });
  await store.close();
  const second = reopen();
  assert.equal(second.preview(project('p1'), first.document.id)?.markdown, source);
  for (const query of ['Cloud::open_session', 'v1.2', '安装']) {
    assert.equal((await second.search(human('owner', 'p1'), query, { category: '开发/安装', tag: '开发' })).hits[0]?.documentId, first.document.id);
  }
  assert.deepEqual((await second.search(human('owner', 'p1'), 'v1.3')).hits, []);
});

test('checks two projects, two bots, selected libraries, consent, revocation and versioned references', async t => {
  const { store, dir } = fixture(t);
  const input = md('same.md', '# Rule\ncheckpoint vocabulary');
  const p1 = store.importDocument(project('p1'), input).document;
  const p2 = store.importDocument(project('p2'), input).document;
  const privateDoc = store.importDocument(admin, input).document;
  const botDoc = store.importDocument(admin, { ...input, scope: { kind: 'bot', botIds: ['bot-1'] } }).document;
  const shared = store.importDocument(admin, { ...input, libraryId: 'shared', scope: { kind: 'shared', userIds: ['guest'], projectIds: ['p2'], botIds: ['bot-2'] } }).document;
  const global = store.importDocument(admin, { ...input, scope: { kind: 'global' } }).document;
  const ids = async (context: KnowledgeContext) => new Set((await store.search(context, 'checkpoint')).hits.map(hit => hit.documentId));
  assert.deepEqual(await ids(human('guest', 'p1')), new Set([p1.id, shared.id, global.id]));
  assert.deepEqual(await ids(human('stranger', 'p2')), new Set([p2.id, shared.id, global.id]));
  assert.deepEqual(await ids(human('stranger', 'unrelated')), new Set([global.id]));
  assert.deepEqual(await ids(human()), new Set([privateDoc.id, shared.id, global.id]));
  assert.deepEqual(await ids(bot('bot-1')), new Set([botDoc.id, global.id]));
  assert.deepEqual(await ids(bot('bot-2')), new Set([shared.id, global.id]));
  assert.deepEqual(await ids({ ...bot('bot-2'), libraryIds: ['shared'] }), new Set([shared.id]));
  assert.deepEqual(await ids({ ...bot('bot-1'), projectId: 'p1', allowProjectForBot: true }), new Set([p1.id, botDoc.id, global.id]));
  assert.deepEqual(await ids({ ...bot('bot-1'), projectId: 'p1' }), new Set([botDoc.id, global.id]));
  const actor = { ...bot('bot-2'), libraryIds: ['shared'], purpose: 'model' as const, allowModelUse: true, sessionId: 'session', runId: 'run' };
  assert.deepEqual(await ids({ ...actor, allowModelUse: false }), new Set());
  const hint = (await store.search(actor, 'checkpoint')).hits[0]!;
  assert.equal(hint.documentId, shared.id);
  assert.equal(store.listUsage(actor).length, 1);
  assert.equal(store.read(actor, hint)?.text, input.markdown);
  assert.equal(store.read(actor, hint)?.text, input.markdown);
  assert.equal(store.listUsage(actor).length, 1);
  assert.equal(store.read({ ...actor, allowModelUse: false }, hint), null);
  assert.equal(store.read(bot('bot-1'), hint), null);
  assert.equal(store.read({ ...actor, libraryIds: [] }, hint), null);
  assert.throws(() => store.update({ ...admin, ownerId: 'guest' }, shared.id, { active: false }), { code: 'not-found' });
  const revoked = store.update(admin, shared.id, { scope: { kind: 'private' }, category: '归档', expectedRevision: 1 });
  assert.equal(store.read(actor, hint), null);
  assert.deepEqual(store.listUsage(actor), []);
  assert.equal(revoked.version, 1);
  assert.throws(() => store.update(admin, shared.id, { active: false, expectedRevision: 1 }), { code: 'conflict' });
  const changed = store.update(admin, shared.id, { markdown: '# Updated\nnew keyword omega', expectedRevision: 2 });
  assert.equal(changed.version, 2);
  assert.equal(store.read(human(), hint), null);
  const newHint = (await store.search(human(), 'omega')).hits[0]!;
  assert.equal(newHint.version, 2);
  store.update(admin, shared.id, { active: false });
  assert.equal(store.read(human(), newHint), null);
  assert.equal(store.preview(admin, shared.id)?.document.active, false);
  store.update(admin, shared.id, { active: true });
  assert.deepEqual(store.remove(admin, shared.id), { cleanupPending: false });
  assert.equal(store.read(human(), newHint), null);
  assert.equal(store.preview(admin, shared.id), null);
  assert.throws(() => readFileSync(join(dir, 'knowledge', 'originals', shared.id, '2.md')), { code: 'ENOENT' });
});

test('falls back to scan on FTS damage and rebuilds stable citations from verified originals', async t => {
  const { store, dir, reopen } = fixture(t);
  const original = '# 测试\r\n版本回滚验证。\r\n';
  const doc = store.importDocument(admin, md('release.md', original)).document;
  const citation = (await store.search(human(), '回滚')).hits[0]!;
  assert.equal(citation.documentId, doc.id);
  const db = new DatabaseSync(join(dir, 'knowledge', 'catalog.sqlite'));
  db.exec('DROP TABLE phrase_index');
  db.close();
  await store.close();
  const restarted = reopen();
  const fallback = await restarted.search(human(), '回滚');
  assert.equal(fallback.status.keyword, 'scan');
  assert.deepEqual(fallback.hits, [citation]);
  assert.equal(restarted.rebuild(admin).status.keyword, 'fts5');
  assert.equal(restarted.read(human(), citation)?.text, original);
  const path = join(dir, 'knowledge', 'originals', doc.id, '1.md');
  writeFileSync(path, 'tampered');
  const broken = await restarted.search(human(), '回滚');
  assert.deepEqual(broken.hits, []);
  assert.equal(broken.status.degraded, true);
  assert.equal(restarted.list(admin)[0]?.indexState, 'source-error');
  assert.equal(restarted.read(human(), citation), null);
  assert.deepEqual(restarted.rebuild(admin).sourceErrors, [doc.id]);
  writeFileSync(path, original);
  assert.equal(restarted.rebuild(admin).rebuilt, 1);
  assert.equal(restarted.read(human(), citation)?.text, original);
});

test('falls back on invalid inference and rechecks ACL when a search was already embedding', async t => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  let invalid = false;
  const embedder: KnowledgeEmbedder = {
    id: 'deterministic-fixture-v1', dimensions: 2, minSimilarity: 0.9,
    async embed(texts, kind) {
      if (kind === 'query') { enter(); await paused; }
      return texts.map(() => new Float32Array(invalid ? [NaN, 1] : [1, 0]));
    },
  };
  const { store } = fixture(t, embedder);
  const access = { ownerId: 'guest' };
  const doc = store.importDocument(admin, { ...md('scope.md', '# Index\nmarker text'), scope: { kind: 'shared', userIds: ['guest'] } }).document;
  const search = store.search(access, 'marker');
  await entered;
  store.update(admin, doc.id, { scope: { kind: 'private' } });
  release();
  assert.deepEqual((await search).hits, []);
  invalid = true;
  const fallback = await store.search(human(), 'marker');
  assert.equal(fallback.hits[0]?.documentId, doc.id);
  assert.equal(fallback.status.vector, 'model-error');
  invalid = false;
  await store.index(human());
  assert.equal((await store.search(human(), 'different')).status.mode, 'hybrid');
});
