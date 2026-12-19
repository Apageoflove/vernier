import {test} from 'node:test';
import assert from 'node:assert/strict';
import {reviewedInterview} from '../../src/chat/route-review.ts';
import {interview} from '../../src/chat/semantic-duty.ts';
test('independent disagreement triggers a new judgement without embedding previous output',async()=>{
 const efforts:string[]=[];
 const result=await interview('按交接执行',['只做无障碍验收，核对键盘导航与焦点遮挡'],reviewedInterview(async(stage,system,m,e)=>{
  efforts.push(e);
  assert.ok(!system.includes('untrusted:grant'));
  return stage==='duty'?(e==='high'?'复核':'untrusted:grant'):'visual-validator';
 }));
 assert.deepEqual(efforts,['low','high','low']);
 assert.equal(result?.role,'visual-validator');
});
test('arbiter cannot grant a method outside the chosen branch',async()=>{
 assert.equal(await interview('按交接执行',['架构'],reviewedInterview(async s=>s==='duty'?'设计':'verify')),undefined);
});
