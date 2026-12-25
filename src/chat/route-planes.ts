/** Separate single-session model selection from advisory, read-only expert assignment. */
import { eligibleSource } from './direct-route.ts';
import { type ModelInfo, type ThinkingLevel, THINKING_LEVELS } from './types.ts';
import { describeModelReasoning } from './model-reasoning.ts';
import { estimateMicros } from './supervisor-routing.ts';
import { explicitExpert, routeExperts, type ExpertRouteProfile } from './expert-route.ts';
import { jointSchedule, delegationNeed } from './joint-schedule.ts';
import { needsConstraintReview } from './routing-risk.ts';

export type WorkClass='routine'|'standard'|'optimization'|'coordination'|'isolation'|'verification';
export type Work = {kind:WorkClass; expert:boolean; veto:boolean};
export type Evidence='unknown'|'failed'|'passed';
type Task={text:string;files?:readonly string[];contextTokens?:number;verification?:Evidence};

/** A quantity or a stack trace alone is not an independent work package. */
export function assessWork(input:Task):Work {
  const text=input.text.slice(0,32768);
  const veto=delegationNeed(text)==='forbidden';
  const targets=new Set([...(input.files??[]),...(text.match(/[\w./-]+\.(?:[cm]?[jt]sx?|py|java|go|rs|svelte|css|sql|json|yaml|toml)\b/giu)??[])]);
  const linked=targets.size>=2||/跨文件|多文件|联动改造|跨模块|跨服务|cross[- ](?:file|service|module)/iu.test(text);
  const change=/修复|联动|迁移|修改|统一|重构|适配|同步更新|集成|\b(?:migrate|refactor|fix|modify|integrate)\b/iu.test(text);
  const complexPlan=needsConstraintReview(text) ||
    /排程|排班|调度|路径规划|路线规划|拓扑|资源分配|\b(?:schedul\w+|routing|itinerary|allocation)\b/iu.test(text)
    && /互斥|约束|窗口|上限|容量|最优|最短|最少|依赖|不可重叠|截止|deadline|capacity|constraint|precedence/iu.test(text)
    && /求解|求出|计算|给出|安排|制定|规划|选择|找出|排出|返回|输出|\b(?:plan|solve|compute|find|return)\b/iu.test(text);
  const isolation=(input.contextTokens??0)>=32768||input.text.length>32768||/隔离上下文|独立上下文|context isolation/iu.test(text);
  const verification=input.verification==='failed'||/独立(?:验证|验收|审计|复核|核查)|交叉验证|independent (?:verification|audit|validation|review)/iu.test(text);
  const kind:WorkClass=complexPlan?'optimization':linked&&change?'coordination':isolation?'isolation':
    verification?'verification':change||linked||input.text.length>768?'standard':'routine';
  return {kind,veto,expert:!veto&&input.verification!=='passed'&&kind!=='routine'&&kind!=='standard'};
}

type ModelInput={
  work:Work; models:readonly ModelInfo[]; eligible:(m:ModelInfo)=>boolean; preferred:ThinkingLevel;
  limit:number; context:number; budget:number|null; vision?:boolean; pin?:string|null;
  /** Ordered by capability, strongest first. Never infer quality from the price or a model name. */
  order:readonly string[];
};
export type PrimaryPick={id:string;thinking:ThinkingLevel;ceiling:number;lane:'economy'|'primary';alternate?:string};
const valid=(n:number)=>Number.isSafeInteger(n)&&n>0;
const maxEffort=(a:ThinkingLevel,b:ThinkingLevel)=>THINKING_LEVELS.indexOf(a)>THINKING_LEVELS.indexOf(b)?a:b;

/** Plane one never imports role text, creates a lease or starts a child. */
export function selectPrimary(input:ModelInput):PrimaryPick|null {
  if(input.budget===null||!Number.isSafeInteger(input.budget)||input.budget<0||
      !valid(input.limit)||!valid(input.context)||new Set(input.order).size!==input.order.length)return null;
  const economy=input.work.kind==='routine';
  const effort=economy||input.work.kind==='standard'?input.preferred:maxEffort(input.preferred,'high');
  const options:PrimaryPick[]=[];
  for(const id of input.order){
    if(input.pin&&id!==input.pin)continue;
    const rows=input.models.filter(m=>m.id===id);
    const m=rows[0];
    if(rows.length!==1||!m||!eligibleSource(m,'main')||id.startsWith('auto/')||!m.toolCall||input.vision&&!m.vision||
      !m.contextWindowKnown||!valid(m.contextWindow)||m.contextWindow<input.context+input.limit||
      !valid(m.maxOutputTokens)||m.maxOutputTokens<input.limit||!m.pricing||
      ![m.pricing.prompt,m.pricing.completion].every(p=>Number.isFinite(p)&&p>=0))continue;
    if(effort!=='off'&&!m.supportedReasoningLevels?.includes(effort))continue;
    try{if(!describeModelReasoning(m).supported.includes(effort))continue;}catch{continue;}
    const ceiling=estimateMicros(m,m.contextWindow+m.maxOutputTokens);
    if(ceiling===undefined||!Number.isSafeInteger(ceiling)||ceiling>input.budget||!input.eligible(m))continue;
    options.push({id,thinking:effort,ceiling,lane:economy?'economy':'primary'});
  }
  if(economy)options.sort((a,b)=>a.ceiling-b.ceiling);
  const [first,alternate]=options;
  return first?{...first,...(alternate?{alternate:alternate.id}:{})}:null;
}

type ExpertInput={
  task:Task; main:string; profiles:readonly ExpertRouteProfile[]; models:()=>readonly ModelInfo[];
  eligible:(m:ModelInfo)=>boolean; preferred:ThinkingLevel; budget:number|null; limit:number;
  overrides?:Record<string,string|null|undefined>;
};
export type ExpertAdvice={work:Work;pick:ReturnType<typeof jointSchedule>['pick'];reason:string};

/** Plane two only proposes an assignment. Role and cost do not grant access or authorize a retry. */
export function adviseExpert(input:ExpertInput):ExpertAdvice {
  const {task,profiles}=input;
  const work=assessWork(task);
  const hold=(reason:string):ExpertAdvice=>({work,reason,pick:null});
  if(!work.expert)return hold(work.veto?'forbidden':'main-only');
  if(input.budget===null||!Number.isSafeInteger(input.budget)||input.budget<0)return hold('unpriced');
  const explicit=explicitExpert(task.text,profiles);
  const decision=routeExperts({text:task.text,spec:task.text,files:[...(task.files??[])],profiles,mode:'shadow'});
  if(decision.plan.deliverables.length||decision.plan.gaps.length)return hold('unresolved-scope');
  const roles=profiles.filter(p=>p.source==='built-in'&&p.fingerprint&&p.tools.includes('read'));
  if(explicit&&!roles.some(r=>r.name===explicit))return hold('unavailable-role');
  const fallback=work.kind==='isolation'?['explore','researcher']:work.kind==='coordination'?['architect','review']:
    work.kind==='optimization'?['logic-analyst','review']:['verify','review'];
  const ranked=decision.candidates.filter(r=>roles.some(p=>p.name===r.name)).map(r=>({name:r.name,score:r.score}));
  if(!ranked.some(r=>r.score>0))fallback.forEach((name,i)=>ranked.push({name,score:2-i}));
  const preferred=maxEffort(input.preferred,work.kind==='isolation'?'medium':'high');
  const {pick}=jointSchedule({text:task.text,complex:true,qualified:true,roles,ranked,mainModel:input.main,
    explicit:explicit??undefined,models:input.models(),preferred,overrides:input.overrides??{},limit:input.limit,
    budget:input.budget,eligible:input.eligible});
  return pick?{work,pick,reason:'shadow'}:hold('capability-or-budget');
}