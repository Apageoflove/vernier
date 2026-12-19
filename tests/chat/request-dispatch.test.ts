/** The last dispatch boundary observes raw provider identities and rejects unapproved calls before invoking Pi. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { requestDispatch } from '../../src/chat/request-dispatch.ts';

const grant = { id:'fixture',scope:'t1',until:Date.now()+60_000,requests:3,tokens:3300,microUSD:330,
  main:{requests:1,tokens:1100,microUSD:110},models:['local/first'],
  terms:[{ provider:'local',id:'first',served:'actual',nanoUSDPerToken:100 }] };
const model = { id:'first',provider:'local',contextWindow:1000,maxTokens:100 };

test('only refused dispatches notify the host, without arguments, extra debits or altered errors',async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const approval = {...grant,requests:1,continuationModel:'local/first'};
  const refused:unknown[][] = [];
  const dispatch = requestDispatch(db,approval,(...args:unknown[])=>{
    refused.push(args);
    throw new Error('observer failed');
  });
  const intent = {kind:'continuation' as const,from:'local/first'};
  const other = {...model,id:'unapproved'};
  let sent = 0;
  const send = () => {
    sent++;
    return {result:async()=>({responseModel:'actual',stopReason:'stop',
      usage:{totalTokens:23,input:20,output:3,cacheRead:0,cacheWrite:0}})};
  };
  assert.equal(dispatch.available('t1',other,intent),false);
  assert.equal(dispatch.available('wrong',model,intent),false);
  assert.equal(dispatch.available('t1',model,intent),true);
  assert.deepEqual(refused,[]);
  await assert.rejects(dispatch.call('t1','main',other,send),/未取得有效授权/);
  assert.deepEqual(refused,[[]]);
  assert.equal(sent,0);
  await dispatch.call('t1','main',model,send);
  assert.equal(dispatch.available('t1',model,intent),false);
  assert.deepEqual(refused,[[]]);
  await assert.rejects(dispatch.call('t1','main',model,send),/共享限额/);
  assert.deepEqual(refused,[[],[]]);
  assert.equal(sent,1);
  const {held,spent,frozen} = requestDispatch(db,approval).balance();
  assert.deepEqual({...spent},{requests:1,tokens:23,microUSD:3});
  assert.equal(held.requests,0);
  assert.equal(frozen,false);
});

test('a provider failure freezes the reservation without reporting a pre-send refusal',async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let refused = 0;
  const dispatch = requestDispatch(db,grant,()=>{refused++;});
  const offline = new Error('offline');
  const call = () => dispatch.call('t1','main',model,()=>{throw offline;});
  await assert.rejects(call(),error=>error===offline);
  assert.equal(refused,0);
  assert.equal(dispatch.balance().frozen,true);
  await assert.rejects(call(),/冻结/);
  assert.equal(refused,1);
  assert.equal(dispatch.balance().held.requests,1);
});

test('budget is not permission to resume or relay, and preflight never creates a debit',async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const next = {...model,id:'next'};
  const terms = [...grant.terms,{provider:'local',id:'next',served:'host/next',nanoUSDPerToken:100}];
  const paid = {...grant,models:['local/first','local/next'],terms};
  const plain = requestDispatch(db,paid);
  const continuation = {kind:'continuation' as const,from:'local/first'};
  const relay = {kind:'relay' as const,from:'local/first',served:'host/next',nanoUSDPerToken:100};
  const send = () => ({result:async()=>({responseModel:'host/next',stopReason:'stop',
    usage:{totalTokens:10,input:8,output:2,cacheRead:0,cacheWrite:0}})});
  assert.equal(plain.available('t1',model,continuation),false);
  assert.equal(plain.available('t1',next,relay),false);
  await assert.rejects(plain.call('t1','main',next,send,relay),/授权/);
  const permit = {...paid,id:'allowed',continuationModel:'local/first',relay:{from:'local/first',to:'local/next'}};
  const allowed = requestDispatch(db,permit);
  assert.equal(allowed.available('t1',model,continuation),true);
  assert.equal(allowed.available('t1',next,continuation),false);
  assert.equal(allowed.available('other',next,relay),false);
  assert.equal(allowed.available('t1',next,{...relay,served:'host/other'}),false);
  assert.equal(allowed.available('t1',next,{...relay,nanoUSDPerToken:101}),false);
  assert.equal(allowed.available('t1',next,{...relay,nanoUSDPerToken:NaN}),false);
  assert.equal(allowed.available('t1',next,{...relay,from:'local/next'}),false);
  assert.equal(allowed.available('t1',next,relay),true);
  assert.equal(allowed.balance().held.requests,0);
  assert.equal(allowed.balance().spent.requests,0);
  await assert.rejects(allowed.call('t1','child',next,send,relay),/授权/);
  await assert.rejects(allowed.call('t1','main',next,send,{...relay,nanoUSDPerToken:101}),/授权/);
  await assert.rejects(allowed.call('t1','review',model,send,continuation),/授权/);
  await allowed.call('t1','main',next,send,relay);
  assert.equal(allowed.balance().spent.requests,1);
  assert.throws(()=>requestDispatch(db,{...permit,relay:undefined}),/变更/);
  assert.throws(()=>requestDispatch(db,{...permit,continuationModel:'local/next'}),/变更/);
  assert.throws(()=>requestDispatch(db,{...permit,terms:[{...terms[0]!,nanoUSDPerToken:500},terms[1]!]}),/变更/);
  assert.equal(requestDispatch(db,permit).balance().spent.requests,1);
  await allowed.call('t1','main',model,send);
  assert.equal(allowed.balance().frozen,true);
  assert.equal(allowed.available('t1',next,relay),false);
});

test('tool follow-ups, child processes and retries are all debited at the final stream boundary',async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const dispatch = requestDispatch(db,grant);
  let calls=0;
  const send = async () => {
    calls++;
    return { result:async()=>({ responseModel:'actual',usage:{ totalTokens:23,input:20,output:3,cacheRead:0,cacheWrite:0 },stopReason:'stop' }) };
  };
  await assert.rejects(dispatch.call('other','main',model,send),/授权/);
  await assert.rejects(dispatch.call('t1','main',{ ...model,provider:'other' },send),/授权/);
  assert.equal(calls,0);
  await dispatch.call('t1','child',model,send);
  await dispatch.call('t1','review',model,send);
  await assert.rejects(dispatch.call('t1','child',model,send),/限额/);
  await dispatch.call('t1','main',model,send);
  await assert.rejects(dispatch.call('t1','main',model,send),/限额/);
  assert.deepEqual({...dispatch.balance().spent},{ requests:3,tokens:69,microUSD:9 });
  assert.equal(calls,3);
});

test('aborted streams, service mismatches and incomplete usage freeze all remaining requests',async t => {
  for (const issue of ['aborted','missing','identity','throw']) {
    const db = new DatabaseSync(':memory:');
    t.after(()=>db.close());
    const dispatch = requestDispatch(db,grant);
    const call = () => dispatch.call('t1','main',model,async () => {
      if (issue === 'throw') throw new Error('offline');
      return { result:async()=>({ responseModel:issue==='identity'?'different':'actual',
        usage:issue==='missing'?undefined:{ totalTokens:1,input:1,output:0,cacheRead:0,cacheWrite:0 },
        stopReason:issue==='aborted'?'aborted':'stop' }) };
    });
    if (issue==='throw') await assert.rejects(call(),/offline/);
    else await call();
    await assert.rejects(call(),/冻结/);
    assert.equal(dispatch.balance().held.tokens,1100);
  }
});
