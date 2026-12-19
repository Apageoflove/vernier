// Display aliases only. Match the live catalog and never send localized names as identifiers.
const aliases:Record<string,string>={
  "architect": "架构设计",
  "asset-generator": "素材生成",
  "brief-writer": "需求简报",
  "debug": "故障定位",
  "deep-researcher": "深度研究",
  "docs": "项目文档",
  "editor": "文字编辑",
  "explore": "代码探索",
  "frontend-ui": "前端体验",
  "game-developer": "游戏开发",
  "general-purpose": "通用任务",
  "implement": "功能实现",
  "logic-analyst": "逻辑分析",
  "maintainer": "工程维护",
  "motion-coder": "动效编程",
  "orchestrator": "并行编排",
  "performance-analyst": "性能分析",
  "plan": "计划拆解",
  "qa-reviewer": "质量审查",
  "refactorer": "代码重构",
  "researcher": "资料研究",
  "review": "代码审查",
  "script-writer": "脚本创作",
  "security-auditor": "安全审计",
  "technical-writer": "技术写作",
  "test-writer": "测试设计",
  "verify": "独立核验",
  "video-director": "视频导演",
  "visual-designer": "视觉设计",
  "visual-implementer": "视觉实现",
  "visual-validator": "视觉验收"
};
export function roleTitle(name:string){return Object.hasOwn(aliases,name)?aliases[name]:'';}
export type RoleHint={name:string;description?:string;enabled?:boolean;source?:string};
// The textarea stays authoritative. Never infer an attachment or send an invisible command.
export function mentions(value:string,roles:RoleHint[]) {
  const known=new Map(roles.map(a=>[a.name,a]));
  const items=[];const pattern=/(?:^|[\s（(，,])(@subagent:([\w.-]+))(?=$|[^\w.-])/gi;
  for(const match of value.matchAll(pattern)){
    const role=known.get(match[2].toLowerCase());
    if(role)items.push({role,start:match.index+match[0].length-match[1].length,end:match.index+match[0].length});
  }
  return items;
}
export function candidates(value:string,query:string,roles:RoleHint[]){
  const active=new Set(mentions(value,roles).map(x=>x.role.name));
  if(active.size>=3)return [];
  const q=query.trim().toLowerCase();
  return roles.filter(a=>a.enabled!==false&&a.source==='built-in'&&!active.has(a.name)
    &&(a.name.includes(q)||roleTitle(a.name).includes(q)||a.description?.toLowerCase().includes(q)))
    .sort((a,b)=>Number(b.name.startsWith(q))-Number(a.name.startsWith(q)));
}
