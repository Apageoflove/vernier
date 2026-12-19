import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpRoot} from '../helpers/platform.ts';
import {createChatEngine} from '../../src/chat/engine.ts';
import {defaultSettings,createEventBus,openChatStore} from '../../src/chat/store.ts';
import {assistantHome,assistantExtension} from '../../src/chat/assistant.ts';
import {commitMemoryFiles,readMemoryFiles} from '../../src/chat/memory-files.ts';
import {memoryExtension,writeMemory} from '../../src/chat/memory.ts';
import {createCronScheduler} from '../../src/chat/cron.ts';
import {createMausRooms,mausRoomExtension} from '../../src/chat/maus-rooms.ts';
import {startWorkbench} from '../../src/workbench/server.ts';
import {fauxAssistantMessage,fauxProvider} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

test('room routes preserve identities, scoped history, permissions and receipts across restart', async()=>{
  const root=mkdtempSync(join(tmpRoot,'maus-rooms-')),runtime=join(root,'runtime');
  const roles=['Analyst-A','Analyst-B'].map(soul=>({id:randomUUID(),name:'同名',soul}));
  const seen=[];
  async function open(){
    const store=openChatStore(runtime),bus=createEventBus(),settings=defaultSettings();
    const faux=fauxProvider({provider:'faux',api:'faux',tokensPerSecond:5000,models:[{id:'faux-1',input:['text']}]});
    const info={id:'faux/faux-1',label:'Offline',source:'custom',providerId:'faux',api:'openai-completions',contextWindow:128000,maxOutputTokens:4096};
    const models={get:()=>info,pick:()=>info,list:()=>[info],register:async runtime=>{runtime.registerNativeProvider(faux.provider);return runtime.getModel('faux','faux-1');}};
    const engine=createChatEngine({runtime,store,bus,models,settings:()=>settings,extensions:[memoryExtension(),mausRoomExtension,assistantExtension({store,settings:()=>settings})]});
    const cron=createCronScheduler({store,bus,engine,settings:()=>settings});
    const mausRooms=createMausRooms(store,engine,()=>assistantHome(runtime));
    const board=await startWorkbench({}, {port:0,chat:{engine,store,bus,models,cron,mausRooms,commands:()=>[],settings:{get:()=>settings}}});
    const url=new URL(board.url), headers={origin:url.origin,authorization:'Bearer '+url.hash.slice(5),'content-type':'application/json'};
    async function api(action,body){const response=await fetch(url.origin+'/api/chat/'+action,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
      const result=await response.json(); if(!response.ok)throw Error(JSON.stringify(result));return result;}
    function answer(reply){faux.setResponses([ctx=>{const sys=ctx.messages.find(m=>m.role==='system');assert.deepEqual(sys.toolsAdded??[],[]);assert.match(JSON.stringify(ctx.messages), /fixture-shared-preference/);assert.doesNotMatch(JSON.stringify(ctx.messages), /fixture-(owner-only|shared-fact|pending-preference|assistant-only)/);seen.push(JSON.stringify(ctx.messages));return fauxAssistantMessage(reply);}]);}
    async function replayThrough(id){
      const response=await fetch(url.origin+'/api/chat/events',{headers,method:'POST',body:JSON.stringify({since:0}),signal:AbortSignal.timeout(5000)});
      assert.equal(response.status,200);
      const reader=response.body.pipeThrough(new TextDecoderStream()).getReader(), events=[];
      let buffer='';
      try {while(true){const {value,done}=await reader.read();assert.equal(done,false);buffer+=value;
        let end;while((end=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
          if(!frame.startsWith('data: '))continue;
          const event=JSON.parse(frame.slice(6));events.push(event);if(event.conversation?.id===id)return events;
        }
      }}finally{await reader.cancel();}
    }
    return {api,answer,store,replayThrough,url:board.url,close:async()=>{await board.close();await engine.close();await cron.stop();store.db.close();}};
  }
  let server=await open();const route='assistant/rooms/';
  try {
    await writeMemory(runtime, {user:'fixture-owner-only'});
    const at = new Date().toISOString();
    const rows = [
      ['shared:user','preference','active','fixture-shared-preference'],
      ['shared:user','fact','active','fixture-shared-fact'],
      ['shared:user','preference','proposed','fixture-pending-preference'],
      ['bot:assistant','preference','active','fixture-assistant-only'],
    ].map(([scope,type,status,text]) => ({scope,type,status,text,id:text,source_kind:'stated',source_events:[text],agent_id:'fixture',mode:'fixture',supersedes:[],created:at,updated:at}));
    await commitMemoryFiles(runtime, {expectedRevision:readMemoryFiles(runtime).revision, upserts:rows});
    for(const role of roles) await server.api('cron/maus-import',{role});
    const a=await server.api(route+'create',{name:'甲',members:roles.map(r=>r.id)});
    const b=await server.api(route+'create',{name:'乙',members:[roles[0].id]});
    assert.notEqual(a.thread,b.thread);assert.notEqual(a.conversation,b.conversation);
    const input=(room,role,message)=>({room:room.id,thread:room.thread,role:role.id,message,request:randomUUID()});
    const first=input(a,roles[0],'room-A-private');server.answer('answer-A');
    const initial=await server.api(route+'send',first);assert.equal(initial.entries[0].answer,'answer-A');assert.ok(initial.entries[0].turn);
    const foreign=input(b,roles[1],'forbidden');await assert.rejects(server.api(route+'send',foreign));
    await assert.rejects(server.api(route+'send',{...foreign,thread:a.thread,role:roles[0].id}));
    await assert.rejects(server.api(route+'send',{...first,project:'elsewhere'}));
    const oldB=input(b,roles[0],'room-B-private');server.answer('answer-B');await server.api(route+'send',oldB);
    assert.ok(!seen[1].includes('room-A-private'));
    await server.close();server=await open();
    const again=await server.api(route+'send',first);assert.deepEqual(again.entries,initial.entries);
    server.answer('handoff-answer');const moved=await server.api(route+'send',input(a,roles[1],'take over'));
    const e=moved.entries[1];assert.equal(e.previous,roles[0].id);assert.equal(e.role,roles[1].id);assert.equal(e.answer,'handoff-answer');
    assert.equal(moved.conversation,a.conversation);assert.equal(moved.thread,a.thread);assert.equal(moved.active,roles[1].id);
    assert.ok(seen[2].includes('room-A-private'));assert.ok(seen[2].includes('Analyst-B'));assert.ok(!seen[2].includes('room-B-private'));
    assert.ok(seen[2].includes('只读'));assert.equal(server.store.getConversation(a.conversation).permission,'ask');
    assert.equal((await server.api(route+'get',{room:b.id})).entries.length,1);
    // A crash after writing the turn but before committing its receipt must not replay it.
    server.store.db.prepare("UPDATE maus_room_entries SET status='running',turn=NULL WHERE id=?").run(e.id);
    await server.close();server=await open();const recovered=await server.api(route+'get',{room:a.id});assert.equal(recovered.entries[1].turn,e.turn);assert.equal(recovered.entries[1].status,'done');
    // Reconstruct the previous production schema inside this disposable synthetic SQLite database.
    server.store.db.exec('DROP TRIGGER maus_conversation_deleted; DROP TABLE maus_erased_requests; DROP INDEX maus_room_request_nocase; DROP TABLE maus_room_threads; DROP TABLE maus_imported_rooms; ALTER TABLE maus_room_entries DROP COLUMN thread');
    server.store.db.prepare('UPDATE maus_room_entries SET id=upper(id) WHERE id=?').run(first.request);
    recovered.entries[0].id=first.request.toUpperCase();
    await server.api(`conversations/${b.conversation}/delete`,{});
    await server.close();server=await open();
    assert.deepEqual((await server.api(route+'send',first)).entries,recovered.entries);
    assert.deepEqual((await server.api(route+'get',{room:b.id})).entries,[]);
    await assert.rejects(server.api(route+'send',oldB),/会话已删除/);
    server.answer('legacy fresh');const restored=await server.api(route+'send',input(b,roles[0],'new primary message'));
    assert.notEqual(restored.conversation,b.conversation);assert.equal((await server.api(route+'get',{room:b.id})).conversation,restored.conversation);
    const legacy=await server.api(route+'get',{room:a.id});
    assert.equal(legacy.conversation,a.conversation);assert.equal(legacy.active,roles[1].id);
    assert.deepEqual(legacy.threads.map(t=>t.thread),[a.thread]);assert.deepEqual(legacy.entries,recovered.entries);
    // Only metadata from the synthetic registry is allowed across the HTTP import boundary.
    const primary=randomUUID(), secondary=randomUUID(), group={id:randomUUID(),name:'历史房间',memberIds:roles.map(r=>r.id),threadId:primary,
      tasks:[{threadId:primary,title:'同名主题'},{threadId:secondary,title:'同名主题'}]};
    const importGroup=g=>server.api(route+'importGroup',g);
    const count=()=>server.store.listConversations().length;
    const before=count();
    await assert.rejects(importGroup({...group,memberIds:[randomUUID()]}));
    await assert.rejects(importGroup({...group,bulletin:'private-marker'}));
    await assert.rejects(importGroup({...group,tasks:[group.tasks[1]]}));
    // Abort after the first thread was allocated; no half-import or dangling conversation may survive.
    server.store.db.exec(`CREATE TEMP TRIGGER fail_thread BEFORE INSERT ON maus_room_threads WHEN NEW.thread='${secondary}' BEGIN SELECT RAISE(ABORT,'fixture interruption'); END`);
    await assert.rejects(importGroup(group));assert.equal(count(),before);
    const marker=await server.api(route+'create',{name:'SSE marker',members:[roles[0].id]});
    const events=await server.replayThrough(marker.conversation);
    assert.ok(!events.some(e=>e.conversation?.origin==='assistant:maus-room:'+group.id));
    await server.close();server=await open();assert.ok(!(await server.api('assistant/rooms')).rooms.some(r=>r.id===group.id));
    const one=await importGroup({...group,tasks:[group.tasks[0]]});assert.equal(one.threads.length,1);
    const two=await importGroup(group);assert.equal(two.threads.length,2);assert.equal(one.conversation,two.conversation);assert.deepEqual(two.members.map(r=>r.id),group.memberIds);
    const other=await server.api(route+'get',{room:group.id,thread:secondary});assert.notEqual(other.conversation,two.conversation);
    const committed=await server.replayThrough(other.conversation);
    assert.deepEqual(committed.filter(e=>e.conversation?.origin==='assistant:maus-room:'+group.id).map(e=>e.conversation.id),[two.conversation,other.conversation]);
    server.answer('secondary answer');const req=input(other,roles[1],'secondary-only');const answered=await server.api(route+'send',req);
    assert.equal(answered.thread,secondary);assert.equal(answered.entries[0].role,roles[1].id);assert.equal(answered.entries[0].answer,'secondary answer');
    const main=await server.api(route+'get',{room:group.id});assert.deepEqual(main.entries,[]);assert.equal(main.active,roles[0].id);
    await assert.rejects(server.api(route+'send',{...req,thread:primary}));await assert.rejects(server.api(route+'get',{room:a.id,thread:secondary}));
    await assert.rejects(importGroup({...group,id:randomUUID()}));await assert.rejects(importGroup({...group,tasks:[group.tasks[0],{threadId:secondary,title:'changed'}]}));
    await server.close();server=await open();const retry=await importGroup(group);assert.equal(count(),before+3);assert.equal(retry.conversation,one.conversation);
    assert.deepEqual((await server.api(route+'send',req)).entries,answered.entries);
    server.answer('duplicate dispatch');const replayed=await server.api(route+'send',{...req,request:req.request.toUpperCase()});
    assert.deepEqual(replayed.entries,answered.entries);assert.equal(server.store.listTurns(other.conversation).length,1);
    server.answer('primary preserved');const primaryHistory=await server.api(route+'send',input(main,roles[0],'keep primary'));
    await server.api(`conversations/${other.conversation}/delete`,{});
    assert.equal(server.store.db.prepare('SELECT 1 FROM maus_room_entries WHERE thread=?').get(secondary),undefined);
    assert.equal((await server.api(route+'get',{room:group.id,thread:secondary})).conversation,null);
    await server.close();server=await open();
    await assert.rejects(server.api(route+'send',req),/会话已删除/);
    server.answer('fresh answer');const fresh=await server.api(route+'send',input(other,roles[1],'fresh message'));
    assert.notEqual(fresh.conversation,other.conversation);assert.equal(fresh.entries.length,1);assert.equal(fresh.entries[0].answer,'fresh answer');
    assert.ok(!seen.at(-1).includes('secondary-only'));
    assert.deepEqual((await server.api(route+'get',{room:group.id})).entries,primaryHistory.entries);
    if(process.env.HARNESS_MAUS_ROOM_BROWSER==='1') {
      const embedded=process.env.FACTORY_DESKTOP_CDP_PORT && process.env.AGENT_BROWSER_CDP;
      const args=embedded?['--cdp',embedded]:['--session',`room-ui-${process.pid}`];
      // Reuse the managed Chromium test installation on Windows. Keep the original CLI for other hosts.
      let local, page;
      async function browser(...cmd){
        if (embedded || !process.env.HARNESS_PLAYWRIGHT_ROOT || !process.env.HARNESS_LOCAL_UI_CHROMIUM) {
          try{return (await promisify(execFile)('agent-browser',[...args,...cmd],{timeout:22000,windowsHide:true})).stdout.trim();}
          catch(e){throw Error(`Browser ${cmd[0]} failed: ${String(e.stderr || e.code).replaceAll(server.url,'[workbench]')}`);}
        }
        if(cmd[0]==='close')return local?.close();
        if(cmd[0]==='open'){
          assert.equal(cmd[1],server.url);
          const origin=new URL(server.url).origin;
          assert.equal(new URL(origin).hostname,'127.0.0.1');
          const {pathToFileURL}=await import('node:url');
          const {chromium}=await import(pathToFileURL(join(process.env.HARNESS_PLAYWRIGHT_ROOT,'playwright/node_modules/playwright/index.mjs')).href);
          local=await chromium.launch({executablePath:process.env.HARNESS_LOCAL_UI_CHROMIUM,chromiumSandbox:true,
            args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
          page=await local.newPage({serviceWorkers:'block'});
          page.setDefaultTimeout(5000);
          await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
          return page.goto(server.url);
        }
        if(cmd[0]==='wait'&&cmd[1]==='--text')return page.getByText(cmd[2],{exact:false}).first().waitFor();
        if(cmd[0]==='wait'&&cmd[1]==='--fn')return page.waitForFunction(cmd[2]);
        if(cmd[0]==='upload')return page.locator(cmd[1]).setInputFiles(cmd[2]);
        if(cmd[0]==='eval'&&cmd[1]==='-b')return String(await page.evaluate(Buffer.from(cmd[2],'base64').toString('utf8')));
        throw Error('Unsupported browser action');
      }
      const js=code=>browser('eval','-b',Buffer.from(code).toString('base64'));
      const click=label=>js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===${JSON.stringify(label)}).click()`);
      try {
        await browser('open',server.url);await browser('wait','--fn','Boolean(window.H?.state?.settings)');
        await js(`document.querySelector('#mode-switch [data-mode="assistant"]').click()`);
        await click('MausBot 房间');await browser('wait','--text','创建房间');
        await js(`document.querySelector('dialog input[type="checkbox"]').checked=true;document.querySelector('dialog input[aria-label="房间名称"]').value='BrowserRoom'`);
        await click('创建房间');await browser('wait','--text','交给所选角色回复');
        server.answer('browser-room-answer');await js(`document.querySelector('dialog textarea').value='local fixture browser message'`);
        await click('交给所选角色回复'); await browser('wait','--text','browser-room-answer');
        await click('房间列表');
        const browserGroup={...group,id:randomUUID(),threadId:randomUUID(),name:'导入验收'};
        browserGroup.tasks=[{threadId:browserGroup.threadId,title:'主题一',pinnedCwd:'PRIVATE_SENTINEL'},{threadId:randomUUID(),title:'主题二',pinnedMessageId:'PRIVATE_SENTINEL'}];
        const path=join(root,'groups.json');writeFileSync(path,JSON.stringify([{...browserGroup,bulletin:'PRIVATE_SENTINEL',busyBotId:null,defaultResponder:{kind:'mentions'},unread:false},
          {...browserGroup,id:randomUUID(),threadId:randomUUID(),tasks:[],memberIds:[randomUUID()],name:'未绑定'}, {id:randomUUID(),dm:true,name:'PRIVATE_SENTINEL'}]));
        await browser('upload','dialog input[type=file]',path);await browser('wait','--text','确认导入此房间和所选线程');
        assert.equal(await js(`document.querySelector('dialog').textContent.includes('PRIVATE_SENTINEL')`),'false');
        assert.equal((await server.api('assistant/rooms')).rooms.some(r=>r.id===browserGroup.id),false);
        await js(`Array.from(document.querySelectorAll('dialog label')).find(l=>l.textContent.includes('主题二')).querySelector('input').click()`);
        await click('确认导入此房间和所选线程');await browser('wait','--text','打开所选线程');
        await js(`document.querySelector('dialog select[aria-label="房间线程"]').value='${browserGroup.tasks[1].threadId}'`);await click('打开所选线程');
        await browser('wait','--text',`线程 ${browserGroup.tasks[1].threadId}`);
        const imported=await server.api(route+'get',{room:browserGroup.id});assert.equal(imported.threads.length,2);assert.equal(imported.entries.length,0);
        assert.ok(!JSON.stringify(imported).includes('PRIVATE_SENTINEL'));
        console.log('PASS: group file preview, selective import, thread switching; assistant launcher, room creation, member selection and local browser reply');
      } finally {if(!embedded)await browser('close');}
    }
  } finally {await server.close();rmSync(root,{recursive:true,force:true});}
});
