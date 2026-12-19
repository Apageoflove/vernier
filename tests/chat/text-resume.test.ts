/** Exercise ordinary main turns through Pi's offline provider and the persisted chat store. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider, fauxThinking } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Exercise the same manual continuation used by the desktop, without granting any auto-spend. */
async function continueOnce(t: TestContext, prefix:string, reply:string, expected?:string) {
  const root = mkdtempSync(join(tmpRoot, 'truncated-turn-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'main', reasoning: true, contextWindow: 128000, input: ['text'] }] });
  const info: ModelInfo = { id: 'fake/main', label: 'Offline main', source: 'custom', providerId: 'fake',
    api: 'openai-completions', toolCall: true, reasoning: true, vision: false, contextWindow: 128000,
    maxOutputTokens: 4096, pricing: null };
  const models: ModelCatalog = {
    list: () => [info], get: id => id === info.id ? info : null, pick: () => info, refresh: async () => [info],
    register: async (rt, id) => {
      assert.equal(id, info.id);
      assert.ok(rt instanceof ModelRuntime);
      rt.registerNativeProvider(faux.provider);
      return rt.getModel('fake', 'main');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  const store = openChatStore(runtime), settings = defaultSettings();
  const engine = createChatEngine({ runtime, store, bus: createEventBus(), models, settings: () => settings, extensions: [] });
  t.after(async () => {
    await engine.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const { id } = engine.createConversation({ project, modelId: info.id });
  faux.setResponses([answer(prefix || [fauxThinking('hidden')],{stopReason:'length'}),answer(reply)]);
  const {turnId}=await engine.send(id,{text:'请给出完整示例'});
  async function wait() {
    const deadline=Date.now()+5000;
    while(engine.isBusy!(id)&&Date.now()<deadline)await delay(10);
    assert.equal(engine.isBusy!(id),false);
    return store.getTurn(turnId)!;
  }
  const first=await wait();
  assert.equal(first.status,'incomplete');
  assert.ok(first.textPoint,JSON.stringify(first.blocks));
  assert.equal(faux.state.callCount,1);
  await engine.continue!(id,turnId);
  const final=await wait();
  assert.equal(faux.state.callCount,2,JSON.stringify(final.blocks));
  assert.equal(final.status,expected?'done':'incomplete',JSON.stringify(final.blocks));
  assert.deepEqual(final.blocks.filter(b=>b.kind==='text').map(b=>b.text),[expected??prefix]);
  assert.equal(Boolean(final.textPoint),!expected);
  assert.equal(store.listTurns(id,true).length,1);
  assert.ok(!JSON.stringify(final.blocks).includes('hidden'));
}
test('one click continues a partial string into the original block',t=>continueOnce(t,'const x="','const x="茶";','const x="茶";'));
test('bad overlap is withheld and the checkpoint survives',t=>continueOnce(t,'const x="','different";'));
test('a thinking-only cutoff can recover without showing reasoning',t=>continueOnce(t,'','可见正文','可见正文'));
