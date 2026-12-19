import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultSettings } from '../../src/chat/store.ts';
import { selectSubagent } from '../../src/chat/subagents.ts';
import { automaticRouteProfiles, boundAutomaticProfile } from '../../src/chat/subagents.ts';
import { fingerprintRole } from '../../src/chat/expert-route.ts';
test('all 31 explicit assignments preserve the verified text and respect disablement',()=>{
 const s=defaultSettings(),profiles=automaticRouteProfiles(s);
 assert.equal(profiles.length,31);
 for(const p of profiles){
   const e=selectSubagent('@expert:'+p.name+' 专业分析',s)!;
   assert.equal(e.name,p.name);assert.equal(fingerprintRole(e.body),p.fingerprint);
   assert.ok(!e.systemPrompt.includes(boundAutomaticProfile(p.name)!.body));
   assert.ok(e.systemPrompt.includes('【方法 '+p.name+'】'));
 }
 assert.equal(selectSubagent('你好',s),null);
 assert.equal(selectSubagent('审查代码',s)?.name,'review');
 assert.equal(selectSubagent('排查死锁',s)?.name,'debug');
 s.subagents.enabled=false;
 assert.equal(selectSubagent('@expert:debug',s),null);
});

test('incidental domain words do not dispatch a specialist or cancel an explicit assignment',()=>{
 const settings=defaultSettings();
 for(const text of ['请翻译这段 security 文档','不要做代码审查','请原样回复“UI”','这个词的英文怎么说，架构']){
   assert.equal(selectSubagent(text,settings),null);
 }
 assert.equal(selectSubagent('不要做代码审查，请排查死锁',settings)?.name,'debug');
 assert.equal(selectSubagent('@expert:review 请翻译这段文字',settings)?.name,'review');
});

test('a literal translation is not an explicit role command',()=>{
 const settings=defaultSettings();
 assert.equal(selectSubagent('请翻译 debug 为中文',settings),null);
 assert.equal(selectSubagent('输出 JSON，键名为 plan',settings),null);
 assert.equal(selectSubagent('@expert:plan 请翻译 debug 为中文',settings)?.name,'plan');
});

test('graph lanes constrain the selected SubAgent and use the same shipped body',()=>{
 const s=defaultSettings();
 assert.equal(selectSubagent('你好，请帮我安全审计项目授权链路。评估并发不变量。',s)?.name,'security-auditor');
 assert.equal(selectSubagent('@subagent:architect 设计',s)?.name,'architect');
 assert.equal(selectSubagent('@subagent:fake 代码审查',s),null);
 assert.equal(selectSubagent('开发一个响应式组件',s,'writer')?.name,'frontend-ui');
 assert.equal(selectSubagent('补测试',s,'writer')?.name,'test-writer');
 assert.equal(selectSubagent('安全审计',s,'writer')?.name,'implement');
 assert.equal(selectSubagent('@expert:review',s,'verifier')?.name,'verify');
 for(const q of ['这不是一份技术文档。','把“排查”两个字复制给我','只解释一下词语 CSS 是什么意思'])assert.equal(selectSubagent(q,s),null);
});

import {composeSubagent,checkOwnedWork} from '../../src/chat/subagents.ts';
import type {TurnBlock} from '../../src/chat/types.ts';

test('combining distilled abilities preserves individual bytes without inheriting privileges',()=>{
 const settings=defaultSettings();
 const primary=boundAutomaticProfile('architect')!;
 const task='@subagent:architect @subagent:implement @subagent:test-writer @subagent:debug';
 const agent=composeSubagent(primary,task,settings);
 assert.deepEqual(agent.abilities.map(a=>a.name),['architect','implement','test-writer']);
 for(const a of agent.abilities){
  const body=boundAutomaticProfile(a.name)!.body;
  assert.equal(a.sha256,fingerprintRole(body));
  assert.equal(agent.systemPrompt.split(body).length,1);
  assert.equal(agent.systemPrompt.split('【方法 '+a.name+'】').length,2);
 }
 assert.deepEqual(agent.tools,primary.tools);
 assert.equal(agent.permission,'ask');
 assert.ok(!agent.tools.includes('write'));
 settings.subagents.agents!['implement']=false;
 assert.ok(!composeSubagent(primary,task,settings).abilities.some(a=>a.name==='implement'));
 assert.equal(composeSubagent({...primary,source:'project'},task,settings).abilities.length,1);
});

test('owned changes require successful writes and subsequent reads, including correction',()=>{
 const step=(name:string,result='',path='sum.ts',status='done')=>({kind:'tool',id:name,name,args:{path},status,result} as TurnBlock);
 const check=(...events:TurnBlock[])=>checkOwnedWork(process.cwd(),['sum.ts'],events,'已处理');
 assert.ok(check());
 assert.ok(check(step('write','语法检查未通过'),step('read')));
 assert.ok(check(step('read'),step('edit')));
 assert.ok(check(step('write'),step('read','','other.ts')));
 assert.ok(check(step('write'),step('read','','sum.ts','denied')));
 assert.equal(check(step('write','语法检查未通过'),step('read'),step('edit'),step('read')),null);
});
