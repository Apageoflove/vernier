/** Lazy authenticated desktop plugin boundary. No engine, WASM, FFmpeg, key or database read at startup. */
import type { ChatStore,ChatExtension,EventBus,KernelPayloads } from './types.ts';
import type { ChatHttpHelpers } from './http.ts';
import type { ServerResponse } from 'node:http';
import type { endpointGate } from './host-boundary.ts';
import type { PublicJob } from '../plugins/job-coordinator.ts';
import { Type } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs";

export function isolatedDesktop(runtime:string,store:ChatStore,bus:EventBus,gate:ReturnType<typeof endpointGate>){
  const updates=new Map<string,KernelPayloads['plugin_job']>();
  const emit=(j:PublicJob)=>{
    const {id,plugin,state,phase,revision,completed,total,cost,spent}=j;
    const payload={id,plugin,state,phase,revision,completed,total,cost,spent};
    updates.set(j.conversationId,payload);
    bus.emit({type:'plugin_job',conversationId:j.conversationId,payload});
  };
  const init=()=>import('../plugins/desktop-runtime.ts').then(m=>m.desktopRuntime(runtime,gate,emit));
  let service:ReturnType<typeof init>|undefined;
  const open=()=>service??=init().catch(e=>{service=undefined;throw e;});
  const scope=(id:string)=>{
    const c=store.getConversation(id);
    return c&&!c.archived&&c.origin==='user'?{project:c.project,conversationId:id}:null;
  };
  const extension:ChatExtension={
    name:'isolated',
    tools:ctx=>{
      const s=scope(ctx.conversation.id);
      if(!s||ctx.access()!=='edit'||!store.getState('isolated-enabled:'+s.project))return [];
      return [{
        name:'plugin_propose',label:'提交插件方案',description:'仅提交待审核方案，不授权、不执行。geometry 的 input 含 code、scene、baseRevision，视频含 shots 数组。必须使用已启用的配置名称。',
        parameters:Type.Object({profile:Type.String(),input:Type.Record(Type.String(),Type.Unknown())},{additionalProperties:false}),
        async execute(callId,args){
          const owner=scope(s.conversationId);
          if(!owner||owner.project!==s.project||!ctx.turnId()||ctx.access()!=='edit')throw Error('对话权限已撤回');
          const q=(await open()).queue;
          const typed=args as {profile:string;input:Record<string,unknown>};
          const job=q.propose(owner,{requestId:callId.replace(/[^\w-]/g,'_').slice(0,96),profile:typed.profile,input:typed.input});
          return {content:[{type:'text',text:'请在作品库审核 '+job.id+'，预估上限 '+job.cost+' 微美元'}],details:{id:job.id}};
        },
      }];
    }
  };
  async function handle(path:string,method:string,h:ChatHttpHelpers,res:ServerResponse){
    const match=/^\/api\/chat\/(?:isolated\/(state|configure|remove|propose|approve|cancel|reconcile|library)|(library))$/.exec(path);
    if(!match)return false;
    if(method!=='POST')return h.fail(405,'仅允许已认证的本地提交');
    const b=await h.readJson(128*1024),s=typeof b.conversationId==='string'&&scope(b.conversationId);
    if(!s)return h.fail(403,'请选择活动的 Coding 会话');
    const action=match[1]??match[2];
    try{
      const svc=await open();
      if(scope(s.conversationId)?.project!==s.project)return h.fail(403,'会话已变更');
      if(action==='library'){
        const item=svc.read(s,String(b.id));
        h.securityHeaders();
        res.setHeader('Content-Type',item.mime);
        res.setHeader('Content-Length',item.data.length);
        res.setHeader('Cache-Control','no-store');
        res.setHeader('Content-Disposition','attachment; filename="'+item.entry.id+'.'+item.entry.format+'"');
        res.end(item.data);
      }else{
        const result=await svc.action(s,action,b);
        if(action==='configure'||action==='remove')store.setState('isolated-enabled:'+s.project,svc.queue.profiles(s).some(p=>p.enabled));
        await h.send(result);
      }
      return true;
    }catch(err){
      const status=(err as {status?:number})?.status;
      if(action==='library'||status===404)return h.fail(404,'无法核验该作品');
      if(status===409)return h.fail(409,(err as Error).message);
      return h.fail(400,'任务未执行，请核对离线开关、通道批复和本地组件');
    }
  }
  return {handle,extension,loaded:()=>!!service,latest:(id:string)=>updates.get(id),
    async close(){if(service)await (await service).close();}};
}
