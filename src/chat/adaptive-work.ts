import { domainOf, taskSignal } from './auto-route.ts';
import { delegationNeed } from './joint-schedule.ts';
import { assessWork } from './route-planes.ts';
import type { Turn, StepUsage } from './types.ts';

export type Progress={
  context:number; remaining:number; completed:number; failures:number; repeated:number;
  rejected:boolean; switches:number; last?:string; cached?:{model:string;hit:number;write:number};
  pause?:'approval'|'bill'|'unknown-write'|'revision'|'cancelled'|'capacity';
};

export function observedProgress(turns:readonly Turn[],context:number,step?:StepUsage):Progress{
  const recent=turns.filter(t=>!t.hidden&&!t.undone&&t.status!=='aborted').slice(-4);
  const last=recent.at(-1);
  const switches=recent.slice(1).filter((t,i)=>t.modelId&&recent[i]?.modelId&&recent[i]?.modelId!==t.modelId).length;
  const warm=step?.cacheReported===true&&step.stage==='main'&&step.turnId===last?.id&&
    step.modelId===last.modelId&&last.status==='done'&&step.conversationId===last.conversationId&&
    (!step.at||Number.isFinite(Date.parse(step.at))&&Date.now()>=Date.parse(step.at)&&Date.now()-Date.parse(step.at)<300000);
  return {context,remaining:1,completed:0,failures:0,repeated:0,rejected:false,switches,
    last:last?.modelId??undefined,...(warm?{cached:{model:step.modelId,hit:step.cacheRead,write:step.cacheWrite}}:{})};
}

/** Work signals cannot authorize tools. Only host facts change completed work and failure counters. */
export function assess(text:string,p:Progress,window:number){
  const s=taskSignal(text.slice(0,32768));
  const work=assessWork({text:s,contextTokens:p.context,verification:p.rejected?'failed':'unknown'});
  // taskSignal deliberately removes negated clauses. A delegation veto must survive that cleanup.
  const veto=delegationNeed(text)==='forbidden'||work.veto;
  const domain=domainOf(text.slice(0,32768));
  const elevated=/推导|死锁|证明|竞态|根因|架构|约束|race condition|prove|invariant/i.test(s);
  const coupling=work.kind==='coordination'||/跨模块|联动|跨服务|分布式|迁移|cross.service/i.test(s)?1:
    Math.min(1,.2*Math.max(0,p.remaining-1)+Number(/接口|集成|重构|integration/i.test(s))*.4);
  const risk=/部署|生产|删除|鉴权|安全|权限|隐私|账单|迁移|credential|production|deploy|security/i.test(s)?1:
    /写入|修改|实现|修复|write|edit|patch/i.test(s)?.4:0;
  const reasoning=Math.min(1,Number(elevated||work.kind==='optimization')*.75+
    Number(domain!=='通用'||work.kind!=='routine')*.25+p.failures*.2+Number(p.rejected)*.4);
  const verification=Math.min(1,Number(/测试|回归|独立|验收|审计|验证|verify|test|check/i.test(s))*.5+
    Number(p.rejected)*.7+coupling*.25+risk*.25);
  const pressure=window>0?Math.min(1,p.context/window):1;
  const difficulty=Math.max(risk,reasoning,verification,pressure,coupling);
  return {domain,reasoning,coupling,pressure,risk,verification,difficulty,
    expert:!veto&&(work.expert||p.rejected||coupling>=.8),veto,
    share:p.remaining/Math.max(1,p.completed+p.remaining)};
}
