'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {store,validate,endpoint}=require('../../src/desktop/voice-store.cjs');
const folder=()=>fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'asr-'));
const sample=()=>['sk','ws',require('node:crypto').randomUUID()].join('-');
const stub={isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from([...v].reverse().join('')),decryptString:b=>[...b.toString()].reverse().join('')};
test('encrypted first, env fallback, fingerprint scopes and dual measurement',()=>{
  const root=folder(),a=sample(),b=sample(),db=store(root,stub,a);
  const initial=db.snapshot();
  assert.equal(initial.fingerprint.length,12);assert.equal(initial.settings.stop,true);
  db.save({},'import');assert.equal(db.credentials(),a);
  db.save({limit:60},'settings');
  for(let i=0;i<22;i++)db.record({id:String(i),keyFingerprint:initial.fingerprint,started:Date.now(),ended:Date.now(),bytes:16000,official:i===0?2:null,firstMs:320,state:i?'ok':'timeout'});
  const s=db.snapshot();
  assert.equal(s.recent.length,20);assert.equal(s.total.bytes,352000);assert.equal(s.month.seconds,12.5);
  assert.equal(s.week.estimated,21);assert.equal(s.today.timeouts,1);
  assert.ok(!JSON.stringify(s).includes(a)&&!db.csv().includes(a));
  db.save({},'save',b);assert.equal(db.snapshot().total.calls,0);assert.equal(db.snapshot().settings.limit,0);
  db.save({},'forget');assert.equal(db.snapshot().remaining,47.5);
  assert.equal(db.clear().remaining,47.5);assert.equal(db.snapshot().total.calls,0);
  db.close();
});
test('custom speech profiles isolate credentials, usage and limits from other endpoints and models',()=>{
  const root=folder(),env=sample(),db=store(root,stub,env);
  const a={protocol:'transcriptions',endpoint:'https://voice.invalid/v1/audio/transcriptions',model:'vendor/speech-v1'};
  try{
    db.save({limit:777,stop:false},'settings');
    const empty=db.save(a,'connect');
    assert.equal(db.credentials(),'');assert.equal(empty.settings.stop,true);assert.equal(empty.canImport,false);
    assert.equal(empty.estimatedCny,null);assert.throws(()=>db.save({},'import'));
    const view=db.save(a,'connect','custom-token-1234');
    assert.equal(db.credentials(),'custom-token-1234');
    assert.ok(!JSON.stringify(view).includes('custom-token'));
    db.save({...view.settings,limit:60},'settings');
    db.record({id:'voice',keyFingerprint:view.fingerprint,started:1,ended:2,bytes:32000,state:'ok'});
    assert.equal(db.snapshot().remaining,59);
    const other=db.save({...a,model:'other'},'connect');
    assert.equal(other.settings.limit,0);assert.equal(other.total.calls,0);
    db.save({...a,endpoint:'https://voice.invalid/other'},'connect');
    assert.equal(db.credentials(),'');
    assert.equal(db.save(a,'connect').remaining,59);
    assert.equal(db.save(require('../../src/desktop/voice-store.cjs').defaults,'connect').settings.limit,777);
    assert.equal(db.credentials(),env);
    for(const endpoint of ['http://remote.invalid/api','https://u:p@remote.invalid/x','https://remote.invalid/foo?key=abc','file:///abc','http://localhost.evil/example'])
      assert.throws(()=>validate({...a,endpoint}));
    assert.equal(validate({...a,endpoint:'http://127.0.0.1:9800/asr'}).model,a.model);
    assert.throws(()=>validate({...a,model:'=unsafe'}));
  }finally{db.close();}
});
test('no cleartext fallback or credential forwarding',()=>{
  const db=store(folder(),{isEncryptionAvailable:()=>false},'');
  assert.throws(()=>db.save({},'save',sample()));assert.equal(db.credentials(),'');
  for(const input of [{endpoint:'ws://localhost'},{vocabulary:sample()},{dictionary:'x='+sample()},{warn:99},{limit:-1},{expires:'2025-02-30'},{shortcut:'V'}])assert.throws(()=>validate(input));
  assert.ok(!endpoint('wss://dashscope.aliyuncs.com.example.org/api-ws/v1/inference'));
  assert.ok(endpoint('wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference'));db.close();
});

test('Beijing monthly renewal, paid overage, per-key offset and clearing do not reset each other',()=>{
  let now=Date.parse('2026-12-31T15:59:55Z');
  const db=store(folder(),stub,sample(),()=>now);
  try{
    const s=db.save({monthly:true,limit:36000,offset:35999,stop:false},'settings');
    db.record({id:'paid',keyFingerprint:s.fingerprint,started:now,ended:now+2000,bytes:64000,official:2,state:'ok'});
    assert.equal(db.snapshot().estimatedCny,0.00024);
    assert.equal(db.clear().remaining,0);
    now+=5000;
    assert.equal(db.snapshot().period,'2027-01');
    assert.equal(db.snapshot().remaining,36000);
    db.save({monthly:true,price:.002,limit:0,stop:false},'settings');
    db.record({id:'metered',keyFingerprint:s.fingerprint,started:now,ended:now+3000,bytes:96000,official:null,state:'ok'});
    assert.equal(db.snapshot().estimatedCny,.006);
    assert.throws(()=>validate({price:-1}));
  }finally{db.close()}
});
