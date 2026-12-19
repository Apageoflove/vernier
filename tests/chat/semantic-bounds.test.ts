/** Natural language never reopens out-of-pool bodies or bypasses rejection with term overlap. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSemanticMemoryAdapter} from '../../src/chat/memory-retrieval.ts';
import type {KnowledgeEmbedder} from '../../src/chat/knowledge-vector.ts';

test('after preparation, reject weak semantic matches and never read outside the shortlist',async()=>{
  const adapter=createSemanticMemoryAdapter({id:'offline',dimensions:2,minSimilarity:0.9,
    embed:async(rows:string[],kind:string)=>rows.map(()=>kind==='query'?new Float32Array([1,0]):new Float32Array([0,1]))} as unknown as KnowledgeEmbedder);
  const row={scope:'one',id:'a',readText:()=> 'automatic backups should stop'};
  const query='automatic backups';
  await adapter.prepare!(query,[row]);
  let reads=0;
  const extra={...row,id:'b',readText:()=>{reads++;return 'extra';}};
  assert.deepEqual(adapter.rank(query,[row,extra],8),[]);
  assert.equal(reads,0);
});
