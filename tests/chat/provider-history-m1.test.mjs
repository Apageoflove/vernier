import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { isBlockedHttpPort } from '../../src/workbench/server.ts';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRuntime, SessionManager } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { InMemoryCredentialStore } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createModelCatalog } from '../../src/chat/models.ts';
import { runPiTurn } from '../../src/pi/session.ts';

const modelId = 'm1-fixture';
const ask = { role: 'user', content: 'next', timestamp: 1 };
const tool = (id, text) => ({role:'toolResult', toolCallId:id, toolName:'read_file', timestamp:1, isError:false,
  content:[{type:'text',text},{type:'image',mimeType:'image/png',data:Buffer.from(text).toString('base64')}]});
const call = (id, path) => ({index:0, ...(id && {id}), type:'function', function:{name:'read_file',arguments:JSON.stringify({path})}});

// Windows can allocate ports 6665–6669 for listen(0). Fetch rejects those before any HTTP exchange.
async function listenForFetch(server, blocked = isBlockedHttpPort) {
  for (let attempt = 0; attempt < 16; attempt++) {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    if (!blocked(server.address().port)) return;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error('Could not allocate a fetch-compatible loopback port');
}

test('a rejected ephemeral port is rebound before sending provider requests', async t => {
  const server = createServer((_, res) => res.end('ready'));
  t.after(() => new Promise(resolve => server.close(resolve)));
  let rejected = false;
  await listenForFetch(server, port => {
    if (!rejected) { rejected = true; return true; }
    return isBlockedHttpPort(port);
  });
  assert.ok(rejected);
  const response = await fetch('http://127.0.0.1:' + server.address().port);
  assert.equal(await response.text(), 'ready');
});

async function fixture(t, api = 'openai-completions') {
  const dir = mkdtempSync(join(process.env.HARNESS_DATA_ROOT,'protocol-m1-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const bodies = [], replies = [], routes = [];
  const server = createServer(async (req,res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    routes.push([req.method,req.url]);
    if (api === 'openai-responses') {
      const events = replies.shift() ?? [];
      const completed = {type:'response.completed',response:{status:'completed',id:'resp_fixture',output:[]}};
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end([...events,completed].map(event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n').join(''));
      return;
    }
    const [delta,finish_reason] = replies.shift() ?? [{content:'ok'},'stop'];
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({id:'fixture',choices:[{index:0,delta,finish_reason}]})}\n\ndata: [DONE]\n\n`);
  });
  await listenForFetch(server);
  t.after(()=>new Promise(r=>server.close(r)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const catalog = createModelCatalog({runtime:dir,bus:{emit(){}},fetcher:async()=>{throw Error('offline');}});
  await catalog.saveProvider({id:'fixture',template:'custom',name:'fixture',baseUrl:origin+'/v1',api,apiKey:'fixture',enabled:true,headers:{},models:[{id:modelId,vision:true,reasoning:true}]});
  const runtime = await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false});
  const model = await catalog.register(runtime,'custom:fixture/'+modelId);
  const send = async (messages, options={}) => {
    const result = await runtime.streamSimple(model,{messages},{maxTokens:100,...options}).result();
    assert.notEqual(result.stopReason,'error',result.errorMessage);
    return result;
  };
  const complete = messages => runtime.completeSimple(model,{messages},{maxTokens:100});
  return {dir,origin,bodies,replies,routes,send,catalog,complete};
}

for (const entry of ['send','complete']) {
  test(`sample-6 ${entry}: absent, empty and text survive disk reopen and HTTP serialization`, async t => {
    const f = await fixture(t);
    for (const reasoning of [undefined, '', 'reasoning sentinel']) {
      const manager = SessionManager.create(f.dir, f.dir);
      f.replies.push([{content:'identical', ...(reasoning === undefined ? {} : {reasoning_content:reasoning})}, 'stop']);
      manager.appendMessage(ask);
      manager.appendMessage(await f[entry]([ask]));
      await f[entry]([...SessionManager.open(manager.getSessionFile()).buildSessionContext().messages, ask]);
      const body = f.bodies.at(-1);
      assert.equal(body.stream, true, 'both pinned SDK entry points use SSE');
      assert.equal(body.messages.find(m => m.role === 'assistant').reasoning_content, reasoning);
    }
  });
}

test('sample-2 / extra-4 / extra-6: three disk reopens pair partial, parallel and repeated external ids',async t=>{
  const f=await fixture(t);
  for (const duplicate of [false,true]) {
    const manager=SessionManager.create(f.dir,f.dir);
    manager.appendMessage(ask);
    f.replies.push([{tool_calls:[call('shared','A'),{...call('other','B'),index:1},{...call('unfinished','C'),index:2}]},'length']);
    manager.appendMessage(await f.send([ask]));
    manager.appendMessage(tool('other','B'));
    manager.appendMessage(tool('shared','A'));
    if(duplicate) manager.appendMessage(tool('shared','A'));
    manager.appendMessage(ask);
    f.replies.push([{tool_calls:[call('shared','D')]},'tool_calls']);
    manager.appendMessage(await f.send([ask]));
    manager.appendMessage(tool('shared','D'));
    const file=manager.getSessionFile(), original=readFileSync(file);
    let expected;
    for(let i=0;i<3;i++) {
      const messages=SessionManager.open(file).buildSessionContext().messages;
      for(const msg of messages.filter(m=>m.role==='toolResult')) assert.equal(msg.content[1].data,Buffer.from(msg.content[0].text).toString('base64'));
      await f.send([...messages,ask]);
      const wire=f.bodies.at(-1).messages;
      assert.deepEqual(wire.filter(m=>m.role==='tool').map(m=>[m.tool_call_id,m.content]),[['other','B'],['shared','A'],['unfinished','No result provided'],['shared','D']]);
      for(const text of ['A','B','D']) assert.equal(JSON.stringify(wire).split('data:image/png;base64,'+Buffer.from(text).toString('base64')).length,2);
      for (const [id,text] of [['other','B'],['shared','A']]) {
        const attachment=wire.find(m=>m.content?.[0]?.text===`Images from tool call ${id}:`);
        assert.deepEqual(attachment?.content.slice(1).map(b=>b.image_url.url),['data:image/png;base64,'+Buffer.from(text).toString('base64')]);
      }
      if(expected) assert.deepEqual(wire,expected);
      expected=wire;
    }
    assert.deepEqual(readFileSync(file),original);
  }
});

test('extra-5 fixed clock and two live same-name id-less calls',async t=>{
  const f=await fixture(t);
  t.mock.method(Date,'now',()=>1700000000000);
  const prior=[process.env.HARNESS_MAGPIE_URL,process.env.MAGPIE_API_KEY];
  process.env.HARNESS_MAGPIE_URL=f.origin;process.env.MAGPIE_API_KEY='fixture';
  t.after(()=>['HARNESS_MAGPIE_URL','MAGPIE_API_KEY'].forEach((k,i)=>{if(prior[i]===undefined) delete process.env[k];else process.env[k]=prior[i];}));
  f.replies.push([{tool_calls:[call(null,'A')]},'tool_calls'],[{tool_calls:[call(null,'B')]},'tool_calls']);
  const paths=[];
  await runPiTurn({cwd:f.dir,runtimeDir:join(f.dir,'pi'),prompt:'fixture',systemPrompt:'fixture',
    model:{kind:'magpie',id:modelId,endpoint:'openai-completions',reasoning:false,contextWindow:32000,maxTokens:1024},
    tools:{readFile:async({path})=>{paths.push(path);return {path,text:'result-'+path};}}});
  assert.deepEqual(paths,['A','B']);
  const results=f.bodies.at(-1).messages.filter(m=>m.role==='tool');
  assert.deepEqual(results.map(m=>m.content),['result-A','result-B']);
  assert.ok(results.every(m=>m.tool_call_id));
  assert.equal(new Set(results.map(m=>m.tool_call_id)).size,2);
});


test('S06 identify the byte-preserving arguments boundary in a real completions adapter',async t=>{
  const f=await fixture(t);
  const raw='{ "path" : "\\u0041", "size":1.00 }';
  const chunks=[];
  const tc=call('wire-call','unused');
  tc.function.arguments=raw;
  f.replies.push([{tool_calls:[tc]},'tool_calls']);
  const msg=await f.send([ask],{onProviderStreamEvent(chunk){
    for(const c of chunk.choices[0].delta.tool_calls ?? []) chunks.push(c.function.arguments);
  }});
  assert.deepEqual(Buffer.from(chunks.join('')),Buffer.from(raw));
  const manager=SessionManager.create(f.dir,f.dir);
  manager.appendMessage(ask);
  manager.appendMessage(msg);
  manager.appendMessage(tool('wire-call','result'));
  const restored=SessionManager.open(manager.getSessionFile()).buildSessionContext().messages;
  const parsed=restored.find(m=>m.role==='assistant').content.find(c=>c.type==='toolCall').arguments;
  assert.deepEqual(parsed,{path:'A',size:1});
  await f.send(restored);
  const outbound=f.bodies.at(-1).messages.find(m=>m.role==='assistant').tool_calls[0].function.arguments;
  assert.deepEqual(Buffer.from(outbound),Buffer.from(raw));
});

test('extra-6 two real extension callbacks write their own text and images before and after reopen',async t=>{
  const {createChatEngine}=await import('../../src/chat/engine.ts');
  const {createEventBus,defaultSettings,openChatStore}=await import('../../src/chat/store.ts');
  const {Type}=await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs');
  const {mkdirSync,readdirSync}=await import('node:fs');
  const f=await fixture(t), runtime=join(f.dir,'runtime'), project=join(f.dir,'project');
  mkdirSync(project);
  const store=openChatStore(runtime),calls=[];
  const models=f.catalog,settings=defaultSettings();
  const extension={name:'attachment-probe',tools:()=>[{name:'attachment_probe',label:'fixture',description:'fixture',parameters:Type.Object({path:Type.String()}),
    execute:async(id,{path})=>{calls.push([id,path]);return {content:tool(id,path).content,details:{}};}}]};
  const open=()=>createChatEngine({runtime,store,models,bus:createEventBus(),settings:()=>settings,extensions:[extension]});
  let engine=open();
  try {
    const {id}=engine.createConversation({project,modelId:'custom:fixture/'+modelId,permission:'full'});
    f.replies.push([{tool_calls:['left','right'].map((id,index)=>({...call(id,id),index,function:{name:'attachment_probe',arguments:JSON.stringify({path:id})}}))},'tool_calls']);
    await engine.runToCompletion(id,{text:'read fixture'});
    await engine.close();engine=open();
    await engine.runToCompletion(id,{text:'next fixture'});
    const dir=join(runtime,'chat','sessions',id);
    const file=readdirSync(dir).find(n=>n.endsWith('.jsonl'));
    const results=SessionManager.open(join(dir,file)).buildSessionContext().messages.filter(m=>m.role==='toolResult');
    assert.deepEqual(calls.sort(),[['left','left'],['right','right']]);
    for(const id of ['left','right']) {
      assert.deepEqual(results.find(m=>m.toolCallId===id)?.content,tool(id,id).content);
      for(const body of f.bodies.slice(-2)) {
        assert.equal(body.messages.find(m=>m.tool_call_id===id)?.content,id);
        const attachment=body.messages.find(m=>m.content?.[0]?.text===`Images from tool call ${id}:`);
        assert.deepEqual(attachment?.content.slice(1).map(b=>b.image_url.url),['data:image/png;base64,'+Buffer.from(id).toString('base64')]);
      }
    }
  } finally {await engine.close();store.db.close();}
});


test('S06 Responses SDK exposes argument fragments and final source before Pi parses the call',async()=>{
  const {processResponsesStream}=await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js');
  const raw='{ "path" : "\\u0041", "size":1.00 }';
  const item={type:'function_call',id:'fc_fixture',call_id:'fixture',name:'read_file',arguments:''};
  const cost={input:0,output:0,cacheRead:0,cacheWrite:0};
  const output={content:[],stopReason:'stop',usage:{...cost,cost:{...cost,total:0}}};
  const fragments=[], terminals=[];
  const events=[{type:'response.output_item.added',item,output_index:0},
    ...[raw.slice(0,14),raw.slice(14)].map(delta=>({type:'response.function_call_arguments.delta',delta,output_index:0})),
    {type:'response.function_call_arguments.done',arguments:raw,output_index:0},
    {type:'response.output_item.done',item:{...item,arguments:raw},output_index:0},
    {type:'response.completed',response:{status:'completed',id:'response_fixture',output:[]}}];
  await processResponsesStream(events,output,{push(){}},{id:modelId,cost},{onProviderStreamEvent(e){
    if(e.type==='response.function_call_arguments.delta') fragments.push(e.delta);
    if(e.type==='response.function_call_arguments.done') terminals.push(e.arguments);
  }});
  assert.deepEqual(Buffer.from(fragments.join('')),Buffer.from(raw));
  assert.deepEqual(terminals,[raw]);
  assert.deepEqual(output.content[0].arguments,{path:'A',size:1});
});

test('S06 Responses replays exact argument bytes on the next HTTP request after disk reopen',async t=>{
  const f = await fixture(t,'openai-responses');
  const raw = '{ "path" : "\\u0041", "size":1.00 }';
  const item = {type:'function_call',id:'fc_fixture',call_id:'call_fixture',name:'read_file',arguments:''};
  f.replies.push([
    {type:'response.output_item.added',output_index:0,item},
    ...[raw.slice(0,14),raw.slice(14)].map(delta=>({type:'response.function_call_arguments.delta',output_index:0,delta})),
    {type:'response.function_call_arguments.done',output_index:0,arguments:raw},
    {type:'response.output_item.done',output_index:0,item:{...item,arguments:raw}},
  ]);
  const manager = SessionManager.create(f.dir,f.dir);
  manager.appendMessage(ask);
  const reply = await f.send([ask]);
  const block = reply.content.find(b=>b.type==='toolCall');
  assert.deepEqual(block.arguments,{path:'A',size:1});
  manager.appendMessage(reply);
  manager.appendMessage(tool(block.id,'result'));
  const restored = SessionManager.open(manager.getSessionFile()).buildSessionContext().messages;
  await f.send([...restored,ask]);
  assert.deepEqual(f.routes,[['POST','/v1/responses'],['POST','/v1/responses']]);
  const call = f.bodies[1].input.find(item=>item.type==='function_call' && item.call_id==='call_fixture');
  assert.deepEqual(Buffer.from(call.arguments),Buffer.from(raw));
});
