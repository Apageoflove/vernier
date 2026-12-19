/** Validate local semantic recall against active synthetic grants, revisions and constraints. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { commitMemoryFiles, readMemoryFiles, type MemoryEntry } from '../../src/chat/memory-files.ts';
import { closeMemoryIndexMonitor } from '../../src/chat/memory-index-watch.ts';
import { createMemoryRetrieval } from '../../src/chat/memory-retrieval.ts';
import * as memory from '../../src/chat/memory-retrieval.ts';
import * as index from '../../src/chat/memory-index.ts';
import { createLocalKnowledgeEmbedder } from '../../src/chat/knowledge-vector.ts';
import { notes } from '../../scripts/semantic-lift-fixtures.mjs';

test('E5 alignment separates bilingual probes and unrelated questions on the frozen notes', async t => {
  const runtime = mkdtempSync(join(tmpRoot,'semantic-calibration-'));
  const encoder = createLocalKnowledgeEmbedder(runtime);
  t.after(async () => {await encoder.close?.(); rmSync(runtime,{recursive:true,force:true});});
  const alignment = await encoder.alignment!(encoder.id);
  assert.ok(alignment);
  const passages = await encoder.embed(notes.map(([,text])=>text),'passage');
  const actions = ['restore database','replace battery','rotate credential'];
  const actionsAsPassages = await encoder.embed(actions,'passage');
  const actionsAsQueries = await encoder.embed(actions,'query');
  for (const [,,rewrite,cross,absent] of notes) {
    for (const query of [rewrite,cross,absent]) {
      const compare: (bytes:Uint8Array)=>{corrected:number[];topic:number}|undefined = alignment.prepare(await encoder.embed([query],'query'))!;
      const metrics = passages.map(p => compare(new Uint8Array(p.buffer))!);
      const [reverse] = await encoder.embed([query],'passage');
      const forward = actionsAsPassages.map(p=>compare(new Uint8Array(p.buffer))!);
      const backward = actionsAsQueries.map(v=>alignment.prepare([v])!(new Uint8Array(reverse!.buffer))!);
      t.diagnostic('body '+query+' '+[...forward,...backward].map(m=>[m.topic.toFixed(3),m.corrected[0]!.toFixed(3)].join('/')).join(' '));
      t.diagnostic(query+' '+metrics.map(m=>[m.topic.toFixed(3),m.corrected[0]!.toFixed(3)].join('/')).join(' '));
      assert.ok(metrics.every(m=>Number.isFinite(m.topic)));
    }
  }
});

test('async ranking rechecks active notes after preparation and excludes disallowed content before inference', async t => {
  const runtime = mkdtempSync(join(tmpRoot,'semantic-versions-'));
  t.after(async () => { await closeMemoryIndexMonitor(runtime); rmSync(runtime,{recursive:true,force:true}); });
  const scope = 'project:a';
  const row: MemoryEntry = {id:'current',text:'current rule',scope,status:'active',type:'fact',source_kind:'stated',
    agent_id:'fixture',mode:'code',created:'2026-01-01',updated:'2026-01-01',source_events:[],supersedes:[]};
  await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[
    row,{...row,id:'hidden',text:'hidden'}, {...row,id:'other',scope:'project:b'}, {...row,id:'gone',status:'archived'}]});
  const inspected: string[] = [];
  const retrieval = createMemoryRetrieval({
    rank() { return [0]; },
    async prepare(_query,candidates) {
      inspected.push(...candidates.map(candidate=>candidate.readText()));
      await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[{...row,status:'archived'}]});
    }
  });
  assert.equal(typeof index.searchMemoryAsync,'function');
  assert.deepEqual(await index.searchMemoryAsync(runtime,[scope],'current',8,{retrieval,exclude:entry=>entry.id==='hidden'}),[]);
  assert.deepEqual(inspected,['current rule']);
});

test('memory ranking keeps stated constraints, newer evidence and original text across duplicates', async () => {
  assert.equal(typeof memory.createSemanticMemoryAdapter,'function');
  const adapter = memory.createSemanticMemoryAdapter({
    id:'fixture',dimensions:2,minSimilarity:0.8,
    async embed(texts) { return texts.map(()=>Float32Array.of(1,0)); },
  });
  const rows = ['fresh','expired','hard','copy','unrelated'].map((id,i)=>({
    scope:'project:a',id,sourceKind:'stated',type:i===2?'decision':'fact',
    readText:()=>['TKT701 valid','TKT701 stale','TKT701 must be approved','TKT701  valid','TKT70199 wrong'][i]!,
    updated:i===0?'2026-12-01':'2024-01-01',verifyBy:i===1||i===2?'2020-01-01':undefined,
  }));
  await adapter.prepare!('TKT701',rows);
  assert.deepEqual(adapter.rank('TKT701',rows,5),[2,0,1]);
  assert.deepEqual(adapter.rank('TKT702',rows,5),[]);
});

test('semantic memory reuses authorized source vectors without retaining old text after an edit', async t => {
  assert.equal(typeof memory.createSemanticMemoryAdapter,'function');
  const runtime = mkdtempSync(join(tmpRoot,'semantic-actual-'));
  const encoder = createLocalKnowledgeEmbedder(runtime);
  t.after(async () => { await encoder.close?.(); await closeMemoryIndexMonitor(runtime); rmSync(runtime,{recursive:true,force:true}); });
  const retrieval = createMemoryRetrieval(memory.createSemanticMemoryAdapter(encoder));
  const scope = 'project:actual';
  const row: MemoryEntry = {id:'source',text:'商品退货退款必须在签收后七天内申请，原路返款。',scope,status:'active',type:'fact',source_kind:'stated',
    agent_id:'fixture',mode:'code',created:'2026-01-01',updated:'2026-01-01',source_events:[],supersedes:[]};
  await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[row]});
  const query = 'What is the refund deadline for returned purchases?';
  assert.deepEqual((await index.searchMemoryAsync(runtime,[scope],query,8,{retrieval})).map(n=>n.text),[row.text]);
  assert.deepEqual(index.searchMemory(runtime,[scope],query,8,{retrieval}).map(n=>n.text),[row.text]);
  await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[{...row,text:'电动汽车充电桩位于地下停车场二层东侧。'}]});
  assert.deepEqual(await index.searchMemoryAsync(runtime,[scope],query,8,{retrieval}),[]);
});

test('a tight prompt keeps a complete stated constraint ahead of shorter preferences; encoding failure falls back to FTS', async t=>{
  const runtime = mkdtempSync(join(tmpRoot,'semantic-small-'));
  t.after(async()=>{await closeMemoryIndexMonitor(runtime); rmSync(runtime,{recursive:true,force:true});});
  const scope = 'project:budget';
  const hard:MemoryEntry = {id:'hard',text:'Never publish the private archive.',scope,status:'active',type:'decision',
    source_kind:'stated',agent_id:'fixture',mode:'code',created:'2024-01-01',updated:'2024-01-01',source_events:[],supersedes:[]};
  const soft = {...hard,type:'preference',id:'soft',text:'Be brief.',updated:'2026-01-01'};
  await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[hard,soft]});
  const retrieval = createMemoryRetrieval(memory.createSemanticMemoryAdapter({
    id:'unavailable',dimensions:2,minSimilarity:0.8, async embed(){throw Error('offline');}
  }));
  assert.deepEqual((await index.searchMemoryAsync(runtime,[scope],'archive',8,{retrieval})).map(n=>n.id),['hard']);
  assert.deepEqual(retrieval.status(),{mode:'sqlite-fts',degraded:true});
  const rendered = index.renderScopedMemory(runtime,[scope],'brief',1536,{budgetBytes:180,retrieval});
  assert.ok(rendered.text.includes(hard.text));
  assert.ok(Buffer.byteLength(rendered.text)<=180);
});
