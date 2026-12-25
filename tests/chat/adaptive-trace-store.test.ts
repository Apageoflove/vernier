import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {traceStore} from '../../src/chat/adaptive-trace-store.ts';
import {independentCheck} from '../../src/chat/independent-check.ts';
import type {TurnBlock,StepUsage} from '../../src/chat/types.ts';

const blocks=Array.from({length:6},(_,i)=>({kind:'tool',id:'tool'+i,name:'read',result:'secret',status:i===2?'error':'done'} as TurnBlock));
const key={service:'wire',domain:'domain',role:'primary',text:'secret transaction',task:'request'};
const steps=Array.from({length:3},(_,i)=>({id:'r'+i,turnId:'request',modelId:'x',responseModel:'served',
  stage:'main',input:10,output:2,cacheRead:0,cacheWrite:0,cacheReported:true,tokensReported:true} as StepUsage));
const frame={...key,blocks:blocks.slice(0,4),consumed:2};
const end={...key,blocks,steps,requests:3,model:'x',served:'served',verdict:'fail' as const,failure:'requirements' as const};
test('only a prior, matched request prefix trains, retries do not multiply credit or cross scopes',()=>{
  const db=new DatabaseSync(':memory:');let t=1;
  const a=traceStore(db,'one',()=>t),b=traceStore(db,'two',()=>t);
  const shot=a.inspect(frame)!;
  assert.equal(shot.estimate.risk,null);assert.equal(shot.estimate.structural,null);
  assert.ok(!a.finish(shot.mark,{...end,blocks:blocks.map(b=>({...b,result:'changed'}))}));
  assert.equal(db.prepare('SELECT count(*) n FROM route_landmarks_v1').get()!.n,0);
  assert.ok(!b.finish(shot.mark,end));
  for(const change of [{text:'changed'},{task:'other'},{service:'new'},{requests:2},{served:'stale'},
    {verdict:undefined},{verdict:'outage'}, {blocks:blocks.map(b=>({...b,id:'different'}))},
    {steps:[...steps.slice(0,2),{...steps[2],responseModel:'drift'}]}])
    assert.ok(!a.finish(shot.mark,{...end,...change} as typeof end));
  assert.ok(a.finish(shot.mark,end));assert.ok(!a.finish(shot.mark,end));
  assert.equal(a.inspect(frame)!.estimate.n,0);
  const next={...frame,text:'unseen family',task:'new'};
  const p=a.inspect(next)!.estimate;assert.equal(p.n,1);assert.equal(p.remainingTools,2);
  assert.equal(p.remainingCalls,1);assert.equal(p.failureMix.requirements,1);
  for(const change of [{role:'child'},{service:'new'},{domain:'different'}])
    assert.equal(a.inspect({...next,...change})!.estimate.n,0);
  assert.equal(b.inspect(next)!.estimate.n,0);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM route_landmarks_v1').all()),/secret|transaction|wire|served/);
  t+=31*86400000;assert.equal(a.inspect(next)!.estimate.n,0);db.close();
});
test('a structured host label is only valid for a complete independent rejection',async()=>{
  for(const skipped of [0,1]){
    const check=independentCheck({scope:'x',runner:'checker',revision:1,required:['test'],snapshot:()=> 'snap',
      run:async()=>({exit:1,skipped,checks:[{id:'test',ok:false,failure:'verification'}]})});
    const r=await check.evaluate('safety mistake');
    assert.equal(r.failure,skipped?undefined:'verification');
  }
});
