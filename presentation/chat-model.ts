// Chat wire projections shared by Svelte cards and the workbench panels.
export type Change = { path?:string; patch?:string; before?:string; after?:string; line?:number; created?:boolean;
  reverted?:boolean; previewState?:string; truncated?:boolean; patchTruncated?:boolean };
export type Item = {id?:string; text:string; status:'completed'|'in_progress'|'pending'};
type Timed = {startedAt?:string; endedAt?:string|null};
type ImageData = {mime:string; dataBase64:string};
export type Attachment = {kind:'file';path:string} | ({kind:'image';name:string;path?:string;width?:number;height?:number}&ImageData)
  | {kind:'video';name:string;path:string;durationSec:number;frames:(ImageData & {atSec:number})[]};
export type Video = {kind:'video_preview';slug:string;title:string;dir:string;stage:'preview'|'final';
  decision:'pending'|'revise'|'approved'|'cancelled';note?:string;video?:string|null;summary?:string;durationSec?:number|null;style?:string|null;
  spent?:number|null;costEstimate:number;budgetCap:number;currency:string;frames?:string[];contactSheet?:string;
  styles?:{id:string;label:string;frame?:string|null}[];recommendedStyle?:string|null};
export type Agent = {kind:'subagent';status:'running'|'completed'|'failed'|'killed';agentType:string;description:string;
  thinking?:string;workspace?:string;abilities?:{name:string;sha256:string}[];
  summary?:string;childTurns?:Block[];modelId?:string|null;modelSource?:string;responseModel?:string;
  startupTokens?:number;totalTokens?:number;verdict?:string;delegation?:{parallel:number;writer:boolean;files?:string[];reason?:string;rejected?:string}};
export type Block = {id:string} & (
  | {kind:'text';text:string} | ({kind:'thinking';text:string}&Timed)
  | ({kind:'tool';name:string;args:unknown;status:'running'|'done'|'error'|'denied';result:string;memorySources?:{id:string;sourceRef:string}[]}&Timed)
  | {kind:'change';change:Change;via?:string} | Agent | Video
  | {kind:'todo';items:Item[];previous?:Item[]}
  | {kind:'approval';context?:import('../src/chat/types.ts').ApprovalContext;requestedAt?:string;decidedAt?:string;expiresAt?:string;approvalId:string;toolName:string;summary:string;decision:'pending'|'allow'|'allow_always'|'deny'|'interrupted';
      impact?:{files:number|null;targets?:string[];capped?:boolean};allowAlwaysPrefix?:string}
  | {kind:'question';questionId:string;question:string;choices?:string[];learning?:boolean;cancelled?:boolean;answer?:string|null}
  | {kind:'notice';text:string;candidates?:{name:string;score:number;skip?:string;reasons:string[]}[]}
  | {kind:'error';message:string});
export type Card<K extends Block['kind']> = Extract<Block,{kind:K}>;
export type Turn = Timed & {timing?:import('../src/chat/turn-timing.ts').TurnTiming;assessment?:import('../src/chat/types.ts').DeliveryAssessment;id:string;conversationId:string;userText:string;attachments?:Attachment[];scope?:string;hidden?:boolean;
  messages?:{id:string;text:string;attachments?:Attachment[]}[];versions?:string[];blocks:Block[];
  status:'running'|'aborted'|'done'|'error'|'incomplete';modelId?:string|null;undone?:boolean;checkpointRetired?:boolean;outcome?:string;
  verification?:{state:string;checks:{command:string;exitCode?:number|null}[]};
  planReview?:{kind:'draft';dismissed?:boolean}|{kind:'execution';draftTurnId:string};
  usage?:{input:number;output:number;cacheRead:number;cacheWrite:number;totalTokens:number;childTokens?:number;reviewTokens?:number;
    contextTokens?:number|null;contextWindow?:number|null}|null};
export const verificationLabels:Record<string,string>={passed:'验证通过',failed:'验证失败',unverified:'未验证'};
export const agentStatus={running:'运行中',completed:'已完成',failed:'失败',killed:'已终止'};
export const stepLabels:Record<string,string>={running:'执行中',done:'已完成',error:'出错',denied:'已拒绝',completed:'已完成',failed:'失败',killed:'已停止'};
export const shellNames=new Set(['powershell','bash','shell','pwsh','cmd','terminal']);
type Row={cls:string;a:number|string;b:number|string;sig:string;text:string};
export type Preview={rows:Row[];hidden:number;message:string;unavailable?:boolean;truncated?:boolean};
export type Options={mini?:boolean;max?:number;preview?:Preview};

/** Track both hunk lengths so a line starting with +++ inside a hunk remains visible. */
function* patchRows(patch:string):Generator<Row> {
  let a=0,b=0,left=0,right=0;
  for(const line of patch.split(/\r?\n/)){
    const match=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if(match){
      a=Number(match[1]);b=Number(match[3]);left=Number(match[2]??1);right=Number(match[4]??1);
      yield {cls:'hunk',a:'',b:'',sig:'',text:line};
      continue;
    }
    if(left<=0 && right<=0 && /^(--- |\+\+\+ )/.test(line)) continue;
    const sig=line[0];
    if(!['+','-',' '].includes(sig)) continue;
    if(sig!=='+') left--;
    if(sig!=='-') right--;
    yield {cls:sig==='+'?'add':sig==='-'?'del':'',a:sig==='+'?'':a++,b:sig==='-'?'':b++,sig,text:line.slice(1)};
  }
}
/** Count all lines independently of the display window. */
export function countPatch(c:Change) {
  if(!c.patch) return {add:c.after? c.after.split('\n').length:0,del:c.before?c.before.split('\n').length:0};
  let add=0,del=0;
  for(const row of patchRows(c.patch)){if(row.cls==='add') add++;else if(row.cls==='del') del++;}
  return {add,del};
}
/** Return the existing panel preview shape, retaining truncation and preview errors. */
export function patchPreview(c:Change,{mini=false,max=2000}:Options={}):Preview {
  const errors:Record<string,string>={binary:'二进制文件 · 无文本预览',oversize:'文件过大 · 预览已省略','io-error':'无法读取差异预览'};
  if(c.previewState && errors[c.previewState]) return {rows:[],hidden:0,unavailable:true,message:errors[c.previewState]};
  const split=(text?:string)=>text?text.split('\n'):[];
  let rows:Row[]=c.patch?[...patchRows(c.patch)]:[
    ...split(c.before).map((text,i)=>({cls:'del',a:(c.line||1)+i,b:'',sig:'-',text})),
    ...split(c.after).map((text,i)=>({cls:'add',a:'',b:(c.line||1)+i,sig:'+',text}))];
  if(mini) rows=rows.filter(row=>row.cls!=='hunk');
  const start=mini?Math.max(0,rows.findIndex(row=>row.cls)-1):0;
  const end=start+(mini?8:max),truncated=!!(c.truncated||c.patchTruncated);
  return {rows:rows.slice(start,end),hidden:Math.max(0,rows.length-end),truncated,message:truncated?'差异预览已截短':'无文本行差异'};
}
/** Normalize only the short label. The full arguments remain available inside the disclosure. */
export function argSummary(value:unknown) {
  if(!value || typeof value!=='object') return String(value??'');
  const a=value as Record<string,unknown>;
  const path=a.path||a.file_path||a.filePath||a.file||a.target;
  const result=a.command||a.cmd||(a.pattern?[a.pattern,path].filter(Boolean).join(' '):path)||a.query||a.url||
    (Array.isArray(a.items)?a.items.length+' 项':a.description||a.prompt||JSON.stringify(a));
  return result==='{}'?'':String(result).replace(/\s+/g,' ').slice(0,240);
}
/** Never display provider-private reasoning from an arbitrary thinking block. */
export function publicThought(b:Card<'thinking'>,live:boolean) {
  return b.id.startsWith('thinking:summary:')&&b.text?.trim()?b.text:live?'模型正在推理…':'模型已完成推理。';
}
export const eagerBlockLimit=48;
/** Keep live streams and compact turns on the existing eager rendering path. */
export function deferHistory(blocks:Block[],running:boolean) {
  return !running&&blocks.length>eagerBlockLimit;
}
/** Keep navigation targets, decisions and failures outside contiguous replay disclosures. */
export function groups(blocks:Block[],running:boolean,options:{draft?:boolean;monitor?:boolean;focusAnchor?:string}={}) {
  const history=deferHistory(blocks,running);
  const hasText=(b:Block)=>b.kind==='text'&&!!b.text?.trim();
  const answer=history?blocks.findLast(hasText):undefined;
  // showPlan targets the first nonempty Markdown block, even when a later reply follows.
  const draft=history&&options.draft?blocks.find(hasText):undefined;
  const latestChange=history?blocks.findLast(b=>b.kind==='change'):undefined;
  const entries:{key:string;blocks:Block[];label:string}[]=[];
  let count=0;
  for(const b of blocks){
    const tool=b.kind==='tool'&&b.status!=='error'&&b.status!=='denied'&&
      !(history&&(b.memorySources?.length||(options.monitor&&b.name==='background_shell')));
    const earlier=history&&((b.kind==='text'&&b!==answer&&b!==draft)||(b.kind==='change'&&b!==latestChange));
    if(!running&&b.id!==options.focusAnchor&&(b.kind==='thinking'||tool||earlier)){
      if(!entries.at(-1)?.label){entries.push({key:'process:'+b.id,blocks:[],label:'思考过程'});count=0;}
      const group=entries.at(-1)!;
      group.blocks.push(b);
      if(history) group.label='查看较早过程 · '+group.blocks.length+' 条';
      else if(b.kind==='tool') group.label='过程 · '+(++count)+' 次工具调用';
    }else entries.push({key:'block:'+b.id,blocks:[b],label:''});
  }
  return entries;
}
/** Match repeated task names once each, and report order and text edits separately. */
export function todoDiff(previous:Item[]|undefined,items:Item[]) {
  const rows:[string|null,string|null][]=[];
  if(!previous) return rows;
  const key=(item:Item)=>item.id?'id:'+item.id:'text:'+item.text;
  const remaining=new Set(previous.keys());
  items.forEach((next,i)=>{
    const j=previous.findIndex((old,j)=>remaining.has(j)&&key(old)===key(next));
    if(j===-1) rows.push([null,next.text]);
    else {
      remaining.delete(j);
      if(previous[j].text!==next.text) rows.push([previous[j].text,next.text]);
      else if(i!==j) rows.push(['第 '+(j+1)+' 步 · '+next.text,'第 '+(i+1)+' 步 · '+next.text]);
    }
  });
  for(const i of remaining) rows.push([previous[i].text,null]);
  return rows;
}
/** Distinguish unique paths from the number of change events. */
export function changedPaths(t:Turn,restored=false) {
  return new Set(t.blocks.flatMap(b=>b.kind==='change'&&b.change.path&&(!restored||b.change.reverted)?[b.change.path]:[])).size;
}
/** Copy only answer text, excluding process records and receipts. */
export function turnText(t:Turn){return t.blocks.filter(b=>b.kind==='text').map(b=>b.text).join('\n\n');}
/** Report visible status without inferring verification from completion. */
export function flowFacts(t:Turn) {
  const running=t.status==='running',items=t.blocks.findLast(b=>b.kind==='todo')?.items??[];
  const steps=t.blocks.filter(b=>b.kind==='tool'||b.kind==='subagent');
  const name=(b:Card<'tool'>|Card<'subagent'>)=>b.kind==='tool'?b.name:b.agentType||'子任务';
  const approvals=t.blocks.filter(b=>b.kind==='approval'&&b.decision==='pending').length;
  const question=t.blocks.some(b=>b.kind==='question'&&b.answer===undefined&&!b.cancelled);
  const files=changedPaths(t),verification=verificationLabels[t.verification?.state??''];
  const used=t.usage?.contextTokens,capacity=t.usage?.contextWindow;
  const context=Number.isSafeInteger(used)&&Number(used)>=0?'上下文 '+used+(Number.isSafeInteger(capacity)&&Number(capacity)>0?'/'+capacity:'')+' tokens':'';
  if(!running&&!steps.length&&!items.length&&!files&&!verification&&!context) return null;
  const active=running&&steps.findLast(b=>b.status==='running');
  const state=t.status==='aborted'&&t.blocks.some(b=>b.id.startsWith('hook:loop:'))?'已暂停':t.undone?'改动已撤销':t.outcome==='unconfirmed'?'结果待确认':running&&approvals?'待审批 '+approvals:
    running&&question?'待答复':({running:'执行中',done:'本轮结束',aborted:'已停止',incomplete:'运行中断',error:'出错'})[t.status];
  const title=[state,running&&items.find(i=>i.status==='in_progress')?.text,items.length&&items.filter(i=>i.status==='completed').length+'/'+items.length,
    active?name(active):steps.length&&steps.length+' 次调用',files&&files+' 个文件',verification||(files&&!running?'核验未记录':''),context].filter(Boolean).join(' · ');
  return {title,items,context,history:steps.slice(-8).map(b=>name(b)+'（'+(stepLabels[b.status]||'状态未知')+'）')};
}

export function deliveryLabel(item?:Turn['assessment']){
  if(!item)return '';
  if(item.blocked)return '受阻 '+item.blocked+' 项';
  if(item.verification==='failed')return '验收失败';
  if(item.verification==='verified')return '已核验';
  return item.delivered?'已回答 · 未独立核验':'未交付 · 未验收';
}
