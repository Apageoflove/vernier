import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { requestDispatch } from '../../src/chat/request-dispatch.ts';

function setup(until=Date.now()+60000) {
  const db=new DatabaseSync(':memory:');
  const model={id:'a',provider:'local',contextWindow:90,maxTokens:10};
  const d=requestDispatch(db,{id:'test',scope:'unit',until,unknownCost:'ceiling',requests:100,tokens:10000,microUSD:0,
    models:['local/a'],main:{requests:0,tokens:0,microUSD:0},terms:[{...model,served:'a',nanoUSDPerToken:0}]});
  return {d,db,model};
}
const receipt={stopReason:'stop',responseModel:'a',usage:{totalTokens:15,input:10,output:5,cacheRead:0,cacheWrite:0}};
test('100 interrupted streams close before late receipts, without double credit',async t=>{
  const {db,d,model}=setup();
  t.after(()=>db.close());
  const slots=Array.from({length:100},()=>({c:new AbortController(),p:Promise.withResolvers<typeof receipt>()}));
  await Promise.all(slots.map(({c,p})=>d.call('unit','child',model,()=>({result:()=>p.promise}),undefined,c.signal)));
  for(const {c} of slots)c.abort();
  assert.equal(d.accounting().active.requests,0);
  assert.equal(d.accounting().uncertain.tokens,10000);
  slots.forEach(({p},i)=>i%2?p.resolve(receipt):p.reject(Error('disconnect')));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(d.accounting().actual.tokens,750);
  assert.equal(d.accounting().debited.tokens,5750);
});
test('pre-abort spends nothing, unresolved send expires, malformed result closes',async t=>{
  const {db,d,model}=setup(Date.now()+120);
  t.after(()=>db.close());
  await assert.rejects(d.call('unit','main',model,()=>{throw Error('sent');},undefined,AbortSignal.abort()),/abort/i);
  assert.equal(d.accounting().debited.tokens,0);
  void d.call('unit','main',model,()=>new Promise<never>(()=>{}));
  await d.call('unit','main',model,()=>({result:async()=>null as never}));
  await new Promise(resolve=>setTimeout(resolve,170));
  assert.equal(d.accounting().active.requests,0);
  assert.equal(d.accounting().uncertain.tokens,200);
});
