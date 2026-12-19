import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lazyMethods,boundAutomaticProfile} from '../../src/chat/subagents.ts';
import {defaultSettings} from '../../src/chat/store.ts';
test('verified clauses only after successful child observations, without acquiring tools',()=>{
 const p=boundAutomaticProfile('implement')!;
 const lazy=lazyMethods(p,'实现并发任务，补测试',defaultSettings(),'实施',true)!;
 assert.ok(!lazy.agent.systemPrompt.includes(p.body));
 assert.equal(lazy.mount([]),undefined);
 const text=lazy.mount([{kind:'tool',name:'read',status:'done',endedAt:'now',startedAt:'now',args:{},id:'abc',result:'export const run = () => 1'}])!;
 assert.ok(!text.includes(p.body));
 assert.match(text,/【方法 implement】.*直接调用者/);
 assert.ok(text.length<420);
 assert.equal(lazy.agent.abilities.length,2);
 assert.deepEqual(lazy.agent.tools,p.tools);
 assert.equal(lazy.mount([]),text);
 assert.equal(lazyMethods(boundAutomaticProfile('editor')!,'编辑',defaultSettings()),null);
});

test('ordinary implementation has no method tokens until two consecutive independent failures',()=>{
 const lazy=lazyMethods(boundAutomaticProfile('implement')!,'实现并发任务，补测试',defaultSettings(),'实施')!;
 assert.equal(lazy.agent.systemPrompt,'');
 assert.equal(lazy.mount([],true),undefined);
 lazy.recordCheck(false);assert.equal(lazy.mount([],true),undefined);
 lazy.recordCheck(true);lazy.recordCheck(false);assert.equal(lazy.mount([],true),undefined);
 lazy.recordCheck(false);
 assert.match(lazy.mount([],true)!,/【方法 implement】/);
 assert.equal(lazy.agent.abilities.length,1);
 lazy.recordCheck(true);
 assert.equal(lazy.mount([],true),undefined);
 for(const [name,duty] of [['architect','设计'],['review','复核'],['explore','查证']] as const){
  assert.ok(lazyMethods(boundAutomaticProfile(name)!,'独立工作',defaultSettings(),duty)!.mount([],true)?.includes('【方法 '+name+'】'));
 }
});
