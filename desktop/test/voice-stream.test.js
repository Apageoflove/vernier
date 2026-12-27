'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {start,errors}=require('../../src/desktop/voice-stream.cjs');
function fixture(opts={},more={}){
  let t=1000,socket;
  const events=[],records=[],frames=[];
  class Socket{
    constructor(url,options){this.auth=options.headers.Authorization.startsWith('Bearer ');socket=this;}
    send(data){frames.push(typeof data==='string'?JSON.parse(data):data);}
    close(){}
  }
  const db={credentials:()=>['sk',require('node:crypto').randomUUID()].join('-'),
    snapshot:()=>({settings:{limit:10,...opts},used:0,remaining:opts.limit??10,fingerprint:'abcdef123456'}),record:r=>records.push({...r})};
  const api=start(db,e=>events.push(e),{Socket,clock:()=>t,...more});
  const msg=(event,payload={},header={})=>socket.onmessage({data:JSON.stringify({header:{event,task_id:api.id,...header},payload})});
  const begin=()=>{socket.onopen(); msg('task-started');};
  const result=(text,sentence_end,duration)=>msg('result-generated',{output:{sentence:{text,sentence_end,begin_time:0}},usage:{duration}});
  return {api,events,frames,records,socket,msg,begin,result,tick:ms=>t+=ms};
}
test('duplex run → audio → partial/final → close with cumulative usage',()=>{
  const f=fixture({vocabulary:'demo'});
  f.api.pcm(new Uint8Array(3200));assert.equal(f.frames.length,0);
  f.begin();assert.ok(f.socket.auth);
  assert.deepEqual(f.frames[0].payload.parameters,{format:'pcm',sample_rate:16000,disfluency_removal_enabled:true,
    punctuation_prediction_enabled:true,semantic_punctuation_enabled:true,inverse_text_normalization_enabled:true,heartbeat:true,vocabulary_id:'demo'});
  f.tick(300);f.api.pcm(new Uint8Array(3200));f.result('开',false);f.result('开始',true,1);f.result('开始',true,1);
  f.api.finish();f.msg('task-finished',{usage:null});f.socket.onclose({});
  assert.deepEqual(f.events.map(x=>x.type),['ready','partial','final','finishing','done']);
  assert.equal(f.frames.at(-1).header.action,'finish-task');assert.equal(f.records.at(-1).firstMs,300);
  assert.equal(f.records.at(-1).official,1);assert.equal(f.records.at(-1).bytes,3200);
});
test('uses the configured realtime model',()=>{
  const f=fixture({model:'custom-realtime'});
  f.begin();assert.equal(f.frames[0].payload.model,'custom-realtime');f.api.cancel();
});
test('custom transcription sends one WAV to the exact endpoint after stop and consumes only returned text',async t=>{
  const http=require('node:http');
  const requests=[];
  const server=http.createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    requests.push({path:req.url,method:req.method,auth:req.headers.authorization,body:Buffer.concat(chunks)});
    if(req.url==='/redirect'){res.writeHead(307,{location:'/unexpected'}).end();return;}
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'语音输入测试'}));
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  t.after(()=>{server.closeAllConnections();server.close()});
  const url='http://127.0.0.1:'+server.address().port;
  const events=[],rows=[];
  function run(path='/custom/v1/audio/transcriptions',probe=false,limit=3){
    let done,ready;
    const pending=new Promise(ok=>done=ok),started=new Promise(ok=>ready=ok);
    const db={credentials:()=> 'test-token',snapshot:()=>({used:0,remaining:limit,fingerprint:'test',
      settings:{protocol:'transcriptions',endpoint:url+path,model:'local/voice',limit}}),record:r=>rows.push({...r})};
    const task=start(db,e=>{events.push(e);if(e.type==='ready')ready();if(['done','error'].includes(e.type))done(e)},{probe});
    return {task,pending,started};
  }
  assert.throws(()=>run('/custom',false,0),/额度/);
  const f=run();await f.started;f.task.pcm(new Uint8Array(3200).fill(5));
  assert.equal(requests.length,0);f.task.finish();f.task.finish();
  assert.equal((await f.pending).type,'done');assert.equal(requests.length,1);
  const r=requests[0];assert.equal(r.path,'/custom/v1/audio/transcriptions');assert.equal(r.auth,'Bearer test-token');
  assert.ok(r.body.includes('local/voice'));const offset=r.body.indexOf('RIFF');assert.ok(offset>0);
  assert.equal(r.body.readUInt32LE(offset+24),16000);assert.equal(r.body.readUInt32LE(offset+40),3200);
  assert.equal(rows.at(-1).bytes,3200);assert.equal(rows.at(-1).model,'local/voice');
  assert.equal(events.find(e=>e.type==='final').text,'语音输入测试');
  const c=run();await c.started;c.task.pcm(new Uint8Array(40));c.task.cancel();await c.pending;
  assert.equal(requests.length,1);assert.equal(rows.at(-1).bytes,0);
  const p=run('/probe',true);assert.equal((await p.pending).type,'done');
  assert.equal(requests.at(-1).method,'OPTIONS');assert.equal(requests.at(-1).body.length,0);
  const d=run('/redirect');await d.started;d.task.pcm(new Uint8Array(80));d.task.finish();
  assert.equal((await d.pending).type,'error');assert.equal(requests.length,3);
  assert.ok(!JSON.stringify(events).includes('test-token'));
});
test('quota blocks before sending, warns and drains exactly once',()=>{
  assert.throws(()=>fixture({limit:0}),/额度/);assert.throws(()=>fixture({limit:.5}),/额度/);
  const f=fixture({limit:1});f.begin();
  for(let i=0;i<12;i++)f.api.pcm(new Uint8Array(3200));
  f.msg('task-finished',{usage:{duration:1}});
  assert.equal(f.records.at(-1).bytes,32000);assert.equal(f.events.at(-1).code,'quota');
  assert.equal(f.events.filter(x=>x.type==='warn').length,2);
});
test('recoverable errors, stale messages and double cancel',()=>{
  for(const [error_code,code] of [['InvalidApiKey','auth'],['401','auth'],['429','limit'],['Socket','network']]){
    const f=fixture();f.begin();f.msg('task-failed',{}, {error_code});
    f.result('late',true);f.api.cancel();assert.equal(f.events.at(-1).message,errors[code]);assert.equal(f.records.length,1);
  }
  const f=fixture();f.begin();f.tick(16000);f.api.pcm(new Uint8Array(3200));f.msg('task-finished');
  assert.equal(f.records.at(-1).state,'timeout');
  const g=fixture();g.api.cancel();g.begin();assert.equal(g.frames.length,0);
});
test('timeout and no audio connectivity probe',async()=>{
  const f=fixture({}, {wait:5});await new Promise(r=>setTimeout(r,25));assert.equal(f.events.at(-1).code,'timeout');
  const p=fixture({}, {probe:true});p.begin();p.msg('task-finished');assert.equal(p.frames.length,2);assert.equal(p.events.at(-1).type,'done');
});

test('real WebSocket upgrade denials preserve 401 and 429 without forwarding credentials',async t=>{
  const server=require('node:http').createServer((_req,res)=>{
    res.writeHead(status,{Connection:'close'});res.end();
  });
  let status=0;
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  class LocalSocket extends WebSocket{
    constructor(){super('ws://127.0.0.1:'+server.address().port+'/');}
  }
  for(const [http,expected] of [[401,'auth'],[429,'limit'],[503,'network']]){
    status=http;
    const f=fixture({},{Socket:LocalSocket,wait:1300});
    while(f.api.active)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(f.events.at(-1).code,expected);
    assert.equal(f.records.length,1);
    assert.equal(f.records[0].bytes,0);
  }
});

test('only an acknowledged, intentionally empty probe counts as connectivity, never as dictation',()=>{
  const fail=f=>f.msg('task-failed',{}, {error_code:'NO_VALID_AUDIO_ERROR'});
  const probe=fixture({}, {probe:true});
  probe.begin();fail(probe);
  assert.equal(probe.events.at(-1).type,'done');
  assert.equal(probe.records.length,0);
  const early=fixture({}, {probe:true});early.socket.onopen();fail(early);
  assert.equal(early.events.at(-1).type,'error');
  const auth=fixture({}, {probe:true});auth.begin();auth.msg('task-failed',{}, {error_code:'InvalidApiKey'});
  assert.equal(auth.events.at(-1).code,'auth');
  const real=fixture();real.begin();real.api.pcm(new Uint8Array(3200));real.api.finish();fail(real);
  assert.equal(real.events.at(-1).code,'empty');
  assert.equal(real.records.at(-1).state,'failed');
});
