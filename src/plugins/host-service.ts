/** Host-only job lifecycle. Workers cannot publish files, authorize prices or modify the queue. */
import type { DatabaseSync } from 'node:sqlite';
import { createJobCoordinator,type Job,type Scope,type PublicJob,type Config,type Proposal } from './job-coordinator.ts';
import { createLibrary } from './library.ts';

export type Execute={job:Job;config:Config;library:ReturnType<typeof createLibrary>;signal:AbortSignal;key?:string;beforeSubmit:()=>void;
  progress:(phase:string,completed:number,total:number)=>void};
export type Remote={job:Job;config:Config;key:string;beforeSubmit?:()=>void};
interface Host {
  db:DatabaseSync; dir:string; emit:(j:PublicJob)=>void;gate:(lane:'plugin')=>void;offline:boolean;trackSubmission?:boolean;
  authorize?:(remote:Remote)=>void; settle?:(remote:Remote)=>Promise<number>;
  run:(input:Execute)=>Promise<string[]>;
}
const refuse=(message:string):never=>{throw Object.assign(Error(message),{status:409});};

/** Created by the authenticated handler, never during a disabled desktop launch. */
export function createPluginService(host:Host){
  const queue=createJobCoordinator(host.db,host.emit);
  const library=createLibrary(host.db,host.dir);
  const running=new Map<string,{abort:AbortController;task:Promise<void>}>();
  let closing=false;
  function read(scope:Scope,id:string){
    const item=library.read(scope,id),job=queue.get(scope,item.entry.jobId);
    if(job.state!=='succeeded'||!job.artifacts.includes(id)) return refuse('作品尚未完成');
    return item;
  }
  function authorize(job:Job,config:Config,key:unknown):Remote{
    host.gate('plugin');
    if(!host.authorize||typeof key!=='string'||!key.trim()||key.length>4096||/[\r\n]/.test(key)) return refuse('缺少受信通道或临时密钥');
    const remote={job,config,key};
    host.authorize(remote);
    return remote;
  }
  function start(job:Job,config:Config,key?:string){
    const abort=new AbortController();
    const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(180000)]);
    const progress=(phase:string,n:number,total:number)=>{if(!signal.aborted)queue.progress(job,job.id,phase,n,total);};
    const beforeSubmit=()=>{signal.throwIfAborted();queue.submitting(job,job.id);};
    const task=Promise.resolve().then(async()=>{
      let verified:string[]=[];
      try{
        signal.throwIfAborted();
        const ids=await host.run({job,config,library,signal,key,progress,beforeSubmit});
        if(!ids.length||ids.some(id=>library.read(job,id).entry.jobId!==job.id)) throw Error('invalid_publication');
        verified=ids;
        // Successful rendering is not proof of the actual invoice. Keep media private until settlement.
        let spent=job.cost;
        if(job.plugin==='orchestral'){
          if(!host.settle)throw Error('invoice_missing');
          spent=await host.settle(authorize(queue.get(job,job.id),config,key));
        }
        queue.finish(job,job.id,signal.aborted?'cancelled':'succeeded',spent,signal.aborted?[]:ids);
      }catch{
        // A lost response or partial paid render must retain its full hold across restarts.
        if(job.plugin==='orchestral'&&queue.get(job,job.id).submitted!==false)
          queue.finish(job,job.id,'reconciliation_required',null,signal.aborted?[]:verified);
        else queue.finish(job,job.id,signal.aborted?'cancelled':'failed',0,[]);
      }
    }).finally(()=>running.delete(job.id));
    running.set(job.id,{task,abort});
  }
  async function action(s:Scope,action:string,b:Record<string,unknown>){
    if(closing) return refuse('服务关闭中');
    const revision=b.revision as number,id=String(b.id??'');
    if(action==='state'){
      const jobs=queue.list(s);
      const ids=new Set(jobs.filter(j=>j.state==='succeeded').flatMap(j=>j.artifacts));
      return {profiles:queue.profiles(s),jobs:jobs.map(({project,requestId,...j})=>j),offline:host.offline,
        artifacts:library.list(s).filter(a=>ids.has(a.id))};
    }
    if(action==='configure') return queue.configure(s,b.config as Config,revision);
    if(action==='remove') return queue.remove(s,id,revision);
    if(action==='propose') return queue.propose(s,b.proposal as Proposal);
    if(action==='cancel'){
      const changed=queue.cancel(s,id,revision);
      running.get(id)?.abort.abort();
      return changed;
    }
    const previous=queue.get(s,id);
    const config=queue.profiles(s).find(c=>c.id===previous.profile);
    if(!config?.enabled||previous.profileRevision!==config.revision||revision!==previous.revision) return refuse('任务或配置已更新，请刷新');
    if(action==='reconcile'&&previous.state==='reconciliation_required'&&host.settle){
      const receipt=await host.settle(authorize(previous,config,b.key));
      return queue.reconcile(s,id,revision,receipt);
    }
    if(action!=='approve'||running.has(id)||running.size>=3) return refuse('操作不可用或任务繁忙');
    const auth=config.plugin==='orchestral'?authorize(previous,config,b.key):undefined;
    const job=queue.approve(s,id,revision,b.amount as number,config.plugin==='orchestral'&&host.trackSubmission===true);
    start(job,config,auth?.key);
    return job;
  }
  async function drain(){await Promise.all([...running.values()].map(v=>v.task));}
  async function close(){closing=true;for(const item of running.values())item.abort.abort();await drain();}
  return {queue,action,read,drain,close};
}
