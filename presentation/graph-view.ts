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
  args?:{command?:string;id?:string};command?:string;modelId?:string;startedAt?:string;endedAt?:string;exitCode?:number;
  result?:string;summary?:string;childTurns?:Activity[]};
type Branch={id:string;title:string;hint:string;status:string;info:string;item:Activity;children:Branch[]};
export function runtimeTree(items:Activity[],steps:Activity[],jobs:Activity[]){
 const groups:{title:string;count:string;nodes:Branch[]}[]=[];
 function add(title:string,nodes:Branch[],count=String(nodes.length)){
   if(nodes.length)groups.push({title,count,nodes});
 }
 function block(item:Activity,key:string,model=''):Branch{
   const role=item.agentType||item.name||'子任务';
   const cmd=item.args?.command||item.command;
   const title=cmd||item.description||role;
   const hint=title===role?item.modelId||model:role;
   const info=[cmd||item.description,item.summary||item.result||item.text].filter(Boolean).join('\n');
   return {id:key,title,hint,status:item.status||'',info,item,
    children:(item.childTurns??[]).filter(c=>['tool','subagent'].includes(c.kind||'')).map((c,i)=>block(c,key+'/'+(c.id||i),item.modelId||model))};
 }
 const done=items.filter(i=>i.status==='completed').length;
 add('计划步骤',items.map((item,i)=>({id:'plan/'+i,title:item.text||'步骤',hint:'步骤 '+String(i+1).padStart(2,'0'),
  status:item.status||'pending',info:'',item,children:[]})),done+'/'+items.length);
 const calls=steps.map((s,i)=>block(s,'call/'+(s.id||i)));
 add('子代理',calls.filter(c=>c.item.kind==='subagent'));
 add('工具执行',calls.filter(c=>c.item.kind!=='subagent'&&c.item.name!=='background_shell'));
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
 const side=(index:number)=>groups.length>1&&index===0?-1:1;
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
