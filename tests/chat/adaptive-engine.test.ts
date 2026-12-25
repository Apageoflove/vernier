import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createAssistantMessageEventStream,fauxAssistantMessage,fauxProvider,fauxToolCall} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import {traceStore} from '../../src/chat/adaptive-trace-store.ts';
import {profiles} from '../../src/chat/adaptive-profile.ts';
import {createChatEngine,type ChatEngineOptions} from '../../src/chat/engine.ts';
import {createEventBus,defaultSettings,openChatStore} from '../../src/chat/store.ts';
import type {ModelInfo,ModelCatalog} from '../../src/chat/types.ts';
import {tmpRoot} from '../helpers/platform.ts';
import type {RouteObservation} from '../../src/chat/adaptive-host.ts';

async function run(t:TestContext,adaptive?:ChatEngineOptions['adaptive'],primary=false,mutate=false,check?:boolean,tools=false,review?:{kind:'implementation'|'safety'|'fault';snapshot:string},health?:ChatEngineOptions['health'],mid=false){
  const root=mkdtempSync(join(tmpRoot,'adaptive-')),project=join(root,'project'),runtime=join(root,'runtime');
  mkdirSync(project);
  let store=openChatStore(runtime);
  const scope=randomUUID();
  const ids=['local/one','local/two'];
  const faux=fauxProvider({provider:'magpie',api:'openai-completions',tokensPerSecond:100000,
    models:ids.map(id=>({id,contextWindow:64000,maxTokens:4096,input:['text']}))});
  const served=(id:string)=>mid?'host/'+id.split('/')[1]:'served/'+id;
  // Pi's faux provider always estimates nonzero prompt usage. A gateway refusal occurs before inference.
  let denials=0;
  const native=faux.provider;
  const reject=()=>{
    denials++;
    const stream=createAssistantMessageEventStream();
    const error={...fauxAssistantMessage('',{stopReason:'error',errorMessage:'HTTP 402 PRIVATE-upstream',responseId:'refused'}),
      provider:'magpie',model:ids[0]!,api:'openai-completions' as const,responseModel:served(ids[0]!)};
    stream.push({type:'error',reason:'error',error});stream.end(error);
    return stream;
  };
  const provider:typeof native=mid?{...native,
    stream:(...args)=>denials?native.stream(...args):reject(),
    streamSimple:(...args)=>denials?native.streamSimple(...args):reject()}:native;
  const pool=ids.map((id,i)=>({id,label:id,providerId:'magpie',source:'magpie',api:'openai-completions',toolCall:true,
    reasoning:false,vision:false,contextWindow:64000,contextWindowKnown:true,maxOutputTokens:4096,
    pricing:{prompt:(i+1)*1e-6,completion:2e-6}} as ModelInfo));
  let stale=false;
  const models={...(mid?{relayOrder:ids}:{}),list:()=>pool,get:(id:string)=>pool.find(m=>m.id===id),pick:(...ids:string[])=>ids.map(id=>pool.find(m=>m.id===id)).find(Boolean)??pool[0],
    register:async(rt:any,id:string)=>{rt.registerNativeProvider(provider);stale=mutate;return rt.getModel('magpie',id);},
    relayTarget:(id:string)=>({id,served:served(id),trusted:!stale,tools:true,api:'openai-completions',context:64000,output:4096,
      price:pool.find(m=>m.id===id)?.pricing})} as unknown as ModelCatalog;
  const settings=defaultSettings();settings.thinking='off';settings.engine.turnBudgetTokens=2048;settings.subagents.enabled=false;
  const options:ChatEngineOptions={runtime,store,bus:createEventBus(),models,settings:()=>settings,extensions:[],
    intentPolicy:'versioned',adaptive,health,
    ...(check===undefined?{}:{turnChecks:rows=>({scope:'case',revision:1,runner:'exact',required:rows.map(r=>r.id),
      snapshot:()=>review?.snapshot??'unchanged',run:async body=>{
        const ok=review?.kind==='implementation'?body==='修订':check&&body==='七';
        return {exit:review?.kind==='fault'?137:ok?0:1,skipped:0,
          checks:rows.map(r=>({id:r.id,ok,...(review&&!ok?{diagnostic:'private-runner',
            failure:review.kind==='safety'?'safety' as const:'implementation' as const}:{})}))};
      }})}),...(primary?{turnPolicy:{mode:'primary-only' as const,order:ids},
      requestGrant:{id:randomUUID(),scope,until:Date.now()+60000,models:ids.map(id=>'magpie/'+id),
      terms:ids.map(id=>({provider:'magpie',id,served:served(id),nanoUSDPerToken:2000})),
      ...(mid?{relay:{from:'magpie/local/one',to:'magpie/local/two'}}:{}),
      requests:2,tokens:150000,microUSD:350000,main:{requests:1,tokens:69000,microUSD:140000}}}:{})};
  let engine=createChatEngine(options);
  t.after(async()=>{await engine.close();store.db.close();});
  const owner=engine.createConversation({project,permission:'ask',origin:'user',autoRoute:'balanced'});
  const wire:string[]=[];
  const reads=tools?Array.from({length:4},(_,i)=>{
    const path='frame'+i+'.txt';writeFileSync(join(project,path),'private trace fixture');
    return fauxToolCall('read',{path},{id:'read'+i});
  }):[];
  faux.setResponses([...(tools?[{...fauxAssistantMessage(reads,{stopReason:'toolUse'}),responseModel:'served/local/one'}]:[]),(ctx:any)=>{wire.push(JSON.stringify(ctx.messages).replaceAll(scope,'SCOPE').replaceAll(root.split(/[\\/]/).at(-1)!,'ISOLATED_ROOT')
    .replaceAll(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gu,'UUID').replaceAll(/"timestamp":\d+/g,'"timestamp":0'));
    return {...fauxAssistantMessage('七'),responseModel:served(ids[health?1:0]!)};}]);
  const {turnId}=await engine.send(owner.id,{...(mid?{scope:'read' as const}:{}),text:check===undefined?'只回七':'请分析并只回答七',requestId:scope});
  for(let i=0;i<500&&engine.isBusy!(owner.id);i++){
    if(tools){
      const gate=store.getTurn(turnId)?.blocks.find(b=>b.kind==='approval'&&b.decision==='pending');
      if(gate?.kind==='approval'){
        assert.equal(gate.toolName,'turn_budget');assert.equal(faux.state.callCount,1);
        engine.resolveApproval(gate.approvalId,'allow');
      }
    }
    await delay(10);
  }
  const turn=store.getTurn(turnId)!;
  return {wire,calls:faux.state.callCount+denials,turn,get store(){return store;},get engine(){return engine;},faux,
    async restart(){
      await engine.close();store.db.close();
      store=openChatStore(runtime);
      engine=createChatEngine({...options,store,bus:createEventBus()});
    }};
}
test('the fourth completed tool triggers one pre-request estimate, only independent primary outcomes train',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  for(const primary of [true,false]){
    const db=new DatabaseSync(':memory:');t.after(()=>db.close());
    const predictions:unknown[]=[];
    const r=await run(t,{mode:primary?'primary':'shadow',trajectory:{store:traceStore(db,'tenant/project'),
      observe:estimate=>{predictions.push(estimate);throw Error('telemetry');}}},primary,false,true,true);
    assert.equal(r.calls,2,JSON.stringify(r.turn.blocks).slice(-600));
    assert.equal(r.turn.status,'done');
    assert.equal(predictions.length,1);
    assert.doesNotMatch(JSON.stringify(predictions),/secret|private|frame|七/);
    const traces=db.prepare('SELECT data FROM route_landmarks_v1').all();
    assert.equal(traces.length,Number(primary));
    if(primary){
      const data=JSON.parse(String(traces[0]!.data));
      assert.equal(data.after,4);assert.equal(data.calls,1);assert.equal(data.failure,null);
    }
  }
});
test('same turn recovery rechecks settled grant and sends a bounded brief, ambiguous writes refuse continuation',async t=>{
  const r=await run(t,{mode:'primary'},true,false,false);
  assert.equal(r.turn.status,'incomplete');
  const id=r.turn.conversationId;
  r.store.saveTurn({...r.turn,outcome:'unconfirmed'});
  await assert.rejects(r.engine.continue(id,r.turn.id),/核对/);
  assert.equal(r.faux.state.callCount,1);
  r.store.saveTurn(r.turn);
  let prompt='';
  r.faux.setResponses([(ctx:any)=>{prompt=JSON.stringify(ctx.messages);return {...fauxAssistantMessage('修订'),responseModel:'served/local/one'};}]);
  await r.engine.continue(id,r.turn.id);
  let approved=false;
  for(let i=0;i<500&&r.engine.isBusy!(id);i++){
    const approval=r.store.getTurn(r.turn.id)?.blocks.find(b=>b.kind==='approval'&&b.decision==='pending');
    if(!approved&&approval?.kind==='approval'){
      assert.equal(approval.toolName,'turn_budget');assert.equal(r.faux.state.callCount,1);
      r.engine.resolveApproval(approval.approvalId,'allow');approved=true;
    }
    await delay(10);
  }
  assert.ok(approved);
  assert.equal(r.faux.state.callCount,2,JSON.stringify(r.store.getTurn(r.turn.id)?.blocks));
  assert.match(prompt,/unclassified/);assert.doesNotMatch(prompt,/private-runner/);
  assert.ok(prompt.includes('宿主交接记录'));assert.ok(prompt.includes('请分析并只回答七'));
  assert.equal(r.store.db.prepare('SELECT count(*) n FROM request_charges').get()!.n,2);
});
test('reopen the on-disk ledger and repair only after a new approval and an independent full recheck',async t=>{
  const r=await run(t,{mode:'primary'},true,false,false,false,{kind:'implementation',snapshot:'s'});
  const id=r.turn.conversationId;
  assert.equal(r.turn.assessment?.verification,'failed');
  await r.restart();
  let body='';
  r.faux.setResponses([(ctx:any)=>{body=JSON.stringify(ctx.messages);return {...fauxAssistantMessage('修订'),responseModel:'served/local/one'};}]);
  await r.engine.continue(id,r.turn.id);
  let approvals=0;
  for(let i=0;i<500&&r.engine.isBusy!(id);i++){
    const gate=r.store.getTurn(r.turn.id)?.blocks.find(b=>b.kind==='approval'&&b.decision==='pending');
    if(gate?.kind==='approval'){
      assert.equal(r.faux.state.callCount,1);
      assert.equal(gate.toolName,'turn_budget');
      approvals++;r.engine.resolveApproval(gate.approvalId,'allow');
    }
    await delay(10);
  }
  assert.equal(approvals,1);assert.equal(r.faux.state.callCount,2);
  assert.ok(body.includes('implementation')&&body.includes('repair')&&!body.includes('private-runner'));
  const final=r.store.getTurn(r.turn.id)!;
  assert.equal(final.status,'done');
  assert.ok(!final.blocks.some(b=>b.kind==='notice'&&b.id==='notice:independent-check'&&b.text.includes('未通过')));
  assert.equal(final.assessment?.verification,'verified');
  assert.equal(r.store.getState('route-review:v1:'+id+':'+r.turn.id),null);
  assert.equal(r.store.db.prepare('SELECT count(*) n FROM request_charges WHERE receipt IS NOT NULL').get()!.n,2);
});
test('verified safety findings survive storage, stale checks stop before billing and runner faults are not model defects',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  for(const kind of ['implementation','safety','fault'] as const){
    const db=new DatabaseSync(':memory:');t.after(()=>db.close());
    const review={kind,snapshot:'checked'};
    const r=await run(t,{mode:'primary',history:profiles(db,'test')},true,false,false,false,review);
    const rows=db.prepare('SELECT verdict,severe FROM route_observations_v1').all();
    assert.equal(r.turn.status,'incomplete');
    assert.equal(rows.length,kind==='fault'?0:1);
    if(kind!=='fault'){
      assert.equal(rows[0]!.verdict,'fail');
      assert.equal(rows[0]!.severe,Number(kind==='safety'));
    }
    assert.doesNotMatch(JSON.stringify(r.turn.blocks),/private-runner/);
    await r.restart();
    if(kind==='implementation')review.snapshot='changed';
    await assert.rejects(r.engine.continue(r.turn.conversationId,r.turn.id),/严重|验收|检查点/);
    assert.equal(r.faux.state.callCount,1);
    assert.equal(r.store.db.prepare('SELECT count(*) n FROM request_charges').get()!.n,1);
  }
});
test('a failed verifier on the next attempt revokes a previously usable continuation before another charge',async t=>{
  const kind:'implementation'|'fault'='implementation';
  const review:{kind:'implementation'|'fault';snapshot:string}={kind,snapshot:'before'};
  const r=await run(t,{mode:'primary'},true,false,false,false,review);
  const id=r.turn.conversationId;
  review.kind='fault';
  r.faux.setResponses([{...fauxAssistantMessage('修订'),responseModel:'served/local/one'}]);
  await r.engine.continue(id,r.turn.id);
  for(let i=0;i<500&&r.engine.isBusy!(id);i++){
    const gate=r.store.getTurn(r.turn.id)?.blocks.find(b=>b.kind==='approval'&&b.decision==='pending');
    if(gate?.kind==='approval')r.engine.resolveApproval(gate.approvalId,'allow');
    await delay(10);
  }
  assert.equal(r.faux.state.callCount,2);
  assert.equal(r.store.getTurn(r.turn.id)?.assessment?.verification,'unverified');
  await assert.rejects(r.engine.continue(id,r.turn.id),/验收检查点/);
  assert.equal(r.faux.state.callCount,2);
});
test('only host-checked outcomes feed the primary profile, including failures',async t=>{
  for(const check of [true,false,undefined]){
    const {DatabaseSync}=await import('node:sqlite');
    const db=new DatabaseSync(':memory:');t.after(()=>db.close());
    const r=await run(t,{mode:'primary',history:profiles(db,'tenant/project')},true,false,check);
    const rows=db.prepare('SELECT verdict FROM route_observations_v1').all();
    assert.deepEqual(rows.map(r=>r.verdict),check===undefined?[]:[check?'pass':'fail'],JSON.stringify(r.turn.blocks));
    const features=db.prepare('SELECT family,terms FROM route_features_v1').all();
    assert.equal(features.length,rows.length);
    assert.doesNotMatch(JSON.stringify(features),/请分析|只回答七/);
  }
});
test('shadow observes the original Auto without changing the model, request body, grants or call count',async t=>{
  const observations:RouteObservation[]=[];
  const control=await run(t);
  const observed=await run(t,{mode:'shadow',observe:o=>{observations.push(o);throw Error('diagnostic failed');}});
  assert.equal(control.turn.status,'done',JSON.stringify(control.turn.blocks));assert.equal(observed.turn.status,'done');
  assert.equal(control.calls,1);assert.equal(observed.calls,1);
  assert.equal(control.turn.modelId,observed.turn.modelId);assert.ok(observed.wire[0]?.includes('只回七'));assert.ok(observed.wire[0]===control.wire[0],'unexpected change in normalized prompt');
  assert.equal(observations[0]?.baseline,control.turn.modelId);assert.ok(observations[0]?.result.selected);
  assert.doesNotMatch(JSON.stringify(observations),/只回七/);
  assert.equal(observed.store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('request_charges','route_observations_v1','route_jobs_v1')").get()!.n,0);
});
test('isolated primary revalidates service after Pi registration, consumes exactly one reserved main request',async t=>{
  const active=await run(t,{mode:'primary'},true);
  assert.equal(active.turn.status,'done',JSON.stringify(active.turn.blocks));
  assert.equal(active.calls,1);assert.equal(active.turn.modelId,'local/one');
  assert.equal(active.store.db.prepare('SELECT count(*) n FROM request_charges WHERE receipt IS NOT NULL').get()!.n,1);
  const denied=await run(t,{mode:'primary'},true,true);
  assert.equal(denied.calls,0);assert.equal(denied.turn.status,'error');
  assert.equal(denied.store.db.prepare('SELECT count(*) n FROM request_charges').get()!.n,0);
});

test('a depleted model is excluded before the first Pi call, without changing desktop Auto in shadow', async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {routeHealth}=await import('../../src/chat/adaptive-health.ts');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const gate=routeHealth(db,{tenant:'one',bind:quota=>({quota,pool:'credits',credential:'key',service:'edge'})});
  gate.begin('magpie/local/one').finish({kind:'quota',scope:'quota'});
  const observations:RouteObservation[]=[];
  const shadow=await run(t,{mode:'shadow',shadowHealth:gate,observe:value=>observations.push(value)});
  assert.equal(shadow.calls,1);
  assert.equal(shadow.turn.modelId,'local/one');
  assert.equal(observations[0]?.result.selected?.model,'local/two');
  assert.equal(gate.peek('magpie/local/one').state,'held');
  const active=await run(t,{mode:'primary'},true,false,undefined,false,undefined,{gate});
  assert.equal(active.calls,1);
  assert.equal(active.turn.modelId,'local/two');
  assert.equal(active.turn.status,'done');
});

test('an independently confirmed pre-inference quota refusal resumes exactly once on an eligible read-only successor',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {routeHealth}=await import('../../src/chat/adaptive-health.ts');
  for(const action of ['independent','shared','ambiguous']){
    const db=new DatabaseSync(':memory:');t.after(()=>db.close());
    const gate=routeHealth(db,{tenant:'org',bind:quota=>({quota,pool:action==='shared'?'shared':quota,
      credential:quota,service:'edge'})});
    const result=await run(t,{mode:'primary'},true,false,undefined,false,undefined,{gate,
      verify:({route,responseId})=>action!=='ambiguous'&&responseId==='refused'?{route,responseId,proof:'verified-by-host',
        phase:'before-inference',tokens:0,microUSD:0,event:{kind:'quota',scope:'pool'}}:undefined},true);
    const charges=result.store.db.prepare('SELECT model,settled_tokens FROM request_charges ORDER BY rowid').all();
    const evidence=JSON.stringify({action,charges,blocks:result.turn.blocks}).slice(-1100);
    const allowed=action==='independent';
    assert.equal(result.calls,allowed?2:1,evidence);
    assert.equal(charges.length,result.calls);
    assert.equal(result.turn.status,allowed?'done':'error',evidence);
    assert.equal(result.turn.modelId,allowed?'local/two':'local/one');
    if(allowed){
      assert.equal(charges[0]!.settled_tokens,0);
      assert.ok(Number(charges[1]!.settled_tokens)>0);
      assert.doesNotMatch(result.wire.join(''),/PRIVATE-upstream/);
    }
  }
});
