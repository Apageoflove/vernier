import test from 'node:test';
import assert from 'node:assert/strict';
import {recommend,type RoutingInput} from '../../src/chat/adaptive-route.ts';
import {observedProgress} from '../../src/chat/adaptive-work.ts';
import {summarize} from '../../src/chat/adaptive-profile.ts';
import type {ModelInfo} from '../../src/chat/types.ts';
const offer=(id:string,price:number,success=.5)=>({model:{id,source:'magpie',toolCall:true,reasoning:false,
  contextWindowKnown:true,contextWindow:16000,maxOutputTokens:4096,pricing:{prompt:price,completion:price,cacheRead:0}} as ModelInfo,
  thinking:'off' as const,profile:{...summarize([]),n:24,success}});
const progress={...observedProgress([],3000),last:'current',cached:{model:'current',hit:2800,write:10}};
const input:RoutingInput={text:'简述',limit:2000,progress,handoffTokens:300,budget:1e9,offers:[offer('current',.001),offer('other',.0009)]};
test('preserve useful cache, compare full forecast, upgrade despite a free cache after quality degrades',()=>{
  const first=recommend(input);assert.equal(first.action,'continue');
  assert.ok(first.candidates[1]!.cost.stageUSD.handoff>0);
  const next=recommend({...input,offers:[offer('current',.000001,.2),offer('other',.005,.95)],progress:{...progress,switches:3}});
  assert.equal(next.action,'switch');assert.equal(next.selected?.model,'other');
  assert.equal(recommend({...input,pin:'current'}).candidates.length,1);
  assert.equal(recommend({...input,budget:0}).action,'wait');
});
test('safety holds precede a local completion and attempts are bounded',()=>{
  for(const pause of ['bill','unknown-write','approval','revision','capacity'] as const)
    assert.equal(recommend({...input,progress:{...progress,pause},localVerified:true}).action,'wait');
  assert.equal(recommend({...input,localVerified:true}).action,'local');
  assert.equal(recommend({...input,progress:{...progress,repeated:2}}).action,'stop');
  assert.equal(recommend({...input,offers:[input.offers[0]!,input.offers[0]!]}).action,'stop');
  assert.equal(recommend({...input,budget:NaN}).action,'stop');
});
test('specialists consume handoff, review and expert costs, independent parallelism needs a grant',()=>{
  const complex={...input,text:'跨模块修改权限并验证',progress:{...progress,remaining:3},expert:{role:'verify',offers:[offer('review',.0002,.9)],independent:true}};
  const single=recommend(complex);assert.equal(single.action,'expert');
  const c=recommend({...complex,parallel:true});assert.equal(c.action,'parallel');
  for(const k of ['expert','verify','handoff'] as const)assert.ok(c.selected!.cost.stageUSD[k]>0);
  assert.equal(recommend({...complex,text:'禁止委派，'+complex.text}).candidates.some(c=>c.specialist),false);
});
test('can recommend higher effort only from a permitted and supported set',()=>{
  const o=offer('current',.001);
  Object.assign(o.model,{reasoning:true,supportedReasoningLevels:['off','low','high']});
  const heavy={...input,text:'证明并发竞态',offers:[{...o,thinking:'low' as const}]};
  assert.equal(recommend(heavy).action,'continue');
  assert.equal(recommend({...heavy,effort:['high']}).action,'effort');
});
