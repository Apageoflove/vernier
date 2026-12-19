import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectDigestFacts } from '../../src/chat/assistant-digest.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

for (const access of ['read','edit'] as const) for (const clipped of [true,false]) test(`reopen preserves first user body once (${access}) with clipped tool output = ${clipped}`, async () => {
  mkdirSync(tmpRoot,{recursive:true});
  const root=mkdtempSync(join(tmpRoot,'m1-history-'));
  const project=join(root,'project'), runtime=join(root,'runtime');
  mkdirSync(join(project, '.harness'), { recursive: true });
  writeFileSync(join(project, '.harness', 'rules.md'),'M1_PROJECT_ENV');
  writeFileSync(join(project,'data.txt'), 'first line\n' + 'fixture\n'.repeat(clipped ? 3500 : 2) + 'END_OF_DATA');
  const faux=fauxProvider({provider:'faux',api:'faux',tokensPerSecond:0,models:[{id:'local',input:['text']}]});
  const info:ModelInfo={id:'faux/local',label:'local',source:'custom',providerId:'faux',api:'openai-completions',toolCall:true,reasoning:false,vision:false,contextWindow:128000,maxOutputTokens:4096,pricing:null};
  const models:ModelCatalog={list:()=>[info],get:()=>info,pick:()=>info,refresh:async()=>[info],register:async r=>{assert.ok(r instanceof ModelRuntime);r.registerNativeProvider(faux.provider);return r.getModel('faux','local');},listProviders:()=>[],saveProvider:async()=>{},deleteProvider:async()=>{},testProvider:async()=>({ok:true,detail:'',models:[]}),start(){},stop(){}};
  const settings=defaultSettings();
  let store=openChatStore(runtime);
  const start=()=>createChatEngine({runtime,store,models,bus:createEventBus(),settings:()=>settings});
  let engine=start();
  try {
    const {id}=engine.createConversation({project,modelId:info.id});
    const text='<environment_context> USER_BODY_M1';
    let observed='';
    // An explicit limit keeps this on the upstream read truncation path (2000 lines) that the test is about;
    // a whole-file read of the 27 KB clipped fixture is now refused by the C6 >25 KB guard before it gets there.
    faux.setResponses([fauxAssistantMessage(fauxToolCall('read',{path:'data.txt',limit:2500}),{stopReason:'toolUse'}),ctx=>{observed=JSON.stringify(ctx.messages.filter(m=>m.role==='toolResult'));return fauxAssistantMessage('ok');}]);
    const first=await engine.runToCompletion(id,{text,access});
    assert.equal(first.turn.status,'done');
    assert.match(observed,/first line/);
    assert.equal(observed.includes('END_OF_DATA'),!clipped);
    await engine.close(); store.db.close(); store=openChatStore(runtime); engine=start();
    let request='';
    faux.setResponses([ctx=>{request=JSON.stringify(ctx.messages);return fauxAssistantMessage('ok');}]);
    await engine.runToCompletion(id,{text:'resume',access});
    assert.equal(request.split(text).length-1,1);
    assert.equal(store.listTurns(id).filter(t=>t.userText===text).length,1);
    assert.equal(request.includes('END_OF_DATA'),!clipped);
    if (access === 'read' && clipped) {
      const since=new Date().toISOString();
      await engine.undo(id,first.turn.id);
      const until=new Date(Date.now()+1).toISOString();
      const rows=collectDigestFacts(store,[],since,until).conversations;
      assert.equal(rows[0]?.withdrawn,2,'undo after the cutoff must be reported even if both turns started earlier');
      assert.equal(rows[0]?.turns,0,'prior work must not be counted again');
    }
  } finally {await engine.close();store.db.close();rmSync(root,{recursive:true,force:true});}
});
