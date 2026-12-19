/** Exercise host-only request limits and redacted reasoning evidence without live services. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { endpointGate, hostGrant, wireEvidence } from '../../src/chat/host-boundary.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import { createEventBus } from '../../src/chat/events.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelInfo } from '../../src/chat/types.ts';

const info: ModelInfo = { id:'fixture/one', providerId:'fixture', label:'local', source:'magpie', api:'openai-completions',
  reasoning:true, toolCall:true, vision:false, contextWindow:128000, maxOutputTokens:1000, pricing:null, supportedReasoningLevels:['high','max'] };

test('operator offline gate rejects real routes including loopback gateways before any dispatch', () => {
  for (const lane of ['main','child','writer','review','route','optimize','automation','plugin','diagnose'] as const) {
    assert.throws(()=>endpointGate({TRUTINA_OFFLINE:'1'})(lane),/离线/);
    assert.doesNotThrow(()=>endpointGate({})(lane));
  }
  assert.throws(()=>endpointGate({TRUTINA_OFFLINE:'maybe'})('main'));
  assert.throws(()=>endpointGate({HARNESS_TRUTINA_OFFLINE:'1',TRUTINA_OFFLINE:'0'})('plugin'),/离线/);
});

test('desktop grant cannot be forged by a request or inherited by a different owner', () => {
  assert.deepEqual(hostGrant({}),{});
  assert.throws(()=>hostGrant({TRUTINA_HOST_GRANT:'{}'}));
  const grant={id:'batch',scope:'turn1',until:Date.now()+100000,requests:3,tokens:50,microUSD:20,
    main:{requests:1,tokens:10,microUSD:1},models:['magpie/fixture/one'],continuationModel:'magpie/fixture/one',
    terms:[{provider:'magpie',id:'fixture/one',served:'fixture/one',nanoUSDPerToken:10}]};
  const cfg=hostGrant({TRUTINA_HOST_GRANT:JSON.stringify(grant)});
  assert.equal(cfg.requestGrant?.scope,'turn1');
  const reserve={turnId:'turn1',modelId:'fixture/one',conversationId:'c',access:'edit' as const,attempt:1,
    revision:1,inputDigest:'abc',spentTokens:2,maxOutputTokens:4,remainingTokens:12,reason:'length' as const};
  assert.equal(cfg.reserveContinuation?.({...reserve,turnId:'other'}),false);
  assert.equal(cfg.reserveContinuation?.({...reserve,attempt:3}),false);
  assert.equal(cfg.reserveContinuation?.({...reserve,modelId:'fixture/two'}),false);
  assert.equal(cfg.reserveContinuation?.(reserve),true);
  assert.equal(cfg.reserveContinuation?.(reserve),false);
});

test('offline catalog blocks discovery, diagnostics and registration before transport',async t=>{
  let calls=0;
  const catalog=createModelCatalog({runtime:mkdtempSync(join(tmpRoot,'blocked-')),bus:createEventBus(),
    gate:endpointGate({TRUTINA_OFFLINE:'1'}),fetcher:async()=>{calls++;return Response.json({data:[]});}});
  t.after(()=>catalog.stop());
  await catalog.refresh().catch(()=>null);
  assert.equal(calls,0);
  await assert.rejects(catalog.register({},'fixture/one'),/离线/);
});

test('all three serialized formats report only observed fields, never an inferred acknowledgment', () => {
  for (const [api,body] of [['openai-completions',{reasoning_effort:'max'}],['openai-responses',{reasoning:{effort:'max'}}],
    ['anthropic-messages',{output_config:{effort:'max'}}]] as const) {
    const e=wireEvidence({...info,api},'max',{...body,apiKey:'secret',messages:['secret']});
    assert.deepEqual([e.requested,e.resolved,e.wire,e.confirmed],['max','max','max',null]);
    assert.ok(!JSON.stringify(e).includes('secret'));
  }
  assert.equal(wireEvidence(info,'ultra',{reasoning_effort:'high'}).resolved,'high');
  assert.equal(wireEvidence(info,'max',{reasoning_effort:'bogus-secret'}).wire,null);
  assert.equal(wireEvidence(info,'max',{}, {reasoning_tokens:333}).confirmed,null);
  assert.equal(wireEvidence(info,'max',{}, {model:'wrong',reasoning_effort:'max'}).confirmed,null);
  assert.equal(wireEvidence(info,'max',{reasoning_effort:'max'}, {model:info.id,reasoning_effort:'max'}).confirmed,'max');
});
