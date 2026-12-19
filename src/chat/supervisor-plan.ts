/** A bounded dependency graph over existing supervisor requests. No extra worker, lease or model path. */
import { createHash } from 'node:crypto';
import { supervisorPaths } from './supervisor-scope.ts';
import type { SupervisorOperations, SupervisorSpawnInput } from './supervisor-tools.ts';
import type { ConversationContext } from './types.ts';

export type PlanNode = Omit<SupervisorSpawnInput,'verifyRunId'|'tier'> & { after?: string[]; verify?: string };
type Receipt = { id:string; runId?:string; replayed?:boolean;
  state:'waiting'|'running'|'succeeded'|'blocked'|'failed'|'refused'|'cancelled' };

export function planGraph(project:string,nodes:PlanNode[]) {
  if (!Array.isArray(nodes) || nodes.length<2 || nodes.length>8) throw Error('任务图需要 2 至 8 个节点');
  const byId = new Map(nodes.map(n=>[n.requestId,n]));
  const claims:string[]=[];
  const jobs=nodes.map(node=>{
    const {requestId,role,task,acceptance,tokenLimit,verify}=node;
    if (!/^[a-z0-9_-]{1,32}$/iu.test(requestId) || byId.size!==nodes.length || !task.trim() || !acceptance.trim()
      || !['explorer','writer','verifier'].includes(role) || !Number.isSafeInteger(tokenLimit) || tokenLimit<1 || tokenLimit>2_000_000)
      throw Error('任务图节点无效或重复');
    if (role==='verifier' ? !verify || byId.get(verify)?.role!=='writer' : verify!==undefined)
      throw Error('核验者必须指向图内写者');
    const paths=supervisorPaths(project,node.allowedPaths??[]);
    if ((role==='writer')!==Boolean(paths.length)) throw Error('只有写者可声明归属，且不能为空');
    for(const path of paths) {
      const key=path.toLowerCase()+'/';
      if (claims.some(other=>other.startsWith(key)||key.startsWith(other))) throw Error('写域重叠，需合并为同一写者');
      claims.push(key);
    }
    const parents=[...new Set([...(node.after??[]),...(verify?[verify]:[])])].sort();
    if (parents.some(id=>!byId.has(id))) throw Error('任务图缺少依赖');
    return {requestId,role,task,acceptance,tokenLimit,verify,allowedPaths:paths,parents};
  });
  const depth = new Map<string,number>();
  for(let pass=0;pass<jobs.length;pass++) for(const job of jobs) {
    if (job.parents.every(id=>depth.has(id)))
      depth.set(job.requestId,1+Math.max(0,...job.parents.map(id=>depth.get(id)!)));
  }
  if (depth.size!==jobs.length) throw Error('任务图存在循环依赖');
  return {jobs,depth};
}

/** Dependencies are completion barriers. Only the verifier receives its writer's sealed diff.
 * Repeating an unchanged plan reuses host receipts. Never concatenate untrusted child text into a task. */
export async function runSupervisorPlan(ctx:ConversationContext,ops:SupervisorOperations,nodes:PlanNode[],signal?:AbortSignal) {
  const turn=ctx.turnId();
  const active=()=>!!turn && ctx.turnId()===turn && ctx.access()==='edit' && !signal?.aborted;
  if (!active()) throw Error('需要当前可编辑父轮');
  const {jobs,depth}=planGraph(ctx.conversation.project,nodes);
  const digest=createHash('sha256').update(JSON.stringify([...jobs].sort((a,b)=>a.requestId<b.requestId?-1:1))).digest('hex');
  const receipts=new Map<string,Receipt>(jobs.map(({requestId:id})=>[id,{id,state:'waiting'}]));
  const until=Date.now()+15_000;
  for(let wave=1;wave<=Math.max(...depth.values());wave++){
    const ready=jobs.filter(j=>depth.get(j.requestId)===wave);
    // The host additionally enforces the root's remaining seats, grants and cost ceiling.
    for(let i=0;i<ready.length;i+=3) {
      await Promise.all(ready.slice(i,i+3).map(async job=>{
        const receipt=receipts.get(job.requestId)!;
        const parents=job.parents.map(id=>receipts.get(id)!);
        if (!active()) {receipt.state='cancelled';return;}
        if (parents.some(r=>!['succeeded','running','waiting'].includes(r.state))) {receipt.state='blocked';return;}
        if (parents.some(r=>r.state!=='succeeded') || Date.now()>=until) return;
        const {role,task,acceptance,tokenLimit,allowedPaths}=job;
        try {
          const child=await ops.spawn(ctx,{role,task,acceptance,tokenLimit,allowedPaths,tier:'default',
            requestId:'plan:'+digest.slice(0,32)+':'+job.requestId,
            ...(job.verify?{verifyRunId:receipts.get(job.verify)!.runId!}:{})}) as {runId:string;replayed:boolean};
          receipt.runId=child.runId;
          receipt.replayed=child.replayed;
          const result=await ops.wait(ctx,child.runId,Math.max(0,until-Date.now()),signal) as
            {runId:string;status:string;settlement?:{outcome:string}};
          if(result.runId!==child.runId)throw Error('回执身份不符');
          receipt.state=result.status==='settled'&&result.settlement?.outcome==='succeeded'?'succeeded':
            ['running','allocated'].includes(result.status)?'running':'failed';
        } catch {receipt.state='refused';}
      }));
    }
  }
  const rows=[...receipts.values()];
  return {digest,receipts:rows,settled:rows.every(r=>r.state==='succeeded')};
}
