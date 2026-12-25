import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {tmpRoot} from '../helpers/platform.ts';
import {createEventBus,defaultSettings,openChatStore} from '../../src/chat/store.ts';
import {createModelCatalog} from '../../src/chat/models.ts';
import {createChatEngine} from '../../src/chat/engine.ts';
import {routeHealth} from '../../src/chat/adaptive-health.ts';
import type {DirectPermit} from '../../src/chat/direct-route.ts';
import type {DispatchGrant} from '../../src/chat/request-dispatch.ts';

async function fixture(t:TestContext,mode:'healthy'|'empty'|'shared'|'pin'|'rotate'|'wrong'|'shadow'|'missing'|'responses'|'messages'|'free'|'depleted'|'unknown'|'redirect'){
  const api=mode==='responses'?'openai-responses':mode==='messages'?'anthropic-messages':'openai-completions';
  const dir=mkdtempSync(join(tmpRoot,'direct-pi-')),project=join(dir,'project'),runtime=join(dir,'runtime');
  mkdirSync(project);
  const calls:{path:string;model:string;matched:boolean}[]=[];
  const name='division/text:small';
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const part of req)chunks.push(part);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const path=req.url??'';
    calls.push({path,model:body.model,matched:req.headers.authorization==='Bearer example-'+path.split('/')[1]});
    if(mode==='redirect'&&path.startsWith('/one/')){
      res.writeHead(307,{location:'/two/v1/chat/completions'}).end();return;
    }
    if((mode==='depleted'||mode==='unknown')&&path.startsWith('/one/')){
      res.writeHead(402,{'content-type':'application/json','x-request-id':'declined-fixture'}).end(
        JSON.stringify({error:{message:'insufficient balance',code:'insufficient_quota'}}));return;
    }
    const base={id:'test-receipt',object:'chat.completion.chunk',model:mode==='wrong'?'unexpected':mode==='missing'?undefined:name};
    const line=(fields:object)=>'data: '+JSON.stringify({...base,...fields})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'});
    const event=(type:string,data:object={})=>'event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n';
    if(mode==='messages'){
      res.end(event('message_start',{message:{id:'test-receipt',type:'message',role:'assistant',model:name,content:[],
        usage:{input_tokens:100,output_tokens:0}}})+event('content_block_start',{index:0,content_block:{type:'text',text:''}})+
        event('content_block_delta',{index:0,delta:{type:'text_delta',text:'七'}})+event('content_block_stop',{index:0})+
        event('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:10}})+event('message_stop'));
      return;
    }
    if(mode==='responses'){
      const response={id:'test-receipt',object:'response',status:'completed',model:name,output:[],
        usage:{input_tokens:100,output_tokens:10,total_tokens:110}};
      const item={id:'msg',type:'message',role:'assistant',content:[]};
      const part={type:'output_text',text:'七',annotations:[]};
      res.end(event('response.created',{response:{...response,status:'in_progress'}})+
        event('response.output_item.added',{output_index:0,item})+
        event('response.content_part.added',{output_index:0,content_index:0,part:{...part,text:''}})+
        event('response.output_text.delta',{output_index:0,content_index:0,delta:'七'})+
        event('response.output_item.done',{output_index:0,item:{...item,content:[part]}})+event('response.completed',{response}));
      return;
    }
    res.end(line({choices:[{index:0,delta:{role:'assistant',content:'七'},finish_reason:null}]})+
      line({choices:[{index:0,delta:{},finish_reason:'stop'}]})+
      line({choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110}})+'data: [DONE]\n\n');
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const store=openChatStore(runtime),bus=createEventBus(),settings=defaultSettings();
  settings.thinking='off';settings.engine.turnBudgetTokens=1024;settings.subagents.enabled=false;
  const suppliers=['one','two'];
  const ids=suppliers.map(x=>'custom:'+x+'/'+name);
  const catalog=createModelCatalog({runtime,bus,directOnly:true,relayPolicy:JSON.stringify({version:1,order:ids}),
    fetcher:async()=>assert.fail('unexpected discovery')});
  t.after(async()=>{await catalog.stop();store.db.close();server.closeAllConnections();server.close();});
  for(const id of suppliers)await catalog.saveProvider({id,name:id,template:'custom',baseUrl:'http://127.0.0.1:'+address.port+'/'+id+'/v1',
    api,apiKey:'example-'+id,headers:{},enabled:true,
    models:[{id:name,contextWindow:64000,maxOutputTokens:4096,toolCall:true,reasoning:false}]});
  const scope=randomUUID();
  const offers:DirectPermit[]=ids.map((id,i)=>({...catalog.directKey!(id)!,scope,served:name,revision:'v1',stages:['main'],
    context:64000,output:4096,tools:true,image:false,until:Date.now()+60000,billing:'metered',
    price:{prompt:(i+1)*1e-6,completion:(i+1)*1e-6,cacheRead:0,cacheWrite:0,reasoning:(i+1)*1e-6}}));
  if(mode==='free')for(const offer of offers){
    offer.billing='local';offer.price={prompt:0,completion:0,cacheRead:0,cacheWrite:0,reasoning:0};
  }
  const models=suppliers.map(x=>'custom-'+x+'/'+name);
  const grant:DispatchGrant={scope,id:randomUUID(),models,until:Date.now()+60000,requests:3,tokens:230000,microUSD:600000,
    main:{requests:1,tokens:68096,microUSD:140000},terms:offers.map((direct,i)=>({direct,served:name,id:name,
      provider:'custom-'+suppliers[i],nanoUSDPerToken:mode==='free'?0:(i+1)*1000}))};
  if(mode==='depleted'||mode==='unknown'||mode==='redirect')grant.relay={from:models[0]!,to:models[1]!};
  const gate=routeHealth(store.db,{tenant:'test',bind:key=>({pool:mode==='shared'?'same':key,quota:key,credential:key,service:'edge'})});
  if(['empty','shared','pin'].includes(mode))gate.begin(models[0]!).finish({kind:'quota',scope:'pool'});
  if(mode==='rotate')await catalog.saveProvider({...catalog.listProviders()[0]!,apiKey:'changed'});
  if(mode==='rotate')gate.begin(models[1]!).finish({kind:'quota',scope:'quota'});
  const observed:string[]=[];
  const engine=createChatEngine({runtime,store,bus,models:catalog,settings:()=>settings,extensions:[],intentPolicy:'versioned',
    ...(mode==='shadow'?{adaptive:{mode:'shadow' as const,shadowDirect:offers,observe:event=>observed.push(event.result.selected?.model??'')}}:
      {adaptive:{mode:'primary' as const},health:{gate,verify:({responseId,route})=>mode==='depleted'&&route===models[0]&&responseId==='declined-fixture'?
        {route,responseId,proof:'trusted-zero',phase:'before-inference',tokens:0,microUSD:0,event:{kind:'quota',scope:'pool'}}:undefined},turnPolicy:{mode:'primary-only' as const,order:ids},requestGrant:grant})});
  t.after(()=>engine.close());
  const conversation=engine.createConversation({project,origin:'user',permission:'ask',
    ...(mode==='pin'||mode==='shadow'?{modelId:ids[mode==='pin'?0:1]}:{autoRoute:'balanced' as const})});
  const {turnId}=await engine.send(conversation.id,{scope:'read',text:'只回答七',requestId:scope});
  for(let i=0;i<600&&engine.isBusy!(conversation.id);i++)await wait(10);
  assert.equal(engine.isBusy!(conversation.id),false);
  const turn=store.getTurn(turnId)!;
  const hasLedger=store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='request_charges'").get();
  const debits=hasLedger?store.db.prepare('SELECT model,settled_tokens,settled_microUSD FROM request_charges').all():[];
  const step=store.db.prepare('SELECT cost_source,model_id,response_model FROM usage_steps WHERE turn_id=?').get(turnId);
  return {calls,turn,debits,name,ids,models,observed,step,hasLedger};
}
test('the live Pi SDK sends one direct request to the chosen account with the original nested wire name',async t=>{
  for(const mode of ['healthy','empty'] as const){
    const r=await fixture(t,mode),i=Number(mode==='empty');
    assert.equal(r.turn.status,'done',JSON.stringify(r.turn.blocks).slice(-800));
    assert.equal(r.turn.modelId,r.ids[i]);
    assert.deepEqual(r.calls,[{path:'/'+['one','two'][i]+'/v1/chat/completions',model:r.name,matched:true}]);
    assert.equal(r.debits.length,1);
    assert.equal(r.debits[0]!.model,r.models[i]);
    assert.equal(r.debits[0]!.settled_tokens,110);
    assert.equal(r.step?.response_model,r.name);
    assert.equal(r.step?.cost_source,'catalog');
    assert.equal(r.debits[0]!.settled_microUSD,110*(i+1));
  }
});
test('shared depletion, a user pin and a changed credential stop before HTTP and reservation',async t=>{
  for(const mode of ['shared','pin','rotate'] as const){
    const r=await fixture(t,mode);
    assert.equal(r.calls.length,0,mode);assert.equal(r.debits.length,0,mode);
    assert.notEqual(r.turn.status,'done');
  }
});

test('a conflicting provider echo cannot settle, trigger a second call or deliver a successful turn',async t=>{
  const r=await fixture(t,'wrong');
  assert.equal(r.calls.length,1);
  assert.equal(r.turn.status,'error');
  assert.equal(r.debits.length,1);
  assert.equal(r.debits[0]!.settled_tokens,null);
});
test('direct shadow observes but never changes the manual model, adds a request or opens a grant',async t=>{
  const r=await fixture(t,'shadow');
  assert.equal(r.calls.length,1);
  assert.equal(r.turn.status,'done');
  assert.equal(r.turn.modelId,r.ids[1]);
  assert.deepEqual(r.observed,[r.ids[0]]);
  assert.equal(r.hasLedger,undefined);
});

test('Responses, Messages and explicitly zero-priced local inference have independent wire receipts',async t=>{
  for(const mode of ['responses','messages','free'] as const){
    const r=await fixture(t,mode);
    assert.equal(r.turn.status,'done',JSON.stringify({mode,calls:r.calls,blocks:r.turn.blocks}).slice(-620));
    assert.equal(r.calls.length,1);
    assert.equal(r.calls[0]?.model,r.name);
    assert.ok(r.calls[0]?.path.includes(mode==='free'?'/chat/completions':'/'+mode));
    assert.equal(r.debits[0]?.settled_tokens,110,mode);
    assert.equal(r.debits[0]?.settled_microUSD,mode==='free'?0:110,mode);
    assert.equal(r.step?.response_model,r.name);
  }
});
test('a missing server echo cannot inherit the requested model name',async t=>{
  const r=await fixture(t,'missing');
  assert.equal(r.calls.length,1);assert.equal(r.turn.status,'error');assert.equal(r.debits[0]?.settled_tokens,null);
});

test('actual 402 response is joined to an independent refusal proof before one permitted direct relay',async t=>{
  const r=await fixture(t,'depleted');
  assert.equal(r.turn.status,'done',JSON.stringify({calls:r.calls,blocks:r.turn.blocks,debits:r.debits}).slice(-830));
  assert.deepEqual(r.calls.map(c=>c.path),['/one/v1/chat/completions','/two/v1/chat/completions']);
  assert.ok(r.calls.every(c=>c.matched));
  assert.deepEqual(r.debits.map(d=>[d.model,d.settled_tokens]),[[r.models[0],0],[r.models[1],110]]);
});
test('a redirect or unconfirmed 402 never moves a key or task to the second provider',async t=>{
  for(const mode of ['unknown','redirect'] as const){
    const r=await fixture(t,mode);
    assert.equal(r.turn.status,'error',mode);
    assert.equal(r.calls.length,1,mode);
    assert.equal(r.debits[0]?.settled_tokens,null);
  }
});
