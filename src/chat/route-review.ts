import type {Interview} from './semantic-duty.ts';
import {dutyOf,planDuty} from './duty.ts';
import {taskSignal} from './auto-route.ts';
import {evidenceRole} from './workspace-scout.ts';

// A direct specification of the deliverable outranks weaker background
// nouns. This projection is not a grant: callers retain the original vote
// for the write-permission check and must still validate profile eligibility.
export function explicitDeliverable(text:string, local:ReturnType<typeof planDuty>, vote?:{role:string;duty:string}) {
 if(!vote || local.stage==='direct')return;
 const s=taskSignal(text);
 if(!s || /(?:仅|只|先).{0,6}(?:分析|规划|设计|方案|提建议|评估|讨论|调研)|优先|先做|先处理|待办见|以.{0,8}交接为准/.test(s))return;
 const requirements=/(?:验收|达标|准入|合规).{0,10}(?:清单|标准|证据|判据|条件)|(?:逐项|依次).{0,10}(?:验收|核对是否通过)/.test(s);
 if(local.role==='verify' && requirements && vote.role==='plan' && !/排期|里程碑|分阶段|分期|工期|先后顺序|依赖|路线图|实施计划|任务拆解/.test(s))return local;
 if(local.intent==='feature' && vote.duty==='设计' && !/架构|选型|可行性|决策|接口设计|系统设计/.test(s))return local;
 if(/(?:提炼|拆分|收敛|合并|抽取|提取|重构|复用|替换).{0,38}(?:逻辑|公共|调用|实现|函数|代码|模块)/.test(s)
    && /(?:保持|维持|确保).{1,32}(?:不变|一致|原样)|(?:不得|不能|不应)改变/.test(s)
    && !/审查|评审|核验|检查|排查|定位|根因|验收|复核/.test(s) && vote.duty!=='复核'){
   return {stage:'bind' as const,grounded:local.grounded,duty:'实施' as const,role:'refactorer',reason:'实施 · 结构变更与可观察行为约束'};
 }
}
type Ask=(stage:'duty'|'method',system:string,material:string,effort:'low'|'high')=>Promise<string>;
/** Resolve disagreement before launching a child. Never add a name to the candidate set. */
export function reviewedInterview(ask:Ask):Interview{
 return async(stage,system,material)=>{
  const {user,observations}=JSON.parse(material) as {user:string;observations:string[]};
  const request=planDuty(user);
  const sources=[user,...observations];
  const votes=sources.flatMap(note=>{
   const index=evidenceRole(note);
   const local=planDuty(note);
   return [...new Set([index?.role,local.role].filter((v):v is string=>!!v))];
  });
  const keys=[...new Set(votes.map(k=>stage==='duty'?dutyOf(k):k))];
  const answer=await ask(stage,system,material,'low');
  if(!answer.trim())return '';
  // Explicit metric collection and primary feature work have two independent
  // intent signals. Never expand authority, bypass the candidate list or promote
  // a read-only model decision to implementation on a disagreement.
  if(request.role && (request.intent==='metric' ||
     request.intent==='feature' && stage==='method' &&
       ['test-writer','docs'].includes(answer.trim()))) {
    if(stage==='duty')return request.duty!;
    if(system.includes('"'+request.role+'":'))return request.role;
  }
  if(keys.includes(answer.trim())||(!keys.length&&!observations.length))return answer;
  // Give the arbiter role-independent criteria. Never echo a model response as an instruction.
  const note='先区分交付对象与背景。既有行为、风险、权限边界、可访问性或交付标准的检查归复核。故障成因和性能测量归查证。要改代码且附带说明时以代码为主。说明、表格或清单只是交付形式，不能据此推断要编写教程。若用户指定交接记录，以其中的待办判断交付物。禁止输出对象或解释。';
  const revised=(await ask(stage,note+system,material,'high')).trim();
  // Repeating the entire menu is not a decision. Keep the prior valid key
  // rather than routing from the failed response. '?' remains an abstention.
  if(revised!=='?' && !system.includes('"'+revised+'":') && system.includes('"'+answer.trim()+'":'))return answer;
  return revised||answer;
 };
}
