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
