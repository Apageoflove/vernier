/** The last dispatch boundary observes raw provider identities and rejects unapproved calls before invoking Pi. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { capacity } from '../../src/chat/adaptive-capacity.ts';
import { requestDispatch } from '../../src/chat/request-dispatch.ts';

const grant = { id:'fixture',scope:'t1',until:Date.now()+60_000,requests:3,tokens:3300,microUSD:330,
  main:{requests:1,tokens:1100,microUSD:110},models:['local/first'],
  terms:[{ provider:'local',id:'first',served:'actual',nanoUSDPerToken:100 }] };
const model = { id:'first',provider:'local',contextWindow:1000,maxTokens:100 };

test('shared admission holds through the actual stream and rechecks authorization after waiting',async t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const gate=capacity(db,'org',{slots:1,perUser:1,perProject:1,mainSlots:1,waitMs:100,
    perMinute:{requests:5,tokens:6000,microUSD:700}});
  const a=requestDispatch(db,grant,undefined,{gate,user:'u',project:'p'});
  const pending=Promise.withResolvers<any>();
  let calls=0;
  const send=()=>{calls++;return {result:()=>pending.promise};};
  assert.equal(a.remaining('t1'),330);
  await a.call('t1','main',model,send);
  assert.equal(a.remaining('t1'),null);
  await assert.rejects(a.call('t1','main',model,send),/未派发/);
  assert.equal(calls,1);assert.equal(a.accounting().active.requests,1);
  const copy={...model};
  const next=a.call('t1','main',copy,send);
  copy.maxTokens=99;
  pending.resolve({responseModel:'actual',stopReason:'stop',usage:{input:12,output:8,cacheRead:0,cacheWrite:0,totalTokens:20}});
  await assert.rejects(next,/变更/);
  assert.equal(calls,1);assert.equal(a.remaining('t1'),328);
  assert.equal(a.remaining('other'),null);
  assert.equal(db.prepare('SELECT count(*) n FROM route_jobs_v1 WHERE finished IS NULL').get()!.n,0);
});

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

import { routeHealth } from '../../src/chat/adaptive-health.ts';
import type { DispatchHealth } from '../../src/chat/request-dispatch.ts';

function guarded() {
  const db=new DatabaseSync(':memory:');
  let group='shared';
  const gate=routeHealth(db,{tenant:'tenant',bind:route=>({quota:route,pool:route==='local/third'?'other':group,
    credential:'key',service:'edge'})});
  const terms=['first','second','third'].map(id=>({...grant.terms[0]!,id}));
  const contract={...grant,unknownCost:'ceiling' as const,models:terms.map(t=>'local/'+t.id),terms,
    relay:{from:'local/first',to:'local/third'}};
  const intent={kind:'relay' as const,from:'local/first',served:'actual',nanoUSDPerToken:100};
  const policy:DispatchHealth={gate,verify:({responseId,route})=>responseId==='request-1'?{
    route,responseId,proof:'trusted-proof',phase:'before-inference',microUSD:0,tokens:0,event:{kind:'quota',scope:'pool'}}:undefined};
  return {db,gate,policy,contract,intent,move:()=>{group='changed';}};
}
const blocked={result:async()=>({stopReason:'error',errorMessage:'HTTP 402',responseId:'request-1'})};

test('verified empty account skips siblings for main, child and review and can use the approved independent route',async t=>{
  const {db,gate,policy,contract,intent}=guarded();t.after(()=>db.close());
  const api=requestDispatch(db,contract,undefined,undefined,policy);
  await api.call('t1','main',model,()=>blocked);
  const sibling={...model,id:'second'},third={...model,id:'third'};
  assert.equal(gate.peek('local/second').state,'held');
  assert.equal(api.mainAvailable('t1',sibling,'actual',100),false);
  assert.equal(api.childAvailable('t1',sibling,'actual',100),false);
  for(const lane of ['main','child','review'] as const)
    await assert.rejects(api.call('t1',lane,sibling,()=>assert.fail('must not send')),/暂停/);
  assert.equal(api.accounting().debited.requests,1);
  assert.equal(api.available('t1',third,intent),true);
  await api.call('t1','main',third,()=>({result:async()=>({stopReason:'stop',responseModel:'actual',
    usage:{input:4,cacheRead:0,cacheWrite:0,output:5,totalTokens:9}})}),intent);
  assert.deepEqual(api.accounting().actual,{requests:2,tokens:9,microUSD:1});
});

test('text, mismatched proofs, late or positive usage cannot free funds or quarantine a whole pool',async t=>{
  for(const mode of ['text','mismatch','positive','replayed','aborted']){
    const {db,gate,policy,contract,intent}=guarded();t.after(()=>db.close());
    const check=policy.verify!;
    if(mode==='text')delete policy.verify;
    if(mode==='mismatch')policy.verify=input=>({...check(input)!,route:'local/other'});
    const api=requestDispatch(db,contract,undefined,undefined,policy);
    const abort=new AbortController();
    if(mode==='replayed'){
      await api.call('t1','main',model,()=>blocked);
      gate.reset('local/first','pool');
    }
    await api.call('t1','main',model,()=>({result:async()=>{
      if(mode==='aborted')abort.abort();
      return {...await blocked.result(),...(mode==='positive'?{usage:{input:4,cacheRead:0,cacheWrite:0,output:5,totalTokens:9}}:{})};
    }}),undefined,abort.signal);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(gate.peek('local/second').state,'ready',mode);
    assert.equal(api.remaining('t1'),null,mode);
    assert.equal(api.available('t1',{...model,id:'third'},intent),false,mode);
  }
});

test('waiting cannot change a quota pool or send after a parallel depletion',async t=>{
  const {db,gate,policy,contract,move}=guarded();t.after(()=>db.close());
  const api=requestDispatch(db,contract,undefined,undefined,policy);
  await assert.rejects(api.call('t1','main',model,()=>assert.fail(),undefined,undefined,
    ()=>gate.begin('local/second').finish({kind:'quota',scope:'pool'})),/暂停/);
  gate.reset('local/second','pool');
  await assert.rejects(api.call('t1','main',model,()=>assert.fail(),undefined,undefined,move),/范围/);
  assert.throws(()=>requestDispatch(db,contract,undefined,undefined,policy),/变更/);
  assert.equal(api.accounting().debited.requests,0);
});

test('partial error with a valid token counter is not a zero-cost denial or permission to continue after reopening',async t=>{
  const {db,contract,policy,intent}=guarded();t.after(()=>db.close());
  const api=requestDispatch(db,contract,undefined,undefined,policy);
  await api.call('t1','main',model,()=>({result:async()=>({...await blocked.result(),responseModel:'actual',
    usage:{totalTokens:10,input:7,output:3,cacheRead:0,cacheWrite:0}})}));
  await new Promise(resolve=>setImmediate(resolve));
  const next=requestDispatch(db,contract,undefined,undefined,policy);
  assert.equal(next.remaining('t1'),null);
  assert.equal(next.accounting().uncertain.requests,1);
  const third={...model,id:'third'};
  assert.equal(next.available('t1',third,intent),false);
  assert.equal(next.mainAvailable('t1',third,'actual',100),false);
  await assert.rejects(next.call('t1','review',third,()=>assert.fail()),/核账/);
});
