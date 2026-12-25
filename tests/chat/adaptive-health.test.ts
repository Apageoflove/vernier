import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyModelError, retryAfterMs } from '../../src/chat/errors.ts';

test('auth outranks quota, billing vocabulary is not proof, HTTP and vendor codes are distinct',()=>{
  for (const message of ['403 billing quota exceeded','401 insufficient_quota','invalid api key 429']) {
    assert.equal(classifyModelError(message),'auth');
  }
  for (const message of ['缺少可用的请求额度','billing notice','usage 1008 tokens','no model id 2053']) {
    assert.equal(classifyModelError(message),'unknown');
  }
  for (const message of ['HTTP 402','429 insufficient_quota','429 credit_balance_exhausted',
    '429 project_spend_limit_exceeded','模型额度已用尽','{"base_resp":{"status_code":1008}}','status_code: 2053']) {
    assert.equal(classifyModelError(message),'quota',message);
  }
  assert.equal(classifyModelError('status_code: 1002'),'rate_limit');
  assert.equal(classifyModelError('429 too many requests'),'rate_limit');
});

test('Retry-After supports HTTP dates and never rounds below the stated deadline',()=>{
  const now=Date.UTC(2026,11,24);
  assert.equal(retryAfterMs('Retry-After: Thu, 24 Dec 2026 00:02:00 GMT',now),120000);
  assert.equal(retryAfterMs('Retry-After: Wed, 23 Dec 2026 00:00:00 GMT',now),0);
  assert.equal(retryAfterMs('retry-after: 0.0012'),2);
  assert.equal(retryAfterMs('retry-after: 0.1ms'),0);
  assert.equal(retryAfterMs('retry-after: 2 minutes'),120000);
  assert.equal(retryAfterMs('retry-after: -3'),null);
});

import { DatabaseSync } from 'node:sqlite';
import { routeHealth, type HealthBinding } from '../../src/chat/adaptive-health.ts';

const db=new DatabaseSync(':memory:');
let time=1000;
function bind(route:string):HealthBinding|undefined {
  if(!['a','b','c','d','alias'].includes(route))return;
  const remote=route==='c';
  return {quota:route==='alias'?'a':route,pool:remote?'independent':'shared-pool',
    credential:route==='d'?'another':remote?'remote':'secret-key',service:remote?'remote':'shared'};
}
const system=(tenant:string)=>routeHealth(db,{tenant,bind,clock:()=>time,jitter:()=>0,leaseMs:5000});

test('one model can run out without disabling its sibling, aliases share quota and only a trusted reset clears it',()=>{
  const h=system('one'),late=h.begin('a');
  h.begin('a').finish({kind:'quota',scope:'quota'});
  for(const id of ['a','alias'])assert.equal(system('one').peek(id).state,'held');
  for(const id of ['b','c'])assert.equal(h.peek(id).state,'ready');
  assert.equal(system('other').peek('a').state,'ready');
  assert.equal(h.peek('unknown').state,'unbound');
  time+=86400000;
  late.finish({kind:'success'});
  assert.throws(()=>h.begin('a'));
  h.reset('a','quota');
  assert.equal(h.peek('a').state,'ready');
});

test('account balance, credential, provider outage and model capacity have independent blast radii',()=>{
  const h=system('two');
  h.begin('a').finish({kind:'quota',scope:'pool'});
  for(const id of ['a','b','d'])assert.equal(h.peek(id).state,'held');
  assert.equal(h.peek('c').state,'ready');
  h.reset('b','pool');
  h.begin('a').finish({kind:'auth',scope:'credential'});
  assert.equal(h.peek('b').state,'held');
  assert.equal(h.peek('d').state,'ready');
  h.begin('d').finish({kind:'overloaded',scope:'service',retryMs:900000});
  assert.equal(h.peek('b').state,'held');
  assert.equal(h.peek('d').waitMs,900000);
  assert.equal(h.peek('c').state,'ready');
  assert.doesNotMatch(JSON.stringify(db.prepare('select * from route_health_v1').all()),/secret-key|shared-pool/);
});

test('one half-open probe across aliases and processes, cancellation and stale replies cannot erase state',()=>{
  const h=system('three'),next=system('three');
  const old=h.begin('a');
  h.begin('a').finish({kind:'rate_limit',scope:'pool',retryMs:10000});
  assert.equal(h.peek('a').waitMs,10000);
  time+=10000;
  const before=db.prepare('select total_changes() as n').get();
  assert.equal(h.peek('b').state,'probe');
  assert.deepEqual(db.prepare('select total_changes() as n').get(),before);
  const first=h.begin('b');
  assert.throws(()=>next.begin('a'));
  time+=5001;
  const second=next.begin('a');
  first.finish({kind:'success'});
  assert.equal(h.peek('b').state,'busy');
  second.finish({kind:'cancel'});
  const third=h.begin('b');
  third.finish({kind:'network',scope:'service'});
  assert.equal(h.peek('a').state,'cooling');
  time+=10000;
  h.begin('a').finish({kind:'success'});
  old.finish({kind:'quota',scope:'pool'});
  assert.equal(h.peek('a').state,'ready');
});

test('stale failures after credential reset cannot poison the new epoch, partial probes are atomic',()=>{
  const h=system('four'),stale=h.begin('a'),other=h.begin('d');
  h.reset('a','credential');
  stale.finish({kind:'auth',scope:'credential'});
  assert.equal(h.peek('b').state,'ready');
  other.finish({kind:'quota',scope:'quota',retryMs:5000});
  assert.throws(()=>h.begin('d'));
  time+=5000;
  h.begin('d').finish({kind:'success'});
  assert.equal(h.peek('d').state,'ready');
});

test('concurrent failures cannot shorten Retry-After or hide a stronger depletion signal',()=>{
  const h=system('five');
  const a=h.begin('a'),b=h.begin('a'),c=h.begin('a'),d=h.begin('a');
  a.finish({kind:'rate_limit',scope:'pool',retryMs:3000});
  b.finish({kind:'rate_limit',scope:'pool',retryMs:30000});
  assert.equal(h.peek('b').waitMs,30000);
  c.finish({kind:'quota',scope:'pool'});
  d.finish({kind:'network',scope:'pool'});
  assert.equal(h.peek('a').state,'held');
  h.reset('a','pool');
  const other=h.begin('a');
  h.begin('b').finish({kind:'quota',scope:'pool'});
  other.finish({kind:'quota',scope:'pool',retryMs:60000});
  assert.equal(h.peek('a').state,'held');
});
