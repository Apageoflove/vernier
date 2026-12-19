import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMemoryPolicy } from '../../src/chat/memory-policy.ts';
import { memoryProposals } from '../../src/chat/memory-proposals.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { readMemoryFiles, commitMemoryFiles } from '../../src/chat/memory-files.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { tmpRoot } from '../helpers/platform.ts';
import { fauxAssistantMessage, fauxToolCall, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

test('native full manifest read supersedes stale request context and queues one review', async t => {
  mkdirSync(tmpRoot,{recursive:true});
  const root = mkdtempSync(join(tmpRoot,'repository-memory-')), project = join(root,'project'), runtime = join(root,'runtime');
  mkdirSync(project);
  writeFileSync(join(project,'package.json'),JSON.stringify({packageManager:'pnpm@9.0.0'}));
  const at = new Date().toISOString(), scope = `project:${project}`;
  const row = {id:'old',scope,type:'fact',source_kind:'stated',source_events:['original-turn'],agent_id:'coding',mode:'coding',status:'active',supersedes:[],created:at,updated:at,text:'packageManager: npm@8.0.0'};
  await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[row,
    {...row,id:'inference',source_kind:'inferred',type:'preference',text:'Fixture preference inferred'},
    {...row,id:'expired',verify_by:'2001-01-01',type:'preference',text:'Expired fixture evidence'}]});
  const store = openChatStore(runtime), bus = createEventBus({runtime});
  const faux = fauxProvider({provider:'memory-fixture',api:'faux',models:[{id:'m'}]});
  const model = {id:'memory-fixture/m',providerId:'memory-fixture',label:'Fixture',source:'custom',contextWindow:128000,maxOutputTokens:4096,toolCall:true};
  const models = {list:()=>[model],get:()=>model,pick:()=>model,register:async registry=>{registry.registerNativeProvider(faux.provider);return registry.getModel('memory-fixture','m')}};
  let executions = 0;
  const fixture = {name:'video_media_dispatch',label:'Fixture',description:'Synthetic approval probe',parameters:Type.Object({}),
    async execute(){ executions++; return {content:[{type:'text',text:'fixture'}],details:{}} }};
  const engine = createChatEngine({runtime,store,bus,models,settings:defaultSettings,extensions:[{name:'fixture',tools:()=>[fixture]}]});
  t.after(async()=>{await engine.close();store.db.close();rmSync(root,{recursive:true,force:true})});
  const conversation = engine.createConversation({project,modelId:model.id});
  const requests = [];
  const reply = message => ctx => {requests.push(JSON.stringify(ctx));return message};
  const read = id => reply(fauxAssistantMessage(fauxToolCall('read',{path:'package.json'},{id}),{stopReason:'toolUse'}));
  async function uncheckedRead(args) {
    requests.length = 0;
    faux.setResponses([reply(fauxAssistantMessage(fauxToolCall('read',args),{stopReason:'toolUse'})), reply(fauxAssistantMessage('Fixture complete'))]);
    await engine.runToCompletion(conversation.id,{text:'check packageManager',access:'edit'});
    assert.match(requests[1],/npm@8\.0\.0/);
    assert.equal(readMemoryFiles(runtime).entries.filter(row=>row.status==='proposed').length,0);
  }
  await uncheckedRead({path:'package.json',limit:1});
  const external = join(root,'external.json'), manifest = join(project,'package.json');
  writeFileSync(external,JSON.stringify({packageManager:'bun@1.0.0'}));
  unlinkSync(manifest);
  try {
    symlinkSync(external,manifest,'file');
    await uncheckedRead({path:'package.json'});
    unlinkSync(manifest);
  } catch (error) {
    if (!['EPERM','ENOSYS','ENOTSUP','EINVAL','UNKNOWN','EISDIR'].includes(error.code)) throw error;
    t.diagnostic('File symlink fixture unavailable: '+error.code);
  }
  writeFileSync(manifest,JSON.stringify({packageManager:'pnpm@9.0.0'}));
  for (const access of ['read','edit','edit']) {
    requests.length = 0;
    faux.setResponses([read(`manifest-${access}`),reply(fauxAssistantMessage('Fixture complete'))]);
    const {turn} = await engine.runToCompletion(conversation.id,{text:'check packageManager',access});
    assert.equal(turn.status,'done');
    assert.equal(requests.length,2);
    if(access==='read') assert.match(requests[0],/npm@8\.0\.0/);
    const system = JSON.parse(requests[1]).messages.find(message=>message.role==='system');
    assert.doesNotMatch(system.content,/npm@8\.0\.0|Expired fixture evidence/);
    assert.match(requests[1],/pnpm@9\.0\.0/);
    const entries = readMemoryFiles(runtime).entries;
    assert.deepEqual(entries.find(e=>e.id==='old'),row);
    const pending = entries.filter(e=>e.status==='proposed');
    assert.equal(pending.length,access==='read'?0:1);
    if(access==='edit') {
      assert.equal(pending[0].text,'packageManager: pnpm@9.0.0');
      assert.deepEqual(pending[0].supersedes,['old']);
      assert.ok(pending[0].source_events.includes('original-turn'));
      const turnId = pending[0].source_events.find(id=>store.getTurn(id));
      assert.ok(turnId);
      assert.ok(pending[0].source_events.includes(`turn:${turnId}/tool:manifest-edit`));
    }
  }
  const settings = defaultSettings();
  const review = memoryProposals(runtime,store,()=>settings);
  const b = (await review.list(conversation.id)).find(entry=>entry.text==='packageManager: pnpm@9.0.0');
  const approve = entry => review.decide(conversation.id, entry.id, 'approve', scope);
  writeFileSync(manifest,JSON.stringify({packageManager:'yarn@4.0.0'}));
  await assert.rejects(approve(b),{status:409});
  const before = readMemoryFiles(runtime).revision;
  faux.setResponses([read('observe-c-readonly'),reply(fauxAssistantMessage('Fixture complete'))]);
  const readonly = await engine.runToCompletion(conversation.id,{text:'check packageManager',access:'read'});
  const replay = store.getTurn(readonly.turn.id).blocks.find(block=>block.id==='tool:observe-c-readonly');
  assert.match(replay.result,/yarn@4\.0\.0/);
  assert.equal(readMemoryFiles(runtime).revision,before);
  assert.doesNotMatch(JSON.parse(requests.at(-1)).messages[0].content,/npm@8\.0\.0|pnpm@9\.0\.0/);
  await assert.rejects(approve(b),{status:409});
  faux.setResponses([read('observe-c-edit'),reply(fauxAssistantMessage('Fixture complete'))]);
  const editable = await engine.runToCompletion(conversation.id,{text:'check packageManager',access:'edit'});
  const pending = await review.list(conversation.id);
  assert.equal(pending.some(entry=>entry.id===b.id),false);
  const c = pending.find(entry=>entry.text==='packageManager: yarn@4.0.0');
  assert.ok(c.source_events.includes('original-turn'));
  assert.ok(c.source_events.includes('turn:'+editable.turn.id+'/tool:observe-c-edit'));
  assert.match(store.getTurn(editable.turn.id).blocks.find(block=>block.id==='tool:observe-c-edit').result,/yarn@4\.0\.0/);
  // Change the file after the policy snapshot has passed validation, as the locked write begins.
  const interleaved = createMemoryPolicy(runtime, {readMemoryFiles, commitMemoryFiles(runtime, change, include) {
    writeFileSync(manifest,JSON.stringify({packageManager:'bun@1.0.0'}));
    return commitMemoryFiles(runtime,change,include);
  }});
  const owner = {projectId:project,agentId:'coding',mode:'coding',canApprove:true,sharedScopes:[]};
  const beforeApproval = readMemoryFiles(runtime).revision;
  await assert.rejects(interleaved.decide(owner,c.id,'approve',scope,()=>true),{status:409});
  assert.equal(readMemoryFiles(runtime).revision,beforeApproval);
  writeFileSync(manifest,JSON.stringify({packageManager:'yarn@4.0.0',padding:'x'.repeat(65536)}));
  await assert.rejects(approve(c),{status:409});
  writeFileSync(manifest,JSON.stringify({packageManager:'yarn@4.0.0'}));
  settings.protectedRoots.push(project);
  await assert.rejects(approve(c),{status:403});
  settings.protectedRoots.pop();
  const results = await Promise.allSettled([approve(b),approve(c),approve(c)]);
  assert.equal(results[0].reason.status,409);
  assert.deepEqual(results.slice(1).map(result=>result.value.status),['active','active']);
  const history = readMemoryFiles(runtime).entries;
  assert.deepEqual(history.find(entry=>entry.id==='old').source_events,row.source_events);
  assert.equal(history.find(entry=>entry.id==='old').status,'superseded');
  assert.equal(history.find(entry=>entry.id===b.id).status,'archived');
  assert.equal(history.find(entry=>entry.id===c.id).status,'active');
  const fresh = engine.createConversation({project,modelId:model.id});
  faux.setResponses([reply(fauxAssistantMessage('Fixture complete'))]);
  await engine.runToCompletion(fresh.id,{text:'check packageManager',access:'read'});
  const injected = JSON.parse(requests.at(-1)).messages[0].content;
  assert.match(injected,/packageManager: yarn@4\.0\.0/);
  assert.doesNotMatch(injected,/npm@8\.0\.0|pnpm@9\.0\.0/);
  let approval;
  t.after(bus.subscribe(event => {
    if (event.type === 'block' && event.block.kind === 'approval' && event.block.decision === 'pending') {
      approval = event.block;
      queueMicrotask(()=>engine.resolveApproval(approval.approvalId,'deny'));
    }
  }));
  faux.setResponses([reply(fauxAssistantMessage(fauxToolCall('video_media_dispatch',{}, {id:'probe'}),{stopReason:'toolUse'})),reply(fauxAssistantMessage('Fixture complete'))]);
  await engine.runToCompletion(conversation.id,{text:'check inferred preference',access:'edit'});
  assert.match(JSON.stringify(approval),/不能作为本次操作的授权/);
  assert.equal(executions,0);
});
