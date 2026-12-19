/** Check explicit citation navigation and bounded retrieval against real local originals. */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge, type KnowledgeContext } from '../../src/chat/knowledge.ts';
import { createLocalKnowledgeEmbedder } from '../../src/chat/knowledge-vector.ts';
import { DatabaseSync } from 'node:sqlite';

const owner = { ownerId: 'local', management: true, projectId: 'alpha' };
const reader: KnowledgeContext = { ownerId: 'reader', projectId: 'alpha', libraryIds: ['manuals'],
  purpose: 'model', allowModelUse: true, sessionId: 'session', runId: 'run' };

/** Open an isolated catalog and allow only the bundled offline encoder when requested. */
function fixture(t: TestContext, semantic = false, allowSource?: (project: string | undefined, id: string, name: string) => boolean) {
  const root = mkdtempSync(join(tmpRoot, 'knowledge-nav-'));
  const store = openKnowledge(root, {allowSource, embedder:semantic ? undefined : null});
  t.after(() => store.close());
  /** Create independently versioned sources in the selected project and library. */
  function add(filename: string, markdown: string, projectId = 'alpha', libraryId = 'manuals') {
    return store.importDocument({...owner,projectId}, {filename, markdown, scope:{kind:'project',projectId}, libraryId}).document;
  }
  return {root,store,add};
}

test('a visible Markdown edge navigates once to a unique current heading without returning its body', async t => {
  const {store,add} = fixture(t);
  const target = add('policy.md','# Rules\n## Renewal\nOnly the owner can renew.\n## Other\nNot related.');
  const wiki = add('手册.md','# 流程\n## 签收\n由管理员签字。');
  add('start.md','# Welcome\nstartMarker [read](policy.md#Renewal) [[手册.md#签收]] [[policy.md#Renewal]]');
  const [hit] = (await store.search(reader,'startMarker')).hits;
  assert.ok(hit);
  const edges = hit.related.filter(link => link.relation === 'reference');
  assert.equal(edges.length,2);
  assert.deepEqual(edges.map(e => e.documentId),[target.id,wiki.id]);
  assert.deepEqual(store.read(reader,hit)?.related,hit.related);
  assert.doesNotMatch(JSON.stringify(edges),/Only the owner|管理员签字/);
  const edge = edges[0]!;
  assert.deepEqual(edge,{relation:'reference', documentId:target.id, version:target.version,sectionId:edge.sectionId,
    filename:'policy.md',headingPath:['Rules','Renewal'],startLine:2,endLine:3});
  assert.equal(store.read(reader,edge)?.text,'## Renewal\nOnly the owner can renew.\n');
  assert.equal(store.read({...reader,libraryIds:[]},edge),null);
  assert.equal(store.read({...reader,allowModelUse:false},edge),null);
  store.update(owner,target.id,{markdown:'# Rules\n## Renewal\nNew policy.'});
  assert.equal(store.read(reader,edge),null);
  assert.equal(store.read(reader,hit)?.related[0]?.version,target.version+1);
  store.update(owner,target.id,{active:false});
  assert.deepEqual(store.read(reader,hit)?.related.map(e => e.documentId),[wiki.id]);
});

test('unsafe, cyclic, ambiguous, stale and inaccessible targets cannot create navigation edges', async t => {
  const {store,add,root} = fixture(t);
  const raw = ['# Source','entryMarker [[start.md#Source]] [[loop.md#Loop]] [[private.md#Hidden]] [[else.md#Other]]',
    '[[duplicates.md#Here]] [[ambiguous.md#Where]] [[missing.md#None]] [[dirty.md#Changed]]',
    '[remote](https://example.invalid/ok.md#Real) [path](../ok.md#Real) [[./ok.md#Real]]',
    '![image](ok.md#Real) `[[ok.md#Real]]`','~~~md','[sample](ok.md#Real)','~~~'].join('\n');
  add('start.md',raw);
  add('ok.md','# Real\nSafe target.');
  add('loop.md','# Loop\n[[start.md#Source]]');
  add('private.md','# Hidden\nsecret','beta');
  add('else.md','# Other\nother library','alpha','other');
  add('duplicates.md','# Here\nfirst');
  add('duplicates.md','# Here\nsecond');
  add('ambiguous.md','# Where\nA\n# Where\nB');
  const dirty = add('dirty.md','# Changed\nold');
  writeFileSync(join(root,'knowledge','originals',dirty.id,'1.md'),'different');
  const [hit] = (await store.search(reader,'entryMarker')).hits;
  assert.ok(hit);
  assert.deepEqual(hit.related,[]);
  assert.deepEqual(store.read(reader,hit)?.related,[]);
});

test('host source decisions precede indexing, calibration and top K and fail closed after revocation', async t => {
  let grant = false, fail = false;
  const checked = new Set<string>();
  const {store,add} = fixture(t,true,(project,_id,name) => {
    checked.add(name);
    if (fail) throw Error('unavailable');
    return project === 'alpha' && (grant || name === 'entry.md');
  });
  const entry = add('entry.md','# Benefits\nAll salaried workers receive ten paid vacation days each year. [[hidden0.md#Internal]]');
  for (let i=0; i<12; i++) add('hidden' + i + '.md','# Internal\nannual leave entitlement ' + i);
  add('other.md','# Internal\nannual leave entitlement','beta');
  assert.equal((await store.index(reader,32)).indexed,1);
  const result = await store.search(reader,'annual leave entitlement',{limit:1});
  assert.equal(result.hits[0]?.documentId,entry.id);
  assert.equal(result.hits[0]?.match,'semantic');
  assert.deepEqual(result.hits[0]?.related,[]);
  assert.ok(!checked.has('other.md'));
  grant = true;
  const ref = store.read(reader,result.hits[0]!)?.related[0];
  assert.ok(ref && ref.relation === 'reference');
  grant = false;
  assert.equal(store.read(reader,ref),null);
  assert.equal(store.canReadDocumentVersion(reader,ref),false);
  fail = true;
  assert.equal(store.read(reader,result.hits[0]!),null);
  assert.deepEqual((await store.search(reader,'Benefits',{keywordOnly:true})).hits,[]);
});

test('the installed tokenizer covers long original offsets with overlapping bounded passages and one short passage', async t => {
  const root = mkdtempSync(join(tmpRoot,'knowledge-windows-'));
  const model = createLocalKnowledgeEmbedder(root);
  t.after(async () => { await model.close?.(); });
  assert.ok(model.passages);
  const short = await model.passages('only once',['Manual']);
  assert.equal(short.length,1);
  assert.equal(short[0]?.input,'Manual\nonly once');
  const paragraphs = await model.passages('First paragraph.\r\n\r\nSecond topic.',['Manual']);
  assert.deepEqual(paragraphs.map(w => w.input),['Manual\nFirst paragraph.','Manual\nSecond topic.']);
  const text = '变更记录😀保留全部信息。'.repeat(140) + '最后一条证据。';
  const windows = await model.passages(text,['Manual','记录']);
  assert.ok(windows.length > 1 && windows.length <= 32);
  assert.equal(windows[0]?.start,0);
  assert.equal(windows.at(-1)?.end,text.length);
  for (const [i,window] of windows.entries()) {
    assert.equal(window.input,'Manual / 记录\n' + text.slice(window.start,window.end));
    assert.ok(window.input.isWellFormed() && window.tokens <= 512 && window.tokens > 0);
    if (i) {
      assert.ok(window.start < windows[i-1]!.end);
      assert.ok(window.end > windows[i-1]!.end);
    }
  }
});

test('real E5 finds a cross-language answer beyond token 512 and reindexes only obsolete passages', async t => {
  const {store,add,root} = fixture(t,true);
  const query = 'Where can I park an electric car to recharge its battery?';
  const evidence = '电动汽车充电桩位于地下停车场二层东侧。';
  const markdown = '# 记录\n' + '员工打印报表需要登记。'.repeat(85) + '\n' + evidence;
  const answer = add('instructions.md',markdown);
  add('calendar.md','# Calendar\nStaff meetings are held on Mondays.');
  assert.equal((await store.index(reader)).indexed,2);
  assert.deepEqual((await store.search(reader,query,{keywordOnly:true})).hits,[]);
  const result = await store.search(reader,query);
  assert.equal(result.status.vector,'ready');
  const hit = result.hits[0];
  assert.equal(hit?.documentId,answer.id);
  assert.equal(hit.match,'semantic');
  assert.ok(hit.snippet.includes(evidence));
  assert.ok(hit.evidence && hit.evidence.startOffset > 512 && hit.evidence.endOffset <= markdown.length);
  assert.ok(markdown.slice(hit.evidence.startOffset,hit.evidence.endOffset).includes(evidence));
  assert.equal(store.read(reader,hit)?.text,markdown);
  assert.equal((await store.index(reader)).indexed,0);
  const db = new DatabaseSync(join(root,'knowledge','catalog.sqlite'));
  try { db.prepare('UPDATE sections SET vector_model=? WHERE document_id=?').run('legacy-v1',answer.id); }
  finally { db.close(); }
  assert.equal((await store.index(reader)).indexed,1);
  assert.equal((await store.search(reader,query)).hits[0]?.documentId,answer.id);
});

test('local E5 admits semantic evidence before lexical bonuses and never lets other projects consume its candidates', async t => {
  const {store,add} = fixture(t,true);
  const query = 'What is the refund deadline for returned purchases?';
  const source = add('answers.md','商品退货退款必须在签收后七天内申请，原路返款。');
  const lure = add('theme.md','The refund chart uses orange labels. The deadline field is green. Purchases uses a bold typeface.');
  for (let i=0;i<48;i++) add('hidden-' + i + '.md',query + ' private ' + i,'beta');
  const lexical = await store.search(reader,query,{keywordOnly:true});
  assert.equal(lexical.status.mode,'keyword');
  assert.equal(lexical.hits[0]?.documentId,lure.id);
  const semantic = await store.search(reader,query);
  assert.equal(semantic.status.mode,'hybrid');
  assert.equal(semantic.status.vector,'ready');
  assert.deepEqual(semantic.hits.map(h => h.documentId),[source.id]);
  assert.equal(semantic.hits[0]?.match,'semantic');
  assert.deepEqual((await store.search(reader,'Which ocean has the greatest average depth?')).hits,[]);
  const config = add('settings.md','# Paths\nUse `src/net/driver.ts` in v2.3 with `Cloud::open_session`.');
  for (const term of ['src/net/driver.ts','Cloud::open_session','v2.3']) {
    assert.equal((await store.search(reader,term)).hits[0]?.documentId,config.id);
  }
  assert.deepEqual((await store.search(reader,'v3.2')).hits,[]);
  assert.deepEqual((await store.search(reader,'wrong/path/driver.ts')).hits,[]);
  assert.deepEqual((await store.search(reader,'src/net/missing.ts')).hits,[]);
});

test('a bounded one-hop read cannot walk a three-document cycle or expand beyond four distinct references', async t => {
  const {store,add} = fixture(t);
  add('b.md','# Second\n[[c.md#Third]]');
  add('c.md','# Third\n[[a.md#First]]');
  const refs = Array.from({length:6},(_,i) => {
    add('safe'+i+'.md','# Evidence\nContent '+i);
    return '[[safe'+i+'.md#Evidence]]';
  });
  add('a.md','# First\ncycleMarker [[b.md#Second]] ' + refs.join(' '));
  const [hit] = (await store.search(reader,'cycleMarker')).hits;
  assert.ok(hit);
  assert.equal(hit.related.length,4);
  assert.ok(hit.related.every(ref => ref.relation === 'reference' && ref.filename.startsWith('safe')));
});
