import type {Charge} from './currency.ts';

export type Price={model:string;unit:'CNY'|'USD';input:number;output:number;cacheRead:number;cacheWrite:number};
const key='vernier.price-rules.v1';
const keys=['input','output','cacheRead','cacheWrite'] as const;

/** Missing counters cannot be silently billed at zero. Only a balanced reported total can fill a missing cache read. */
export function quote(row:Record<string,unknown>,rule?:Price):Charge|null {
  if(!rule||row.model!==rule.model||row.cost!=null||!valid(rule))return null;
  const numbers=keys.map(k=>row[k]);
  if(numbers[2]==null&&row.tokens!=null&&row.tokens===Number(row.input)+Number(row.output)+Number(row.cacheWrite))numbers[2]=0;
  if(!numbers.every(n=>Number.isSafeInteger(n)&&Number(n)>=0))return null;
  const sum=numbers.reduce<number>((a,n)=>a+Number(n),0);
  if(sum!==row.tokens||!Number.isSafeInteger(sum))return null;
  return {currency:rule.unit,estimated:true,amount:keys.reduce((n,k,i)=>n+rule[k]*Number(numbers[i]),0)/1e6};
}
function valid(p:Price){
  return !!p&&typeof p.model==='string'&&p.model.trim().length>0&&p.model.length<=240&&
    ['CNY','USD'].includes(p.unit)&&keys.every(k=>Number.isFinite(p[k])&&p[k]>=0&&p[k]<=1e9);
}
export function readPrices():Price[]{
  try{
    const saved=JSON.parse(localStorage.getItem(key)||'[]');
    return Array.isArray(saved)?saved.filter(valid):[];
  }catch{return []}
}
/** Pricing assumptions stay local. Neither the ledger nor the CSV receives these estimates. */
export function writePrices(prices:Price[]){
  if(!prices.every(valid)||new Set(prices.map(p=>p.model)).size!==prices.length)throw Error('请核对模型及各项单价');
  localStorage.setItem(key,JSON.stringify(prices));
}
