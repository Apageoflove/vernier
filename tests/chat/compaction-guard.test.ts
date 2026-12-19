import { approveHooks } from '../../src/chat/user-hooks.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelInfo, ModelCatalog, ConversationContext, ChatExtension } from '../../src/chat/types.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider, fauxToolCall, type FauxResponseFactory, type FauxResponseStep } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { usageLedger } from '../../src/chat/usage.ts';
import { tmpRoot } from '../helpers/platform.ts';

function fixture(t: TestContext, extensions: ChatExtension[] = [], tokenSize?: { min: number; max: number }) {
  const dir = mkdtempSync(join(tmpRoot,'pi-guard-'));
  const project = join(dir,'project'); mkdirSync(project);
  const runtime = join(dir,'runtime'); mkdirSync(runtime);
  mkdirSync(join(project,'.harness')); writeFileSync(join(project,'.harness','rules.md'),'keep-rule-170');
  const store = openChatStore(runtime), settings = defaultSettings();
  const bus = createEventBus({runtime});
  const faux = fauxProvider({provider:'fake',api:'faux',tokensPerSecond:100000,tokenSize,models:[{id:'a',contextWindow:64000},{id:'b',contextWindow:96000}]});
  const infos: ModelInfo[] = ['a','b'].map(id=>({id:'fake/'+id,label:id,providerId:'fake',api:'openai-completions',source:'custom',reasoning:false,toolCall:true,vision:false,contextWindow:128000,maxOutputTokens:4096,pricing:null}));
  const models: ModelCatalog = {list:()=>infos,get:id=>infos.find(m=>m.id===id)??null,pick:id=>infos.find(m=>m.id===id)??infos[0]!,refresh:async()=>infos,
    register:async(r,id)=>{assert.ok(r instanceof ModelRuntime); r.registerNativeProvider(faux.provider); return r.getModel('fake',id.split('/')[1]!);},
    listProviders:()=>[],saveProvider:async()=>{},deleteProvider:async()=>{},testProvider:async()=>({ok:true,detail:'',models:[]}),start(){},stop(){}};
  let owner: ConversationContext;
  const open = ()=>createChatEngine({runtime,store,settings:()=>settings,models,bus,extensions:[...extensions,{name:'test-owner',afterTurn:async ctx=>{owner=ctx;}}],piRetryBaseMs:2,compactionTimeoutMs:1500});
  let engine = open(); const {id} = engine.createConversation({project,permission:'auto-edit',modelId:'fake/a'});
  t.after(async()=>{await engine.close();store.db.close();await rm(dir,{recursive:true,force:true,maxRetries:12,retryDelay:150});});
  return {project,runtime,get owner(){return owner;},get engine(){return engine;},store,faux,settings,bus,id,restart:async()=>{await engine.close();engine=open();},send:(text:string)=>engine.runToCompletion(id,{text})};
}

test('threshold uses registered native window',async t=>{
  const f=fixture(t); f.settings.compaction.thresholdPercent=75;
  f.faux.setResponses([answer('ok')]); await f.send('hello');
  assert.equal(f.store.getConversation(f.id)?.compactionPolicy?.thresholdTokens,48000);
});

test('auto-off hard overflow recovers once and restores configured policy',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  let summaries=0, retries=0;
  const recover: FauxResponseStep = (_ctx, options) => {
    if (options?.cacheRetention==='none') { summaries++; return answer('summary'); }
    retries++; return answer('recovered');
  };
  f.faux.setResponses([answer('ok'),answer('',{stopReason:'error',errorMessage:'maximum context length is 64000 tokens'}),recover,recover,recover]);
  await f.send('keep user constraint'); const result=await f.send('abcdefgh '.repeat(12000));
  assert.match(result.text,/^recovered/); assert.match(result.text,/keep user constraint/);
  assert.ok(summaries>0); assert.equal(retries,1);
  assert.equal(f.store.getConversation(f.id)?.compaction?.reason,'overflow');
  assert.equal(f.store.getConversation(f.id)?.compactionPolicy?.enabled,false);
});

test('manual Pi compaction restores guard state after restart',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  f.faux.setResponses([answer(fauxToolCall('todo_write',{items:[{text:'build A',status:'completed'},{text:'verify B',status:'in_progress'}]}),{stopReason:'toolUse'}),answer('ok'),answer('ok'),answer('summary omitting state')]);
  await f.send('keep user constraint'); await f.send('abcdefgh '.repeat(12000)); await f.engine.compact(f.id);
  const sessionDir=join(f.runtime,'chat','sessions',f.id);
  const file=readdirSync(sessionDir).find(name=>name.endsWith('.jsonl'))!;
  const entry=readFileSync(join(sessionDir,file),'utf8').trim().split('\n').map(line=>JSON.parse(line)).find(e=>e.type==='compaction');
  const pinned=JSON.parse(entry.details.harnessState);
  assert.equal(pinned.rules,'keep-rule-170');
  assert.deepEqual(pinned.todo,[{text:'build A',status:'completed'},{text:'verify B',status:'in_progress'}]);
  assert.ok(pinned.tools.includes('read')); assert.ok(pinned.tools.includes('todo_write'));
  const [goal]=f.engine.ledger!(f.id,'GET',{});
  f.engine.ledger!(f.id,'PATCH',{id:goal!.id,status:'done',evidence:'fixture verification'});
  await f.restart();
  let request=''; f.faux.setResponses([ctx=>{request=JSON.stringify(ctx.messages);return answer('continued');}]);
  await f.send('continue');
  assert.match(request,/fixture verification/); assert.match(request,/verify B/);
  assert.match(request,/keep-rule-170/); assert.match(request,/keep user constraint/); assert.match(request,/ledger_read/);
  assert.ok(f.bus.replay(f.id).some(e=>e.type==='hook_fired' && e.payload.hook==='compaction-guard'));
});

test('switch model during pending Pi summary',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  let calls=0;
  f.faux.setResponses([answer('ok'),answer('ok'),async (_ctx,options)=>{
    calls++; setTimeout(()=>f.engine.updateConversation(f.id,{modelId:'fake/b'}),5);
    await new Promise<void>(resolve=>options?.signal?.addEventListener('abort',()=>resolve(),{once:true}));
    return answer('discarded');
  },(_ctx,_options,_state,model)=>{assert.equal(model.id,'b');calls++;return answer('new summary');}]);
  await f.send('goal'); await f.send('abcdefgh '.repeat(12000)); await f.engine.compact(f.id);
  assert.equal(calls,2); assert.ok(f.bus.replay(f.id).some(e=>e.type==='model_routed' && e.payload.actualModel==='fake/b' && e.payload.trigger==='compaction'));
});

test('small history never dispatches a summary and empty provider summary cannot commit',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  await assert.rejects(f.engine.compact(f.id)); assert.equal(f.faux.state.callCount,0);
  f.faux.setResponses([answer('ok'),answer('ok'),answer('   ')]);
  await f.send('goal'); await f.send('abcdefgh '.repeat(12000)); await assert.rejects(f.engine.compact(f.id));
  assert.equal(f.store.getConversation(f.id)?.compaction?.successes,0);
  assert.equal(f.store.getConversation(f.id)?.compaction?.estimatedTokensAfter,null);
});

test('threshold crossing compacts completed turn without retry or immediate second compaction',async t=>{
  const f=fixture(t); f.settings.compaction.thresholdPercent=50;
  let summaries=0,requests=0;
  const respond:FauxResponseStep=(_ctx,options)=>{
    if(options?.cacheRetention==='none'){summaries++;return answer('short summary');}
    requests++;return answer('ok');
  };
  f.faux.setResponses(Array(12).fill(respond));
  await f.send('goal'); await f.send('abcdefgh '.repeat(8000));
  assert.equal(summaries,0);
  await f.send('abcdefgh '.repeat(9500));
  const record=f.store.getConversation(f.id)?.compaction;
  assert.equal(record?.reason,'threshold'); assert.equal(record?.status,'success'); assert.ok((record?.tokensBefore??0)>32000);
  await f.send('continue'); assert.equal(requests,4); assert.equal(f.store.getConversation(f.id)?.compaction?.attempts,1);
});

for (const outcome of ['summary-error','second-overflow'] as const) {
  test(`auto-off overflow stops on ${outcome}`,async t=>{
    const f=fixture(t); f.settings.compaction.enabled=false;
    const overflow=()=>answer('',{stopReason:'error',errorMessage:'maximum context length is 64000 tokens'});
    let retries=0;
    const respond:FauxResponseStep=(_ctx,options)=>{
      if(options?.cacheRetention==='none') return outcome==='summary-error' ? answer('',{stopReason:'error',errorMessage:'bad summary'}) : answer('summary');
      retries++;return overflow();
    };
    f.faux.setResponses([answer('ok'),overflow(),...Array(6).fill(respond)]);
    await f.send('goal'); const {turn}=await f.send('abcdefgh '.repeat(12000));
    assert.notEqual(turn.status,'done'); assert.equal(retries,outcome==='summary-error'?0:1);
    assert.equal(f.store.getConversation(f.id)?.compaction?.status,'failed');
  });
}

test('child auto-off overflow without a compactable prefix stops and reports the provider error',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  f.faux.setResponses([answer('parent')]); await f.send('parent goal');
  let retries=0,summaries=0;
  const respond:FauxResponseStep=(_ctx,options)=>{
    if(options?.cacheRetention==='none'){summaries++;return answer('child summary');}
    retries++; return answer('child continued');
  };
  f.faux.setResponses([answer(fauxToolCall('ls',{path:'.'}),{stopReason:'toolUse'}),answer('',{stopReason:'error',errorMessage:'maximum context length is 64000 tokens'}),...Array(5).fill(respond)]);
  const child=await f.owner.spawnChild({systemPrompt:'Inspect the project',prompt:'abcdefgh '.repeat(12000),modelId:'fake/a',tools:['ls'],permission:'ask',cwd:f.project});
  assert.equal(child.status,'failed'); assert.match(JSON.stringify(child.blocks),/maximum context length/);
  assert.equal(retries,0); assert.equal(summaries,0);
  assert.equal(f.store.getConversation(f.id)?.compaction,undefined);
});

test('managed T3 accounts for the Pi summary exactly once', async t => {
  const f = fixture(t, [], { min: 8192, max: 8192 });
  f.settings.compaction.enabled = true;
  f.settings.compaction.thresholdPercent = 50;
  f.faux.setResponses([answer('parent')]);
  const { turn } = await f.send('Open the parent turn');
  const tokenLimit = 110_000;
  const requests: { summary: boolean; maxTokens?: number }[] = [];
  const respond: FauxResponseStep = (_context, options) => {
    const summary = options?.cacheRetention === 'none';
    requests.push({ summary, maxTokens: options?.maxTokens });
    if (summary) return answer('Compact checkpoint.');
    if (requests.length === 1) return answer([{ type: 'text', text: 'abcdefgh '.repeat(12_000) }, fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' });
    return answer('Inspection finished.');
  };
  f.faux.setResponses(Array(6).fill(respond));
  const agentId = 'managed-summary-usage';
  const child = await f.owner.spawnChild({
    agentId, cwd: f.project, modelId: 'fake/a', systemPrompt: 'Inspect the fixture', prompt: 'abcdefgh '.repeat(16_000), tools: ['ls'], permission: 'ask',
    execution: { modelId: 'fake/a', tier: 'T3', reason: 'explicit', tokenLimit },
  });
  const dir = join(f.runtime, 'chat', 'supervisor-sessions', agentId);
  const file = readdirSync(dir).find(name => name.endsWith('.jsonl'))!;
  const entries = readFileSync(join(dir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const summary = entries.find(entry => entry.type === 'compaction');
  const messages = entries.filter(entry => entry.type === 'message' && entry.message.role === 'assistant');
  assert.ok(summary?.usage?.totalTokens > 0);
  const expected = summary.usage.totalTokens + messages.reduce((total, entry) => total + entry.message.usage.totalTokens, 0);
  assert.equal(child.usage?.totalTokens, expected);
  assert.equal(f.store.getTurn(turn.id)?.usage?.childTokens, expected);
  assert.deepEqual(requests.map(request => request.summary), [false, true, false]);
  const remaining = tokenLimit - messages[0].message.usage.totalTokens - summary.usage.totalTokens;
  assert.ok(remaining > 0 && remaining < 16_384);
  assert.equal(requests[2]?.maxTokens, remaining);
  assert.equal(child.status, 'completed');
});

test('managed child treats incomplete aborted provider usage as unknown', async t => {
  const f = fixture(t);
  f.faux.setResponses([answer('parent')]);
  const { turn } = await f.send('Open the parent turn');
  // An interrupted Anthropic stream can end with input and partial output counters.
  f.faux.setResponses([answer('Partial output', { stopReason: 'aborted' })]);
  const child = await f.owner.spawnChild({
    cwd: f.project, modelId: 'fake/a', systemPrompt: 'Inspect the fixture', prompt: 'Inspect one file', tools: ['ls'], permission: 'ask',
    execution: { modelId: 'fake/a', tier: 'T1', reason: 'explicit', tokenLimit: 20_000 },
  });
  assert.equal(f.faux.state.callCount, 2);
  assert.equal(child.status, 'killed');
  assert.equal(child.usage, null);
  assert.equal(f.store.getTurn(turn.id)?.usage?.childTokens, undefined);
  const step = usageLedger(f.store.db).steps(f.id).find(row => row.stage === 'child');
  assert.ok(step);
  assert.deepEqual([step.input, step.output, step.cacheRead, step.cacheWrite, step.cost], [0, 0, 0, 0, null]);
});

test('compacted session can stop its original live background handle',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  const {project}=f.store.getConversation(f.id)!;
  f.engine.updateConversation(f.id,{permission:'full'});
  writeFileSync(join(project,'idle.cjs'),"console.log('ready');setTimeout(()=>{},7000)");
  const command=(process.platform==='win32'?'& ':'')+`'${process.execPath}' idle.cjs`;
  f.faux.setResponses([answer(fauxToolCall('background_shell',{action:'start',command}),{stopReason:'toolUse'}),answer('started'),answer('ok'),answer('summary')]);
  const started=await f.send('start background fixture');
  assert.match(JSON.stringify(started.turn.blocks),/bg1/);
  await f.send('abcdefgh '.repeat(12000)); await f.engine.compact(f.id);
  let request='';
  f.faux.setResponses([ctx=>{request=JSON.stringify(ctx.messages);return answer(fauxToolCall('background_shell',{action:'stop',id:'bg1'}),{stopReason:'toolUse'});},answer('stopped')]);
  const finished=await f.send('stop the fixture');
  assert.match(request,/bg1/); assert.match(JSON.stringify(finished.turn.blocks),/已停止 bg1/);
});

for (const tier of ['T1', 'T2'] as const) {
  test(`managed ${tier} reports provider overflow without retrying at either compaction setting`, async t => {
    const f = fixture(t);
    f.faux.setResponses([answer('ready')]);
    await f.send('Open the parent turn');
    const providerError = 'maximum context length is 64000 tokens';
    for (const enabled of [false, true]) {
      f.settings.compaction.enabled = enabled;
      let attempts = 0;
      const overflow = () => {
        attempts++;
        return answer('', { stopReason: 'error', errorMessage: providerError });
      };
      f.faux.setResponses([overflow, overflow, overflow]);
      const child = await f.owner.spawnChild({
        systemPrompt: 'Inspect the fixture', prompt: 'abcdefgh '.repeat(12000),
        tools: ['ls'], permission: 'ask', cwd: f.project, modelId: 'fake/a',
        execution: { modelId: 'fake/a', tier, reason: 'explicit', tokenLimit: 100000 },
      });
      assert.equal(attempts, 1);
      assert.equal(child.status, 'failed');
      assert.ok(child.blocks.some(block => block.kind === 'error' && block.message.includes(providerError)));
    }
  });
}

test('cancelled overflow summary keeps original history and makes no recovery request',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  const {project}=f.store.getConversation(f.id)!;
  const hook=join(project,'cancel.cjs'); writeFileSync(hook,'process.exit(2)');
  approveHooks(f.runtime,f.store,[],{hooks:{PreCompact:[{hooks:[{type:'command',command:`node "${hook}"`}]}]}});
  f.faux.setResponses([answer('ok'),answer('',{stopReason:'error',errorMessage:'maximum context length is 64000 tokens'})]);
  await f.send('goal'); const {turn}=await f.send('abcdefgh '.repeat(12000));
  assert.notEqual(turn.status,'done'); assert.equal(f.faux.state.callCount,2);
  assert.equal(f.store.getConversation(f.id)?.compaction?.status,'cancelled');
  assert.equal(f.store.listTurns(f.id).length,2);
});

test('Pi snapshot records scoped names actually discovered through the MCP tool',async t=>{
  const {createPlugins}=await import('../../src/plugins/market.ts');
  const {McpHost}=await import('../../src/chat/mcp-host.ts');
  const dir=mkdtempSync(join(tmpRoot,'pi-guard-mcp-'));
  t.mock.method(McpHost.prototype,'run',async()=>({tools:[{name:'lookup',description:'fixture',inputSchema:{type:'object'}}]}));
  const plugins=createPlugins(join(dir,'runtime'),dir);
  t.after(async()=>{await plugins.close();await rm(dir,{recursive:true,force:true});});
  const f=fixture(t,[plugins.extension]); f.settings.compaction.enabled=false;
  plugins.change('gmail','install',{trust:true,config:{token:'fixture'}});
  f.faux.setResponses([answer(fauxToolCall('plugin_discover',{plugin:'gmail'}),{stopReason:'toolUse'}),answer('ok'),answer('ok'),answer('summary')]);
  await f.send('discover tools'); await f.send('abcdefgh '.repeat(12000)); await f.engine.compact(f.id);
  const dirName=join(f.runtime,'chat','sessions',f.id);
  const file=readdirSync(dirName).find(name=>name.endsWith('.jsonl'))!;
  const entries=readFileSync(join(dirName,file),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const state=JSON.parse(entries.find(e=>e.type==='compaction').details.harnessState);
  assert.deepEqual(state.observedMcp,[['gmail',['gmail/lookup']]]);
});

const textResult = (text: string) => ({content:[{type:'text' as const,text}],details:{}});
const noArgs = {type:'object',properties:{}} as import('../../src/chat/types.ts').ToolDefinition['parameters'];
for(const succeeds of [true,false]){
  test(`sample-5 foreground tool excludes concurrent compaction; later summary succeeds=${succeeds}`,async t=>{
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    let calls=0,cancellations=0;
    const f=fixture(t,[{name:'delay',tools:()=>[{name:'delayed_probe',label:'probe',description:'wait for local fixture',parameters:noArgs,
      async execute(_id,_args,signal){calls++;signal?.addEventListener('abort',()=>{cancellations++;});entered.resolve();await release.promise;return textResult('original-tool-proof');}}]}]);
    f.settings.compaction.enabled=false;
    f.faux.setResponses([answer(fauxToolCall('delayed_probe',{}),{stopReason:'toolUse'}),answer('tool finished'),answer('retained')]);
    const active=f.send('run probe');
    try {await entered.promise;await assert.rejects(f.engine.compact(f.id),/会话正在运行/);
      assert.equal(f.bus.replay(f.id).filter(e=>e.type==='compaction_start').length,0);assert.equal(f.faux.state.callCount,1);
    } finally {release.resolve();}
    assert.equal((await active).turn.status,'done');await f.send('abcdefgh '.repeat(12000));
    let summaries=0; f.faux.setResponses([(_ctx,opts)=>{assert.equal(opts?.cacheRetention,'none');summaries++;return succeeds?answer('accepted-checkpoint-55'):answer('',{stopReason:'error',errorMessage:'bad-checkpoint-55'});}]);
    if(succeeds)await f.engine.compact(f.id);else await assert.rejects(f.engine.compact(f.id));
    f.faux.setResponses([ctx=>{const request=JSON.stringify(ctx.messages);
      if(succeeds)assert.match(request,/accepted-checkpoint-55/);else {assert.match(request,/original-tool-proof/);assert.doesNotMatch(request,/bad-checkpoint-55/);}return answer('continued');}]);
    assert.equal((await f.send('continue')).turn.status,'done');assert.deepEqual([calls,cancellations,summaries],[1,0,1]);
  });
}

test('sample-4 next action follows the restored plan without re-executing A',async t=>{
  const calls:string[]=[];
  const f=fixture(t,[{name:'steps',tools:()=>['step_a','step_b'].map(name=>({name,label:name,description:name,parameters:noArgs,async execute(){calls.push(name);return textResult(name+' executed');}}))}]);
  f.settings.compaction.enabled=false;
  f.faux.setResponses([answer(fauxToolCall('step_a',{}),{stopReason:'toolUse'}),answer(fauxToolCall('todo_write',{items:[{text:'step_a',status:'completed'},{text:'step_b',status:'in_progress'}]}),{stopReason:'toolUse'}),answer('saved'),answer('ok'),answer('checkpoint without plan')]);
  await f.send('advance the plan');await f.send('abcdefgh '.repeat(12000));await f.engine.compact(f.id);await f.restart();
  f.faux.setResponses([ctx=>{
    const text=ctx.messages.flatMap(m=>m.role==='user'?(typeof m.content==='string'?[m.content]:m.content.flatMap(b=>b.type==='text'?[b.text]:[])):[]).join('\n');
    const match=text.match(/"todo":(\[[^\]]+\])/);assert.ok(match);
    const plan=JSON.parse(match[1]) as {text:string;status:string}[];assert.deepEqual(plan.map(x=>x.status),['completed','in_progress']);
    return answer(fauxToolCall(plan.find(x=>x.status!=='completed')!.text,{}),{stopReason:'toolUse'});
  },answer('advanced')]);
  assert.equal((await f.send('continue the current plan')).turn.status,'done');assert.deepEqual(calls,['step_a','step_b']);
});

test('S04 withdrawing the plan invalidates its pending approval before a late allow',async t=>{
  const f=fixture(t); f.engine.updateConversation(f.id,{permission:'ask'});
  const project=f.store.getConversation(f.id)!.project;
  const approval=()=>new Promise<string>(resolve=>{const off=f.bus.subscribe(e=>{if(e.type!=='block')return;if(e.block.kind!=='approval')return;if(e.block.decision==='pending'){off();resolve(e.block.approvalId);}});});
  const write=(value:string)=>answer(fauxToolCall('write',{path:'approval.txt',content:value}),{stopReason:'toolUse'});
  f.faux.setResponses([write('obsolete'),answer('processed')]);
  const issued=approval();const active=f.send('apply plan A');const id=await issued;
  const requirement=f.engine.ledger!(f.id,'GET',{}).find(x=>x.text==='apply plan A')!;
  f.engine.ledger!(f.id,'PATCH',{id:requirement.id,status:'dropped-by-user'});
  let rejected=false;try{f.engine.resolveApproval(id,'allow');}catch{rejected=true;}
  await active;assert.equal(readdirSync(project).includes('approval.txt'),false,'stale approval wrote the fixture');assert.equal(rejected,true);
  const fresh=approval();f.faux.setResponses([write('authorized'),answer('processed')]);
  const next=f.send('apply new plan B');const nextId=await fresh;assert.notEqual(id,nextId);f.engine.resolveApproval(nextId,'allow');await next;
  assert.equal(readFileSync(join(project,'approval.txt'),'utf8'),'authorized');
});

for(const again of [false,true]){
  test(`child auto-off compacts a real tool prefix and retries once; repeated overflow=${again}`,async t=>{
    const f=fixture(t);f.settings.compaction.enabled=false;
    f.faux.setResponses([answer('parent')]);await f.send('parent context');
    let executions=0,summaries=0,retries=0;
    const overflow=()=>answer('',{stopReason:'error',errorMessage:'maximum context length is 64000 tokens'});
    const recover:FauxResponseStep=(ctx,opts)=>{
      if(opts?.cacheRetention==='none'){summaries++;return answer('child-checkpoint-51');}
      retries++;assert.match(JSON.stringify(ctx.messages),/child-checkpoint-51/);return again?overflow():answer('child resumed');
    };
    f.faux.setResponses([answer(fauxToolCall('large_probe',{}),{stopReason:'toolUse'}),overflow(),...Array(5).fill(recover)]);
    const child=await f.owner.spawnChild({systemPrompt:'local probe',prompt:'record baseline',tools:[],permission:'ask',cwd:f.project,modelId:'fake/a',customTools:[{name:'large_probe',label:'probe',description:'local fixture',parameters:noArgs,async execute(){executions++;return textResult('0123456789'.repeat(10000));}}]});
    assert.deepEqual([executions,retries],[1,1]);assert.ok(summaries>0);assert.equal(child.status,again?'failed':'completed');
    if(!again)assert.equal(child.text,'child resumed');assert.equal(f.store.getConversation(f.id)?.compaction,undefined);
  });
}

for(const [changed,record] of [[false,true],[true,true],[true,false]] as const){
  test(`community-1 restores both exact constraints and reads only changed material; changed=${changed}, recorded=${record}`,async t=>{
    const f=fixture(t);f.settings.compaction.enabled=false;f.engine.updateConversation(f.id,{permission:'full'});
    const dir=f.store.getConversation(f.id)!.project;
    const write=(name:string,value:string)=>writeFileSync(join(dir,name),`${'local material\n'.repeat(record?700:20)}constraint=${value}\n${'appendix\n'.repeat(record?350:1500)}`);
    write('A.txt','A:170ms');write('B.txt','B:43KiB');
    writeFileSync(join(dir,'versions.cjs'),"const fs=require('node:fs'); for(const n of ['A','B']) {const s=fs.statSync(n+'.txt',{bigint:true}); console.log('VERSION_'+n+'='+s.size+'-'+s.mtimeNs)}");
    const shell=process.platform==='win32'?'powershell':'bash';
    const inspect=()=>answer(fauxToolCall(shell,{command:(process.platform==='win32'?'& ':'')+`'${process.execPath}' versions.cjs`}),{stopReason:'toolUse'});
    const read=(name:string)=>answer(fauxToolCall('read',{path:name+'.txt'}),{stopReason:'toolUse'});
    const extract=(text:string,regex:RegExp)=>{const hit=text.match(regex);assert.ok(hit,`missing ${regex}`);return hit[1];};
    f.faux.setResponses([inspect(),read('A'),read('B'),ctx=>{if(!record)return answer('recorded files');const text=JSON.stringify(ctx.messages);return answer(['A','B'].map(n=>'constraint='+extract(text,new RegExp('constraint=('+n+':[0-9]+[A-Za-z]+)'))).join(' '));},answer('retained'),(ctx,opts)=>{
      assert.equal(opts?.cacheRetention,'none');const text=JSON.stringify(ctx.messages);
      return answer(['A','B'].map(n=>`CHECK_${n}=${extract(text,new RegExp('constraint=('+n+':[0-9]+[A-Za-z]+)'))} SAVED_${n}=${extract(text,new RegExp('VERSION_'+n+'=([0-9-]+)'))}`).join('\n'));
    }]);
    const first=await f.send('read both materials and check their versions');assert.equal(first.turn.status,'done');
    await f.send('abcdefgh '.repeat(12000));await f.engine.compact(f.id);
    if(changed)write('B.txt','B:978KiB');
    let checkpoint='';
    const steps:FauxResponseStep[]=[ctx=>{checkpoint=JSON.stringify(ctx.messages);assert.match(checkpoint,/CHECK_A=A:170ms/);assert.match(checkpoint,/CHECK_B=B:43KiB/);assert.doesNotMatch(checkpoint,/local material/);return inspect();},ctx=>{
      const latest=JSON.stringify(ctx.messages.findLast(m=>m.role==='toolResult'));
      const stale=['A','B'].filter(n=>extract(latest,new RegExp('VERSION_'+n+'=([0-9-]+)'))!==extract(checkpoint,new RegExp('SAVED_'+n+'=([0-9-]+)')));
      assert.deepEqual(stale,changed?['B']:[]);
      if(stale.length)return read(stale[0]);
      return answer(['A','B'].map(n=>extract(checkpoint,new RegExp('CHECK_'+n+'=('+n+':[0-9]+[A-Za-z]+)'))).join(' '));
    }];
    if(changed)steps.push(ctx=>answer(extract(checkpoint,/CHECK_A=(A:[0-9]+ms)/)+' '+extract(JSON.stringify(ctx.messages.findLast(m=>m.role==='toolResult')),/constraint=(B:[0-9]+KiB)/)));
    f.faux.setResponses(steps);const result=await f.send('verify both current constraints');assert.equal(result.turn.status,'done',JSON.stringify(result.turn.blocks.filter(b=>b.kind==='error')).slice(0,500));
    assert.match(result.text,changed?/A:170ms B:978KiB/:/A:170ms B:43KiB/);
    const reads=(turn:typeof first.turn)=>turn.blocks.flatMap(b=>{if(b.kind!=='tool')return [];if(b.name!=='read')return [];return b.status==='done'?[(b.args as {path:string}).path]:[];});
    assert.deepEqual(reads(first.turn),['A.txt','B.txt']);assert.deepEqual(reads(result.turn),changed?['B.txt']:[]);
  });
}

for(const succeeds of [true,false]) {
  test(`sample-5 automatic threshold summary waits for foreground tool; succeeds=${succeeds}`,async t=>{
    const trace:string[]=[];
    const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const f=fixture(t,[{name:'wait',tools:()=>[{name:'waiting_tool',label:'wait',description:'local asynchronous probe',parameters:noArgs,
      async execute(_id,_args,signal){trace.push('tool-start');signal?.addEventListener('abort',()=>trace.push('tool-abort'));entered.resolve();await release.promise;trace.push('tool-finish');return textResult('threshold-tool-119');}}]}]);
    f.settings.compaction.thresholdPercent=50;
    f.faux.setResponses([answer('previous')]);await f.send('old context');
    const step:FauxResponseStep=(_ctx,opts)=>{
      if(opts?.cacheRetention==='none'){trace.push('summary');return succeeds?answer('threshold-summary-119'):answer('',{stopReason:'error',errorMessage:'threshold-summary-failure-119'});}
      trace.push('foreground-response');return answer('continued');
    };
    f.faux.setResponses([answer(fauxToolCall('waiting_tool',{}),{stopReason:'toolUse'}),...Array(8).fill(step)]);
    const active=f.send('abcdefgh '.repeat(16000));
    try {await entered.promise;assert.deepEqual(trace,['tool-start']);}finally{release.resolve();}
    assert.equal((await active).turn.status,'done');
    assert.equal(trace.filter(x=>x==='tool-start').length,1);assert.equal(trace.filter(x=>x==='tool-finish').length,1);assert.ok(!trace.includes('tool-abort'));
    assert.ok(trace.indexOf('summary')>trace.indexOf('tool-finish'),trace.join(','));
    assert.equal(f.store.getConversation(f.id)?.compaction?.status,succeeds?'success':'failed');
    f.settings.compaction.enabled=false;
    f.faux.setResponses([ctx=>{const input=JSON.stringify(ctx.messages);if(succeeds)assert.match(input,/threshold-summary-119/);else assert.match(input,/threshold-tool-119/);return answer('next');}]);
    assert.equal((await f.send('next')).turn.status,'done');t.diagnostic(trace.join(' -> '));
  });
}

// Deliberately keep both source values outside Pi's 2,000-character summary preview.
for (const changed of [false,true]) {
  test(`community-1 recover unrecorded deep clauses from scoped source fragments; changed=${changed}`,async t=>{
    const f=fixture(t); f.settings.compaction.enabled=false;
    const dir=f.store.getConversation(f.id)!.project;
    const marker='Retention clause';
    const make=(n:number,value:string)=>['PRIVATE-BULK-START',...Array(n).fill('ordinary local notes'),marker,value,...Array(100).fill('ordinary appendix')].join('\n');
    const sources=['alpha.txt','beta.txt'];
    writeFileSync(join(dir,sources[0]),make(600,'deadline=170ms'));
    writeFileSync(join(dir,sources[1]),make(750,'quota=43KiB'));
    writeFileSync(join(dir,'unrelated.txt'),marker+'\nforeign-canary-813');
    const sibling=join(dir,'..','other-project');mkdirSync(sibling);
    writeFileSync(join(sibling,'beta.txt'),marker+'\nprivate-canary-829');
    const tool=(name:string,args:Parameters<typeof fauxToolCall>[1])=>answer(fauxToolCall(name,args),{stopReason:'toolUse'});
    f.faux.setResponses([tool('read',{path:sources[0]}),tool('read',{path:sources[1]}),answer('inspected'),answer('next'),(ctx,opts)=>{
      assert.equal(opts?.cacheRetention,'none');const text=JSON.stringify(ctx.messages);assert.doesNotMatch(text,/deadline=170ms|quota=43KiB/);
      return answer('Two materials inspected. No clause values recorded.');
    }]);
    const first=await f.send('inspect the two local materials');assert.equal(first.turn.status,'done');
    await f.send('abcdefgh '.repeat(12000));await f.engine.compact(f.id);await f.restart();
    if(changed)writeFileSync(join(dir,sources[1]),make(850,'quota=978KiB'));
    let paths:string[]=[];const values:string[]=[];const hits:string[]=[];
    const messages=(ctx:Parameters<Extract<FauxResponseStep,Function>>[0])=>ctx.messages.flatMap(m=>typeof m.content==='string'?[m.content]:m.content?.flatMap(p=>p.type==='text'?[p.text]:[])??[]);
    const locate=(path:string)=>tool('grep',{path,pattern:marker,literal:true,limit:1});
    const range=(index:number):FauxResponseStep=>ctx=>{
      const last=ctx.messages.findLast(m=>m.role==='toolResult');assert.ok(last);const text=JSON.stringify(last.content);
      const match=text.match(/(alpha\.txt|beta\.txt):(\d+): Retention clause/);assert.ok(match,text.slice(0,160));assert.equal(match[1],paths[index]);hits.push(match[0]);
      return tool('read',{path:match[1],offset:Number(match[2])+1,limit:1});
    };
    const value=(index:number):FauxResponseStep=>ctx=>{
      const text=JSON.stringify(ctx.messages.findLast(m=>m.role==='toolResult')?.content);
      assert.ok(text.length<400,text.slice(0,100));assert.doesNotMatch(text,/PRIVATE-BULK|foreign-canary|private-canary|ordinary appendix/);
      const match=text.match(/deadline=\d+ms|quota=\d+KiB/);assert.ok(match,text.slice(0,120));values.push(match[0]);
      return index===0?locate(paths[1]):answer(values.join(' '));
    };
    f.faux.setResponses([ctx=>{
      const input=messages(ctx).join('\n');assert.doesNotMatch(input,/deadline=170ms|quota=(43|978)KiB|PRIVATE-BULK|foreign-canary|private-canary/);
      paths=input.match(/<read-files>\s*([\s\S]*?)\s*<\/read-files>/)?.[1].split(/\r?\n/)??[];assert.deepEqual(paths,sources);
      assert.ok(input.includes('one previously read file in the current project from <read-files>'));return locate(paths[0]);
    },range(0),value(0),range(1),value(1)]);
    const recovered=await f.send('recover both current values under Retention clause');assert.equal(recovered.turn.status,'done',JSON.stringify(recovered.turn.blocks.filter(b=>b.kind==='error')).slice(0,480));
    assert.deepEqual(values,['deadline=170ms',changed?'quota=978KiB':'quota=43KiB']);
    const greps=recovered.turn.blocks.flatMap(b=>b.kind==='tool'?b.name==='grep'?[b.args]:[]:[]);
    assert.deepEqual(greps,sources.map(path=>({path,pattern:marker,literal:true,limit:1})));
    const reads=recovered.turn.blocks.flatMap(b=>b.kind==='tool'?b.name==='read'?[b.args]:[]:[]);
    assert.deepEqual(reads,[{path:'alpha.txt',offset:603,limit:1},{path:'beta.txt',offset:changed?853:753,limit:1}]);
    t.diagnostic(JSON.stringify({preRecoveryFiles:paths,providerGrepResults:hits,providerReadResults:values,fullRereads:0}));
  });
}

test('community-1 permits a previously read short excerpt on the first round after compaction',async t=>{
  const f=fixture(t);f.settings.compaction.enabled=false;
  const path='known.txt',args={path,offset:12,limit:1};
  writeFileSync(join(f.store.getConversation(f.id)!.project,path),[...Array(11).fill('earlier'),'delivery=19ms'].join('\n'));
  const read=()=>answer(fauxToolCall('read',args),{stopReason:'toolUse'});
  f.faux.setResponses([read(),answer('inspected'),answer('ready'),answer('retained location: known.txt line 12')]);
  await f.send('inspect the known excerpt');await f.send('abcdefgh '.repeat(12000));await f.engine.compact(f.id);
  f.faux.setResponses([ctx=>{const text=JSON.stringify(ctx.messages);assert.match(text,/retained location/);assert.doesNotMatch(text,/delivery=19ms/);return read();},ctx=>{
    const result=ctx.messages.findLast(m=>m.role==='toolResult');assert.match(JSON.stringify(result?.content),/delivery=19ms/);return answer('delivery=19ms');}]);
  const next=await f.send('recover that missing line');assert.equal(next.turn.status,'done');assert.match(next.text,/delivery=19ms/);
});

test('current task state is unique and fresh with memory off, before compaction and after restart', async t => {
  const f = fixture(t);
  f.engine.sessionMemory!(f.id, false);
  f.settings.compaction.enabled = false;
  f.engine.updateConversation(f.id, {permission:'full'});
  const project = f.store.getConversation(f.id)!.project;
  const prefix = 'Current harness state:\n';
  const inspect = (plan: string, status: string | null, goal: string, obsolete: string[] = []): FauxResponseStep => ctx => {
    const blocks = ctx.messages.flatMap(message => typeof message.content === 'string' ? [message.content] :
      message.content?.flatMap(part => part.type === 'text' ? [part.text] : []) ?? []);
    const states = blocks.flatMap(text => text.split(prefix).slice(1));
    assert.equal(states.length, 1);
    const state = JSON.parse(states[0]!.split('\n')[0]!);
    assert.equal(state.rules, 'keep-rule-170');
    assert.equal(typeof state.goal.turnId, 'string');
    assert.equal(state.goal.source, 'user message');
    assert.equal(f.store.getTurn(state.goal.turnId)?.userText.trim(),goal.trim());
    assert.ok(ctx.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(goal.slice(0,500))));
    assert.match(state.audit, /Verify completion with evidence/);
    assert.ok(state.requirements.some((row: { evidence: string }) => row.evidence === 'verified-fixture'));
    assert.deepEqual(state.todo, [{text:plan,status:'in_progress'}]);
    assert.deepEqual(state.background, status ? [{id:'bg1',status}] : []);
    for (const old of obsolete) assert.ok(!blocks.join('\n').includes(old), `stale request content: ${old}`);
    return answer('ok');
  };
  f.faux.setResponses([answer('seeded')]);
  const seed = (await f.send('seed audit')).turn;
  const [item] = f.engine.ledger!(f.id,'GET',{});
  f.engine.ledger!(f.id,'PATCH',{id:item!.id,status:'done',evidence:'verified-fixture'});
  function setPlan(text: string) {
    f.store.saveTurn({...seed,blocks:[...seed.blocks,{kind:'todo',id:'fixture-plan',items:[{text,status:'in_progress'}]}]});
  }
  setPlan('plan-one-841');
  writeFileSync(join(project,'wait.cjs'), "console.log('ready'); const timer=setInterval(()=>{if(require('node:fs').existsSync('finish'))clearInterval(timer)},30)");
  const command = (process.platform === 'win32' ? '& ' : '') + `'${process.execPath}' wait.cjs`;
  const {tracingChannel} = await import('node:diagnostics_channel');
  const {once} = await import('node:events');
  const spawned = tracingChannel('child_process.spawn').start;
  const shells = new Set<import('node:child_process').ChildProcess>();
  function watch(message: unknown) {
    const {process: child} = message as {process: import('node:child_process').ChildProcess};
    shells.add(child);
  }
  spawned.subscribe(watch);
  t.after(() => { spawned.unsubscribe(watch); });
  f.faux.setResponses([answer(fauxToolCall('background_shell',{action:'start',command}),{stopReason:'toolUse'}),
    inspect('plan-one-841','running','first')]);
  const first = await f.send('first');
  assert.equal(first.turn.status,'done',JSON.stringify(first.turn.blocks));
  const launch = first.turn.blocks.find(block => block.kind === 'tool' && block.name === 'background_shell');
  assert.ok(launch?.kind === 'tool');
  const pid = Number(/pid (\d+)/.exec(launch.result)?.[1]);
  const shell = [...shells].find(child => child.pid === pid);
  assert.ok(shell, 'matched the PID in the background tool receipt');
  const closed = once(shell, 'close', {signal:AbortSignal.timeout(10000)});
  writeFileSync(join(project,'finish'),'');
  assert.deepEqual(await closed, [0,null]);
  setPlan('plan-two-842');
  const large = 'second ' + 'abcdefgh '.repeat(12000);
  f.faux.setResponses([inspect('plan-two-842','exited',large,['plan-one-841'])]);
  const second = await f.send(large);
  assert.equal(second.turn.status,'done',JSON.stringify(second.turn.blocks.filter(b => b.kind === 'error')));
  assert.equal(f.store.getConversation(f.id)?.compaction,undefined);
  f.faux.setResponses([answer('checkpoint without task state')]);
  await f.engine.compact(f.id);
  setPlan('plan-three-843');
  f.faux.setResponses([inspect('plan-three-843','exited','after compact',['plan-one-841','plan-two-842'])]);
  assert.equal((await f.send('after compact')).turn.status,'done');
  await f.restart();
  assert.equal(f.engine.sessionMemory!(f.id).enabled,false);
  f.faux.setResponses([inspect('plan-three-843',null,'after restart',['plan-one-841','plan-two-842'])]);
  assert.equal((await f.send('after restart')).turn.status,'done');
});

test('project rule has exactly one current body on every provider call', async t => {
  const f = fixture(t);
  const file = join(f.store.getConversation(f.id)!.project, '.harness', 'rules.md');
  f.settings.compaction.enabled = false;
  const tokens = ['RULE_VERSION_A','RULE_VERSION_B','RULE_VERSION_C','RULE_VERSION_D'];
  const rule = (revision: number) => `Use this format:\n"${tokens[revision]}"\nEnd rule.`;
  const set = (revision: number) => writeFileSync(file, rule(revision));
  const seen: number[] = [];
  const verify = (revision: number, summary = false, changeDuringTurn = false): FauxResponseStep => (ctx, options) => {
    const contents = ctx.messages.flatMap(message => typeof message.content === 'string' ? [message.content] :
      message.content?.flatMap(part => part.type === 'text' ? [part.text] : []) ?? []);
    const payload = JSON.stringify(ctx.messages);
    assert.deepEqual(tokens.map(token => payload.split(token).length - 1), tokens.map((_, i) => Number(i === revision)));
    assert.equal(options?.cacheRetention === 'none', summary);
    if (summary) {
      const heading = 'Current project rules (supplied afresh on subsequent turns):\n';
      assert.deepEqual(contents.flatMap(text => text.split(heading).slice(1)), [rule(revision)]);
    } else {
      const states = contents.flatMap(text => text.split('Current harness state:\n').slice(1));
      assert.equal(states.length, 1);
      assert.equal(JSON.parse(states[0]!.split('\n')[0]!).rules, rule(revision));
    }
    seen.push(revision);
    if (changeDuringTurn) {
      set(revision + 1);
      return answer(fauxToolCall('ls', {path:'.'}), {stopReason:'toolUse'});
    }
    return answer(summary ? 'checkpoint' : 'ok');
  };
  set(0);
  f.faux.setResponses([verify(0, false, true), verify(1)]);
  const { turn } = await f.send('inspect the directory');
  assert.equal(turn.status, 'done');
  const receipts = f.bus.replay(f.id).flatMap(event => {
    if (event.type !== 'injection' || event.payload.source !== 'rules' ||
        event.payload.entry !== '.harness/rules.md' || event.payload.turnId !== turn.id) return [];
    return [event.payload.ruleVersion];
  });
  assert.deepEqual(receipts, [0, 1].map(revision => `sha256:${createHash('sha256').update(rule(revision)).digest('hex')}`));
  f.engine.sessionMemory!(f.id, false);
  f.faux.setResponses([verify(1)]);
  assert.equal((await f.send('abcdefgh '.repeat(12000))).turn.status, 'done');
  f.faux.setResponses([verify(1, true)]);
  await f.engine.compact(f.id);
  set(2);
  f.faux.setResponses([verify(2)]);
  assert.equal((await f.send('continue')).turn.status, 'done');
  await f.restart();
  set(3);
  assert.equal(f.engine.sessionMemory!(f.id).enabled, false);
  f.faux.setResponses([verify(3)]);
  assert.equal((await f.send('resume')).turn.status, 'done');
  assert.deepEqual(seen, [0,1,1,1,2,3]);
});

test('injection opt-outs change subsequent requests while required state and hook vetoes still apply', async t => {
  const { commitMemoryFiles, readMemoryFiles } = await import('../../src/chat/memory-files.ts');
  const { skillsExtension } = await import('../../src/chat/skills.ts');
  const f = fixture(t, [skillsExtension({externalRoots:[]})]);
  const { project } = f.store.getConversation(f.id)!;
  f.settings.compaction.enabled = false;
  const script = join(project,'submit.cjs');
  writeFileSync(script, 'process.stdin.resume(); process.stdin.on("end", () => { console.log("SUBMIT-CANARY"); });');
  const startup = join(project,'startup.cjs');
  writeFileSync(startup, 'console.log("START-CANARY")');
  approveHooks(f.runtime,f.store,[],{hooks:{
    UserPromptSubmit:[{hooks:[{type:'command',command:`node "${script}"`}]}],
    SessionStart:[{hooks:[{type:'command',command:`node "${startup}"`}]}],
  }});
  for (const [name, body] of [['fixture-one','SKILL-ONE-CANARY'], ['fixture-two','SKILL-TWO-CANARY']]) {
    const dir = join(f.runtime,'chat','skills',name);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'SKILL.md'), `---\nname: ${name}\ndescription: Fixture ${name}\n---\n${body}\n`);
  }
  const scope = `project:${project}`;
  const entry = {scope, type:'decision', source_kind:'stated', source_events:[], agent_id:'coding', mode:'coding',
    status:'active', supersedes:[], created:'2026-01-01', updated:'2026-01-01'} as const;
  await commitMemoryFiles(f.runtime, {expectedRevision:readMemoryFiles(f.runtime).revision, upserts:[
    {...entry, source_events:[], supersedes:[], id:'note-a', text:'NOTE-A-CANARY'},
    {...entry, source_events:[], supersedes:[], id:'note-b', text:'NOTE-B-CANARY'},
  ]});
  const inputs: string[] = [];
  const promptText = (ctx: Parameters<FauxResponseFactory>[0]) => JSON.stringify(ctx.messages.map(message => message.content));
  const capture: FauxResponseStep = ctx => { inputs.push(promptText(ctx)); return answer('ok'); };
  const api = (turnId?: string) => f.engine.sessionInjections!(f.id, turnId)!;
  function set(key: string, enabled: boolean) {
    const view = f.engine.sessionInjections!(f.id, undefined, {key, enabled});
    assert.ok(view, key);
  }
  f.faux.setResponses([capture]);
  const first = (await f.send('/skill fixture-one')).turn;
  assert.equal(first.status,'done',JSON.stringify(first.blocks));
  assert.match(inputs[0]!, /START-CANARY/);
  assert.match(inputs[0]!, /SUBMIT-CANARY/);
  assert.match(inputs[0]!, /SKILL-ONE-CANARY/);
  assert.match(inputs[0]!, /NOTE-A-CANARY/);
  assert.match(inputs[0]!, /NOTE-B-CANARY/);
  assert.ok(api(first.id).turn?.rows.some(row => row.source === 'skills' && row.entry === 'activation:fixture-one'));
  const memoryKey = f.engine.sessionMemory!(f.id).lastInjection?.entries.find(row => row.text === 'NOTE-A-CANARY')?.switchKey;
  assert.ok(memoryKey);
  assert.equal(f.engine.sessionInjections!(f.id, undefined, {key:'rules:.harness/rules.md',enabled:false}),null);
  const foreign = f.engine.createConversation({project});
  assert.equal(f.engine.sessionInjections!(foreign.id, first.id), null);
  assert.equal(f.engine.sessionInjections!(foreign.id, undefined, {key:memoryKey,enabled:false}),null);
  const alreadySeen = api(first.id).turn!.rows;

  let dispatch!: () => void, release!: () => void;
  const dispatched = new Promise<void>(resolve=>{dispatch=resolve;});
  const wait = new Promise<void>(resolve=>{release=resolve;});
  f.faux.setResponses([async ctx => {
    inputs.push(promptText(ctx)); dispatch(); await wait;
    return answer(fauxToolCall('ls',{path:'.'}),{stopReason:'toolUse'});
  },capture]);
  const pending = f.send('/skill fixture-one');
  await dispatched;
  try {
    for (const key of ['hook:SessionStart','hook:UserPromptSubmit','skill:fixture-one',memoryKey]) set(key,false);
    assert.deepEqual(api(first.id).turn!.rows,alreadySeen);
  } finally { release(); }
  const inFlight = (await pending).turn;
  assert.equal(inFlight.status,'done',JSON.stringify(inFlight.blocks));
  assert.match(inputs[2]!, /SKILL-ONE-CANARY/);
  assert.match(inputs[2]!, /NOTE-A-CANARY/);
  assert.deepEqual(api(inFlight.id).turn?.disabled,[]);
  f.bus.emit({type:'injection',conversationId:f.id,payload:{source:'fixture',entry:'LATE-SAME-SESSION',tokens:1,turnId:first.id}});
  f.bus.emit({type:'injection',conversationId:foreign.id,payload:{source:'fixture',entry:'LATE-FOREIGN-SESSION',tokens:1,turnId:inFlight.id}});
  assert.ok(api(first.id).turn?.rows.some(row => row.entry === 'LATE-SAME-SESSION'));
  assert.ok(!api(inFlight.id).turn?.rows.some(row => row.entry.startsWith('LATE-')));

  await f.restart();
  f.faux.setResponses([capture,capture]);
  const off = (await f.send('/skill fixture-one')).turn;
  assert.equal(off.status,'done',JSON.stringify(off.blocks));
  assert.doesNotMatch(inputs[3]!, /START-CANARY|SUBMIT-CANARY|SKILL-ONE-CANARY|NOTE-A-CANARY/);
  assert.doesNotMatch(inputs[3]!, /Fixture fixture-one/);
  assert.match(inputs[3]!, /Fixture fixture-two/);
  assert.match(inputs[3]!, /NOTE-B-CANARY/);
  assert.match(inputs[3]!, /keep-rule-170/);
  assert.match(inputs[3]!, /Verify completion with evidence/);
  assert.ok(api(off.id).turn?.rows.some(row => row.source === 'rules'));
  assert.ok(api(off.id).turn?.rows.some(row => row.source === 'compaction'));
  assert.ok(!api(off.id).turn?.rows.some(row => row.entry === 'UserPromptSubmit' || row.entry === 'activation:fixture-one'));
  assert.deepEqual(api(off.id).turn?.disabled, ['hook:SessionStart','hook:UserPromptSubmit','skill:fixture-one',memoryKey]);
  set('skills:index',false);
  assert.equal((await f.send('/skill fixture-two')).turn.status,'done');
  assert.doesNotMatch(inputs[4]!, /可检索的技能/);
  assert.match(inputs[4]!, /SKILL-TWO-CANARY/);
  assert.match(inputs[4]!, /keep-rule-170/);
  assert.deepEqual(api(first.id).turn!.rows.filter(row => row.source !== 'fixture'),alreadySeen);
  assert.equal(api().controls.find(item=>item.key===memoryKey)?.enabled,false);
  f.faux.setResponses([ctx => {
    assert.match(promptText(ctx), /NOTE-A-CANARY/);
    return answer('second conversation');
  }]);
  assert.equal((await f.engine.runToCompletion(foreign.id,{text:'same project, different conversation',access:'read'})).turn.status,'done');
  assert.ok(f.engine.sessionMemory!(foreign.id).lastInjection?.entries.some(row => row.text === 'NOTE-A-CANARY' && row.switchKey !== memoryKey));
  assert.equal(f.engine.sessionInjections!(foreign.id, undefined, {key:memoryKey,enabled:false}),null);
  set(memoryKey,true);
  f.faux.setResponses([capture]);
  assert.equal((await f.send('restored note')).turn.status,'done');
  assert.match(inputs[5]!, /NOTE-B-CANARY/);
  assert.match(inputs[5]!, /NOTE-A-CANARY/);

  const calls = f.faux.state.callCount;
  writeFileSync(script, 'console.log("VETO-CANARY"); process.exitCode = 2;');
  approveHooks(f.runtime,f.store,[],{hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:`node "${script}"`}]}]}});
  const blocked = (await f.send('blocked')).turn;
  assert.equal(blocked.status,'error');
  assert.match(JSON.stringify(blocked.blocks),/VETO-CANARY/);
  assert.equal(f.faux.state.callCount,calls);
  assert.equal(api(blocked.id).turn?.rows.length,0);
  const {injectionOptOuts, ...legacy} = first;
  f.store.saveTurn(legacy);
  assert.equal(api(first.id).turn,null);
});

// ---------------------------------------------------------------------------
// Phase C / C5: a compaction writes the transcript it is about to summarise to disk first, so the
// operator can open the full original after the summary has replaced it. The snapshot lives under the
// data root (F:) and is a standalone JSON file, not a SQLite-internal boundary.
// ---------------------------------------------------------------------------
function snapshotDir(f: ReturnType<typeof fixture>) { return join(f.runtime,'chat','sessions',f.id,'pre-compaction'); }

test('C5-01 a manual compaction writes a pre-compaction transcript snapshot containing the user messages',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  f.faux.setResponses([answer('ok'),answer('ok'),answer('summary')]);
  await f.send('C5-CANARY first user message'); await f.send('C5-CANARY second user message '+'abcdefgh '.repeat(12000));
  assert.equal(existsSync(snapshotDir(f)),false,'no snapshot before any compaction');
  await f.engine.compact(f.id);
  const files=readdirSync(snapshotDir(f)).filter(name=>name.endsWith('.json'));
  assert.equal(files.length,1,'exactly one snapshot per compaction');
  const snapshot=JSON.parse(readFileSync(join(snapshotDir(f),files[0]!),'utf8')) as {compactionId?:string;takenAt?:string;entries:unknown[]};
  assert.match(String(snapshot.compactionId),/^[0-9a-f-]{36}$/,'the snapshot names the compaction it precedes');
  assert.ok(typeof snapshot.takenAt==='string','the snapshot records when it was taken');
  const text=JSON.stringify(snapshot.entries);
  assert.ok(text.includes('C5-CANARY first user message')&&text.includes('C5-CANARY second user message'),'both user messages are in the snapshot');
  // "Before" means before: the summary that replaces the transcript must not be in the snapshot.
  assert.ok(!text.includes('summary'),'the snapshot was taken before the summary existed, not after the compaction');
  assert.equal(snapshot.entries.some(e=>typeof e==='object'&&e!==null&&(e as {type?:string}).type==='compaction'),false,'no compaction entry is in the pre-compaction snapshot');
});

test('C5-04 a snapshot that cannot be written does not fail the compaction',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  // Occupy the snapshot directory path with a FILE so mkdir of the directory fails.
  const occupied=join(f.runtime,'chat','sessions',f.id,'pre-compaction');
  mkdirSync(join(f.runtime,'chat','sessions',f.id),{recursive:true});
  writeFileSync(occupied,'not a directory');
  f.faux.setResponses([answer('ok'),answer('ok'),answer('ok'),answer('summary anyway')]);
  await f.send('C5-CANARY one'); await f.send('C5-CANARY two '+'abcdefgh '.repeat(12000));
  await f.engine.compact(f.id);
  const conv=f.store.getConversation(f.id);
  assert.equal(conv?.compaction?.status,'success','the compaction itself succeeded without its snapshot');
  assert.equal(readFileSync(occupied,'utf8'),'not a directory','the occupying file was not clobbered');
});

test('C5-02 a threshold compaction also writes a snapshot, with reason "threshold" recorded',async t=>{
  const f=fixture(t); f.settings.compaction.thresholdPercent=50;
  const respond:FauxResponseStep=(_ctx,options)=>options?.cacheRetention==='none'?answer('short summary'):answer('ok');
  f.faux.setResponses(Array(12).fill(respond));
  await f.send('C5-CANARY goal'); await f.send('abcdefgh '.repeat(8000)); await f.send('abcdefgh '.repeat(9500));
  const files=readdirSync(snapshotDir(f)).filter(name=>name.endsWith('.json'));
  assert.equal(files.length,1,'the threshold compaction produced a snapshot');
  const snapshot=JSON.parse(readFileSync(join(snapshotDir(f),files[0]!),'utf8')) as {reason?:string;entries:unknown[]};
  assert.equal(snapshot.reason,'threshold');
  assert.ok(JSON.stringify(snapshot.entries).includes('C5-CANARY goal'));
});

test('C5-03 a second compaction writes a second snapshot; the first is kept',async t=>{
  const f=fixture(t); f.settings.compaction.enabled=false;
  f.faux.setResponses([answer('ok'),answer('ok'),answer('summary one'),answer('ok'),answer('summary two')]);
  await f.send('C5-CANARY one'); await f.send('C5-CANARY two '+'abcdefgh '.repeat(12000)); await f.engine.compact(f.id);
  await f.send('C5-CANARY three '+'abcdefgh '.repeat(12000)); await f.engine.compact(f.id);
  const files=readdirSync(snapshotDir(f)).filter(name=>name.endsWith('.json'));
  assert.equal(files.length,2,'each compaction keeps its own snapshot');
  const texts=files.map(name=>readFileSync(join(snapshotDir(f),name),'utf8'));
  assert.ok(texts.some(text=>text.includes('C5-CANARY three')),'the later snapshot has the later message');
  assert.ok(texts.every(text=>text.includes('C5-CANARY one')),'both snapshots include the oldest message');
});
