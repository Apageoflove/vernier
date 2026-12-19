import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

function catalog(faux: FauxProviderHandle): ModelCatalog {
  const info: ModelInfo = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime) => {
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(faux.provider);
      return r.getModel('faux', 'faux-1');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

test('repeated unsupported claims end incomplete after three continuations without an open ledger', async () => {
  const project = mkdtempSync(join(tmpRoot,'completion-stop-'));
  const runtime = join(project,'runtime');
  const store = openChatStore(runtime);
  const faux = fauxProvider({ provider:'faux', api:'faux', tokensPerSecond:5000, models:[{id:'faux-1',input:['text']}] });
  const engine = createChatEngine({runtime,store,bus:createEventBus(),models:catalog(faux),settings:defaultSettings});
  try {
    const conversation = engine.createConversation({project,modelId:'faux/faux-1'});
    faux.setResponses(Array.from({length:4}, () => fauxAssistantMessage('已完成。')));
    const {turn,text} = await engine.runToCompletion(conversation.id,{text:'hello',access:'read'});
    assert.equal(turn.status,'incomplete');
    assert.match(text,/未验证/);
    const attempts = store.db.prepare('SELECT count(*) AS n FROM hook_runs WHERE turnId=? AND command=? AND decision=?').get(turn.id,'builtin:completion-gate','block');
    assert.equal(attempts?.n,4);
  } finally { await engine.close(); store.db.close(); rmSync(project,{recursive:true,force:true}); }
});
