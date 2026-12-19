import type {ChatStore} from './types.ts';
import { readFileSync } from 'node:fs';
import { allSkills, SKILL_VIEW_CAP, skillPreferences, type SkillsOptions } from './skills.ts';
import { classifyRequest } from './expert-route.ts';

export const coveredSkills: Record<string, string> = {
  'verification-before-completion': '完成前验证', 'principle-prove-it-works': '完成前验证',
  'recall': '历史对话检索', 'writing-plans': '需求台账和任务清单', 'executing-plans': '需求台账和任务清单',
  'review-agent': 'verify 子代理', 'reflect': '后台复盘',
  'skill-creator': '技能管理', 'cc-skill-creator': '技能管理',
};
const signals: [RegExp, RegExp][] = [

  [/\bmicrosoft word\b|\bword (?:document|file)s?\b|\.(?:docx?)\b|文字文档|word\s*(?:文档|文件)|(?:读|写|导出|生成|编辑)\s*word\b/i, /docx/], [/excel|电子表格|工作簿|\.xlsx?\b/i, /xlsx/],
  [/powerpoint|幻灯片|\.pptx?\b/i, /pptx/], [/\bpdf\b/i, /pdf/],
  [/网页|界面设计|前端|frontend|landing page|\.(tsx|html|css|vue)\b/i, /^frontend-design$/],
  [/测试失败|报错|排错|test fail|\bdebug(?:ging)?\b|unexpected behavior/i, /^systematic-debugging$/],
];
const codeReviewIntent = /代码审查|审查代码|审查改动|\bcode review\b|\breview (?:the )?(?:code|diff|changes|pull request)\b/i;
const common = new Set('the this that and for with from file files read write create please help use when user any task into your work only need does have about should using'.split(' '));
function tokens(s: string) {
  const result = new Set<string>();
  for (const [word] of s.toLowerCase().matchAll(/[a-z0-9]{2,}|[\p{Script=Han}]+/gu)) {
    if (common.has(word)) continue;
    if (/^[a-z0-9]/.test(word)) result.add(word);
    else for (let i = 1; i < word.length; i++) result.add(word.slice(i - 1, i + 1));
  }
  return result;
}
function matchesTrigger(query:string, trigger:string) {
  const term=trigger.trim().toLowerCase();
  if (!term) return false;
  let i=query.indexOf(term);
  while(i>=0) {
    const left=/^[a-z0-9]/.test(term) && /[a-z0-9]/.test(query[i-1] ?? '');
    const right=/[a-z0-9]$/.test(term) && /[a-z0-9]/.test(query[i+term.length] ?? '');
    if(!left && !right) return true;
    i=query.indexOf(term,i+1);
  }
  return false;
}
export function routeSkills(runtime: string, text: string, files: string[] = [], options?: SkillsOptions, excluded: readonly string[] = []) {
  const started=performance.now();
  const skills = allSkills(runtime, options);
  const prefs = skillPreferences(runtime);
  const explicit = text.trim().match(/^(?:\/skill(?:\s+|:)|[/$])([\w.-]+)(?=\s|$)/i)?.[1] ?? text.match(/@skill:([\w.-]+)/)?.[1];

  const positive=text.split(/[,，;；。\n]|\bbut\b/i).map(clause=>clause.split(/(?:不要|无需|不需要|不用|不必|别(?!人|的)|\bwithout\b|\bdo not\b|\bdon't\b|\bno need to\b)/i)[0]).join(' ');
  const query = `${positive} ${files.join(' ')}`.toLowerCase();
  const terms = tokens(query);
  const positiveTerms = tokens(positive);
  const docs = skills.map(s => tokens(`${s.name} ${s.description} ${s.when || ''}`));
  const frequencies = new Map<string, number>();

  for (const doc of docs) for (const term of doc) frequencies.set(term, 1 + (frequencies.get(term) || 0));
  const meanLength=docs.reduce((sum,doc)=>sum+doc.size,0)/Math.max(1,docs.length);

  const candidates = skills.map((skill, i) => {
    const p = prefs[skill.name];
    const reasons: string[] = [];
    let score = 0;
    let skip = '';
    if (p?.enabled === false) skip = '已停用';
    else if (explicit) {
      if (explicit === skill.name) { score = 100; reasons.push('显式调用'); } else skip = '已指定其他技能';
    } else if ((p?.autoRoute ?? skill.autoRoute) === false) skip = '已关闭自动触发';
    else if (skill.name==='cc-file-reading' && skill.source==='external') skip='依赖其他宿主的上传目录';
    else if (skill.name.startsWith('principle-')) skip = '常驻原则';
    else if (Object.hasOwn(coveredSkills, skill.name)) skip = coveredSkills[skill.name]!;
    else {
      const descriptionTerms=tokens(skill.description);
      const review = skill.name === 'code-review';
      const matchedTerms = review ? positiveTerms : terms;
      if (descriptionTerms.size >= 2 && [...descriptionTerms].every(term => matchedTerms.has(term))) {
        score += 6; reasons.push('完整用途匹配');
      }
      for (const trigger of p?.triggers ?? skill.triggers ?? []) {
        if (matchesTrigger(review ? positive.toLowerCase() : query, trigger)) { score += 6; reasons.push(trigger); }
      }
      if (review && codeReviewIntent.test(positive)) { score += 7; reasons.push('明确请求代码审查'); }
      for (const [pattern, name] of signals) if (pattern.test(query) && name.test(skill.name)) { score += 7; reasons.push('任务或文件类型匹配'); }
      const direct = score >= 6;
      if (review && !direct) skip = '仅命中相关词';
      for (const term of terms) if (docs[i]!.has(term)) {
        const df=frequencies.get(term)!;
        const idf=Math.log(1+(skills.length-df+0.5)/(df+0.5));
        score += idf*2.2/(1+1.2*(0.25+0.75*docs[i]!.size/Math.max(1,meanLength)));
        if (!direct && reasons.length < 4) reasons.push(term); }
    }
    if (excluded.includes(skill.name)) skip = '本轮已移除';
    return { name: skill.name, score: +score.toFixed(2), reasons, skip };
  }).sort((a,b) => b.score - a.score || Number(a.name.startsWith('cc-')) - Number(b.name.startsWith('cc-')) || a.name.localeCompare(b.name));
  if (!explicit) {

    const descriptions=new Map(skills.map(s=>[s.name,s.description.trim().toLowerCase()]));
    const seen=new Set<string>();
    const generalPdf=candidates.find(c=>c.name==='cc-pdf' && !c.skip && c.score>=6);
    if(generalPdf) {const readPdf=candidates.find(c=>c.name==='cc-pdf-reading');if(readPdf) readPdf.skip='通用 PDF 技能已覆盖';}
    for(const c of candidates) {
      if(c.skip || c.score<=0) continue;
      const description=descriptions.get(c.name);
      if(!description) continue;
      if(seen.has(description)) c.skip='相同描述已有更高排名的匹配';
      seen.add(description);
    }
  }
  return {routerMs:Math.round(performance.now()-started),fallback:false,routerModel:null as string|null, candidates: candidates.slice(0, 12), selected: candidates.filter(c => !c.skip && c.score >= 6).slice(0, 2), explicit };
}
/**
 * 09: the skill reviewer is an extra model call on top of the request itself. A simple request
 * must not spend one, so the caller asks here before it calls the reviewer. Skill matching and
 * expert routing share one budget: "no extra call" means zero for both.
 */
export function skillReviewWorthy(text: string, files: readonly string[] = []): boolean {
  return classifyRequest(text, files).complexity === 'complex';
}
export function indexView(runtime:string,contextWindow:number,options?:SkillsOptions,excluded: ReadonlySet<string> = new Set()) {
  const prefs=skillPreferences(runtime), groups=new Map<string,ReturnType<typeof allSkills>>();
  const limit=Math.min(24000, Math.floor(contextWindow*0.06));
  for(const skill of allSkills(runtime,options)) {
    if(skill.name.startsWith('principle-') || (skill.name==='cc-file-reading' && skill.source==='external')) continue;
    if(excluded.has(`skill:${skill.name}`) || prefs[skill.name]?.enabled===false || Object.hasOwn(coveredSkills,skill.name)) continue;
    const category=skill.category ?? '通用';
    if(!groups.has(category)) groups.set(category,[]);
    groups.get(category)!.push(skill);
  }
  for(const [mode,width] of [['fits',Infinity],['shortened',60],['names-only',0]] as const) {
    const text=Array.from(groups,([name,skills])=>`[${name}]\n`+skills.map(s=>`- ${s.name}${s.source === 'bundled' ? '（内嵌）' : ''}${width ? ': ' + s.description.slice(0,width) : ''}`).join('\n')).join('\n');
    if(!width || text.length<=limit) return {text,budget:{mode,chars:text.length,limit}};
  }
  return {text:'',budget:{mode:'fits',chars:0,limit}};
}
export function currentIndex(runtime:string,contextWindow:number,options?:SkillsOptions,excluded?: ReadonlySet<string>) {
  return indexView(runtime,contextWindow,options,excluded).text;
}

export function activatedSections(runtime: string, decision: ReturnType<typeof routeSkills>, options?: SkillsOptions) {
  if (!decision.selected.length) return [];
  const skills = allSkills(runtime, options);
  return decision.selected.flatMap(({name}) => {
    const skill = skills.find(s => s.name === name);
    return skill ? [{name, text: `[Skill activated by the harness: ${name}${skill.source === 'bundled' ? ' (bundled)' : ''}]\n${readFileSync(skill.path, 'utf8').slice(0, SKILL_VIEW_CAP)}`}] : [];
  });
}
function decisionTable(store:ChatStore) {
  store.db.exec('CREATE TABLE IF NOT EXISTS skill_decisions(id INTEGER PRIMARY KEY, turnId TEXT NOT NULL, at INTEGER NOT NULL, decision TEXT NOT NULL); CREATE INDEX IF NOT EXISTS skill_decisions_at ON skill_decisions(at)');
}
export function recordSkillDecision(store:ChatStore,turnId:string,decision:ReturnType<typeof routeSkills>) {
  decisionTable(store);
  store.db.prepare('INSERT INTO skill_decisions(turnId,at,decision) VALUES(?,?,?)').run(turnId,Date.now(),JSON.stringify(decision));
}
export function usage30d(store:ChatStore):Record<string,number> {
  decisionTable(store);
  const rows=store.db.prepare("SELECT json_extract(s.value,'$.name') AS name,count(*) AS uses FROM skill_decisions d,json_each(d.decision,'$.selected') s WHERE d.at>=? GROUP BY name").all(Date.now()-30*86400000);
  return Object.fromEntries(rows.map(r=>[String(r.name),Number(r.uses)]));
}
/** Restrict the optional reviewer to eligible candidates and release the turn at its deadline. */
export async function reviewSelection(decision:ReturnType<typeof routeSkills>,modelId:string,review:(names:string[],signal:AbortSignal)=>Promise<string>,timeoutMs=4000) {
  if(decision.explicit) return decision;
  const eligible=decision.candidates.filter(c=>!c.skip && c.score>0);
  if(!eligible.length) return decision;
  const controller=new AbortController(), start=performance.now();
  const timeout=setTimeout(()=>controller.abort(),timeoutMs);
  try {
    const output=await Promise.race([review(eligible.map(c=>c.name),controller.signal),new Promise<never>((_,reject)=>controller.signal.addEventListener('abort',()=>reject(Error('timeout')),{once:true}))]);
    const data=JSON.parse(output);
    if(!Array.isArray(data.select) || data.select.length>2 || new Set(data.select).size!==data.select.length || data.select.some((n:unknown)=>!eligible.some(c=>c.name===n))) throw Error('invalid selection');
    decision.selected=data.select.map((n:string)=>eligible.find(c=>c.name===n)!);
  } catch { decision.fallback=true; }
  finally {clearTimeout(timeout);decision.routerMs+=Math.round(performance.now()-start);decision.routerModel=modelId;}
  return decision;
}
