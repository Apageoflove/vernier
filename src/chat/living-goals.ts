import { numberedQuestions } from './numbered-questions.ts';
/** User messages are immutable inputs. Tool outputs never become new authority. */
export type Goal={id:string;source:string;text:string;state:'open'|'done'|'void';proof?:string};
export type Living={epoch:number;focus?:string;seen:string[];stack:string[];nodes:Goal[];rules:string[];conflicts:string[]};
export const begin=():Living=>({epoch:0,seen:[],stack:[],nodes:[],rules:[],conflicts:[]});
export function sideQuestion(s:string){
 return /^(?:请问|问一下|看一下)?(?:现在|目前|当前)?(?:进度(?:如何|怎样|怎么样|到哪了)?|做到哪(?:里)?了|跑到哪(?:里)?了|还剩几项|完成了几项|在做什么|status|\/status)[？?。.！!\s]*$/iu.test(s.trim());
}
type Delta={kind:'rule'|'replace'|'append'|'urgent'|'drop';text:string;target?:string};
export function changes(s:string):Delta[]{
 if(sideQuestion(s))return [];
 const questions = numberedQuestions(s);
 if (questions) return [
   ...[...questions.items,...questions.extras].map(text => ({ kind: 'append' as const, text })),
   ...questions.rules.map(text => ({ kind: 'rule' as const, text })),
 ];
 // Split only outside quotations and code. In particular, an example cannot cancel a user goal.
 const atoms:string[]=[];
 let start=0,close='',escape=false;
 for(let i=0;i<s.length;i++){
  const c=s[i]!;
  if(escape){escape=false;continue}
  if(c==='\\'){escape=true;continue}
  if(close){if(c===close)close='';continue}
  if('“「"\x60'.includes(c)){close=c==='“'?'”':c==='「'?'」':c;continue}
  if(/[;；\n]/.test(c)||(/[，,。]/.test(c)&&/^\s*(?:另外|再|还要|新增|同时|并且|必须|全程|禁止|不许|紧急|优先|把|取消|改为|改成)/.test(s.slice(i+1,i+10)))){
   atoms.push(s.slice(start,i));start=i+1;
  }
 }
 atoms.push(s.slice(start));
 return atoms.map(t=>t.trim().replace(/^(?:另外|并且|还要|同时)\s*/,'')).filter(Boolean).map((text):Delta=>{
  if(/^(?:紧急|插队|优先处理|立刻先|马上先|urgent\b)/i.test(text))return {kind:'urgent',text};
  if(/^(?:全程|始终|全局|只读|禁止|必须|不许|不得|不能|先别|不要|不准|只允许|仅允许|严禁)/.test(text))return {kind:'rule',text};
  const match=/^(?:把|将)?(.{0,80}?)(?:改为|改成|换成|更正为|替换为)(.+)$/u.exec(text);
  if(match)return {kind:'replace',target:match[1]?.trim(),text:match[2]!.trim()};
  const drop=/^(?:取消|撤销|作废)(.+)$/.exec(text);
  return drop?{kind:'drop',target:drop[1]!.trim(),text}:{kind:'append',text};
 });
}
function select(s:Living){
 const open=(id?:string)=>s.nodes.some(g=>g.id===id&&g.state==='open');
 if(open(s.focus))return;
 while(s.stack.length){const id=s.stack.pop();if(open(id)){s.focus=id;return}}
 s.focus=s.nodes.find(g=>g.state==='open')?.id;
}
export function advance(previous:Living,source:string,text:string):Living{
 if(previous.seen.includes(source)||sideQuestion(text))return previous;
 const s=structuredClone(previous);
 s.seen.push(source);s.epoch++;
 for(const [i,d] of changes(text).entries()){
  const id=source+'.'+i;
  if(d.kind==='rule'){s.rules.push(d.text);continue}
  if(d.kind==='replace'||d.kind==='drop'){
   const targets=s.nodes.filter(g=>g.state!=='void'&&(d.target?g.id===d.target||g.text.includes(d.target):g.state==='open'));
   if(targets.length===1){targets[0]!.state='void';delete targets[0]!.proof}
   else if(targets.length||s.nodes.length||d.kind==='drop'){s.conflicts.push([d.target,d.text].filter(Boolean).join(' → '));continue}
   if(d.kind==='drop')continue;
  }
  s.nodes.push({source,id,text:d.text,state:'open'});
  if(d.kind==='urgent'){if(s.focus)s.stack.push(s.focus);s.focus=id}
  select(s);
 }
 select(s);return s;
}
/** Only call with a digest from the current host receipt, never a model-supplied status. */
export function settle(prev:Living,epoch:number,id:string,proof:string):Living{
 if(prev.epoch!==epoch||!/^[a-f0-9]{64}$/.test(proof))return prev;
 const s=structuredClone(prev),g=s.nodes.find(n=>n.id===id&&n.state==='open');
 if(!g)return prev;
 g.state='done';g.proof=proof;
 select(s);return s;
}
export const finish=(s:Living,epoch:number,pending:number)=>s.epoch===epoch&&!pending&&!s.conflicts.length&&!s.nodes.some(g=>g.state==='open'||(g.state==='done'&&!g.proof));
export function outline(s:Living){
 const label=(g:Goal)=>g.state==='void'?'作废':g.state==='done'?'已验':g.id===s.focus?'当前':'待办';
 const rows=s.nodes.filter(g=>g.state==='open'||g.state==='void').sort((a,b)=>Number(b.id===s.focus)-Number(a.id===s.focus));
 return ['目标 v'+s.epoch+' · 已验 '+s.nodes.filter(g=>g.state==='done').length+' · 待办 '+rows.filter(g=>g.state==='open').length,
  ...s.rules.map(t=>'置顶 '+t),...s.conflicts.map(t=>'待确认 '+t),
  ...rows.slice(0,8).map(g=>label(g)+' '+g.text.slice(0,130)),...(rows.length>8?['其余见 ledger_read，须逐项核对。']:[])].join('\n');
}
