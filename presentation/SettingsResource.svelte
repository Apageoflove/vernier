<!-- Versioned user resources. A successful write is never retried after a failed refresh. -->
<script lang="ts">
  import {onMount,tick} from 'svelte';
  import type {SettingsHost,Snapshot,Resource} from './settings-host.ts';
  import {message,conflict,type Patch} from './settings-state.ts';
  let {H,kind,title,hint,apply,applyLabel='比较并应用',capture,replaceLabel}:{
    H:SettingsHost;kind:string;title:string;hint:string;apply?:(value:Patch,scope?:string)=>Promise<string>|string;
    applyLabel?:string;capture?:()=>Patch;replaceLabel?:string;
  }=$props();
  const uid=$props.id();
  let snapshot=$state.raw<Snapshot>(),item=$state.raw<Resource>(),status=$state(''),busy=$state(false),dirty=$state(false);
  let form:HTMLFormElement,feedback:HTMLParagraphElement,modal:HTMLDialogElement,copyInput=$state<HTMLInputElement>();
  let name=$state(''),source=$state(''),description=$state(''),scope=$state(''),copyName=$state(''),copying=$state(false);
  let builtins=$derived((H.state.agents||[]).filter(a=>a.source==='built-in'));
  const scopes=[['','全部预设字段'],['theme','主题'],['fontSize','字号'],['sendKey','发送方式'],['composer','运行中发送'],
    ['engine','单轮预算'],['compaction','上下文压缩组'],['compaction.enabled','自动压缩'],['compaction.thresholdPercent','压缩阈值']];
  /** Start a clean revision and reset role-only drafts when the selected item changes. */
  function select(id=''){
    item=snapshot?.items.find(x=>x.id===id);
    name=item?.name??'';source=String(item?.data.source??builtins[0]?.name??'');
    description=String(item?.data.description??builtins.find(a=>a.name===source)?.description??'');
    dirty=false;status='';scope='';
  }
  /** Prevent an implicit switch or a refresh from discarding edits. */
  function discard(){return !busy&&(!dirty||window.confirm('放弃未保存的修改？'));}
  /** Bind each write to the selected revision and keep failed edits available for correction. */
  async function run(action:string,changes:Patch={}){
    if(busy||!H.api.settingsResource||(!snapshot&&action!=='list'))return;
    busy=true;
    let id=item?.id,accepted=false;
    try{
      if(action!=='list'){
        const ref=action==='create'?{}:{id,expectedRevision:item?.revision};
        const response=await H.api.settingsResource(action,{kind,...ref,...changes});
        accepted=true;dirty=false;id=response.item?.id;
      }
      snapshot=await H.api.settingsResource('list',{kind});
      select(id);
      if(accepted)status=action==='delete'?'已永久删除自建项。':'已保存自建项，未更改运行设置。';
    }catch(error){
      if(accepted){snapshot=undefined;select();status='已保存，回读失败，请重新读取。';}
      else status=conflict(error)?'修订冲突，已保留输入。请先核对再重新读取。':message(error);
    }finally{busy=false;await tick();// A background list failure must not scroll past the control a user is editing.
      if(status&&action!=='list')feedback?.focus();}
  }
  /** Creation captures the live settings, whereas changing an existing name never overwrites its data. */
  function submit(e:SubmitEvent){
    e.preventDefault();
    if(!snapshot||item?.archived||!form.reportValidity())return;
    const data=kind==='role'?{data:{...(!item?{source}:{}),description}}:item?{}:capture?.();
    void run(item?'update':'create',{name:name.trim(),...data});
  }
  /** Presets are previewed separately from their storage operation. */
  async function preview(value:Patch,range?:string){
    if(!apply||busy)return;
    if(dirty){status='请先保存修改或重新读取。';return;}
    busy=true;
    try{status=await apply(value,range);}catch(error){status=message(error);}finally{busy=false;}
  }
  /** Retain the exact selection while the nested dialog is open. */
  async function confirmChange(copy:boolean){
    if(!item||!discard())return;
    copying=copy;copyName=Array.from(item.name).slice(0,30).join('')+' 副本';
    await tick();modal.showModal();
    if(copy)copyInput?.select();else modal.querySelector('button')?.focus();
  }
  /** Only submit a confirmation while its owning panel is still connected. */
  function confirmed(event:SubmitEvent){
    event.preventDefault();
    if(!modal.open||!form.isConnected||!item||busy)return;
    modal.close();
    void run(copying?'copy':'delete',copying?{name:copyName.trim()}:{});
  }
  onMount(()=>{void run('list');});
</script>
<section class="set-card">
  <h3>{title}</h3><p class="field-hint">{hint}</p>
  <form bind:this={form} class="resource-editor" method="post" aria-label={title} data-dirty={dirty} aria-busy={busy} inert={busy} onsubmit={submit}>
    <div class="field"><label class="field-label" for={uid+'-item'}>自建项目</label>
      <select class="input" id={uid+'-item'} name="resource" value={item?.id??''} onchange={e=>{if(discard())select(e.currentTarget.value);else e.currentTarget.value=item?.id??'';}}>
        <option value="">{snapshot?.items.length?'新建…':'创建第一项'}</option>
        {#each snapshot?.items??[] as row (row.id)}<option value={row.id}>{row.archived?'已归档 · ':''}{row.name}</option>{/each}
      </select>
    </div>
    {#if item}<details><summary>查看内容 · 修订 {item.revision}</summary><pre class="mono">{JSON.stringify(item.data,null,2)}</pre></details>{/if}
    {#if kind==='general'&&snapshot?.defaults}
      <div class="row"><label class="field-label" for={uid+'-scope'}>恢复范围</label>
        <select class="input" id={uid+'-scope'} name="restoreScope" bind:value={scope}>{#each scopes as [id,label]}<option value={id}>{label}</option>{/each}</select>
        <button type="button" class="btn" onclick={()=>snapshot?.defaults&&preview(snapshot.defaults,scope)}>比较默认值</button></div>
    {/if}
    <div class="field"><label class="field-label" for={uid+'-name'}>名称（必填）</label>
      <input class="input" id={uid+'-name'} name="name" bind:value={name} required maxlength="64" autocomplete="off" pattern=".*\S.*" disabled={!snapshot||item?.archived} oninput={()=>dirty=true}/>
    </div>
    {#if snapshot&&kind==='role'&&!item?.archived}
      {#if !item}<div class="field"><label class="field-label" for={uid+'-source'}>内置来源</label>
        <select class="input" id={uid+'-source'} name="source" required value={source} onchange={e=>{source=e.currentTarget.value;description=builtins.find(a=>a.name===source)?.description??'';dirty=true;}}>
          {#each builtins as a}<option value={a.name}>{a.name}</option>{/each}
        </select></div>{/if}
      <div class="field"><label class="field-label" for={uid+'-desc'}>副本说明（必填）</label>
        <input class="input" id={uid+'-desc'} name="description" required maxlength="2000" bind:value={description} oninput={()=>dirty=true}/></div>
    {/if}
    {#if snapshot}<div class="row">
      {#if item?.archived}
        <button class="btn sm" type="button" onclick={()=>run('restore')}>恢复</button>
        <button class="btn sm danger" type="button" onclick={()=>confirmChange(false)}>永久删除</button>
      {:else}
        <button type="submit" class="btn primary">{item?'保存修改':'新建'}</button>
        {#if item}
          {#if apply}<button type="button" class="btn sm" onclick={()=>item&&preview(item.data)}>{applyLabel}</button>{/if}
          {#if replaceLabel}<button type="button" class="btn sm" onclick={()=>{if(form.reportValidity()&&window.confirm('用当前内容替换「'+item?.name+'」？'))void run('update',{name:name.trim(),...capture?.()});}}>{replaceLabel}</button>{/if}
          <button type="button" class="btn sm" onclick={()=>confirmChange(true)}>复制</button>
          <button type="button" class="btn sm" onclick={()=>{if(discard())void run('archive');}}>归档</button>
        {/if}
      {/if}
    </div>{/if}
    <p class="field-hint" role="status" tabindex="-1" bind:this={feedback}>{status}</p>
    <button class="btn sm" type="button" onclick={()=>{if(discard())void run('list');}}>重新读取</button>
  </form>
  <dialog class="modal confirm" bind:this={modal} aria-label={copying?'副本名称':'永久删除'}>
    <form method="dialog" onsubmit={confirmed}>
      <h2>{copying?'副本名称':'永久删除'}</h2>
      {#if copying}<label for={uid+'-copy'}>副本名称</label><input id={uid+'-copy'} class="input" bind:this={copyInput} bind:value={copyName} required maxlength="64" pattern=".*\S.*"/>
      {:else}<p class="modal-body">永久删除「{item?.name}」？此操作无法恢复。</p>{/if}
      <div class="modal-actions"><button type="button" class="btn" onclick={()=>modal.close()}>取消</button>
        <button type="submit" class={copying?'btn primary':'btn danger-solid'}>{copying?'复制':'永久删除'}</button></div>
    </form>
  </dialog>
</section>
