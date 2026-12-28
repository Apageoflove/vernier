import { eligibleSource } from './direct-route.ts';
import { kernelFor } from './native-kernel.ts';
const nativeKernel = kernelFor('routing');
import { benchmarkFor, checkedImport, tiers, tierName, type BillingTier } from './magpie-auto.ts';
import {sensitiveWork} from './native-methods.ts';
import { describeModelReasoning } from './model-reasoning.ts';
import { THINKING_LEVELS, type ModelInfo, type ThinkingLevel, type Turn } from './types.ts';

export type Strategy = 'balanced' | 'fast' | 'deep' | 'manual';
type Work = { text:string; strategy:Strategy; context:number; vision?:boolean; video?:boolean; branches?:number; role?:string; hint?:string };
type Picked = { id:string; thinking:ThinkingLevel; quality:number; price:number|null; family:string; tier?:BillingTier };
export type AutoPlan = { primary:Picked; alternate?:Picked; upgrade?:Picked; why:string; domain:string };

// A gateway prefix names a distribution channel. Infer family separately so mirrors
// of the same model are not advertised as independent failover.
export function family(id:string) {
  const name=id.split('/').at(-1)!.toLowerCase();
  return name.match(/deepseek|minimax|qwen|glm|gemini|claude|gpt|kimi|llama|mistral|grok/)?.[0] ?? name.split(/[-_.\d]/)[0];
}

const tasks = [
  ['安全审计',/权限|安全审计|鉴权|authenticat|security|隐私|越权/i],
  ['架构设计',/架构|分布式|模块边界|可扩展性|architect|迁移|重构|系统设计/i],
  ['疑难排查',/排查|排障|死锁|卡住|卡死|崩溃|无响应|竞争条件|难以复现|race condition|debug|内存泄漏/i],
  ['代码审查',/代码审查|审查代码|review|审阅|查漏/i],
  ['界面设计',/审美|配色|侧栏|界面|视觉|字号|对比度|刺眼|排版|布局|\bui\b|css/i],
  ['检索',/检索|召回|精排|知识库|\brag\b/i],
  ['规划',/规划|拆解|里程碑|roadmap/i],
  ['文档',/文档|说明书|readme|documentation/i],
  ['开发',/实现|编程|代码|改动|修复|测试|implement|\.tsx?\b/i],
] as const;
// A quoted domain or an explicit exclusion is weak evidence of actual work.
// Keep unquoted follow-up clauses so "不要审查代码，请排查死锁" still reaches debug.
export function taskSignal(text:string) {
  const first=text.trim().replace(/^(?:请你|请|麻烦|帮我)\s*/u,'');
  if (/^(?:只需?|仅需?|直接)?(?:原样|照抄|复述|只回|回答[“「"']|输出\s*(?:JSON|XML|[“「"'])|翻译|translate\b|repeat\b)/i.test(first) ||
      /(?:这[个句]词?|一词)(?:的|用)(?:中文|英文)|(?:翻译?|译)成(?:英|中|日|法|德|俄|西班牙|韩)(?:文|语)/u.test(first)) return '';
  if (/^(?:只|仅)?(?:复制|只解释|解释一下词语|这不是)|(?:两个字|这几个字).{0,4}复制|(?:词语|名词).{1,28}什么意思/u.test(first))return '';
  // A pause followed by a justification cancels the entire request. A clearly
  // introduced replacement ("改为...", "请...") may still specify new work.
  if (/^(?:先|暂时|现在)?(?:停一?下|等等|稍等|暂停一下|打住|别动手|等一等|hold on\b)/i.test(first) &&
      !/[，,。；;]\s*(?:改为|改成|换成|请|帮我|麻烦|先做|instead\b)/i.test(first)) return '';
  if (/^(?:只需?|仅需?)?(?:把|将)?.{0,60}["“「‘][^"”」’]{1,35}["”」’]\s*(?:全[部都]?|都)?替换(?:为|成|到)\s*["“「‘]/u.test(first)) return '';
  // A subject can be quoted, postponed or cancelled. Suppress only that clause
  // so the user can replace a prior request in the same turn.
  return first.split(/[，。！？,;；\n]/).map(line=>line.trim()).filter(line=>{
    if(!line||/^(?:先|暂时|这次|现在)?(?:无需|不要|不必|不用|禁止|别|取消|撤回|暂停|搁置|不想|还没决定|do not\b|don't\b|skip\b)/i.test(line))return false;
    if(/先放|先缓|暂缓|搁置|先不|不用(?:做|管|干)|等我|停止执行|再说|以后再|下次再|不需要|暂不|要不要.{0,12}$/u.test(line))return false;
    if(/^(?:仅|只)?(?:逐字|照着|原样)?(?:复述|照抄|翻译|复读|复制|重复|输出原文|只回|拼一下|会话叫|这个会话叫|念一下)|(?:字母|几个字|笔画|拼音|大写|小写|繁体|简体|怎么读|怎么念|动词|名词|造句|写句|短诗|笑话|字数|翻成|翻译成)/u.test(line))return false;
    return !/^(?:把|将)?[“「"'‘].+[”」"'’]\s*$/u.test(line);
  }).join('，');
}
export function domainOf(text:string){
  const signal=taskSignal(text);
  return tasks.find(([,pattern])=>pattern.test(signal))?.[0] ?? '通用';
}

export function effortFor(m:ModelInfo,depth:number):ThinkingLevel {
  const spec=describeModelReasoning(m);
  if(!spec.enabled || spec.source==='absent')return spec.defaultLevel as ThinkingLevel;
  const usable=THINKING_LEVELS.filter(t=>spec.supported.includes(t)&&t!=='off');
  const target=depth===2?'high':depth===1?'medium':'low';
  return usable.find(t=>THINKING_LEVELS.indexOf(t)>=THINKING_LEVELS.indexOf(target)) ?? usable.at(-1) ?? 'off';
}

export function chooseAuto(work:Work,models:readonly ModelInfo[],turns:readonly Turn[]=[],billing?:ReadonlyMap<string,BillingTier>):AutoPlan|null {
  const {text,strategy}=work, domain=domainOf(text);
  const signal=taskSignal(text);
  const steps=Math.max(work.branches??1,new Set(signal.match(/检索|分析|定位|修复|实现|设计|验证|审查|审计|回归|部署|测试|verify|build|review/gi)).size);
  const high=sensitiveWork(work.role,signal)||steps>=3 || /跨文件|多文件|并发|疑难|生产环境|证明|推导|关键|复杂|安全审计|架构|死锁|根因|回滚|race condition|migration/i.test(signal);
  const rigorous=/^(?:architect|verify|debug|review|security-auditor|logic-analyst|deep-researcher|performance-analyst)$/.test(work.role??'');
  const depth=high||strategy==='deep'||rigorous?2:strategy==='fast'||work.hint==='fast'||work.role==='explore'?0:
    work.role||domain!=='通用'||steps>1||text.length>420?1:0;
  const prior=turns.filter(t=>!t.undone&&!t.hidden&&['done','error','incomplete'].includes(t.status)).slice(-32);
  // A successful parent may hide a failed child. Attribute the observation to
  // that specific role and selected model. Cancellation is not failure evidence.
  const attempts=work.role?prior.flatMap(t=>(t.blocks??[]).flatMap(b=>
    b.kind==='subagent'&&b.agentType===work.role&&((b.status==='completed'&&!!b.hostReceipt&&['PASS','FAIL','ISSUES'].includes(b.verdict??''))||b.status==='failed')
      ? [{modelId:b.modelId,status:b.status==='completed'&&b.verdict==='PASS'?'done':'error'}]:[])).slice(-32):[];
  // A response without acceptance is not a verified win. An incomplete parent
  // can still contain a valid receipt from a different specialist.
  const outcomes=work.role?attempts:prior.filter(t=>domainOf(t.userText)===domain).flatMap(t=>{
    if(t.status==='error'||t.assessment?.verification==='failed')return [{modelId:t.modelId,status:'error'}];
    return t.status==='done'&&t.assessment?.verification==='verified'?[{modelId:t.modelId,status:'done'}]:[];
  });
  const last=outcomes.at(-1);
  const pool:Picked[]=[];
  for(const m of models){
    if(billing && !billing.has(m.id))continue;
    if(!(billing && checkedImport(m) || eligibleSource(m,work.role?'child':'main'))||!m.toolCall||work.vision&&!m.vision||work.video&&!m.video||
       m.contextWindow<work.context+2048||m.maxOutputTokens<512||models.filter(v=>v.id===m.id).length!==1)continue;
    let thinking:ThinkingLevel;
    try{thinking=effortFor(m,depth);}catch{continue;}
    const history=outcomes.filter(t=>t.modelId===m.id);
    const success=(history.filter(t=>t.status==='done').length+2)/(history.length+4);
    const fast=/flash|mini\b|lite|turbo|fast|small/i.test(m.id.split('/').at(-1)!);
    const strong=/\bpro\b|opus|ultra|large|flagship/i.test(m.id);
    const capability=Number(m.reasoning)*2+Number(strong)*1.4-Number(fast)*1.1+
      Math.min(m.maxOutputTokens/32768,1)*.4+
      Number(/开发|审查|排查/.test(domain)&&/cod(e|ing)/i.test(m.id))*.4;
    // Trust independent results over model-name hints as samples accumulate.
    const quality=Number(m.reasoning)*2+(capability-Number(m.reasoning)*2)/(1+history.length/4)+3*(success-.5)
      +Number(depth===2&&THINKING_LEVELS.indexOf(thinking)>=THINKING_LEVELS.indexOf('high'))*.5;
    const price=m.pricing && [m.pricing.prompt,m.pricing.completion].every(v=>Number.isFinite(v)&&v>=0)
      ? m.pricing.prompt*work.context+m.pricing.completion*(depth===2?2048:512):null;
    pool.push({id:m.id,thinking,quality,price,family:family(m.id),...(billing?{tier:billing.get(m.id)}:{})});
  }
  if(!pool.length)return null;
  const ceiling=Math.max(...pool.map(p=>p.price??0),1e-12);
  function utility(p:Picked){
    const cost=p.price===null?1.15:Math.log1p(99*p.price/ceiling)/Math.log(100);
    const affinity=last?.modelId===p.id&&last.status==='done' ? .25 : 0;
    const failures=outcomes.filter(t=>t.modelId===p.id&&t.status==='error').length;
    const fit=work.role?roleFit(work.role,models.find(m=>m.id===p.id)!):0;
    return fit+affinity-Math.min(failures,3)*.65+(depth===0?-.45:depth===1 ? .6 : 1.6)*p.quality-cost*(depth===2?.5:2.1);
  }
  const rank=(p:Picked)=>billing ? tiers.indexOf(billing.get(p.id)!) : 0;
  const qualityFirst=Boolean(work.role)||depth>0;
  const merit=(p:Picked)=>p.quality+(work.role?roleFit(work.role,models.find(m=>m.id===p.id)!):0);
  const metrics=roleMetrics(work.role,domain);
  const evidence=new Map(pool.map(p=>[p,benchmarkFor(billing,p.id,p.thinking)]));
  const local=new Map(pool.map(p=>[p,outcomes.filter(t=>t.modelId===p.id)]));
  // Compare only shared measurements. These margins express a conservative product
  // policy in percentage points, not confidence intervals or a probability of success.
  function dominates(a:Picked,b:Picked){
    if(!qualityFirst||a===b)return false;
    const wins=local.get(a)!,losses=local.get(b)!;
    const lower=wins.filter(t=>t.status==='done').length;
    const upper=losses.filter(t=>t.status==='done').length;
    if(wins.length>=4&&losses.length>=4&&lower/wins.length>=.8&&upper/losses.length<=.25)return true;
    if(wins.at(-1)?.status==='error'||wins.length>=3&&lower/wins.length<.6||
        losses.length>=3&&upper/losses.length>=.8)return false;
    const A=evidence.get(a),B=evidence.get(b);
    if(!A||!B)return false;
    const gap=(name:string)=>A.has(name)&&B.has(name)?A.get(name)!-B.get(name)!:undefined;
    const general=gap('index');
    const shared=metrics.map(gap).filter((n):n is number=>n!==undefined);
    if(!shared.length||shared.some(n=>n<0)||(general!==undefined&&general<0))return false;
    const mean=shared.reduce((x,y)=>x+y,0)/shared.length;
    return mean>=6&&((general!==undefined&&general>=8)||(shared.length>=2&&shared.every(n=>n>=8)));
  }
  function selectCandidates() {
    if (nativeKernel) {
      const ordered = [...pool].sort((left, right) => left.id.localeCompare(right.id));
      const result = nativeKernel.selectRoute(ordered.map(candidate => {
        const history = local.get(candidate)!;
        const scores = evidence.get(candidate);
        const rating = merit(candidate);
        return {
          tier: rank(candidate), metered: candidate.tier === 'metered', family: candidate.family,
          utility: utility(candidate), merit: rating, band: qualityFirst ? Math.round(rating * 4) : 0,
          price: candidate.price ?? undefined, samples: history.length,
          successes: history.filter(attempt => attempt.status === 'done').length,
          lastFailure: history.at(-1)?.status === 'error', general: scores?.get('index'),
          metrics: metrics.map(name => scores?.get(name)),
        };
      }), qualityFirst, Boolean(work.role));
      if (!result) return null;
      const primary = ordered[result.primary];
      if (!primary || (primary.tier === 'metered' && pool.some(row => row.tier !== 'metered'))) return null;
      return {
        primary, alternate: result.alternate === undefined ? undefined : ordered[result.alternate],
        first: result.first.map(index => ordered[index]!), omitted: result.omitted,
      };
    }
    // A free alternative may replace a clearly outmatched prepaid model. Crossing
    // into metered billing never happens on benchmark evidence alone.
    const payable=pool.every(p=>p.tier==='metered');
    const eligible=pool.filter(p=>payable||p.tier!=='metered');
    // An unmeasured route is not a comparative winner. Without this second
    // ordering step, removing a weak plan could promote an unrelated unknown.
    const beaten=new Set<Picked>(),supported=new Set<Picked>();
    for(const p of eligible)for(const q of eligible)if(dominates(p,q)){
      supported.add(p);beaten.add(q);
    }
    const shortlist=eligible.filter(p=>!beaten.has(p));
    const band=(p:Picked)=>qualityFirst?Math.round(merit(p)*4):0;
    const support=(p:Picked)=>Number(supported.has(p)&&!beaten.has(p));
    const compare=(a:Picked,b:Picked)=>rank(a)-rank(b)||support(b)-support(a)||band(b)-band(a)||utility(b)-utility(a)||a.id.localeCompare(b.id);
    // Partial coverage can form an intransitive comparison cycle. Keep Auto usable.
    const leaders=(shortlist.length?shortlist:eligible).sort(compare);
    const first=leaders.filter(p=>rank(p)===rank(leaders[0]));
    const frontier=work.role?first.filter(p=>!first.some(q=>q.price!==null&&p.price!==null&&
      support(q)>=support(p)&&q.price<=p.price && merit(q)>=merit(p) && (q.price<p.price||merit(q)>merit(p)))):first;
    const primary=frontier[0];
    const alternate=[...leaders,...pool.sort(compare)].find(p=>p.family&&primary.family&&p.family!==primary.family);
    return {primary, alternate, first, omitted: eligible.length - leaders.length};
  }
  const picked = selectCandidates();
  if (!picked) return null;
  const {primary, alternate, first, omitted} = picked;
  const next=THINKING_LEVELS.find(level=>level!=='off'&&THINKING_LEVELS.indexOf(level)>THINKING_LEVELS.indexOf(primary.thinking)
    &&describeModelReasoning(models.find(m=>m.id===primary.id)!).supported.includes(level));
  const upgrade=first.filter(p=>p.quality>primary.quality+.4).sort((a,b)=>b.quality-a.quality)[0]??
    (next?{...primary,thinking:next}:undefined);
  const samples=outcomes.filter(t=>t.modelId===primary.id);
  const proof=samples.length?'已核验通过 '+samples.filter(t=>t.status==='done').length+'/'+samples.length:'暂无同类验收记录';
  const measured=evidence.get(primary);
  const sources=metrics.filter(k=>measured?.has(k));
  const comparison=qualityFirst&&sources.length?' · AA 参考 '+sources.map(k=>k+' '+measured!.get(k)!.toFixed(1)).join(' / '):qualityFirst&&billing?' · AA 无匹配专项成绩':'';
  const selection=(work.role?work.role+' · ':'')+(qualityFirst?'质量优先':'轻量任务')+' · 同档 '+first.length+' 个候选 · '+proof+comparison+
    (omitted?' · 根据同类验收或 AA 明显差距排除 '+omitted+' 个候选':'');
  return {primary,alternate,upgrade,domain,why:selection+' · '+domain+' · '+['轻量优先','均衡','深度推理'][depth]+
    (billing?' · '+tierName[billing.get(primary.id)!]:'')+
    (steps>1?' · '+steps+' 类操作':'')+(primary.price===null?' · 价格未知':'')+(last?.modelId===primary.id?' · 沿用上轮模型':'')};
}

export function needsSecondPass(text:string){
  return /^(?:我)?(?:无法确认|无法确定|没有把握|不确定|证据不足|尚不能确定|I (?:cannot (?:verify|determine)|am unsure))/i.test(text.trim())&&text.length<480;
}

export function summarizeTitle(text:string){
  const compact=text.replace(/\s+/g,' ').trim();
  // Short, complete questions already serve as readable titles.
  if([...compact].length<=30&&!/[。！？\n；]|@(?:subagent|expert|子代理):|\/(?:subagent|expert|子代理)\s|修复|实现|排查|设计|重构|审查|优化/.test(text))return compact||'新对话';
  const line=text.replace(/^\s*(?:#* *(?:请你|请|麻烦你|麻烦|帮我|能否|可以|我想让你|我希望你|你好)[，,\s]*)+/u,'')
    .replace(/(?:@(?:subagent|expert|子代理):|\/(?:subagent|expert|子代理)\s+)[\w.-]+\s*/gi,'').replace(/[\x60*#]/g,'').replace(/\s+/g,' ').trim();
  const pieces=line.split(/[。！？\n；]/).filter(Boolean);
  const goal=pieces.find(s=>/实现|解决|排查|设计|重构|修复|审查|总结|分析|优化/.test(s))||pieces[0]||text.trim();
  const words=[...goal.trim()];
  return words.slice(0,30).join('').replace(/[，,、：\s]+$/,'')||'新对话';
}

/** All model choices are drawn from the caller's allowed pool. A pinned role
 * can narrow that pool but cannot expand it, even after a catalog refresh. */
export function routeSubagentModel(profile:{name:string;modelHint:string;systemPrompt:string},
  task:string,strategy:Strategy,models:readonly ModelInfo[],turns:readonly Turn[]=[],pin?:string|null,billing?:ReadonlyMap<string,BillingTier>) {
  if(strategy==='manual')return null;
  const pool=models.filter(m=>(!pin||m.id===pin)&&(!m.id.startsWith('auto/')||pin===m.id));
  return chooseAuto({strategy,text:task,context:Buffer.byteLength(profile.systemPrompt)+Buffer.byteLength(task)+3072,
    role:profile.name,hint:profile.modelHint},pool,turns,billing);
}

function roleMetrics(role:string|undefined,domain:string){
  if(/^(?:visual-designer|visual-validator|asset-generator|video-director)$/.test(role??''))return ['mmmu-pro'];
  if(/^(?:verify|deep-researcher|technical-writer)$/.test(role??'')||(!role&&/检索|文档/.test(domain)))
    return ['omniscience-accuracy','omniscience-non-hallucination'];
  if(/^(?:architect|plan|logic-analyst|orchestrator)$/.test(role??'')||(!role&&/规划|架构设计/.test(domain)))
    return ['automationbench-aa','hle-diamond'];
  if(role||domain!=='通用')return ['frontiercode-2-0','terminalbench-4-1'];
  return ['automationbench-aa','omniscience-accuracy'];
}
function roleFit(role:string,m:ModelInfo){
  const code=/^(?:implement|frontend-ui|test-writer|refactorer|debug|motion-coder|game-developer|visual-implementer|review|performance-analyst)$/;
  const visual=/^(?:visual-designer|visual-validator|frontend-ui|asset-generator|video-director)$/;
  const logic=/^(?:security-auditor|verify|architect|logic-analyst|plan|debug|review|orchestrator|deep-researcher)$/;
  return Number(code.test(role)&&/cod(?:e|ing)/i.test(m.id.split('/').at(-1)!))*1.5
    +Number(visual.test(role)&&m.vision)*1.35
    +Number(logic.test(role)&&m.reasoning)*1.1
    +Number(/^(?:deep-researcher|technical-writer|architect|review)$/.test(role))*Math.min(1,m.contextWindow/131072)*.5;
}
