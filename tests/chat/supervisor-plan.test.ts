import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { runSupervisorPlan,type PlanNode } from '../../src/chat/supervisor-plan.ts';
import type { SupervisorOperations } from '../../src/chat/supervisor-tools.ts';
import type { ConversationContext } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const node=(requestId:string,rest:Partial<PlanNode>={}):PlanNode=>({requestId,role:'explorer',task:requestId,acceptance:'test',tokenLimit:100,...rest});
const write=node('write',{role:'writer',allowedPaths:['a.ts']});
const verify=node('verify',{role:'verifier',verify:'write'});
const ctx={conversation:{project:tmpRoot},access:()=>'edit',turnId:()=>'turn'} as ConversationContext;
function fixture(broken='',pending=''){
  const seen=new Map<string,string>(),calls:string[]=[];
  let concurrent=0,peak=0;
  const ops:SupervisorOperations={
    async spawn(_,job){
      if(job.role==='verifier')assert.equal(job.verifyRunId,'write');
      const replayed=seen.has(job.requestId);
      if (!replayed) calls.push(job.task);
      seen.set(job.requestId,job.task);
      return {runId:job.task,replayed};
    },
    async wait(_,runId){
      peak=Math.max(peak,++concurrent);await delay(6);concurrent--;
      return {runId,status:runId===pending?'running':'settled',settlement:{outcome:runId===broken?'failed':'succeeded'}};
    },async send(){throw Error();},transcript(){throw Error();},
  };
  return {calls,ops,peak:()=>peak};
}

test('two independent branches meet at a barrier and a verifier reads only its writer',async()=>{
  const f=fixture();
  const nodes=[verify,node('review',{after:['a','b']}),node('a'),node('b'),write];
  const r=await runSupervisorPlan(ctx,f.ops,nodes);
  assert.equal(r.settled,true);
  assert.equal(f.peak(),3);
  assert.deepEqual(f.calls.slice(0,3),['a','b','write']);
  const replay=await runSupervisorPlan(ctx,f.ops,[...nodes].reverse());
  assert.equal(r.digest,replay.digest);
  assert.ok(replay.receipts.every(row=>row.replayed));
  assert.equal(f.calls.length,5);
});

test('unsettled and failed branches never launch downstream tasks',async()=>{
  const f=fixture('write','a');
  const r=await runSupervisorPlan(ctx,f.ops,[write,verify,node('a'),node('b',{after:['a']})]);
  assert.deepEqual(r.receipts.map(r=>r.state),['failed','blocked','running','waiting']);
  assert.equal(r.settled,false);
});

test('cycles, missing jobs, aliases, cancellation and invalid verification fail before the first spawn',async()=>{
  const f=fixture();
  for(const nodes of [[write,node('b',{role:'writer',allowedPaths:['A.ts']})],[write,write],[node('b'),verify],
    [node('a'),node('b',{after:['x']})],[node('a',{after:['b']}),node('b',{after:['a']})]])
    await assert.rejects(runSupervisorPlan(ctx,f.ops,nodes));
  await assert.rejects(runSupervisorPlan(ctx,f.ops,[write,verify],AbortSignal.abort()));
  assert.equal(f.calls.length,0);
});
