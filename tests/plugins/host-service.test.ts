/** Isolated plugin service tests. No external HTTP client or shell is involved. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { createPluginService } from '../../src/plugins/host-service.ts';
import type { Job } from '../../src/plugins/job-coordinator.ts';

const scope={project:'one',conversationId:'c'};
const config={id:'cad',plugin:'sculta' as const,enabled:true,rate:0,limit:0};
const movie={...config,id:'cut',plugin:'orchestral' as const,rate:1,limit:3,modelId:'local/fixture',endpoint:'https://fixture.invalid/jobs'};
const proposal={profile:'cad',requestId:'a',input:{code:'box'}};
const media={profile:'cut',requestId:'b',input:{shots:[{id:'a',seconds:3,prompt:'fixture'}]}};

test('review is separate from proposal, only authorized artifacts are exposed, cancellation is final',async t=>{
  const events:unknown[]=[];
  let count=0;
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const svc=createPluginService({db,dir:mkdtempSync('F:/harness/tmp/hostlib-'),emit:j=>events.push(j),gate:()=>{throw Error('离线');},offline:true,
    run:async({job,library,progress,signal})=>{
      count++;
      if(job.requestId==='later') await new Promise<void>(r=>{if(signal.aborted)r();else signal.addEventListener('abort',()=>r(),{once:true});});
      signal.throwIfAborted();
      progress('preview',1,1);
      return [library.publish(job,'png',Buffer.from('local')).id];
    }});
  const act=(name:string,body:Record<string,unknown>={})=>svc.action(scope,name,body);
  assert.deepEqual((await act('state') as {profiles:unknown[]}).profiles,[]);
  await act('configure',{config,revision:0});
  await act('configure',{config:movie,revision:0});
  const j=await act('propose',{proposal}) as Job;
  const a={id:j.id,revision:j.revision,amount:0};
  assert.equal(count,0);
  await assert.rejects(svc.action({...scope,conversationId:'outside'},'approve',a));
  await act('approve',a);
  await svc.drain();
  await assert.rejects(act('approve',a));
  const done=svc.queue.get(scope,j.id);
  assert.equal(done.state,'succeeded');assert.equal(count,1);
  assert.equal(svc.read(scope,done.artifacts[0]).data.toString(),'local');
  assert.throws(()=>svc.read({...scope,conversationId:'other'},done.artifacts[0]));
  assert.ok(!JSON.stringify(events).includes('box'));
  const remote=await act('propose',{proposal:media}) as Job;
  await assert.rejects(act('approve',{id:remote.id,revision:remote.revision,amount:3,key:'secret'}),/离线/);
  assert.equal(svc.queue.get(scope,remote.id).state,'awaiting_approval');
  const later=await act('propose',{proposal:{...proposal,requestId:'later'}}) as Job;
  await act('approve',{id:later.id,revision:later.revision,amount:0});
  await act('cancel',{id:later.id,revision:svc.queue.get(scope,later.id).revision});
  await svc.close();
  assert.equal(svc.queue.get(scope,later.id).state,'cancelled');
});

test('an ambiguous charge stays reserved until a scoped vendor receipt is checked and cannot replay',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let starts=0;
  const s=createPluginService({db,dir:mkdtempSync('F:/harness/tmp/hostlib-'),emit:()=>{},offline:false,gate:()=>{},
    run:async()=>{starts++;throw Error('reconciliation_required');},
    settle:async()=>2,authorize:()=>{}});
  s.queue.configure(scope,movie,0);
  const j=s.queue.propose(scope,media);
  await s.action(scope,'approve',{id:j.id,revision:j.revision,key:'secret',amount:3});
  await s.drain();
  const {state,revision}=s.queue.get(scope,j.id);
  assert.equal(state,'reconciliation_required');
  await assert.rejects(s.action(scope,'reconcile',{id:j.id,revision:1,key:'secret'}));
  await s.action(scope,'reconcile',{id:j.id,revision,key:'secret'});
  assert.equal(s.queue.get(scope,j.id).spent,2);
  await assert.rejects(s.action(scope,'approve',{id:j.id,revision:revision+1,key:'secret',amount:3}));
  assert.equal(starts,1);
});

/** Distinguish validation errors from lost replies, including when the host is restarted. */
test('only an actual submission requires an invoice, and settlement releases verified media once',async t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  let attempt=0, reads=0;
  const s=createPluginService({db,dir:mkdtempSync('F:/harness/tmp/hostlib-'),emit:()=>{},offline:false,gate:()=>{},
    trackSubmission:true,authorize:()=>{},
    run:async({beforeSubmit,job,library})=>{
      if(!attempt++)throw Error('untrusted_tool');
      beforeSubmit();
      return [library.publish(job,'mp4',Buffer.from('local preview')).id];
    },
    settle:async()=>{if(++reads===1)throw Error('invoice_pending');return 2;}});
  s.queue.configure(scope,movie,0);
  const item=s.queue.propose(scope,media);
  const approve=async(j:Job)=>{
    await s.action(scope,'approve',{id:j.id,revision:j.revision,key:'fixture',amount:j.cost});
    await s.drain();
    return s.queue.get(scope,j.id);
  };
  const invalid=await approve(item);
  assert.equal(invalid.state,'failed');
  assert.equal(invalid.spent,0);
  assert.equal(reads,0);
  const held=await approve(invalid);
  assert.equal(held.state,'reconciliation_required');
  assert.equal(held.spent,null);
  assert.equal(held.artifacts.length,1);
  assert.throws(()=>s.read(scope,held.artifacts[0]));
  const body={id:held.id,revision:held.revision,key:'fixture'};
  await s.action(scope,'reconcile',body);
  assert.equal(s.queue.get(scope,held.id).spent,2);
  assert.equal(s.read(scope,held.artifacts[0]).data.toString(),'local preview');
  await assert.rejects(s.action(scope,'reconcile',body));
  assert.equal(attempt,2);
  assert.equal(reads,2);
  const extra=s.queue.propose(scope,{...media,requestId:'extra',input:{shots:[{prompt:'x',id:'a',seconds:1}]}});
  s.queue.approve(scope,extra.id,extra.revision,1,true);
  const reopened=createPluginService({db,dir:mkdtempSync('F:/harness/tmp/hostlib-'),emit:()=>{},offline:true,
    gate:()=>{throw Error('offline');},run:async()=>{throw Error('unexpected execution');}});
  assert.equal(reopened.queue.get(scope,extra.id).spent,0);
  assert.equal(reopened.queue.get(scope,extra.id).state,'interrupted');
});
