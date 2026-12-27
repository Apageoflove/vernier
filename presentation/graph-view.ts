export type Role='explorer'|'writer'|'verifier';
export type Draft={requestId:string;role:Role;task:string;after:string[];paths:string;verify?:string;verifyLimit?:number;tokenLimit?:number};
export type Unit={requestId:string;role:Role;task:string;parents:string[];phase:string;attempt:number;runId?:string;result?:string;paused?:boolean;allowedPaths?:string[];tokenLimit?:number};
export type Board={id:string;revision:number;intent:number;goal:string;nodes:Unit[];history:{intent:number;reason:string;time:string;nodes:Unit[]}[]};
export const roles={explorer:'探索',writer:'隔离写入',verifier:'独立核验'};
export const labels:Record<string,string>={queued:'等待依赖',paused:'已暂停',running:'执行中',succeeded:'已完成',failed:'失败',blocked:'被阻塞',cancelled:'已撤销',interrupted:'待核账'};
export function complex(text:string){
  return text.length>=12&&(/并行|并发|分工|多智能体|并行任务图|\bparallel\b/i.test(text)||
    new Set(text.match(/分析|设计|改造|实现|迁移|测试|验证|检查|审查|重构|评估|部署|编写/g)??[]).size>=3);
}
export function propose(goal:string):Draft[]{
  const parts=goal.trim().split(/[；;\n]+|(?:然后|接着|最后)[，,]?/).map(s=>s.trim()).filter(Boolean);
  const items=parts.length>=2&&parts.length<=6 ? parts : ['梳理相关代码与调用链','检查边界条件与现有测试'];
  return items.map((task,i)=>({requestId:'t'+(i+1),task,role:'explorer',paths:'',after:i>0&&/然后|接着|最后/.test(goal)?['t'+i]:[]}));
}
// Only independent read-only jobs are suggested. Writing always requires explicit paths and a verifier.
export function payload(goal:string,drafts:Draft[]){
  const jobs=drafts.map(d=>({requestId:d.requestId,role:d.role,task:d.task.trim()+'\n项目目标：'+goal.trim(),
    acceptance:d.role==='verifier'?'核对指定差异及证据，报告通过或失败。':'给出可复查的文件路径与发现，标出未验证项。',
    tokenLimit:d.tokenLimit,after:d.after,allowedPaths:d.role==='writer'?d.paths.split(/[,\n，]/).map(x=>x.trim()).filter(Boolean):[],
    verify:undefined as string|undefined}));
  for(const d of [...jobs])if(d.role==='writer')jobs.push({requestId:'v'+d.requestId,role:'verifier',task:'审查 '+d.task,tokenLimit:drafts.find(x=>x.requestId===d.requestId)?.verifyLimit,
    acceptance:'核对变更、边界和回归风险，给出独立结论。',after:[],allowedPaths:[],verify:d.requestId});
  return jobs;
}
export function positions(nodes:Unit[]){
  const levels=new Map<string,number>();
  for(let pass=0;pass<nodes.length;pass++)for(const node of nodes)
    if(node.parents.every(p=>levels.has(p)))levels.set(node.requestId,1+Math.max(-1,...node.parents.map(p=>levels.get(p)!)));
  const max=Math.max(0,...levels.values());
  const lanes=Array.from({length:max+1},(_,i)=>nodes.filter(n=>levels.get(n.requestId)===i));
  const cols=Math.max(1,...lanes.map(l=>l.length));
  const points=lanes.flatMap((lane,row)=>lane.map((n,i)=>({n,x:20+((cols-lane.length)/2+i)*220,y:22+row*144})));
  const wires=points.flatMap(dest=>dest.n.parents.map(p=>{
    const from=points.find(pos=>pos.n.requestId===p)!;
    const x=from.x+100,y=from.y+97,tx=dest.x+100,ty=dest.y,mid=(y+ty)/2;
    return {d:'M'+x+' '+y+'C'+x+' '+mid+' '+tx+' '+mid+' '+tx+' '+ty,x:tx,y:ty};
  }));
  return {points,wires,width:cols*220+20,height:lanes.length*144+2};
}
export function files(patch:string){
  return patch.split(/(?=^diff --git )/m).filter(Boolean).map((text,i)=>({
    name:text.match(/^\+\+\+ b\/(.+)$/m)?.[1]??text.match(/^--- a\/(.+)$/m)?.[1]??'变更 '+(i+1),text
  }));
}

/** Keep the diff headers, hunk fences and no-newline notices in the review.
 * The paired view is a projection only. Approval still binds the complete patch.
 */
export function diffPairs(text:string){
  const out:{before:string;after:string;context:boolean}[]=[];
  let minus:string[]=[],plus:string[]=[];
  function flush(){
    for(let i=0;i<Math.max(plus.length,minus.length);i++)
      out.push({before:minus[i]??'',after:plus[i]??'',context:false});
    minus=[];plus=[];
  }
  let body=false,removed=0,added=0;
  for(const line of text.split('\n')){
    if(line.startsWith('diff --git '))body=false;
    if(line.startsWith('@@'))body=true;
    if(body&&line.startsWith('-')){if(plus.length)flush();minus.push(line);removed++;}
    else if(body&&line.startsWith('+')){plus.push(line);added++;}
    else{flush();out.push({before:line,after:line,context:true});}
  }
  flush();
  return {out,removed,added};
}

/** Siblings share an owner. Only actual child blocks nest under another execution.
 * Untimed plan items give us order, never evidence of a dependency or wall time. */
type Activity={id?:string;kind?:string;name?:string;status?:string;text?:string;agentType?:string;description?:string;
  change?:{path?:string};args?:{command?:string;id?:string;path?:string};command?:string;modelId?:string;startedAt?:string;endedAt?:string;exitCode?:number;
  result?:string;summary?:string;childTurns?:Activity[]};
export type TraceRow={id:string;conversationId:string;project:string;title:string;answer:string;startedAt:string;status:string;branch:string;state:string;parentBranch?:string|null;parent?:string|null;files:string[];count:number;clipped?:boolean};
export function fileKey(project:string,name:unknown){
 if(typeof name!=='string'||!name||!project)return '';
 const win=/^[a-z]:[\\/]/i.test(project);
 const clean=(s:string)=>(win?s.toLowerCase().replaceAll('\\','/'):s).replace(/\/+/g,'/').replace(/\/$/,'');
 const base=clean(project),path=clean(name);
 if(!base||/^[a-z]+:\/\//i.test(name)||path.split('/').includes('..'))return '';
 const rel=path.startsWith('/')||/^[a-z]:/i.test(path)?(path.startsWith(base+'/')?path.slice(base.length+1):''):path;
 return rel.split('/').filter(p=>p&&p!=='.').join('/');
}
function fileOf(item:Activity){
 return item.kind==='tool'&&['edit','write','read'].includes(item.name||'')?item.args?.path:undefined;
}
export function traceRow(t:{id:string;conversationId:string;userText?:string;startedAt?:string;status?:string;undone?:boolean;versionOf?:string;parentTurnId?:string|null;blocks:Activity[]},project:string,branch='',state=''):TraceRow{
 const files=new Set<string>();
 let count=0,answer='';
 function visit(list:Activity[],child=false){
   for(const item of list){
     if(item.kind==='tool')count++;
     if(!child&&item.kind==='text'&&item.text?.trim())answer=item.text.trim().slice(0,220);
     const name=item.kind==='change'?item.change?.path:fileOf(item);
     if(typeof name==='string'&&!['failed','denied','error','killed'].includes(item.status||''))files.add(name);
     if(item.childTurns)visit(item.childTurns,true);
   }
 }
 visit(t.blocks);
 return {id:t.id,conversationId:t.conversationId,project,title:t.userText?.slice(0,150)||'',answer,branch,state,
   startedAt:t.startedAt||'',status:t.undone?'undone':t.status||'',parent:t.versionOf||t.parentTurnId,files:[...files],count};
}
/** Only link to earlier evidence. A shared path is a revisit, not proof of a dependency or a successful fix. */
export function traceLinks(rows:TraceRow[]){
 const previous=new Map<string,number>(),ids=new Map<string,number>();
 return rows.map((row,index)=>{
   const seen=new Map<number,string[]>();
   const parent=row.parent?ids.get(row.parent):undefined;
   const keys=new Set(row.files.map(path=>fileKey(row.project,path)).filter(Boolean));
   for(const path of keys){
     const from=previous.get(path);
     if(from!==undefined) {
       const paths=seen.get(from)??[];paths.push(path);seen.set(from,paths);
     }
     if(row.status!=='undone')previous.set(path,index);
   }
   ids.set(row.id,index);
   if(parent!==undefined&&!seen.has(parent))seen.set(parent,[]);
   return [...seen].sort(([a],[b])=>b-a).map(([from,paths])=>({from,paths,explicit:parent===from}));
 });
}
type TreeOptions={flow?:boolean;expanded?:Set<string>;reveal?:Set<string>;project?:string};
type Branch={group?:boolean;open?:boolean;id:string;title:string;hint:string;status:string;info:string;item:Activity;children:Branch[]};
export function runtimeTree(items:Activity[],steps:Activity[],jobs:Activity[],options:TreeOptions={}){
 // Fold only uninterrupted successes under the same owner. Never hide running or rejected work.
 function fold(nodes:Branch[]):Branch[]{
   const result:Branch[]=[];
   let batch:Branch[]=[];
   function flush(){
     if(batch.length<4){result.push(...batch);batch=[];return;}
     const id='group/'+batch[0]!.id,open=!!options.expanded?.has(id);
     const counts=new Map<string,number>();
     for(const b of batch)counts.set(b.item.name||'工具',(counts.get(b.item.name||'工具')||0)+1);
     const summary=[...counts].map(([name,n])=>name+' × '+n).join(' · ');
     const exposed=open?batch:batch.filter(b=>options.reveal?.has(fileKey(options.project||'',fileOf(b.item))));
     result.push({id,title:(open?'收起 ':'展开 ')+batch.length+' 次工具调用',status:'done',hint:summary,
       item:{kind:'group',name:'工具组',endedAt:batch.at(-1)?.item.endedAt},info:summary,children:[],group:true,open},...exposed);
     batch=[];
   }
   for(const n of nodes){
     if(n.item.kind==='tool'&&!n.children.length&&['done','completed'].includes(n.status)&&n.item.name!=='background_shell')batch.push(n);
     else{flush();result.push(n);}
   }
   flush();return result;
 }

 const groups:{title:string;count:string;nodes:Branch[]}[]=[];
 function add(title:string,nodes:Branch[],count=String(nodes.length)){
   if(nodes.length)groups.push({title,count,nodes});
 }
 function block(item:Activity,key:string,model=''):Branch{
   const role=item.agentType||item.name||'子任务';
   const cmd=item.args?.command||item.command;
   const title=cmd||item.description||fileOf(item)||role;
   const hint=title===role?item.modelId||model:role;
   const info=[cmd||item.description,item.summary||item.result||item.text].filter(Boolean).join('\n');
   return {id:key,title,hint,status:item.status||'',info,item,
    children:fold((item.childTurns??[]).filter(c=>['tool','subagent'].includes(c.kind||'')).map((c,i)=>block(c,key+'/'+(c.id||i),item.modelId||model)))};
 }
 const done=items.filter(i=>i.status==='completed').length;
 add('计划步骤',items.map((item,i)=>({id:'plan/'+i,title:item.text||'步骤',hint:'步骤 '+String(i+1).padStart(2,'0'),
  status:item.status||'pending',info:'',item,children:[]})),done+'/'+items.length);
 const calls=steps.map((s,i)=>block(s,'call/'+(s.id||i)));
 add('子代理',calls.filter(c=>c.item.kind==='subagent'));
 const tools=calls.filter(c=>c.item.kind!=='subagent'&&c.item.name!=='background_shell');
 add('工具执行',fold(tools),String(tools.length));
 const background=calls.filter(c=>c.item.name==='background_shell');
 const processes=jobs.map(job=>{
  const n=block(job,'process/'+job.id);
  n.hint=job.id||'进程';
  n.status=job.status==='running'?'running':job.status==='stopped'?'killed':job.exitCode===0?'done':'failed';
  n.info=[job.command,job.exitCode!=null?'退出码 '+job.exitCode:''].filter(Boolean).join('\n');
  return n;
 });
 // A process belongs to the session, even when its launching turn is no longer on screen.
 add('后台命令',background);
 add('会话进程',processes);
 // Split only at the root. Sibling steps share an owner, never a fabricated sequence.
 // Allocate one row per leaf and place each parent at the centre of its own subtree.
 const nodeW=218,nodeH=76,rootW=256,step=326,pad=44;
 const side=(index:number)=>!options.flow&&groups.length>1&&index===0?-1:1;
 const depth=(n:Branch):number=>1+Math.max(0,...n.children.map(depth));
 const rows=(n:Branch):number=>n.children.length?n.children.reduce((k,c)=>k+rows(c),0):1;
 const lanes=(dir:number)=>groups.filter((_,i)=>side(i)===dir).flatMap(g=>g.nodes);
 const extent=(dir:number)=>Math.max(0,...lanes(dir).map(depth))*step;
 const population=(dir:number)=>lanes(dir).reduce((k,c)=>k+rows(c),0);
 const maxRows=Math.max(1,population(-1),population(1));
 const rootX=pad+extent(-1),width=rootX+rootW+extent(1)+pad,height=2*pad+maxRows*112;
 const rootY=(height-nodeH)/2;
 const visited=[0,0];
 const branches=groups.map((group,i)=>{
   const dir=side(i),slot=dir===1?1:0;
   const pitch=Math.min(186,maxRows*112/population(dir));
   const start=(height-population(dir)*pitch)/2;
   const points:(Branch&{x:number;y:number;parent:string;path:string;port:number})[]=[];
   function visit(n:Branch,parent:string,sx:number,sy:number){
     const cy=start+((visited[slot]??0)+rows(n)*.5)*pitch;
     const port=sx+dir*(step-nodeW);
     const x=dir===1?port:port-nodeW;
     const y=cy-nodeH/2;
     const control=(port-sx)*.55;
     points.push({...n,x,y,parent,port,path:'M'+sx+' '+sy+' C'+(sx+control)+' '+sy+' '+(port-control)+' '+cy+' '+port+' '+cy});
     if(!n.children.length)visited[slot]=(visited[slot]??0)+1;
     for(const child of n.children)visit(child,n.id,port+dir*nodeW,cy);
   }
   for(const n of group.nodes)visit(n,group.title,rootX+(dir===1?rootW:0),height/2);
   return {...group,points};
 });
 return {width,height,rootX,rootY,branches};
}


type RunTree=ReturnType<typeof runtimeTree>;
type LineKind='main'|'branch'|'merge'|'checkout'|'sequence'|'parent'|'revisit';
type Line={kind:LineKind;path:string;from:string;to:string;hint?:string};

/** Keep the project spine, session order and evidence separate. A fork/merge joins
 * checkout rails, never a guessed task or commit. Rows reserve their own detail height. */
export function connectedRuns(rows:TraceRow[],links:ReturnType<typeof traceLinks>,focus:number,active:RunTree,
  previews:Map<string,RunTree>=new Map(),overview=false){
 const lines:Line[]=[],tracks=new Map<string,{first:number;last:number;x:number}>(),prior=new Map<string,number>();
 const multiple=rows.length>1||rows.some(row=>row.branch);
 const line=(kind:LineKind,path:string,from='',to='',hint='')=>lines.push({kind,path,from,to,hint});
 const main=32;
 // Worktrees occupying non-overlapping spans can reuse the same rail.
 rows.forEach((r,i)=>{
   if(!r.branch)return;
   const track=tracks.get(r.branch);
   if(track)track.last=i;
   else tracks.set(r.branch,{first:i,last:i,x:0});
 });
 // Reserve a parent's lane through its children's junctions, even if the
 // parent's most recent turn predates every recorded child. Bound corrupt cycles.
 const ranges=new Map([...tracks].map(([name,t])=>[name,{first:t.first,last:t.last}]));
 for(const track of tracks.values()){
   const visited=new Set<string>();
   let parent=rows[track.first]?.parentBranch;
   while(parent&&!visited.has(parent)){
     visited.add(parent);
     const range=ranges.get(parent);
     if(!range)break;
     range.first=Math.min(range.first,track.first);range.last=Math.max(range.last,track.last);
     parent=rows[tracks.get(parent)!.first]?.parentBranch;
   }
 }
 const ends:number[]=[];
 for(const [name,track] of [...tracks].sort(([a],[b])=>ranges.get(a)!.first-ranges.get(b)!.first)){
   const range=ranges.get(name)!;
   let slot=ends.findIndex(end=>end<range.first);
   if(slot<0)slot=ends.length;
   ends[slot]=range.last;
   track.x=main+24*(slot+1);
 }
 let width=0,cursor=multiple?36:0,detailEnd=cursor;
 const cards=rows.map((row,index)=>{
   const current=index===focus;
   const tree=overview?undefined:current?active:previews.get(row.id);
   const lane=tracks.get(row.branch)?.x??main;
   const x=multiple?main+24*ends.length+54+(row.branch?34:0):active.rootX;
   const span=multiple?Math.max(120,(tree?.height??0)-32):active.height;
   // The summary lane can sit next to a large tree. Only expanded trees
   // compete for the detail lane, so the previous prompts stay in view.
   const cy=multiple?Math.max(cursor+60,tree?detailEnd+span/2:0):span/2,y=cy-38;
   if(tree)detailEnd=cy+span/2;
   const dx=x-(tree?.rootX??0),dy=y-(tree?.rootY??0);
   width=Math.max(width,tree?dx+tree.width:x+304);
   cursor=multiple?cy+60:span;
   return {row,index,current,tree,dx,dy,x,y,cy,lane};
 });
 for(let i=cards.length-2;i>=0;i--){
   const card=cards[i]!;
   if(!card.tree){card.cy=cards[i+1]!.cy-120;card.y=card.cy-38;}
 }
 const first=cards[0],last=cards.at(-1);
 if(multiple&&first&&last){
   line('main','M'+main+' '+(first.cy-48)+' V'+(last.cy+48));
   for(const [name,track] of tracks){
     const start=cards[track.first]!,end=cards[track.last]!,x=track.x;
     const parent=start.row.parentBranch;
     const target=parent===null?undefined:parent?tracks.get(parent)?.x:main;
     if(target!==undefined&&target!==x){
       line('branch',`M${target} ${start.cy-48} Q${x} ${start.cy-48} ${x} ${start.cy-14}`,parent||'',name);
       if(end.row.state==='merged')line('merge',`M${x} ${end.cy+14} Q${x} ${end.cy+48} ${target} ${end.cy+48}`,name,parent||'');
     }
     const range=ranges.get(name)!;
     const top=range.first===track.first?start.cy-14:cards[range.first]!.cy-48;
     const bottom=range.last===track.last?end.cy+14:cards[range.last]!.cy+48;
     line('checkout',`M${x} ${top} V${bottom}`,name,name);
   }
   for(const card of cards){
     const {row,index,lane,x,y,cy}=card;
     line('checkout',`M${lane} ${cy} H${x}`,row.branch,row.id);
     const prev=prior.get(row.conversationId);
     if(prev!==undefined){
       const source=cards[prev]!,sx=source.x+128;
       const path=prev===index-1?`M${sx} ${source.y+76} V${y}`
        :`M${source.x} ${source.cy+16} H${lane+10} V${cy-16} H${x}`;
       line('sequence',path,source.row.id,row.id);
     }
     prior.set(row.conversationId,index);
     for(const link of links[index]??[]){
       const source=cards[link.from];
       if(!source)continue;
       // Limit file arcs to the selected turn and its neighbours. Explicit parents always remain.
       if(!link.explicit&&index!==focus&&link.from!==focus)continue;
       const port=10+(link.from%3)*6;
       const sy=source.cy+26,ty=cy-26;
       line(link.explicit?'parent':'revisit',
        `M${source.x} ${sy} H${port+10} q-10 0 -10 10 V${ty-10} q0 10 10 10 H${x}`,
        source.row.id,row.id,link.paths.join(' · '));
     }
   }
 }
 const selected=cards[focus];
 const dx=selected?.dx??0,dy=selected?.dy??0;
 const branches=overview?[]:active.branches.map(group=>({...group,
   points:group.points.map(p=>({...p,x:p.x+dx,y:p.y+dy}))}));
 return {cards,lines,branches,dx,dy,width:width||active.width,height:first?Math.max(cursor,detailEnd)+(multiple?36:0):active.height,
   rootX:selected?.x??active.rootX,rootY:selected?.y??active.rootY};
}
