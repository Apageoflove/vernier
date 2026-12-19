import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall, type FauxResponseFactory, type JsonObject } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { defaultSupervisorPolicy, replaceSupervisorPolicy } from '../../src/chat/supervisor-config.ts';
import { createSupervisor } from '../../src/chat/supervisor.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const call = (name: string, args: JsonObject) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });
const report = (summary: string, ...evidence: string[]) => call('report', { summary, evidence });


for (const mode of ['locked', 'auto']) test(`real engine ${mode} pauses repeated failed reads before a third model call`, async t => {
 const area=mkdtempSync(join(tmpRoot,'m3-router-'));
 const runtime=join(area,'runtime'), project=join(area,'project');
 mkdirSync(project); mkdirSync(runtime);
 const provider=fauxProvider({provider:'fauxroute',api:'fauxroute',models:['root','fast','next'].map(id=>({id,input:['text']}))});
 const entries=['root','fast','next'].map((name):ModelInfo=>({id:`fauxroute/${name}`,label:name,source:'custom',providerId:'fauxroute',api:'openai-completions',toolCall:true,reasoning:false,vision:false,contextWindow:128000,maxOutputTokens:4096,pricing:{prompt:0,completion:0}}));
 // The offline catalog must never modify or probe an external provider.
 const unavailable=async()=>assert.fail('External provider operation in offline test');
 const models:ModelCatalog={list:()=>entries,get:id=>entries.find(m=>m.id===id)??null,refresh:async()=>entries,pick:(...ids)=>ids.map(id=>entries.find(entry=>entry.id===id)).find(Boolean)??entries[0],
  register:async(runtime,id)=>{assert.ok(runtime instanceof ModelRuntime);runtime.registerNativeProvider(provider.provider);return runtime.getModel('fauxroute',id.split('/')[1]);},
  listProviders:()=>[],saveProvider:unavailable,deleteProvider:unavailable,testProvider:unavailable,start(){},stop(){}};
 const store=openChatStore(runtime), bus=createEventBus({runtime});
 const supervisor=createSupervisor({store,bus,workspace:()=>assert.fail('readonly')});
 const settings=defaultSettings();
 const engine=createChatEngine({runtime,store,bus,models,settings:()=>settings,extensions:[supervisor.extension]});
 const {id}=engine.createConversation({project,modelId:entries[0].id,permission:'auto-edit'});
 try {
  replaceSupervisorPolicy(store,0,{...defaultSupervisorPolicy(),mode,modelAllowlist:entries.map(m=>m.id),tierModels:{T1:entries[1].id,T2:entries[2].id,T3:entries[2].id}});
  supervisor.mode(id,true);
  const steps:Partial<Record<string,number>>={};
  const script:FauxResponseFactory=async(_,__,___,model)=>{
   const step=steps[model.id]=(steps[model.id]??0)+1;
   const children=()=>supervisor.list(id).runs;
   if(model.id==='fast')return call('read', { path: step === 1 ? 'missing.txt' : './missing.txt' });
   if(model.id==='next')return step===1 ? report('Verified', 'Passed local verification') : reply('Complete');
   if(step===1)return call('spawn_bot',{requestId:'spawn-1',tier:'default',role:'explorer',task:'Review local fixture.',acceptance:'Provide evidence.',tokenLimit:8000});
   if(step===2)return call('await',{runId:children()[0].runId,timeoutMs:5000});
   if(step===3 && mode==='auto')return call('await',{runId:children()[1].runId,timeoutMs:5000});
   return reply('Reviewed status');
  };
  provider.setResponses(Array.from({length:15},()=>script));
  const {turn}=await engine.runToCompletion(id,{text:'Run with evidence.'});
  assert.equal(turn.status,'done',JSON.stringify(turn.blocks));
  const children=supervisor.list(id).runs;
  assert.ok(children[0].settlement);
  assert.equal(children[0].settlement.outcome,'failed');
  assert.equal(children[0].tier,'T1');
  assert.equal(steps.fast,2);
  assert.equal(children.length,mode==='auto'?2:1);
  assert.ok(bus.replay(id).some(e=>e.type==='supervisor_run' && e.payload.operation===(mode==='auto'?'auto-escalate':'shadow-escalate')));
  if(mode==='auto'){assert.ok(children[1].settlement); assert.equal(children[1].settlement.outcome,'succeeded'); assert.equal(children[1].tier,'T2'); assert.ok(bus.replay(id).some(e=>e.type==='model_routed' && e.payload.tier==='T2' && e.payload.trigger==='consecutive-no-progress'));}
  else assert.equal(steps.next,undefined);
 } finally {await supervisor.close();await engine.close();store.db.close();rmSync(area,{recursive:true});}
});
