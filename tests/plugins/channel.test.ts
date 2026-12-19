/** Simulate a single BYOK channel with explicit host approval, receipts and no network. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { singleChannel } from '../../src/plugins/channel.ts';
import type { Remote } from '../../src/plugins/host-service.ts';
const endpoint='https://media.example.org/channel';
const grant={endpoint,modelId:'local/mock',rate:5,limit:30,until:Date.now()+90000,project:'p',profile:'p1',conversationId:'c',jobId:'j'};
const remote={job:{id:'j',project:'p',conversationId:'c',profile:'p1',cost:10},config:{id:'p1',modelId:grant.modelId,endpoint,rate:5,limit:30},key:'temporary'} as Remote;
const submit={op:'submit' as const,modelId:grant.modelId,requestId:'q',jobId:'j',id:'x',seconds:2,prompt:'subject'};
test('host authority cannot be expanded by a renderer config, redirect, expired grant or forged invoice',async()=>{
  let calls=0;
  const channel=singleChannel(()=>grant,()=>{},async(url,init)=>{
    calls++;assert.equal(url,endpoint);assert.equal(init?.redirect,'error');
    const payload=JSON.parse(String(init?.body));
    assert.equal(payload.maxMicroUSD,10);assert.equal(payload.rate,5);
    assert.equal(JSON.stringify(payload).includes(remote.key),false);
    if(payload.op==='invoice')return Response.json({state:'settled',jobId:'j',microUSD:8});
    return Response.json({state:'accepted',taskId:'t'});
  });
  for(const patch of [{until:1},{rate:2},{endpoint:endpoint+'x'},{limit:0},{project:'b'},{jobId:'k'}])
    assert.throws(()=>singleChannel(()=>({...grant,...patch}),()=>{}).authorize(remote));
  assert.throws(()=>singleChannel(()=>grant,()=>{throw Error('offline');}).authorize(remote));
  assert.equal(calls,0);
  assert.equal((await channel.transport(remote)(submit,remote.key,new AbortController().signal)).state,'accepted');
  assert.equal(await channel.settle(remote),8);
  assert.equal(calls,2);
  await assert.rejects(singleChannel(()=>grant,()=>{},async()=>Response.json({state:'settled',jobId:'j',microUSD:11})).settle(remote));
  await assert.rejects(singleChannel(()=>grant,()=>{},async()=>Response.json({state:'settled',jobId:'k',microUSD:1})).settle(remote));
});
