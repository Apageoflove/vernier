/** Independent E5 examples check competing languages and unrelated questions with similar phrasing. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openKnowledge } from '../../src/chat/knowledge.ts';
import { createLocalKnowledgeEmbedder } from '../../src/chat/knowledge-vector.ts';
import { evidenceTopic, prepareEvidence, topicQuery, topicMean } from '../../src/chat/knowledge-alignment.ts';
import { tmpRoot } from '../helpers/platform.ts';

const docs = [
  'Keep exposed photographic film away from daylight until it has been developed in the darkroom.',
  'A lost library card can be deactivated at the front desk with proof of identity.',
  'Children under twelve must be accompanied by a parent on the climbing wall.',
  'A rehearsal room can be reserved online up to three days in advance.',
  '通知栏每周公布下一批展览的开放日期，参展者请关注网站。',
  '新会员请到前台领取完整的课程表和预约指南。',
  '照片展可以线上预约，由工作人员核对身份后进入展厅。',
  '艺术中心的营业时间和假期安排可以通过公众号查询。',
  '美术馆提供自助语音导览设备，离开前需要归还。',
  '画室不提供画笔和颜料，请学员自行准备。',
  '树苗移栽以后要保持土壤湿润，直到新根长出。',
  '古籍修复工作要在恒温恒湿的专用房间进行。',
];

const owner = { ownerId: 'owner', management: true, projectId: 'studio' };
const reader = { ownerId: 'reader', projectId: 'studio' };

test('topic views preserve adjacent CJK characters and require absolute support before any language bonus', () => {
  assert.equal(topicQuery('如何让风筝在逆风中起飞？',['让','风筝','逆','风','起飞']),'让风筝在逆风中起飞');
  assert.equal(topicQuery('Where is the nearest airport?', ['nearest','airport']),'nearest airport');
  assert.equal(evidenceTopic(0.28,0.27,0.075),undefined);
  assert.equal(evidenceTopic(0.51,0.19,0),undefined);
  assert.equal(evidenceTopic(0.37,NaN,0.05),undefined);
  assert.equal(evidenceTopic(0.4,0.4,0),0.4);
  assert.ok(evidenceTopic(0.4,0.4,0.05)! > 0.4);
});

test('a repeated introductory question cannot outweigh an unrelated core in either direction', () => {
  assert.ok(topicMean([0.67,0.25]) < 0.35);
  assert.equal(topicMean([0.4,0.4]),0.4);
  assert.equal(topicMean([0.5]),0.5);
});

test('reverse comparison reuses only the same short passage and never caches the text itself', async t => {
  const model = createLocalKnowledgeEmbedder(mkdtempSync(join(tmpRoot,'e163-reverse-')));
  t.after(async () => { await model.close?.(); });
  const basis = await model.alignment!(model.id);
  assert.ok(basis);
  const query = 'How can I deactivate my library card?';
  const [full] = await model.embed([query],'query');
  const cache = new Map<string,Float32Array>();
  let reads = 0;
  const views = await prepareEvidence({ ...model, embed(texts,role) {
    if (role === 'query' && texts.includes(docs[1]!)) reads++;
    return model.embed(texts,role);
  } },basis,query,['deactivate','library','card'],[full!],cache);
  assert.ok(views);
  const first = await views.reverse(docs[1]!);
  assert.ok(first! > 0.30);
  assert.equal(await views.reverse(docs[1]!),first);
  assert.equal(reads,1);
  assert.notEqual(await views.reverse(docs[1]+' Updated.'),first);
  assert.equal(cache.size,2);
  assert.ok([...cache.keys()].every(key => /^[a-f0-9]{64}$/.test(key)));
  assert.equal(await views.reverse('a'.repeat(241)),undefined);
});

test('cross-language evidence outranks a same-language identity check and weak echoes are rejected', async t => {
  const root = mkdtempSync(join(tmpRoot,'e163-views-'));
  const model = createLocalKnowledgeEmbedder(root);
  const store = openKnowledge(root,{ embedder: model });
  t.after(() => store.close());
  const ids = docs.map((markdown,i) => store.importDocument(owner,{ filename: 'entry-'+i+'.md', markdown }).document.id);
  assert.equal((await store.index(reader,64)).indexed,docs.length);
  for (const [query,expected] of [
    ['借书证丢了，带什么去哪里挂失？',1],
    ['小朋友攀岩能不能自己上墙？',2],
    ['练琴用的排练厅最早能提前几天预订？',3],
    ['Can I make an online booking for the photo show?',6],
    ['How often should I water newly transplanted saplings?',10],
  ] as const) {
    const { hits,status } = await store.search(reader,query);
    assert.equal(status.mode,'hybrid');
    assert.equal(hits[0]?.documentId,ids[expected],query);
    assert.equal(store.read(reader,hits[0]!)?.text,docs[expected]);
  }
  for (const absent of ['怎么清理布料上的油渍？','怎样查看本季度的降雨量？','How do I clean the lens on my binoculars?']) {
    const { hits,status } = await store.search(reader,absent);
    assert.equal(status.mode,'hybrid');
    assert.deepEqual(hits.map(hit=>hit.filename),[],absent);
  }
});

test('a revocation during reverse encoding wins over the shortlist and over a cached vector', async t => {
  const root = mkdtempSync(join(tmpRoot,'e163-grant-'));
  const model = createLocalKnowledgeEmbedder(root);
  let allowed = true, reads = 0;
  const body = docs[1]!;
  const store = openKnowledge(root,{
    allowSource: () => allowed,
    embedder: { ...model, async embed(texts,role) {
      const vectors = await model.embed(texts,role);
      if (role === 'query' && texts.includes(body)) {
        reads++;
        allowed = false;
      }
      return vectors;
    } },
  });
  t.after(() => store.close());
  const doc = store.importDocument(owner,{ filename: 'manual.md', markdown: body }).document;
  const query = 'How can I deactivate a lost library card?';
  assert.equal((await store.index(reader,8)).indexed,1);
  assert.deepEqual((await store.search(reader,query)).hits,[]);
  assert.equal(reads,1);
  allowed = true;
  const hit = (await store.search(reader,query)).hits[0]!;
  assert.equal(hit.documentId,doc.id);
  assert.equal(hit.sha256,doc.sha256);
  assert.equal(reads,1);
  allowed = false;
  assert.deepEqual((await store.search(reader,query)).hits,[]);
  assert.equal(store.read(reader,hit),null);
});
