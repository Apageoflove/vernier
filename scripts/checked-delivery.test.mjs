import assert from 'node:assert/strict'
import test from 'node:test'
import {evaluateDelivery} from '../src/chat/checked-delivery.ts'
import {planTurn} from '../src/chat/turn-plane.ts'

const raw='{"plan":[1,0],"audit":[0]}'
const pick={model:'e',fingerprint:'digest',role:'review'}
const plan={work:{expert:true,veto:false},primary:{id:'p'},advisor:{pick,reason:'shadow'}}
const route={scope:'abc',plan,check:x=>x===raw}
const first={settled:true,task:'abc',model:'p',finish:'length',raw}
const second={...first,model:'e',finish:'stop',role:'review',fingerprint:'digest'}

test('retain a complete checked artifact without a final model rewrite',()=>{
 assert.deepEqual(evaluateDelivery(route,first,second),{lane:'expert',raw})
 assert.equal(evaluateDelivery(route,first).lane,'expert-request')
 assert.equal(evaluateDelivery(route,{...first,finish:'stop'}).lane,'primary')
 assert.equal(evaluateDelivery(route,first,null).lane,'unresolved')
 for(const patch of [{settled:false},{task:'b'},{model:'m'},{fingerprint:'q'},{role:'other'},{finish:'length'},{finish:'error'},
  {raw:raw.repeat(4000)},{raw:'{"pass":true}'}])assert.equal(evaluateDelivery(route,first,{...second,...patch}).lane,'unresolved')
})
test('verifier failures, veto and unconfirmed spend prohibit dispatch advice',()=>{
 for(const work of [{expert:true,veto:true},{expert:false}])assert.equal(evaluateDelivery({...route,plan:{...plan,work}},first,second).lane,'unresolved')
 for(const patch of [{plan:{...plan,advisor:null}},{check:null},{check:()=>{throw Error('verifier unavailable')}},{check:()=>1}])
   assert.equal(evaluateDelivery({...route,...patch},first,second).lane,'unresolved')
 for(const patch of [{settled:false},{task:'b'},{finish:'error'}])assert.equal(evaluateDelivery(route,{...first,...patch},second).lane,'unresolved')
})
test('a verified result stops the advisor and a child must fit the actual context and output',()=>{
 const m={source:'magpie',api:'openai-completions',toolCall:true,reasoning:true,vision:false,contextWindow:64000,maxOutputTokens:8192,
   contextWindowKnown:true,supportedReasoningLevels:['high'],pricing:{prompt:.000001,completion:.000001}}
 const primary={...m,id:'p'},child={...m,id:'e'}
 const catalog={list:()=>[primary,child],relayTarget(id){
   const v=this.list().find(m=>m.id===id)
   return {id,trusted:true,served:id,tools:true,api:v.api,context:v.contextWindow,output:v.maxOutputTokens,price:v.pricing}
 }}
 const account={childBudget:()=>1000000,mainAvailable:(_,m)=>m.id==='p',childAvailable:(_,m)=>m.id==='e'}
 const roles=()=>[{source:'built-in',name:'review',fingerprint:'digest',tools:['read'],description:'review',body:''}]
 const input={catalog,account,policy:{mode:'shadow',order:['p','e']},scope:'abc',context:24000,limit:4096,preferred:'high',roles,
  mainOnly:false,text:'给出受容量上限、时间窗口和优先级约束的路径规划，输出各站时间。',overrides:{}}
 assert.equal(planTurn(input).advisor.pick.model,'e')
 assert.equal(planTurn({...input,verification:'passed',roles(){throw Error('must not enumerate')}}).advisor,null)
 child.maxOutputTokens=2048
 assert.equal(planTurn(input).advisor.pick,null)
 child.maxOutputTokens=8192;child.contextWindow=22000
 assert.equal(planTurn(input).advisor.pick,null)
})
