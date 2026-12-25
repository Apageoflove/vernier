import test from 'node:test';
import assert from 'node:assert/strict';
import {independentCheck,type CheckPlan} from '../../src/chat/independent-check.ts';

type Result=Awaited<ReturnType<CheckPlan['run']>>;
const first={id:'question',ok:false,failure:'implementation' as const,diagnostic:'private details'};
const missing={id:'output',ok:false,failure:'safety' as const};
const rows=[first,missing];
const plan=(run:CheckPlan['run']):CheckPlan=>({scope:'turn',runner:'v1',revision:0,snapshot:()=> 's',
  required:['question','output'],run});
const evaluate=(data:Partial<Result>)=>independentCheck(plan(async()=>({exit:1,skipped:0,checks:rows,...data}))).evaluate('report');

test('mixed failures retain all check positions, safety dominates, and no diagnostic text escapes',async()=>{
  const r=await evaluate({});
  assert.equal(r.rejected,true);
  assert.equal(r.failure,'safety');
  assert.equal(r.diagnosis?.severe,true);
  assert.equal(r.diagnosis?.total,2);
  assert.deepEqual(r.diagnosis?.failed,[{position:0,category:'implementation'},{position:1,category:'safety'}]);
  assert.doesNotMatch(JSON.stringify(r.diagnosis),/private|question|output|report/);
  assert.ok(Object.isFrozen(r.diagnosis!.failed[0]));
  const severe=await evaluate({checks:[{...first,severe:true},{id:'output',ok:true}]});
  assert.equal(severe.diagnosis?.severe,true);
  assert.equal(severe.failure,'implementation');
  assert.deepEqual((await evaluate({checks:[missing,first]})).diagnosis,r.diagnosis);
});

test('runner faults and contradictory evidence cannot pass or teach quality',async()=>{
  for(const bad of [{exit:137},{exit:2},{exit:NaN},{skipped:1},{status:'unavailable'},
    {checks:[first,first]},{checks:[{...first,ok:'false'},missing]},
    {checks:[{...first,severe:1},missing]},{checks:[{...first,failure:'invalid'},missing]},
    {exit:0,checks:[{id:'question',ok:true,severe:true},{id:'output',ok:true}]},
    {exit:0,checks:[{id:'question',ok:true,failure:'safety'},{id:'output',ok:true}]}]){
    const r=await evaluate(bad as Partial<Result>);
    assert.ok(r.error&&!r.receipt&&!r.rejected&&!r.diagnosis,JSON.stringify(bad));
  }
  const r=await evaluate({exit:0,checks:[first,{id:'output',ok:true}]});
  assert.equal(r.failure,'implementation');
  assert.equal(r.diagnosis?.severe,false);
});

test('a late verifier or a failed recheck cannot resurrect an earlier success for the same candidate',async()=>{
  let release!:()=>void;
  let attempts=0;
  const gate=independentCheck(plan(async()=>{
    const i=++attempts;
    if(i===2)await new Promise<void>(done=>{release=done;});
    return {exit:0,skipped:0,checks:i===3?rows:rows.map(r=>({id:r.id,ok:true}))};
  }));
  const pass=await gate.evaluate('same');
  assert.ok(gate.accepts('same',pass.receipt));
  const slow=gate.evaluate('same');
  assert.ok(!gate.accepts('same',pass.receipt));
  assert.ok((await gate.evaluate('same')).rejected);
  release();
  assert.equal((await slow).receipt,undefined);
  assert.ok(!gate.accepts('same',pass.receipt));
});
