import { test } from 'node:test';
import assert from 'node:assert/strict';
import { intentNeighbour } from '../../src/chat/dispatch-prototypes.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import { boundAutomaticProfile, prepareAssignment, composeSubagent } from '../../src/chat/subagents.ts';
test('Auto reads an exact verified reference at most once, only in this child',()=>{
 const settings=defaultSettings(), p=boundAutomaticProfile('review')!;
 const text='代码审查，检查异常和并发';
 const x=prepareAssignment(p,text,settings);
 assert.ok(x.readAbility);
 assert.ok(x.agent.systemPrompt.length<composeSubagent(p,text,settings).systemPrompt.length/2);
 assert.ok(!x.agent.systemPrompt.includes(p.body));
 assert.equal(x.readAbility('../review'),null);
 assert.equal(x.readAbility('debug'),null);
 const clause=x.readAbility('review')!;
 assert.match(clause,/【方法 review】.*触发序列/);
 assert.ok(!clause.includes(p.body)&&clause.length<210);
 assert.equal(x.readAbility('review'),null);
 assert.deepEqual(x.agent.tools,p.tools);
 const manual=prepareAssignment(p,'@subagent:review 查看提交',settings);
 assert.ok(!manual.agent.systemPrompt.includes(p.body));
 assert.match(manual.agent.systemPrompt,/【方法 review】/);assert.equal(manual.readAbility,undefined);
 assert.equal(prepareAssignment({...p,source:'project'},text,settings).readAbility,undefined);
});

test('local fallback abstains on unrelated prose and separates handoff from pause',()=>{
 assert.equal(intentNeighbour('蝴蝶翅膀蓝'),null);
 assert.equal(intentNeighbour('替我转述一下')?.role,'none');
 assert.equal(intentNeighbour('列出任务先后依赖')?.role,'plan');
});
