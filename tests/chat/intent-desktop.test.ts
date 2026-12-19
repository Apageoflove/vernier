/** Exercise desktop revision policy with a real Pi session and entirely local provider. */
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-intent-v2-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* a live handle may linger briefly */ } });
let counter = 0;

type Faux = { id: string; faux: FauxProviderHandle; info: ModelInfo };

function model(provider: string, tokensPerSecond: number): Faux {
  const faux = fauxProvider({ provider, api: 'faux', tokensPerSecond, models: [{ id: 'm', reasoning: true, input: ['text'] }] });
  const info: ModelInfo = { id: `${provider}/m`, label: provider, source: 'custom', providerId: provider, api: 'openai-completions', toolCall: true,
    reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return { id: info.id, faux, info };
}

function catalog(models: Faux[]): ModelCatalog {
  const byId = new Map(models.map((m) => [m.id, m]));
  return {
    list: () => models.map((m) => m.info), get: (id) => byId.get(id)?.info ?? null, refresh: async () => models.map((m) => m.info),
    pick: (...preferred) => (preferred.map((p) => (p ? byId.get(p) : undefined)).find(Boolean) ?? models[0]!).info,
    register: async (runtime, id) => {
      const m = byId.get(id);
      if (!m) return undefined;
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(m.faux.provider);
      return r.getModel(m.info.providerId, 'm');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

type Env = ReturnType<typeof setup>;

function setup(tokensPerSecond = 200) {
  const dir = join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const models = [model('faux', tokensPerSecond)];
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  const engine = createChatEngine({ intentPolicy:'versioned', runtime, store, bus, models: catalog(models), settings: () => settings, extensions: [], piRetryBaseMs: 5, backgroundReadyMs: 4000 });
  const conversation = engine.createConversation({ project, permission: 'full' });
  const events: ChatEvent[] = [];
  bus.subscribe((e) => { events.push(e); });
  return { bus, engine, conversation, faux: models[0]!.faux, store, events, runtime, settings, project, dir };
}

function waitFor<T>(env: Env, pick: (e: ChatEvent) => T | undefined, ms = 30000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for event')); }, ms);
    const off = env.bus.subscribe((e) => { const v = pick(e); if (v !== undefined) { clearTimeout(timer); off(); resolve(v); } });
  });
}


test('a correction revokes even a keep-mode approval before the next await',async t=>{
  const env=setup(100000);
  t.after(async()=>{await env.engine.close();env.store.db.close();});
  env.settings.steer={...env.settings.steer,preempt:'auto',preemptDebounceMs:400,pendingApproval:'keep'};
  const target=join(env.project,'edit.txt');
  writeFileSync(target,'original');
  const {id}=env.engine.createConversation({project:env.project,permission:'ask'});
  env.faux.setResponses([
    ()=>fauxAssistantMessage([fauxToolCall('edit',{path:target,edits:[{oldText:'original',newText:'changed'}]},{id:'old-edit'})]),
    fauxAssistantMessage([fauxText('收到。')]),
  ]);
  const seen=waitFor(env,e=>e.type==='block'&&e.block.kind==='approval'?e.block:undefined,3500);
  await env.engine.send(id,{text:'改这个文件'});
  const card=await seen;
  const send=env.engine.send(id,{text:'先别改了',delivery:'steer',requestId:'revision-2'});
  const invalidated=env.events.some(e=>e.type==='steer_approval_voided' && e.payload.approvalIds.includes(card.approvalId));
  await send;
  assert.equal(invalidated,true);
  assert.equal(readFileSync(target,'utf8'),'original');
  const state=env.store.getState<{revision:number;kind:string}>('intent:v1:'+id);
  assert.equal(state?.revision,2);
  assert.equal(state?.kind,'replace');
});
