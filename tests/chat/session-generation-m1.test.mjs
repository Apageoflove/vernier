import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { SessionManager } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

test('extra-7 retired extension callback cannot publish into replacement run, success and failure keep their call ids',async()=>{
  const dirRoot=mkdtempSync(join(process.env.HARNESS_DATA_ROOT,'generation-m1-'));
  const runtime=join(dirRoot,'runtime');
  const project=join(dirRoot,'project');mkdirSync(project);
  const store=openChatStore(runtime),bus=createEventBus();
  const provider=fauxProvider({provider:'fixture',api:'faux',models:['A','B'].map(id=>({id,input:['text']}))});
  const info=id=>({id,label:id,providerId:'fixture',source:'custom',api:'openai-completions',contextWindow:128000,maxOutputTokens:4096,toolCall:true});
  const models={pick:id=>info(id??'A'),get:info,register:async(r,id)=>{r.registerNativeProvider(provider.provider);return r.getModel('fixture',id);},list:()=>['A','B'].map(info)};
  let retired,active;
  const extension={name:'generation-probe',tools(ctx){active=ctx;return [];}};
  const engine=createChatEngine({runtime,store,bus,models,settings:defaultSettings,extensions:[extension]});
  try {
    const {id}=engine.createConversation({project,modelId:'A',permission:'full'});
    provider.setResponses([fauxAssistantMessage(fauxToolCall('ls',{path:project}),{stopReason:'toolUse'}),fauxAssistantMessage('Generation A done')]);
    const a=await engine.runToCompletion(id,{text:'A',access:'read'});retired=active;
    engine.updateConversation(id,{modelId:'B'});
    provider.setResponses([()=>{
      retired.upsertBlock({kind:'notice',id:'stale',text:'retired callback'});
      active.upsertBlock({kind:'notice',id:'current',text:'current callback'});
      return fauxAssistantMessage(fauxToolCall('read',{path:join(project,'missing')}),{stopReason:'toolUse'});
    },fauxAssistantMessage('Generation B done')]);
    const b=await engine.runToCompletion(id,{text:'B',access:'read'});
    assert.notEqual(retired,active);
    const turns=store.listTurns(id);
    assert.equal(turns.some(t=>t.blocks.some(x=>x.id==='stale')),false);
    assert.ok(b.turn.blocks.some(x=>x.id==='current'));
    for(const [turn,status] of [[a.turn,'done'],[b.turn,'error']]) assert.ok(turn.blocks.some(x=>x.kind==='tool' && x.status===status));
    const dir=join(runtime,'chat','sessions',id);
    const file=readdirSync(dir).find(n=>n.endsWith('.jsonl'));
    const messages=SessionManager.open(join(dir,file)).buildSessionContext().messages;
    const calls=messages.flatMap(m=>m.role==='assistant'?m.content.filter(b=>b.type==='toolCall'):[]);
    assert.deepEqual(messages.filter(m=>m.role==='toolResult').map(m=>[m.toolCallId,m.isError]),[[calls[0].id,false],[calls[1].id,true]]);
  } finally {await engine.close();store.db.close();rmSync(dirRoot,{recursive:true,force:true});}
});
