/** Operator-started graphs share the supervisor's leases, worktrees and child receipts.
 * The durable state is a projection. A restart never authorizes another dispatch. */
import { randomUUID } from 'node:crypto';
import { planGraph, type PlanNode } from './supervisor-plan.ts';
import type { ChatStore } from './types.ts';

export type TaskSpec = ReturnType<typeof planGraph>['jobs'][number];
type Phase = 'queued'|'running'|'paused'|'blocked'|'succeeded'|'failed'|'interrupted'|'cancelled';
type Node = TaskSpec & { phase:Phase; attempt:number; runId?:string; result?:string; paused?:boolean; suspended?:boolean };
export type Graph = { id:string; project:string; conversationId:string; revision:number; intent:number; policy:number;
  grant:number; goal:string; nodes:Node[]; history:{intent:number; time:string; reason:string; nodes:Node[]}[] };
type Input = {graphId?:unknown;action?:unknown; revision?:unknown; id?:unknown; nodes?:unknown; goal?:unknown; task?:unknown; version?:unknown};
type Execution = {runId?:string; phase:'succeeded'|'failed'|'interrupted'; result:string};
type Host = {
  store:Pick<ChatStore,'getState'|'setState'>;
  check:(g:Graph)=>void;
  execute:(g:Graph,n:Node,signal:AbortSignal,bind:(id:string)=>void)=>Promise<Execution>;
  notify:(g:Graph)=>void;
};
const conflict=(reason:string)=>Object.assign(new Error(reason),{status:409});
const key=(id:string)=>'supervisor:graph:'+id;
const finished=(n:Node)=>['succeeded','failed','cancelled','interrupted'].includes(n.phase);
const message=(e:unknown)=>(e instanceof Error?e.message:'派发失败').slice(0,400);

// This only removes the extra graph conflict veto. The usual permission
// check still decides whether this command is allowed in this project.
export function graphObservation(tool:string,command:unknown){
  if(typeof command!=='string'||command.length>512||/[\x60$;&|<>\r\n]/.test(command))return false;
  const line=command.trim();
  // Closed argument grammar. A query cannot add a new verb, option, provider or redirection.
  const file=String.raw`(?:\.\/)?[\p{L}\p{N}_][\p{L}\p{N}_./-]{0,220}`;
  if(line.includes('..'))return false;
  if(tool==='powershell'){
    const literal=String.raw`(?:${file}|'[\p{L}\p{N}_.][\p{L}\p{N}_. /-]{0,220}')`;
    if(new RegExp(`^Get-Content (?:-LiteralPath )?${literal} -(?:TotalCount|Tail) [1-9][0-9]{0,3}$`,'iu').test(line) ||
       new RegExp(`^(?:Get-FileHash|Get-ChildItem|Test-Path) -LiteralPath ${literal}(?: -File)?$`,'iu').test(line) ||
       new RegExp(`^Select-String -SimpleMatch -Pattern '[\\p{L}\\p{N}_ .-]+' -LiteralPath ${literal}$`,'iu').test(line))return true;
    return /^(?:Get-Location|Get-ChildItem|(?:Get-Content|Get-Item|Get-ChildItem|Test-Path) (?:-LiteralPath )?(?:[.\w][\w./-]*|'[.\w][\w./ -]*'))$/i.test(line)
      &&!line.includes('..');
  }
  if(tool==='bash'&&new RegExp(`^(?:(?:head|tail) -n [1-9][0-9]{0,3} |(?:ls -la|wc -l|stat) -- |(?:rg --no-config -F|grep -F) -- [\\p{L}\\p{N}_-]+ )${file}$`,'u').test(line))return true;
  return tool==='bash'&&/^(?:pwd|ls(?: -(?:a|l|la|al))?|(?:cat|head|tail|wc -l) (?:-- )?[.\w][\w./-]*)$/.test(line)&&!line.includes('..');
}

export function graphDraft(project:string,input:Input){
  if(typeof input.goal!=='string'||!input.goal.trim()||input.goal.length>2400||!Array.isArray(input.nodes))
    throw conflict('需要任务目标与节点');
  for(const n of input.nodes){
    if(!n||typeof n!=='object'||typeof n.requestId!=='string'||typeof n.task!=='string'||n.task.length>2400||
      typeof n.acceptance!=='string'||n.acceptance.length>600||
      (n.verify!==undefined&&typeof n.verify!=='string')||
      [n.after,n.allowedPaths].some(v=>v!==undefined&&(!Array.isArray(v)||v.length>16||v.some(x=>typeof x!=='string'||x.length>256))))
      throw conflict('请核对任务、验收条件与路径');
  }
  const {jobs}=planGraph(project,input.nodes as PlanNode[]);
  if(jobs.some(n=>n.role==='writer'&&!jobs.some(v=>v.verify===n.requestId)))throw conflict('写者需要独立核验节点');
  return {goal:input.goal.trim(),nodes:jobs.map((job):Node=>({...job,phase:'queued',attempt:1}))};
}

export function taskGraphs(host:Host){
  const live=new Map<string,Graph>();
  const active=new Map<Node,{abort:AbortController;job:Promise<void>}>();
  let closing=false;
  function save(g:Graph){
    g.revision++;
    host.store.setState(key(g.conversationId),g);
    host.notify(g);
  }
  function read(id:string){
    let g=live.get(id);
    if(!g){
      g=host.store.getState<Graph>(key(id))??undefined;
      if(!g)return;
      // Only the original host owns in-flight IO. Never re-charge an ambiguous call.
      let changed=false;
      for(const n of g.nodes){
        if(n.phase==='running'){
          changed=true;n.phase='interrupted';delete n.paused;
          n.result='宿主已重启，运行结果未知。请先核对账本和差异，不会自动重试。';
        }
        if(n.phase==='queued'){
          changed=true;n.phase='paused';n.suspended=true;
          n.result='宿主已重启 · 此节点尚未派发';
        }
      }
      // Fence stale commands using the durable revision. Do not notify during a read:
      // a subscriber may synchronously request the graph again.
      if(changed){g.revision++;host.store.setState(key(id),g);}
    }
    return g;
  }
  function record(g:Graph,reason:string,nodes:Node[]){
    if(g.history.length>=40)throw conflict('已达到本图修订上限，请归档后新建');
    g.history.push({intent:g.intent,time:new Date().toISOString(),reason,nodes:structuredClone(nodes)});
  }
  function dispatch(g:Graph,node:Node){
    node.phase='running';
    const abort=new AbortController();
    const job=Promise.resolve().then(async()=>{
      let outcome:Execution;
      try{
        host.check(g);
        if(abort.signal.aborted)throw conflict('已暂停');
        outcome=await host.execute(g,node,abort.signal,id=>{node.runId=id;save(g);});
      }catch(e){outcome={phase:node.runId?'interrupted':'failed',result:message(e)};}
      active.delete(node);
      if(outcome.runId)node.runId=outcome.runId;
      node.result=outcome.result.slice(0,1800);
      node.phase=outcome.phase;
      if(node.paused&&node.phase==='failed')node.phase='paused';
      delete node.paused;
      pump(g);
    });
    active.set(node,{abort,job});
    void job.catch(()=>{active.delete(node);live.delete(g.conversationId);});
  }
  function pump(g:Graph){
    // Re-evaluate dependants at each completion; an unrelated slow sibling is never a barrier.
    const parent=(id:string)=>g.nodes.find(n=>n.requestId===id)!;
    for(let i=0;i<g.nodes.length;i++)for(const n of g.nodes){
      if(n.phase==='queued'&&n.parents.some(p=>['interrupted','failed','blocked','cancelled'].includes(parent(p).phase)))n.phase='blocked';
    }
    let slots=3-g.nodes.filter(n=>active.has(n)).length;
    for(const n of g.nodes){
      if(closing||slots===0)break;
      if(n.phase==='queued'&&n.parents.every(id=>parent(id).phase==='succeeded')){dispatch(g,n);slots--;}
    }
    save(g);
    if(!g.nodes.some(n=>active.has(n)))live.delete(g.conversationId);
  }
  function start(g:Graph){
    if(closing||live.has(g.conversationId))throw conflict('已有任务正在执行');
    const prev=read(g.conversationId);
    if(prev?.nodes.some(n=>!finished(n)&&n.phase!=='blocked'))throw conflict('请先停止旧任务图');
    host.check(g);
    // Keep only one previous graph projection. The authoritative supervisor ledger retains all attempts.
    if(prev)host.store.setState('supervisor:archive:'+g.conversationId,prev);
    live.set(g.conversationId,g);
    pump(g);
    return structuredClone(g);
  }
  function change(id:string,input:Input){
    const g=read(id);
    if(closing||!g||input.graphId!==g.id||input.revision!==g.revision)throw conflict('任务图已变化，请刷新后再操作');
    const n=g.nodes.find(n=>n.requestId===input.id);
    if(!n)throw conflict('节点不存在');
    const affected=new Set([n]);
    for(let i=0;i<g.nodes.length;i++)for(const row of g.nodes)
      if(row.parents.some(p=>[...affected].some(a=>a.requestId===p)))affected.add(row);
    const group=[...affected];
    const op=input.action;
    if(op==='pause'){
      if(n.phase==='running'){n.paused=true;active.get(n)?.abort.abort();}
      else if(n.phase==='queued')n.phase='paused';
      else throw conflict('仅能暂停就绪或运行中的节点');
    }else if(op==='cancel'){
      if(group.some(x=>active.has(x)))throw conflict('请先暂停相关运行');
      record(g,'取消 '+n.requestId,group);
      for(const row of group)row.phase='cancelled';
    }else{
      host.check(g);
      if(op==='extend'){
        if(g.nodes.length>=8||typeof input.task!=='string'||!input.task.trim()||input.task.length>2400||n.phase!=='succeeded')
          throw conflict('只能在已完成节点后追加只读任务，整图最多八项');
        record(g,'追加到 '+n.requestId,[n]);
        g.intent++;
        g.nodes.push({requestId:'next_'+randomUUID().slice(0,8),role:'explorer',task:input.task.trim(),acceptance:'提交可复查的文件与证据。',
          tokenLimit:8000,parents:[n.requestId],allowedPaths:[],verify:undefined,phase:'queued',attempt:1});
        live.set(id,g);pump(g);
        return structuredClone(g);
      }
      if(group.some(x=>active.has(x)))throw conflict('请先暂停受影响的运行');
      if(group.some(x=>x.phase==='interrupted'))throw conflict('存在未确认请求，请先核对账本');
      if(op==='resume'&&n.phase==='paused'||op==='retry'&&n.phase==='failed'){
        record(g,op==='resume'?'继续 '+n.requestId:'重试 '+n.requestId,group);
        n.phase='queued';n.attempt++;delete n.runId;delete n.result;delete n.suspended;
        // Resume the unstarted dependants only. Explicitly paused and ambiguous
        // tasks always retain their own operator decision.
        for(const row of group)if(row.phase==='paused'&&row.suspended&&!row.runId){
          row.phase='queued';delete row.suspended;delete row.result;
        }
        for(const row of group)if(row.phase==='blocked')row.phase='queued';
      }else if(op==='revise'||op==='restore'){
        const prior=op==='restore'&&typeof input.version==='number'?g.history[input.version]?.nodes.find(x=>x.requestId===n.requestId):null;
        const task=op==='restore'?prior?.task:input.task;
        if(typeof task!=='string'||!task.trim()||task.length>2400)throw conflict('请提供有效的修订目标');
        record(g,(prior?'回溯 ':'修订 ')+n.requestId,group);
        g.intent++;
        n.task=task.trim();
        for(const row of group){
          row.phase='queued';row.attempt++;delete row.runId;delete row.result;delete row.suspended;
        }
      }else throw conflict('当前节点不支持此操作');
    }
    live.set(id,g);
    pump(g);
    return structuredClone(g);
  }
  return {
    read:(id:string)=>structuredClone(read(id)),start,change,
    writers:()=>[...active.keys()].filter(n=>n.role==='writer').map(n=>({node:n,graph:[...live.values()].find(g=>g.nodes.includes(n))!})),
    async close(){
      closing=true;
      const pending=[...active.values()];
      // Persist suspension before asking children to stop. A crash before their
      // receipts arrive must still look interrupted on the next host.
      try{
        for(const g of live.values()){
          for(const n of g.nodes){
            if(n.phase==='queued'){
              n.suspended=true;n.phase='paused';n.result='宿主已关闭 · 等待继续';
            }else if(n.phase==='running')n.paused=true;
          }
          save(g);
        }
      }finally{
        for(const {abort} of pending)abort.abort();
        await Promise.allSettled(pending.map(x=>x.job));
      }
    }
  };
}
