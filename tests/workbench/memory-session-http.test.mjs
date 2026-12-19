import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { readActiveMemoryEntry, readMemoryFiles, commitMemoryFiles } from '../../src/chat/memory-files.ts';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

test('real workbench and engine retain the memory choice only for the selected session', async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const root = mkdtempSync(join(tmpRoot, 'memory-session-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  const project = join(root, 'project'), runtime = join(root, 'runtime');
  mkdirSync(project);
  const note = 'synthetic preference tau-179';
  let first, second, snapshot;
  for (const phase of ['initial', 'reopen']) {
    const store = openChatStore(runtime);
    const bus = createEventBus({runtime, origin: id => store.getConversation(id)?.origin});
    const config = defaultSettings();
    config.learning.memoryTokenBudget = 384;
    const settings = { get: () => config };
    const faux = fauxProvider({provider:'memory-fixture', api:'faux', models:[{id:'m'}]});
    const model = {id:'memory-fixture/m', providerId:'memory-fixture', label:'Fixture', source:'custom', contextWindow:128000, maxOutputTokens:4096, toolCall:true};
    const models = {list: () => [model], get: id => id === model.id ? model : null, pick: () => model,
      register: async registry => { registry.registerNativeProvider(faux.provider); return registry.getModel('memory-fixture','m'); }};
    const memoryAdapter = phase === 'initial' ? { rank() { throw Error('local adapter unavailable'); } } : undefined;
    const engine = createChatEngine({ store, bus, runtime, models, settings: settings.get, memoryAdapter });
    let server;
    try {
      server = await startWorkbench({list: () => []}, {port: 0, chat: {engine, bus, models, settings}});
      const url = new URL(server.url);
      const token = new URLSearchParams(url.hash.slice(1)).get('key');
      const headers = {authorization: `Bearer ${token}`, origin: url.origin, 'content-type': 'application/json'};
      async function memory(id, value) {
        const response = await fetch(`${url.origin}/api/chat/conversations/${id}/memory`, {headers,
          method: value === undefined ? 'GET' : 'PATCH', body: value === undefined ? undefined : JSON.stringify({enabled:value})});
        assert.equal(response.status, 200);
        return response.json();
      }
      if (phase === 'initial') {
        first = engine.createConversation({project}).id;
        second = engine.createConversation({project}).id;
        assert.deepEqual((await memory(first)).retrieval, { mode: 'local-adapter', degraded: false });
        assert.equal((await memory(first)).enabled, true);
        assert.equal((await memory(first, false)).enabled, false);
        faux.setResponses([fauxAssistantMessage('Recorded synthetic preference')]);
        const {turn: sourceTurn} = await engine.runToCompletion(second,{text:'My synthetic preference is tau-179',access:'read'});
        assert.equal(sourceTurn.status,'done');
        const at = '2026-12-04T00:00:00.000Z';
        const item = {id:'test-note',scope:`project:${project}`,source_kind:'stated',source_events:[sourceTurn.id],agent_id:'coding',mode:'coding',type:'preference',status:'active',supersedes:[],created:at,updated:at,text:note};
        await commitMemoryFiles(runtime, {expectedRevision: readMemoryFiles(runtime).revision, upserts: [item, { ...item, id: 'shared-note', scope: 'shared:user', text: 'shared synthetic preference' }]});
        const topic = readActiveMemoryEntry(runtime, item.scope, item.id, new Set([item.scope]));
        const directory = join(dirname(dirname(topic.path)), 'MEMORY.md');
        appendFileSync(directory, '\n手改索引 <标记> 🍵\n' + '过长'.repeat(700) + '\n');
        let wire;
        faux.setResponses([ctx => {wire=ctx.messages.find(message => message.role === 'system').content; return fauxAssistantMessage('fixture reply');}]);
        const {turn} = await engine.runToCompletion(second,{text:'check settings',access:'read'});
        assert.equal(turn.status,'done');
        assert.ok(wire.includes(note), 'provider received the project preference');
        snapshot = (await memory(second)).lastInjection;
        const block = wire.match(/<memory>\n[^]*?\n<\/memory>/u)?.[0];
        assert.ok(block?.includes('手改索引 &lt;标记&gt; 🍵'));
        assert.ok(block.includes('shared synthetic preference'));
        assert.ok(!block.includes('过长'));
        const lines = block.split('\n');
        assert.equal(snapshot.bytes, Buffer.byteLength(block));
        const frameBytes = Buffer.byteLength(lines.slice(0, 2).join('\n') + '\n' + lines.at(-1));
        assert.equal(snapshot.scopes.reduce((sum, row) => sum + row.bytes, frameBytes), snapshot.bytes);
        for (const row of snapshot.scopes) {
          const segments = lines.slice(2, -1).filter(line => line.includes(`scope="${row.scope}"`));
          assert.equal(row.bytes, segments.reduce((sum, line) => sum + Buffer.byteLength('\n' + line), 0));
          assert.equal('budgetBytes' in row, false);
        }
        const receipt = snapshot?.entries.find(row => row.text === note);
        assert.match(receipt.sourceRef, /^[0-9a-f]{64}$/);
        const evidence = await fetch(`${url.origin}/api/chat/conversations/${second}/memory/source/${receipt.sourceRef}`, {headers});
        assert.equal(evidence.status,200);
        assert.equal((await evidence.json()).type,'turn');
        assert.equal(snapshot.budgetBytes, 384 * 4);
        assert.ok(snapshot.bytes > 0 && snapshot.bytes <= snapshot.budgetBytes);
      }
      const retrieval = { mode: 'sqlite-fts', degraded: phase === 'initial' };
      assert.deepEqual(await memory(first), {conversationId:first, enabled:false, retrieval, lastInjection:null});
      assert.deepEqual(await memory(second), {conversationId:second, enabled:true, retrieval, lastInjection:snapshot});
      if (phase === 'reopen') {
        assert.equal((await memory(second, false)).enabled, false);
        let request;
        faux.setResponses([ctx => { request = ctx; return fauxAssistantMessage('fixture reply'); }]);
        const {turn} = await engine.runToCompletion(second,{text:'check current task state',access:'read'});
        assert.equal(turn.status, 'done');
        assert.ok(request, 'provider received the turn after disabling memory');
        assert.equal(JSON.stringify(request).includes(note), false);
        assert.ok(JSON.stringify(request.messages).includes('Current harness state:'));
        assert.ok(!(request.tools ?? []).some(tool => ['memory_read', 'memory_search'].includes(tool.name)));
      }
    } finally { await server?.close(); await engine.close(); store.db.close(); }
  }
});