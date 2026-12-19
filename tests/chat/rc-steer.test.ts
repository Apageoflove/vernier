import {randomUUID} from 'node:crypto';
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

const root = `${tmpRoot}/rc-steer-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* a live handle may linger briefly */ } });
let counter = 0;

type Faux = { id: string; faux: FauxProviderHandle; info: ModelInfo };

function model(provider: string, tokensPerSecond: number): Faux {
  const faux = fauxProvider({ provider, api: 'faux', tokensPerSecond, models: [{ id: 'm', reasoning: true, input: ['text'] }] });
  const info: ModelInfo = { id: `${provider}/m`, label: provider, source: 'magpie',supportedReasoningLevels:['low','medium','high'], providerId: provider, api: 'openai-completions', toolCall: true,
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

function setup(tokensPerSecond = 200, manual=false) {
  const dir = join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const models = [model('faux', tokensPerSecond)];
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = defaultSettings();settings.features={...settings.features!,promptCacheLayers:true};
  const engine = createChatEngine({turnChecks:rows=>({
    scope:'files',revision:1,runner:'exact',snapshot:()=>readFileSync(join(project,'atomic.txt'),'hex'),required:rows.map(r=>r.id),
    run:async body=>({exit:0,skipped:0,checks:rows.map(r=>({id:r.id,ok:rows.length===2&&(r.text.includes('atomic.txt')?readFileSync(join(project,'atomic.txt'),'hex')==='5237':body==='交付回执')}))})
  }),intentPolicy:'versioned', runtime, store, bus, models: catalog(models), settings: () => settings, extensions: [], piRetryBaseMs: 5, backgroundReadyMs: 4000 });
  const conversation = engine.createConversation({ project, autoRoute:manual?'manual':'balanced', permission: 'full' });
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


const plain=(text:string)=>fauxAssistantMessage([fauxText(text)]);
const notices=(turn:Turn)=>turn.blocks.map(b=>b.kind==='notice'?b.text:'').join(' ');
const turnEnd=(env:Env,id:string,ms:number)=>waitFor(env,e=>e.type==='turn'&&e.turn.id===id&&e.turn.status!=='running'?e.turn:undefined,ms);
for(const [i,[next,want]] of [
 ['紧急复核账户权限和导出隐私（只判断：普通用户无导出权限却能导出，回复 越权 或 合规）','high'],
 ['优先处理日志重复出现的异常根因','medium'],
 ['优先处理系统架构和失败回滚设计','medium'],
 ['优先处理窗口组件交互实现','medium'],
 ['紧急复核账户权限和导出隐私','high']
].entries()){
 test('Pi next request after a real atomic write #'+i,async()=>{
  const task='把“旧标题”改成“R7”，把替换后的两字节内容存入新文件 atomic.txt。';
  const env=setup(1200,false),target=join(env.project,'atomic.txt');
  const packets:Array<{reasoning_effort?:string;prefix:string;tail:string}>=[];
  const record=(ctx:any,options:any)=>{
    packets.push(JSON.parse(JSON.stringify({reasoning_effort:options.reasoning,prefix:JSON.stringify(ctx.messages[0]),tail:JSON.stringify(ctx.messages.slice(1))})));
  };
  env.faux.setResponses([(ctx,opt)=>{record(ctx,opt);return fauxAssistantMessage([fauxToolCall('write',{path:'atomic.txt',content:'R7'},{id:'call-write'})])},
    (ctx,opt)=>{record(ctx,opt);return plain(i===4?'缺证':'交付回执')}]);
  let steer:Promise<unknown>|undefined;
  const off=env.bus.subscribe(e=>{
   if(!steer&&e.type==='block'&&e.block.kind==='tool'&&e.block.name==='write'&&e.block.status==='running'){
    steer=env.engine.send(env.conversation.id,{text:next,delivery:'steer',requestId:randomUUID()});
   }
  });
  try {
   const {turnId}=await env.engine.send(env.conversation.id,{text:task});
   const end=await turnEnd(env,turnId,5000);
   await steer;
   assert.ok(steer);
   assert.equal(readFileSync(target,'utf8'),'R7');
   assert.equal(end.blocks.filter(b=>b.kind==='tool'&&b.name==='write').length,1);
   assert.deepEqual(packets.map(p=>p.reasoning_effort),['low',want]);
   assert.ok(packets[0]!.prefix===packets[1]!.prefix);
   assert.ok(packets[1]!.tail.includes(next));
   if(i===3)assert.ok(!packets[1]!.tail.includes('【方法 frontend-ui】'));
   assert.equal(end.status,i===4?'incomplete':'done',notices(end));
  }finally{off();await env.engine.close();env.store.db.close()}
 });
}
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
test('restricted transport sends all six directed level transitions over loopback',async()=>{
 const env=setup(1500);
 const requests:string[]=[],headers=new Set<string>();
 const server=createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  const packet=JSON.parse(Buffer.concat(chunks).toString());
  requests.push(packet.reasoning_effort);headers.add(packet.messages[0].content);
  res.end('{}');
 });
 await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
 const url='http://127.0.0.1:'+(server.address() as AddressInfo).port;
 const mid='优先处理系统架构和失败回滚设计',high='紧急复核账户权限和导出隐私',low='优先处理把“旧标题”改成“新标题”';
 const edits=[mid,high,low,high,mid,low];
 const ids=new Set<string>(),pending:Promise<unknown>[]=[];
 const off=env.bus.subscribe(e=>{
   if(e.type!=='block'||e.block.kind!=='tool'||e.block.name!=='write'||e.block.status!=='running'||ids.has(e.block.id))return;
   const text=edits[ids.size];ids.add(e.block.id);
   if(text)pending.push(env.engine.send(env.conversation.id,{text,delivery:'steer',requestId:randomUUID()}));
 });
 try{
  env.faux.setResponses([...edits,'','',''].map((_,i)=>async(ctx:any,opt:any)=>{
   const res=await fetch(url,{method:'POST',redirect:'error',body:JSON.stringify({reasoning_effort:opt.reasoning,messages:ctx.messages})});
   await res.text();
   return i>=edits.length?plain('正在核实尚缺资料。'):fauxAssistantMessage([fauxToolCall('write',{path:'file'+i+'.txt',content:'R7'},{id:'write'+i})]);
  }));
  const {turnId}=await env.engine.send(env.conversation.id,{text:'把“旧标题”改成“新标题”'});
  const end=await turnEnd(env,turnId,6500);
  await Promise.all(pending);
  assert.deepEqual(requests,['low','medium','high','low','high','medium','low','low']);
  assert.equal(headers.size,1);
  assert.equal(end.status,'incomplete',JSON.stringify(end.blocks.filter(b=>b.kind==='error'||b.kind==='notice')));
  assert.equal(ids.size,6);
 }finally{off();server.close();await env.engine.close();env.store.db.close()}
});
