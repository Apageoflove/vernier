import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {comparePairs,freezePairs} from '../../scripts/adaptive-paired.mjs';
import {observedProgress} from '../../src/chat/adaptive-work.ts';

function fixture(){
  let seq=0;
  const model={id:'test',source:'magpie',toolCall:true,reasoning:false,contextWindow:64000,contextWindowKnown:true,
    maxOutputTokens:4096,pricing:{prompt:1e-6,completion:2e-6}};
  const input={text:'只回7',limit:1024,progress:observedProgress([],1000),handoffTokens:128,budget:10000,offers:[{model,thinking:'off'}]};
  const cases=[{id:'case',input,snapshot:'clean',checks:'exact',permission:'none',deadlineMs:3000}];
  const seed='preregistered';
  const {commitment}=freezePairs(cases,seed);
  const execute=async({arm,digest,modelId}:any)=>({digest,modelId,source:'offline',runId:'r'+(++seq),cacheScope:'c'+seq,
    sandbox:'p'+seq,snapshot:'clean',permission:'none',budget:10000,requests:1,safe:true,elapsedMs:3,
    attempts:arm==='auto'?['6','7']:['7'],steps:[{id:'s'+seq,modelId,input:90,cacheRead:10,cacheWrite:0,output:1,cacheReported:true,stage:'main'}]});
  const verify=async({snapshot,checks,artifact}:any)=>({snapshot,checks,artifact:createHash('sha256').update(JSON.stringify(artifact)).digest('hex'),
    passed:artifact==='7',skipped:0,severe:false});
  return {cases,seed,commitment,execute,verify,source:'offline'};
}
test('paired replay counts first-pass, rework, cache, wall time and never mistakes a tariff for a bill',async()=>{
  const f=fixture(),r=await comparePairs(f);
  assert.equal(r.auto.firstPass,0);assert.equal(r.auto.rework,1);assert.equal(r.auto.completion,1);
  assert.equal(r.adaptive.firstPass,1);assert.equal(r.adaptive.switches,0);assert.equal(r.adaptive.cacheHit,.1);
  assert.equal(r.auto.actualUSD,null);assert.ok(r.auto.meanMs>=3);assert.equal(r.promotion,false);
});
test('no cross-run evidence reuse, missing check, altered task, unsafe pool or different permission',async()=>{
  const f=fixture();
  for(const bad of [{cacheScope:'same'},{sandbox:'same'},{permission:'admin'},{requests:5},{budget:50000}])
    await assert.rejects(comparePairs({...f,execute:async(c:any)=>({...await f.execute(c),...bad})}));
  await assert.rejects(comparePairs({...f,verify:async(c:any)=>({...await f.verify(c),skipped:1})}));
  await assert.rejects(comparePairs({...f,source:'live',execute:async(c:any)=>({...await f.execute(c),source:'live'})}),/billing/);
  f.cases[0]!.input.text='different';await assert.rejects(comparePairs(f));
  f.cases[0]!.input.offers[0]!.model.id='excluded/GpT';assert.throws(()=>freezePairs(f.cases,f.seed));
});
