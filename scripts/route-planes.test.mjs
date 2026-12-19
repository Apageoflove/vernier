import assert from 'node:assert/strict'
import test from 'node:test'
import {assessWork,selectPrimary,adviseExpert} from '../src/chat/route-planes.ts'
const make=(id,rate)=>({id,source:'magpie',api:'openai-completions',toolCall:true,reasoning:true,
 supportedReasoningLevels:['low','medium','high','max'],pricing:{prompt:rate,completion:rate},contextWindowKnown:true,
 contextWindow:64000,maxOutputTokens:8192})
const models=[make('local/full',.000004),make('local/small',.000001)]
const hard={text:'给出带容量上限、时间窗口和优先级约束的路径规划，返回总代价与逐站时间。'}
const role={source:'built-in',name:'review',tools:['read'],description:'review',body:'',fingerprint:'bound'}
const main={models,order:models.map(m=>m.id),preferred:'low',limit:2048,context:1024,budget:1000000,eligible:()=>true}
const adv={task:hard,main:models[0].id,models:()=>models,profiles:[role],preferred:'low',limit:2048,budget:1000000,eligible:()=>true}
test('one main session may choose either tier without looking up a specialist',()=>{
 for(const [text,id] of [['概括这段要求','local/small'],['修复 main.ts 的标题','local/full']]){
  const work=assessWork({text});assert.equal(work.expert,false)
  assert.equal(selectPrimary({...main,work}).id,id)
  assert.equal(adviseExpert({...adv,task:{text},models(){throw Error('unexpected expert enumeration')}}).pick,null)
 }
})
test('selection never relaxes identity, explicit effort, image, price or context',()=>{
 const input={...main,work:assessWork(hard)}
 assert.equal(selectPrimary(input).thinking,'high')
 assert.equal(selectPrimary({...input,preferred:'max'}).thinking,'max')
 assert.equal(selectPrimary({...input,pin:'local/small'}).id,'local/small')
 for(const p of [{budget:null},{budget:0},{budget:NaN},{vision:true},{pin:'not-found'},{eligible:()=>false},
   {context:64000},{order:['local/full','local/full']},{models:models.map(m=>({...m,pricing:null}))},
   {models:models.map(m=>({...m,contextWindowKnown:false}))},{models:models.map(m=>({...m,supportedReasoningLevels:['low']}))}])
    assert.equal(selectPrimary({...input,...p}),null)
 assert.equal(selectPrimary({...input,eligible:m=>m.id===models[1].id}).id,models[1].id)
})
test('evidence, context isolation, linked changes, optimization and veto precede advisory scoring',()=>{
 for(const [task,kind] of [[hard,'optimization'],[{text:'跨模块同步更新的状态有无先后冲突？'},'coordination'],
  [{text:'分开阅读',contextTokens:50000},'isolation'],[{text:'重跑',verification:'failed'},'verification'],
  [{text:'计算资源互斥的并行排程，输出起止时间'},'optimization']]){
   const r=adviseExpert({...adv,task,profiles:[role,{...role,name:'explore'}]})
   assert.equal(r.work.kind,kind);assert.equal(r.pick?.role,kind==='isolation'?'explore':'review');assert.equal(r.pick.fingerprint,'bound')
 }
 assert.equal(adviseExpert({...adv,task:{text:'分开阅读',contextTokens:50000}}).pick,null)
 const writeTask={text:'统一修改 a.ts 和 b.py 的读写约定'};assert.equal(assessWork(writeTask).kind,'coordination');assert.equal(adviseExpert({...adv,task:writeTask}).reason,'unresolved-scope')
 for(const patch of [{task:{...hard,verification:'passed'}},{task:{text:'不要委派。'+hard.text}},{profiles:[{...role,source:'project'}]},
  {limit:-1},{eligible:()=>false},{budget:0},{budget:null},{overrides:{review:'missing'}}])assert.equal(adviseExpert({...adv,...patch}).pick,null)
})

import {DatabaseSync} from 'node:sqlite'
import {requestDispatch} from '../src/chat/request-dispatch.ts'
import {planTurn} from '../src/chat/turn-plane.ts'

test('independent primary and advisory lanes with live metadata, real quota and no implicit retry',async()=>{
 const db=new DatabaseSync(':memory:')
 const terms=models.map(m=>({provider:'magpie',id:m.id,served:m.id,nanoUSDPerToken:Math.ceil(m.pricing.prompt*1e9),maxRequests:1}))
 const account=requestDispatch(db,{id:'a',scope:'turn',models:models.map(m=>'magpie/'+m.id),terms,
  main:{requests:1,tokens:72192,microUSD:300000},requests:2,tokens:144384,microUSD:600000,until:Date.now()+300000})
 let stale=false
 const catalog={list:()=>models,relayTarget(id){
  const m=models.find(v=>v.id===id)
  return stale?undefined:{id,trusted:true,served:id,tools:true,api:m.api,context:m.contextWindow,output:m.maxOutputTokens,price:m.pricing}
 }}
 const params={policy:{order:main.order,mode:'shadow',observe(p){p.primary=null}},catalog,account,scope:'turn',text:'归纳摘要',
   preferred:'high',context:1000,limit:4096,roles(){throw Error('roles must stay cold')},overrides:{},mainOnly:false}
 const light=planTurn(params)
 assert.equal(light.primary.id,models[1].id);assert.equal(light.advisor,null)
 assert.equal(planTurn({...params,pin:models[0].id}).primary.id,models[0].id)
 const hardInput={...params,text:hard.text,roles:()=>[role]}
 assert.equal(planTurn(hardInput).primary.id,models[0].id)
 assert.equal(planTurn(hardInput).advisor.pick.role,'review')
 assert.equal(planTurn({...hardInput,mainOnly:true}).advisor,null)
 assert.equal(account.balance().spent.requests,0)
 stale=true;assert.equal(planTurn(params).primary,null);stale=false
 const identity={provider:'magpie',id:models[1].id,contextWindow:64000,maxTokens:8192}
 await account.call('turn','main',identity,()=>({result:async()=>({stopReason:'stop',responseModel:identity.id,usage:{totalTokens:2,input:1,output:1,cacheRead:0,cacheWrite:0}})}))
 await new Promise(ok=>setImmediate(ok))
 assert.equal(planTurn(params).primary.id,models[0].id)
 assert.equal(planTurn(hardInput).advisor.pick,null)
 assert.equal(planTurn({...params,pin:identity.id}).primary,null)
 assert.equal(planTurn({...params,scope:'wrong'}).primary,null)
 assert.equal(account.balance().spent.requests,1)
 db.close()
})
import {automaticRouteProfiles} from '../src/chat/subagents.ts'
import {defaultSettings} from '../src/chat/store.ts'
test('unscored general fallback cannot mask a qualified structural role',()=>{
 const profiles=automaticRouteProfiles(defaultSettings())
 assert.equal(profiles.length,31)
 const task={text:'计算满足设备依赖与共享空间互斥约束的作业排程，使最后一批尽快交付。',files:['pool.json','jobs.toml']}
 const r=adviseExpert({...adv,task,profiles})
 assert.equal(r.work.kind,'optimization')
 assert.ok(r.pick)
 assert.ok(profiles.some(p=>p.name===r.pick.role&&p.fingerprint===r.pick.fingerprint))
 assert.equal(adviseExpert({...adv,task,profiles,eligible:()=>false}).pick,null)
})
