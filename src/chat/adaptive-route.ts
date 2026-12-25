import { eligibleSource } from './direct-route.ts';
import {createHash} from 'node:crypto';
import { forecast, type ForecastLeg, type Load } from './adaptive-cost.ts';
import { summarize, type Profile } from './adaptive-profile.ts';
import { assess, type Progress } from './adaptive-work.ts';
import { effortFor } from './auto-route.ts';
import { describeModelReasoning } from './model-reasoning.ts';
import { THINKING_LEVELS, type ModelInfo, type ThinkingLevel } from './types.ts';

type Offer={model:ModelInfo; profile?:Profile; thinking:ThinkingLevel; rank?:number};
type Advice={role:string;offers:readonly Offer[];independent:boolean;
  // The host supplies a measured effect for this exact pair. Direct offline simulations
  // without a resolver can still inspect the historical heuristic, never a dispatch grant.
  measured?:(main:ModelInfo,level:ThinkingLevel,child:ModelInfo)=>number|null};
export type RoutingInput={
  text:string;progress:Progress;offers:readonly Offer[];budget:number;
  // Host-owned capabilities, never parsed out of user text or a tool response.
  pin?:string|null;expert?:Advice;parallel?:boolean;localVerified?:boolean;
  effort?:readonly ThinkingLevel[];handoffTokens:number;limit:number;
};
type Action='continue'|'switch'|'effort'|'expert'|'parallel';
type Candidate={
  action:Action;model:string;thinking:ThinkingLevel;quality:number;
  evidence:{information:number;distinct:number;uncertainty:number};
  specialist?:{role:string;model:string;thinking:ThinkingLevel};
  cost:NonNullable<ReturnType<typeof forecast>>;work:ReturnType<typeof assess>;
};
const integer=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const unit=(n:number)=>Math.min(1,Math.max(0,n));
const blank:Profile=summarize([]);
function evidence(h:Profile){
  const transfer=h.transfer;
  return transfer?{information:transfer.information,distinct:transfer.distinct,uncertainty:transfer.uncertainty}
    :{information:h.n,distinct:h.n,uncertainty:Math.sqrt(h.success*(1-h.success)/(h.n+5))};
}
function fit(o:Offer,w:Candidate['work'],thinking:ThinkingLevel){
  const h=o.profile??blank;
  const strength=unit(o.rank??.5);
  const depth=unit(THINKING_LEVELS.indexOf(thinking)/Math.max(1,THINKING_LEVELS.indexOf('high')));
  const e=evidence(h), learned=h.transfer??h;
  // A capability preference is a cold prior, never a permanent advantage.
  const prior=w.difficulty*(.14*(strength-.5)+.06*Number(o.model.reasoning));
  const risk=Math.max(w.risk,w.verification,w.coupling);
  const cautious=learned.success-e.uncertainty*risk;
  return unit(cautious+prior*4/(4+e.information)+.06*depth*(w.difficulty>=.7?1:w.difficulty)-
    .11*learned.rework-.18*h.retry-.22*Number(h.degraded)-.16*Math.min(2,h.severe)-
    .1*unit((w.pressure-.72)/.28));
}
function supports(o:Offer,context:number,limit:number,t:ThinkingLevel,lane:'main'|'child'='main'){
  const m=o.model;
  if(!m.id||!eligibleSource(m,lane)||!m.toolCall||m.contextWindowKnown!==true||
    !integer(m.contextWindow)||!integer(m.maxOutputTokens)||m.contextWindow<context+limit||
    m.maxOutputTokens<limit||!m.pricing||!THINKING_LEVELS.includes(t))return false;
  try{return describeModelReasoning(m).supported.includes(t);}catch{return false;}
}

/** Offers have already passed the host's admission checks. Recommendations never spend or reserve. */
export function recommend(input:RoutingInput){
  const {text,progress:p,offers,limit,budget}=input;
  const candidates:Candidate[]=[];
  const hold=(action:'wait'|'stop'|'local',reason:string)=>({action,reason,candidates,selected:null});
  if(p.pause)return hold(p.pause==='cancelled'?'stop':'wait',p.pause);
  if(![p.context,p.completed,p.remaining,p.failures,p.repeated,p.switches,limit,input.handoffTokens,budget].every(integer)
    ||!limit||!p.context||new Set(offers.map(o=>o.model.id)).size!==offers.length)return hold('stop','invalid-input');
  if(input.localVerified)return hold('local','host-verified');
  if(!p.remaining||p.repeated>=2)return hold('stop',p.remaining?'repeated-failure':'complete');
  // Parse text once. Only window pressure depends on the candidate.
  const common=assess(text,p,Number.MAX_SAFE_INTEGER);
  for(const o of offers){
    const m=o.model;
    if(input.pin&&input.pin!==m.id)continue;
    const h=o.profile??blank;
    const pressure=unit(p.context/m.contextWindow);
    const w={...common,pressure,difficulty:Math.max(common.difficulty,pressure)};
    const changing=!!p.last&&m.id!==p.last;
    const extra=changing?input.handoffTokens:0;
    const warm=!changing&&p.cached?.model===m.id?p.cached:undefined;
    const read=Math.min(warm?.hit??0,p.context);
    const write=Math.min(warm?.write??0,p.context-read);
    const levels=new Set([o.thinking]);
    if(input.effort?.length){
      try{
        const target=effortFor(m,w.difficulty>=.7?2:w.difficulty>=.35?1:0);
        if(input.effort.includes(target)&&THINKING_LEVELS.indexOf(target)>THINKING_LEVELS.indexOf(o.thinking))levels.add(target);
      }catch{continue;}
    }
    for(const thinking of levels){
      if(!supports(o,p.context+extra,limit,thinking))continue;
      const calls=Math.min(12,Math.max(1,Math.ceil(p.remaining*(1+w.coupling)/2)));
      const reasoning=thinking==='off'?0:Math.min(Math.floor(limit/2),256*Math.max(1,THINKING_LEVELS.indexOf(thinking)));
      const output=Math.min(limit,reasoning+Math.ceil(320+1024*w.difficulty));
      const load:Load={input:p.context,read,write,output,reasoning,calls,retry:h.retry,rework:h.transfer?.rework??h.rework};
      const base:ForecastLeg[]=[{stage:'main',tariff:m.pricing,load}];
      if(extra)base.push({stage:'handoff',tariff:m.pricing,load:{...load,input:extra,read:0,write:0,output:0,reasoning:0,calls:1}});
      if(w.verification>=.5||p.rejected)base.push({stage:'verify',tariff:m.pricing,load:{...load,
        calls:1,read:0,write:0,input:Math.min(p.context,4096),output:Math.min(limit,512),reasoning:0}});
      const value=fit(o,w,thinking)-(changing?.025*(1-w.share):0)-
        (!changing&&p.last?Math.min(.24,.06*p.failures+.09*Number(p.rejected)):0);
      const add=(action:Action,legs:ForecastLeg[],quality:number,specialist?:Candidate['specialist'])=>{
        const cost=forecast(legs);
        if(!cost||cost.expectedMicroUSD>budget||!Number.isFinite(quality))return;
        candidates.push({model:m.id,thinking,action,quality:unit(quality),evidence:evidence(h),cost,work:w,...(specialist?{specialist}:{})});
      };
      add(changing?'switch':thinking===o.thinking?'continue':'effort',base,value);
      const advice=input.expert;
      if(!advice||!w.expert||w.veto||new Set(advice.offers.map(x=>x.model.id)).size!==advice.offers.length)continue;
      for(const specialist of advice.offers){
        const child=specialist.model;
        if(!supports(specialist,p.context+input.handoffTokens,limit,specialist.thinking,'child'))continue;
        const history=specialist.profile??blank;
        const parallel=!!input.parallel&&advice.independent&&p.remaining>1;
        const count=parallel?2:1;
        const score=fit(specialist,w,specialist.thinking);
        const legs:ForecastLeg[]=[...base,{stage:'expert',tariff:child.pricing,load:{...load,
          read:0,write:0,calls:count,retry:history.retry,rework:history.transfer?.rework??history.rework,
          reasoning:specialist.thinking==='off'?0:Math.floor(output/2)}},
          {stage:'handoff',tariff:child.pricing,load:{...load,input:input.handoffTokens,output:0,reasoning:0,read:0,write:0,calls:count,
            retry:history.retry,rework:history.transfer?.rework??history.rework}},
          {stage:'handoff',tariff:m.pricing,load:{...load,input:Math.min(1024,output)*count,output:0,reasoning:0,read:0,write:0,calls:1}}];
        const gain=advice.measured?advice.measured(m,thinking,child):
          (1-value)*score*w.difficulty*(parallel?.48:.38)-.025;
        if(gain===null||advice.measured&&(parallel||gain<=0||gain>1))continue;
        add(parallel?'parallel':'expert',legs,value+gain,{role:advice.role,model:child.id,thinking:specialist.thinking});
      }
    }
  }
  if(!candidates.length)return hold('wait','no-admissible-forecast');
  // Anchor both bands at global optima, not pairwise comparisons. Risk narrows the
  // quality concession, sparse evidence makes tiny cost differences uninformative.
  const best=Math.max(...candidates.map(c=>c.quality));
  const margin=.025*(1-Math.max(common.risk,common.verification,common.coupling));
  const frontier=candidates.filter(c=>c.quality>=best-margin);
  const key=createHash('sha256').update(text.slice(0,32768)).digest('hex');
  const tie=(c:Candidate)=>createHash('sha256').update(JSON.stringify([key,c.model,c.thinking,c.action,
    c.specialist?.model])).digest('hex');
  function pick(options:Candidate[]){
    const cheapest=Math.min(...options.map(c=>c.cost.expectedMicroUSD));
    const near=options.filter(c=>c.cost.expectedMicroUSD<=cheapest*(1+Math.max(.025,c.evidence.uncertainty/2))+1);
    // Stable distribution of exact ties. No model-name features or extra inference.
    return near.sort((a,b)=>b.quality-a.quality||b.evidence.information-a.evidence.information||
      tie(a).localeCompare(tie(b),'en'))[0]!;
  }
  let selected=pick(frontier);
  const eligibleCurrent=frontier.filter(c=>c.model===p.last);
  const current=eligibleCurrent.length?pick(eligibleCurrent):undefined;
  if(current&&selected.model!==p.last&&!p.failures&&!p.rejected&&
    (p.switches>=2||selected.cost.expectedMicroUSD>=current.cost.expectedMicroUSD*.85))selected=current;
  return {action:selected.action,reason:'quality-then-cost',candidates,selected};
}
