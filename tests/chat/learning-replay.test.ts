/** Exercise the local operator boundary and production replay service without a listening socket. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { setImmediate as nextTick } from 'node:timers/promises';
import { join } from 'node:path';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import { createProjectsService, projectStore } from '../../src/chat/projects.ts';
import type { ChatEngine, Conversation, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';
import type { IncomingMessage } from 'node:http';
import { handleLearningRequest, type LearningService } from '../../src/chat/learning-http.ts';

/** Only the authenticated server can supply a trusted socket and request headers. */
function localRequest(address='127.0.0.1',authorization='Bearer fixture') {
  return {method:'POST',socket:{remoteAddress:address},headers:{authorization}} as IncomingMessage;
}

test('the send adapter preserves normal sends and wraps only an idle local operator turn',async()=>{
  const {sendWithLocalLearning} = await import('../../src/chat/learning-http.ts');
  let busy = false, wrapped = 0, sent = 0;
  const engine = {isBusy:()=>busy,send:async()=>({turnId:String(++sent)})};
  const learning = {localSend<T>(_id:string,fn:()=>Promise<T>){wrapped++;return fn();}};
  const send = (part:Partial<Parameters<ChatEngine['send']>[1]>={},req=localRequest()) =>
    sendWithLocalLearning({engine,learning},req,'a',{text:'hello',...part});
  await send({},localRequest('203.0.113.1'));
  await send({},localRequest('127.0.0.1','Device fake'));
  await send({},localRequest('127.0.0.1',''));
  await send({questionId:'question'});
  await send({planAction:{kind:'approve',turnId:'fake'}});
  await send({text:'  /plan hello'});
  await send({delivery:'followUp'});
  busy=true;
  await send({delivery:'steer'});
  busy=false;
  assert.equal(wrapped,0);
  assert.deepEqual(await send({requestId:randomUUID()}),{turnId:'9'});
  assert.equal(wrapped,1);
  const noBusyProbe = {engine:{send:engine.send},learning};
  assert.deepEqual(await sendWithLocalLearning(noBusyProbe,localRequest(),'a',{text:'still send'}),{turnId:'10'});
  assert.equal(wrapped,1,'missing busy capability cannot authorize replay');
});

/** The workbench server verifies the bearer capability before delegating a local request. */
async function post(service:Partial<LearningService>,body:unknown,method='POST',address='127.0.0.1',authorization='Bearer fixture') {
  let reply:unknown;
  const handled = await handleLearningRequest(service as LearningService,'/api/chat/learning/replay',method,
    {socket:{remoteAddress:address},headers:{authorization}} as IncomingMessage,{
      readJson:async()=>body as Record<string,unknown>, send:async value=>{reply=value;},call:async op=>op(),
      fail(status,message){throw Object.assign(new Error(message),{status});}
    });
  assert.ok(handled);
  return reply;
}

test('replay accepts only a local operator and a fixed action envelope, including on errors',async()=>{
  const calls:unknown[] = [];
  const service = { replay(input:unknown){ calls.push(input); return {enabled:false}; } } as unknown as LearningService;
  const view = {conversationId:'session',action:'view'};
  assert.deepEqual(await post(service,view),{enabled:false});
  for (const extra of [{samples:[]},{secret:'x'},{project:'x'},{key:'x'},{id:'x'},{observations:[]},{action:'activate'},
    {action:'shadow'},{action:'revoke'},{action:'revoke',id:' '},{conversationId:''},{conversationId:null}]) {
    await assert.rejects(post(service,{...view,...extra}),{status:400});
  }
  await assert.rejects(post(service,view,'GET'),{status:405});
  await assert.rejects(post(service,view,'POST','192.0.2.10'));
  await assert.rejects(post(service,view,'POST','127.0.0.1',''));
  assert.deepEqual(calls,[view]);
  await assert.rejects(post({replay:()=>{throw Error('PRIVATE-CONFIG');}},view), (error:Error)=>{
    assert.doesNotMatch(error.message,/PRIVATE-CONFIG/); return true;
  });
});

/** Give the operator two registered projects and an independently revocable directory check. */
async function fixture(t:TestContext) {
  const root = mkdtempSync(join(tmpRoot,'learn-api-')), runtime = join(root,'runtime');
  mkdirSync(runtime);
  const store = openChatStore(runtime), bus = createEventBus();
  const protectedRoots:string[] = [];
  const projects = createProjectsService({runtime,store,protectedRoots:()=>protectedRoots});
  const conversations = ['PRIVATE-alpha','PRIVATE-beta'].map(name=>{
    const project = join(root,name);
    mkdirSync(project);
    projectStore(store.db).insert({path:project});
    const conversation = {id:randomUUID(),origin:'user',project,mode:'chat',permission:'auto-edit',
      createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),title:'PRIVATE-TITLE'} as Conversation;
    store.saveConversation(conversation);
    return conversation;
  });
  const [a,b] = conversations as [Conversation,Conversation];
  const { createLearningReplay } = await import('../../src/chat/learning-replay.ts');
  const open = ()=>createLearningReplay({runtime,store,bus,projects});
  let service = open();
  t.after(async()=>{await service.close();store.db.close();});
  return {a,b,runtime,root,projects,bus,store,protectedRoots,
    get service(){return service;}, async restart(){await service.close(); service=open();},
    view:(c=a)=>service.replay({action:'view',conversationId:c.id}),
    enable:(c=a)=>service.replay({action:'enable',conversationId:c.id})};
}

test('project consent defaults off, checks current membership and origin, and pins the host key across restart',async t=>{
  const f = await fixture(t);
  assert.equal(f.view().enabled,false);
  assert.equal(f.view().pending,0);
  assert.deepEqual(f.view().proposals,[]);
  assert.equal(f.enable().enabled,true);
  assert.equal(f.view(f.b).enabled,false);
  const key = join(f.runtime,'learning-replay.key');
  const bytes = readFileSync(key);
  assert.equal(bytes.length,32);
  await f.restart();
  assert.deepEqual(readFileSync(key),bytes);
  assert.equal(f.view().enabled,true);
  for (const origin of ['bot:local:a','im','cron:job','system','automation:run','']) {
    f.store.saveConversation({...f.a,origin});
    assert.throws(()=>f.enable());
  }
  f.store.saveConversation(f.a);
  f.protectedRoots.push(f.a.project);
  assert.throws(()=>f.enable());
  f.protectedRoots.length=0;
  const row = projectStore(f.store.db).byPath(f.a.project)!;
  projectStore(f.store.db).remove(row.id);
  assert.throws(()=>f.enable());
  assert.doesNotMatch(JSON.stringify(f.view(f.b)),/PRIVATE|learning-replay.key/);
});

test('a pre-existing key alias, a replaced key or missing key metadata never silently creates a new identity',async t=>{
  const f = await fixture(t);
  const original = join(f.root,'outside.key'), key = join(f.runtime,'learning-replay.key');
  writeFileSync(original,Buffer.alloc(32,17),{flag:'wx'});
  linkSync(original,key);
  assert.throws(()=>f.enable());
  assert.deepEqual(readFileSync(original),Buffer.alloc(32,17));
  const g = await fixture(t);
  g.enable();
  const file = join(g.runtime,'learning-replay.key');
  writeFileSync(file,Buffer.alloc(32,43));
  await g.restart();
  assert.throws(()=>g.enable());
  assert.deepEqual(readFileSync(file),Buffer.alloc(32,43));
  const h = await fixture(t);
  h.enable();
  h.store.setState('learning-replay:key-digest',undefined);
  await h.restart();
  assert.throws(()=>h.enable());
});

test('the host assembly attaches the operator actions and drains a pending replay before database close',async t=>{
  const f = await fixture(t);
  await f.service.close();
  const { hostLearningReplay } = await import('../../src/chat/index.ts');
  const hosted = hostLearningReplay({runtime:f.runtime,store:f.store,bus:f.bus,projects:f.projects},
    {reviewEnabled:()=>false} as LearningService);
  assert.equal(hosted.learning.reviewEnabled(),false);
  const enabled = await post(hosted.learning,{conversationId:f.a.id,action:'enable'}) as {enabled:boolean};
  assert.equal(enabled.enabled,true);
  await hosted.learning.localSend(f.a.id,async()=>launch(f,'manual',f.a,false)());
  assert.equal(hosted.learning.replay({conversationId:f.a.id,action:'view'}).busy,true);
  await hosted.close();
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM training_events').get()!.n,0);
  assert.throws(()=>hosted.learning.replay({conversationId:f.a.id,action:'enable'}));
});

/** Persist only the same structured markers the engine writes; any attempt to read narrative content fails. */
function launch(f:Awaited<ReturnType<typeof fixture>>,triggerKind:'manual'|'bot'='manual',c=f.a,local=true) {
  const id = randomUUID(), startedAt = new Date().toISOString();
  const emit = async()=>f.bus.emit({type:'turn_launched',conversationId:c.id,payload:{turnId:id,triggerKind}});
  if (local) void f.service.localSend(c.id,emit);
  else void emit();
  return (mode:'length'|'unknown'|'denied'|'blocked'|'missing'|'done'|'mixed'|'bad-proof'='length')=>{
    const endedAt = new Date().toISOString();
    const turn: Turn = {id,conversationId:c.id,startedAt,endedAt,status:mode==='done'?'done':'incomplete',
      modelId:null,usage:null,undone:false,access:'edit',attachments:[],userText:'PRIVATE-REQUEST',
      blocks:[{kind:'notice',id:mode==='missing'?'notice:delivery':'notice:truncated-output',text:'PRIVATE-PATH'}]};
    if (mode==='denied') turn.blocks.push({kind:'tool',id:'tool:test',name:'write',args:{path:'PRIVATE-PATH'},
      status:'denied',result:'',startedAt,endedAt});
    if (mode==='mixed') turn.messages = [{id,kind:'initial',text:'PRIVATE',attachments:[]},
      {id:randomUUID(),kind:'steer',text:'PRIVATE-REMOTE',attachments:[]}];
    if (mode!=='unknown') f.store.setState('delivery:'+c.id+':'+id,{revision:1,inputDigest:'d'.repeat(64),attempts:0,
      files:[{pathDigest:'b'.repeat(64),before:null,after:null},
        ...(mode==='bad-proof'?[{pathDigest:'a'.repeat(64),before:null,after:'c'.repeat(64),receipt:'f'.repeat(64)}]:[])],
      checks:[],pending:[0],blocked:mode==='blocked'});
    f.store.saveTurn(turn);
    Object.defineProperty(turn,'userText',{get(){throw Error('must not read text');}});
    Object.defineProperty(turn.blocks[0],'text',{get(){throw Error('must not read notices');}});
    f.bus.emit({type:'turn',turn});
  };
}

test('a late steer cannot join an authorized send and a synthetic receipt without a matching tool stays pending',async t=>{
  const f = await fixture(t);
  f.enable();
  launch(f)('mixed');
  assert.equal(f.view().busy,false);
  launch(f)('bad-proof');
  await t.waitFor(()=>assert.equal(f.view().busy,false),{timeout:12000});
  assert.equal(f.view().pending,1);
  assert.deepEqual(f.view().proposals,[]);
});

test('revoking access or disabling the project after the sandbox starts prevents an append', {timeout:19000},async t=>{
  for (const how of ['disable','remove','permission','close']) {
    const f = await fixture(t);
    f.enable();
    launch(f)();
    // Let the serialized job schedule its own immediate before racing the MXC result.
    await Promise.resolve();
    await nextTick();
    assert.equal(f.view().pending,1,how);
    assert.equal(f.view().busy,true,how);
    if (how==='disable') {
      f.service.replay({conversationId:f.a.id,action:'disable'});
      f.enable();
    }
    if (how==='remove') projectStore(f.store.db).remove(projectStore(f.store.db).byPath(f.a.project)!.id);
    if (how==='permission') f.store.saveConversation({...f.a,permission:'ask'});
    if (how==='close') await f.service.close();
    else {
      if (how==='remove') projectStore(f.store.db).insert({path:f.a.project});
      await t.waitFor(()=>assert.equal(f.view().busy,false),{timeout:8000});
    }
    await f.service.close();
    assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM training_events').get()!.n,0,how);
  }
});

/** Hold a send until the test releases it, using the project's ES2023 Promise API. */
function sendGate() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>(done => { resolve = done; });
  assert.ok(resolve);
  return { promise, resolve };
}

test('an idle send started before the grant cannot borrow a later enable or re-enable',async t=>{
  const f = await fixture(t);
  for (const change of ['enable','re-enable']) {
    const ready = sendGate();
    const inFlight = f.service.localSend(f.a.id,async()=>{
      await ready.promise;
      launch(f,'manual',f.a,false)('unknown');
    });
    if (change==='re-enable') f.service.replay({conversationId:f.a.id,action:'disable'});
    f.enable();
    ready.resolve();
    await inFlight;
    assert.equal(f.view().busy,false,change);
    assert.equal(f.view().pending,0,change);
  }
});

test('sandbox failure is retryable after restart without reading history, concurrent retries coalesce', {timeout:17000},async t=>{
  const f = await fixture(t);
  f.enable();
  const exe = process.env.HARNESS_WINDOWS_MXC_EXE!;
  try {
    process.env.HARNESS_WINDOWS_MXC_EXE = join(f.root,'PRIVATE-NO-SUCH-EXECUTOR');
    launch(f)();
    await t.waitFor(()=>assert.equal(f.view().busy,false));
    assert.equal(f.view().pending,1);
    assert.deepEqual(f.view().proposals,[]);
    assert.doesNotMatch(JSON.stringify(f.view()),/PRIVATE/);
  } finally {process.env.HARNESS_WINDOWS_MXC_EXE = exe;}
  await f.restart();
  t.mock.method(f.store,'listTurns',()=>assert.fail('must not scan previous turns'));
  t.mock.method(f.store,'getTurn',()=>assert.fail('must not load a transcript'));
  const retry = ()=>f.service.replay({conversationId:f.a.id,action:'replay'});
  assert.equal(retry().busy,true);
  assert.equal(retry().busy,true);
  await t.waitFor(()=>assert.equal(f.view().busy,false),{timeout:12500});
  assert.equal(f.view().pending,0);
  assert.equal(f.view().proposals.length,1);
});

test('same-origin device, wrong conversation, late async work and second launches cannot borrow a send ticket',async t=>{
  const f = await fixture(t);
  f.enable(); f.enable(f.b);
  launch(f,'manual',f.a,false)('unknown');
  const late = sendGate();
  let detached:Promise<void>|undefined;
  await f.service.localSend(f.a.id,async()=>{
    launch(f,'manual',f.b,false)('unknown');
    detached = late.promise.then(()=>launch(f,'manual',f.a,false)('unknown'));
  });
  late.resolve(); await detached;
  await assert.rejects(f.service.localSend(f.a.id,async()=>{throw Error('cancel');}));
  assert.equal(f.view().busy,false);
  assert.equal(f.view(f.b).busy,false);
  await Promise.all([f.a,f.b].map(c=>f.service.localSend(c.id,async()=>{
    await nextTick();
    launch(f,'manual',c,false)('unknown');
    launch(f,'manual',c,false)('unknown');
  })));
  await t.waitFor(()=>assert.ok(!f.view().busy && !f.view(f.b).busy));
  assert.equal(f.view().pending,1);
  assert.equal(f.view(f.b).pending,1);
  await f.service.localSend(f.a.id,async()=>{
    launch(f,'bot',f.a,false)('unknown');
    launch(f,'manual',f.a,false)('unknown');
  });
  assert.equal(f.view().busy,false);
});

test('no historical scan, no bot, no guessing missing writers or accepting incomplete permission evidence',async t=>{
  const f = await fixture(t);
  const earlier = launch(f);
  f.enable();
  earlier();
  launch(f,'bot')();
  launch(f,'manual',f.b)();
  launch(f)('done');
  assert.equal(f.service.replay({conversationId:f.a.id,action:'replay'}).pending,0);
  for (const mode of ['unknown','denied','blocked','missing'] as const) launch(f)(mode);
  await t.waitFor(()=>assert.equal(f.view().pending,4));
  assert.deepEqual(f.service.replay({conversationId:f.a.id,action:'replay'}).proposals,[]);
  assert.equal(f.view().busy,false);
  assert.equal(f.view(f.b).pending,0);
});

test('a fresh manual truncation reaches real isolated replay once and exposes only a reversible proposal', {timeout:18000},async t=>{
  const f = await fixture(t);
  const start = Date.now();
  f.enable();
  const end = launch(f);
  end(); end();
  assert.equal(f.view().busy,true);
  await t.waitFor(()=>assert.equal(f.view().busy,false),{timeout:13500});
  const view = f.view();
  assert.equal(view.proposals.length,1,view.message);
  const p = view.proposals[0]!;
  assert.deepEqual(Object.keys(p).sort(),'id version expiresAt status reason key before after rollbackPoint sources checks regressions'.split(' ').sort());
  assert.equal(p.version,'delivery-v2');
  assert.equal(p.status,'proposal-only');
  assert.equal(p.key,'resumeMissingOutput');
  assert.equal(p.reason,'output-limit');
  assert.equal(p.sources,1);
  assert.equal(p.regressions,0);
  assert.ok(p.checks>0 && p.before===false && p.after===true);
  assert.equal(typeof p.rollbackPoint,'string');
  assert.ok(p.expiresAt>=start+30*86400000 && p.expiresAt<=Date.now()+30*86400000);
  assert.equal(view.pending,0);
  assert.equal(f.service.replay({conversationId:f.a.id,action:'replay'}).busy,false);
  assert.deepEqual(f.view(f.b).proposals,[]);
  f.enable(f.b);
  assert.throws(()=>f.service.replay({conversationId:f.b.id,action:'revoke',id:p.id}));
  await f.restart();
  assert.equal(f.view().proposals[0]?.id,p.id);
  assert.equal(f.service.replay({conversationId:f.a.id,action:'revoke',id:p.id}).proposals[0]?.status,'revoked');
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM training_events').get()!.n,2);
  const saved = f.store.db.prepare("SELECT json FROM state WHERE key LIKE 'learning-replay:%' UNION ALL SELECT body FROM training_events").all();
  assert.doesNotMatch(JSON.stringify([saved,view]),/PRIVATE|dataBase64|userText|attachments|learning-replay.key|[a-z]:\\\\/i);
});

test('real engine: same-origin device is excluded, then local authenticated send reaches MXC through the host checkpoint', {timeout:18000},async t=>{
  const {sendWithLocalLearning} = await import('../../src/chat/learning-http.ts');
  const f = await fixture(t);
  const faux = fauxProvider({provider:'fixture',api:'faux',tokensPerSecond:100000,models:[{id:'offline',contextWindow:128000}]});
  const info:ModelInfo = {id:'fixture/offline',label:'offline',providerId:'fixture',source:'custom',api:'openai-completions',
    toolCall:true,reasoning:false,vision:false,contextWindow:128000,maxOutputTokens:4800,pricing:null};
  const models = {list:()=>[info],pick:()=>info,get:()=>info,register:async(target:ModelRuntime)=>{
    target.registerNativeProvider(faux.provider);
    return target.getModel('fixture','offline');
  }} as unknown as ModelCatalog;
  const engine = createChatEngine({runtime:f.runtime,store:f.store,bus:f.bus,models,settings:defaultSettings,extensions:[]});
  try {
    const c = engine.createConversation({project:f.a.project,modelId:info.id,permission:'auto-edit'});
    const message = {text:'新建 result.mjs'};
    f.enable(c);
    faux.setResponses([1,2].map(()=>fauxAssistantMessage('已阅读',{stopReason:'length'})));
    const remote = await engine.send(c.id,message);
    await t.waitFor(()=>assert.equal(engine.isBusy?.(c.id),false),{timeout:5000});
    assert.equal(f.store.getTurn(remote.turnId)?.status,'incomplete');
    assert.equal(f.view(c).pending,0);
    assert.equal(f.view(c).busy,false);
    assert.deepEqual(f.view(c).proposals,[]);
    const sent = await sendWithLocalLearning({engine,learning:f.service},localRequest(),c.id,message);
    await t.waitFor(()=>assert.equal(engine.isBusy?.(c.id),false),{timeout:5000});
    assert.ok(f.store.getState('delivery:'+c.id+':'+sent.turnId));
    await t.waitFor(()=>assert.equal(f.view(c).busy,false),{timeout:11500});
    assert.equal(f.view(c).proposals[0]?.reason,'output-limit',JSON.stringify(f.view(c)));
    assert.equal(faux.state.callCount,2);
  } finally {await engine.close();}
});
