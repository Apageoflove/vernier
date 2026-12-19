import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { replaySession } from '../../src/chat/journal.ts';
import { readMemoryFiles, commitMemoryFiles } from '../../src/chat/memory-files.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

test('only the injected visible event resolves across authorized sessions, including after restart', async t => {
  const root = mkdtempSync(join(tmpRoot, 'memory-source-'));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:8, retryDelay:150}));
  const project = join(root,'project'), foreign = join(root,'foreign'), runtime = join(root,'runtime');
  mkdirSync(project); mkdirSync(foreign);
  const config = defaultSettings();
  const settings = { get: () => config };
  let viewer, source, other, event, turnId, privateId, exact, legacy;
  for (const phase of [0, 1]) {
    const store = openChatStore(runtime);
    const bus = createEventBus({runtime, origin: id => store.getConversation(id)?.origin});
    const faux = fauxProvider({provider:'memory-source', api:'faux', models:[{id:'m'}]});
    const model = {id:'memory-source/m', providerId:'memory-source', label:'Fixture', source:'custom', contextWindow:128000, maxOutputTokens:4096, toolCall:true};
    const models = {list: () => [model], get: id => id === model.id ? model : null, pick: () => model,
      register: async registry => { registry.registerNativeProvider(faux.provider); return registry.getModel('memory-source','m'); }};
    const engine = createChatEngine({store,bus,runtime,models,settings:settings.get});
    const server = await startWorkbench({list:()=>[]},{port:0,chat:{engine,bus,models,settings}});
    try {
      const url = new URL(server.url);
      const headers = {'content-type':'application/json',authorization:'Bearer '+new URLSearchParams(url.hash.slice(1)).get('key'),origin:url.origin};
      const api = (id, suffix='', method='GET') => fetch(`${url.origin}/api/chat/conversations/${id}/memory${suffix}`,{headers,method});
      const lookup = (id, ref) => api(id,'/source/'+ref);
      if (!phase) {
        viewer = engine.createConversation({project, modelId:model.id}).id;
        source = engine.createConversation({project, modelId:model.id}).id;
        other = engine.createConversation({project:foreign, modelId:model.id}).id;
        faux.setResponses([fauxAssistantMessage('fixture response')]);
        const run = await engine.runToCompletion(source,{text:'synthetic source turn', access:'read'});
        assert.equal(run.turn.status,'done'); turnId = run.turn.id;
        event = replaySession(runtime,source).find(row => row.type === 'block');
        bus.emit({type:'notification',level:'info',message:'fixture only',conversationId:source,visibility:'private'});
        // Inspect only this test's freshly created journal for the private negative fixture.
        const {readFileSync} = await import('node:fs');
        privateId = JSON.parse(readFileSync(join(runtime,'chat-events.jsonl'),'utf8').trimEnd().split('\n').at(-1)).event_id;
        const notes = [ ['exact',event.event_id,'long preview '.repeat(100)+'OMITTED-TAIL','fact'], ['turn',turnId,'legacy turn','preference'],
          ['foreign',replaySession(runtime,other)[0].event_id,'foreign note','preference'], ['private',privateId,'private note','preference'], ['fake','fabricated','fabricated note','preference'], ['empty','','empty reference','preference'], ['no-source',null,'missing reference','preference'] ];
        const at = new Date().toISOString();
        await commitMemoryFiles(runtime,{expectedRevision:readMemoryFiles(runtime).revision, upserts:notes.map(([id,ref,text,type])=>({
          id,scope:`project:${project}`,source_kind:'stated',source_events:id === 'exact' ? [turnId,ref] : id === 'no-source' ? [] : [ref],agent_id:'coding',mode:'coding',type,status:'active',supersedes:[],created:at,updated:at,text}))});
        let wire; faux.setResponses([ctx => { wire=JSON.stringify(ctx); return fauxAssistantMessage('ok'); }]);
        assert.equal((await engine.runToCompletion(viewer,{text:'xyz',access:'read'})).turn.status,'done');
        const data = await (await api(viewer)).json();
        const entries = data.lastInjection.entries;
        const preview = entries.find(row => row.text.startsWith('long preview'));
        assert.ok(wire.includes(preview.text)); assert.ok(!wire.includes('OMITTED-TAIL')); assert.ok(!preview.text.includes('OMITTED-TAIL'));
        exact = preview.sourceRef; legacy = entries.find(row=>row.text==='legacy turn').sourceRef;
        assert.equal(entries.length,7);
        assert.equal(entries.filter(row=>row.sourceRef).length,2);
        for (const raw of [event.event_id,privateId,turnId,source,'fabricated"']) {
          assert.ok(!JSON.stringify(data).includes(raw)); assert.ok(!wire.includes(raw));
        }
      }
      const expected = {seq:event.seq,type:event.type,ts:event.ts};
      assert.deepEqual(await (await lookup(viewer,exact)).json(),expected);
      assert.equal((await (await lookup(viewer,legacy)).json()).type,'turn');
      for (const ref of ['0'.repeat(64),event.event_id,turnId,privateId]) assert.equal((await lookup(viewer,ref)).status,404);
      assert.equal((await lookup(other,exact)).status,404);
      assert.equal((await api(viewer,'/source/'+exact,'POST')).status,405);
      const original=store.getConversation(source);
      for (const patch of [{origin:'bot:fixture'},{project:foreign},{permission:original.permission === 'full' ? 'ask' : 'full'},{memoryEnabled:false}]) {
        store.saveConversation({...original,...patch}); assert.equal((await lookup(viewer,exact)).status,404);
      }
      store.saveConversation(original); config.learning.memory=false;
      assert.equal((await lookup(viewer,exact)).status,404); config.learning.memory=true;
      if (!phase) {
        const current=store.getConversation(viewer);
        const row=current.lastMemoryInjection.entries.find(r=>r.sourceRef===legacy);
        delete row.sourceSeq; delete row.sourceRef; row.sourceEventId=turnId; row.sourceSessionId=source;
        delete current.lastMemoryInjection.entries.find(r=>r.sourceRef===exact).sourceSeq;
        store.saveConversation(current);
      } else {
        const data=await (await api(viewer)).text(); assert.ok(!data.includes(turnId)); assert.ok(!data.includes(source));
      }
    } finally { await server.close(); await engine.close(); store.db.close(); }
  }
});
