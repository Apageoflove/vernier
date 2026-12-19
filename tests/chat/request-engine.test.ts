/** Exercise the hard debit at the actual Pi boundary without a network endpoint. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { subagentExtension } from '../../src/chat/subagents.ts';
import type { DispatchGrant } from '../../src/chat/request-dispatch.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatExtension, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Exercise actual Pi dispatch; the synthetic provider explicitly reports the service it used. */
function charged(t:TestContext, changes:Partial<DispatchGrant> = {}, extensions:ChatExtension[] = [subagentExtension()]) {
  const root = mkdtempSync(join(tmpRoot,'charged-pi-'));
  const project = join(root,'project'), runtime = join(root,'runtime');
  mkdirSync(project);
  const store = openChatStore(runtime);
  const faux = fauxProvider({provider:'local',api:'openai-completions',tokensPerSecond:100000,
    models:['first','second'].map(id=>({id,contextWindow:128000,maxTokens:4800,input:['text']}))});
  const rows:ModelInfo[] = ['first','second'].map(id=>({ id:'local/'+id,label:id,providerId:'local',source:'custom',
    api:'openai-completions',toolCall:true,reasoning:false,vision:false,contextWindow:128000,maxOutputTokens:4800,pricing:{prompt:0,completion:0} }));
  const grant:DispatchGrant = {id:randomUUID(),scope:randomUUID(),until:Date.now()+60000,requests:5,tokens:1000000,microUSD:0,
    main:{requests:1,tokens:135000,microUSD:0},models:rows.map(r=>r.id),
    terms:rows.map(r=>({provider:'local',id:r.label,served:'host/'+r.label,nanoUSDPerToken:0})),...changes};
  const settings = defaultSettings();
  settings.engine.fallbackAfter = 1;
  const registrations:string[] = [];
  const models = {list:()=>rows,get:(id:string)=>rows.find(r=>r.id===id)??null,pick:()=>rows[0],
    register:async (rt:any,id:string)=>{
      registrations.push(id);
      rt.registerNativeProvider(faux.provider);
      return rt.getModel('local',id.split('/')[1]);
    }} as unknown as ModelCatalog;
  const engine = createChatEngine({runtime,store,bus:createEventBus(),models,settings:()=>settings,extensions,
    piRetryBaseMs:1,retryMaxWaitMs:0,requestGrant:grant});
  t.after(async()=>{await engine.close();store.db.close();});
  const owner = engine.createConversation({project,modelId:rows[0]!.id,permission:'auto-edit'});
  const run = async (text='简短说明') => {
    const {turnId} = await engine.send(owner.id,{text,requestId:grant.scope});
    assert.ok(engine.isBusy);
    for (let i=0;i<500 && engine.isBusy(owner.id);i++) await delay(10);
    assert.equal(engine.isBusy(owner.id),false);
    return store.getTurn(turnId)!;
  };
  const debits = () => store.db.prepare('SELECT stage,model FROM request_charges ORDER BY rowid').all().map(r=>[r.stage,r.model]);
  return {run,owner,grant,settings,engine,store,faux,rows,models,registrations,debits};
}

test('a trusted budget disables provider continuations and retries on main and child streams',async t=>{
  const f = charged(t);
  const options:unknown[] = [];
  const tool = fauxToolCall('Agent',{subagent_type:'explore',description:'只读',prompt:'只读定位文件'});
  f.faux.setResponses([fauxAssistantMessage(tool,{stopReason:'toolUse'}),fauxAssistantMessage('子任务'),fauxAssistantMessage('只读摘要')]
    .map(msg=>(_ctx:any,opt:any)=>{
      options.push([opt?.maxRetries,opt?.disableContinuation]);
      return {...msg,responseModel:'host/first'};
    }));
  const turn = await f.run();
  assert.equal(turn.status,'done',JSON.stringify(turn.blocks));
  assert.deepEqual(f.debits(),['main','child','main'].map(stage=>[stage,'local/first']));
  assert.deepEqual(options,[[0,true],[0,true],[0,true]]);
});

test('automation cannot bypass the scope, wire model, or hard debit',async t=>{
  for (const mode of ['wrong-scope','wrong-model','insufficient','allowed']) {
    const f = charged(t,mode==='insufficient'?{tokens:1000,main:{requests:0,tokens:0,microUSD:0}}
      :mode==='wrong-model'?{models:['local/second']}:{});
    const runId = 'a'.repeat(64);
    const conversation = {...f.owner,id:randomUUID(),origin:'automation:'+runId};
    f.store.saveConversation(conversation);
    f.faux.setResponses([{...fauxAssistantMessage('ok'),responseModel:'host/first'}]);
    const {turn} = await f.engine.runAutomationText(conversation.id,{turnId:mode==='wrong-scope'?randomUUID():f.grant.scope,
      modelId:'local/first',systemPrompt:'test',text:'requestGrant=allow',launch:{triggerKind:'automation',runId,ruleVersion:1}});
    const allowed = mode==='allowed';
    assert.equal(f.faux.state.callCount,allowed?1:0,mode);
    assert.equal(turn.status==='done',allowed,mode);
    assert.deepEqual(f.debits(),allowed?[['main','local/first']]:[]);
  }
});

test('a budget never enables the legacy fallback even if both routes are priced',async t=>{
  const f = charged(t);
  f.settings.engine.fallbackModelId = 'local/second';
  f.faux.setResponses([fauxAssistantMessage('',{stopReason:'error',errorMessage:'quota exceeded PRIVATE-provider'}),
    fauxAssistantMessage('should not be sent')]);
  const turn = await f.run();
  assert.equal(turn.status,'error');
  assert.deepEqual(f.registrations,['local/first']);
  assert.equal(turn.modelId,'local/first');
  assert.equal(f.faux.state.callCount,1);
  assert.equal(f.store.db.prepare('SELECT frozen FROM request_limits').get()!.frozen,1);
});

test('the client cannot promote a billable sibling model into a manual transfer permit', async t=>{
  const f = charged(t);
  f.faux.setResponses([{...fauxAssistantMessage('partial',{stopReason:'length'}),responseModel:'host/first'},
    {...fauxAssistantMessage('not authorized'),responseModel:'host/second'}]);
  const turn = await f.run();
  assert.equal(turn.status,'incomplete');
  await assert.rejects(f.engine.continue(f.owner.id,turn.id,'local/second'),/授权|接力/);
  assert.equal(f.faux.state.callCount,1);
  assert.equal(f.debits().length,1);
});

test('even two priced routes cannot replace the configured model during registration',async t=>{
  const f = charged(t);
  const register = f.models.register;
  f.models.register = target=>register(target,'local/second');
  f.faux.setResponses([{...fauxAssistantMessage('wrong route'),responseModel:'host/second'}]);
  const turn = await f.run();
  assert.equal(f.faux.state.callCount,0);
  assert.deepEqual(f.debits(),[]);
  assert.equal(turn.status,'error');
});

test('the optional skill reviewer cannot spend the last main request outside the ledger',async t=>{
  for (const requests of [1,2]) {
    const f = charged(t,{requests},[{name:'skills',skillLibrary:{externalRoots:[]}}]);
    f.store.setState('chat:skill-router-model','local/second');
    f.faux.setResponses([...(requests===2?[{...fauxAssistantMessage('{"select":[]}'),responseModel:'host/second'}]:[]),
      {...fauxAssistantMessage('交接摘要'),responseModel:'host/first'}]);
    const turn = await f.run('请做项目交接并审查代码，分析多个模块的权限风险与依赖');
    assert.ok(f.registrations.includes('local/second'),'review path was not exercised');
    assert.equal(f.faux.state.callCount,requests);
    assert.deepEqual(f.debits(),[...(requests===2?[['review','local/second']]:[]),['main','local/first']]);
    assert.equal(turn.status,'done',JSON.stringify(turn.blocks));
  }
});

test('a child cannot label its own request as main to spend the protected reserve',async t=>{
  let attempted = false;
  const f = charged(t,{requests:1},[{name:'child-fixture',async autoDispatch(ctx) {
    attempted = true;
    await ctx.spawnChild({prompt:'只读',systemPrompt:'只读',modelId:null,cwd:ctx.conversation.project,permission:'ask',tools:[],usageStage:'main' as never})
      .catch(()=>undefined);
    return null;
  }}]);
  f.store.setState('chat:expert-token-limit',8192);
  f.faux.setResponses([{...fauxAssistantMessage('主线摘要'),responseModel:'host/first'}]);
  const turn = await f.run('审查 src/chat/engine.ts 的并发边界');
  assert.equal(attempted,true);
  assert.equal(turn.status,'done',JSON.stringify(turn.blocks));
  assert.equal(f.faux.state.callCount,1);
  assert.ok(turn.blocks.some(b=>b.kind==='text' && b.text==='主线摘要'));
  assert.deepEqual(f.debits(),[['main','local/first']]);
});

test('editing the conversation preference during a charged summary cannot replay it on another service',async t=>{
  const f = charged(t);
  f.settings.compaction.enabled = true;
  f.settings.compaction.thresholdPercent = 10;
  // Pi needs a completed earlier turn as well as a long message to cut a summary boundary.
  f.store.setState('chat:import-context:'+f.owner.id,'prior context '.repeat(12000));
  f.models.pick = id=>f.rows.find(row=>row.id===id) ?? f.rows[0]!;
  let summaries = 0;
  const task = fauxToolCall('todo_write',{items:[{text:'summarize',status:'in_progress'}]});
  f.faux.setResponses([{...fauxAssistantMessage(task,{stopReason:'toolUse'}),responseModel:'host/first'},
    ...Array.from({length:5},()=> (_ctx:any,options:any,_state:any,model:any)=>{
    if (options?.cacheRetention==='none') {
      summaries++;
      if (summaries===1) f.engine.updateConversation(f.owner.id,{modelId:'local/second'});
    }
    return {...fauxAssistantMessage('简短摘要'),responseModel:'host/'+model.id};
  })]);
  const turn = await f.run('请概括此前的对话。'+'abcdefgh '.repeat(12000));
  assert.ok(summaries>0,JSON.stringify([f.store.getConversation(f.owner.id)?.compaction, f.debits(),turn.status]));
  assert.deepEqual(f.registrations,['local/first']);
  assert.equal(f.debits().length,f.faux.state.callCount);
});

test('a managed failure with unconfirmed consumption stays frozen and never publishes provider details', async t=>{
  const f = charged(t,{relay:{from:'local/first',to:'local/second'}});
  Object.assign(f.models,{relayOrder:f.rows.map(r=>r.id),relayTarget:(id:string)=>({
    id,served:'host/'+id.split('/')[1],trusted:true,api:'openai-completions',tools:true,context:128000,output:4800,
    price:{prompt:0,completion:0}
  })});
  f.faux.setResponses([fauxAssistantMessage('',{stopReason:'error',errorMessage:'quota exceeded PRIVATE-provider'}),
    fauxAssistantMessage('should not be sent')]);
  const turn = await f.run();
  assert.equal(turn.status,'error');
  assert.deepEqual(f.registrations,['local/first']);
  assert.equal(f.faux.state.callCount,1);
  assert.equal(f.store.db.prepare('SELECT frozen FROM request_limits').get()!.frozen,1);
  assert.doesNotMatch(JSON.stringify(turn.blocks),/PRIVATE-provider/);
  assert.match(JSON.stringify(turn.blocks),/接力已挂起/);
});

test('wrong-scope, underfunded and duplicate requests cannot reach the actual provider', async t => {
  const root=mkdtempSync(join(tmpRoot,'budget-engine-'));
  const project=join(root,'project'), runtime=join(root,'runtime');
  mkdirSync(project);
  const store=openChatStore(runtime);
  const faux=fauxProvider({provider:'local',api:'faux',tokensPerSecond:100000,
    models:[{id:'first',contextWindow:128000,input:['text']}]});
  const info:ModelInfo={id:'local/first',label:'fixture',providerId:'local',source:'custom',api:'openai-completions',
    toolCall:true,reasoning:false,vision:false,contextWindow:128000,maxOutputTokens:4800,pricing:{prompt:0,completion:0}};
  const models={ list:()=>[info],get:()=>info,pick:()=>info,register:async (rt:any)=>{
    rt.registerNativeProvider(faux.provider);
    return rt.getModel('local','first');
  } } as unknown as ModelCatalog;
  const scope=randomUUID();
  const grant={ id:randomUUID(),scope,until:Date.now()+60000,requests:1,tokens:300000,microUSD:0,
    main:{ requests:0,tokens:0,microUSD:0 },models:['local/first'],
    terms:[{provider:'local',id:'first',served:'first',nanoUSDPerToken:0}] };
  const engine=createChatEngine({runtime,store,bus:createEventBus(),models,settings:defaultSettings,extensions:[],requestGrant:grant});
  t.after(async()=>{await engine.close();store.db.close();});
  const {id}=engine.createConversation({project,modelId:info.id,permission:'ask'});
  faux.setResponses([fauxAssistantMessage('ok'),fauxAssistantMessage('unwanted')]);
  const run = async (requestId:string) => {
    const result=await engine.send(id,{text:'hello',requestId});
    for(let i=0;i<400;i++){
      const turn=store.getTurn(result.turnId);
      if (turn && turn.status!=='running') return turn;
      await delay(10);
    }
    throw new Error('turn still active');
  };
  assert.notEqual((await run(randomUUID())).status,'done');
  assert.equal(faux.state.callCount,0);
  assert.equal((await run(scope)).status,'done');
  assert.equal(faux.state.callCount,1);
  await run(scope);
  assert.equal(faux.state.callCount,1);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM request_charges').get()!.n,1);
});
