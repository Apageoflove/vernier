// 离线验证原文边界、提取授权和关键词与本地向量的召回差异。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge, type KnowledgeContext } from '../../src/chat/knowledge.ts';
import { knowledgeTerms } from '../../src/chat/knowledge-markdown.ts';
import { splitKnowledgeText } from '../../src/chat/knowledge-retrieval.ts';

const owner: KnowledgeContext = { ownerId: 'owner', management: true, projectId: 'alpha' };
const viewer: KnowledgeContext = { ownerId: 'reader', projectId: 'alpha' };

/** 隔离所有原件和数据库，只有实测用例加载已安装的本地模型。 */
function fixture(t: TestContext, local = false) {
  const root = mkdtempSync(join(tmpRoot, 'retrieval-'));
  const open = () => openKnowledge(root, local ? {} : { embedder: null });
  let store = open();
  t.after(async () => { await store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store,
    /** Reopen the exact catalog to test persistence and migration. */
    async reopen() { await store.close(); return store = open(); } };
}

test('explicit text imports reject opaque or unsafe content without changing preview-only originals', async t => {
  const { store } = fixture(t);
  for (const bytes of [Buffer.of(255), Buffer.from(''), Buffer.from('  \r\n'), Buffer.from('a\0b'), Buffer.from('a\x01b')]) {
    assert.throws(() => store.importOriginal(owner, { filename: 'data.txt', bytes, extractText: true }), { code: 'invalid-input' });
  }
  for (const filename of ['photo.jpg', 'invoice.pdf', 'unknown.blob']) {
    const input = { filename, bytes: Buffer.from('opaqueToken ' + filename) };
    assert.throws(() => store.importOriginal(owner, { ...input, extractText: true }), { code: 'invalid-input' });
    assert.equal(store.importOriginal(owner, input).document.indexState, 'original-only');
  }
  assert.deepEqual((await store.search(viewer, 'opaqueToken')).hits, []);
});

test('only a versioned owner action indexes a legacy text original and changing bytes requires new consent', async t => {
  const f = fixture(t);
  const source = '\uFEFFfirst\r\n' + '电池温度正常\r\n'.repeat(120) + 'quartzProbe 42\r\n';
  const bytes = Buffer.from(source);
  const input = { filename: 'record.log', bytes };
  const doc = f.store.importOriginal(owner, input).document;
  assert.equal(doc.indexState, 'original-only');
  assert.equal(f.store.rebuild(owner).rebuilt, 0);
  assert.equal(f.store.importOriginal(owner, { ...input, extractText: true }).duplicate, true);
  assert.deepEqual((await f.store.search(viewer, 'quartzProbe')).hits, []);
  const opts = { expectedRevision: doc.revision, extractText: true };
  assert.throws(() => f.store.rebuildText(viewer, doc.id, opts), { code: 'not-found' });
  assert.throws(() => f.store.rebuildText({ ...owner, projectId: 'beta' }, doc.id, opts), { code: 'not-found' });
  const enabled = f.store.rebuildText(owner, doc.id, opts);
  assert.equal(enabled.extractText, true);
  assert.equal(enabled.version, doc.version + 1);
  assert.throws(() => f.store.rebuildText(owner, doc.id, opts), { code: 'conflict' });
  const store = await f.reopen();
  assert.equal(store.rebuild(owner).rebuilt, 1);
  const { hits, status } = await store.search(viewer, 'quartzProbe');
  assert.equal(status.degraded, true);
  assert.equal(status.vector, 'disabled');
  assert.equal(hits.length, 1);
  const hit = hits[0]!;
  assert.equal(hit.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(hit.endLine, 122);
  assert.equal(store.read(viewer, hit)?.text, source.slice(hit.startOffset, hit.endOffset));
  assert.deepEqual(store.readOriginal(viewer, hit)?.bytes, bytes);
  assert.equal(store.read({ ...viewer, projectId: 'beta' }, hit), null);
  assert.equal(store.read({ ...viewer, purpose: 'model', allowModelUse: false }, hit), null);
  assert.equal(store.read({ ...viewer, libraryIds: [] }, hit), null);
  const replaced = store.replaceOriginal(owner, doc.id, { ...input, expectedRevision: enabled.revision, bytes: Buffer.from('replacementMarker') });
  assert.equal(replaced.indexState, 'original-only');
  assert.equal(store.read(viewer, hit), null);
  assert.deepEqual((await store.search(viewer, 'replacementMarker')).hits, []);
});

test('an old catalog upgrades in place without indexing stored text or invalidating Markdown references', async t => {
  const f = fixture(t);
  const library = f.store.createLibrary(owner, { name: 'Original name' });
  const bytes = Buffer.from('legacyText');
  const doc = f.store.importOriginal(owner, { filename: 'legacy.txt', bytes, libraryId: library.id }).document;
  const md = f.store.importDocument(owner, { filename: 'old.md', markdown: 'stableEvidence', libraryId: library.id }).document;
  const [citation] = (await f.store.search(viewer, 'stableEvidence')).hits;
  assert.ok(citation);
  await f.store.close();
  // Restore only this temporary catalog to the schema that predates text extraction.
  const old = new DatabaseSync(join(f.root, 'knowledge', 'catalog.sqlite'));
  try { old.exec('ALTER TABLE documents DROP COLUMN extract_text'); } finally { old.close(); }
  const upgraded = await f.reopen();
  upgraded.updateLibrary(owner, library.id, { name: 'Renamed' });
  assert.equal(upgraded.read(viewer, citation)?.sha256, md.sha256);
  assert.equal(upgraded.list(owner).find(row => row.id === doc.id)?.extractText, false);
  assert.deepEqual(upgraded.readOriginal(viewer, { documentId: doc.id, version: 1 })?.bytes, bytes);
  assert.equal(upgraded.rebuild(owner).rebuilt, 1);
  assert.deepEqual((await upgraded.search(viewer, 'legacyText')).hits, []);
  assert.equal(upgraded.read(viewer, citation)?.text, 'stableEvidence');
  assert.deepEqual(upgraded.describeLibraries({ ...viewer, purpose: 'model', allowModelUse: true, sessionId: 's' },
    [library.id]).files.map(item => Object.keys(item).sort()), Array(2).fill(['authority', 'filename', 'libraryId', 'version']));
});

test('persisted extraction is per original, cannot override host bytes, and expires on disable or revocation', async t => {
  const { store, root } = fixture(t);
  const library = store.createLibrary(owner, { name: 'Shared text' });
  for (const ext of ['txt', 'log', 'csv', 'tsv', 'json', 'yaml', 'yml']) {
    const bytes = Buffer.from('pulsarKey ' + ext);
    const input = { filename: 'row.' + ext, bytes, libraryId: library.id, extractText: true };
    const doc = store.importOriginal(owner, input).document;
    assert.equal(doc.extractText, true);
    assert.equal(doc.indexState, 'ready');
    const hit = (await store.search(viewer, 'pulsarKey', { limit: 12 })).hits.find(h => h.documentId === doc.id);
    assert.ok(hit);
    assert.equal(store.read(viewer, hit)?.text, bytes.toString());
    assert.throws(() => store.replaceOriginal({ ...owner, projectId: 'elsewhere' }, doc.id,
      { ...input, bytes: Buffer.from('not permitted'), expectedRevision: 1 }), { code: 'not-found' });
    const malicious = { expectedRevision: 1, extractText: true, bytes: Buffer.from('nonOwnerContent'), filename: 'fake.log' };
    const rebuilt = store.rebuildText(owner, doc.id, malicious);
    assert.equal(rebuilt.sha256, doc.sha256);
    assert.equal(rebuilt.version, doc.version);
    assert.equal(store.read(viewer, hit)?.text, bytes.toString());
    const off = store.rebuildText(owner, doc.id, { expectedRevision: rebuilt.revision, extractText: false });
    assert.equal(off.indexState, 'original-only');
    assert.equal(store.read(viewer, hit), null);
    assert.deepEqual((await store.search(viewer, 'pulsarKey')).hits, []);
    store.remove(owner, doc.id);
    assert.equal(store.read(viewer, hit), null);
  }
  const doc = store.importOriginal(owner, { filename: 'notes.txt', bytes: Buffer.from('lightcone'), libraryId: library.id, extractText: true }).document;
  const [ref] = (await store.search(viewer, 'lightcone')).hits;
  assert.ok(ref);
  store.update(owner, doc.id, { active: false });
  assert.equal(store.read(viewer, ref), null);
  store.update(owner, doc.id, { active: true });
  store.updateLibrary(owner, library.id, { scope: { kind: 'private' } });
  assert.deepEqual((await store.search(viewer, 'lightcone')).hits, []);
  assert.equal(store.read(viewer, ref), null);
  writeFileSync(join(root, 'knowledge', 'originals', doc.id, '1.bin'), 'tampered');
  assert.deepEqual((await store.search(owner, 'lightcone')).hits, []);
  assert.equal(store.read(owner, ref), null);
  assert.equal(store.list(owner)[0]?.indexState, 'source-error');
});

test('title paths rank above incidental mentions, deduplicate sections and guide scoped adjacent reads', async t => {
  const { store } = fixture(t);
  const input = ['# Manual', '## orbit calibration', 'first instruction', '## Related', 'nextOnlyMarker',
    '## Repeat', 'orbit calibration example', '## Repeat', 'orbit calibration example', '## Notes', 'orbit calibration note'].join('\n');
  const main = store.importDocument(owner, { filename: 'z.md', markdown: input }).document;
  const other = store.importDocument(owner, { filename: 'a.md', markdown: 'For orbit calibration refer to the manual.' }).document;
  const search = () => store.search(viewer, 'orbit calibration', { keywordOnly: true, limit: 10 });
  const { hits } = await search();
  assert.deepEqual((await search()).hits, hits);
  assert.equal(hits.length, 4);
  assert.deepEqual(hits.map(hit => hit.documentId), [main.id, other.id, main.id, main.id]);
  const hit = hits[0]!;
  assert.deepEqual(hit.headingPath, ['Manual', 'orbit calibration']);
  assert.ok(!JSON.stringify(hits).includes('nextOnlyMarker'));
  const adjacent = hit.related.find(ref => ref.relation === 'next');
  assert.ok(adjacent);
  assert.equal(store.read(viewer, adjacent)?.text, '## Related\nnextOnlyMarker\n');
  assert.equal(store.read({ ...viewer, libraryIds: [] }, adjacent), null);
  assert.equal((await store.search(viewer, 'unrelated_identifier')).hits.length, 0);
  assert.equal((await store.search(viewer, 'orbit calibration v5.7')).hits.length, 0);
  store.update(owner, main.id, { markdown: '# Different\nrevised' });
  assert.equal(store.read(viewer, hit), null);
  assert.equal(store.read(viewer, adjacent), null);
});

test('the snippet includes matching evidence near the end and an unrelated neighbour is never a hit', async t => {
  const { store } = fixture(t);
  store.importOriginal(owner, { filename: 'audit.tsv', extractText: true,
    bytes: Buffer.from('x\t'.repeat(308) + 'lateEvidence 173\n' + 'secondEntry '.repeat(18)) });
  const { hits } = await store.search(viewer, 'lateEvidence');
  assert.equal(hits.length, 1);
  assert.match(hits[0]!.snippet, /lateEvidence 173/);
  assert.ok(Array.from(hits[0]!.snippet).length <= 240);
  assert.equal(hits[0]!.related[0]?.relation, 'next');
});

test('offline E5 ranks nonliteral evidence above lexical distractors and supports exact deep reads', {
  skip: process.env.HARNESS_KNOWLEDGE_MODEL_SMOKE !== '1' && 'requires the installed offline E5 runtime',
}, async t => {
  const { store } = fixture(t, true);
  const examples = [
    ['How do I regain access after forgetting my password?', '忘记密码后，在登录页选择找回密码，通过注册邮箱的验证码重置。'],
    ['What is the refund deadline for returned purchases?', '商品退货退款必须在签收后七天内申请，原路返款。'],
    ['Where can I park an electric car to recharge its battery?', '电动汽车充电桩位于地下停车场二层东侧。'],
  ] as const;
  const corpus = [...examples.map(([, text]) => text), '员工离职须归还门禁卡，设备请交给人事。', '订单发货后可查询物流轨迹。',
    '停车场月卡需到前台办理。', 'The password field is rendered in blue.', 'The refund chart uses orange labels.',
    'Where can I park the trailer? A trailer parking permit is required.'];
  const docs = corpus.map((text, i) => store.importOriginal(owner, {
    filename: 'source-' + i + '.txt', bytes: Buffer.from(text), extractText: true,
  }).document);
  const indexed = await store.index(viewer, 32);
  assert.equal(indexed.indexed, docs.length, JSON.stringify(indexed.status));
  const ranks: number[] = [];
  for (const [i, [query, evidence]] of examples.entries()) {
    assert.deepEqual(knowledgeTerms(query).filter(term => knowledgeTerms(evidence).includes(term)), []);
    const keyword = await store.search(viewer, query, { keywordOnly: true });
    const hybrid = await store.search(viewer, query);
    assert.equal(keyword.status.mode, 'keyword');
    assert.equal(hybrid.status.mode, 'hybrid');
    assert.equal(hybrid.status.degraded, false);
    const expected = docs[i]!.id;
    const keywordRank = 1 + keyword.hits.findIndex(hit => hit.documentId === expected);
    const rank = 1 + hybrid.hits.findIndex(hit => hit.documentId === expected);
    t.diagnostic(`${query} keyword=${keywordRank || 'miss'} hybrid=${rank || 'miss'} candidates=${hybrid.hits.map(hit => hit.filename)}`);
    assert.equal(keywordRank, 0);
    ranks.push(rank);
    if (rank) {
      const ref = hybrid.hits[rank - 1]!;
      assert.equal(ref.match, 'semantic');
      assert.equal(store.read(viewer, ref)?.text, evidence);
      assert.equal(store.read({ ...viewer, projectId: 'unrelated' }, ref), null);
    }
  }
  for (const question of ['What do hummingbirds eat?', 'How far is Saturn from Earth?', 'nonexistent::feature_v37']) {
    assert.deepEqual((await store.search(viewer, question)).hits, [], question);
  }
  assert.deepEqual(ranks, [1, 1, 1]);
});

test('local E5 needs consistent separated leaders to recover weak semantic matches across independent documents', {
  skip: process.env.HARNESS_KNOWLEDGE_MODEL_SMOKE !== '1' && 'requires the installed offline E5 runtime',
}, async t => {
  const { store } = fixture(t, true);
  const items = ['本店可为顾客免费修改裤脚长度。', '宠物乘车时必须关在航空箱内。', '植物缺水时，叶片会变黄并逐渐脱落。',
    '图书借阅期为四周，到期前可续借一次。', '员工午餐补贴每月随工资发放。', '暴雨期间请远离低洼地带。',
    '自行车请停放在西门车棚。', '洗衣时请把深色与浅色衣物分开。', '包裹通常在两个工作日内送到。'];
  const docs = items.map((item, i) => store.importOriginal(owner, {
    filename: 'note-' + i + '.txt', bytes: Buffer.from(item), extractText: true,
  }).document);
  assert.equal((await store.index(viewer)).indexed, docs.length);
  const question = 'What causes the leaves to turn yellow?';
  assert.deepEqual((await store.search(viewer, question, { keywordOnly: true })).hits, []);
  const [hit] = (await store.search(viewer, question)).hits;
  assert.equal(hit?.documentId, docs[2]!.id);
  assert.equal(store.read(viewer, hit!)?.text, items[2]);
  for (const unrelated of ['如何调节电吉他的音量？', '股票分红日期是哪天？']) {
    assert.deepEqual((await store.search(viewer, unrelated)).hits, [], unrelated);
  }
});

test('plain text boundaries preserve BOM, physical lines, CRLF, astral characters and exact UTF-16 slices', () => {
  const source = '\uFEFF编号,字段\r\n' + 'a'.repeat(765) + '🌿'.repeat(1400) + '\r\n' + 'b'.repeat(767) + '\r\n尾行';
  const chunks = splitKnowledgeText(source);
  assert.ok(chunks.length > 3);
  assert.deepEqual(splitKnowledgeText(source), chunks);
  assert.equal(chunks.map(part => part.text).join(''), source);
  for (const part of chunks) {
    assert.ok(part.text.length <= 768 && part.text.isWellFormed());
    assert.equal(source.slice(part.startOffset, part.endOffset), part.text);
    assert.notEqual(source.slice(part.endOffset - 1, part.endOffset + 1), '\r\n');
    assert.equal(part.startLine, source.slice(0, part.startOffset).split('\r\n').length);
    assert.equal(part.endLine, source.slice(0, part.endOffset - 1).split('\r\n').length);
  }
  assert.deepEqual(splitKnowledgeText('a\rb\nc\r\nd').map(part => [part.startLine, part.endLine]), [[1,4]]);
});
