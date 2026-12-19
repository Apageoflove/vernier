import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultSettings} from '../../src/chat/store.ts';
import {selectSubagent,composeSubagent,boundAutomaticProfile} from '../../src/chat/subagents.ts';
import {summarizeTitle} from '../../src/chat/auto-route.ts';
test('scope commands ignore literal examples, cancelled clauses and title markup',()=>{
 const s=defaultSettings();
 assert.equal(selectSubagent('请原样输出“@subagent:debug”',s),null);
 assert.equal(selectSubagent('先暂停架构设计，请找日志的报错根因',s)?.name,'debug');
 assert.equal(selectSubagent('把“布局”两个字变成繁体字',s),null);
 assert.equal(summarizeTitle('@subagent:implement @subagent:test-writer 实现离线解析'),'实现离线解析');
});
test('automatic composition spends only on an independent check, preserves primary authority',()=>{
 const s=defaultSettings(),p=boundAutomaticProfile('implement')!;
 const single=composeSubagent(p,'实现接口的布局',s);
 assert.equal(single.abilities.length,1);
 const cross=composeSubagent(p,'实现接口并补测试，同时评估权限边界和性能',s);
 assert.equal(cross.abilities.length,2);
 assert.deepEqual(cross.tools,p.tools);
 assert.ok(!cross.systemPrompt.includes(boundAutomaticProfile(cross.abilities[1].name)!.body));
 assert.ok(cross.systemPrompt.includes('【方法 '+cross.abilities[1].name+'】'));
});
test('intent groups prefer deliverables over incidental background',()=>{
 const s=defaultSettings();
 for(const [q,k] of [['排查一下，为什么客户端一直报错','debug'],['帮我做个键盘交互的组件','frontend-ui'],['检查一下 PR','review'],['帮我对比几种索引','researcher'],['给新人写上手教程','technical-writer'],['工作拆分为三个任务','plan']]){
   assert.equal(selectSubagent(q,s)?.name,k,q);
 }
});

test('the requested output takes precedence over a domain mentioned in its background',()=>{
 const s=defaultSettings();
 for (const [q,role] of [
  ['准备迁移数据库，列一个里程碑清单','plan'],
  ['给服务端接口添加排序选项，并写回归测试','implement'],
  ['缩放后侧栏和列表重叠了，帮我处理','frontend-ui'],
  ['新库替换旧库之前，帮我整理方案利弊','researcher'],
  ['先停下，我要重新想想架构',null],
  ['把文档里的“架构”都替换为“结构”',null],
  ['先停一下，改为排查死锁','debug']
 ]) assert.equal(selectSubagent(q!,s)?.name??null,role,q!);
});

import {nativeAgentContract,buildAgentToolDescription,automaticRouteProfiles} from '../../src/chat/subagents.ts';
import {directAssignment} from '../../src/chat/auto-specialist.ts';
test('native routing discloses available capabilities without bodies or eager fuzzy matches',()=>{
 const settings=defaultSettings();
 const all=automaticRouteProfiles(settings).map(p=>boundAutomaticProfile(p.name)!).filter(p=>!p.group);
 const {name,description,parameters}=nativeAgentContract(all,()=>true);
 assert.equal(name,'Agent');
 assert.ok(description.length<buildAgentToolDescription(all,settings.shell).length);
 assert.ok(parameters.properties.done_means);
 for(const profile of all){
  assert.ok(description.includes(profile.name+' [只读]'));
  assert.ok(!description.includes(profile.body));
 }
 assert.ok(!nativeAgentContract(all.slice(1),()=>false).description.includes(all[0].name+' '));
 assert.ok(directAssignment('排查死锁','debug'));
 assert.ok(directAssignment('@subagent:debug 看下','debug'));
 assert.ok(!directAssignment('项目迁移有点麻烦，给我想想办法','architect'));
 assert.ok(!directAssignment('架构设计和代码审查','review'));
 assert.ok(!directAssignment('只复述“@subagent:debug”','debug'));
});
