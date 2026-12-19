/** Local, jointly encoded query/passage evidence. Only the trusted host may select an asset root. */
import { availableParallelism } from 'node:os';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalFile } from '../security/policy.ts';
import { KNOWLEDGE_RUNTIME } from './knowledge-vector.ts';

export interface KnowledgeReranker {
  logits(query:string, passages:readonly string[]):Promise<readonly number[]>;
  warm?(): Promise<void>;
  close?(): Promise<void>;
}

// onnx-community/bge-reranker-v2-m3-ONNX, 6f5ff65298512715a1e669753bc754d2bc8f367b.
// XLM-R pair layout and output semantics are tied to these exact artifacts.
const artifacts = [
  ['model_int8.onnx',570727094,'912fc1215c2dbff6499700534bd8d31253af01573861abbfc43afd1fab6cce5d'],
  ['tokenizer.json',17082900,'8bf8afbfd11306bd872018c53bfdf2e160a56f8edbcf49933324404791c148d3'],
  ['tokenizer_config.json',1203,'b87c8703482b0300d3da30e201519aa641f6a450f5eb5bf1e624afbf70c74d80'],
] as const;
type Tensor = {dims:readonly number[];data:Float32Array|BigInt64Array};
type Session = {run(input:Record<string,Tensor>):Promise<Record<string,Tensor>>;release():Promise<void>};
type Ort = {Tensor:new (kind:'int64',data:BigInt64Array,dims:number[])=>Tensor;
  InferenceSession:{create(path:string,options:object):Promise<Session>}};
type Tokenizer = {encode(value:string,options:{add_special_tokens:false}):{ids:number[]}};
const bundled = fileURLToPath(new URL('../../knowledge-vector-runtime/',import.meta.url));
const requireLocal = createRequire(import.meta.url);
export const maxPairs = 5;

/** Produce independent pairs, never a document-to-document attention path. Bound padding for long inputs. */
export function pairIds(query:readonly number[],passage:readonly number[]) {
  const q=query.slice(0,128);
  return [0,...q,2,2,...passage.slice(0,508-q.length),2];
}

async function initialize(root:string,bundle:string) {
  const paths:string[]=[];
  for(const [name,bytes,digest] of artifacts){
    const file=canonicalFile(root,name);
    if ((await stat(file)).size!==bytes) throw Error('Invalid local ranker size');
    const hash=createHash('sha256');
    for await (const data of createReadStream(file)) hash.update(data);
    if(hash.digest('hex')!==digest) throw Error('Invalid local ranker digest');
    paths.push(file);
  }
  const packages=join(bundle,'node_modules');
  for(const [name,pin] of Object.entries(KNOWLEDGE_RUNTIME)){
    const entry=JSON.parse(await readFile(join(packages,name,'package.json'),'utf8'));
    if(entry.name!==name||entry.version!==pin.version)throw Error('Unexpected knowledge runtime');
  }
  const ort=requireLocal(join(packages,'onnxruntime-node')) as Ort;
  const {Tokenizer}=requireLocal(join(packages,'@huggingface','tokenizers','dist','tokenizers.cjs')) as {
    Tokenizer:new (model:unknown,config:unknown)=>Tokenizer;
  };
  const tokenizer=new Tokenizer(JSON.parse(await readFile(paths[1]!,'utf8')),JSON.parse(await readFile(paths[2]!,'utf8')));
  const session=await ort.InferenceSession.create(paths[0]!,{executionProviders:['cpu'],intraOpNumThreads:Math.max(1,Math.min(12,Math.floor(availableParallelism()/2))),logSeverityLevel:3});
  return {session,ort,tokenizer};
}

export function createLocalReranker(runtime?:string):KnowledgeReranker|undefined {
  const bundle=resolve(process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT?.trim()||bundled);
  const configured=process.env.HARNESS_KNOWLEDGE_RERANK_ROOT?.trim();
  // Model files may live alongside user indexes. Native code is resolved only
  // from the trusted vector bundle, never from this writable model directory.
  const local = runtime && join(runtime,'knowledge','reranker');
  const root = configured ? resolve(configured) : local && existsSync(local)
    ? canonicalFile(runtime!, 'knowledge/reranker') : join(bundle,'reranker');
  if(!configured&&!existsSync(root))return;
  let state:ReturnType<typeof initialize>|undefined;
  let serial=Promise.resolve(),closing:Promise<void>|undefined;
  // Exact ordered batches only. Readers must still authorize and re-read their sources.
  // Keep neither text nor candidate identities, and never memoize failures.
  const recent=new Map<string,{until:number;values:number[]}>();
  let retryAt=0;
  function ready(){
    if(Date.now()<retryAt)throw Error('Local ranker unavailable');
    state??=initialize(root,bundle).catch(e=>{state=undefined;retryAt=Date.now()+30000;throw e;});
    return state;
  }
  async function infer(query:string,passages:readonly string[]){
    const {session,ort,tokenizer}=await ready();
    const encode=(s:string)=>tokenizer.encode(s,{add_special_tokens:false}).ids;
    const q=encode(query);
    const pairs=passages.map(s=>pairIds(q,encode(s)));
    const values:number[]=[];
    for(let start=0;start<pairs.length;){
      let end=start+1,width=pairs[start]!.length;
      while(end<pairs.length&&Math.max(width,pairs[end]!.length)*(end-start+1)<=512){
        width=Math.max(width,pairs[end++]!.length);
      }
      const count=end-start,ids=new BigInt64Array(count*width).fill(1n),mask=new BigInt64Array(count*width);
      for(let i=0;i<count;i++){
        const row=pairs[start+i]!;
        ids.set(BigInt64Array.from(row,BigInt),i*width);
        mask.fill(1n,i*width,i*width+row.length);
      }
      const tensor=(data:BigInt64Array)=>new ort.Tensor('int64',data,[count,width]);
      const {logits}=await session.run({input_ids:tensor(ids),attention_mask:tensor(mask)});
      if(!logits||logits.dims.length!==2||logits.dims[0]!==count||logits.dims[1]!==1||
          !(logits.data instanceof Float32Array)||logits.data.length!==count||!logits.data.every(Number.isFinite)){
        throw Error('Invalid local ranker output');
      }
      values.push(...logits.data);
      start=end;
    }
    return values;
  }
  return {
    async warm(){
      if(closing)return;
      const init=ready().then(()=>{});
      serial=Promise.allSettled([serial,init]).then(()=>{});
      await init;
    },
    async logits(query,passages){
      if(closing||!query.trim()||passages.length>maxPairs||!passages.length)throw Error('Invalid ranking batch');
      const batch=[...passages];
      const key=createHash('sha256').update(JSON.stringify([query,batch])).digest('hex');
      const result=serial.then(async()=>{
        const previous=recent.get(key);
        if(previous&&previous.until>Date.now())return previous.values.slice();
        const values=await infer(query,batch);
        if(recent.size>=16)recent.delete(recent.keys().next().value!);
        recent.set(key,{until:Date.now()+20_000,values:values.slice()});
        return values;
      });
      serial=result.then(()=>{},()=>{});
      return result;
    },
    close(){return closing??=serial.then(async()=>{recent.clear();if(state)await (await state).session.release();});},
  };
}
/** Lower empirical decile of best paired logits on 96 independent development positives.
 * One cutoff for all languages. No query strings, term lists or E5 scores enter this decision. */
const acceptanceLogit = -4.54;
export async function rerankPairs<T>(model:KnowledgeReranker,query:string,
    candidates:readonly {item:T;body:string}[], independentSource?: (item:T)=>string) {
  const batch=candidates.slice(0,maxPairs);
  if (!batch.length) return [];
  const logits=await model.logits(query,batch.map(r=>r.body));
  if(logits.length!==batch.length||!logits.every(Number.isFinite))throw Error('Incomplete pair scores');
  return batch.flatMap(({item},i)=>{
    const logit=logits[i]!;
    // A weak memory match needs a clear lead over a different body. Compare raw logits,
    // including rejected runners-up. The 100:1 relative odds are a heuristic, not a probability.
    if (independentSource && logit<0) {
      const alternatives=logits.filter((_,j)=>independentSource(batch[j]!.item)!==independentSource(item));
      if (alternatives.length && logit-Math.max(...alternatives)<Math.log(100)) return [];
    }
    return logit>=acceptanceLogit?[{item,score:1/(1+Math.exp(-logit))}]:[];
  }).sort((a,b)=>b.score-a.score);
}