import test from 'node:test';
import assert from 'node:assert/strict';
import {freezeIntervention,benefit,type Receipt} from '../../src/chat/adaptive-intervention.ts';
import type {StepUsage} from '../../src/chat/types.ts';

const main={model:'one',served:'m',version:'v1',thinking:'off' as const};
const child={model:'two',served:'s',version:'v2',thinking:'off' as const};
const binding={main,child,domain:'dev',role:'check',fingerprint:'fp',policy:'build',scope:'tenant'};
function fixture(){
  const trials=Array.from({length:32},(_,i)=>({family:'case'+i,snapshot:'initial'+i,target:'goal'+i,
    permission:'readonly',checks:'host',budget:10000,deadline:1000}));
  const freeze=freezeIntervention(binding,trials,5000);
  const records=new Map<string,Receipt>();
  for(const [i,t] of trials.entries())for(const expert of [false,true]){
    const id=t.family+Number(expert);
    const steps=(expert?[main,child,main]:[main]).map((s,j)=>({id:id+'!'+j,modelId:s.model,responseModel:s.served,
      step:j+1,turnId:id,conversationId:'conversation'+id,cacheReported:true,stage:j===1?'child':'main',costSource:'gateway',currency:'USD',cost:.001,tokensReported:true,
      input:20,cacheRead:1,cacheWrite:0,output:2} as StepUsage));
    records.set(id,{...t,commitment:freeze.commitment,run:id,sandbox:'sandbox'+id,cache:'cache'+id,expert,
      source:'live',main,child:expert?child:null,role:expert?'check':null,fingerprint:expert?'fp':null,revision:'build',requests:steps.length,steps,elapsed:expert?230:120,
      rework:false,skipped:0,passed:expert||i>=8,severe:false,independent:true});
  }
  return {freeze,records,assess:()=>freeze.assess((t,expert)=>records.get(t.family+Number(expert))!,1000)};
}
test('only frozen complete pairs establish benefit and the proof expires with any relevant drift',()=>{
  const {assess}=fixture(),proof=assess();
  assert.equal(proof.wins,8);assert.equal(proof.losses,0);
  assert.equal(proof.extraMicroUSD,2000);assert.equal(proof.extraMs,110);
  assert.equal(benefit(proof,binding,1001),.25);
  for(const override of [{scope:'other'},{policy:'new'},{domain:'other'},{fingerprint:'changed'},
    {main:{...main,version:'v3'}},{child:{...child,served:'drift'}}])
    assert.equal(benefit(proof,{...binding,...override},1001),null);
  assert.equal(benefit(proof,binding,5000),null);
  assert.equal(benefit({...proof},binding,1001),null);
});
test('never borrow gateway rows across turns and never promote a second look at the same study',()=>{
  for(const change of [{turnId:'case00'},{conversationId:'foreign'},{cacheReported:false},{reasoningTokens:3},
    {reasoningTokens:-1},{step:1},{step:3},{step:undefined},{cacheRead:Number.MAX_SAFE_INTEGER}]){
    const f=fixture();Object.assign(f.records.get('case01')!.steps[1]!,change);assert.throws(f.assess);
  }
  const f=fixture(),r=f.assess();
  assert.throws(f.assess);
  assert.ok(Object.isFrozen(r.control)&&Object.isFrozen(r.assisted));
  assert.equal(r.control.completed,24);assert.equal(r.assisted.firstPass,32);
  assert.equal(r.control.requests,32);assert.equal(r.assisted.requests,96);
  assert.equal(r.assisted.cacheHit,1/21);assert.equal(r.assisted.actualMicroUSD,96000);
  assert.equal(benefit(r,binding,999),null);
});
test('reject missing, reused, contaminated and late evidence without cherry-picking',()=>{
  for(const change of [{source:'offline'},{target:'other'},{permission:'other'},{budget:1},{revision:'x'},
    {main:{...main,version:'old'}},{child:null},{child:{...child,thinking:'high'}},{fingerprint:'drift'},
    {role:'other'},{skipped:1},{requests:1},{independent:false},{commitment:'fake'},{sandbox:'sandboxcase00'},
    {cache:'cachecase00'},{passed:undefined},{severe:undefined},{expert:false}]){
    const f=fixture();Object.assign(f.records.get('case01')!,change);assert.throws(f.assess);
  }
  for(const change of [{costSource:'catalog'},{cost:null},{cost:1},{id:'case00!0'},{tokensReported:false},
    {responseModel:'other'},{stage:'main'},{stage:'review'},{modelId:'other'}]){
    const f=fixture();Object.assign(f.records.get('case01')!.steps[1]!,change);assert.throws(f.assess);
  }
  const f=fixture();f.records.get('case01')!.severe=true;assert.equal(benefit(f.assess(),binding,1001),null);
  const late=fixture();late.records.get('case01')!.elapsed=1200;assert.equal(late.assess().wins,7);
  const tied=fixture();for(const a of tied.records.values())a.passed=true;
  assert.equal(benefit(tied.assess(),binding,1001),null);
  const repeated=fixture(),r=repeated.records.get('case00')!;
  assert.throws(()=>freezeIntervention(binding,[r,r],5000));
});
