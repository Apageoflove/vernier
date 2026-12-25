import test from 'node:test';
import assert from 'node:assert/strict';
import {assess,observedProgress} from '../../src/chat/adaptive-work.ts';
import type {Turn,StepUsage} from '../../src/chat/types.ts';
test('five dimensions respond to progress, failure and pressure without turning a quoted task into a grant',()=>{
  const p=observedProgress([],1000);
  const a=assess('请跨模块迁移权限账单并独立验收，证明竞态已经消除',p,12000);
  assert.ok(a.risk===1&&a.coupling===1&&a.reasoning>=.75&&a.verification===1);
  const simple=assess('只回“权限修改”',p,10000);assert.equal(simple.risk,0);
  const next=assess('只回“权限修改”',{...p,failures:2,rejected:true,completed:4},1200);
  assert.ok(next.reasoning>simple.reasoning&&next.pressure>simple.pressure&&next.verification>simple.verification);
  assert.equal(next.share,.2);assert.equal(assess('不要委派，跨模块迁移',{...p,rejected:true},1200).expert,false);
});
test('only the latest same-turn measured prefix can inform a warm estimate',()=>{
  const turn={id:'t',modelId:'one',status:'done',conversationId:'c'} as Turn;
  const s={turnId:'t',modelId:'one',stage:'main',cacheReported:true,conversationId:'c',cacheRead:99,cacheWrite:0} as StepUsage;
  assert.equal(observedProgress([turn],100,s).cached?.hit,99);
  for(const change of [{turnId:'other'},{conversationId:'x'},{modelId:'two'},{cacheReported:false},{at:'2000-01-01T00:00:00.000Z'},{at:'invalid'}])
    assert.equal(observedProgress([turn],100,{...s,...change}).cached,undefined);
});
