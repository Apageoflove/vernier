// Exercise same-build recovery solely in new E: fixtures. Leave each fixture intact for inspection.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {dirname,join} from 'node:path';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {deflateRawSync} from 'node:zlib';

import {fixtureRecovery} from './snapshot-recovery.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const workspace='E:/agent/codex/tmp/trutina-e163';
const paths=['trutina.exe','resources/app.asar','resources/backend/harness/src/chat/engine.ts',
  'resources/backend/harness/workbench/index.html','resources/中文 目录/empty.txt'];

/** Create complete sealed metadata without reading or running any desktop executable. */
function fixture({missing=[],corrupt=[],extra}={}){
  const root=mkdtempSync(join(workspace,'recovery-fixture-')),id=sha('test-generation');
  const generation=join(root,'generations',id),manifestPath=join(root,'manifests',id+'.json');
  const modulePath=join(root,'modules',id+'.deflate'),pack=join(root,'recovery',id+'.pack');
  const bytes=paths.map((name,i)=>Buffer.from(i===4?'':'本地夹具 '+name));
  const files=paths.map((name,i)=>({name,size:bytes[i].length,hash:sha(bytes[i])}));
  const manifest={buildId:id,trustId:sha('fixture-trust'),files,
    components:{shell:files[1].hash,backend:files[2].hash,renderer:files[3].hash}};
  if(extra)files.push({name:extra,size:0,hash:sha('')});
  const seals=[Buffer.from(JSON.stringify(manifest)),deflateRawSync(Buffer.from('local module graph'))];
  const targets=[manifestPath,modulePath,...paths.map(name=>join(generation,name))],members=[...seals,...bytes];
  targets.forEach((file,i)=>{
    mkdirSync(dirname(file),{recursive:true});
    if(!missing.includes(i))writeFileSync(file,corrupt.includes(i)?'broken-'+i:members[i],{flag:'wx'});
  });
  const args=[id,...seals.map(sha)];
  return {root,id,targets,members,manifest,generation,pack,args};
}

/** Dispatch with an explicitly scoped fixture path. Never execute the installation CLI. */
async function run(f,action,digest,guard){
  return fixtureRecovery(f.root,[action,...f.args,...(digest===undefined?[]:[digest])],guard);
}

/** Retain the original archive and use fresh targets to model missing files without deleting anything. */
function copyPack(dst,bytes){
  mkdirSync(dirname(dst.pack),{recursive:true});writeFileSync(dst.pack,bytes,{flag:'wx'});
}

test('backup and verify cover manifest, module and every inventory member including empty files',async()=>{
  const f=fixture();
  const result=await run(f,'backup');
  assert.equal(result.archiveSha,sha(readFileSync(f.pack)));
  assert.equal(result.members,7);
  assert.equal((await run(f,'verify')).members,7);
  assert.equal((await run(f,'verify',result.archiveSha)).archiveSha,result.archiveSha);
  await assert.rejects(run(f,'backup'),/exist|存在/i);
  assert.equal(sha(readFileSync(f.pack)),result.archiveSha);
});

test('reject extra files, hardlinks, redirected folders, invalid inventory and mismatched seals before producing output',async()=>{
  const extra=fixture();writeFileSync(join(extra.generation,'surprise'),'unexpected',{flag:'wx'});
  const hard=fixture();linkSync(hard.targets[3],join(hard.root,'alias'));
  const junction=fixture({missing:[6]});
  const redirected=fixture();mkdirSync(join(redirected.root,'outside'));
  symlinkSync(join(redirected.root,'outside'),join(redirected.generation,'unexpected-junction'),'junction');
  const wrong=fixture();wrong.args[2]=sha('wrong');
  for(const f of [extra,hard,junction,redirected,wrong,fixture({extra:'../escape'}),fixture({extra:'TRUTINA.EXE'}),fixture({corrupt:[4]})]){
    await assert.rejects(run(f,'backup'));
    assert.ok(!existsSync(f.pack));
  }
});


test('restore handles only damaged or missing ordinary files and isolates each damaged original',async()=>{
  const src=fixture(),receipt=await run(src,'backup');
  const f=fixture({missing:[0,3,6],corrupt:[1,4]});
  copyPack(f,readFileSync(src.pack));
  const identity=statSync(f.targets[2],{bigint:true});
  const report=await run(f,'restore',receipt.archiveSha);
  assert.equal(report.repaired,5);
  assert.equal(report.quarantined,2);
  assert.equal(report.members,7);
  for(const [i,file] of f.targets.entries())assert.deepEqual(readFileSync(file),f.members[i]);
  const after=statSync(f.targets[2],{bigint:true});
  assert.equal(after.ino,identity.ino);assert.equal(after.mtimeNs,identity.mtimeNs);
  assert.equal(dirname(report.quarantine),join(f.root,'quarantine',f.id));
  assert.equal(readFileSync(join(report.quarantine,'modules',f.id+'.deflate'),'utf8'),'broken-1');
  assert.equal(readFileSync(join(report.quarantine,'generations',f.id,paths[2]),'utf8'),'broken-4');
  assert.equal((await run(f,'restore',receipt.archiveSha)).repaired,0);
  assert.equal(readdirSync(dirname(report.quarantine)).length,1);
  assert.equal((await run(f,'verify',receipt.archiveSha)).archiveSha,receipt.archiveSha);
});

test('no writes for missing pin, runtime lock, inspection error, added paths or archive tampering',async()=>{
  const src=fixture(),receipt=await run(src,'backup'),raw=readFileSync(src.pack);
  const changed=Buffer.from(raw);changed[changed.length-2]^=0x80;
  const version=Buffer.from(raw);version[0]^=0x10;
  const cases=[
    {hash:null},{hash:sha('incorrect')},{data:changed},{data:version},{data:raw.subarray(0,-1)},
    {data:Buffer.concat([raw,Buffer.from('hidden')])},
    {guard:()=>{throw Error('Trutina is running');}},
    {guard:()=>{throw Error('Inspection failed');}},
    {modify:f=>writeFileSync(join(f.generation,'extra'),'other',{flag:'wx'})},
    {modify:f=>linkSync(f.targets[4],join(f.root,'linked-member'))},
    {modify:f=>linkSync(f.pack,join(f.root,'linked-pack'))},
    {modify:f=>{f.args[1]=sha('wrong manifest');}},
    {modify:f=>{f.args[2]=sha('wrong module');}},
    {modify:f=>{f.args[0]='../bad';}}
  ];
  for(const [i,{data=raw,hash=sha(data),modify,guard}] of cases.entries()){
    const f=fixture({corrupt:[2],missing:[6]});
    copyPack(f,data);modify?.(f);
    await assert.rejects(run(f,'restore',hash===null?undefined:hash,guard),'case '+i);
    assert.equal(readFileSync(f.targets[2],'utf8'),'broken-2');
    assert.ok(!existsSync(f.targets[6]));
    assert.ok(!existsSync(join(f.root,'quarantine')));
  }
  assert.equal(receipt.archiveSha,sha(raw));
});

test('reject junctions in an expected parent or isolation root, and fixture escape',async()=>{
  const src=fixture(),receipt=await run(src,'backup');
  const f=fixture({corrupt:[1]});
  copyPack(f,readFileSync(src.pack));
  const outside=join(f.root,'outside');mkdirSync(outside);
  symlinkSync(outside,join(f.root,'quarantine'),'junction');
  await assert.rejects(run(f,'restore',receipt.archiveSha),/linked|Unsafe/);
  assert.deepEqual(readdirSync(outside),[]);
  assert.equal(readFileSync(f.targets[1],'utf8'),'broken-1');
  const redirected=fixture({extra:'resources/linked/path'});
  symlinkSync(outside,join(redirected.generation,'resources','linked'),'junction');
  await assert.rejects(run(redirected,'verify'),/linked|Unsafe/);
  assert.throws(()=>fixtureRecovery(workspace,['verify',...src.args]),/microfixtures/);
});

test('a forged but well-formed deflate member fails its own hash before the first write',async()=>{
  const src=fixture();await run(src,'backup');
  const bytes=readFileSync(src.pack);
  const header=['TRUTINA-PACK-1',...src.args,''].join('\n');
  let pos=Buffer.byteLength(header);
  // Make the penultimate member decode to a different value of exactly the advertised length.
  for(let i=0;i<5;i++)pos+=16+Number(bytes.readBigUInt64LE(pos+8));
  const rawLength=Number(bytes.readBigUInt64LE(pos)),oldLength=Number(bytes.readBigUInt64LE(pos+8));
  const replacement=deflateRawSync(Buffer.alloc(rawLength,65));
  bytes.writeBigUInt64LE(BigInt(replacement.length),pos+8);
  const forged=Buffer.concat([bytes.subarray(0,pos+16),replacement,bytes.subarray(pos+16+oldLength)]);
  const dst=fixture({corrupt:[0]});copyPack(dst,forged);
  await assert.rejects(run(dst,'restore',sha(forged)),/Invalid recovery member.*index\.html/);
  assert.equal(readFileSync(dst.targets[0],'utf8'),'broken-0');
  assert.equal(existsSync(join(dst.root,'quarantine')),false);
});

test('a change after preflight cannot turn a missing file into an overwrite, or bypass the running-app gate',async()=>{
  const src=fixture(),receipt=await run(src,'backup');
  const bytes=readFileSync(src.pack);
  const dst=fixture({missing:[2]});copyPack(dst,bytes);
  let probes=0;
  await assert.rejects(run(dst,'restore',receipt.archiveSha,()=>{
    if(++probes===3)writeFileSync(dst.targets[2],'new owner',{flag:'wx'});
  }),/target changed/);
  assert.equal(readFileSync(dst.targets[2],'utf8'),'new owner');
  const active=fixture({corrupt:[1]});copyPack(active,bytes);
  let checked=false;
  await assert.rejects(run(active,'restore',receipt.archiveSha,()=>{checked=true;throw Error('active desktop');}),/active desktop/);
  assert.equal(checked,true);
  assert.equal(readFileSync(active.targets[1],'utf8'),'broken-1');
  assert.equal(existsSync(join(active.root,'quarantine')),false);
});

test('a pack addressed under another generation cannot be restored, even when every file is identical',async()=>{
  const src=fixture(),receipt=await run(src,'backup');
  const dst=fixture({corrupt:[1]});
  dst.args[0]=sha('other generation');dst.pack=join(dst.root,'recovery',dst.args[0]+'.pack');
  copyPack(dst,readFileSync(src.pack));
  await assert.rejects(run(dst,'restore',receipt.archiveSha),/version or seals/);
  assert.ok(!existsSync(join(dst.root,'quarantine')));
});

test('backup reports each five-second interval and stops the timer on completion',async t=>{
  const f=fixture(),events=[];
  t.mock.timers.enable({apis:['setInterval']});
  const result=fixtureRecovery(f.root,['backup',...f.args],undefined,event=>events.push(event));
  const initial=events.length;
  t.mock.timers.tick(4999);
  assert.equal(events.length,initial);
  t.mock.timers.tick(1);
  const first=events.length;
  t.mock.timers.tick(5000);
  const second=events.length;
  await result;
  assert.equal(first,initial+1);
  assert.equal(second,initial+2);
  assert.deepEqual(events.at(-1),{phase:'compress',done:7,total:7});
  const complete=events.length;
  t.mock.timers.tick(5000);
  assert.equal(events.length,complete);
});
