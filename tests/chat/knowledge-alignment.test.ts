/** Independent mixed-language development set. Both arms use the very same local E5 model and raw index. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { createLocalKnowledgeEmbedder, type KnowledgeEmbedder } from '../../src/chat/knowledge-vector.ts';
import { openKnowledge } from '../../src/chat/knowledge.ts';

const cases = [
  ["The observatory opens its rooftop telescopes to visitors on Friday evenings.","天文馆在一楼展厅销售星空明信片。","什么时候能到天文台楼顶用望远镜观星？"],
  ["Hand in your damaged luggage report at the arrivals desk before leaving the airport.","机场行李转盘旁边有免费的行李推车。","托运行李破损应该在哪里申报？"],
  ["A pot of fresh basil needs at least six hours of sunshine each day.","薄荷可以剪一枝放在水里生根。","盆栽罗勒每天要晒多久太阳？"],
  ["When an avalanche warning is in effect, the mountain pass is closed to all vehicles.","雪山景区每天都有观光大巴接送游客。","发生雪崩预警时车辆能走山口公路吗？"],
  ["透析室在住院楼三层，乘东侧电梯可直达。","The hospital pharmacy accepts electronic prescriptions.","How do I get to the dialysis unit?"],
  ["演出开始后迟到的观众须等到幕间休息才能入场。","Tickets for the theatre are available at the box office.","When can latecomers enter the theatre?"],
  ["油画须避开阳光直射，存放在干燥阴凉处。","Painting classes provide all brushes and materials.","How should oil paintings be stored away from sunlight?"],
  ["租用皮划艇时，所有乘客必须穿救生衣。","The boathouse hires rowing boats until six pm.","Is a life jacket required when renting a kayak?"],
  ["An expired passport must be renewed in person at the consulate.","使领馆网站列出了签证预约的开放时间。","护照过期后需要本人去哪里办理换发？"],
  ["To prevent pipes from freezing, insulate outdoor water lines before winter.","冬季供暖账单可以在手机上缴纳。","怎样避免室外水管在冬天结冰？"],
  ["A bicycle helmet must be replaced after any serious impact.","山地自行车租赁点提供不同高度的座椅。","骑行头盔受到严重撞击之后还能继续用吗？"],
  ["Wash a wool sweater by hand in cold water and lay it flat to dry.","服装店为会员提供免费的试衣服务。","羊毛衫应该怎样清洗和晾干？"],
] as const;
const absent = ['鲸鱼要多久换一次气？','What is the boiling point of mercury?', '什么是月食？','How many players are on a hockey team?'];

test('calibration rejects wrong models and invalid query dimensions, then reuses one verified basis', async t => {
  const model = createLocalKnowledgeEmbedder(mkdtempSync(join(tmpRoot,'alignment-basis-')));
  t.after(async () => { await model.close?.(); });
  assert.ok(model.alignment);
  assert.equal(await model.alignment('different-encoder'),undefined);
  const [first,again] = await Promise.all([model.alignment(model.id),model.alignment(model.id)]);
  assert.ok(first);
  assert.equal(again,first);
  assert.equal(first.modelId,model.id);
  assert.equal(first.prepare([new Float32Array(1)]),undefined);
  assert.equal(first.prepare([new Float32Array(384).fill(NaN)]),undefined);
  assert.equal(first.prepare([new Float32Array(384)]),undefined);
});

test('calibration failure cannot turn a valid E5 query into keyword lookup or re-embed a short paragraph', async t => {
  const root = mkdtempSync(join(tmpRoot,'alignment-failure-'));
  const model = createLocalKnowledgeEmbedder(root);
  let queries = 0, passages = 0;
  const observed: KnowledgeEmbedder = {...model,
    alignment() { throw Error('calibration unavailable'); },
    embed(input,kind) {
      if (kind === 'passage') passages += input.length; else queries++;
      return model.embed(input,kind);
    },
  };
  const store = openKnowledge(root,{embedder:observed});
  t.after(() => store.close());
  const reader = {ownerId:'local'};
  const paid = store.importDocument({...reader,management:true},{filename:'benefits.md',
    markdown:'# Paid time off\nAll salaried workers receive ten paid vacation days each year.'}).document;
  for (let i=0;i<2;i++) {
    const result = await store.search(reader,'annual leave entitlement');
    assert.equal(result.status.mode,'hybrid');
    assert.equal(result.hits[0]?.documentId,paid.id);
  }
  assert.deepEqual([queries,passages],[2,1]);
});

test('one bilingual catalog improves both directions while retaining same-language, no-answer and exact controls', async t => {
  const root = mkdtempSync(join(tmpRoot,'alignment-'));
  const model = createLocalKnowledgeEmbedder(root);
  const owner = {ownerId:'owner',management:true,projectId:'alpha'};
  const reader = {ownerId:'guest',projectId:'alpha',libraryIds:['docs']};
  const denied = new Set<string>();
  /** Explicitly disable alignment in the control without substituting a single vector. */
  const control: KnowledgeEmbedder = {id:model.id,dimensions:model.dimensions,minSimilarity:model.minSimilarity,
    calibration:model.calibration,availability:model.availability,passages:model.passages,embed:model.embed};
  const allowSource = (_project:string | undefined,id:string) => !denied.has(id);
  let store = openKnowledge(root,{embedder:control,allowSource});
  t.after(async () => { await store.close(); });
  const ids = cases.flatMap(([answer,distractor],i) => [answer,distractor].map((markdown,j) =>
    store.importDocument(owner,{filename:'entry'+i+'-'+j+'.md',markdown,libraryId:'docs'}).document.id));
  const exact = store.importDocument(owner,{filename:'release.md',markdown:'Use Storage::pin_item for v3.8.',libraryId:'docs'}).document;
  const trap = store.importDocument(owner,{filename:'trap.md',markdown:cases[9][2],libraryId:'docs'}).document;
  denied.add(trap.id);
  store.importDocument({...owner,projectId:'beta'},{filename:'other.md',markdown:cases[4][2],libraryId:'docs'});
  assert.equal((await store.index(reader,64)).indexed,ids.length+1);
  /** Rank only the independently labelled document. A same-topic distraction receives no partial credit. */
  async function evaluate() {
    const ranks: number[] = [];
    for (const [i,[,,query]] of cases.entries()) {
      const {hits,status} = await store.search(reader,query,{limit:3});
      assert.equal(status.mode,'hybrid');
      assert.ok(hits.every(hit => ids.includes(hit.documentId) || hit.documentId === exact.id));
      ranks.push(1+hits.findIndex(hit => hit.documentId === ids[i*2]));
    }
    const top = (en:boolean) => ranks.filter((r,i) => r === 1 && (i>=4 && i<8) === en).length;
    return {zhToEn:top(false),enToZh:top(true),found:ranks.filter(Boolean).length,ranks};
  }
  const raw = await evaluate();
  await store.close();
  store = openKnowledge(root,{embedder:model,allowSource});
  assert.equal((await store.index(reader,64)).indexed,0);
  const aligned = await evaluate();
  t.diagnostic(JSON.stringify({raw,aligned}));
  assert.ok(aligned.zhToEn > raw.zhToEn && aligned.enToZh > raw.enToZh);
  assert.ok(aligned.zhToEn >= 4 && aligned.enToZh >= 3 && aligned.found >= 9);
  assert.equal(aligned.ranks[9],1);
  assert.equal(aligned.ranks[5],1);
  for (const query of absent) assert.deepEqual((await store.search(reader,query)).hits,[],query);
  for (const [query,id] of [['皮划艇乘客需要穿救生衣吗？',ids[14]],['What day does the observatory open for stargazing?',ids[0]],
    ['Storage::pin_item',exact.id],['v3.8',exact.id]] as const) {
    assert.equal((await store.search(reader,query)).hits[0]?.documentId,id);
  }
  assert.deepEqual((await store.search(reader,'v8.3')).hits,[]);
  denied.add(ids[18]!);
  assert.ok((await store.search(reader,cases[9][2])).hits.every(hit => !denied.has(hit.documentId)));
});
