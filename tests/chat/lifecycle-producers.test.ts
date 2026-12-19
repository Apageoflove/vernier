import { approveHooks } from '../../src/chat/user-hooks.ts';
import { createPlugins } from '../../src/plugins/market.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createSupervisor } from '../../src/chat/supervisor.ts';
import { defaultSupervisorPolicy, replaceSupervisorPolicy } from '../../src/chat/supervisor-config.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ChatExtension, ConversationContext, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { AgentSession, type AgentSessionEventListener, ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type JsonObject } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-producers-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

function catalog(faux: FauxProviderHandle): ModelCatalog {
  const info: ModelInfo = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime, id) => {
      assert.equal(id, info.id);
      assert.ok(runtime instanceof ModelRuntime);
      runtime.registerNativeProvider(faux.provider);
      return runtime.getModel('faux', 'faux-1');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

let caseId = 0;
function setup(extensions: ChatExtension[] = [], backup?: FauxProviderHandle) {
  const dir = join(root, `case-${++caseId}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'faux-1', reasoning: true, input: ['text'] }] });
  mkdirSync(runtime, {recursive:true});
  const bus = createEventBus({runtime});
  const emitted: ChatEvent[] = [];
  const emit = bus.emit.bind(bus);
  bus.emit = event => { emitted.push(event); emit(event); };
  const events: ChatEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  const models = catalog(faux);
  if (backup) {
    const secondary = {...models.list()[0]!,id:'backup/m',providerId:'backup',contextWindow:64000};
    const get = models.get, register = models.register;
    models.get = id => id === secondary.id ? secondary : get(id);
    models.register = async (runtime,id) => {
      if (id !== secondary.id) return register(runtime,id);
      assert.ok(runtime instanceof ModelRuntime);
      runtime.registerNativeProvider(backup.provider);
      return runtime.getModel('backup','m');
    };
    settings.engine.fallbackModelId = secondary.id;
    settings.engine.fallbackAfter = 1;
  }
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions, piRetryBaseMs:5 });
  const conversation = engine.createConversation({ project, permission: 'auto-edit' });
  return { runtime, project, faux, bus, events, emitted, store, engine, conversation, settings };
}


test('real session exposes route, windows, active tools, injected rules and executed hooks', async () => {
  const env = setup();
  const id = env.conversation.id;
  try {
    const secret = 'PRIVATE-RULE-CONTENT';
    mkdirSync(join(env.project, '.harness'), { recursive: true });
    writeFileSync(join(env.project, '.harness', 'rules.md'), secret);
    approveHooks(env.runtime, env.store, [], {hooks:{Stop:[{hooks:[{type:'builtin',name:'verify-gate'}]}]}});
    env.faux.setResponses([fauxAssistantMessage('done'), fauxAssistantMessage('ok')]);
    const {turn} = await env.engine.runToCompletion(id, {text:'hello', access:'read'});
    assert.equal(turn.status, 'done');
    const route = env.events.find((e): e is Extract<ChatEvent, { type: 'model_routed' }> => e.type === 'model_routed' && e.payload.trigger === 'turn');
    assert.equal(route?.payload.actualModel, 'faux/faux-1');
    assert.equal(route?.payload.tier, 'legacy');
    assert.equal(route?.payload.trigger, 'turn');
    // Phase B: this fixture's model reports no ladder, so the default `medium` passes straight through and
    // must NOT produce a thinking-level explanation. (A reported ladder that excludes the level would.)
    const thinkingRoutes = env.events.filter((e): e is Extract<ChatEvent, { type: 'model_routed' }> => e.type === 'model_routed' && e.payload.tier === 'thinking');
    assert.equal(thinkingRoutes.length, 0, 'an unreported ladder is not a downgrade; nothing to explain');
    const window = env.events.find(e => e.type === 'context_window_changed');
    assert.equal(window?.payload.rawWindow, 128000);
    assert.equal(window?.payload.threshold, env.store.getConversation(id)?.compactionPolicy?.thresholdTokens);
    const changes = env.events.filter(e => e.type === 'tool_registry_changed');
    assert.ok(changes.some(e => !e.payload.tools.includes('write')));
    assert.ok(changes.at(-1)?.payload.tools.includes('write'));
    const injection = env.events.find(e => e.type === 'injection' && e.payload.source === 'rules');
    assert.ok(injection?.type === 'injection');
    assert.equal(injection.payload.turnId, turn.id);
    assert.equal(injection.payload.tokens, Math.ceil(Buffer.byteLength(secret)/4));
    assert.equal(JSON.stringify(injection).includes(secret), false);
    assert.ok(env.events.some(e => e.type === 'hook_fired' && e.payload.hook === 'Stop'));
    const hook = env.events.find(e => e.type === 'hook_fired');
    assert.equal(hook?.payload.runId, env.store.db.prepare('SELECT id FROM hook_runs ORDER BY sequence LIMIT 1').get()?.id);
    await env.engine.runToCompletion(id, {text:'again',access:'edit'});
    assert.equal(env.events.filter(e => e.type === 'context_window_changed').length, 1);
    assert.equal(env.events.filter(e => e.type === 'tool_registry_changed').length, changes.length);
    const rule = env.bus.replay(id).find(e => e.type === 'injection' && e.payload.source === 'rules');
    assert.deepEqual([rule?.payload.entry, rule?.payload.bytes], ['.harness/rules.md', Buffer.byteLength(secret)]);
  } finally { await env.engine.close(); env.store.db.close(); }
});

test('manual Pi compaction emits the actual start and end estimates', async () => {
  const env = setup();
  try {
    const id = env.conversation.id;
    env.faux.setResponses(['first','second','summary'].map(s => fauxAssistantMessage(s)));
    await env.engine.runToCompletion(id,{text:'hello'});
    await env.engine.runToCompletion(id,{text:'abcdefgh '.repeat(12000)});
    await env.engine.compact(id);
    const events = env.events.filter(e => e.type === 'compaction_start' || e.type === 'compaction_end');
    assert.deepEqual(events.map(e => e.type), ['compaction_start','compaction_end']);
    assert.ok(events[0]?.payload.compactionId);
    assert.equal(events[1]?.payload.compactionId, events[0]?.payload.compactionId);
    assert.ok((events[0]?.payload.beforeTokens ?? 0) > 0);
    assert.equal(events[1]?.payload.afterTokens, env.store.getConversation(id)?.compaction?.estimatedTokensAfter);
  } finally { await env.engine.close(); env.store.db.close(); }
});

test('discover emits scoped tool changes once and reports the returned page size', async () => {
  const plugins = createPlugins(join(root,'plugin-runtime'), root);
  const env = setup([plugins.extension]);
  try {
    plugins.change('gmail','install',{trust:true,config:{token:'private-test-token'}});
    const discover = async () => {
      env.faux.setResponses([fauxAssistantMessage(fauxToolCall('plugin_discover',{plugin:'gmail'}),{stopReason:'toolUse'}),fauxAssistantMessage('ok')]);
      const {turn} = await env.engine.runToCompletion(env.conversation.id,{text:'discover',access:'edit'});
      assert.equal(turn.status,'done');
    };
    await discover();
    await discover();
    plugins.change('gmail','configure',{disabledTools:['send_mail']});
    await discover();
    const snapshots = env.events.filter(e => e.type === 'tool_registry_changed').map(e => e.payload.tools).filter(tools => tools.includes('gmail/list_inbox'));
    assert.deepEqual(snapshots.map(tools => tools.includes('gmail/send_mail')), [true,false]);
    const pages = env.events.filter(e => e.type === 'injection').filter(e => e.payload.source === 'plugin_discover');
    assert.equal(pages.length,3);
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('plugin_discover',{}),{stopReason:'toolUse'}),fauxAssistantMessage('ok')]);
    const {turn} = await env.engine.runToCompletion(env.conversation.id,{text:'discover',access:'edit'});
    assert.ok(env.bus.replay(env.conversation.id).filter(e => e.type === 'injection').filter(e => e.payload.source === 'plugin_discover').some(e => e.payload.turnId === turn.id));
    assert.ok(pages.every(e => e.payload.tokens > 0));
    assert.doesNotMatch(JSON.stringify(pages), /private-test-token/);
  } finally { await env.engine.close(); await plugins.close(); env.store.db.close(); }
});


test('manual compaction failure and PreCompact cancellation keep their observed outcome', async () => {
  const env = setup();
  try {
    const id = env.conversation.id;
    await assert.rejects(env.engine.compact(id));
    const script = join(env.project,'cancel.cjs');
    writeFileSync(script,'process.exit(2)');
    approveHooks(env.runtime,env.store,[],{hooks:{PreCompact:[{hooks:[{type:'command',command:`node "${script}"`}]}]}});
    env.faux.setResponses([fauxAssistantMessage('first'),fauxAssistantMessage('second')]);
    await env.engine.runToCompletion(id,{text:'hello'});
    await env.engine.runToCompletion(id,{text:'abcdefgh '.repeat(12000)});
    await assert.rejects(env.engine.compact(id));
    const ends = env.emitted.filter(e => e.type === 'compaction_end').map(e => e.payload);
    assert.deepEqual(ends.map(p => 'status' in p ? p.status : undefined), ['failed','cancelled']);
    assert.deepEqual(ends.map(p => p.afterTokens), [null,null]);
    const hooks = env.events.filter(e => e.type === 'hook_fired');
    assert.ok(hooks.filter(e => e.payload.hook === 'PreCompact').some(e => e.payload.outcome === 'block'));
    const replay = env.bus.replay(id).filter(e => e.type === 'compaction_end');
    assert.deepEqual(replay.map(e => e.payload.afterTokens), [null,null]);
    assert.deepEqual(replay.map(e => e.payload.status), ['failed','cancelled']);
  } finally { await env.engine.close(); env.store.db.close(); }
});


test('restart reconciles journal-first compaction boundaries twice on disk', async () => {
  for (const ended of [false,true]) {
    const env = setup(), id = env.conversation.id;
    await env.engine.close();
    const payload = {compactionId:'attempt-one', turnId:'owner', beforeTokens:42, afterTokens:null, reason:'manual' as const};
    env.bus.emit({type:'compaction_start',conversationId:id,payload:{...payload,status:'running'}});
    if (ended) {
      const compaction = {compactionId:payload.compactionId,status:'running' as const,reason:payload.reason,at:new Date().toISOString(),attempts:1,successes:0,tokensBefore:42,estimatedTokensAfter:null};
      env.store.saveConversation({...env.conversation,compaction});
      env.bus.emit({type:'compaction_end',conversationId:id,payload:{...payload,status:'success',afterTokens:12}});
    }
    env.store.db.close();
    for (let pass=0; pass<2; pass++) {
      const store = openChatStore(env.runtime), bus = createEventBus({runtime:env.runtime});
      const engine = createChatEngine({runtime:env.runtime,store,bus,models:catalog(env.faux),settings:()=>env.settings});
      try {
        const ends = bus.replay(id).filter(e=>e.type==='compaction_end');
        assert.deepEqual(ends.map(e=>[e.payload.compactionId,e.payload.turnId,e.payload.status]),[['attempt-one','owner',ended?'success':'interrupted']]);
        const record = store.getConversation(id)?.compaction;
        assert.deepEqual([record?.status,record?.attempts,record?.successes,record?.estimatedTokensAfter],[ended?'success':'interrupted',1,Number(ended),ended?12:null]);
      } finally { await engine.close(); store.db.close(); }
    }
  }
});


test('after-turn child rules retain the owner and agree with the child route', async () => {
  const holder: {ctx?:ConversationContext} = {};
  const env = setup([{name:'probe',afterTurn:async ctx=>{holder.ctx=ctx;}}]);
  try {
    mkdirSync(join(env.project, 'nested', '.harness'), { recursive: true });
    writeFileSync(join(env.project, 'nested', '.harness', 'rules.md'),'nested rule');
    writeFileSync(join(env.project,'nested','note.txt'),'data');
    env.faux.setResponses([fauxAssistantMessage('ok')]);
    const {turn} = await env.engine.runToCompletion(env.conversation.id,{text:'hello'});
    assert.ok(holder.ctx);
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('read',{path:'nested/note.txt'}),{stopReason:'toolUse'}),fauxAssistantMessage('ok')]);
    const child = await holder.ctx.spawnChild({systemPrompt:'Read files',prompt:'inspect',modelId:null,tools:['read'],permission:'ask',cwd:env.project});
    assert.equal(child.status,'completed');
    const rows = env.bus.replay(env.conversation.id);
    const route = rows.find(e=>e.type==='model_routed' && e.payload.trigger==='child');
    assert.ok(route);
    assert.notEqual(route.agent_id,'main');
    const rule = rows.find(e=>e.type==='injection' && e.payload.source==='rules' && e.agent_id===route.agent_id);
    assert.equal(rule?.payload.turnId,turn.id);
  } finally {await env.engine.close(); env.store.db.close();}
});

test('post-edit checks count each part sent in the one follow-up', async () => {
  const instruction = 'inspect the result';
  const env = setup([{name:'probe',beforeTurnEnd:()=>instruction}]);
  try {
    writeFileSync(join(env.project,'tsconfig.json'),'{}');
    const bin = join(env.project,'node_modules','typescript','bin');
    mkdirSync(bin,{recursive:true});
    writeFileSync(join(bin,'tsc'),`console.log('a.ts(1,5): error TS2339: sample diagnostic'); process.exit(2)`);
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('write',{path:'a.ts',content:'x();'}),{stopReason:'toolUse'}),fauxAssistantMessage('ok'),fauxAssistantMessage('ok')]);
    const {turn} = await env.engine.runToCompletion(env.conversation.id,{text:'hello',access:'edit'});
    assert.equal(turn.status,'done');
    const parts = env.bus.replay(env.conversation.id).filter(e=>e.type==='injection' && e.payload.source==='followup');
    assert.deepEqual(parts.map(e=>[e.payload.entry,e.payload.turnId]),[['typecheck',turn.id],['extension',turn.id]]);
    assert.equal(parts[1]?.payload.bytes,Buffer.byteLength(instruction));
    assert.doesNotMatch(JSON.stringify(parts),/sample diagnostic|inspect the result/);
  } finally {await env.engine.close(); env.store.db.close();}
});


test('failed automatic compaction reports the active fallback window', async t => {
  const listeners: AgentSessionEventListener[] = [];
  const subscribe = AgentSession.prototype.subscribe;
  t.mock.method(AgentSession.prototype,'subscribe',function(this:AgentSession, listener:AgentSessionEventListener) {
    listeners.push(listener);
    return subscribe.call(this,listener);
  });
  const backup = fauxProvider({provider:'backup',api:'backup-faux',tokensPerSecond:5000,models:[{id:'m',contextWindow:64000}]});
  const env = setup([],backup);
  try {
    env.faux.setResponses(Array.from({length:3},()=>fauxAssistantMessage('',{stopReason:'error',errorMessage:'429 Too Many Requests, retry-after: 1'})));
    backup.setResponses([()=>{
      for (const listener of listeners) listener({type:'compaction_start',reason:'threshold'});
      for (const listener of listeners) listener({type:'compaction_end',reason:'threshold',result:undefined,aborted:false,willRetry:false});
      return fauxAssistantMessage('ok');
    }]);
    await env.engine.runToCompletion(env.conversation.id,{text:'hello'});
    const rows = env.bus.replay(env.conversation.id);
    assert.ok(rows.some(e=>e.type==='model_routed' && e.payload.trigger==='fallback'));
    const paused = rows.find(e=>e.type==='context_window_changed' && e.payload.enabled===false);
    assert.deepEqual([paused?.payload.modelId,paused?.payload.rawWindow,paused?.payload.effectiveWindow],['backup/m',64000,64000]);
    const policy = env.store.getConversation(env.conversation.id)?.compactionPolicy;
    assert.deepEqual([policy?.modelId,policy?.thresholdTokens,policy?.paused],['backup/m',paused?.payload.threshold,true]);
  } finally {await env.engine.close();env.store.db.close();}
});


test('legacy interrupted snapshot closes its journal start exactly once', async () => {
  const env = setup(), id = env.conversation.id;
  await env.engine.close();
  const reason = 'threshold' as const;
  env.bus.emit({type:'compaction_start',conversationId:id,payload:{reason,status:'running',turnId:'legacy-owner',beforeTokens:600,afterTokens:null}});
  const start = env.bus.replay(id).find(e=>e.type==='compaction_start')!;
  env.store.saveConversation({...env.conversation,compaction:{reason,status:'interrupted',at:new Date().toISOString(),attempts:4,successes:2,tokensBefore:600,estimatedTokensAfter:null}});
  env.store.db.close();
  for (let pass=0;pass<2;pass++) {
    const store = openChatStore(env.runtime), bus = createEventBus({runtime:env.runtime});
    const engine = createChatEngine({runtime:env.runtime,store,bus,models:catalog(env.faux),settings:()=>env.settings});
    try {
      const ends = bus.replay(id).filter(e=>e.type==='compaction_end');
      assert.deepEqual(ends.map(e=>[e.payload.compactionId,e.payload.turnId,e.payload.status]),[[start.event_id,'legacy-owner','interrupted']]);
      const record = store.getConversation(id)?.compaction;
      assert.deepEqual([record?.attempts,record?.successes,record?.tokensBefore],[4,2,600]);
    } finally {await engine.close();store.db.close();}
  }
});


test('M1 authenticated discovery survives partial registry loss at round and compaction boundaries', async t => {
  const {McpHost}=await import('../../src/chat/mcp-host.ts');
  let offline = false;
  const probes:string[]=[];
  t.mock.method(McpHost.prototype,'run',async (id:string)=>{
    probes.push(id);
    if (offline && id==='gmail') throw Error('fixture offline');
    return {tools:[{name:'lookup',description:'fixture',inputSchema:{type:'object'}}]};
  });
  const plugins=createPlugins(join(root,'m1-registry'),root);
  const env=setup([plugins.extension]);
  try {
    for(const id of ['gmail','outlook']) plugins.change(id,'install',{trust:true,config:{token:'fixture'}});
    const id=env.conversation.id;
    env.faux.setResponses(['gmail','outlook'].map(plugin=>fauxAssistantMessage(fauxToolCall('plugin_discover',{plugin}),{stopReason:'toolUse'})).concat(fauxAssistantMessage('ok')));
    await env.engine.runToCompletion(id,{text:'discover',access:'edit'});
    offline=true;
    env.faux.setResponses([fauxAssistantMessage('ok'),fauxAssistantMessage('summary')]);
    await env.engine.runToCompletion(id,{text:'abcdefgh '.repeat(12000),access:'edit'});
    const changes=()=>env.emitted.filter(e=>e.type==='tool_registry_changed').map(e=>e.payload);
    assert.ok(changes().some(p=>p.source==='turn_start' && p.removed?.includes('gmail/lookup')));
    assert.ok(!changes().some(p=>p.removed?.includes('outlook/lookup')));
    offline=false;
    await env.engine.compact(id);
    assert.ok(changes().some(p=>p.source==='session_compact' && p.added?.includes('gmail/lookup')));
    plugins.change('gmail','disable',{});
    probes.length=0;
    env.faux.setResponses([fauxAssistantMessage('ok')]);
    await env.engine.runToCompletion(id,{text:'continue',access:'edit'});
    assert.deepEqual(probes,['outlook']);
  } finally {await env.engine.close();await plugins.close();env.store.db.close();}
});


test('M1 post-compaction reread pauses for unchanged contents and allows a newer file', async () => {
  for (const changed of [false,true]) {
    const env=setup();
    try {
      const id=env.conversation.id;
      const fixture=join(env.project,'material.txt');
      const read=()=>fauxAssistantMessage(fauxToolCall('read',{path:'material.txt'}),{stopReason:'toolUse'});
      writeFileSync(fixture,'old constraint');
      env.faux.setResponses([read(),fauxAssistantMessage('recorded'),fauxAssistantMessage('retained'),fauxAssistantMessage('summary includes old constraint')]);
      await env.engine.runToCompletion(id,{text:'inspect',access:'read'});
      await env.engine.runToCompletion(id,{text:'abcdefgh '.repeat(12000),access:'read'});
      await env.engine.compact(id);
      if(changed) writeFileSync(fixture,'new and longer constraint');
      env.faux.setResponses([read(),fauxAssistantMessage('updated')]);
      const {turn}=await env.engine.runToCompletion(id,{text:'continue',access:'read'});
      assert.equal(turn.status,changed?'done':'aborted');
      assert.equal(turn.blocks.filter(b=>b.kind==='tool' && b.status==='done').length,changed?1:0);
    } finally {await env.engine.close();env.store.db.close();}
  }
});

test('supervisor child pins its model and journals explicit lineage without exposing prompts', async () => {
  const env = setup();
  const id = env.conversation.id;
  const child = {
    systemPrompt: 'Read only', prompt: 'PRIVATE CHILD PROMPT', modelId: 'faux/faux-1',
    tools: ['read'], permission: 'ask' as const, cwd: env.project,
  };
  try {
    const ctx = env.engine.extensionContext!(id);
    const execution = { modelId: 'missing/model', tokenLimit: 500, tier: 'T1', reason: 'explicit' };
    await assert.rejects(ctx.spawnChild({ ...child, execution }), /锁定的子代理模型不可用/);
    env.faux.setResponses([fauxAssistantMessage('child output')]);
    const result = await ctx.spawnChild({ ...child, execution: { ...execution, modelId: child.modelId } });
    assert.equal(result.status, 'completed');
    assert.equal(result.modelId, child.modelId);
    assert.equal(result.text, 'child output');
    const payload = { rootRunId: 'root', parentRunId: 'root', runId: 'child', requestId: 'request', turnId: 'turn',
      status: 'completed', tier: 'T1', actualModel: child.modelId, operation: 'settle' };
    env.bus.emit({ type: 'supervisor_run', conversationId: id, payload: { ...payload, internal: child.prompt } as typeof payload });
    const events = env.bus.replay(id);
    assert.deepEqual(events.find(e => e.type === 'supervisor_run')?.payload, payload);
    // Filter by tier: a thinking-level model_routed (Phase B) may precede the supervisor's own T1 route.
    const t1Route = events.find((e): e is typeof e & { type: 'model_routed' } => e.type === 'model_routed' && 'payload' in e && (e.payload as { tier?: string }).tier === 'T1');
    assert.equal((t1Route?.payload as { tier?: string } | undefined)?.tier, 'T1');
    assert.equal(JSON.stringify(events).includes(child.prompt), false);
  } finally { await env.engine.close(); env.store.db.close(); }
});

test('managed child write stops when the lease ends after tool admission', async () => {
  const env = setup();
  let checks = 0;
  try {
    env.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('write', { path: 'owned.txt', content: 'must not persist' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('The lease expired.'),
    ]);
    const child = await env.engine.extensionContext!(env.conversation.id).spawnChild({
      systemPrompt: 'Write only if authorized', prompt: 'make one file', modelId: 'faux/faux-1',
      execution: { modelId: 'faux/faux-1', tokenLimit: 5000, tier: 'T2', reason: 'explicit' },
      tools: ['write'], permission: 'auto-edit', cwd: env.project,
      writeGuard: () => ++checks === 1 ? null : 'lease retired during tool preparation',
    });
    assert.ok(checks >= 2);
    assert.equal(existsSync(join(env.project, 'owned.txt')), false);
    const tool = child.blocks.find(block => block.kind === 'tool');
    assert.match(JSON.stringify(tool), /lease retired during tool preparation/);
  } finally { await env.engine.close(); env.store.db.close(); }
});

test('supervisor dispatch, child-only reporting, wait and journal replay share the engine', async () => {
  const extensions: ChatExtension[] = [];
  const env = setup(extensions);
  const service = createSupervisor({ store: env.store, bus: env.bus, workspace: async () => assert.fail('explorers do not create worktrees') });
  replaceSupervisorPolicy(env.store, 0, { ...defaultSupervisorPolicy(), modelAllowlist: ['faux/faux-1'] });
  extensions.push(service.extension);
  const id = env.conversation.id;
  service.mode(id, true);
  let rootCalls = 0, childCalls = 0;
  const supervise: Extract<Parameters<typeof env.faux.setResponses>[0][number], Function> = context => {
    const tools = context.messages.flatMap(message => message.role === 'system' ? message.toolsAdded ?? [] : []).map(tool => tool.name);
    const call = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
    if (tools.includes('report')) {
      assert.deepEqual(tools.slice().sort(), ['find', 'grep', 'ls', 'read', 'report']);
      childCalls++;
      if (childCalls === 1) return fauxAssistantMessage('Inspection finished');
      if (childCalls === 2) return call('report', { summary: 'Found the fixture', evidence: ['faux file receipt'] });
      return fauxAssistantMessage('Inspection receipt retained');
    }
    rootCalls++;
    assert.ok(tools.includes('spawn_bot') && tools.includes('send') && tools.includes('await') && tools.includes('read_transcript'), JSON.stringify(tools));
    assert.ok(!tools.includes('report'));
    if (rootCalls === 1) return call('spawn_bot', { requestId: 'parent-request-1', tier: 'T1', role: 'explorer',
      task: 'Inspect the fixture', acceptance: 'Show evidence', tokenLimit: 10_000 });
    const runId = service.list(id).runs[0]?.runId;
    assert.ok(runId);
    if (rootCalls === 2) return call('await', { runId, timeoutMs: 5000 });
    if (rootCalls === 3) return call('read_transcript', { runId, limit: 5 });
    return fauxAssistantMessage('Here is the requested receipt.');
  };
  try {
    env.faux.setResponses(Array.from({ length: 10 }, () => supervise));
    const { turn } = await env.engine.runToCompletion(id, { text: 'Inspect the fixture independently' });
    assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
    assert.equal(rootCalls, 4);
    assert.equal(childCalls, 3);
    const saved = service.list(id).runs[0]!;
    assert.equal(saved.status, 'settled');
    assert.equal(saved.parentRunId, saved.rootRunId);
    assert.equal(saved.settlement?.outcome, 'succeeded');
    assert.match(saved.settlement?.result ?? '', /faux file receipt/);
    assert.ok(turn.blocks.some(block => block.kind === 'tool' && block.name === 'read_transcript' && block.result.includes('faux file receipt')));
    assert.ok(env.bus.replay(id).some(event => event.type === 'hook_fired' && event.payload.hook === 'SubagentStop' && event.agent_id === saved.runId));
    assert.ok(env.bus.replay(id).some(event => event.type === 'supervisor_run' && event.payload.runId === saved.runId && event.payload.status === 'settled'));
  } finally { await service.close(); await env.engine.close(); env.store.db.close(); }
});

test('managed child cannot read a sibling project even when coding mode can', async () => {
  const env = setup();
  const outside = join(env.project, '..', 'sibling.txt');
  writeFileSync(outside, 'sibling fixture contents');
  writeFileSync(join(env.project, 'inside.txt'), 'workspace fixture contents');
  const read = (path: string) => fauxAssistantMessage(fauxToolCall('read', { path }), { stopReason: 'toolUse' });
  try {
    env.faux.setResponses([read(outside), read('inside.txt'), fauxAssistantMessage('Finished inspection')]);
    const child = await env.engine.extensionContext!(env.conversation.id).spawnChild({
      systemPrompt: 'Inspect files', prompt: 'Check workspace boundaries', modelId: 'faux/faux-1',
      execution: { modelId: 'faux/faux-1', tokenLimit: 5000, tier: 'T1', reason: 'explicit' },
      tools: ['read'], permission: 'ask', cwd: env.project,
    });
    assert.equal(child.status, 'completed');
    const toolBlocks = child.blocks.filter(block => block.kind === 'tool');
    assert.equal(toolBlocks[0]?.status, 'denied');
    assert.match(toolBlocks[0]?.result ?? '', /只能读取其工作目录/);
    assert.match(toolBlocks[1]?.result ?? '', /workspace fixture contents/);
    assert.ok(!JSON.stringify(child.blocks).includes('sibling fixture contents'));
    env.faux.setResponses([read(outside), fauxAssistantMessage('Finished coding inspection')]);
    const { turn } = await env.engine.runToCompletion(env.conversation.id, { text: 'Read a sibling fixture' });
    assert.ok(turn.blocks.some(block => block.kind === 'tool' && block.result.includes('sibling fixture contents')));
  } finally { await env.engine.close(); env.store.db.close(); }
});


test('supervisor keeps the charged usage and rejects results above the reserved tokens', async () => {
  const extensions: ChatExtension[] = [];
  const env = setup(extensions);
  const service = createSupervisor({ store: env.store, bus: env.bus, workspace: async () => assert.fail('read-only') });
  const id = env.conversation.id;
  replaceSupervisorPolicy(env.store, 0, { ...defaultSupervisorPolicy(), modelAllowlist: ['faux/faux-1'] });
  extensions.push(service.extension);
  service.mode(id, true);
  const call = (name: string, args: JsonObject) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
  let rootCalls = 0, childCalls = 0;
  try {
    env.faux.setResponses(Array.from({ length: 8 }, () => context => {
      const tools = context.messages.flatMap(message => message.role === 'system' ? message.toolsAdded ?? [] : []);
      if (tools.some(tool => tool.name === 'report')) {
        if (++childCalls === 1) return call('report', { summary: 'Done', evidence: ['Observed fixture'] });
        return fauxAssistantMessage('Finished.');
      }
      rootCalls++;
      if (rootCalls === 1) return call('spawn_bot', { requestId: 'limited', tier: 'T1', role: 'explorer',
        task: 'Observe fixture', acceptance: 'Report local evidence', tokenLimit: 1500 });
      if (rootCalls === 2) return call('await', { runId: service.list(id).runs[0]!.runId, timeoutMs: 5000 });
      return fauxAssistantMessage('Checked status.');
    }));
    await env.engine.runToCompletion(id, { text: 'Check total spending.' });
    const run = service.list(id).runs[0]!;
    assert.equal(run.settlement?.outcome, 'failed');
    assert.ok((run.settlement?.actualTokens ?? 0) > run.reservedTokens, JSON.stringify(run));
    assert.equal(childCalls, 2);
  } finally { await service.close(); await env.engine.close(); env.store.db.close(); }
});
