import test from 'node:test';
import assert from 'node:assert/strict';
import { directId, directService, wireIdentity } from '../../src/chat/direct-route.ts';
import { relayOrder, relayDecision } from '../../src/chat/relay-policy.ts';
import type { ModelInfo } from '../../src/chat/types.ts';

const id='custom:office/tenant/reasoner:small';
const model={id,source:'custom',providerId:'office',label:'Private',api:'openai-completions',contextWindow:16000,
  contextWindowKnown:true,maxOutputTokens:2048,toolCall:true,vision:false,reasoning:false,pricing:null} as ModelInfo;
const order=['gateway/first',id];
const task={current:order[0]!,context:400,output:200,tools:true,image:false,critical:false,api:model.api};

test('direct wire identity preserves the complete nested upstream name and separates identical aliases',()=>{
  assert.deepEqual(wireIdentity(model),{provider:'custom-office',id:'tenant/reasoner:small'});
  assert.deepEqual(wireIdentity({...model,id:'custom:second/tenant/reasoner:small',providerId:'second'}),
    {provider:'custom-second',id:'tenant/reasoner:small'});
  assert.deepEqual(wireIdentity({...model,id:'gateway/wire',source:'magpie'}),{provider:'magpie',id:'gateway/wire'});
  assert.equal(directId(id),true);
  assert.deepEqual(relayOrder(JSON.stringify({version:1,order})),order);
  for(const bad of ['custom:/m','custom:bad-/m','custom:A/m','custom:ok/../m','custom:ok/%2f','custom:ok/a//b',
    'custom:ok/user secret','custom:ok/w?token','custom:ok/a#x','custom:ok/a/','custom:ok/'+ 'a'.repeat(201)]){
    assert.equal(directId(bad),false,bad);
    assert.throws(()=>relayOrder(JSON.stringify({version:1,order:[order[0],bad]})));
  }
});

test('bare served names are legal only on a certified direct route, existing gateway rules stay strict',()=>{
  assert.equal(directService('reasoner:small'),true);
  const resolve=(id:string)=>({id,served:'reasoner:small',api:model.api,context:16000,output:2048,tools:true,
    trusted:true,price:{prompt:0,completion:0}});
  assert.equal(relayDecision(order,task,resolve).action,'hold');
  assert.equal(relayDecision(order,task,k=>({...resolve(k),direct:true})).action,'offer');
  assert.equal(relayDecision([order[0]!,'gateway/other'],task,k=>({...resolve(k),direct:true})).action,'hold');
});

import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { createModelCatalog, maskKey } from '../../src/chat/models.ts';
import type { CustomProvider } from '../../src/chat/types.ts';

const local:CustomProvider={id:'office',name:'Private',template:'custom',baseUrl:'http://127.0.0.1:4100/v1',
  api:'openai-completions',apiKey:'opaque-test-credential',headers:{'X-Account':'opaque-private-header'},
  models:[{id:'tenant/reasoner:small',toolCall:true,contextWindow:16000,maxOutputTokens:2048}],enabled:true};
const runtime=()=>mkdtempSync(join(tmpRoot,'direct-'));
test('direct-only discovery never contacts a gateway and connection handles expire on key, proxy or endpoint changes',async t=>{
  let reads=0;
  const catalog=createModelCatalog({runtime:runtime(),bus:{emit(){}} as any,directOnly:true,
    fetcher:async()=>{reads++;throw Error('unexpected network');}});
  t.after(()=>catalog.stop());
  await catalog.saveProvider(local);
  await catalog.refresh();
  assert.equal(reads,0);
  const key=catalog.directKey!(id)!;
  assert.ok(key?.local);
  assert.doesNotMatch(JSON.stringify(key),/opaque|http|127\.0\.0\.1|X-Account/);
  assert.equal(catalog.get(id)?.pricing,null);
  await catalog.saveProvider({...local,apiKey:'other'});
  const rotated=catalog.directKey!(id)!;
  assert.equal(rotated.endpoint,key.endpoint);
  assert.notEqual(rotated.generation,key.generation);
  await catalog.tools.setProxy({mode:'none',url:'',magpie:false});
  assert.notEqual(catalog.directKey!(id)?.generation,rotated.generation);
  await catalog.saveProvider({...local,baseUrl:'https://provider.invalid/v1'});
  const remote=catalog.directKey!(id)!;
  assert.equal(remote.local,false);
  assert.notEqual(remote.endpoint,key.endpoint);
  await catalog.saveProvider({...local,enabled:false});
  assert.equal(catalog.directKey!(id),undefined);
});

test('a redacted credential stays bound to the original protocol and full base path in both settings flows',async t=>{
  let reads=0;
  const c=createModelCatalog({runtime:runtime(),bus:{emit(){}} as any,directOnly:true,
    fetcher:async()=>{reads++;throw Error('unexpected request');}});
  t.after(()=>c.stop());
  await c.saveProvider(local);
  for(const change of [{api:'openai-responses' as const},{baseUrl:local.baseUrl+'/other'},{baseUrl:'https://elsewhere.invalid/v1'}]){
    const draft={...local,...change,apiKey:maskKey(local.apiKey)};
    await assert.rejects(c.saveProvider(draft),/打码/);
    await assert.rejects(c.tools.models(draft,true),/打码/);
  }
  assert.equal(reads,0);
  assert.equal(c.listProviders()[0]!.baseUrl,local.baseUrl);
});

test('stale discovery cannot authorize a different connection or a cached-only model',async t=>{
  const dir=runtime();
  const opts={runtime:dir,bus:{emit(){}} as any,directOnly:true};
  let stale=false;
  const c=createModelCatalog({...opts,fetcher:async url=>{
    assert.equal(String(url),local.baseUrl+'/models');
    if(stale)throw Error('down');
    return Response.json({data:[{id:local.models[0]!.id}]});
  }});
  t.after(()=>c.stop());
  await c.saveProvider({...local,models:[]});
  assert.ok(c.directKey!(id));
  const other=createModelCatalog({...opts,fetcher:async()=>Response.json({data:[{id:local.models[0]!.id}]})});t.after(()=>other.stop());
  assert.ok(other.get(id));assert.equal(other.directKey!(id),undefined);
  await other.prepareDirect([id]);assert.ok(other.directKey!(id));
  stale=true;await c.refresh();
  assert.ok(c.get(id));assert.equal(c.directKey!(id),undefined);
});

import { directCatalog, eligibleSource, type DirectPermit } from '../../src/chat/direct-route.ts';
import { liveIdentity } from '../../src/chat/adaptive-host.ts';
import type { ModelCatalog } from '../../src/chat/types.ts';

const price={prompt:1e-6,completion:2e-6,cacheRead:1e-7,cacheWrite:1.5e-6,reasoning:3e-6};
function permit(c:ModelCatalog,patch:Partial<DirectPermit>={}):DirectPermit{
  return {...c.directKey!(id)!,served:'tenant/reasoner:small',revision:'deploy-1',until:Date.now()+60000,
    scope:'work',stages:['main'],billing:'metered',price,context:16000,output:2048,tools:true,image:false,...patch};
}
test('direct authority is scoped to an exact connection, recipient, charge model and task stage',async t=>{
  const c=createModelCatalog({runtime:runtime(),bus:{emit(){}} as any,directOnly:true});
  t.after(()=>c.stop());await c.saveProvider(local);
  const original=permit(c);
  const view=directCatalog(c,[original],'work');
  assert.equal(eligibleSource(c.get(id)!,'main'),false);
  const candidate=view.get(id)!;
  assert.equal(eligibleSource(candidate,'main'),true);
  assert.equal(eligibleSource(candidate,'child'),false);
  assert.equal(eligibleSource(JSON.parse(JSON.stringify(candidate)),'main'),false);
  assert.deepEqual(candidate.pricing,price);
  assert.equal(view.relayTarget!(id)?.served,original.served);
  assert.ok(liveIdentity({mode:'primary'},view,candidate));
  const free=permit(c,{billing:'local',price:{prompt:0,completion:0,cacheRead:0,cacheWrite:0,reasoning:0}});
  assert.equal(directCatalog(c,[free],'work').get(id)?.pricing?.prompt,0);
  for(const patch of [{scope:'other'},{api:'openai-responses'},{endpoint:'wrong'},{generation:'stale'},{revision:''},
    {served:'../bad'},{stages:[]},{until:1},{tools:false},{context:4000},{price:null},{price:{...price,reasoning:NaN}},
    {price:{...price,cacheWrite:undefined}},{billing:'local'},{billing:'included',price},{price:free.price}]){
    const bad=directCatalog(c,[{...original,...patch} as DirectPermit],'work');
    assert.equal(bad.relayTarget!(id),undefined,JSON.stringify(patch));
    assert.equal(eligibleSource(bad.get(id)!,'main'),false);
  }
  assert.throws(()=>directCatalog(c,[original,original],'work'));
  const version=liveIdentity({mode:'primary'},view,candidate);
  const changed=directCatalog(c,[{...original,revision:'deploy-2'}],'work');
  assert.notEqual(version,liveIdentity({mode:'primary'},changed,changed.get(id)!));
  await c.saveProvider({...local,apiKey:'changed'});
  assert.equal(view.relayTarget!(id),undefined);
  assert.equal(eligibleSource(candidate,'main'),false);
  await c.saveProvider({...local,baseUrl:'https://provider.invalid/v1'});
  assert.equal(directCatalog(c,[{...free,...c.directKey!(id)!}],'work').relayTarget!(id),undefined);
});

import { DatabaseSync } from 'node:sqlite';
import { requestDispatch, type DispatchGrant } from '../../src/chat/request-dispatch.ts';
import { routeHealth } from '../../src/chat/adaptive-health.ts';
const wire={...wireIdentity(model),api:model.api,baseUrl:local.baseUrl,contextWindow:16000,maxTokens:2048};
const full=wire.provider+'/'+wire.id;
function grant(p:DirectPermit):DispatchGrant {
  return {id:'limited',scope:p.scope,until:p.until,requests:4,tokens:100000,microUSD:400000,
    main:{requests:1,tokens:18048,microUSD:54144},models:[full],terms:[{provider:wire.provider,id:wire.id,
      served:p.served,nanoUSDPerToken:3000,direct:p}]};
}
const ok=()=>({result:async()=>({stopReason:'stop',responseModel:wire.id,
  usage:{totalTokens:30,input:10,output:15,cacheRead:2,cacheWrite:3}})});
test('every direct request checks stage, tariff, exact endpoint and provider after the wait',async t=>{
  const c=createModelCatalog({runtime:runtime(),bus:{emit(){}} as any,directOnly:true});
  const db=new DatabaseSync(':memory:');t.after(()=>{c.stop();db.close();});await c.saveProvider(local);
  const p=permit(c),contract=grant(p),view=directCatalog(c,[p],p.scope);
  const gate=routeHealth(db,{tenant:'org',bind:k=>k===full?{quota:k,pool:'credits',credential:'opaque',service:'endpoint'}:undefined});
  const api=requestDispatch(db,contract,undefined,undefined,{gate},view);
  const bad=()=>assert.fail('network');
  assert.equal(api.mainAvailable('work',wire,p.served,3000),true);
  assert.equal(api.childAvailable('work',wire,p.served,3000),false);
  for(const lane of ['child','review'] as const)await assert.rejects(api.call('work',lane,wire,bad),/直连/);
  for(const patch of [{api:'different'},{baseUrl:'https://untrusted.invalid/v1'},{maxTokens:5},{baseUrl:undefined}])
    await assert.rejects(api.call('work','main',{...wire,...patch},bad),/直连/);
  const low=grant(p);
  low.terms[0]!.nanoUSDPerToken=2000;
  const under=requestDispatch(db,{...low,id:'low'},undefined,undefined,{gate},view);
  assert.equal(under.mainAvailable('work',wire,p.served,2000),false);
  await api.call('work','main',wire,ok);
  assert.equal(api.accounting().debited.requests,1);
  assert.equal(api.accounting().debited.microUSD,90);
  const swapped={...wire};
  await assert.rejects(api.call('work','main',swapped,bad,undefined,undefined,()=>{swapped.baseUrl='https://other.invalid';}),/直连/);
  await c.saveProvider({...local,apiKey:'rotated'});
  assert.equal(api.mainAvailable('work',wire,p.served,3000),false);
  await assert.rejects(api.call('work','main',wire,bad),/直连/);
  assert.equal(api.accounting().debited.requests,1);
});

import { planTurn } from '../../src/chat/turn-plane.ts';
import { bindPrimary,routeAtBoundary } from '../../src/chat/adaptive-host.ts';
import { observedProgress } from '../../src/chat/adaptive-work.ts';
import { chooseAuto } from '../../src/chat/auto-route.ts';
import { jointSchedule } from '../../src/chat/joint-schedule.ts';
import type { ExpertRouteProfile } from '../../src/chat/expert-route.ts';

test('direct primary, Auto, expert, shadow and budget gates use the same nested wire and role permissions',async t=>{
  const c=createModelCatalog({runtime:runtime(),bus:{emit(){}} as any,directOnly:true});
  const db=new DatabaseSync(':memory:');t.after(()=>{c.stop();db.close();});await c.saveProvider(local);
  const p=permit(c),view=directCatalog(c,[p],'work');
  const policy={mode:'primary-only' as const,order:[id]};
  const account=requestDispatch(db,grant(p),undefined,undefined,undefined,view);
  const data={policy,catalog:view,account,scope:'work',context:1600,preferred:'off' as const,limit:512,text:'概括',
    roles:()=>[],overrides:{},mainOnly:true};
  const plan=planTurn(data);
  assert.equal(plan.primary?.id,id);
  const args={...data,host:{mode:'primary' as const},baseline:id,boundary:'start' as const,
    trusted:{account,policy,plan},progress:observedProgress([],1600),handoffTokens:120};
  const result=routeAtBoundary(args);
  assert.equal(result?.selected?.model,id);
  const locked=bindPrimary(args,result);
  locked.check(wire);
  assert.throws(()=>locked.check({...wire,provider:'magpie'}));
  assert.equal(account.accounting().debited.requests,0);
  const observed:string[]=[];
  assert.equal(routeAtBoundary({...args,host:{mode:'shadow',shadowHealth:{available:k=>{observed.push(k);return false;}}}})?.selected,null);
  assert.deepEqual(observed,[full]);
  const work={text:'概括',context:1600,strategy:'balanced' as const};
  assert.equal(chooseAuto(work,c.list()),null);
  assert.equal(chooseAuto(work,view.list())?.primary.id,id);
  const expert=(models:ModelInfo[])=>jointSchedule({text:'独立审查',complex:true,explicit:'review',ranked:[],
    roles:[{name:'review',tools:['read'],fingerprint:'x'} as unknown as ExpertRouteProfile],models,preferred:'off',
    limit:500,budget:100000,overrides:{},eligible:()=>true});
  assert.equal(expert(view.list()).pick,null);
  const child=directCatalog(c,[{...p,stages:['child']}],'work');
  assert.equal(expert(child.list()).pick?.model,id);
  assert.equal(chooseAuto(work,child.list()),null);
  await c.saveProvider({...local,enabled:false});
  assert.throws(()=>locked.check(wire));
});

import { directEcho } from '../../src/chat/direct-route.ts';
test('only protocol-level model echoes can confirm a direct response, never request metadata or tool output',()=>{
  for(const [api,event] of [
    ['openai-completions',{id:'r',model:wire.id,choices:[]}],
    ['openai-responses',{type:'response.created',response:{id:'r',model:wire.id}}],
    ['anthropic-messages',{type:'message_start',message:{id:'r',model:wire.id}}]
  ] as const){
    const tracker=directEcho(api,wire.id);
    assert.throws(()=>tracker.accept({type:'payload',choices:[{delta:{model:wire.id}}]}));
    const live=directEcho(api,wire.id);
    live.accept(event);
    assert.equal(live.confirm('r'),wire.id);
    assert.throws(()=>live.confirm('different'));
    assert.throws(()=>directEcho(api,'other').accept(event));
  }
  const split=directEcho('openai-completions',wire.id);
  split.accept({id:'a',model:wire.id,choices:[]});
  assert.throws(()=>split.accept({id:'b',model:wire.id,choices:[]}));
  const absent=directEcho('openai-completions',wire.id);
  assert.throws(()=>absent.confirm('missing'));
});

import {directTransport} from '../../src/chat/direct-route.ts';
test('response retry hints cannot rescue invalid proof scopes or overrule an authentication refusal',async t=>{
  for(const [status,kind,scope]of [[429,'rate_limit','invalid'],[401,'quota','pool'],[429,'rate_limit','pool']] as const){
    const c=createModelCatalog({runtime:runtime(),bus:{emit(){}} as any,directOnly:true});
    const db=new DatabaseSync(':memory:');t.after(()=>{c.stop();db.close();});await c.saveProvider(local);
    const p=permit(c),view=directCatalog(c,[p],p.scope);
    const gate=routeHealth(db,{tenant:'org',bind:quota=>({quota,pool:'pool',credential:'key',service:'service'}),clock:()=>2000});
    const api=requestDispatch(db,grant(p),undefined,undefined,{gate,verify:({route,responseId})=>({
      route,responseId,phase:'before-inference',tokens:0,microUSD:0,proof:'proof',event:{kind,scope} as never})},view);
    const transport=directTransport(p,()=>true,async()=>new Response('',{status,headers:{'x-request-id':'r','retry-after':'88'}}));
    await transport.request(local.baseUrl+'/chat/completions',{method:'POST'});
    const response={stopReason:'error'};
    transport.record(response);
    await api.call('work','main',wire,()=>({result:async()=>response}));
    if(scope==='pool'&&status===429){
      assert.equal(gate.peek(full).waitMs,88000);
      assert.equal(api.accounting().actual.requests,1);
    }else assert.equal(api.accounting().uncertain.requests,1);
  }
});
