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

const root = `${tmpRoot}/harness-living-goals-` + process.pid;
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
  return { info:models[0]!.info, bus, engine, conversation, faux: models[0]!.faux, store, events, runtime, settings, project, dir };
}

function waitFor<T>(env: Env, pick: (e: ChatEvent) => T | undefined, ms = 30000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for event')); }, ms);
    const off = env.bus.subscribe((e) => { const v = pick(e); if (v !== undefined) { clearTimeout(timer); off(); resolve(v); } });
  });
}


test('desktop queue persists one revision per acknowledged steer, side questions stay local and verbal completion is blocked',async t=>{
  const env=setup(420);
  t.after(async()=>{await env.engine.close();env.store.db.close()});
  env.settings.steer={...env.settings.steer,preempt:'boundary',preemptDebounceMs:400,pendingApproval:'keep'};
  const {id}=env.conversation;
  env.faux.setResponses(['正在评估。'.repeat(85),'已经完成。','全部通过。','自报完成。'].map(s=>fauxAssistantMessage([fauxText(s)])));
  const first=waitFor(env,e=>e.type==='delta'?e:undefined,3500);
  const {turnId}=await env.engine.send(id,{text:'整理导出；统计数量'});
  await first;
  const key='living:v1:'+id+':'+turnId;
  const end=waitFor(env,e=>e.type==='turn'&&e.turn.id===turnId&&e.turn.status!=='running'?e.turn:undefined,5500);
  await env.engine.send(id,{text:'现在进度如何？',delivery:'steer',requestId:'side'});
  assert.equal(env.store.getState<any>(key)?.epoch,1);
  const message={text:'把整理导出改为打印，另外加入预览，必须离线',delivery:'steer' as const,requestId:'mix'};
  await env.engine.send(id,message);
  await env.engine.send(id,message);
  const turn=await end;
  const ledger=env.store.getState<any>(key);
  assert.equal(ledger?.epoch,2);
  assert.equal(ledger.nodes[0].state,'void');
  assert.deepEqual(ledger.rules,['必须离线']);
  assert.deepEqual(ledger.nodes.filter((g:any)=>g.state==='open').map((g:any)=>g.text),['统计数量','打印','加入预览']);
  assert.equal(turn.status,'incomplete');
  assert.ok(turn.blocks.some(b=>b.id==='notice:live-status'));
  assert.ok(turn.blocks.some(b=>b.kind==='notice'&&b.id==='notice:live-goals'&&b.text.includes('未验收')));
});

test('Pi provider actually sees a method only on the child request after read',async t=>{
 const env=setup(100000);
 t.after(async()=>{await env.engine.close();env.store.db.close()});
 env.info.source='magpie';
 env.info.supportedReasoningLevels=['low','medium','high'];
 const path=join(env.project,'sample.ts');
 writeFileSync(path,'const val=44');
 const seen:boolean[]=[];
 env.faux.setResponses([
  context=>{seen.push(JSON.stringify(context).includes('METHOD_FIXTURE'));return fauxAssistantMessage([fauxToolCall('read',{path},{id:'read-proof'})])},
  context=>{seen.push(JSON.stringify(context).includes('METHOD_FIXTURE'));return fauxAssistantMessage([fauxText('已回读 sample.ts')])},
 ]);
 const result=await env.engine.extensionContext!(env.conversation.id).spawnChild({
   systemPrompt:'Inspect the requested sample.',prompt:'read sample.ts',modelId:env.info.id,tools:['read'],permission:'ask',cwd:env.project,
   execution:{modelId:env.info.id,agentThinking:'high',nativeOutput:true,tokenLimit:1,tier:'T2',reason:'read first',
     mountMethods:blocks=>blocks.some(b=>b.kind==='tool'&&b.status==='done'&&b.name==='read')?'METHOD_FIXTURE':undefined}
 });
 assert.deepEqual(seen,[false,true],JSON.stringify(result).slice(0,420));
 assert.equal(result.status,'completed');
});

test('an explicit read-only rule denies a write even with full permission',async t=>{
 const env=setup(100000);
 t.after(async()=>{await env.engine.close();env.store.db.close()});
 const path=join(env.project,'guarded.ts');
 writeFileSync(path,'before');
 env.faux.setResponses([
  fauxAssistantMessage([fauxToolCall('write',{path,content:'after'},{id:'unexpected-write'})]),
  fauxAssistantMessage([fauxText('未执行。')]),
  fauxAssistantMessage([fauxText('工具被拒绝。')])
 ]);
 const end=waitFor(env,e=>e.type==='turn'&&e.turn.status!=='running'?e.turn:undefined,5000);
 await env.engine.send(env.conversation.id,{text:'全程只读；检查 guarded.ts'});
 const turn=await end;
 assert.equal(readFileSync(path,'utf8'),'before');
 assert.ok(turn.blocks.some(b=>b.kind==='tool'&&b.status==='denied'));
});
