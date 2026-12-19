<!-- A watch is created only by explicit confirmation. State belongs to the keyed proposal. -->
<script lang="ts">
  import {message,type Host} from './chat-host.ts';
  let {H,turnId,blockId,prompt,result}:{H:Host;turnId:string;blockId:string;prompt:string;result:string}=$props();
  let pending=$state(false),confirmed=$state(false),status=$state<string>();

  /** A successful creation stays locked even if its scheduling metadata is incomplete. */
  async function confirm(){
    if(pending||confirmed) return;
    pending=true;
    try{
      const job=await H.api.confirmAssistantWatch({turnId,blockId});
      confirmed=true;
      status='已创建 · 在中台查看当前状态';
      if(job.nextRunAt&&job.timeZone){
        const date=new Date(job.nextRunAt);
        if(Number.isFinite(date.valueOf())){
          const time=date.toLocaleString('zh-CN',{timeZone:job.timeZone});
          status='已创建 · 下次运行 '+time+'（'+job.timeZone+'）';
        }
      }
    }catch(error){
      if(!confirmed) status=message(error);
    }finally{pending=false;}
  }
</script>
<section class="blk todo-card">
  <p>{prompt}</p>
  <p role="status">{status??result}</p>
  <button type="button" class="btn sm primary" onclick={confirm} disabled={pending||confirmed}>{confirmed?'已确认':'确认定时关注'}</button>
</section>
