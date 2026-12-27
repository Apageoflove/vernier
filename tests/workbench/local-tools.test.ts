import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {calendar,secondsLeft,folderSizes,byteLabel} from '../../presentation/local-tools.ts';
test('Monday week uses local date and spans a year boundary, deadline survives delayed ticks',()=>{
  const now=new Date(2027,0,3,22);
  assert.equal(calendar(0,now)[0],'2026-12-28');
  assert.equal(calendar(1,now)[0],'2027-01-04');
  assert.equal(secondsLeft(3100,1101),2);
  assert.equal(secondsLeft(3100,9999),0);
});
test('folder analysis only needs metadata, handles special paths and bounds results',()=>{
  const files=Array.from({length:28},(_,i)=>({name:String(i),webkitRelativePath:'文件夹/__proto__/'+i,size:i}));
  files.push({name:'a',webkitRelativePath:'文件夹/a',size:1024});
  const result=folderSizes(files);
  assert.equal(result.bytes,1402);
  assert.deepEqual(result.groups,[['',1024],['__proto__/',378]]);
  assert.equal(result.largest.length,10);
  assert.equal(byteLabel(result.largest[0].size),'1.0 KiB');
  assert.equal(byteLabel(folderSizes([]).bytes),'0 B');
  assert.throws(()=>folderSizes({length:100001}),/limit/);
});
