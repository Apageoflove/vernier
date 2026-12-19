import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBot } from '../../src/chat/bot/index.ts';
import { encodeFrame } from '../../src/chat/bot/feishu.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { memoryExtension } from '../../src/chat/memory.ts';
import { memoryProposalExtension, memoryProposals } from '../../src/chat/memory-proposals.ts';
import { memoryHost } from '../../src/chat/memory-host.ts';
import { verifiedMemoryBot } from '../../src/chat/memory-grants.ts';
import { readMemoryFiles } from '../../src/chat/memory-files.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

async function until(check) {
  const end = Date.now()+8000;
  while (!check()) { if (Date.now() > end) throw Error('Timed out waiting for synthetic event'); await new Promise(r => setTimeout(r,5)); }
}
for (const channel of ['telegram','feishu']) test(`${channel} binds authenticated senders, audiences and projects before a model turn`, async t => {
  const root = mkdtempSync(join(tmpRoot,'bot-principal-'));
  const projects = ['a','b','c'].map(name => join(root,name));
  projects.forEach(p => mkdirSync(p));
  const runtime = join(root,'runtime');
  const store = openChatStore(runtime), bus = createEventBus(), settings = defaultSettings();
  const faux = fauxProvider({provider:'faux',api:'faux',tokensPerSecond:5000,models:[{id:'offline',input:['text']}]});
  const model = {id:'faux/offline',source:'custom',label:'Synthetic',providerId:'faux',api:'openai-completions',toolCall:true,contextWindow:128000,maxOutputTokens:4096};
  const models = {list:()=>[model],get:()=>model,pick:()=>model,register:async rt=>{rt.registerNativeProvider(faux.provider);return rt.getModel('faux','offline');}};
  const engine = createChatEngine({runtime,store,bus,settings:()=>settings,models,extensions:[memoryExtension(),memoryProposalExtension(()=>settings)]});
  Object.assign(settings.bot,{enabled:true,project:projects[0],access:'edit',modelId:model.id,channels:[channel==='telegram'
    ? {kind:channel,enabled:true,token:'123:SYNTHETIC',proxy:'',allowUsers:['101','102']}
    : {kind:channel,enabled:true,appId:'synthetic',appSecret:'synthetic',allowUsers:['101','102']}]});
  let pending=[], wake, socket, seq=0, replies=0;
  const fetcher = async (url,init) => {
    const json = value => ({status:200,text:async()=>JSON.stringify(value)});
    if (url.endsWith('/getMe')) return json({ok:true,result:{username:'fixture'}});
    if (url.endsWith('/getUpdates')) {
      if (!pending.length) await new Promise((resolve,reject)=>{wake=resolve;init.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});});
      const result=pending; pending=[]; return json({ok:true,result});
    }
    if (url.endsWith('/sendMessage')) { replies++;return json({ok:true,result:{}}); }
    if (url.endsWith('/callback/ws/endpoint')) return json({code:0,data:{URL:'wss://fixture.invalid/ws?service_id=1'}});
    if (url.includes('tenant_access_token')) return json({code:0,tenant_access_token:'fixture'});
    if (url.includes('/im/v1/messages')) { replies++;return json({code:0}); }
    throw Error('Unexpected synthetic transport');
  };
  const bot=createBot({engine,store,bus,settings:{get:()=>settings},rateLimitMs:0,fetcher,webSocket:()=>socket={send(){},close(){this.onclose?.({});}},
    // F4: the gateway refuses an unpaired sender first. These senders are the allowlisted fixtures under test
    // (Telegram ids are bare; the Feishu adapter namespaces its sender id, `feishu.ts` `senderId`).
    pairedSenders:()=>channel==='telegram'?['101','102']:['open:101','open:102']});
  t.after(async()=>{await bot.stop();await engine.close();store.db.close();rmSync(root,{recursive:true,force:true});});
  bot.start();await bot.applySettings();
  if(channel==='feishu'){await until(()=>socket?.onopen);socket.onopen({});}
  function emit(sender,group,text){
    seq++;
    if(channel==='telegram'){pending.push({update_id:seq,message:{chat:{id:900,type:group?'supergroup':'private'},from:{id:sender},text}});wake?.();return;}
    const id=randomUUID(); const event={header:{event_id:id,event_type:'im.message.receive_v1'},event:{sender:{sender_id:{open_id:String(sender)},sender_type:'user'},message:{chat_id:'900',chat_type:group?'group':'p2p',message_id:id,message_type:'text',content:JSON.stringify({text})}}};
    const data=encodeFrame({seqId:1n,logId:1n,service:1,method:1,headers:[{key:'type',value:'event'},{key:'message_id',value:id}],payload:new TextEncoder().encode(JSON.stringify(event))});
    socket.onmessage({data:data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength)});
  }
  const seen=[], queue=[];
  faux.setResponses(Array.from({length:35},()=>ctx=>{seen.push(JSON.stringify(ctx.messages));return queue.shift() ?? fauxAssistantMessage('done');}));
  async function send(sender,group,text,tool){
    const before=replies;
    const answers=tool?[fauxAssistantMessage(fauxToolCall('memory',{target:'memory',action:'add',text:tool}),{stopReason:'toolUse'}),fauxAssistantMessage('done')]:[fauxAssistantMessage('done')];
    if(text!=='/new') queue.push(...answers);
    emit(sender,group,text);await until(()=>replies>before);
    return store.listConversations().find(c=>store.listTurns(c.id).some(turn=>turn.userText.endsWith(text)));
  }
  const privateChat=await send(101,false,'history-owner-a','memory-owner-a');
  assert.match(privateChat.origin,new RegExp(`^bot:${channel}:v2:private:[a-f0-9]{64}$`));
  assert.ok(readMemoryFiles(runtime).entries.some(e=>e.text==='memory-owner-a' && e.status==='active'));
  await send(101,false,'same-domain');assert.match(seen.at(-1),/history-owner-a/);assert.match(seen.at(-1),/memory-owner-a/);
  // Deliberately reuse the same chat ID and sender in private and group fixtures.
  const before=store.listConversations().length;
  emit(999,true,'unauthorized-message');
  const group=await send(101,true,'group-owner');
  assert.match(group.origin,new RegExp(`^bot:${channel}:v2:group:`));
  assert.doesNotMatch(seen.at(-1),/history-owner-a|memory-owner-a/);
  assert.equal(store.listConversations().length,before+1);
  const member=await send(102,true,'group-member','forbidden-member-write');
  assert.notEqual(member.id,group.id);assert.doesNotMatch(seen.at(-1),/group-owner|memory-owner-a/);
  assert.equal(store.listTurns(member.id)[0].access,'read');
  assert.equal(verifiedMemoryBot(store,member),undefined);
  const groupGrant = memoryHost({...member,memoryEnabled:true},'edit',store);
  assert.ok(!groupGrant || (groupGrant.readOnly && groupGrant.sharedOnly && !groupGrant.canApprove));
  assert.ok(!readMemoryFiles(runtime).entries.some(e=>e.text==='forbidden-member-write'));
  await assert.rejects(async()=>memoryProposals(runtime,store,()=>settings).list(member.id));
  assert.ok(store.listConversations().every(c=>store.listTurns(c.id).every(turn=>!turn.userText.includes('unauthorized-message'))));
  const leaks=[];
  const other=await send(102,false,'different-private-sender');assert.notEqual(other.origin,privateChat.origin);
  if (seen.at(-1).includes('memory-owner-a')) leaks.push('private sender change');
  assert.ok(!seen.at(-1).includes('history-owner-a'));
  assert.ok(verifiedMemoryBot(store,privateChat));
  assert.notEqual(verifiedMemoryBot(store,privateChat),verifiedMemoryBot(store,other));
  for(const [index,command] of [[1,false],[2,true]]){
    settings.bot.project=projects[index];await bot.applySettings();
    if(command)await send(101,false,'/new');
    const next=await send(101,false,'history-'+index);
    assert.notEqual(verifiedMemoryBot(store,next),verifiedMemoryBot(store,privateChat));
    assert.equal(next.project,projects[index]);assert.notEqual(next.origin,privateChat.origin);
    if (seen.at(-1).includes('memory-owner-a')) leaks.push(command ? 'project switch with /new' : 'project switch directly');
    assert.ok(!/history-owner-a|different-private-sender|history-1.*history-2/s.test(seen.at(-1)));
  }
  assert.deepEqual(leaks, [], "private memory crossed an audience or project");
});
