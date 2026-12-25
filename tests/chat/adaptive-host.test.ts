import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {freezeIntervention,type Receipt} from '../../src/chat/adaptive-intervention.ts';
import {domainOf} from '../../src/chat/auto-route.ts';
import {requestDispatch} from '../../src/chat/request-dispatch.ts';
import {bindPrimary,routeAtBoundary,type AdaptiveHost} from '../../src/chat/adaptive-host.ts';
import {chooseReference,validatePolicy} from '../../src/chat/adaptive-reference.ts';
import {liveIdentity} from '../../src/chat/adaptive-host.ts';
import {observedProgress} from '../../src/chat/adaptive-work.ts';
import {planTurn} from '../../src/chat/turn-plane.ts';
import type {ModelInfo,ModelCatalog} from '../../src/chat/types.ts';

function data(){
  const db=new DatabaseSync(':memory:');
  const models=['a','b'].map((id,i)=>({id,source:'magpie',providerId:'magpie',api:'openai-completions',reasoning:false,
    contextWindow:16000,contextWindowKnown:true,maxOutputTokens:2000,toolCall:true,pricing:{prompt:(i+1)*1e-6,completion:2e-6}} as ModelInfo));
  const catalog={list:()=>models,get:(id:string)=>models.find(m=>m.id===id),relayTarget(id:string){
    const m=models.find(r=>r.id===id)!;
    return {id,served:'service/'+id,trusted:true,tools:true,context:m.contextWindow,output:m.maxOutputTokens,price:m.pricing,api:m.api};
  }} as unknown as ModelCatalog;
  const account=requestDispatch(db,{id:'g',scope:'t',models:models.map(m=>'magpie/'+m.id),
    terms:models.map(m=>({id:m.id,provider:'magpie',served:'service/'+m.id,nanoUSDPerToken:2000})),
    requests:4,tokens:100000,microUSD:100000,main:{requests:1,tokens:18000,microUSD:36000},until:Date.now()+60000});
  const policy={mode:'primary-only' as const,order:['b','a']};
  const input={text:'概括',context:2000,preferred:'off' as const,catalog,account,policy,scope:'t',roles:()=>[],overrides:{},mainOnly:true,limit:900};
  const plan=planTurn(input);
  const host:AdaptiveHost={mode:'shadow'};
  return {db,models,account,p:{...input,host,baseline:plan.primary!.id,progress:observedProgress([],2000),
    handoffTokens:120,boundary:'start' as const,trusted:{plan,policy,account}}};
}
test('shadow has no reservation, mutable observer and observer faults cannot change an answer',()=>{
  const {db,p,account}=data();const before=account.balance();
  p.host.observe=o=>{assert.doesNotMatch(JSON.stringify(o),/概括/);o.result.candidates.length=0;throw Error('offline');};
  const r=routeAtBoundary(p);assert.equal(r!.selected!.model,'a');assert.equal(r!.candidates.length,2);
  assert.throws(()=>bindPrimary(p,r));assert.deepEqual(account.balance(),before);
  assert.equal(routeAtBoundary({...p,scope:'wrong'})!.action,'wait');db.close();
});
test('a held-out gate can restrict the selection but cannot authorize a missing target or survive drift',()=>{
  const {db,p,models}=data();
  const ids=models.map(m=>liveIdentity(p.host,p.catalog,m)!);
  const fixed=chooseReference(ids,[{family:'build',scores:[0,1]}]);
  let revision='v1';
  const gate={assessment:validatePolicy(fixed,[]),revision,until:Date.now()+60000};
  p.host.reference={gate,current:()=>revision};
  const choice=routeAtBoundary(p)!;
  assert.equal(choice.selected?.model,'b');
  assert.equal(choice.coverage.guard,'reference');
  assert.equal(routeAtBoundary({...p,pin:'a'})?.selected?.model,'a');
  assert.equal(routeAtBoundary({...p,progress:{...p.progress,pause:'approval'}})?.action,'wait');
  p.host.mode='primary';
  const binding=bindPrimary(p,choice);
  const wire={provider:'magpie',id:'b',contextWindow:16000,maxTokens:2000};
  binding.check(wire);revision='v2';
  assert.throws(()=>binding.check(wire));
  assert.equal(routeAtBoundary(p)?.action,'wait');
  revision='v1';models[1]!.pricing=null;
  assert.equal(routeAtBoundary(p)?.action,'wait');db.close();
});
test('a validated strategy cannot transfer to an untested service version',()=>{
  const {db,p,models}=data();
  const ids=models.map(m=>liveIdentity(p.host,p.catalog,m)!);
  const trial=Array.from({length:30},(_,i)=>({family:String(i),dynamic:1,fixed:0,severe:false}));
  const assessment=validatePolicy(chooseReference(ids,[{family:'s',scores:[0,1]}]),trial);
  p.host.reference={gate:{assessment,revision:'v',until:Date.now()+60000},current:()=>'v'};
  const r=routeAtBoundary(p)!;
  assert.equal(r.selected?.model,'a');assert.equal(r.coverage.guard,'dynamic');
  p.host.revision=()=> 'new';
  assert.equal(routeAtBoundary(p)?.action,'wait');
  db.close();
});
test('host requires matching paid evidence in addition to a child grant, never reserves in shadow',()=>{
  const {db,p,models}=data();
  const text='请跨模块修改权限并独立验证';
  const pick={role:'verify',fingerprint:'finger',model:'b',thinking:'off' as const,ceiling:36000,score:1};
  const plan={...p.trusted.plan,advisor:{work:p.trusted.plan.work,reason:'test',pick}};
  const shadow={...p,text,trusted:{...p.trusted,plan,policy:{...p.trusted.policy,mode:'shadow' as const}}};
  const before=p.trusted.account.balance();
  const result=()=>routeAtBoundary(shadow)!;
  assert.equal(result().candidates.some(c=>!!c.specialist),false);
  const [main,child]=models.map(m=>({model:m.id,served:'service/'+m.id,thinking:'off' as const,
    version:liveIdentity(p.host,p.catalog,m)!}));
  const tasks=Array.from({length:30},(_,i)=>({family:'case'+i,snapshot:'s'+i,target:'t'+i,permission:'p',
    checks:'c',deadline:500,budget:10000}));
  const trial=freezeIntervention({scope:'project',policy:'policy',domain:domainOf(text),main:main!,child:child!,
    role:'verify',fingerprint:'finger'},tasks,Date.now()+50000);
  // Unit fixture only. No provider, network, billing, or production promotion.
  const proof=trial.assess((t,expert)=>{
    const run=t.family+'-'+String(expert);
    const steps=(expert?[main!,child!,main!]:[main!]).map((m,i)=>({id:'s'+run+i,turnId:run,conversationId:'conv'+run,step:i+1,cacheReported:true,stage:i===1?'child':'main',
      modelId:m.model,responseModel:m.served,tokensReported:true,input:1,cacheRead:0,cacheWrite:0,output:1,
      costSource:'gateway',currency:'USD',cost:.001}));
    return {...t,run,cache:'c'+run,sandbox:'b'+run,commitment:trial.commitment,source:'live',main,child:expert?child:null,role:expert?'verify':null,
      fingerprint:expert?'finger':null,expert,requests:steps.length,
      steps,revision:'policy',passed:expert,rework:false,elapsed:10,skipped:0,severe:false,independent:true} as Receipt;
  });
  p.host.intervention={scope:'project',policy:'policy',proof};
  assert.deepEqual(result().candidates.filter(c=>c.specialist).map(c=>c.model),['a']);
  assert.equal(result().coverage.expert,'paired');
  p.host.intervention.policy='changed';
  assert.equal(result().candidates.some(c=>!!c.specialist),false);
  assert.deepEqual(p.trusted.account.balance(),before);
  db.close();
});
test('limited primary requires real grants, fresh identity and exact wire at dispatch',()=>{
  const {db,p,models}=data();p.host.mode='primary';
  const result=routeAtBoundary(p);const guard=bindPrimary(p,result);
  const wire={provider:'magpie',id:'a',contextWindow:16000,maxTokens:2000};
  guard.check(wire);assert.throws(()=>guard.check({...wire,id:'b'}));
  assert.equal(guard.progress('改为核对权限',{...p.progress,rejected:true}).work.risk,1);
  assert.throws(()=>guard.progress('待核对',{...p.progress,pause:'revision'}));
  assert.throws(()=>guard.progress('新目标',{...p.progress,context:15999}));
  assert.throws(()=>bindPrimary({...p,trusted:undefined},result));
  assert.throws(()=>bindPrimary({...p,pin:'b'},result));
  models[0]!.pricing!.cacheWrite=.01;
  assert.throws(()=>guard.check(wire));assert.equal(routeAtBoundary(p)?.selected?.model,'b');
  p.host.revision=()=>{throw Error('stale');};assert.throws(()=>routeAtBoundary(p));db.close();
});
