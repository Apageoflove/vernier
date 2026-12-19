import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planDuty} from '../../src/chat/duty.ts';
test('deliverable and evidence precede the specialized method',()=>{
 for(const [text,name] of [['列出配置解析函数名和调用位置','explore'],['检查大屏文字对比度和键盘操作是否合格','visual-validator'],['分析不变量，给出反例','logic-analyst'],['重构并补单测','refactorer'],['新增一个批量入口接口','implement'],['给出服务边界和分层','architect']])assert.equal(planDuty(text!).role,name);
 assert.equal(planDuty('把“登陆”改成“登录”').stage,'direct');
 assert.equal(planDuty('看看这里',{role:'implement',reads:[],reason:'材料'}).duty,'查证');
});
