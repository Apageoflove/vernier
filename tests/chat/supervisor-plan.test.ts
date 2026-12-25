import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { dispatchReady,runSupervisorPlan,type PlanNode } from '../../src/chat/supervisor-plan.ts';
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

test('a fast dependency releases its successor during a slow sibling, including capacity delays',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100});
  const durations:Record<string,number>={a:4,b:4,c:10,d:10,e:8,f:2,sum:0};
  const parents:Record<string,string[]>={e:['a','b'],f:['c','d'],sum:['e','f']};
  const jobs=Object.keys(durations).map(requestId=>({requestId,parents:parents[requestId]??[]}));
  for(const slots of [3,4]){
    const start=Date.now();
    const plan=dispatchReady(jobs,slots,()=>true,()=>true,async job=>{
      await new Promise<void>(resolve=>setTimeout(resolve,1000*durations[job.requestId]));
      return 'succeeded';
    });
    for (const ms of [4000,6000,2000,2000,2000,1]){
      t.mock.timers.tick(ms);
      await new Promise(resolve=>setImmediate(resolve));
    }
    const rows=await plan;
    const times=Object.fromEntries(rows.map(r=>[r.id,r.dispatchedAt!-start]));
    assert.equal(times.e,4000);
    assert.equal(times.f,slots===3?14000:10000);
    assert.equal(times.sum,slots===3?16000:12000);
    assert.equal(rows[3].readyAt,start);
    assert.equal(times.d,slots===3?4000:0);
  }
});

test('pending decisions hold slots, cancellation stops dispatch and failure blocks only descendants',async()=>{
  const f=fixture();
  const controller=new AbortController();
  const nodes=[node('grandchild',{after:['child']}),node('child',{after:['root']}),node('root'),node('other')];
  f.ops.wait=async(_,runId)=>({runId,status:runId==='root'?'awaiting-approval':'settled',settlement:{outcome:'succeeded'}});
  const pending=await runSupervisorPlan(ctx,f.ops,nodes);
  assert.deepEqual(pending.receipts.map(r=>r.state),['waiting','waiting','awaiting-approval','succeeded']);
  f.ops.wait=async(_,runId)=>({runId,status:'settled',settlement:{outcome:runId==='root'?'failed':'succeeded'}});
  const failed=await runSupervisorPlan(ctx,f.ops,nodes);
  assert.deepEqual(failed.receipts.map(r=>r.state),['blocked','blocked','failed','succeeded']);
  f.ops.wait=async(_,runId)=>{controller.abort();return {runId,status:'settled',settlement:{outcome:'succeeded'}}};
  const stopped=await runSupervisorPlan(ctx,f.ops,nodes,controller.signal);
  assert.deepEqual(stopped.receipts.slice(0,2).map(r=>r.state),['cancelled','cancelled']);
  assert.deepEqual(f.calls,['root','other']);
});

test('invalid command dependency graphs fail before any dispatch',async()=>{
  const {commandGraph}=await import('../../src/chat/command-plan.ts');
  const a={id:'A',command:'echo 1'}, b={id:'B',command:'echo 2'};
  assert.throws(()=>commandGraph([a,a]),/重复/);
  assert.throws(()=>commandGraph([a,{...b,after:['C']}]),/不存在/);
  assert.throws(()=>commandGraph([{...a,after:['B']},{...b,after:['A']}]),/循环/);
  assert.throws(()=>commandGraph([a,{...b,command:'echo {{A}}'}]),/直接依赖/);
  assert.throws(()=>commandGraph([a]),/2–8/);
});

test('command plans serialize opaque writers but retain independent calculation slots',async()=>{
  const {commandPlanTool}=await import('../../src/chat/command-plan.ts');
  const tool=commandPlanTool('powershell',()=>()=>true);
  let count=0,peak=0;
  const ctx={async executeTool(_name:string,{command}:{command:string}){
    peak=Math.max(peak,++count);
    await delay(14);
    --count;
    return {toolCall:{id:command},result:{content:[{type:'text',text:'4'}]}};
  }};
  const plan=(commands:string[])=>tool.execute('plan',{nodes:commands.map((command,i)=>({id:'n'+i,command}))},undefined,undefined,ctx as never);
  await Promise.all([plan(['Set-Content a.txt A','Add-Content .\\a.txt B']),plan(['node task.js','Set-Content $name C'])]);
  assert.equal(peak,1);
  await plan(['2+2','3+1','5-1']);
  assert.equal(peak,3);
});

test('a reopened SQLite checkpoint dispatches only the unfinished dependency, with no raw command history',async()=>{
  const {commandPlanTool}=await import('../../src/chat/command-plan.ts');
  const {openChatStore}=await import('../../src/chat/store.ts');
  const {mkdtempSync}=await import('node:fs');
  const {join}=await import('node:path');
  const root=mkdtempSync(join(tmpRoot,'plan-resume-'));
  let store=openChatStore(root);
  const trace:string[]=[];
  const execute=async(first:boolean)=>{
    let active=true;
    const tool=commandPlanTool('powershell',()=>()=>active,()=>({
      previous:store.getState<any>('point')??undefined,
      save:p=>{store.setState('point',p);if(first && p.steps[0]?.state==='succeeded')active=false;}
    }));
    const nodes=[{id:'A',command:'20+1'},{id:'B',after:['A'],command:'{{A}}+21'}];
    return tool.execute('plan',{nodes},undefined,undefined,{async executeTool(_:string,{command}:{command:string}){
      trace.push(command);
      return {toolCall:{id:'op'+trace.length},result:{content:[{type:'text',text:trace.length===1?'21':'42'}]}};
    }} as never);
  };
  try{
    await execute(true);
    assert.deepEqual(trace,['20+1']);
    store.db.close();
    store=openChatStore(root);
    assert.ok(!JSON.stringify(store.getState('point')).includes('20+1'));
    const out=await execute(false);
    assert.deepEqual(trace,['20+1','21+21']);
    assert.equal((out.details as any).settled,true);
  }finally{store.db.close();}
});
test('resubmitting a checkpointed plan restores completed parents but never replays uncertain commands',async()=>{
  const {commandPlanTool}=await import('../../src/chat/command-plan.ts');
  let state:any;
  const calls:string[]=[];
  const run=async(resume:boolean,cmd='2+2')=>{
    const tool=commandPlanTool('powershell',()=>()=>true,()=>({
      previous:resume?structuredClone(state):undefined, save:(s:unknown)=>{state=structuredClone(s);}
    }));
    const plan={nodes:[{id:'A',command:cmd},{id:'B',command:'{{A}}+1',after:['A']}]};
    return tool.execute('plan',plan,undefined,undefined,{async executeTool(_:string,{command}:{command:string}){
      calls.push(command);
      if(calls.length===2)throw Error('disconnected');
      return {toolCall:{id:'id'+calls.length},result:{content:[{type:'text',text:'4'}]}};
    }} as never);
  };
  await run(false);
  assert.ok(state);
  assert.ok(!JSON.stringify(state).includes('2+2'));
  const resumed=await run(true);
  assert.deepEqual(calls,['2+2','4+1']);
  assert.equal((resumed.details as any).settled,false);
  assert.equal((resumed.details as any).receipts[0].replayed,true);
  assert.equal((resumed.details as any).receipts[1].uncertain,true);
  await run(true,'3+1');
  assert.deepEqual(calls.slice(2),['3+1','4+1']);
});
