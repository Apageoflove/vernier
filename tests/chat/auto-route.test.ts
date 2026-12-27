import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseAuto, summarizeTitle, needsSecondPass } from '../../src/chat/auto-route.ts';
import type { ModelInfo, Turn } from '../../src/chat/types.ts';

const item=(id:string,x:number):ModelInfo=>({id,source:'magpie',api:'openai-completions',label:id,providerId:'magpie',toolCall:true,vision:false,reasoning:true,supportedReasoningLevels:['low','high'],pricing:{prompt:x,completion:x},contextWindow:64000,maxOutputTokens:8192});
const pool=[item('local/quick-flash',1),item('other/dense-pro',8)];
const work={text:'你好',strategy:'balanced' as const,context:3000};
test('Auto selects depth, keeps real rungs and identifies independent failover',()=>{
 const a=chooseAuto(work,pool)!;
 assert.equal(a.primary.thinking,'low');assert.equal(a.primary.id,pool[0].id);
 assert.equal(a.upgrade?.id,pool[1].id);assert.equal(a.alternate?.id,pool[1].id);
 assert.equal(chooseAuto({...work,text:'并发死锁根因排查'},pool)?.primary.thinking,'high');
 assert.equal(chooseAuto({...work,branches:3},pool)?.primary.id,pool[1].id);
 assert.equal(chooseAuto(work,[pool[0],item('mirror/quick-flash',2)])?.alternate,undefined);
 assert.equal(chooseAuto({...work,vision:true},pool),null);
 assert.equal(chooseAuto({...work,context:70000},pool),null);
 assert.equal(chooseAuto(work,[pool[0],pool[0]]),null);
 assert.equal(chooseAuto(work,[{...pool[0],source:'custom'}]),null);
 assert.equal(chooseAuto(work,[{...pool[0],reasoning:false}])?.primary.thinking,'off');
});
test('domain outcome history, title and uncertainty',()=>{
 const m=[item('alpha',1),item('beta',1)];
 const w={...work,text:'代码审查'};
 assert.equal(chooseAuto(w,m,[{userText:w.text,status:'error',modelId:'alpha'} as Turn])?.primary.id,'beta');
 assert.equal(summarizeTitle('你好，请帮我修复 Bunny 消息重放。保留 API'),'修复 Bunny 消息重放');
 assert.ok(needsSecondPass('无法确认根因'));assert.ok(!needsSecondPass('已排除不确定因素'));
});

import { compactionState } from '../../src/chat/compaction-guard.ts';
test('Auto goal IDs stay recoverable if the marked user message is lost or split',()=>{
 const snapshot=(id:string,visibleText?:string[])=>compactionState({rules:'',tools:[],todo:[],requirements:[],
   includeRequirementText:false,observedMcp:[],background:[],goal:{turnId:id,text:'task'},
   visibleGoalAnchor:'mark-'+id,visibleText});
 assert.equal(snapshot('one',['mark-one task']),snapshot('two',['mark-two task']));
 assert.equal(JSON.parse(snapshot('one')).goal.turnId,'one');
 assert.equal(JSON.parse(snapshot('one',['mark-one','task'])).goal.turnId,'one');
 assert.equal(JSON.parse(snapshot('one',['task'])).goal.turnId,'one');
 assert.equal(JSON.parse(snapshot('one',['mark-one'])).goal.text,'task');
});

import {routeSubagentModel} from '../../src/chat/auto-route.ts';
test('same task, different child roles get different models, rungs and isolated history',()=>{
 const p=(name:string)=>({name,systemPrompt:'same',modelHint:name==='explore'?'fast':'inherit'});
 const catalog=[item('a/text',1),item('b/code',1),{...item('v/mobile',1),vision:true}];
 const choose=(name:string,prev:Turn[]=[],pin?:string)=>routeSubagentModel(p(name),'检查', 'balanced',catalog,prev,pin)?.primary;
 assert.equal(choose('frontend-ui')?.id,'b/code');
 assert.equal(choose('visual-designer')?.id,'v/mobile');
 assert.equal(choose('architect')?.thinking,'high');
 assert.equal(choose('explore')?.thinking,'low');
 assert.equal(choose('visual-designer',[],'b/code')?.id,'b/code');
 assert.equal(choose('visual-designer',[],'missing'),undefined);
 const failures=Array.from({length:4},()=>({userText:'检查',modelId:'a/text',status:'done',
  blocks:[{kind:'subagent',agentType:'frontend-ui',modelId:'b/code',status:'failed'}]} as Turn));
 assert.notEqual(choose('frontend-ui',failures)?.id,'b/code');
 assert.equal(choose('implement',failures)?.id,'b/code');
 assert.equal(routeSubagentModel(p('verify'),'检查','balanced',[{...catalog[0],toolCall:false}]),null);
});

test('quality precedes tariff discounts within the same tier for specialists and substantial work',()=>{
 const cheap=item('a/text',0),capable=item('b/code',100);
 const worker={name:'implement',systemPrompt:'same',modelHint:'inherit'};
 const child=routeSubagentModel(worker,'implement','balanced',[cheap,capable])!;
 assert.equal(child.primary.id,capable.id);
 assert.match(child.why,/质量优先.*暂无同类验收记录/);
 const expert=item('b/engine',100);
 const depth={...work,strategy:'deep' as const};
 const unverified=[{status:'done',modelId:cheap.id,userText:work.text} as Turn];
 assert.match(chooseAuto(depth,[cheap],unverified)!.why,/暂无同类验收记录/);
 const verified={status:'done',modelId:expert.id,userText:work.text,assessment:{verification:'verified'}} as Turn;
 assert.equal(chooseAuto(depth,[cheap,expert],[verified])?.primary.id,expert.id);
 assert.equal(chooseAuto(depth,[cheap,expert],[{...verified,undone:true}])?.primary.id,cheap.id);
 assert.equal(routeSubagentModel(worker,'implement','deep',[cheap,capable],[],cheap.id)?.primary.id,cheap.id);
});

import {attachBenchmarks,benchmarkFor,type BillingTier} from '../../src/chat/magpie-auto.ts';
test('strong shared task evidence can remove a prepaid route without an inference race or paid tier escalation',()=>{
 const a=item('lab/alpha-2.1',1),b=item('second/beta',20),c=item('third/omega',100);
 const tiers=new Map<string,BillingTier>([[a.id,'plan'],[b.id,'free'],[c.id,'metered']]);
 const profile={name:'implement',modelHint:'inherit',systemPrompt:''};
 const pick=(role='implement',pin?:string)=>routeSubagentModel({...profile,name:role},'实现','deep',[a,b,c],[],pin,tiers)!;
 const now=Date.now();
 const score=(release:string,value:number,accuracy:number)=>({release,shortName:release,isReasoning:true,
  suffix:'High',intelligenceIndex:value,scores:{'frontiercode-2-0':value/100,'omniscience-accuracy':accuracy}});
 const aa={version:1,source:'https://artificialanalysis.ai/leaderboards/models',observedAt:now,
  rows:[score('alpha-2-1',24,.95),score('beta',41,.6),score('omega',78,.99)]};
 assert.equal(pick().primary.id,a.id);
 attachBenchmarks(tiers,aa,now);
 assert.equal(pick().primary.id,b.id);
 assert.match(pick().why,/AA .*frontiercode.*排除 1/);
 const unknown=item('unrated/large-pro',0);
 const same=new Map(tiers);same.set(b.id,'plan');same.set(unknown.id,'plan');
 attachBenchmarks(same,aa,now);
 assert.equal(routeSubagentModel(profile,'实现','deep',[a,b,c,unknown],[],null,same)?.primary.id,b.id);
 assert.equal(pick('verify').primary.id,a.id);
 assert.equal(pick('implement',a.id).primary.id,a.id);
 assert.equal(benchmarkFor(tiers,a.id,'low'),undefined);
 assert.equal(benchmarkFor(new Map(tiers),a.id,'high'),undefined);
 assert.equal(chooseAuto(work,[a,b,c],[],tiers)?.primary.id,a.id);
 for(const invalid of [{observedAt:now-31*86400000},{observedAt:now+1},{source:'untrusted'},
   {rows:[...aa.rows,aa.rows[1]]},{rows:[aa.rows[0],score('beta-2',80,.96)]},
   {rows:[aa.rows[0],score('beta',27,.96)]},{rows:[aa.rows[0],{...aa.rows[1],scores:{}}]}]){
  attachBenchmarks(tiers,{...aa,...invalid},now);
  assert.equal(pick().primary.id,a.id);
 }
});
test('recent independent evidence takes priority and stays scoped to the assigned role',()=>{
 const a=item('lab/small',1),b=item('other/pro',10);
 const tiers=new Map<string,BillingTier>([[a.id,'free'],[b.id,'plan']]);
 const history=Array.from({length:4},()=>({status:'done',userText:'检查',blocks:[a,b].map(m=>({
     kind:'subagent',status:'completed',agentType:'verify',hostReceipt:{},modelId:m.id,verdict:m===a?'PASS':'FAIL'
 }))} as unknown as Turn));
 const plan=(role:string,prev:Turn[])=>chooseAuto({...work,role},[a,b],prev,tiers)?.primary.id;
 assert.equal(plan('verify',history),a.id);
 assert.equal(plan('review',history),b.id);
 assert.equal(plan('verify',history.map(t=>({...t,hidden:true}))),b.id);
});
