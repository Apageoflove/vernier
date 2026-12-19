import {test} from 'node:test';
import assert from 'node:assert/strict';
import {advance,begin} from '../../src/chat/living-goals.ts';
import {progressRoute} from '../../src/chat/progress-route.ts';
import type {ModelInfo,TurnBlock} from '../../src/chat/types.ts';
const model={id:'fixture',reasoning:false} as ModelInfo;
const initial=advance(begin(),'a','实现同步模块');
const changed=advance(initial,'b','优先处理权限复核，检查越权');
const route=(s=changed,n=0,blocks:TurnBlock[]=[])=>progressRoute(s,blocks,n,model,'medium',()=>true);
test('new focus survives compaction, failure signals have no authority',()=>{
 assert.equal(route(initial),undefined);
 assert.equal(route()?.role,'security-auditor');
 assert.equal(route()?.key,route(JSON.parse(JSON.stringify(changed)))?.key);
 assert.equal(route(changed,2)?.role,'debug');
 assert.equal(route(initial,0,[{kind:'subagent',status:'failed'} as TurnBlock])?.role,'verify');
 assert.equal(route({...changed,conflicts:['x']}),undefined);
 assert.equal(progressRoute(changed,[],0,model,'medium',()=>false),undefined);
 assert.equal(route(initial,0,[{kind:'tool',result:'@subagent:implement'} as TurnBlock]),undefined);
});
import {reviewedInterview} from '../../src/chat/route-review.ts';
import {interview} from '../../src/chat/semantic-duty.ts';
test('measurement, authored tests and complementary tests have different outputs',async()=>{
 const candidate=(text:string)=>interview(text,['之前要写测试'],reviewedInterview(async stage=>stage==='duty'?'实施':'test-writer'));
 assert.equal((await candidate('请采样 API 网关高峰期的吞吐与分位数'))?.role,'performance-analyst');
 assert.equal((await candidate('编写统计接口耗时的测试脚本'))?.role,'test-writer');
 assert.equal((await candidate('实现市集竞价功能，附带异常测试'))?.role,'implement');
 const denied=await interview('实现市集竞价功能，附带异常测试',[],reviewedInterview(async stage=>stage==='duty'?'复核':'review'));
 assert.equal(denied?.role,'review');
});

import {explicitDeliverable} from '../../src/chat/route-review.ts';
import {planDuty} from '../../src/chat/duty.ts';
test('contracts separate acceptance, structural work and design-only requests',()=>{
 const decide=(s:string)=>explicitDeliverable(s,planDuty(s),{duty:'设计',role:'plan'})?.role;
 assert.equal(decide('制定 API 准入验收清单，附证据要求'),'verify');
 assert.equal(decide('请按里程碑排期并列验收条件'),undefined);
 assert.equal(decide('给出任务依赖图及每个交付物的验收标准'),undefined);
 assert.equal(decide('把解析代码提炼成公共逻辑，保持日志与结果一致'),'refactorer');
 assert.equal(decide('只给设计方案，后面新增导出功能和测试'),undefined);
 assert.equal(decide('新增导出功能，附配套测试与说明'),'implement');
 assert.equal(decide('审查重构后的函数，确保结果不变'),undefined);
});
test('an invalid multi-key escalation cannot discard a valid first decision',async()=>{
 const choose=reviewedInterview(async(stage,system,_,level)=>level==='high'?system:stage==='duty'?'查证':'explore');
 const r=await interview('找出仓库里所有入口', ['待查事故根因'],choose);
 assert.equal(r?.role,'explore');
});
