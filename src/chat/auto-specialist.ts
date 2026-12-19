/** Role matching over the shipped SubAgent catalog. No role text or model call here. */
import { intentNeighbour } from './dispatch-prototypes.ts';
import { intendedRole } from "./skill-intent.ts";
import { explicitExpert, type ExpertRouteProfile } from './expert-route.ts';
import { domainOf, taskSignal } from './auto-route.ts';

const domains:Record<string,string>={
  '架构设计':'architect','疑难排查':'debug','安全审计':'security-auditor','代码审查':'review',
  '界面设计':'visual-designer','文档':'technical-writer','规划':'plan','检索':'researcher',
};

// Narrow deliverables outrank words about their enclosing domain. The same aliases
// and hard role constraints apply to the Agent tool and the graph scheduler.
const tasks: [RegExp,string][]=[
  [/^(?:你好[，, ]*)?(?:请|帮我|请帮我|请你)?(?:做一次|进行)?安全审计/i,'security-auditor'],
  [/性能|延迟优化|profiling|吞吐|火焰图/i,'performance-analyst'],
  [/补测试|单元测试|测试用例|回归测试|测试覆盖/i,'test-writer'],
  [/产品推演|需求简报|产品简报|决策摘要|产品需求/i,'brief-writer'],
  [/视觉验收|视觉回归|无障碍审查|核对截图/i,'visual-validator'],
  [/按.{0,8}(?:视觉稿|设计稿|视觉规格).{0,6}(?:实现|还原)|还原设计稿/i,'visual-implementer'],
  [/前端实现|组件开发|前端开发|实现.{0,6}组件|响应式实现/i,'frontend-ui'],
  [/游戏开发|游戏玩法|关卡设计/i,'game-developer'],
  [/对照.{0,6}来源|深度调研|论文综述|文献综述/i,'deep-researcher'],
  [/不变量|状态机证明|逻辑反例/i,'logic-analyst'],
  [/定位.{0,10}(?:入口|定义|文件)|查找.{0,6}(?:函数|调用点)|代码导航/i,'explore'],
  [/定位.{0,18}(?:故障|原因)|偶发|异常堆栈/i,'debug'],
  [/安装手册|接口手册|技术说明/i,'technical-writer'],
  [/更新.{0,5}(?:用户文档|使用指南|readme)/i,'docs'],
  [/弹窗.{0,12}(?:挤|留白|层级|间距)|信息层级/i,'visual-designer'],
  [/职责边界|模块分层|设计.{0,10}分层/i,'architect'],
  [/保兼容.{0,8}重构|等价重构/i,'refactorer'],
  [/发布条件|升级兼容|发布前检查/i,'maintainer'],
  [/独立验证|验收证据|交付核验/i,'verify'],
  [/组织并行|编排任务|调度依赖/i,'orchestrator'],
  [/实现.{0,8}(?:功能|接口)|修复.{0,10}(?:代码|逻辑)|(?:新建|修改|创建|修复|实现).{0,72}\.(?:[cm]?[jt]sx?|py|go|rs|java|vue|svelte|css)\b/i,'implement'],
];

export type Lane='explorer'|'writer'|'verifier';
export const agentCommand=/(?:@(?:subagent|expert|子代理):|\/(?:subagent|expert|子代理)\s+)([\w.-]+)/i;

// A command inside a quoted example or fenced code is data, not an instruction.
function invocations(text:string){
  return text.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60]*\x60|“[^”]*”|「[^」]*」|"[^"]*"/g,'')
    .match(new RegExp(agentCommand.source,'gi'))??[];
}
export function matchSubagent(text:string,profiles:ExpertRouteProfile[],lane?:Lane) {
  const command=agentCommand.exec(invocations(text)[0]??'')?.[1];
  const signal=taskSignal(text);
  if(!command && !lane && !signal)return null;
  const explicit=command ? profiles.find(p=>p.name.toLowerCase()===command.toLowerCase())?.name
    : explicitExpert(signal,profiles);
  if(command && !explicit)return null;
  const exact=tasks.find(([pattern])=>pattern.test(signal))?.[1];
  const targeted=exact&&['visual-validator','visual-implementer','orchestrator','deep-researcher','verify','maintainer','docs','game-developer','security-auditor'].includes(exact);
  const certain=explicit ?? (targeted?exact:undefined) ?? intendedRole(signal) ?? exact;
  const neighbour=certain?null:intentNeighbour(signal);
  const chosen=certain ?? neighbour?.role ?? domains[domainOf(signal)];
  // A graph lane is an authorization boundary, not another persona. A verifier
  // always uses the independently authorized verifier. A writer must own both tools.
  const canWrite=profiles.find(p=>p.name===chosen && p.permission!=='ask' && p.tools.includes('edit') && p.tools.includes('write'));
  const name=lane==='verifier'?'verify':lane==='writer'?(canWrite?.name??'implement'):chosen??(lane==='explorer'?'explore':null);
  return profiles.find(p=>p.name===name)??null;
}

// A capability contributes its original knowledge, never a second actor or additional tools.
export function supportRoles(primary:string,text:string,profiles:ExpertRouteProfile[]){
  const requested=invocations(text).map(m=>agentCommand.exec(m)![1].toLowerCase());
  const s=taskSignal(text);
  const secondary: [RegExp,string][]=[
    [/安全审计|鉴权|权限边界|隐私|security/i,'security-auditor'],
    [/补测试|回归测试|单元测试|测试用例/i,'test-writer'],
    [/视觉|审美|配色|布局|留白|排版/i,'visual-designer'],
    [/性能|延迟|吞吐/i,'performance-analyst'],
    [/并发|不变量|幂等/i,'logic-analyst'],
    [/设计.{0,8}接口|模块边界|架构/i,'architect'],
    [/接口文档|使用手册/i,'technical-writer'],
    [/代码审查|审阅改动/i,'review']
  ];
  // Explicit combinations keep up to three bodies. Automatic additions need
  // a distinct deliverable or a high-risk cross-check; no automatic third body.
  const cross=/并发|隐私|权限边界|多文件|跨模块|不变量|幂等|回滚|并且|同时|以及|并(?:补|验证|审查)|且需|再(?:写|测|做)/.test(s);
  const names=requested.length?requested:cross?secondary.filter(([re])=>re.test(s)).map(([,n])=>n):[];
  return [...new Set(names)].filter(n=>n!==primary&&profiles.some(p=>p.name===n )).slice(0,requested.length?2:1);
}

/** Eager dispatch is reserved for explicit commands and bounded, named
 * work. Leave inferred and conflicting intents to the native Agent tool. */
export function directAssignment(text:string,role:string) {
  if(invocations(text).length)return true;
  const s=taskSignal(text);
  if(!s)return false;
  const roles=new Set(tasks.filter(([re])=>re.test(s)).map(([,name])=>name));
  if(/死锁|排查|崩溃|报错根因|race condition/i.test(s))roles.add('debug');
  if(/代码审查|审查代码|评审改动|code review/i.test(s))roles.add('review');
  if(/架构设计|设计架构|系统设计/i.test(s))roles.add('architect');
  if(/安全审计|权限审计/i.test(s))roles.add('security-auditor');
  if(/拆解任务|任务拆解|实施计划/i.test(s))roles.add('plan');
  if(roles.size)return roles.size===1 && roles.has(role);
  const candidate=intentNeighbour(s);
  return candidate?.role===role && candidate.score>=.42 && candidate.margin>=.16;
}
