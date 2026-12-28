import {forecast,type Load,type Tariff} from './adaptive-cost.ts';
import { kernelFor } from './native-kernel.ts';
import type {TurnBlock,StepUsage} from './types.ts';

export type Checkpoint={after:4|12;errors:0|1|2};
export type Failure='requirements'|'implementation'|'verification'|'safety'|'unclassified';
export type Usage=Pick<Load,'input'|'read'|'write'|'output'|'reasoning'>;
export type Observation=Checkpoint&{family:string;failure:Failure|null;tools:number;calls:number;usage:Usage|null};
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
export const validPoint=(p:Checkpoint)=>[4,12].includes(p.after)&&[0,1,2].includes(p.errors);

/** Only structured, completed primary tool events at a new model-request boundary. */
export function toolState(blocks:readonly TurnBlock[]){
  const ids=new Set<string>();
  let errors=0;
  for(const b of blocks){
    if(b.kind==='subagent')return null;
    if(b.kind!=='tool')continue;
    if(!b.id||b.parentToolCallId||ids.has(b.id)||!['done','error'].includes(b.status))return null;
    ids.add(b.id);
    if(b.status==='error')errors++;
  }
  return {tools:ids.size,errors};
}
export function checkpoint(blocks:readonly TurnBlock[]):Checkpoint|null{
  const state=toolState(blocks);
  if(!state||(state.tools!==4&&state.tools!==12))return null;
  return {after:state.tools,errors:Math.min(2,state.errors) as Checkpoint['errors']};
}

/** StepUsage excludes cache reads/writes from input. forecast consumes inclusive input.
 * Sum the actual suffix once, including any retries that were already recorded. */
export function remainingUsage(steps:readonly StepUsage[],offset:number):Usage|null{
  if(!count(offset)||offset>=steps.length||new Set(steps.map(s=>s.id)).size!==steps.length)return null;
  const u={input:0,read:0,write:0,output:0,reasoning:0};
  for(const s of steps.slice(offset)){
    const reasoning=s.reasoningTokens;
    if(reasoning===undefined)return null;
    if(!s.id||s.stage!=='main'||s.tokensReported!==true||s.cacheReported!==true||
      ![s.input,s.cacheRead,s.cacheWrite,s.output,reasoning].every(count)||reasoning>s.output)return null;
    u.input+=s.input+s.cacheRead+s.cacheWrite;u.read+=s.cacheRead;u.write+=s.cacheWrite;
    u.output+=s.output;u.reasoning+=reasoning;
  }
  return Object.values(u).every(count)?u:null;
}

function peerPrices(peers: Observation[], tariff: Tariff) {
  const kernel = kernelFor('cost');
  const fields = ['cacheRead','cacheWrite','reasoning'] as const;
  if (!kernel || ![tariff.prompt,tariff.completion].every(Number.isFinite)
      || fields.some(key => tariff[key] !== undefined && !Number.isFinite(tariff[key]))) {
    return peers.map(row => row.usage ? forecast([{stage:'main',tariff,
      load:{...row.usage,calls:1,retry:0,rework:0}}]) : null);
  }
  const batch = new Float64Array(peers.length * 5);
  for (const [index,{usage}] of peers.entries()) {
    const row = usage && [usage.input,usage.read,usage.write,usage.output,usage.reasoning];
    if (row && row.every(count)) batch.set(row,index*5);
    else batch[index*5] = NaN;
  }
  const quotes = kernel.forecastPeers(tariff,batch);
  if (quotes.length !== peers.length * 2) throw Error('Invalid price count');
  return peers.map((_,index) => {
    const amount = quotes[index*2]!;
    const mask = quotes[index*2+1]!;
    return count(amount) ? {expectedMicroUSD:amount, assumed:fields.filter((_,bit) => mask & (1<<bit))} : null;
  });
}

/** Input must be earlier, independent observations of one service/version and task domain.
 * Estimate terminal failure after a landmark. A tool error alone is never a failure label. */
export function predict(point:Checkpoint,family:string,data:readonly Observation[],tariff?:Tariff|null){
  if(!validPoint(point)||!family)throw Error('无效轨迹观察点');
  const seen=new Set([family]);
  const failureMix={requirements:0,implementation:0,verification:0,safety:0,unclassified:0};
  const rows=data.filter(r=>{
    if(!validPoint(r)||!r.family||!count(r.tools)||!count(r.calls)||!r.calls||
      (r.failure!==null&&!Object.hasOwn(failureMix,r.failure)))throw Error('无效验收轨迹');
    if(point.after!==r.after||seen.has(r.family))return false;
    seen.add(r.family);return true;
  });
  const n=rows.length, peers=rows.filter(r=>r.errors===point.errors);
  const support=peers.length, enough=support>=5;
  for(const r of peers)if(r.failure)failureMix[r.failure]++;
  const baseline=n?(2+rows.filter(r=>r.failure!==null).length)/(n+4):null;
  const risk=baseline===null||!enough?baseline:
    (peers.filter(r=>r.failure!==null).length+8*baseline)/(support+8);
  const mean=(key:'tools'|'calls')=>n?rows.reduce((s,r)=>s+r[key],0)/n:null;
  function estimate(key:'tools'|'calls'){
    const base=mean(key);
    return base===null||!enough?base:(peers.reduce((s,r)=>s+r[key],0)+8*base)/(support+8);
  }
  const prices=tariff&&enough?peerPrices(peers,tariff):[];
  // Incomplete telemetry is not free, nor is a subset necessarily representative.
  const expectedMicroUSD=prices.length&&prices.every(p=>p!==null)?
    Math.ceil(prices.reduce((s,p)=>s+p!.expectedMicroUSD,0)/support):null;
  return {point:{after:point.after,errors:point.errors},n,support,baseline,risk,failureMix,
    baselineTools:mean('tools'),remainingTools:estimate('tools'),remainingCalls:estimate('calls'),
    expectedMicroUSD,assumed:[...new Set(prices.flatMap(p=>p?.assumed??[]))],
    basis:!n?'unknown':enough?'stratum':'baseline'};
}
