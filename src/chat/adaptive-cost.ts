import type { ModelInfo, StepUsage } from './types.ts';
import { kernelFor } from './native-kernel.ts';
const nativeKernel = kernelFor('cost');

export type Tariff = NonNullable<ModelInfo['pricing']>;
export type Load = {
  input: number; read: number; write: number; output: number; reasoning: number;
  calls: number; retry: number; rework: number;
};
export type Stage = 'main' | 'handoff' | 'expert' | 'verify';
export type ForecastLeg = { stage: Stage; tariff: Tariff | null; load: Load };
const components = ['miss','hit','write','output','reasoning'] as const;
const units = ['main','handoff','expert','verify','retry','rework'] as const;
const valid = (n:number)=>Number.isSafeInteger(n) && n>=0;
const probability = (n:number)=>Number.isFinite(n) && n>=0 && n<=1;
const micros = (usd:number)=>Math.ceil(usd*1e6);

/** Forecast only. Input and output are inclusive here, unlike the normalized Pi ledger.
 * Each leg allows one extra retry and one rework pass, which can itself require a retry. */
export function forecast(legs:readonly ForecastLeg[]) {
  if (nativeKernel) {
    const normalized: ForecastLeg[] = [];
    for (const leg of legs) {
      const {tariff, load} = leg;
      if (!tariff || typeof leg.stage !== 'string' || !load
        || ![tariff.prompt, tariff.completion, tariff.cacheRead ?? 0, tariff.cacheWrite ?? 0, tariff.reasoning ?? 0,
          load.input, load.read, load.write, load.output, load.reasoning, load.calls, load.retry, load.rework]
          .every(Number.isFinite)) return null;
      if (tariff.cacheRead === null || tariff.cacheWrite === null || tariff.reasoning === null) {
        normalized.push({...leg, tariff: {...tariff,
          cacheRead: tariff.cacheRead === null ? tariff.prompt : tariff.cacheRead,
          cacheWrite: tariff.cacheWrite === null ? tariff.prompt : tariff.cacheWrite,
          reasoning: tariff.reasoning === null ? tariff.completion : tariff.reasoning}});
      } else normalized.push(leg);
    }
    const quote = nativeKernel.forecast(normalized);
    if (!quote) return null;
    const [main, handoff, expert, verify, retry, rework] = quote.stages;
    const [miss, hit, write, output, reasoning] = quote.components;
    return { expectedMicroUSD: quote.micros, stageUSD: { main, handoff, expert, verify, retry, rework },
      componentUSD: { miss, hit, write, output, reasoning }, assumed: quote.assumed };
  }
  const stages = {main:0,handoff:0,expert:0,verify:0,retry:0,rework:0};
  const tokens = {miss:0,hit:0,write:0,output:0,reasoning:0};
  const assumed = new Set<string>();
  for(const {stage,tariff:p,load:l} of legs){
    if(!p || !units.slice(0,4).includes(stage) ||
      ![p.prompt,p.completion,p.cacheRead??p.prompt,p.cacheWrite??p.prompt,p.reasoning??p.completion]
        .every(n=>Number.isFinite(n)&&n>=0) ||
      ![l.input,l.read,l.write,l.output,l.reasoning,l.calls].every(valid) || !l.calls ||
      l.read+l.write>l.input || l.reasoning>l.output || !probability(l.retry) || !probability(l.rework))return null;
    if(l.read && p.cacheRead===undefined)assumed.add('cacheRead');
    if(l.write && p.cacheWrite===undefined)assumed.add('cacheWrite');
    if(l.reasoning && p.reasoning===undefined)assumed.add('reasoning');
    const part = { miss:(l.input-l.read-l.write)*p.prompt, hit:l.read*(p.cacheRead??p.prompt),
      write:l.write*(p.cacheWrite??p.prompt), output:(l.output-l.reasoning)*p.completion,
      reasoning:l.reasoning*(p.reasoning??p.completion) };
    const base=components.reduce((n,k)=>n+part[k],0)*l.calls;
    stages[stage]+=base;
    stages.retry+=base*l.retry;
    stages.rework+=base*l.rework*(1+l.retry);
    for(const key of components)tokens[key]+=part[key]*l.calls*(1+l.retry)*(1+l.rework);
  }
  const expectedMicroUSD=micros(units.reduce((n,k)=>n+stages[k],0));
  if(!valid(expectedMicroUSD))return null;
  // Two views of the same total. Neither is added to a debit.
  return {expectedMicroUSD,stageUSD:stages,componentUSD:tokens,assumed:[...assumed]};
}

/** Only a complete set of gateway receipts in one currency is settlement evidence. */
export function settlement(steps:readonly StepUsage[], expectedRequests:number) {
  if (nativeKernel) {
    if (!Number.isSafeInteger(expectedRequests) || steps.some(step => typeof step.id !== 'string'
      || typeof step.currency !== 'string' || typeof step.costSource !== 'string' || !Number.isFinite(step.cost))) return null;
    return nativeKernel.settlement(steps, expectedRequests) ?? null;
  }
  if(!steps.length||steps.length!==expectedRequests||new Set(steps.map(s=>s.id)).size!==steps.length ||
    steps.some(s=>s.costSource!=='gateway'||s.currency!=='USD'||s.cost===null||!Number.isFinite(s.cost)||s.cost<0))return null;
  const total=steps.reduce((sum,s)=>sum+s.cost!,0);
  return Number.isFinite(total)?total:null;
}

export function highestRate(p:Tariff){
  return Math.max(p.prompt,p.completion,p.cacheRead??0,p.cacheWrite??0,p.reasoning??0);
}
