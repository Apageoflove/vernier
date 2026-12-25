import type {ConversationUsage,StepUsage,TurnUsageSummary} from '../src/chat/types.ts';
import type {TurnTiming} from '../src/chat/turn-timing.ts';

export type RequestData={conversationId:string;steps:StepUsage[];timings:{turnId:string;timing:TurnTiming|null}[]};
export type Scope='最近请求'|'本轮'|'全会话';
type Counts=Pick<StepUsage,'input'|'output'|'cacheRead'|'cacheWrite'>;
export function tokens(c?:Counts){
  if(!c||![c.input,c.cacheRead,c.cacheWrite,c.output].every(Number.isFinite))return;
  return c.input+c.cacheRead+c.cacheWrite+c.output;
}
export function short(value?:number|null){
  if(value==null||!Number.isFinite(value))return '—';
  if(value<1000)return String(value);
  const unit=value>=1e6?1e6:1e3;
  return Number((value/unit).toFixed(1))+(unit===1e6?'M':'K');
}
export function elapsed(ms?:number|null){
  if(ms==null||!Number.isFinite(ms))return '—';
  if(ms<1000)return Math.round(ms)+' ms';
  const seconds=Math.round(ms/1000);
  return seconds>=60?Math.floor(seconds/60)+' 分 '+seconds%60+' 秒':Number((ms/1000).toFixed(2))+' 秒';
}

function combine(rows:RequestData['timings']){
  if(!rows.length||rows.some(r=>!r.timing))return;
  const sum:TurnTiming={total:0,approval:0,queue:0,launch:0,tool:0,model:0,unknown:0,partial:false};
  for(const {timing} of rows){
    for(const key of ['total','approval','queue','launch','tool','model','unknown'] as const)sum[key]+=timing![key];
    sum.partial ||= timing!.partial;
    sum.check=(sum.check??0)+(timing!.check??0);
    sum.paused=(sum.paused??0)+(timing!.paused??0);
  }
  return sum;
}

/** Only report breakdowns that cover the selected total. Old aggregate-only turns
 * have no per-request reasoning, hit rate, or independently measured wall time. */
export function usageView(summary:ConversationUsage|undefined,data:RequestData|undefined,turnId:string|undefined,scope:Scope) {
  const steps=data?.steps??[];
  const latest=steps.at(-1);
  const id=turnId??summary?.byTurn?.at(-1)?.turnId;
  const current=summary?.byTurn?.find(t=>t.turnId===id);
  const rows=scope==='最近请求'?steps.slice(-1):scope==='本轮'?steps.filter(s=>s.turnId===id):steps;
  const aggregate=scope==='本轮'?current:scope==='全会话'?summary:undefined;
  const counts:StepUsage|TurnUsageSummary|ConversationUsage|undefined=scope==='最近请求'?latest:aggregate;
  const complete=rows.length>0 && (scope==='最近请求' || aggregate?.steps===rows.length &&
    tokens(aggregate)===rows.reduce((sum,row)=>sum+(tokens(row)??0),0));
  const missing=rows.some(s=>s.tokensReported===false);
  const total=missing&&rows.every(s=>s.tokensReported===false)?undefined:tokens(counts);
  const input=total!=null&&counts?total-counts.output:undefined;
  const cache=complete&&!missing&&input!=null&&rows.every(s=>s.cacheReported || tokens(s)===s.output);
  const reasoning=complete&&!missing&&rows.every(s=>s.reasoningTokens!=null&&s.reasoningTokens<=s.output)
    ?rows.reduce((sum,s)=>sum+s.reasoningTokens!,0):undefined;
  const percent=(n:number)=>cache&&input?100*n/input:undefined;
  const timings=data?.timings?.filter(t=>scope==='全会话'||t.turnId===id)??[];
  const timing=scope==='最近请求'?undefined:combine(timings);
  const requestTime=rows.length&&rows.every(s=>s.llmMs!=null)?rows.reduce((sum,s)=>sum+s.llmMs!,0):undefined;
  const speed=current?.decodeMs&&current.decodeTokens?current.decodeTokens*1000/current.decodeMs:undefined;
  return {total,input,current,speed,rows,counts,cache,reasoning,timing,requestTime,
    hit:percent(counts?.cacheRead??0),write:percent(counts?.cacheWrite??0),miss:percent(counts?.input??0),
    partial:missing || aggregate?.steps===null || !!aggregate?.steps && !!data && !complete};
}
