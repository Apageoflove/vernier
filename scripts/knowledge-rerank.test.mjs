import test from 'node:test'
import assert from 'node:assert/strict'
import {pairIds,rerankPairs,maxPairs,createLocalReranker} from '../src/chat/knowledge-rerank.ts'

test('XLM-R pairs preserve both boundaries and a payload for the passage',()=>{
 assert.deepEqual(pairIds([3,4],[5,6]),[0,3,4,2,2,5,6,2])
 const ids=pairIds(Array(900).fill(4),Array(900).fill(5))
 assert.equal(ids.length,512);assert.equal(ids.at(-1),2);assert.equal(ids.at(-2),5)
})
test('pair ordering has a real rejection path and a fixed per-search ceiling',async()=>{
 let seen=0
 const model={async logits(q,b){assert.equal(q,'q');seen=b.length;return b.map((_,i)=>i===3?5:i===1?1:-12)}}
 const pool=Array.from({length:40},(_,item)=>({item,body:'text '+item}))
 const r=await rerankPairs(model,'q',pool)
 assert.equal(seen,maxPairs);assert.deepEqual(r.map(x=>x.item),[3,1])
 assert.deepEqual(await rerankPairs({async logits(){return [-20]}},'q',pool.slice(0,1)),[])
 for(const bad of [[],[NaN],[Infinity]])await assert.rejects(rerankPairs({async logits(){return bad}},'q',pool.slice(0,1)))
})
test('missing optional runtime has no download path, rejects bad roots and closes idempotently',async()=>{
 const k='HARNESS_KNOWLEDGE_RERANK_ROOT',prev=process.env[k]
 try{
  process.env[k]=import.meta.dirname+'/absent-ranker'
  const model=createLocalReranker()
  await assert.rejects(model.logits('q',['p']))
  await assert.rejects(model.logits('q',['p']))
  await Promise.all([model.close(),model.close()])
  await assert.rejects(model.logits('q',['p']))
 }finally{if(prev===undefined)delete process.env[k];else process.env[k]=prev}
})

import {openKnowledge} from '../src/chat/knowledge.ts'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

test('only authorized originals reach interaction, and changed grants cannot survive it', async()=>{
 let visible=true,calls=0
 const runtime=mkdtempSync(join(tmpdir(),'cross-stage-'))
 const embedder={id:'sandbox-embedder',dimensions:3,minSimilarity:.99,
   async embed(texts,kind){return texts.map(()=>new Float32Array(kind==='query'?[1,0,0]:[0,1,0]))}}
 const ranker={async logits(q,docs){
   calls++;assert.ok(docs.length<=maxPairs)
   assert.ok(docs.every(s=>!s.includes('PRIVATE')))
   if(calls===1)return docs.map(()=>5)
   if(calls===2){visible=false;return docs.map(()=>6)}
   if(calls===3)throw Error('integrity fault')
   return docs.map(()=>-20)
 }}
 const owner={ownerId:'owner',management:true,projectId:'project'},user={ownerId:'reader',projectId:'project'}
 const s=openKnowledge(runtime,{embedder,reranker:ranker,allowSource:()=>visible})
 try{
  s.importDocument(owner,{filename:'rule.md',markdown:'Participants can apply at the visitor desk.'})
  s.importDocument({...owner,projectId:'private'},{filename:'other.md',markdown:'PRIVATE enrollment and registration'})
  while((await s.index(user,32)).indexed){}
  const ask=()=>s.search(user,'Where can I register?')
  const first=await ask()
  assert.equal(first.hits.length,1);assert.equal(first.status.reranker,'ready')
  await s.search(user,'visitor desk',{keywordOnly:true});await s.search(user,'sample_symbol')
  assert.equal(calls,1)
  assert.equal((await ask()).hits.length,0)
  visible=true
  const failed=await ask()
  assert.equal(failed.status.reranker,'error');assert.equal(failed.status.degraded,true);assert.equal(failed.hits.length,0)
  assert.equal((await ask()).hits.length,0)
 }finally{await s.close()}
})
