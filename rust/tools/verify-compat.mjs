// Run the original JS path and the shipped fast path in fresh isolates. Compare values
// before serialization so null, undefined, NaN and lone surrogates cannot be conflated.
import assert from 'node:assert/strict';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { kernelFor } from '../../src/chat/native-kernel.ts';
import { textSeam } from '../../src/chat/text-checkpoint.ts';
import { memoryVectorWriter, storeMemoryVectors } from '../../src/chat/memory-vector-index.ts';

function run() {
  const k=kernelFor('context');
  assert.equal(Boolean(k),workerData);
  assert.equal(Boolean(kernelFor('index')),workerData);
  let state=38285191;
  const random=()=> (state=(Math.imul(state,1664525)+1013904223)>>>0)/4294967296;
  const pick=a=>a[Math.floor(random()*a.length)];
  const units=['a','b','🌳','中','\n','\r\n','\0','\ud800','\udfff','\ufeff','\u0085','\u200d','　'];
  const rows=[];
  for(let i=0;i<2500;i++){
    const size=pick([0,1,12,16,63,64,65,70,127,133,319,320,321,2047,2048,2050,4101]);
    const body=Array.from({length:size},()=>pick(units)).join('');
    const original=Array.from(body).slice(-64).join('');
    const seam=textSeam(body,i%2===1);
    const extra=pick(['','\ufeff','\u0085','a','续写😀','\ud800','\u3000',original]);
    rows.push([seam.prompt,seam.append(original+extra),seam.append(body+extra),seam.append(extra)]);
  }
  for(const text of ['😀','x']){
    const body=text.repeat(4194304/text.length);
    const chunk=text.repeat(64)+'!';
    rows.push([textSeam(body,false).append(chunk),textSeam(body,true).append(chunk)?.length]);
  }
  for(let i=0;i<4000;i++) {
    const line='return '+('a'.repeat(61));
    const prefix=pick(['😀','x','中']).repeat(pick([4098,4101,5000]));
    const body=(i%2 ? line+'\n':'')+prefix+'\n'+line;
    const chunk=pick([line+';', 'a'.repeat(64)+'尾部',line+'\ud800',line+'z'.repeat(4200)]);
    const seam=textSeam(body);
    const appended=seam.append(chunk);
    rows.push([appended?.length,appended?.slice(-88),seam.prompt.slice(-80)]);
  }
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE files(key TEXT PRIMARY KEY, stamp TEXT)');
  memoryVectorWriter(db,true);
  const entry={id:'memory',scope:'fixture',text:'测试',type:'fact',source_kind:'stated'};
  db.prepare('INSERT INTO files(key,stamp) VALUES(?,?)').run(JSON.stringify([entry.scope,entry.id]),'s');
  const saved=db.prepare('SELECT b0,b1,b2,b3 FROM memory_vectors');
  for(let i=0;i<1024;i++){
    const width=pick([1,2,16,63,128,384,768]);
    const vector=()=>Float32Array.from({length:width},()=>random()-.5);
    const q=vector(), vectors=[vector(),vector()];
    if(i%9===0)vectors[0].fill(i%2?0:-1);
    storeMemoryVectors(db,'local',[{entry,stamp:'s',vectors}]);
    const score=k?k.memorySimilarity(q,vectors):Math.max(...vectors.map(row=>row.reduce((s,v,j)=>s+q[j]*v,0)));
    rows.push([saved.get(),score]);
  }
  db.close();
  return rows;
}
if(isMainThread){
  const worker=mode=>new Promise((resolve,reject)=>{
    const w=new Worker(new URL(import.meta.url),{workerData:mode,execArgv:mode?['--conditions=vernier-rust-fast']:[]});
    let rows;
    w.once('message',msg=>{rows=msg;});
    w.once('error',reject);
    w.once('exit',status=>status===0&&rows?resolve(rows):reject(new Error('worker failed '+status)));
  });
  const baseline=await worker(false);
  const rust=await worker(true);
  assert.equal(baseline.length,7526);
  assert.equal(rust.length,baseline.length);
  baseline.forEach((v,i)=>assert.deepStrictEqual(rust[i],v,'value mismatch '+i));
  console.log('Exact compatibility OK',baseline.length);
}else parentPort.postMessage(run());
