import {test} from 'node:test';
import assert from 'node:assert/strict';
import {defaultSettings} from '../../src/chat/store.ts';
import {selectSubagent,prepareAssignment,automaticRouteProfiles,boundAutomaticProfile,nativeAgentContract} from '../../src/chat/subagents.ts';
test('high risk binds verified compact clauses, while a local edit spends nothing',()=>{
 const s=defaultSettings(),task='审查 a.ts 和 b.ts 的并发回滚风险';
 const p=selectSubagent(task,s)!;
 assert.equal(p.name,'review');
 const x=prepareAssignment(p,task,s);
 for(const a of x.agent.abilities){
   assert.ok(!x.agent.systemPrompt.includes(boundAutomaticProfile(a.name)!.body));
   assert.ok(x.agent.systemPrompt.includes('【方法 '+a.name+'】'));
 }
 assert.deepEqual(x.agent.tools,p.tools);
 assert.equal(x.readAbility,undefined);
 assert.equal(selectSubagent('把“周五”改成“周一”',s),null);
 const profiles=automaticRouteProfiles(s).map(p=>boundAutomaticProfile(p.name)!);
 const menu=nativeAgentContract(profiles,()=>true);
 assert.ok(JSON.parse(JSON.stringify(menu.parameters)).properties.subagent_type.enum.includes('inspect'));
 assert.ok(!menu.description.includes(p.body));
});
