<!-- Session-bound local grants. Closing a card destroys its preview and invalidates all outstanding reads. -->
<script lang="ts">
  import {onMount} from 'svelte';
  import {failure,type PluginHost,type Run} from './plugin-catalog.ts';
  let {H,id,run,busy}:{H:PluginHost;id:string;run:Run;busy:boolean}=$props();
  let revision=$state(''),ready=$state(false),text=$state(''),jpeg=$state('');
  let ticket=0,conversation='';
  const owner=()=>H.current()?.id??'';
  /** Both the selected conversation and the mounted card must match a result. */
  function current(stamp:number){return stamp===ticket&&conversation===owner();}
  /** Always re-read the revision after granting or revoking access, before another command can run. */
  async function status(message=''){
    const stamp=++ticket;
    conversation=owner();ready=false;text=message;jpeg='';revision='';
    try{
      const result=await H.api.plugin('panel-status',{id,conversation});
      if(!current(stamp))return;
      revision=result.revision??'';ready=true;
    }catch(e){if(current(stamp))text=failure(e);}
  }
  onMount(()=>{
    const refresh=()=>void status();
    refresh();
    window.addEventListener('harness:current-conversation',refresh);
    return ()=>{ticket++;window.removeEventListener('harness:current-conversation',refresh);};
  });
  /** Never carry a revision, an image or an error from a previous session into the next one. */
  function perform(action:'sample'|'pick'|'desktop'|'tools'|'preview'|'screenshot'|'revoke'){
    return run(async active=>{
      if(!ready||!current(ticket))return;
      const stamp=ticket,body={id,conversation,revision};
      const valid=()=>active()&&current(stamp);
      jpeg='';text='';
      try{
        if(action==='sample'||action==='pick'||action==='desktop'){
          await H.api.plugin('panel-grant',{id,conversation,mode:action,minutes:5});
          if(valid())await status('已授权 5 分钟');
        }else if(action==='revoke'){
          await H.api.plugin('panel-revoke',body);
          if(valid())await status('已撤销');
        }else if(action==='tools'){
          const reply=await H.api.plugin('panel-tools',body);
          if(valid())text=reply.tools.map(t=>t.name).join('、')||'未发现工具';
        }else if(action==='preview'){
          const reply=await H.api.plugin('panel-preview',body);
          if(valid())text=reply.text;
        }else{
          const reply=await H.api.plugin('panel-screenshot',body);
          if(valid())jpeg=reply.jpeg;
        }
      }catch(e){if(valid())text=failure(e);}
    });
  }
</script>
<div class="market-actions">
  {#if ready}
    {#if !revision}
      {#if id==='browser'}
        <button type="button" class="btn" disabled={busy} onclick={()=>perform('sample')}>授权本地样页 5 分钟</button>
        <button type="button" class="btn" disabled={busy} onclick={()=>perform('pick')}>选择本地 HTML 授权</button>
      {:else}
        <button type="button" class="btn" disabled={busy} onclick={()=>perform('desktop')}>打开窗口授权面板</button>
      {/if}
    {:else}
      <button type="button" class="btn" disabled={busy} onclick={()=>perform('tools')}>发现授权工具</button>
      {#if id==='browser'}
        <button type="button" class="btn" disabled={busy} onclick={()=>perform('preview')}>读取授权页面</button>
        <button type="button" class="btn" disabled={busy} onclick={()=>perform('screenshot')}>查看授权页面截图</button>
      {/if}
      <button type="button" class="btn" disabled={busy} onclick={()=>perform('revoke')}>撤销本次授权</button>
    {/if}
  {:else if text}
    <button type="button" class="btn" disabled={busy} onclick={()=>status()}>重新读取授权</button>
  {/if}
</div>
<div class="market-feedback" role="status">{#if jpeg}<img src={'data:image/jpeg;base64,'+jpeg} alt="授权页面截图"/>{:else}{text}{/if}</div>
