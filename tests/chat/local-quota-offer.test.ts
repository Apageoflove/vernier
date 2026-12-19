/** Exercise model-specific quotas at the real dispatch boundary with in-memory accounting and local streams. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { requestDispatch } from '../../src/chat/request-dispatch.ts';

const first = { provider:'local',id:'first',contextWindow:1000,maxTokens:100 };
const next = { ...first,id:'next' };
const source = { provider:'local',id:'first',served:'host/first',nanoUSDPerToken:100 };
const successor = { provider:'local',id:'next',served:'host/next',nanoUSDPerToken:200 };
const scope = 'offline-turn';
const continuation = { kind:'continuation' as const,from:'local/first' };
const relay = { kind:'relay' as const,from:'local/first',served:'host/next',nanoUSDPerToken:200 };

/** Make one locally verifiable receipt costing 3 or 5 microUSD depending on the approved rate. */
function receipt(served:string) {
  return { responseModel:served,stopReason:'stop',usage:{totalTokens:23,input:20,output:3,cacheRead:0,cacheWrite:0} };
}

/** Leave spare global and protected-main budget so neither can explain a per-model refusal. */
function fixture(t:TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const grant = {
    id:'local-offer',scope,until:Date.now()+60_000,requests:5,tokens:5500,microUSD:1100,
    main:{requests:1,tokens:1100,microUSD:220},models:['local/first','local/next'],
    terms:[{...source,maxRequests:1},{...successor,maxRequests:1}],
    continuationModel:'local/first',relay:{from:'local/first',to:'local/next'},
  };
  const sent:string[] = [];
  /** Record only actual transport calls, leaving reservation and settlement to requestDispatch. */
  function send(served:string) {
    return () => {
      sent.push(served);
      const result = Promise.resolve(receipt(served));
      return {result:()=>result};
    };
  }
  return {db,grant,sent,sendFirst:send(source.served),sendNext:send(successor.served)};
}

/** Distinguish an actionable local refusal from a provider error or the shared hard stop. */
function insufficient(error:unknown) {
  return error instanceof Error && error.message.includes('insufficient_quota');
}

test('a settled source is exhausted locally but an exactly authorized relay can settle once',async t=>{
  const {db,grant,sent,sendFirst,sendNext} = fixture(t);
  const dispatch = requestDispatch(db,grant);
  assert.equal(dispatch.available(scope,first,continuation),true);
  await dispatch.call(scope,'main',first,sendFirst);
  assert.deepEqual({...dispatch.balance().spent},{requests:1,tokens:23,microUSD:3});
  await assert.rejects(dispatch.call(scope,'main',first,sendFirst),insufficient);
  assert.equal(dispatch.available(scope,first,continuation),false);
  assert.equal(dispatch.balance().frozen,false);
  assert.equal(dispatch.balance().held.requests,0);
  assert.deepEqual(sent,['host/first']);

  for (const invalid of [{...relay,from:'local/next'},{...relay,served:'other'},{...relay,nanoUSDPerToken:201}]) {
    assert.equal(dispatch.available(scope,next,invalid),false);
    await assert.rejects(dispatch.call(scope,'main',next,sendNext,invalid),/授权/);
  }
  assert.equal(dispatch.available(scope,next,relay),true);
  await dispatch.call(scope,'main',next,sendNext,relay);
  assert.equal(dispatch.available(scope,next,relay),false);
  await assert.rejects(dispatch.call(scope,'main',next,sendNext,relay),insufficient);
  assert.deepEqual(sent,['host/first','host/next']);
  assert.deepEqual({...dispatch.balance().spent},{requests:2,tokens:46,microUSD:8});
  assert.equal(dispatch.balance().held.requests,0);
  assert.equal(dispatch.balance().frozen,false);
});

test('an unsettled child reservation blocks review across dispatchers before any receipt arrives',async t=>{
  const {db,grant,sent,sendFirst,sendNext} = fixture(t);
  const pending = Promise.withResolvers<ReturnType<typeof receipt>>();
  const original = requestDispatch(db,grant);
  await original.call(scope,'child',first,()=>({result:()=>pending.promise}));
  const reopened = requestDispatch(db,grant);
  try {
    assert.deepEqual({...reopened.balance().held},{requests:1,tokens:1100,microUSD:110});
    assert.equal(reopened.balance().spent.requests,0);
    assert.equal(reopened.available(scope,next,relay),false);
    await assert.rejects(reopened.call(scope,'main',next,sendNext,relay),/未核账/);
    await assert.rejects(reopened.call(scope,'review',first,sendFirst),insufficient);
    assert.equal(reopened.available(scope,first,continuation),false);
    assert.equal(reopened.childAvailable(scope,first,source.served,100),false);
    assert.deepEqual(sent,[]);
  } finally {
    // Drain the real sidecar settlement before the in-memory database is closed, even on a red run.
    pending.resolve(receipt(source.served));
    await pending.promise;
  }
  assert.equal(reopened.balance().held.requests,0);
  assert.equal(reopened.balance().spent.requests,1);
  assert.equal(reopened.available(scope,first,continuation),false);
  assert.equal(reopened.available(scope,next,relay),true);
});

test('child and review consume the same two slots as main, including after reopening',async t=>{
  const {db,grant,sent,sendFirst} = fixture(t);
  grant.terms[0]!.maxRequests = 2;
  await requestDispatch(db,grant).call(scope,'child',first,sendFirst);
  const review = requestDispatch(db,grant);
  assert.equal(review.childAvailable(scope,first,source.served,100),true);
  await review.call(scope,'review',first,sendFirst);
  const main = requestDispatch(db,grant);
  assert.deepEqual({...main.balance().spent},{requests:2,tokens:46,microUSD:6});
  assert.equal(main.available(scope,first,continuation),false);
  assert.equal(main.childAvailable(scope,first,source.served,100),false);
  await assert.rejects(main.call(scope,'main',first,sendFirst,continuation),insufficient);
  await assert.rejects(main.call(scope,'child',first,sendFirst),insufficient);
  assert.deepEqual(sent,['host/first','host/first']);
  assert.equal(main.available(scope,next,relay),true);
});

test('the same model id at a distinct authorized provider has its own count',async t=>{
  const {db,grant,sent,sendFirst,sendNext} = fixture(t);
  const other = {...first,provider:'alternate'};
  grant.models[1] = grant.relay.to = 'alternate/first';
  grant.terms[1] = {...successor,provider:'alternate',id:'first',maxRequests:1};
  const dispatch = requestDispatch(db,grant);
  await dispatch.call(scope,'main',first,sendFirst);
  assert.equal(dispatch.available(scope,other,relay),true);
  await dispatch.call(scope,'main',other,sendNext,relay);
  assert.deepEqual({...dispatch.balance().spent},{requests:2,tokens:46,microUSD:8});
  assert.deepEqual(sent,['host/first','host/next']);
  assert.equal(dispatch.available(scope,other,relay),false);
});

test('an error receipt freezes even a separately authorized successor with unused quota',async t=>{
  const {db,grant,sent,sendNext} = fixture(t);
  const dispatch = requestDispatch(db,grant);
  assert.equal(dispatch.available(scope,next,relay),true);
  await dispatch.call(scope,'main',first,()=>({
    result:async()=>({...receipt(source.served),stopReason:'error'}),
  }));
  const reopened = requestDispatch(db,grant);
  assert.equal(reopened.balance().frozen,true);
  assert.deepEqual({...reopened.balance().held},{requests:1,tokens:1100,microUSD:110});
  assert.equal(reopened.balance().spent.requests,0);
  assert.equal(reopened.available(scope,next,relay),false);
  assert.equal(reopened.childAvailable(scope,next,successor.served,200),false);
  await assert.rejects(reopened.call(scope,'main',next,sendNext,relay),/冻结/);
  await assert.rejects(reopened.call(scope,'child',next,sendNext),/冻结/);
  assert.deepEqual(sent,[]);
});

for (const invalid of [-1,1.5,6,Number.MAX_SAFE_INTEGER+1,NaN]) {
  test('construction rejects invalid maxRequests on an unused term: '+invalid,t=>{
    const {db,grant} = fixture(t);
    // Use a fresh id in an empty database so a fingerprint conflict cannot satisfy the assertion.
    grant.terms[1]!.maxRequests = invalid;
    assert.throws(()=>requestDispatch(db,grant),Error);
  });
}

test('an existing approval id cannot be reopened with a different, otherwise valid quota',t=>{
  const {db,grant} = fixture(t);
  requestDispatch(db,grant);
  const amended = structuredClone(grant);
  amended.terms[0]!.maxRequests = 2;
  assert.throws(()=>requestDispatch(db,amended),/变更/);
  assert.equal(requestDispatch(db,grant).available(scope,first,continuation),true);
});

test('zero denies the first send without charging or freezing a different authorized model',async t=>{
  const {db,grant,sent,sendFirst,sendNext} = fixture(t);
  grant.terms[0]!.maxRequests = 0;
  const dispatch = requestDispatch(db,grant);
  assert.equal(dispatch.available(scope,first,continuation),false);
  assert.equal(dispatch.childAvailable(scope,first,source.served,100),false);
  await assert.rejects(dispatch.call(scope,'main',first,sendFirst),insufficient);
  assert.equal(dispatch.balance().held.requests,0);
  assert.equal(dispatch.balance().spent.requests,0);
  assert.equal(dispatch.balance().frozen,false);
  assert.equal(dispatch.available(scope,next,relay),true);
  await dispatch.call(scope,'main',next,sendNext,relay);
  assert.deepEqual(sent,['host/next']);
  assert.deepEqual({...dispatch.balance().spent},{requests:1,tokens:23,microUSD:5});
});

for (const capped of [false,true]) {
  test((capped?'explicit per-model maxima':'legacy terms without maxRequests')+' respect the shared hard stop',async t=>{
    const {db,grant,sent,sendFirst,sendNext} = fixture(t);
    const terms = capped ? [{...source,maxRequests:2},{...successor,maxRequests:2}] : [source,successor];
    const dispatch = requestDispatch(db,{...grant,requests:2,terms});
    await dispatch.call(scope,'main',first,sendFirst);
    assert.equal(dispatch.available(scope,first,continuation),true);
    await dispatch.call(scope,'main',first,sendFirst,continuation);
    // The successor has never been sent, so its own ceiling cannot explain this refusal.
    assert.equal(dispatch.available(scope,next,relay),false);
    await assert.rejects(dispatch.call(scope,'main',next,sendNext,relay),/共享限额/);
    assert.deepEqual(sent,['host/first','host/first']);
    assert.deepEqual({...dispatch.balance().spent},{requests:2,tokens:46,microUSD:6});
    assert.equal(dispatch.balance().held.requests,0);
    assert.equal(dispatch.balance().frozen,false);
  });
}
