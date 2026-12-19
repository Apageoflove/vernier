import test from 'node:test'
import assert from 'node:assert/strict'
import {jointSchedule,delegationNeed} from '../src/chat/joint-schedule.ts'
const input={complex:true,explicit:undefined,limit:2048,budget:6000000,roles:[],ranked:[],models:[],preferred:'high',overrides:{},eligible(){throw Error('catalog should be cold')}}
test('bounded tasks stop before catalog; review words do not prove risk',()=>{
 for(const text of ['跨模块审查：计算 4 加 5，返回整数。','独立审查格式：将三个字段转成小写。','交叉验证：确认表头长度为多少？','请审查跨模块文档，返回数组 [7,8,9] 的和。']){
 assert.equal(delegationNeed(text),'direct')
 assert.equal(jointSchedule({...input,text}).pick,null)
 }
})
test('coupled constraints differ from a single instruction',()=>{
 assert.equal(delegationNeed('跨模块排查并发缓存与事务的一致性，冲突时只写一次，超时必须回滚并重试。'),'specialist')
 assert.equal(delegationNeed('独立审查事件序列，若值为负则清空，依次 6,5,-1,5,2,2,5,0,-2,4,5,2,5,9，返回每轮和。'),'specialist')
 assert.equal(delegationNeed('独立审查简单计算：统计字符串里有几个字母。'),'direct')
 assert.equal(delegationNeed('跨模块验收与交叉验证，禁止委派，若发生故障必须回滚，拒绝重复提交。'),'forbidden')
 assert.equal(delegationNeed('请独立审查这两个模块的实现，给出隐患清单。'),'specialist')
})

test('cross-check diversity never outranks a pin or a bound',()=>{
 const models=['org/light','org/strong'].map((id,i)=>({id,source:'magpie',toolCall:true,contextWindowKnown:true,contextWindow:10000,maxOutputTokens:1000,pricing:{prompt:(i+1)/1e6,completion:(i+1)/1e6}}))
 const args={complex:true,text:'跨模块并发排查，交叉验证冲突与回滚',ranked:[{name:'review',score:3}],roles:[{name:'review',tools:['read'],fingerprint:'fp'}],preferred:'off',mainModel:models[0].id,eligible:()=>true,limit:1024,budget:25000,models,overrides:{}}
 const pick=options=>jointSchedule({...args,...options}).pick?.model
 assert.equal(pick({}),models[1].id)
 assert.equal(pick({overrides:{review:models[0].id}}),models[0].id)
 assert.equal(pick({budget:12000}),models[0].id)
 assert.equal(pick({eligible:m=>m.id===models[0].id}),models[0].id)
 assert.equal(pick({budget:10}),undefined)
 assert.equal(pick({text:'跨模块并发排查，独立核查冲突与回滚'}),models[0].id)
 assert.equal(pick({text:'禁止委派，交叉验证',explicit:'review'}),undefined)
})
test('density alone and repeated language never establish a second decision',()=>{
 assert.equal(delegationNeed('独立审查：将序列 6,2,1,4,0,8,6,5,4,7,1,8,9,7 的全部元素乘二并返回数组。'),'direct')
 assert.equal(delegationNeed('交叉验证：每次每次每次必须统计，返回一共多少个字。'),'direct')
 assert.equal(delegationNeed('排查跨服务队列，若超时则回滚，否则按优先级重排。返回最终状态。'),'specialist')
})

import {needsConstraintReview, compactTrace} from '../src/chat/routing-risk.ts'
import {routeExperts} from '../src/chat/expert-route.ts'
const portfolio='有六个工作包，任选三个，每组必须含新人且不能重复选人。求满足条件的最低费用。'
const stream='按顺序读取 [5,3,4,0,2]，若为零则把累计值归零，否则累加。返回末值。'
test('recognize coupled optimization without a review label or work verb',()=>{
 for(const text of [portfolio,'从集合中选取三个不相邻的数，输出最大和。','Choose exactly four shifts subject to capacity and return the minimum cost.']){
  assert.equal(needsConstraintReview(text),true)
 }
 for(const text of ['返回列表的最大值。','翻译一段关于组合的说明。','从三个选项中选择一个，给出理由。','只解释如何选择至少两位合伙人并求最低成本。']){
  assert.equal(needsConstraintReview(text),false)
 }
})
test('one bounded trace must not absorb independent streams, side effects or audit traces',()=>{
 assert.equal(compactTrace(stream),true)
 for(const tail of ['逐步列出每步证据。','写入数据库。','若超限则归零。','与 [1,2,3] 交替执行。','需要独立专家。','涉及并发事务。','任选三个且必须连续，求最小值。'])assert.equal(compactTrace(stream+tail),false,tail)
 assert.equal(compactTrace(stream.replace('5,3,4,0,2',Array.from({length:17},(_,i)=>i).join(','))),false)
})

test('the real role classifier can nominate a reviewer for implicit search while keeping all gates',()=>{
 const profiles=[{name:'review',body:'Inspect constraints.',fingerprint:'held',tools:['read']}]
 const decision=routeExperts({mode:'auto',text:portfolio,spec:portfolio,profiles})
 assert.equal(decision.complexity,'complex')
 assert.equal(decision.selected?.name,'review')
 assert.equal(decision.calls,0)
 assert.equal(delegationNeed(portfolio),'specialist')
 assert.equal(delegationNeed('跨模块审查。'+stream),'direct')
 for(const veto of ['禁止委派','仅主线','不得调用专家','不要分派','must not delegate']){
   assert.equal(delegationNeed(veto+'。'+portfolio),'forbidden')
   assert.equal(jointSchedule({...input,explicit:'review',roles:profiles,text:veto+portfolio}).pick,null)
 }
 assert.equal(jointSchedule({...input,roles:profiles,text:portfolio,budget:null}).pick,null)
 assert.equal(routeExperts({mode:'off',text:portfolio,profiles}).selected,null)
})
