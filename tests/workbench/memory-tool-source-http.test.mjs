// Verify memory receipts through real local HTTP endpoints and Svelte tool disclosures.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {messagePage} from './next-message-fixture.mjs';
import { tmpRoot } from '../helpers/platform.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { openChatStore, createEventBus, loadSettings } from '../../src/chat/store.ts';
import { readMemoryFiles, commitMemoryFiles } from '../../src/chat/memory-files.ts';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';


/** Exercise both tool records through their visible buttons in each authenticated browser session. */
async function clickInBrowser(t,board,viewer,expected) {
  const page=await messagePage(t,{board,
    allow:path=>path==='/api/chat/conversations/'+viewer||path.startsWith('/api/chat/conversations/'+viewer+'/')});
  await page.evaluate(async id=>{
    H.state.currentId=id;
    const {turns}=await H.api.conversation(id);
    for(const block of turns.flatMap(turn=>turn.blocks).filter(block=>block.kind==='tool')){
      document.querySelector('#chat').append(H.renderBlock(block,{conversationId:id}));
    }
  },viewer);
  const tools=page.locator('#chat > .tool');
  assert.equal(await tools.count(),2,'expected search and read blocks');
  for(const tool of await tools.all()){
    await tool.locator('.tool-head').click();
    await tool.getByRole('button',{name:/定位出处事件/}).click();
    const result=tool.locator('[role=status]');
    const wanted=`#${expected.seq} · ${expected.type} · ${expected.ts}`;
    await result.filter({hasText:wanted}).waitFor();
    assert.equal(await result.textContent(),wanted);
  }
}

test('unbudgeted search and read receipts travel through engine, HTTP and workbench buttons', async t=>{
  const root = mkdtempSync(join(tmpRoot, 'tool-evidence-'));
  t.after(() => rmSync(root, {recursive: true, force: true,maxRetries:6,retryDelay:150}));
  const runtime = join(root, 'runtime'), project = join(root, 'a'), other = join(root, 'b');
  mkdirSync(project); mkdirSync(other);
  let viewer, otherViewer, source, seq, expected, refs, toolTurn;
  const issuedAt = Date.now();
  for (const phase of ['initial','reopen']) {
    if (phase === 'reopen') t.mock.method(Date, 'now', () => issuedAt + 7 * 86400000);
    const store = openChatStore(runtime), bus = createEventBus({runtime,db:store.db});
    const config = loadSettings(runtime, bus).get(); const settings={get:()=>config};
    settings.get().learning.memoryTokenBudget = 1;
    const faux = fauxProvider({provider:'proposal-fixture', api:'faux', models:[{id:'m'}]});
    const model = {id:'proposal-fixture/m', providerId:'proposal-fixture', label:'Fixture', source:'custom', contextWindow:128000, maxOutputTokens:4096, toolCall:true};
    const models = {list: () => [model], get: () => model, pick: () => model,
      register: async registry => { registry.registerNativeProvider(faux.provider); return registry.getModel('proposal-fixture','m'); }};
    const engine = createChatEngine({runtime, store, bus, models, settings:settings.get});
    const server = await startWorkbench({}, {port:0, chat:{engine, bus, models, settings}});
    try {
      const url = new URL(server.url), capability = new URLSearchParams(url.hash.slice(1)).get('key');
      const headers = {connection:'close', authorization:`Bearer ${capability}`, origin:url.origin, 'content-type':'application/json'};
      const lookup=(id,ref)=>fetch(`${url.origin}/api/chat/conversations/${id}/memory/source/${ref}`,{headers});
      if(phase==='initial') {
        viewer=engine.createConversation({project,modelId:model.id}).id;
        source=engine.createConversation({project,modelId:model.id}).id;
        otherViewer=engine.createConversation({project,modelId:model.id}).id;
        const event=bus.replay(source)[0]; seq=event.seq;
        expected={seq,type:event.type,ts:event.ts};
        const at=new Date().toISOString(),scope=`project:${project}`;
        await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision,upserts:[{id:'fixture-note',scope,text:'quartz '+ 'fixture '.repeat(1500),source_kind:'stated',source_events:[event.event_id],agent_id:'coding',mode:'coding',type:'fact',status:'active',supersedes:[],created:at,updated:at}]});
        let received;
        faux.setResponses([fauxAssistantMessage(fauxToolCall('memory_search',{query:'quartz'}),{stopReason:'toolUse'}),fauxAssistantMessage(fauxToolCall('memory_read',{scope,id:'fixture-note'}),{stopReason:'toolUse'}),ctx=>{
          received=ctx.messages.filter(m=>m.role==='toolResult').map(m=>JSON.parse(m.content[0].text));return fauxAssistantMessage('The synthetic quartz note was retrieved successfully.');
        }]);
        const {turn}=await engine.runToCompletion(viewer,{text:'look up',access:'read',modelId:model.id});
        assert.equal(turn.status,'done',JSON.stringify(turn.blocks.map(b=>[b.kind,b.message??b.text?.slice(0,240),b.result?.slice(0,120)]))); toolTurn=turn.id;
        assert.deepEqual(engine.sessionMemory(viewer).lastInjection.entries,[]);
        refs=[received[0][0].sourceRef,received[1].sourceRef]; assert.ok(received[1].text.length>8000);
        for(const ref of refs)assert.match(ref,/^[a-f0-9]{64}$/);
        for(const raw of [event.event_id,source,toolTurn]) assert.ok(!JSON.stringify(received).includes(raw));
        await clickInBrowser(t,url,viewer,expected);
      }
      for(const ref of refs) {
        assert.deepEqual(await (await lookup(viewer,ref)).json(),expected);
        assert.equal((await lookup(otherViewer,ref)).status,404);
      }
      assert.equal((await lookup(viewer,'a'.repeat(64))).status,404);
      if (phase === 'initial') {
        // Simulate the shipped TTL schema at shutdown while keeping the original refs and tool blocks.
        store.db.exec(`DROP TRIGGER memory_tool_turn_deleted; DROP INDEX memory_tool_turn;
          ALTER TABLE memory_tool_receipts ADD COLUMN expires INTEGER NOT NULL DEFAULT 0;
          CREATE INDEX memory_tool_expiry ON memory_tool_receipts(expires)`);
        store.db.prepare('UPDATE memory_tool_receipts SET expires=?').run(issuedAt + 86400000);
      } else {
        await clickInBrowser(t,url,viewer,expected);
        assert.ok(!store.db.prepare('PRAGMA table_info(memory_tool_receipts)').all().some(c => c.name === 'expires'));
        const original=store.getConversation(source); store.saveConversation({...original,memoryEnabled:false});
        assert.equal((await lookup(viewer,refs[0])).status,404); store.saveConversation(original);
        const turn=store.getTurn(toolTurn);store.saveTurn({...turn,hidden:true});
        assert.equal((await lookup(viewer,refs[0])).status,404);store.saveTurn(turn);
        assert.deepEqual(await (await lookup(viewer,refs[0])).json(),expected);
        const file=readMemoryFiles(runtime);await commitMemoryFiles(runtime,{expectedRevision:file.revision,upserts:[{...file.entries[0],status:'archived'}]});
        assert.equal((await lookup(viewer,refs[1])).status,404);
        store.deleteConversation(viewer);
        assert.equal(store.db.prepare('SELECT count(*) AS n FROM memory_tool_receipts WHERE viewer=?').get(viewer).n,0);
      }
    } finally {await server.close();await engine.close();store.db.close();}
  }
});
