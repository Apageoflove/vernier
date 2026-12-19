<!-- The receipt is immutable. Changes affect only subsequent turns of the original conversation. -->
<script lang="ts">
  import MemorySource from './MemorySource.svelte';
  import {receipt,type MemoryHost} from './session-receipts.ts';
  let {H}:{H:MemoryHost}=$props();
  let dialog:HTMLDialogElement,id=$state(''),history=$state(false),turn=$state<string>();
  let result=$state.raw<Awaited<ReturnType<typeof receipt>>>(),revision=0;
  let busy=$state(false),failure=$state(''),feedback=$state('');
  const memory=$derived(result?.memory),record=$derived(result?.history);
  const retrieval=$derived(memory?.retrieval),snapshot=$derived(memory?.lastInjection);
  const unavailable='创建会话后可查看实发注入记录和调整会话开关。';
  /** Invalidate all late responses, even on a reopen of the same turn. */
  function close(){revision++;result=undefined;if(dialog.open)dialog.close();}
  function current(){return dialog.open&&id===H.state.currentId;}
  function bytes(n?:number){return n!==undefined&&Number.isSafeInteger(n)&&n>=0?n+' 字节':'未记录';}
  /** Keep older controls readable when their key is no longer registered. */
  function name(key:string){
    return record?.controls.find(x=>x.key===key)?.label??(key.startsWith('memory:')?'记忆条目 '+key.slice(7,15):key);
  }
  /** Never display an earlier read when a switch has triggered a refresh. */
  async function load(){
    const version=++revision;
    result=undefined;busy=false;failure='';feedback='';
    if(!id)return;
    try{
      const reply=await receipt(H,id,history,turn);
      if(version===revision&&current())result=reply;
    }catch(e){if(version===revision&&current())failure=e instanceof Error?e.message:'读取失败';}
  }
  /** A late toggle must never refresh the dialog for a different conversation. */
  async function toggle(input:HTMLInputElement,key?:string){
    const requested=input.checked,version=revision;
    input.checked=!requested;
    if(!current()||busy)return;
    busy=true;
    try{
      if(key)await H.api.setInjection(id,key,requested);
      else await H.api.conversationMemory(id,'PATCH',{enabled:requested});
      if(current()&&version===revision)await load();
    }catch(e){
      if(!current()||version!==revision)return;
      const error=e as {message:string;status?:number};
      feedback=error.message+(error.status?'（HTTP '+error.status+'）':'');busy=false;
    }
  }
  /** Retarget the existing native dialog instead of stacking modals. */
  function show(isHistory:boolean,turnId?:string){
    id=H.state.currentId??'';history=isHistory;turn=turnId;
    if(!dialog.open)dialog.showModal();
    void load();
  }
  export function open(){show(false);}
  export function openInjections(turnId?:string){show(true,turnId);}
  export function onConversationChange(next:string|null){if(dialog.open&&id!==next)close();}
</script>
{#snippet control(label:string,enabled:boolean,key?:string)}
  <label><input type="checkbox" checked={enabled} disabled={busy} onchange={e=>toggle(e.currentTarget,key)}/> {label}</label>
{/snippet}
<dialog class="modal" aria-label={history?'会话注入':'当前会话记忆'} bind:this={dialog} onclose={()=>{if(!dialog.open)close()}}>
  <h2>{history?'会话注入':'当前会话记忆'}</h2>
  <div class="modal-body">
    {#if !id}<p>{history?'创建会话后可以查看和调整注入。':unavailable}</p>
    {:else if failure}<p role="alert">{failure}</p><button type="button" class="btn" onclick={load}>重试</button>
    {:else if memory}
      {@render control('允许本会话注入记忆',memory.enabled)}
      <p>当前检索模式：{retrieval?.mode==='sqlite-fts'?'本地 SQLite FTS（关键词）':retrieval?.mode==='local-adapter'?'本地检索适配器':'未知'}{retrieval?.degraded?'；适配器不可用，已降级':''}</p>
      {#if snapshot}
        <h3>最近一次实发注入</h3><p>实发总量 {bytes(snapshot.bytes)} / 共享总预算 {bytes(snapshot.budgetBytes)}</p>
        {#each snapshot.scopes as row}
          <div>{row.scope} · {row.budgetBytes===undefined?'实际用量':'旧版条目用量'} {bytes(row.bytes)}</div>
        {/each}
        <ol>{#each snapshot.entries as entry}
          <li><strong>{entry.scope}</strong><p>{entry.text}</p>
            <MemorySource {H} {id} ref={entry.sourceRef} {current}/>
            {#if memory.enabled&&entry.switchKey}
              {@render control('允许后续新轮次注入这条记忆',!result?.disabled?.has(entry.switchKey),entry.switchKey)}
            {/if}
          </li>
        {/each}</ol>
        {#if !snapshot.entries.length}<p>此次未注入记忆条目。</p>{/if}
      {:else}<p>本会话尚无实发注入记录。</p>{/if}
    {:else if record}
      <h3>本会话后续新轮次</h3>
      {#each record.controls as row}<div>{@render control(row.label,row.enabled,row.key)}</div>{/each}
      <h3>{turn?'所选轮次':'最近轮次'}的注入记录</h3>
      {#if record.turn}
        {#if record.turn.disabled.length}<p>轮次开始时已关闭：{[...new Set(record.turn.disabled)].map(name).join('、')}</p>{/if}
        {#if record.turn.rows.length}
          <ul>{#each record.turn.rows as row}
            <li>#{row.seq} · {[row.source,row.entry,row.agentId==='main'?'':row.agentId].filter(Boolean).join(' · ')} · {row.bytes??'未知'} 字节 · {row.tokens} tokens</li>
          {/each}</ul>
        {:else}<p>本轮尚无注入记录。</p>{/if}
      {:else}<p>未知（旧轮次或尚无轮次）。</p>{/if}
    {:else}<p>{history?'正在读取注入记录…':'正在读取会话记忆…'}</p>{/if}
    <p role="status">{feedback}</p>
  </div>
  <div class="modal-actions">
    {#if history}
      <button type="button" class="btn" onclick={open}>查看记忆条目</button>
      <button type="button" class="btn" disabled={busy} onclick={load}>刷新</button>
    {:else}
      <button type="button" class="btn" onclick={()=>{close();H.settings.open('learning')}}>全局学习设置</button>
      <button type="button" class="btn" onclick={()=>openInjections()}>查看注入记录</button>
    {/if}
    <button type="button" class="btn primary" onclick={close}>关闭</button>
  </div>
</dialog>
