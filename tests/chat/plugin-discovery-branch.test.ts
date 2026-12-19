import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { createPlugins } from '../../src/plugins/market.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxProvider, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const server = `import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const tools = Array.from({length:50}, (_, i) => ({name:'op_'+i, description:'schema_marker_'+i+'_end',inputSchema:{type:'object'}}));
for await (const line of createInterface({input:process.stdin})) {
  const m = JSON.parse(line); if (m.id == null) continue;
  if (m.method === 'tools/call') appendFileSync(process.argv[2], m.params.name+'\\n');
  const result = m.method === 'initialize' ? {protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}} : m.method === 'tools/list' ? {tools} : {content:[{type:'text',text:'executed'}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
}`;

test('voices-7 scopes returned schemas and MCP execution to the active discovery lineage', async t => {
  const root = mkdtempSync(join(tmpRoot,'voices-7-'));
  const pkg = join(root,'project'), runtime = join(root,'runtime'), log = join(root,'executions');
  mkdirSync(join(pkg,'.codex-plugin'),{recursive:true});
  const program = join(pkg,'fixture.mjs');
  writeFileSync(program,server);
  const plugin = 'scope-fixture';
  writeFileSync(join(pkg,'.codex-plugin/plugin.json'),JSON.stringify({name:plugin,mcpServers:{demo:{command:process.execPath,args:[program,log]}}}));
  const market = createPlugins(runtime,root);
  market.import(pkg,market.inspect(pkg).hash,true);
  const revision = market.list().find(p => p.id === plugin)!.revision!;
  const store = openChatStore(runtime), bus = createEventBus(), settings = defaultSettings();
  const faux = fauxProvider({provider:'faux',api:'faux',tokensPerSecond:50000,models:[{id:'scope'}]});
  const model = faux.getModel();
  const info: ModelInfo = {id:'faux/scope',providerId:'faux',label:'Offline',source:'custom',contextWindow:128000,toolCall:true,
    api:'openai-completions',reasoning:model.reasoning,vision:model.input.includes('image'),maxOutputTokens:model.maxTokens,pricing:null};
  const models: ModelCatalog = {
    list:()=>[info],get:()=>info,pick:()=>info,refresh:async()=>[info],
    register:async r => { assert.ok(r instanceof ModelRuntime); r.registerNativeProvider(faux.provider); return r.getModel('faux','scope'); },
    listProviders:()=>[],saveProvider:async()=>assert.fail('unexpected provider save'),deleteProvider:async()=>assert.fail('unexpected provider deletion'),
    testProvider:async()=>assert.fail('unexpected provider probe'),start(){},stop(){},
  };
  const engine = createChatEngine({runtime,store,bus,settings:()=>settings,models,extensions:[market.extension]});
  t.after(async () => { await engine.close(); await market.close(); store.db.close(); rmSync(root,{recursive:true,force:true}); });
  const {id} = engine.createConversation({project:pkg,modelId:info.id,permission:'full'});
  bus.subscribe(e => {
    if(e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending') {
      const {approvalId} = e.block;
      setImmediate(()=>engine.resolveApproval(approvalId,'allow'));
    }
  });
  const snapshots: number[][] = [];
  function request(reply:ReturnType<typeof fauxAssistantMessage>): FauxResponseStep {
    return context => { const raw = JSON.stringify(context); snapshots.push([...new Set([...raw.matchAll(/schema_marker_(\d+)_end/g)].map(m=>Number(m[1]))) ]); return reply; };
  }
  const call = (tool:string) => fauxAssistantMessage(fauxToolCall('plugin_call',{plugin,revision,tool,arguments:{}}),{stopReason:'toolUse'});
  const done = fauxAssistantMessage('ok');
  const executions = () => existsSync(log) ? readFileSync(log,'utf8').trim().split('\n') : [];
  faux.setResponses([request(fauxAssistantMessage(fauxToolCall('plugin_discover',{plugin,query:'op_7'}),{stopReason:'toolUse'})),request(call('op_7')),request(done)]);
  const original = await engine.runToCompletion(id,{text:'lookup'});
  assert.equal(original.turn.status,'done');
  assert.deepEqual(snapshots,[[],[7],[7]]);
  assert.deepEqual(executions(),['op_7']);
  faux.setResponses([request(call('op_8')),request(done)]);
  const denied = await engine.runToCompletion(id,{text:'try another'});
  assert.ok(denied.turn.blocks.some(b => b.kind === 'tool' && b.name === 'plugin_call' && b.status === 'denied'));
  const afterGuess = executions();
  const finished = new Promise<void>(resolve=> { const off = bus.subscribe(e=> { if(e.type==='turn' && e.turn.status!=='running'){off();resolve();} }); });
  const listNames = fauxAssistantMessage(fauxToolCall('plugin_discover',{plugin}),{stopReason:'toolUse'});
  faux.setResponses([request(listNames),request(call('op_7')),request(done)]);
  assert.ok(engine.messageAction);
  await engine.messageAction(id,{mode:'edit',turnId:original.turn.id,text:'sibling'});
  await finished;
  const sibling = executions();
  assert.deepEqual(snapshots.slice(-3),[[],[],[]]);
  await engine.messageAction(id,{mode:'switch',turnId:original.turn.id});
  faux.setResponses([request(call('op_7')),request(done)]);
  await engine.runToCompletion(id,{text:'use again'});
  assert.deepEqual(snapshots.slice(-2),[[7],[7]]);
  assert.deepEqual({afterGuess,sibling,restored:executions()},{afterGuess:['op_7'],sibling:['op_7'],restored:['op_7','op_7']});
});
