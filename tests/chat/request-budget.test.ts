import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRequestLedger } from '../../src/chat/request-ledger.ts';
import { requestDispatch } from '../../src/chat/request-dispatch.ts';

const grant={id:'operator',scope:'task',models:['local/model'],until:Date.now()+100000,
  requests:2500,tokens:300000,microUSD:500000,main:{requests:0,tokens:0,microUSD:0},unknownCost:'ceiling' as const};
const hold={stage:'main' as const,scope:'task',model:'local/model',tokens:4096,microUSD:800};
const done={model:hold.model,tokens:90,microUSD:50};
test('repeated peaks are audit history, not spend, including the original 297465 regression',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const book=createRequestLedger(db,grant);
  const key=book.reserve({...hold,tokens:297465});
  book.settle(key,{...done,tokens:68944});
  book.settle(book.reserve({...hold,tokens:2837}),null);
  assert.equal(book.accounting().remaining,300000-71781);
  for(let i=0;i<2000;i++)book.settle(book.reserve(hold),done);
  assert.equal(book.accounting().active.requests,0);
  assert.equal(book.accounting().actual.tokens,248944);
  assert.equal(book.accounting().uncertain.tokens,2837);
  assert.ok(book.accounting().historical>8000000);
  assert.equal(book.balance().frozen,false);
  assert.throws(()=>book.reserve({...hold,tokens:48220}),/限额/);
});
test('interrupted calls close conservatively and can only reconcile once',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let at=50;
  const book=createRequestLedger(db,grant,()=>at);
  const a=book.reserve(hold);at=100;const b=book.reserve(hold);
  assert.equal(book.recover(75),1);assert.equal(book.recover(75),0);
  assert.equal(book.accounting().active.requests,1);assert.equal(book.accounting().uncertain.tokens,4096);
  assert.equal(book.settle(a,null),'duplicate');
  assert.equal(book.settle(a,done),'settled');assert.equal(book.settle(a,done),'duplicate');
  assert.throws(()=>book.settle(a,null),/冲突/);
  book.settle(b,null);assert.equal(book.accounting().debited.tokens,4186);
  assert.throws(()=>createRequestLedger(db,{...grant,unknownCost:undefined}),/变更/);
  assert.equal(book.settle(b,{...done,model:'unverified'}),'frozen');
  assert.equal(book.balance().frozen,true);
});
test('opt-in dispatch settles cancellation, dropped transport, abort usage and success',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const model={provider:'local',id:'model',contextWindow:5000,maxTokens:256};
 const dispatch=requestDispatch(db,{...grant,terms:[{...model,served:'verified',nanoUSDPerToken:10}]});
 await assert.rejects(dispatch.call('task','main',model,()=>{throw Error('network')}),/network/);
 await dispatch.call('task','main',model,()=>({result:async()=>{throw Error('cancelled')}}));
 for(const stopReason of ['aborted','stop'])await dispatch.call('task','review',model,()=>({result:async()=>({responseModel:'verified',stopReason,usage:{input:50,output:5,totalTokens:55,cacheRead:0,cacheWrite:0}})}));
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(dispatch.accounting().actual.tokens,110);
 assert.equal(dispatch.accounting().uncertain.tokens,10512);
 assert.equal(dispatch.accounting().active.tokens,0);
 assert.equal(dispatch.balance().frozen,false);
});
