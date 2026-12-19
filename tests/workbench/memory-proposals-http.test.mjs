// Drive project-local memory approvals and read-only catalogs through the authenticated Svelte client.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { pathKey } from '../../src/platform.ts';
import {messagePage} from './next-message-fixture.mjs';
import { tmpRoot } from '../helpers/platform.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { openChatStore, createEventBus, loadSettings } from '../../src/chat/store.ts';
import { registerMemoryBot } from '../../src/chat/memory-grants.ts';
import { memoryProposals, memoryProposalExtension } from '../../src/chat/memory-proposals.ts';
import { memoryEntries, migrateLegacyMemory, changeEntry, undoMemory } from '../../src/chat/memory.ts';
import { memoryHost } from '../../src/chat/memory-host.ts';
import { createMemoryPolicy } from '../../src/chat/memory-policy.ts';
import { readMemoryFiles, commitMemoryFiles, readActiveMemoryEntry, restorePublicPreferenceReview } from '../../src/chat/memory-files.ts';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

/** Only the three conversation-scoped memory endpoints reach the local authenticated workbench. */
async function reviewInBrowser(t,board,conversation,text,label) {
  const path=action=>`/api/chat/conversations/${conversation}/${action}`;
  const allowed=['memory-proposals','memory-bindings','owner-memory-entries'].map(path);
  const page=await messagePage(t,{scope:'Settings',board,allow:p=>allowed.includes(p)});
  await page.evaluate(id=>{
    H.state.currentId=id;
    H.state.convs.set(id,{id,origin:'user'});
    H.current=()=>H.state.convs.get(id);
    H.project=()=>'';
    H.state.settings={learning:{review:true}};
    const empty={entries:[],history:0,limit:10,chars:0};
    H.api.memory=async()=>({memory:'',user:'',revision:'0'});
    H.api.memoryEntries=async()=>({targets:{user:empty,memory:empty}});
    H.api.learningRuns=async()=>({runs:[]});
    H.settings.init();
    H.settings.open('learning');
  },conversation);
  const dialog=page.getByRole('dialog',{name:'设置'});
  if(label==='catalog'){
    const panel=dialog.locator('.owner-memory-entries');
    await panel.waitFor();
    const rows=await panel.locator('.set-row').evaluateAll(rows=>rows.map(row=>[...row.querySelectorAll('p,.field-hint')].map(n=>n.textContent)));
    assert.deepEqual(rows.sort(),text.toSorted(),'the complete local catalog with scope, source and status');
    assert.equal(await panel.locator('input,button,textarea').count(),0,'catalog must be read-only');
    return;
  }
  const binding=['双向绑定','撤销绑定'].includes(label);
  const row=binding?dialog.locator('.set-row').filter({hasText:text}):dialog.locator('.set-card').filter({has:page.getByText(text,{exact:true})});
  const button=row.getByRole('button',{name:label,exact:true});
  await button.waitFor();
  const posted=page.waitForResponse(r=>new URL(r.url()).pathname===path(binding?'memory-bindings':'memory-proposals')&&r.request().method()==='POST');
  await button.click();
  assert.ok((await posted).ok(),'the authenticated decision was accepted');
  if(binding){
    await row.getByRole('button',{name:label==='双向绑定'?'撤销绑定':'双向绑定',exact:true}).waitFor();
  }else{
    const proposals=dialog.locator('.set-card').filter({has:page.getByRole('heading',{name:'当前对话的记忆建议',exact:true})});
    await proposals.filter({hasText:'当前对话没有待审批建议。'}).waitFor();
    assert.equal(await proposals.getByText(text,{exact:true}).count(),0);
  }
}

test('authenticated workbench decisions follow the producing conversation and survive reopening', async t => {
  const root = mkdtempSync(join(tmpRoot, 'proposals-http-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const runtime = join(root, 'runtime'), project = join(root, 'a'), other = join(root, 'b');
  mkdirSync(project); mkdirSync(other);
  let first, second, approved, rejected, revision, botX, audience, principal;
  for (const phase of ['initial', 'reopen']) {
    const store = openChatStore(runtime), bus = createEventBus({runtime});
    const settings = loadSettings(runtime, bus);
    const faux = fauxProvider({provider:'proposal-fixture', api:'faux', models:[{id:'m'}]});
    const model = {id:'proposal-fixture/m', providerId:'proposal-fixture', label:'Fixture', source:'custom', contextWindow:128000, maxOutputTokens:4096, toolCall:true};
    const models = {list: () => [model], get: () => model, pick: () => model,
      register: async registry => { registry.registerNativeProvider(faux.provider); return registry.getModel('proposal-fixture','m'); }};
    const engine = createChatEngine({runtime, store, bus, models, settings:settings.get, extensions:[memoryProposalExtension(settings.get)]});
    const server = await startWorkbench({}, {port:0, chat:{engine, bus, models, settings, memoryProposals:memoryProposals(runtime, store, settings.get)}});
    try {
      const url = new URL(server.url), capability = new URLSearchParams(url.hash.slice(1)).get('key');
      const headers = {connection:'close', authorization:`Bearer ${capability}`, origin:url.origin, 'content-type':'application/json'};
      async function api(path, body, status = 200) {
        const response = await fetch(url.origin + path, {method:body === undefined ? 'GET' : 'POST', headers, body:JSON.stringify(body)}).catch(error => {throw new Error(`Request failed at ${path}`, {cause:error});});
        const data = await response.json();
        assert.equal(response.status, status, JSON.stringify(data));
        return data;
      }
      const path = id => `/api/chat/conversations/${id}/memory-proposals`;
      const list = async id => (await api(path(id))).proposals;
      const decide = (id, entry, decision, status = 200) => api(path(id), {id:entry.id, scope:entry.scope, decision}, status);
      async function tool(id, name, args, prompt, access = 'edit') {
        let result;
        faux.setResponses([fauxAssistantMessage(fauxToolCall(name, args), {stopReason:'toolUse'}), ctx => {
          result = ctx.messages.filter(m => m.role === 'toolResult').at(-1);
          return fauxAssistantMessage('fixture complete');
        }]);
        const {turn} = await engine.runToCompletion(id, {text:prompt, access, modelId:model.id});
        assert.equal(turn.status, 'done');
        assert.ok(result, 'tool completed');
        return result;
      }
      async function propose(audience, text, supersedes) {
        const reply = await tool(first, 'memory_propose', {audience, text, type:'preference', supersedes}, text);
        assert.equal(reply.isError, false, JSON.stringify(reply.content));
        return JSON.parse(reply.content[0].text);
      }
      if (phase === 'initial') {
        first = engine.createConversation({project, modelId:model.id}).id;
        second = engine.createConversation({project:other, modelId:model.id}).id;
        assert.equal((await fetch(url.origin + path(first))).status, 401);
        await propose('local', 'synthetic amber preference');
        [approved] = await list(first);
        assert.equal(approved.scope, `project:${project}`);
        assert.deepEqual(await list(second), []);
        await decide(second, approved, 'approve', 403);
        await api(path(second), {id:approved.id, scope:approved.scope, decision:'approve', canApprove:true}, 400);
        await reviewInBrowser(t, url, first, approved.text, '批准');
        assert.deepEqual(await list(first), []);
        for (const [id, expected] of [[first, approved.text], [second, undefined]]) {
          const reply = await tool(id, 'memory_read', {id:approved.id, scope:approved.scope}, 'look up fixture', 'read');
          assert.equal(JSON.parse(reply.content[0].text)?.text, expected);
        }
        const global = await propose('global', 'synthetic global preference');
        assert.equal(global.status, 'proposed');
        [rejected] = await list(first);
        await reviewInBrowser(t, url, first, rejected.text, '拒绝');
        function channel(chatId, senderId, home, isGroup = false) {
          const identity = {channel:'telegram',accountId:'100',chatId,senderId,project:home,isGroup};
          const audience = isGroup ? 'group' : 'private';
          const key = createHash('sha256').update(JSON.stringify(['telegram','100',pathKey(home),audience,chatId,senderId])).digest('hex');
          const origin = `bot:telegram:v2:${audience}:${key}`;
          const id = engine.createConversation({project:home,origin,modelId:model.id}).id;
          return { id, origin, identity, principal: registerMemoryBot(store,id,identity) };
        }
        const x = channel('x','sender-X',other), y = channel('x','sender-Y',other), group = channel('x','sender-X',other,true);
        botX = x.id; principal = x.principal;
        const botY = y.id;
        const forged = engine.createConversation({project:other, origin:x.origin, modelId:model.id}).id;
        const room = engine.createConversation({project, origin:'assistant:maus-room:fixture', modelId:model.id}).id;
        const privateChat = engine.createConversation({project, origin:'assistant:private', modelId:model.id}).id;
        assert.throws(() => registerMemoryBot(store, botX, {...x.identity, accountId:'different'}));
        const bindings = id => `/api/chat/conversations/${id}/memory-bindings`;
        assert.equal((await fetch(url.origin + bindings(first))).status, 401);
        await api(bindings(botX), {bot:principal,bound:true}, 403);
        await reviewInBrowser(t,url,first,'sender-X','双向绑定');
        const view = await api(bindings(first));
        audience = 'shared:' + view.bots.find(b => b.id === principal).audience;
        assert.match(audience, /^shared:pair-[0-9a-f]{64}$/);
        const choices = async id => JSON.parse((await tool(id,'memory_audiences',{},'audiences','read')).content[0].text);
        for (const id of [first,botX]) assert.equal((await choices(id))[0].audience,audience);
        for (const id of [second,botY,forged,privateChat]) assert.deepEqual(await choices(id),[]);
        assert.equal((await propose(audience, 'shared preliminary')).status, 'proposed');
        await api('/api/chat/settings', {learning:{requireAudienceApproval:false}});
        for (const target of [audience,'global']) assert.equal((await propose(target, `automatic ${target}`)).status, 'active');
        const publicPref = await propose('all-assistants','visible public preference');
        assert.equal(publicPref.status,'proposed');
        const publicEntry = (await list(first)).find(entry => entry.id === publicPref.id);
        assert.equal(publicEntry.scope,'shared:user');
        await decide(first,publicEntry,'approve');
        const established = await propose(audience, 'directed amber value');
        const replacement = await propose(audience, 'updated shared value', [established.id]);
        assert.equal(replacement.status, 'proposed');
        assert.equal(readMemoryFiles(runtime).entries.find(e => e.id === established.id).status, 'active');
        const submit = id => tool(id, 'memory_propose', {audience, text:'directed cobalt value',type:'preference'}, 'write fixture');
        const botNote = JSON.parse((await submit(botX)).content[0].text);
        const read = async (id, key) => JSON.parse((await tool(id,'memory_read',{scope:audience,id:key},'lookup','read')).content[0].text);
        assert.equal((await read(botX,established.id)).text,'directed amber value');
        assert.equal((await read(first,botNote.id)).text,'directed cobalt value');
        async function prompt(id) {
          let system;
          faux.setResponses([ctx => {system = ctx.messages.find(m => m.role === 'system')?.content; return fauxAssistantMessage('fixture reply');}]);
          await engine.runToCompletion(id,{text:'lookup',access:'read',modelId:model.id});
          return String(system);
        }
        for (const id of [first,botX]) assert.match(await prompt(id),/directed cobalt value/);
        for (const id of [second,botY,privateChat]) {
          assert.equal((await submit(id)).isError,true);
          assert.equal(await read(id,botNote.id),null);
          assert.deepEqual(JSON.parse((await tool(id,'memory_search',{query:'cobalt'},'search','read')).content[0].text),[]);
        }
        assert.match(await prompt(room),/visible public preference/);
        for (const id of [second,botY,forged,room,privateChat,group.id]) assert.doesNotMatch(await prompt(id),/directed cobalt value/);
        const paused = Promise.withResolvers(), proceed = Promise.withResolvers();
        const waitingPolicy = createMemoryPolicy(runtime, {readMemoryFiles, async commitMemoryFiles(...args) {
          paused.resolve(); await proceed.promise; return commitMemoryFiles(...args);
        }});
        const pendingWrite = assert.rejects(waitingPolicy.submit(memoryHost(store.getConversation(botX),'edit',store), {
          scope:audience,type:'fact',source_kind:'observed',source_events:['fixture'],text:'queued before revocation'}), {code:'denied'});
        await paused.promise;
        try { await reviewInBrowser(t,url,first,'sender-X','撤销绑定'); }
        finally { proceed.resolve(); }
        await pendingWrite;
        assert.ok(!readMemoryFiles(runtime).entries.some(row => row.text === 'queued before revocation'));
        for (const id of [first,botX]) {
          assert.deepEqual(await choices(id),[]);
          assert.equal(await read(id,botNote.id),null);
          assert.equal((await submit(id)).isError,true);
          assert.doesNotMatch(await prompt(id),/directed cobalt value/);
        }
        const blocked = await tool(first, 'memory_propose', {audience:'global', text:'invented', type:'fact'}, 'unrelated fixture');
        assert.equal(blocked.isError, true);
        revision = readMemoryFiles(runtime).revision;
      } else {
        assert.equal(settings.get().learning.requireAudienceApproval, false);
        const bindings = await api('/api/chat/conversations/' + first + '/memory-bindings');
        assert.equal(bindings.bots.find(b => b.id === principal).audience, null);
        const rebound = await api('/api/chat/conversations/' + first + '/memory-bindings',{bot:principal,bound:true});
        assert.equal('shared:' + rebound.bots.find(b => b.id === principal).audience,audience);
        assert.equal((await decide(first, approved, 'approve')).status, 'active');
        assert.equal((await decide(first, rejected, 'reject')).status, 'archived');
        await decide(first, rejected, 'approve', 409);
        assert.equal(readMemoryFiles(runtime).revision, revision);
      }
    } finally { await server.close(); await engine.close(); store.db.close(); }
  }
});

test('upgrade keeps reviewed public preferences and returns old automatic publications to review', async t => {
  const runtime = mkdtempSync(join(tmpRoot,'public-review-upgrade-'));
  t.after(() => rmSync(runtime,{recursive:true,force:true}));
  const policy = createMemoryPolicy(runtime);
  const host = {mode:'coding',agentId:'coding',sharedScopes:['user'],canApprove:true};
  const reviewed = await policy.submit(host,{scope:'shared:user',text:'approved preference',type:'preference',source_kind:'stated',source_events:['event']});
  await policy.decide(host,reviewed.id,'approve');
  const automatic = {...reviewed,id:'mem-'+'a'.repeat(32),status:'active',text:'old automatic preference'};
  await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[automatic]});
  await restorePublicPreferenceReview(runtime);
  const upgraded = readMemoryFiles(runtime);
  assert.equal(upgraded.entries.find(row => row.id === reviewed.id).status,'active');
  assert.deepEqual(upgraded.entries.find(row => row.id === automatic.id),{...automatic,status:'proposed'});
  await restorePublicPreferenceReview(runtime);
  assert.equal(readMemoryFiles(runtime).revision,upgraded.revision);
  await policy.decide(host,automatic.id,'approve');
  await restorePublicPreferenceReview(runtime);
  assert.equal(readMemoryFiles(runtime).entries.find(row => row.id === automatic.id).status,'active');
});
test('owner catalog selects only its project before opening bodies and preserves legacy edit coordinates', async t => {
  const root = mkdtempSync(join(tmpRoot, 'owner-catalog-'));
  const runtime = join(root, 'runtime'), a = join(root, 'a'), b = join(root, 'b');
  for (const p of [a,b,join(runtime,'chat','memory')]) mkdirSync(p,{recursive:true});
  writeFileSync(join(runtime,'chat','memory','MEMORY.md'), 'legacy fixture');
  await migrateLegacyMemory(runtime);
  const store = openChatStore(runtime), bus = createEventBus({runtime}), settings = loadSettings(runtime,bus);
  const engine = createChatEngine({runtime, store, bus, settings:settings.get, models:{list:()=>[], get:()=>null, pick:()=>null}});
  const learning = {entries:()=>memoryEntries(runtime), change:(target,change)=>changeEntry(runtime,target,change), undo:target=>undoMemory(runtime,target), runs:()=>[],reviewEnabled:()=>false};
  const board = await startWorkbench({}, {port:0, chat:{engine,bus,settings,learning,memoryProposals:memoryProposals(runtime,store,settings.get)}});
  t.after(async()=>{await board.close();await engine.close();store.db.close();rmSync(root,{recursive:true,force:true});});
  const make = (project,origin='user')=>engine.createConversation({project,origin}).id;
  const ca=make(a), cb=make(b), room=make(a,'assistant:maus-room:fixture'), bot=make(b,'bot:fixture');
  const row=(id,scope)=>({id,scope,text:`${id} fixture`,source_kind:'stated',source_events:['fixture-source'],agent_id:'coding',mode:'coding',type:'fact',status:'active',supersedes:[],created:'2026-01-01',updated:'2026-01-01'});
  const sa=`project:${a}`, sb=`project:${b}`, botScope='bot:im-unbound';
  await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[row('global','global'),row('alpha',sa),row('beta',sb),row('bot',botScope),{...row('pending',sa),status:'proposed'}]});
  const url=new URL(board.url), headers={authorization:'Bearer '+new URLSearchParams(url.hash.slice(1)).get('key'),origin:url.origin,'content-type':'application/json'};
  const route=id=>`/api/chat/conversations/${id}/owner-memory-entries`;
  const request=(path,method='GET',body)=>fetch(url.origin+path,{method,headers,body:JSON.stringify(body)});
  const list=async id=>{const reply=await request(route(id));assert.equal(reply.status,200);return (await reply.json()).entries};
  assert.equal((await fetch(url.origin+route(ca))).status,401);
  for(const id of [room,bot]) assert.equal((await request(route(id))).status,403);
  assert.equal((await request(route(ca),'POST',{})).status,405);
  const expected=(local,scope)=>[['legacy fixture','bot:legacy-owner · inferred · archived'],['global fixture','global · stated · active'],[local+' fixture',scope+' · stated · active']];
  const asPairs=rows=>rows.map(r=>[r.text,`${r.scope} · ${r.source_kind} · ${r.status}`]).sort();
  const bodies=[[sb,'beta'],[botScope,'bot']].map(([scope,id])=>readActiveMemoryEntry(runtime,scope,id,new Set([scope])).path);
  for(const path of bodies) renameSync(path,path+'.hidden');
  try {
    assert.deepEqual(asPairs(await list(ca)),expected('alpha',sa).sort());
    await reviewInBrowser(t,url,ca,expected('alpha',sa),'catalog');
  } finally { for(const path of bodies) renameSync(path+'.hidden',path); }
  assert.deepEqual(asPairs(await list(cb)),expected('beta',sb).sort());
  await reviewInBrowser(t,url,cb,expected('beta',sb),'catalog');
  const editor=async()=> (await (await request('/api/chat/memory/entries')).json()).targets.memory.entries;
  const legacy=await editor();assert.deepEqual(legacy.map(r=>r.text),['legacy fixture']);
  const edit='/api/chat/memory/entries/memory/0';
  assert.equal((await request(edit,'DELETE',{hash:'0123456789abcdef'})).status,409);
  assert.equal((await request(edit,'DELETE',{hash:legacy[0].hash})).status,200);
  assert.deepEqual((await list(ca)).map(r=>r.text).sort(),['alpha fixture','global fixture']);
  assert.equal((await request('/api/chat/memory/undo','POST',{target:'memory'})).status,200);
  assert.deepEqual(asPairs(await list(ca)),expected('alpha',sa).sort());
});
test('undo reverses each scoped write of identical text independently', async t => {
  const { applyMemoryOp, readMemory } = await import('../../src/chat/memory.ts');
  const runtime = mkdtempSync(join(tmpRoot, 'same-scoped-text-'));
  t.after(() => rmSync(runtime, {recursive:true, force:true}));
  const text = 'shared spelling';
  const active = () => readMemoryFiles(runtime).entries.filter(e => e.text === text && e.status === 'active').map(e => e.scope).sort();
  for (const projectId of ['a', 'b']) {
    const change = await applyMemoryOp(runtime, {target:'memory', action:'add', text}, undefined, undefined, undefined,
      {mode:'coding', agentId:'coding', projectId, sharedScopes:[]});
    assert.equal(change.changed, true);
  }
  assert.deepEqual(active(), ['project:a','project:b']);
  assert.equal((await undoMemory(runtime)).ok, true);
  assert.equal(readMemory(runtime).memory, text);
  assert.deepEqual(active(), ['project:a']);
  assert.equal((await undoMemory(runtime)).ok, true);
  assert.equal(readMemory(runtime).memory, '');
  assert.deepEqual(active(), []);
});

test('owner HTTP and model isolate attributed legacy records across projects', async t => {
  const { entryHash, memoryDir } = await import('../../src/chat/memory.ts');
  const root = mkdtempSync(join(tmpRoot, 'catalog-attribution-')); const runtime = join(root,'runtime');
  const a = join(root,'a'), b = join(root,'b');
  for (const dir of [a,b,memoryDir(runtime)]) mkdirSync(dir,{recursive:true});
  const store = openChatStore(runtime), bus = createEventBus({runtime}), settings = loadSettings(runtime,bus);
  const faux = fauxProvider({provider:'legacy-fixture', api:'faux', models:[{id:'m'}]});
  const model = {id:'legacy-fixture/m',providerId:'legacy-fixture',label:'Fixture',source:'custom',contextWindow:128000,maxOutputTokens:4096,toolCall:true};
  const models = {list:()=>[model],get:()=>model,pick:()=>model,register:async registry=>{registry.registerNativeProvider(faux.provider);return registry.getModel('legacy-fixture','m');}};
  const engine = createChatEngine({runtime,store,bus,settings:settings.get,models});
  const board = await startWorkbench({}, {port:0,chat:{engine,bus,models,settings,learning:{entries:()=>memoryEntries(runtime)},memoryProposals:memoryProposals(runtime,store,settings.get)}});
  t.after(async()=>{await board.close();await engine.close();store.db.close();rmSync(root,{recursive:true,force:true});});
  const conversation = (project,origin='user') => engine.createConversation({project,origin,modelId:model.id}).id;
  const ca=conversation(a), cb=conversation(b), bot=conversation(b,'bot:unbound');
  const notes = {'legacy unknown':{},'legacy project only':{project:b},'legacy verified':{conversationId:cb,project:b},'legacy bot secret':{conversationId:bot,project:b}};
  writeFileSync(join(memoryDir(runtime),'USER.md'),Object.keys(notes).join('\n§\n'));
  writeFileSync(join(memoryDir(runtime),'meta.json'),JSON.stringify({version:1,entries:Object.fromEntries(Object.entries(notes).map(([text,meta])=>[entryHash(text),{source:'model',at:'2026-01-01',...meta}]))}));
  // The bot conversation initially lacked a resolver. Reopening with the store must also protect existing archived rows.
  await migrateLegacyMemory(runtime, id=>id===cb ? store.getConversation(id) : undefined);
  await migrateLegacyMemory(runtime,id=>store.getConversation(id));
  const url=new URL(board.url), headers={authorization:'Bearer '+new URLSearchParams(url.hash.slice(1)).get('key'),origin:url.origin};
  async function list(id) {
    const res=await fetch(`${url.origin}/api/chat/conversations/${id}/owner-memory-entries`,{headers});
    assert.equal(res.status,200);return (await res.json()).entries.map(row=>row.text).sort();
  }
  assert.deepEqual(await list(ca),['legacy unknown']);
  assert.deepEqual(await list(cb),['legacy project only','legacy unknown','legacy verified']);
  for(const [id,expected] of [[ca,[]],[cb,['legacy verified']],[bot,[]]]) {
    let messages;
    faux.setResponses([ctx=>{messages=JSON.stringify(ctx.messages);return fauxAssistantMessage('complete');}]);
    const {turn}=await engine.runToCompletion(id,{text:'lookup',access:'read',modelId:model.id});
    assert.equal(turn.status,'done');
    assert.deepEqual(Object.keys(notes).filter(text=>messages.includes(text)),expected);
  }
});
