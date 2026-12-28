import test from 'node:test';
import {chooseAuto,routeSubagentModel} from '../../src/chat/auto-route.ts';
import assert from 'node:assert/strict';
import {openRoutes,magpieSelection,requireChecked} from '../../src/chat/magpie-auto.ts';
import type {ModelInfo} from '../../src/chat/types.ts';
import {mkdtempSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpRoot} from '../helpers/platform.ts';
import {createModelCatalog} from '../../src/chat/models.ts';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {createChatStack} from '../../src/chat/index.ts';
import {listenLoopback} from '../../src/workbench/server.ts';
test('desktop Auto via real SDK follows live selections and tier changes, no request on empty selection', {timeout:30000},async t=>{
 const root=mkdtempSync(join(tmpRoot,'desktop-checked-'));
 const runtime=join(root,'runtime'),project=join(root,'project');
 mkdirSync(join(runtime,'chat'),{recursive:true});mkdirSync(project);
 const write=(n:string,x:unknown)=>writeFileSync(join(root,n+'.json'),JSON.stringify(x));
 const env={...process.env}; const prev=globalThis.fetch;
 const calls:string[]=[];const other:string[]=[];
 const targets:string[]=[];const prompts:string[]=[];
 let stack:Awaited<ReturnType<typeof createChatStack>>|undefined;
 const server=createServer(async(req,res)=>{
  const ids=['lab/prepaid','gratis/open','paid/large-pro','other/forbidden','group/alias'];
  if(req.url==='/v1/models'&&req.method==='GET'){
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:ids.map(id=>({
    id,tool_call:true,reasoning:false,context_window:100000,max_output_tokens:4096,native_endpoints:['/v1/chat/completions'],
    pricing:{prompt:id.startsWith('paid/')?'0.123':'0',completion:id.startsWith('paid/')?'0.456':'0'}
   }))}));return;
  }
  if(!['/v1/chat/completions','/relay/v1/chat/completions','/direct/v1/chat/completions'].includes(req.url!)||req.method!=='POST'){res.writeHead(403).end();return;}
  const chunks:Buffer[]=[];for await(const part of req)chunks.push(part);
  const body=JSON.parse(Buffer.concat(chunks).toString());
  calls.push(body.model);
  targets.push(req.url!);prompts.push(JSON.stringify(body.messages));
  if(body.model==='other/forbidden'){
    res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'invalid request'}}));return;
  }
  if(body.model==='mock/exhausted'){
    res.writeHead(402,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'quota exceeded',type:'insufficient_quota'}}));return;
  }
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=(item:object)=>'data: '+JSON.stringify({...(req.url==='/v1/chat/completions'?{}:{id:'custom-reply'}),object:'chat.completion.chunk',model:body.model,...item})+'\n\n';
  res.end(send({choices:[{index:0,delta:{role:'assistant',content:'七'},finish_reason:'stop'}]})+
    send({choices:[],usage:{prompt_tokens:50,completion_tokens:1,total_tokens:51}})+'data: [DONE]\n\n');
 });
 t.after(async()=>{try{if(stack){await stack.close();stack.store.db.close()}}finally{
   server.closeAllConnections();server.close();globalThis.fetch=prev;
   for(const key of ['HARNESS_DESKTOP','HARNESS_MAGPIE_URL','HARNESS_TRUTINA_OFFLINE','HARNESS_MAGPIE_DATA']){
    if(env[key]===undefined)delete process.env[key];else process.env[key]=env[key];
   }
 }});
 // Windows can assign a port such as 2049 that Fetch refuses before sending a request.
 await listenLoopback(server);
 const addr=server.address();assert.ok(addr&&typeof addr!=='string');
 const host='127.0.0.1:'+addr.port;const origin='http://'+host;
 globalThis.fetch=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:input);
  if(url.origin!==origin){other.push(url.hostname);throw Error('unexpected destination')}
  return prev(input,init);
 };
 delete process.env.HARNESS_TRUTINA_OFFLINE;delete process.env.HARNESS_MAGPIE_DATA;
 process.env.HARNESS_DESKTOP='1';process.env.HARNESS_MAGPIE_URL=origin;
 write('runtime/chat/magpie-auto',{version:1,dataDir:root});write('gateway',{addr:host});write('plugin-providers',[]);
 const providers=[{id:'lab',models:['prepaid']},{id:'gratis',models:['open']},{id:'paid',models:['large-pro']}];
 write('providers',{providers});const quota=(used:number)=>write('quotas',{'lab/plan active':{at:time(),quota:{provider:'lab',windows:[{used}]}}});
 quota(1);
 stack=await createChatStack(runtime);
 const app=stack;
 await app.models.refresh();assert.equal(app.models.list().length,5);
 const run=async(expected:string|null,wire=expected,path='/v1/chat/completions')=>{
  const owner=app.engine.createConversation({project,origin:'user',autoRoute:'balanced',permission:'ask'});
  const before=calls.length;
  const {turnId}=await app.engine.send(owner.id,{text:'只回七',scope:'read',requestId:randomUUID()});
  for(let i=0;i<700&&app.engine.isBusy!(owner.id);i++)await wait(10);
  const turn=app.store.getTurn(turnId)!;
  assert.equal(turn.status,expected?'done':'error',JSON.stringify(turn.blocks).slice(-440));
  assert.deepEqual(calls.slice(before),expected?[wire]:[]);
  assert.deepEqual(targets.slice(before),expected?[path]:[]);
  if(expected)assert.equal(turn.modelId,expected);
 };
 await run('lab/prepaid');quota(100);await run('gratis/open');
 write('providers',{providers:providers.slice(2)});await run('paid/large-pro');
 // Legacy desktop turns may have no manualStart field and refer to a now unchecked model.
 write('providers',{providers:[{id:'other',models:['forbidden']}]});
 const legacy=app.engine.createConversation({project,origin:'user',autoRoute:'balanced',permission:'ask'});
 const failed=await app.engine.send(legacy.id,{text:'只回七，恢复标识七三九',scope:'read',requestId:randomUUID()});
 const settle=async()=>{for(let i=0;i<700&&app.engine.isBusy!(legacy.id);i++)await wait(10)};
 await settle();
 const original=app.store.getTurn(failed.turnId)!;
 assert.equal(original.status,'error');assert.equal(original.modelId,'other/forbidden');
 delete original.manualStart;
 app.store.db.prepare('UPDATE turns SET json=? WHERE id=?').run(JSON.stringify(original),original.id);
 const prior=calls.length;
 write('providers',{providers:[]});
 await assert.rejects(app.engine.continue(legacy.id,original.id));
 assert.equal(app.store.getTurn(original.id)!.status,'error');
 write('providers',{providers:providers.slice(1)});
 await assert.rejects(app.engine.continue(legacy.id,original.id,original.modelId));
 assert.equal(calls.length,prior);
 const restored=await app.engine.continue(legacy.id,original.id);
 await settle();
 assert.equal(restored.turnId,original.id);
 assert.equal(app.store.getTurn(original.id)!.status,'done');
 assert.equal(app.store.getTurn(original.id)!.modelId,'gratis/open');
 assert.deepEqual(calls.slice(prior),['gratis/open']);
 assert.match(prompts.at(-1)!,/恢复标识七三九/);
 write('providers',{providers:[]});await run(null);
 const name='vendor/stack/mini';
 const add=(id:string,autoBilling?:string)=>app.models.saveProvider({id,name:id,enabled:true,template:'custom',
   api:'openai-completions',apiKey:'local-mock',baseUrl:origin+'/'+id+'/v1',headers:{},
   models:[{id:name,autoBilling,contextWindow:64000,maxOutputTokens:4096,toolCall:true}]} as never);
 await add('direct');await run(null);
 await add('direct','free');await add('relay','plan');
 write('providers',{providers:providers.slice(2)});
 await run('custom:relay/'+name,name,'/relay/v1/chat/completions');
 await add('relay');
 await run('custom:direct/'+name,name,'/direct/v1/chat/completions');
 write('gateway',{addr:'127.0.0.1:1'});
 await run('custom:direct/'+name,name,'/direct/v1/chat/completions');
 await add('direct');await run(null);
 // A confirmed quota rejection permits one safe transfer before tools run. The next turn skips it.
 await add('direct','free');
 await app.models.saveProvider({id:'relay',name:'relay',enabled:true,template:'custom',api:'openai-completions',
    apiKey:'test',baseUrl:origin+'/relay/v1',headers:{},
    models:[{id:'mock/exhausted',autoBilling:'plan',contextWindow:64000,maxOutputTokens:4096,toolCall:true}]} as never);
 const owner=app.engine.createConversation({project,origin:'user',autoRoute:'balanced',permission:'ask'});
 const before=calls.length;
 const {turnId}=await app.engine.send(owner.id,{text:'只回七',scope:'read',requestId:randomUUID()});
 for(let i=0;i<720&&app.engine.isBusy!(owner.id);i++)await wait(10);
 const turn=app.store.getTurn(turnId)!;
 assert.equal(turn.status,'done');
 assert.deepEqual(calls.slice(before),['mock/exhausted',name]);
 assert.deepEqual(targets.slice(before),['/relay/v1/chat/completions','/direct/v1/chat/completions']);
 assert.equal(turn.modelId,'custom:direct/'+name);
 await run('custom:direct/'+name,name,'/direct/v1/chat/completions');
 assert.deepEqual(other,[]);
});
import {createRetry} from '../../src/chat/engine-retry.ts';
test('provider rejection quarantines only this route, one safe switch, no retry of ordinary 400s',async()=>{
 const missing='magpie API error (400): {"message":"Gateway: Model id : lab/small , has no provider supported (HTTP 400, request id private)"}';
 for(const [error,switched] of [[missing,true],['magpie API error (400): invalid request',false],['401',false],['quota exceeded',true]] as const){
  const held:string[]=[];const calls:string[]=[];let switches=0;
  const run={controller:new AbortController(),automatic:{alternate:{id:'free/alt'}},lastStopReason:'error',errorMessage:error,sink:{upsert(){}}};
  const live={model:m,session:{prompt:async(text:string)=>{calls.push(text)}}};
  const retry=createRetry({settings:()=>({engine:{fallbackAfter:1}} as never),retryBaseMs:1,retryMaxWaitMs:5,
    catalog:{autoPool:()=>({models:[],tiers:new Map()}),holdAuto:(id:string)=>held.push(id)} as never,
    switchToFallback:async()=>{switches++;return true}});
  await retry(run as never,live as never,'question');
  assert.equal(switches,Number(switched));assert.equal(calls.length,1+Number(switched));
  assert.deepEqual(held,switched||error==='401'?[m.id]:[]);
  assert.ok(!calls.join().includes('private'));
 }
});
test('explicit imports survive gateway failure, direct and relay accounts stay distinct',async()=>{
 const root=mkdtempSync(join(tmpRoot,'mixed-'));
 const options={runtime:root,magpieBaseUrl:'http://127.0.0.1:1234',checkedMagpie:true,
  bus:{emit(){}} as never,fetcher:async()=>{throw Error('offline')}};
 const catalog=createModelCatalog(options);
 const provider={name:'custom',template:'custom',enabled:true,api:'openai-completions',
  apiKey:'local-test',baseUrl:'https://example.invalid/v1',headers:{}};
 const row={id:'vendor/lab',contextWindow:65536,maxOutputTokens:4096};
 const work={strategy:'balanced' as const,text:'review',context:500};
 try{
  for(const [id,autoBilling] of [['direct','metered'],['bridge','plan'],['second','free'],['old',undefined]] as const)
   await catalog.saveProvider({...provider,id,models:[{...row,autoBilling}]} as never);
  await catalog.refresh();
  const plan=()=>{const p=catalog.autoPool!();return chooseAuto(work,p.models,[],p.tiers)};
  const first='custom:bridge/vendor/lab';
  assert.equal(plan()?.primary.id,first);
  const snapshot=catalog.autoPool!();
  assert.equal(snapshot.models.length,3);
  assert.equal(requireChecked(snapshot,catalog.get(first)!),'plan');
  assert.equal(chooseAuto(work,catalog.list(),[],snapshot.tiers),null);
  assert.equal(chooseAuto(work,structuredClone(snapshot.models),[],snapshot.tiers),null);
  assert.equal(chooseAuto(work,snapshot.models),null);
  assert.throws(()=>requireChecked(snapshot,{...catalog.get(first)!,providerId:'direct'}));
  const reopened=createModelCatalog(options);
  try{assert.deepEqual([...reopened.autoPool!().tiers],[...snapshot.tiers]);}finally{await reopened.stop();}
  catalog.holdAuto!(first);assert.equal(plan()?.primary.id,'custom:second/vendor/lab');
  await catalog.saveProvider({...provider,id:'second',models:[row]} as never);
  assert.equal(plan()?.primary.id,'custom:direct/vendor/lab');
  await catalog.saveProvider({...provider,id:'direct',enabled:false,models:[{...row,autoBilling:'metered'}]} as never);
  assert.equal(plan(),null);
  await assert.rejects(catalog.saveProvider({...provider,id:'unsafe',models:[{...row,autoBilling:'unknown'}]} as never),/计费/);
 }finally{await catalog.stop();}
});
test('a cached or failed discovery never grants access, manual list stays intact',async()=>{
 const root=mkdtempSync(join(tmpRoot,'checkmarks-'));
 mkdirSync(join(root,'chat'));
 const write=(n:string,x:unknown)=>writeFileSync(join(root,n+'.json'),JSON.stringify(x));
 write('chat/magpie-auto',{version:1,dataDir:root});write('gateway',{addr:'127.0.0.1:1234'});
 write('providers',config);write('plugin-providers',[]);write('quotas',q());
 const data=[m.id,'hub/lab/not-picked','group/favorite'].map(id=>({id,tool_call:true}));
 let fail=false;
 const catalog=createModelCatalog({runtime:root,magpieBaseUrl:'http://127.0.0.1:1234',checkedMagpie:true,
  bus:{emit(){}} as never,fetcher:async()=>{if(fail)throw Error('offline');return Response.json({data})}});
 try {
  assert.deepEqual(catalog.autoPool!().models,[]);
  await catalog.refresh();
  assert.equal(catalog.list().length,3);assert.deepEqual([...catalog.autoPool!().tiers],[[m.id,'plan']]);
  write('providers',{providers:[{...on,models:[]}]});assert.deepEqual(catalog.autoPool!().models,[]);
  write('providers',config);fail=true;await catalog.refresh();
  assert.equal(catalog.list().length,3);assert.deepEqual(catalog.autoPool!().models,[]);
  fail=false;await catalog.refresh();catalog.holdAuto!(m.id);assert.deepEqual(catalog.autoPool!().models,[]);
 }finally{await catalog.stop()}
});
const now=Date.now();
const time=(ms=0)=>new Date(now+ms).toISOString();
const model=(id:string,price=1):ModelInfo=>({id,label:id,providerId:'magpie',source:'magpie',api:'openai-completions',toolCall:true,
 reasoning:false,vision:false,video:false,contextWindow:100000,maxOutputTokens:2048,pricing:{prompt:price,completion:price}});
const on={id:'hub',models:['lab/small'],pickedFrom:['lab/not-picked']};
const m=model('hub/lab/small');
const config={providers:[on]};
const window={used:40,resetsAt:time(3600000)};
const plan={provider:'hub',plan:'Pro',windows:[window]};
const q=(row:object=plan,at=time())=>({'hub/account':{at,quota:row}});
const pick=(rows:ModelInfo[],p:unknown=config,quota:unknown={},plugins:unknown[]=[])=>[...openRoutes(rows,p,quota,plugins,now)];
test('exact checked id only, never model discovery, group membership or custom credentials',()=>{
 assert.deepEqual(pick([m,model('hub/lab/not-picked',0),model('auto/lab/small'),model('group/lab/small')]),[[m.id,'metered']]);
 for(const change of [{off:true},{hidden:true},{models:[]},{delisted:['lab/small']},{models:['small']},{models:['lab/SMALL']}])
   assert.deepEqual(pick([m],{providers:[{...on,...change}]}),[]);
 for(const p of [{providers:[on,on]},null,{}, {providers:[{id:'group',models:['lab/small']}]}]) assert.deepEqual(pick([m],p),[]);
 assert.deepEqual(pick([m,m]),[]);
 assert.deepEqual(pick([{...m,source:'custom'}]),[]);
 assert.deepEqual(pick([{...m,pricing:null}]),[]);
});
test('plan precedes tariff, free plan is not paid, exhausted or stale windows never mean pay as you go',()=>{
 assert.equal(pick([m],config,q())[0][1],'plan');
 assert.equal(pick([model(m.id,0)])[0][1],'free');
 assert.equal(pick([m],config,q({...plan,plan:'Free plan'}))[0][1],'free');
 assert.equal(pick([m],config,q({...plan,windows:[window,{used:100,aside:true}]}))[0][1],'plan');
 for(const quota of [q(plan,time(-3600000)),q({...plan,until:time(-1)}),q({...plan,windows:[]}),
  ...[{used:100},{used:-1},{used:'1'},{used:80,amount:9,limit:9},{used:0,resetsAt:time(-5)}].map(w=>q({...plan,windows:[window,w]}))])
   assert.deepEqual(pick([m],config,quota),[]);
 assert.deepEqual(pick([m],config,q(),[{id:'hub',signedIn:false}]),[]);
 assert.deepEqual(pick([m],config,q(),[{id:'hub',accounts:[{accountId:'account'},{accountId:'other'}]}]),[]);
});
test('read actual checkmarks again on every dispatch and close on missing binding, mismatch or torn write',()=>{
 const root=mkdtempSync(join(tmpRoot,'picked-')); const write=(name:string,d:unknown)=>writeFileSync(join(root,name+'.json'),JSON.stringify(d));
 mkdirSync(join(root,'chat'));const gate=magpieSelection(root,'http://127.0.0.1:1234');
 assert.equal(gate.pool([m]).models.length,0);
 write('chat/magpie-auto',{version:1,dataDir:root});write('providers',config);write('quotas',q());write('plugin-providers',[]);
 write('gateway',{addr:'127.0.0.1:1234'});
 assert.deepEqual(gate.pool([m]).models,[m]);
 write('providers',{providers:[]});assert.equal(gate.pool([m]).models.length,0);
 write('providers',config);gate.hold(m.id);assert.equal(gate.pool([m]).models.length,0);
 assert.equal(magpieSelection(root,'http://127.0.0.1:1111').pool([m]).models.length,0);
 writeFileSync(join(root,'providers.json'),'{');assert.equal(gate.pool([m]).models.length,0);
});
test('strict plan > free > metered for main and child, no tariff escalation for a second opinion',()=>{
 const all=[model('open/large-pro',0.001),model('gratis/second',0),model('prepaid/tiny',10),model('other/not-picked',0)];
 const rates=new Map([['open/large-pro','metered'],['gratis/second','free'],['prepaid/tiny','plan']] as const);
 const work={strategy:'deep' as const,text:'分析和修复',context:200};
 const profile={name:'review',systemPrompt:'review',modelHint:'fast'};
 for (const items of [all,[...all].reverse()]){
  const plan=chooseAuto(work,items,[],rates)!;
  const snapshot={models:items,tiers:rates};
  assert.equal(requireChecked(snapshot,all[2],plan.primary.tier),'plan');
  assert.throws(()=>requireChecked(snapshot,all[3]),/已暂停/);
  assert.throws(()=>requireChecked(snapshot,all[2],'metered'),/已暂停/);
  assert.throws(()=>requireChecked({...snapshot,models:[]},all[2]),/已暂停/);
  assert.equal(plan.primary.id,all[2].id);assert.match(plan.why,/套餐额度/);
  assert.equal(plan.alternate?.id,all[1].id);assert.ok(!plan.upgrade||plan.upgrade.id===all[2].id);
  assert.equal(routeSubagentModel(profile,'check','fast',items,[],null,rates)?.primary.id,all[2].id);
  assert.equal(routeSubagentModel(profile,'check','fast',items,[],all[3].id,rates),null);
 }
 assert.equal(chooseAuto(work,all.slice(0,2),[],rates)?.primary.id,all[1].id);
 assert.equal(chooseAuto(work,[all[0]],[],rates)?.primary.id,all[0].id);
 assert.equal(chooseAuto(work,all,[],new Map()),null);
 assert.equal(chooseAuto({...work,vision:true},[...all,{...all[0],id:'media/image',vision:true}],[],
    new Map([...rates,['media/image','metered']]))?.primary.id,'media/image');
});
