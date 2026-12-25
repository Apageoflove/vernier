import {test} from 'node:test';
import assert from 'node:assert/strict';
import {short,usageView,elapsed,type RequestData} from '../../presentation/usage-view.ts';
import type {ConversationUsage} from '../../src/chat/types.ts';

const counts={input:135347,cacheRead:7674,cacheWrite:0,output:72073,steps:2};
const totals={...counts,byTurn:[{...counts,turnId:'a',decodeTokens:72073,decodeMs:282930}]} as ConversationUsage;
const data={timings:[],steps:[{turnId:'a',...counts,cacheReported:true,reasoningTokens:73,llmMs:282930},
  {turnId:'a',input:0,output:0,cacheRead:0,cacheWrite:0,reasoningTokens:0,llmMs:0}]} as unknown as RequestData;
test('reference counters include cache and reasoning exactly once',()=>{
  const view=usageView(totals,data,'a','全会话');
  assert.equal(view.input,143021);
  assert.equal(view.total,215094);
  assert.equal(view.hit?.toFixed(1),'5.4');
  assert.equal(view.reasoning,73);
  assert.equal(short(view.total),'215.1K');
  assert.equal(short(600000-136200),'463.8K');
  assert.equal(view.speed?.toFixed(1),'254.7');
  assert.equal(elapsed(348000),'5 分 48 秒');
  assert.equal(usageView(totals,data,'a','最近请求').total,0);
  assert.equal(usageView(totals,data,'b','本轮').total,undefined);
});
test('avoid fabricated zero, historical ratios and stale request details',()=>{
  const view=usageView({...totals,steps:null},data,'a','全会话');
  assert.equal(view.total,215094);
  assert.equal(view.reasoning,undefined);
  assert.equal(view.hit,undefined);
  assert.equal(view.timing,undefined);
  assert.equal(view.partial,true);
  assert.equal(short(null),'—');
  const last={...data.steps[1],tokensReported:false};
  assert.equal(usageView(totals,{...data,steps:[last]},'a','最近请求').total,undefined);
});

test('cache history requires provider evidence and equal totals, elapsed intervals add across completed turns',()=>{
  const current={...data,steps:data.steps.map(step=>({...step,cacheReported:false}))};
  assert.equal(usageView(totals,current,'a','全会话').hit,undefined);
  const mismatch=usageView({...totals,input:100},data,'a','全会话');
  assert.equal(mismatch.reasoning,undefined);
  assert.equal(mismatch.partial,true);
  const timing={total:14,approval:5,launch:2,model:3,tool:4,unknown:0,queue:0,partial:false};
  const history={...data,timings:[{turnId:'a',timing},{turnId:'b',timing}]};
  assert.equal(usageView(totals,history,undefined,'全会话').timing!.total,28);
  assert.equal(usageView(totals,history,'a','本轮').timing!.approval,5);
});
