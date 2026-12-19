import { createHash } from 'node:crypto';
import { pathKey } from '../../src/platform.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { registerMemoryBot } from '../../src/chat/memory-grants.ts';
import { memoryProposals } from '../../src/chat/memory-proposals.ts';
import { readMemoryFiles, commitMemoryFiles } from '../../src/chat/memory-files.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

test('revoking a binding filters historical receipts across workbench reads and restart', async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const root = mkdtempSync(join(tmpRoot, 'receipt-grant-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  const project = join(root, 'project'), runtime = join(root, 'runtime');
  mkdirSync(project);
  const secret = 'synthetic restricted preference', retained = 'synthetic retained preference';
  let id, scope, sourceRef, expected;
  for (const phase of ['initial', 'reopened']) {
    const store = openChatStore(runtime);
    const bus = createEventBus({ runtime, db: store.db, origin: id => store.getConversation(id)?.origin });
    const config = defaultSettings(), settings = { get: () => config };
    const faux = fauxProvider({ provider: 'receipt', api: 'faux', models: [{ id: 'm' }] });
    const model = { id: 'receipt/m', providerId: 'receipt', label: 'Fixture', source: 'custom', contextWindow: 128000, maxOutputTokens: 4096, toolCall: true };
    const models = { list: () => [model], pick: () => model, get: () => model,
      register: async registry => { registry.registerNativeProvider(faux.provider); return registry.getModel('receipt', 'm'); } };
    const engine = createChatEngine({ store, bus, runtime, models, settings: settings.get });
    const chat = { engine, bus, settings, models, commands: () => [], memoryProposals: memoryProposals(runtime, store, settings.get) };
    const server = await startWorkbench({ list: () => [] }, { port: 0, chat });
    try {
      const url = new URL(server.url);
      const headers = { authorization: 'Bearer ' + new URLSearchParams(url.hash.slice(1)).get('key'), origin: url.origin, 'content-type': 'application/json' };
      async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
        const response = await fetch(url.origin + '/api/chat/' + path, { method, headers, body: JSON.stringify(body) });
        assert.equal(response.status, 200, path);
        return response.json();
      }
      if (phase === 'initial') {
        id = (await api('conversations', { project, modelId: model.id })).id;
        const botHome = join(root,'bot-home'); mkdirSync(botHome);
        const identity = { channel: 'telegram', project:botHome, accountId: 'fixture', chatId: 'chat', senderId: 'sender', isGroup: false };
        const tuple = [identity.channel, identity.accountId, pathKey(botHome), 'private', identity.chatId, identity.senderId];
        const key = createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
        const bot = engine.createConversation({ project:botHome, modelId: model.id, origin: `bot:telegram:v2:private:${key}` });
        const principal = registerMemoryBot(store, bot.id, identity);
        const bindings = `conversations/${id}/memory-bindings`;
        const bound = await api(bindings, { bot: principal, bound: true });
        scope = 'shared:' + bound.bots.find(row => row.id === principal).audience;
        const desktopEvent = bus.replay(id)[0], botEvent = bus.replay(bot.id)[0];
        const at = new Date().toISOString();
        const rows = [[scope, secret], ['shared:user', retained], [scope,'desktop evidence']].map(([scope, text], i) => ({ id: `fixture-${i}`, scope, text,
          source_kind: 'stated', source_events: [i === 0 ? botEvent.event_id : desktopEvent.event_id], agent_id: 'coding', mode: 'coding', type: 'preference', status: 'active', supersedes: [], created: at, updated: at }));
        await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: rows });
        let wire;
        faux.setResponses([ctx => { wire = JSON.stringify(ctx); return fauxAssistantMessage('ok'); }]);
        const { turnId } = await api(`conversations/${id}/send`, { text: 'fixture turn' });
        const deadline = Date.now() + 15000;
        let turn;
        do {
          turn = (await api(`conversations/${id}`)).turns.find(row => row.id === turnId);
          if (turn?.status !== 'running') break;
          await new Promise(resolve => setTimeout(resolve, 25));
        } while (Date.now() < deadline);
        assert.equal(turn?.status, 'done');
        assert.ok(wire.includes(secret)); assert.ok(wire.includes(retained));
        const memory = `conversations/${id}/memory`;
        const before = (await api(memory)).lastInjection;
        sourceRef = before.entries.find(row => row.text === secret).sourceRef;
        assert.match(sourceRef, /^[0-9a-f]{64}$/);
        const summary = ({seq,type,ts}) => ({seq,type,ts});
        const lookup = (viewer, ref) => fetch(`${url.origin}/api/chat/conversations/${viewer}/memory/source/${ref}`,{headers});
        assert.deepEqual(await (await lookup(id,sourceRef)).json(),summary(botEvent));
        faux.setResponses([fauxAssistantMessage('synthetic bot reply')]);
        assert.equal((await engine.runToCompletion(bot.id,{text:'fixture',access:'read'})).turn.status,'done');
        const botRows=(await api(`conversations/${bot.id}/memory`)).lastInjection.entries;
        const desktopRef=botRows.find(row=>row.text==='desktop evidence').sourceRef;
        assert.deepEqual(await (await lookup(bot.id,desktopRef)).json(),summary(desktopEvent));
        assert.ok(!botRows.find(row=>row.text===retained).sourceRef);
        const original = store.getConversation(bot.id);
        store.saveConversation({...original,origin:original.origin.replace(':private:',':group:')});
        assert.equal((await lookup(id,sourceRef)).status,404);
        store.saveConversation(original);
        await api(bindings, { bot: principal, bound: false });
        assert.equal((await lookup(id,sourceRef)).status,404);
        assert.equal((await lookup(bot.id,desktopRef)).status,404);
        await api(bindings, { bot: principal, bound: true });
        assert.ok(before.scopes.find(row => row.scope === scope).bytes > 0);
        assert.equal(before.entries.find(row => row.scope === 'shared:user').text, retained);
        assert.deepEqual((await api(memory, { enabled: false }, 'PATCH')).lastInjection, before);
        await api(bindings, { bot: principal, bound: false });
        expected = { ...before, scopes: before.scopes.filter(row => row.scope !== scope), entries: before.entries.filter(row => row.scope !== scope) };
      }
      const base = `conversations/${id}`;
      assert.deepEqual(await api(base + '/memory'), { conversationId: id, enabled: false, retrieval: { mode: 'sqlite-fts', degraded: false }, lastInjection: expected });
      const list = (await api('bootstrap')).conversations;
      const detail = await api(base);
      const updated = await api(base + '/update', { pinned: true });
      const replay = await api('replay', { session_id: id });
      const marker = 'receipt-stream-finished';
      bus.emit({ type: 'notification', conversationId: id, level: 'info', message: marker });
      const sse = await fetch(url.origin + '/api/chat/events', { method: 'POST', body: JSON.stringify({ since: 0 }), headers, signal: AbortSignal.timeout(10000) });
      assert.equal(sse.status, 200);
      const reader = sse.body.getReader(), decoder = new TextDecoder();
      let stream = '';
      try {
        while (!stream.includes(marker)) {
          const part = await reader.read(); assert.equal(part.done, false);
          stream += decoder.decode(part.value, { stream: true });
        }
      } finally { await reader.cancel(); }
      assert.ok(stream.includes('"type":"conversation"'));
      for (const value of [list, detail, updated, replay, stream]) {
        const text = JSON.stringify(value);
        for (const forbidden of [secret, scope, sourceRef, 'lastMemoryInjection', 'memoryUsage']) assert.ok(!text.includes(forbidden), forbidden);
      }
    } finally { await server.close(); await engine.close(); store.db.close(); }
  }
});
