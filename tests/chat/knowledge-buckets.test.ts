/** Deterministic offline checks of candidate cost, durable indexing and current permissions. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { openKnowledge } from '../../src/chat/knowledge.ts';
import type { KnowledgeEmbedder } from '../../src/chat/knowledge-vector.ts';
import { documents,questions } from '../../scripts/semantic-lift-fixtures.mjs';

const owner = {ownerId:'owner',projectId:'alpha',management:true};
const viewer = {ownerId:'guest',projectId:'alpha'};

/** Independent deterministic unit vectors. No real encoder, runtime or user catalog is opened. */
function synthetic(t:TestContext) {
  const runtime = mkdtempSync(join(tmpRoot,'knowledge-buckets-'));
  const counts = {reads:0,passages:0};
  const model:KnowledgeEmbedder = {
    id:'synthetic',dimensions:16,minSimilarity:0.95,calibration:'local-e5',
    async embed(texts,kind) {
      if (kind === 'passage') counts.passages+=texts.length;
      return texts.map(text=>{
        const row = new Float32Array(16);
        if (text.includes('orchard') || text.includes('梨树')) row[0]=1;
        else if (text.includes('ocean')) row[2]=1;
        else row[1]=1;
        return row;
      });
    },
    async alignment(modelId) {
      return {modelId,prepare:([query])=>bytes=>{
        counts.reads++;
        const dot = new Float32Array(bytes.buffer,bytes.byteOffset,query!.length).reduce((s,x,i)=>s+x*query![i]!,0);
        return {corrected:[dot],topic:dot};
      }};
    }
  };
  const open = () => openKnowledge(runtime,{embedder:model});
  let store = open();
  const db = new DatabaseSync(join(runtime,'knowledge','catalog.sqlite'),{enableForeignKeyConstraints:true});
  t.after(async()=>{db.close();await store.close();rmSync(runtime,{recursive:true,force:true});});
  return {store,counts,db,model,async reopen(){await store.close();return store=open();}};
}

test('a rare old source survives recent distractors with bounded scoring before and after restart',async t=>{
  const f = synthetic(t);
  const rare = f.store.importDocument(owner,{filename:'rare.md',markdown:'# 园艺\n梨树应在冬季修剪。'}).document;
  assert.equal((await f.store.index(viewer)).indexed,1);
  const markdown = Array.from({length:640},(_,i)=>'# Entry '+i+'\nwarehouse inventory '+i+'\n').join('');
  f.store.importDocument(owner,{filename:'noise.md',markdown});
  for (let i=0;i<5;i++) assert.equal((await f.store.index(viewer,128)).indexed,128);
  const first = await f.store.search(viewer,'orchard');
  t.diagnostic('641 windows, exact comparisons '+f.counts.reads);
  assert.equal(first.hits[0]?.documentId,rare.id);
  assert.ok(f.counts.reads > 0 && f.counts.reads <= 192);
  assert.equal(first.status.degraded,false);
  assert.equal(Number(f.db.prepare('SELECT count(*) AS n FROM knowledge_buckets').get()!.n),641*6);
  const reopened = await f.reopen();
  f.counts.reads=0;
  assert.deepEqual((await reopened.search(viewer,'orchard')).hits,first.hits);
  assert.ok(f.counts.reads>0 && f.counts.reads<=192);
  assert.equal(f.counts.passages,641);
  assert.deepEqual((await reopened.search(viewer,'ocean')).hits,[]);
  assert.ok(f.counts.reads<=384);
  f.counts.reads=0;
  assert.ok((await reopened.search(viewer,'inventory')).hits.length);
  assert.ok(f.counts.reads>0 && f.counts.reads<=192);
  t.diagnostic('dense bucket comparisons '+f.counts.reads);
});

test('bucket projections are stable across restarts, probe adjacent signs and reject invalid rows',async()=>{
  const {projections} = await import('../../src/chat/knowledge-buckets.ts');
  const vector = Float32Array.from({length:384},(_,i)=>Math.sin(i));
  const sets = projections(vector);
  assert.deepEqual(sets,projections(vector.slice()));
  assert.equal(sets.length,6);
  for (const [main,...neighbors] of sets) {
    assert.equal(new Set([main,...neighbors]).size,3);
    for (const other of neighbors) assert.equal((other^main!).toString(2).replaceAll('0','').length,1);
  }
  assert.throws(()=>projections(Float32Array.of(NaN,0)));
  assert.throws(()=>projections(Float32Array.of(0,0)));
});

test('section vectors and bucket keys publish together, roll back together and cascade on replacement',async t=>{
  const f=synthetic(t);
  const doc=f.store.importDocument(owner,{filename:'manual.md',markdown:'orchard'}).document;
  assert.ok(f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_buckets'").get());
  f.db.exec("CREATE TRIGGER reject_entry BEFORE INSERT ON knowledge_buckets BEGIN SELECT RAISE(ABORT,'failed write'); END");
  assert.equal((await f.store.index(viewer)).indexed,0);
  assert.equal(f.db.prepare('SELECT embedding FROM sections').get()?.embedding,null);
  f.db.exec('DROP TRIGGER reject_entry');
  assert.equal((await f.store.index(viewer)).indexed,1);
  assert.equal((await f.store.index(viewer)).indexed,0);
  const count=()=>Number(f.db.prepare('SELECT count(*) AS n FROM knowledge_buckets').get()!.n);
  assert.equal(count(),6);
  f.store.update(owner,doc.id,{markdown:'warehouse'});
  assert.equal(count(),0);
  assert.equal((await f.store.index(viewer)).indexed,1);
  assert.equal(count(),6);
  f.store.remove(owner,doc.id);
  assert.equal(count(),0);
});

test('old catalogs backfill a bounded batch across restart and isolate malformed vectors',async t=>{
  const f=synthetic(t);
  const data = Array.from({length:45},(_,i)=>'# Plant '+i+'\norchard '+i+'\n').join('');
  f.store.importDocument(owner,{filename:'plants.md',markdown:data});
  assert.equal((await f.store.index(viewer,64)).indexed,45);
  // Simulate the old layout by removing only derived keys from the disposable fixture.
  f.db.exec('DELETE FROM knowledge_buckets;UPDATE sections SET bucket_revision=0');
  const count=()=>Number(f.db.prepare('SELECT count(*) AS n FROM knowledge_buckets WHERE band=0').get()!.n);
  const store=await f.reopen();
  assert.equal(count(),0);
  const partial=await store.search(viewer,'orchard');
  assert.equal(partial.status.vector,'pending');
  assert.ok(partial.status.degraded);
  assert.ok(count()>0 && count()<=16);
  t.diagnostic('migration first pass '+count()+'/45');
  const second=await f.reopen();
  await second.index(viewer,64);
  assert.ok(count()>16 && count()<=32);
  const complete=await second.search(viewer,'orchard');
  assert.equal(count(),45);
  assert.equal(complete.status.degraded,false);
  assert.equal(f.counts.passages,45);
  const first=complete.hits[0]!;
  const bad = new Float32Array(16).fill(NaN);
  f.db.prepare('UPDATE sections SET embedding=? WHERE id=?').run(new Uint8Array(bad.buffer),first.sectionId);
  const damaged=await second.search(viewer,'orchard');
  assert.ok(damaged.hits.length && damaged.hits.every(h=>h.sectionId!==first.sectionId));
  assert.equal(damaged.status.degraded,true);
  assert.equal((await second.index(viewer)).indexed,1);
  assert.equal(count(),45);
});

test('split-window backfill preserves offsets and honors scope, revocation and explicit filters',async t=>{
  const f=synthetic(t);
  f.model.passages=async text=>[
    {input:text.slice(0,9),start:0,end:9,tokens:3},
    {input:text.slice(9),start:9,end:text.length,tokens:3},
  ];
  const doc=f.store.importDocument(owner,{filename:'two.md',markdown:'warehouse梨树应在冬季修剪。',libraryId:'fruit'}).document;
  await f.store.index(viewer);
  f.db.exec('DELETE FROM knowledge_buckets; UPDATE sections SET bucket_revision=0');
  assert.deepEqual((await f.store.search({...viewer,projectId:'other'},'orchard')).hits,[]);
  assert.deepEqual((await f.store.search({...viewer,libraryIds:[]},'orchard')).hits,[]);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM knowledge_buckets').get()?.n,0);
  const result=await f.store.search(viewer,'orchard');
  const hit=result.hits[0]!;
  assert.equal(hit.documentId,doc.id);
  assert.equal(hit.evidence?.startOffset,9);
  assert.equal(hit.snippet,'梨树应在冬季修剪。');
  assert.equal(f.counts.reads,2);
  f.store.update(owner,doc.id,{active:false});
  assert.equal(f.store.read(viewer,hit),null);
  assert.deepEqual((await f.store.search(viewer,'orchard')).hits,[]);
  assert.equal(f.counts.reads,2);
});

/** Seeded directions spread over all 384 axes, independent of the production bucket hash. */
function direction(seed:number) {
  const v=Float32Array.from({length:384},()=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return seed/0x80000000-1;
  });
  const length=Math.hypot(...v);
  return v.map(x=>x/length);
}

test('384-dimensional noisy probes agree with exhaustive top1 and rejection controls on a mixed-scope corpus',async t=>{
  const f=synthetic(t);
  const corpus=Array.from({length:384},(_,i)=>direction(i+1));
  f.model.dimensions=384;
  let query=direction(99);
  f.model.embed=async(texts,kind)=>texts.map(text=>kind==='query'?query:corpus[Number(/record (\d+)/.exec(text)![1])]!);
  const notes=corpus.map((_,i)=>'# Item '+i+'\nrecord '+i+'\n').join('');
  const subject=f.store.importDocument(owner,{filename:'visible.md',markdown:notes}).document;
  const other={...owner,projectId:'private'};
  f.store.importDocument(other,{filename:'hidden.md',markdown:notes+'private'});
  for(const role of [owner,other]) for(let i=0;i<3;i++) assert.equal((await f.store.index(role,128)).indexed,128);
  let matched=0,abstained=0,maxReads=0;
  for(let n=0;n<32;n++) {
    const signal=corpus[n*13]!;
    const noise=direction(8765+n);
    const mixed=n<24?signal.map((x,i)=>x+0.18*noise[i]!):noise;
    const norm=Math.hypot(...mixed);
    query=mixed.map(x=>x/norm);
    const truth=corpus.map(v=>v.reduce((sum,x,i)=>sum+x*query[i]!,0));
    const peak=Math.max(...truth);
    const before=f.counts.reads;
    const {hits}=await f.store.search(viewer,'semantic probe');
    maxReads=Math.max(maxReads,f.counts.reads-before);
    if(peak>=0.95) {
      assert.equal(hits[0]?.documentId,subject.id);
      assert.equal(hits[0]?.headingPath[0],'Item '+truth.indexOf(peak));
      matched++;
    } else {
      assert.deepEqual(hits,[]);
      abstained++;
    }
  }
  assert.equal(matched,24);
  assert.equal(abstained,8);
  assert.ok(maxReads<=192);
  t.diagnostic(JSON.stringify({matched,abstained,maxReads,visible:384,foreign:384}));
});

test('a missing secondary payload never inherits the first split vector during migration',async t=>{
  const f=synthetic(t);
  f.model.passages=async text=>[
    {input:text.slice(0,7),start:0,end:7,tokens:3},
    {input:text.slice(7),start:7,end:text.length,tokens:3},
  ];
  f.store.importDocument(owner,{filename:'split.md',markdown:'orchardwarehouse'});
  assert.equal((await f.store.index(viewer)).indexed,1);
  f.db.exec('UPDATE knowledge_windows SET embedding=NULL WHERE start_offset=7');
  const result=await f.store.search(viewer,'orchard');
  assert.deepEqual(result.hits,[]);
  assert.equal(result.status.degraded,true);
  assert.equal((await f.store.index(viewer)).indexed,1);
});

test('a changed model id schedules only affected sections and never scores obsolete buckets',async t=>{
  const f=synthetic(t);
  const doc=f.store.importDocument(owner,{filename:'legacy.md',markdown:'# First\norchard\n# Other\nwarehouse'}).document;
  assert.equal((await f.store.index(viewer)).indexed,2);
  f.db.prepare("UPDATE sections SET vector_model='obsolete' WHERE document_id=? AND start_offset=0").run(doc.id);
  assert.equal((await f.store.index(viewer)).indexed,1);
  assert.equal(f.counts.passages,3);
  const result=await f.store.search(viewer,'orchard');
  assert.equal(result.hits[0]?.documentId,doc.id);
  assert.equal(f.counts.reads,2);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM knowledge_buckets WHERE model='obsolete'").get()?.n,0);
});

test('the pending-vector check can seek by grant and model without walking payload-bearing rows',async t=>{
  const f=synthetic(t);
  f.store.importDocument(owner,{filename:'entry.md',markdown:'orchard'});
  await f.store.index(viewer);
  const plans:string[]=[];
  const original=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
    if(sql.includes('ORDER BY d.updated_at DESC,s.start_offset,s.id')) {
      const explain=original.call(this,'EXPLAIN QUERY PLAN '+sql);
      const params=Array.from({length:(sql.match(/\?/g)??[]).length},()=>1);
      plans.push(...explain.all(...params).map(row=>String(row.detail)));
    }
    return original.call(this,sql);
  });
  await f.store.search(viewer,'orchard');
  t.diagnostic([...new Set(plans)].join(' | '));
  assert.ok(plans.some(line=>line.includes('knowledge_model_queue') && line.includes('vector_model')));
  assert.ok(!plans.some(line=>/^SCAN s\b/.test(line)));
});

test('small authorized catalogs retain every score for bilingual and rejection calibration, even below a bucket threshold',async t=>{
  const f=synthetic(t);
  const frozen=questions.filter(([group])=>group==='cross');
  const ids=documents.slice(0,9).map(([filename,markdown])=>f.store.importDocument(owner,{filename,markdown}).document.id);
  f.model.embed=async (texts,kind)=>texts.map(text=>{
    const i=kind==='passage'?documents.findIndex(([,body])=>text.endsWith(body)):frozen.findIndex(([,query])=>query===text);
    const v=new Float32Array(16);
    v[i<0?15:i]=1;
    return v;
  });
  assert.equal((await f.store.index(viewer)).indexed,9);
  for(const [i,[,query]] of frozen.entries()){
    const before=f.counts.reads;
    const {hits}=await f.store.search(viewer,query);
    assert.equal(hits[0]?.documentId,ids[i]);
    assert.equal(f.counts.reads-before,9);
  }
  assert.deepEqual((await f.store.search(viewer,'unrelated subject')).hits,[]);
  assert.equal(f.counts.reads,36);
  for(const [,query,expected] of questions.filter(([group])=>group==='literal')){
    assert.equal((await f.store.search(viewer,query)).hits[0]?.filename,expected);
  }
  t.diagnostic('synthetic score replay: 3/3 bilingual, 1/1 rejection, 3/3 literal');
});
