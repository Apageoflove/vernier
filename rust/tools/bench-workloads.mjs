import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';

if (isMainThread) {
  const original=process.argv[2];
  const run=profile=>new Promise((accept,reject)=>{
    const flags=profile==='rust'?['--conditions=vernier-rust']:[];
    const worker=new Worker(new URL(import.meta.url),{workerData:{profile,original},execArgv:flags});
    let rows;
    worker.on('error',reject);
    worker.on('message',data=>{rows=data;});
    worker.on('exit',code=>code===0&&rows?accept(rows):reject(Error('worker failed '+profile)));
  });
  const baseline=await run('typescript');
  const rust=await run('rust');
  for(const [name,old] of Object.entries(baseline)){
    const next=rust[name];
    assert.equal(next.digest,old.digest,name);
    console.log(JSON.stringify({name,digest:old.digest,identical:true,samples:old.samples,ts:old.measurement,rust:next.measurement}));
  }
} else {
  if(workerData.original && workerData.profile==='typescript') {
    const sources=['phase2/context','chat/usage','chat/adaptive-trajectory','chat/knowledge-buckets','chat/knowledge-retrieval'];
    const old=new Map(sources.map(name=>[new URL('../../src/'+name+'.ts',import.meta.url).href,pathToFileURL(resolve(workerData.original,'src',name+'.ts'))]));
    registerHooks({load(url,context,next){
      if (old.has(url))return {format:'module-typescript',source:readFileSync(old.get(url),'utf8'),shortCircuit:true};
      return next(url,context);
    }});
  }
  const {projections}=await import('../../src/chat/knowledge-buckets.ts');
  const {vectorSimilarity}=await import('../../src/chat/knowledge-retrieval.ts');
  const {compactContext}=await import('../../src/phase2/context.ts');
  const {estimateTokens}=await import('../../src/chat/usage.ts');
  const {predict}=await import('../../src/chat/adaptive-trajectory.ts');
  const {kernelFor}=await import('../../src/chat/native-kernel.ts');
  const kernel=kernelFor('index');
  assert.equal(!!kernel,workerData.profile==='rust');
  const seq=(size,make)=>Array.from({length:size},(_,i)=>make(i));
  const rows=seq(512,row=>Float32Array.from({length:384},(_,col)=>Math.sin(row*571+col)));
  const queries=rows.slice(0,3);
  const input=rows.slice(0,192).map(row=>new Uint8Array(row.buffer));
  const data={originalUserText:'原始需求😀',decisions:['甲','甲','乙'],importantPaths:['e:/目录'],errors:['超时'],
    pending:['待办'],recentTurns:seq(320,i=>({id:String(i),digest:'d'+i,summary:'压缩前的内容 😀\udfff '.repeat(6)}))};
  const tokens=seq(128,i=>('工具输出 example '+i+' 漢字🌏\ud800\u2e80\u3000\ud7af\ufaff\uff00').repeat(160));
  const p={after:4,errors:0};
  const observations=seq(512,i=>({...p,family:'peer'+i,failure:i%7===0?'verification':null,tools:2,calls:1,
    usage:{input:1000+i,output:128,read:i,write:16,reasoning:i%10}}));
  const rate={prompt:0.000001,completion:0.000002};
  const output={};
  function check(name,samples,operation){
    const values=operation();
    const digest=createHash('sha256').update(JSON.stringify(values)).digest('hex');
    operation();
    const times=[],cpu=[];
    for(let loop=0;loop<21;loop++){
      const start=process.threadCpuUsage(),then=performance.now();
      const result=operation();
      times.push(performance.now()-then);
      const used=process.threadCpuUsage(start);
      cpu.push((used.user+used.system)/1000);
      assert.ok(result);
    }
    const stats=values=>[...values].sort((a,b)=>a-b);
    output[name]={samples,digest,measurement:{p50:stats(times)[10],p95:stats(times)[19],meanThreadCpu:cpu.reduce((s,x)=>s+x,0)/cpu.length}};
  }
  check('project',rows.length,()=>rows.map(projections));
  check('vectorDot',input.length*queries.length,()=>kernel?Array.from(kernel.dotBatch(input,queries)):input.flatMap(bytes=>queries.map(query=>vectorSimilarity(bytes,query))));
  check('context',data.recentTurns.length,()=>compactContext(data,4096));
  check('estimate',tokens.length,()=>tokens.map(estimateTokens));
  check('peerBatch',observations.length,()=>predict(p,'self',observations,rate));
  check('peerMissing',observations.length,()=>predict(p,'self',observations.map((row,i)=>i%19?row:{...row,usage:null}),rate));
  check('boundaries',45,()=>seq(45,index=>compactContext({...data,recentTurns:data.recentTurns.slice(0,6)},1+index*31)));
  parentPort.postMessage(output);
}
