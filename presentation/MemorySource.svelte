<!-- Look up only the event authorized for this receipt and the still-active conversation. -->
<script lang="ts">
  import type {SourceHost} from './session-receipts.ts';
  let {H,id,ref,label='定位出处事件',current}:{
    H:SourceHost;id:string;ref?:string|null;label?:string;current:()=>boolean
  }=$props();
  const denied='无法定位：没有可查看的出处事件。';
  let status=$state(''),busy=$state(false);
  /** Never fetch a replay as a fallback for an inaccessible source. */
  async function locate(){
    if(!ref||busy||!current())return;
    const token=ref;
    busy=true;status='正在查找事件…';
    try{
      const row=await H.api.memorySource(id,token);
      if(current()&&token===ref)status='#'+row.seq+' · '+row.type+' · '+row.ts;
    }catch{if(current()&&token===ref)status=denied;}
    finally{busy=false;}
  }
</script>
{#if ref}
  <button type="button" class="btn" disabled={busy} onclick={locate}>{label}</button>
  <div role="status">{status}</div>
{:else}<p>{denied}</p>{/if}
