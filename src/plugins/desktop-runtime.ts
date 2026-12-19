/** A desktop owns the ledger and publisher. Import either engine only after explicit review and admission. */
import { createHash } from 'node:crypto';
import { existsSync,lstatSync,mkdirSync,readFileSync,realpathSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPluginService,type Execute } from './host-service.ts';
import { singleChannel,type Approval } from './channel.ts';
import type { PublicJob } from './job-coordinator.ts';
import type { endpointGate } from '../chat/host-boundary.ts';
import type { OrchestralPlan } from './orchestral.ts';
import type { ScultaAdapter } from './sculta.ts';

const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const home='E:/agent/codex/tmp/trutina-plugins';
const tools={
  node:['node.exe','b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3'],
  worker:['orchestral-worker.mjs','2bcbfa56cf15bdbee45340e8d493c86e381c9d6f51b21200632c4b0a72bf63b5'],
  bundle:['inline-0.6.0.mjs','91399a9f26c4a565076dbb644e58789e3edc6f2297e3540a924ec2e04a5edd1c'],
  ffmpeg:['ffmpeg.exe','3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec'],
  ffprobe:['ffprobe.exe','f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52'],
};
function directory(path:string){
  mkdirSync(path,{recursive:true});
  if(realpathSync.native(path).toLowerCase()!==resolve(path).toLowerCase())throw Error('invalid_directory');
  return path;
}

/** Operator files never come from a project, the HTTP request, or a worker-controlled directory. */
function approval():Approval|undefined{
  const path=resolve(home,'authority','orchestral.json');
  if(!existsSync(path))return;
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.nlink!==1||stat.size>8192||realpathSync.native(path).toLowerCase()!==path.toLowerCase())return;
  return JSON.parse(readFileSync(path,'utf8'));
}

export function desktopRuntime(runtime:string,gate:ReturnType<typeof endpointGate>,emit:(event:PublicJob)=>void){
  return desktopWithChannel(runtime,gate,emit,singleChannel(approval,()=>gate('plugin')));
}

/** Bind an audited connector once. Neither the renderer nor an executor can supply transport functions. */
export function desktopWithChannel(runtime:string,gate:ReturnType<typeof endpointGate>,emit:(event:PublicJob)=>void,channel:ReturnType<typeof singleChannel>){
  const instance=hash(resolve(runtime).toLowerCase());
  const folder=directory(join(home,'ledger',instance));
  const db=new DatabaseSync(join(folder,'jobs.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000');

  const scenes=new Map<string,ScultaAdapter>();
  const listeners=new Map<string,Execute['progress']>();
  async function run({job,config,key,library,progress,signal,beforeSubmit}:Execute){
    const {restrictedLaunch,programRoot,workRoot}=await import('./restricted-process.ts');
    const id=hash([instance,job.project,job.conversationId,job.profile,job.plugin]);
    const root=directory(join(workRoot,id));
    const tool=(k:keyof typeof tools)=>({path:join(programRoot,tools[k][0]),sha256:tools[k][1]});
    if(job.plugin==='sculta'){
      const {ScultaAdapter,scultaIdentity}=await import('./sculta.ts');
      const sceneId=String(job.input.scene??job.id);
      const slot=hash([id,sceneId]);
      let client=scenes.get(slot);
      if(!client){
        client=new ScultaAdapter({root,projectId:id,sceneId,unit:'mm',
          engine:{node:tool('node'),packageDir:join(programRoot,'sculta-3d'),version:scultaIdentity.version,launch:restrictedLaunch},
          onProgress:(step,j)=>listeners.get(j)?.(step,0,1)});
        scenes.set(slot,client);
      }
      listeners.set(job.id,progress);
      try{
        const last=client.revision?client.read():undefined;
        const result=last?.jobId===job.id?last:await client.eval({sceneId,jobId:job.id,signal,
          script:String(job.input.code),baseRevision:Number(job.input.baseRevision??0)});
        signal.throwIfAborted();
        if(!result.glb||!result.png)throw Error('empty_geometry');
        const glb=library.verified(root,result.glb.path,result.glb.sha256);
        const png=library.verified(root,result.png.path,result.png.sha256);
        progress('verified',1,1);
        return [library.publish(job,'png',png).id,library.publish(job,'glb',glb).id];
      }finally{listeners.delete(job.id);}
    }
    const {runOrchestral,createOrchestralProvider}=await import('./orchestral.ts');
    if(!key||!config.modelId)throw Error('missing_key');
    const remote={job,config,key,beforeSubmit};
    const provider=createOrchestralProvider({modelId:config.modelId,readKey:()=>key,transport:channel.transport(remote),
      authorize:async()=>{channel.authorize(remote);return 'approved';}});
    const plan={...job.input,jobId:job.id,modelId:config.modelId} as OrchestralPlan;
    const result=await runOrchestral(plan,{root,signal,launch:restrictedLaunch,provider,
      tools:{node:tool('node'),worker:tool('worker'),ffmpeg:tool('ffmpeg'),ffprobe:tool('ffprobe'),bundle:tool('bundle')},
      onProgress:p=>progress(p.phase,p.completed,p.total)});
    const video=library.verified(root,result.video.path,result.video.sha256);
    return [library.publish(job,'mp4',video).id];
  }
  const host=createPluginService({db,dir:'F:/harness/library/'+instance,emit,run,gate,offline:gate.offline,trackSubmission:true,...channel});
  const close=async()=>{await host.close();for(const scene of scenes.values())scene.close();db.close();};
  return {...host,close};
}
