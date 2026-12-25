import test from 'node:test';
import assert from 'node:assert/strict';
import {checkpoint,predict,remainingUsage,type Observation} from '../../src/chat/adaptive-trajectory.ts';
import type {TurnBlock,StepUsage} from '../../src/chat/types.ts';

const block=(id:string,status='done')=>({kind:'tool',id,status,result:'PASS',args:{secret:'never'}} as TurnBlock);
const blocks=[block('1'),block('2','error'),block('3'),block('4')];
test('only settled host tool prefixes form landmarks, never candidate text or blocked work',()=>{
  assert.equal(checkpoint(blocks.slice(0,3)),null);
  assert.deepEqual(checkpoint(blocks),{after:4,errors:1});
  for(const b of [block('1'),block('4','denied'),block('4','running'),{kind:'subagent'} as TurnBlock])
    assert.equal(checkpoint([...blocks.slice(0,3),b]),null);
  assert.equal(checkpoint([...blocks,block('5')]),null);
  assert.deepEqual(checkpoint(Array.from({length:12},(_,i)=>block(String(i),'error'))),{after:12,errors:2});
});
const obs=(i:number):Observation=>({family:'f'+i,after:4,errors:i<6?1:0,
  failure:i<6?'requirements':null,tools:i<6?10:2,calls:4,usage:null});
const q={after:4 as const,errors:1 as const};
test('prefix risk uses one prior per family, same stage only, and abstains on sparse evidence',()=>{
  const rows=Array.from({length:12},(_,i)=>obs(i));
  assert.equal(predict(q,'f0',[]).risk,null);
  const p=predict(q,'new',rows);
  assert.equal(p.n,12);assert.equal(p.support,6);
  assert.equal(p.baseline,.5);assert.equal(p.risk,10/14);
  assert.equal(p.remainingTools,(60+8*6)/14);
  assert.equal(p.failureMix.requirements,6);
  assert.equal(p.expectedMicroUSD,null);
  assert.deepEqual(predict(q,'new',[...rows,...rows,{...obs(22),after:12}]),p);
  const sparse=predict(q,'f0',rows.slice(1).filter(r=>r.family!=='f1'));
  assert.equal(sparse.support,4);assert.equal(sparse.risk,sparse.baseline);
  assert.equal(predict(q,'f0',rows).n,11);
  assert.throws(()=>predict(q,'new',[{...obs(0),tools:-1}]));
});
test('remaining bills ignore consumed steps, cache reads and reasoning are not counted twice',()=>{
  const step={id:'a',stage:'main',modelId:'m',responseModel:'served',tokensReported:true,cacheReported:true,
    input:10,cacheRead:20,cacheWrite:30,output:40,reasoningTokens:10} as StepUsage;
  const usage=remainingUsage([{...step,id:'sunk',input:999},step],1);
  assert.deepEqual(usage,{input:60,read:20,write:30,output:40,reasoning:10});
  for(const s of [{tokensReported:false},{cacheReported:false},{reasoningTokens:41},{input:-1},{stage:'child'}])
    assert.equal(remainingUsage([{...step,...s} as StepUsage],0),null);
  assert.equal(remainingUsage([step,step],0),null);
  const rows=Array.from({length:6},(_,i)=>({...obs(i),usage}));
  const rates={prompt:1,completion:3,cacheRead:0,cacheWrite:2,reasoning:4};
  const p=predict(q,'new',rows,rates);
  assert.equal(p.expectedMicroUSD,200000000);
  assert.equal(remainingUsage([{...step,reasoningTokens:undefined}],0),null);
  assert.equal(predict(q,'new',[...rows.slice(0,5),obs(5)],rates).expectedMicroUSD,null);
});
