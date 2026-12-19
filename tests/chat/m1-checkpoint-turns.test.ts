import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {createChatEngine} from '../../src/chat/engine.ts';
import {createCheckpoints} from '../../src/chat/checkpoints.ts';
import {createEventBus, defaultSettings, openChatStore} from '../../src/chat/store.ts';
import type {ModelCatalog, ModelInfo, Turn} from '../../src/chat/types.ts';
import type {ModelRuntime} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import {fauxProvider, fauxAssistantMessage, fauxToolCall} from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import {tmpRoot} from '../helpers/platform.ts';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpRoot, 'real-turns-'));
  const project = join(dir, 'project'), runtime = join(dir, 'runtime');
  fs.mkdirSync(project);
  const faux = fauxProvider({provider: 'local-fixture', api: 'faux', tokensPerSecond: 5000, models: [{id: 'm'}]});
  const info: ModelInfo = {id:'local-fixture/m', label:'fixture', source:'custom', providerId:'local-fixture', api:'openai-completions', toolCall:true, reasoning:false, vision:false, contextWindow:128000, maxOutputTokens:4096, pricing:null};
  const models: ModelCatalog = {list:()=>[info], get:()=>info, refresh:async()=>[info], pick:()=>info,
    register:async runtime => {const r = runtime as ModelRuntime; r.registerNativeProvider(faux.provider); return r.getModel(info.providerId,'m');},
    listProviders:()=>[], saveProvider:async()=>{}, deleteProvider:async()=>{}, testProvider:async()=>({ok:true,detail:'',models:[]}), start(){}, stop(){}};
  function open() {
    const store = openChatStore(runtime), bus = createEventBus();
    const engine = createChatEngine({runtime, store, bus, models, settings:defaultSettings, extensions:[], piRetryBaseMs: 1});
    return {engine, bus, store, async close(){await engine.close(); store.db.close();}};
  }
  let session = open();
  t.after(async () => {await session.close(); fs.rmSync(dir, {recursive:true, force:true});});
  const {id} = session.engine.createConversation({project, permission:'full', modelId:info.id});
  return {faux, runtime, project, id, get session() {return session;}, async reopen(){await session.close(); session = open();}};
}

test('two resumed attempts share the actual A turn; B and A remain separately undoable after reopening', async t => {
  const env = fixture(t), {project, runtime, id, faux} = env;
  async function attempt(file: string, resume: boolean, fail: boolean) {
    faux.setResponses([fauxAssistantMessage(fauxToolCall('write',{path:file,content:file}),{stopReason:'toolUse'}),
      fail ? fauxAssistantMessage('',{stopReason:'error',errorMessage:'400 fixture stop'}) : fauxAssistantMessage('OK')]);
    const ended = new Promise<Turn>((resolve,reject) => {
      const timer = setTimeout(()=>{off(); reject(new Error('turn timed out'));},10000);
      const off = env.session.bus.subscribe(e=>{if(e.type==='turn' && e.turn.status!=='running'){clearTimeout(timer); off(); resolve(e.turn);}});
    });
    const {turnId} = resume ? await env.session.engine.continue(id) : await env.session.engine.send(id,{text:file});
    const turn = await ended;
    assert.equal(turn.id,turnId); assert.equal(turn.status,fail?'error':'done');
    assert.equal(fs.readFileSync(join(project,file),'utf8'),file);
    return turnId;
  }
  const a = await attempt('a0.txt',false,true);
  for (const [file, fail] of [['a1.txt',true],['a2.txt',false]] as const) {
    await env.reopen();
    assert.equal(await attempt(file,true,fail),a);
  }
  const b = await attempt('b.txt',false,false);
  function manifests() {
    const cp = createCheckpoints(runtime);
    const actual = env.session.store.listTurns(id).map(turn=>turn.id);
    assert.deepEqual(actual,[a,b]);
    const expected = (turn: string, names: string[]) => assert.deepEqual(cp.forTurn(id,turn).paths(),names.map(name=>join(project,name)));
    assert.throws(()=>expected(actual[3] ?? 'attempt-4',['b.txt']),assert.AssertionError);
    expected(a,['a0.txt','a1.txt','a2.txt']); expected(b,['b.txt']);
  }
  manifests(); await env.reopen(); manifests();
  assert.deepEqual((await env.session.engine.undo(id,b)).restored,[join(project,'b.txt')]);
  assert.equal((await env.session.engine.undo(id,a)).restored.length,3);
  t.diagnostic(`A=${a} (initial + 2 retries), B=${b}`);
});

test('tool block retains both ends without splitting either surrogate pair', async t => {
  const env = fixture(t);
  const head = 'HEAD' + 'a'.repeat(5995);
  const tail = 'z'.repeat(1995) + 'TAIL';
  const text = head + '😀' + 'middle'.repeat(200) + '😀' + tail;
  fs.writeFileSync(join(env.project,'unicode.cjs'), `process.stdout.write(${JSON.stringify(text)})`);
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  env.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell,{command:'node unicode.cjs'}),{stopReason:'toolUse'}), fauxAssistantMessage('OK')]);
  const ended = new Promise<Turn>((resolve,reject) => {
    const timer = setTimeout(()=>{off(); reject(new Error('tool timed out'));},10000);
    const off = env.session.bus.subscribe(e=>{if(e.type==='turn' && e.turn.status!=='running'){clearTimeout(timer); off(); resolve(e.turn);}});
  });
  await env.session.engine.send(env.id,{text:'运行 unicode.cjs'});
  const turn = await ended;
  const block = turn.blocks.find(b=>b.kind==='tool');
  assert.ok(block?.kind==='tool' && block.status==='done', JSON.stringify(block)?.slice(0,300));
  assert.ok(block.result.isWellFormed(), 'tool result contains isolated surrogate');
  assert.equal(block.result, head + '\n…（已截断）…\n' + tail);
  assert.equal(Buffer.from(block.result).toString('utf8'),block.result);
});