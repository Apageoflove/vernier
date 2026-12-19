<!-- Only a matching host preview can turn local checkbox edits into an attachment. -->
<script lang="ts">
  import {onMount,untrack} from 'svelte';
  import type {LibraryDraft,LibraryHost,Scope} from './library-picker.ts';

  let {H,draft,menu,plus,chat,chatView}:{
    H:LibraryHost;draft:LibraryDraft;menu:HTMLElement;plus:HTMLElement;chat:HTMLElement;chatView:HTMLElement
  }=$props();
  const limit=8;
  let snapshot=$state.raw(untrack(()=>draft.current())),dialog:HTMLDialogElement,heading:HTMLHeadingElement;
  let editor:Scope|undefined,version=0;
  let ids=$state.raw<string[]>([]),selected=$state.raw<readonly string[]>([]);
  let project=$state(''),notice=$state(''),retry=$state(false),busy=$state(false);
  let receipt=$state.raw<{ids:readonly string[];files:{libraryId:string;filename:string}[];truncated:boolean}>();

  /** The modal must remain visible after the parent popover is hidden. */
  function portal(node:HTMLDialogElement){
    document.body.append(node);
    return {destroy:()=>node.remove()};
  }
  /** Expire all outstanding requests before closing or changing sessions. */
  function close(){
    version++;editor=undefined;receipt=undefined;
    if(dialog.open)dialog.close();
  }
  /** Check both session and project every time the editor crosses an asynchronous boundary. */
  function current(stamp:number){
    const scope=draft.current().scope;
    return stamp===version&&dialog.open&&!!scope&&editor?.sessionId===scope.sessionId&&editor.project===scope.project;
  }
  /** Synchronize the popover and abort editors that have lost their original scope. */
  export function reconcile(){
    snapshot=draft.current();
    if(dialog.open&&!current(version))close();
  }
  /** The reducer runs after the SSE notification. Project moves and deletions invalidate saved choices immediately. */
  function event(e:Event){
    const data=(e as CustomEvent).detail;
    if(data?.type==='conversation_deleted'){
      draft.remove(data.conversationId);
      if(editor?.sessionId===data.conversationId)close();
    }
    if(data?.type==='conversation')draft.verify(data.conversation);
    if(['conversation_deleted','conversation','turn'].includes(data?.type))queueMicrotask(reconcile);
  }
  onMount(()=>{
    const changes=new MutationObserver(records=>{
      if(dialog.open&&records.some(r=>[...r.addedNodes].some(n=>n instanceof Element&&n.classList.contains('loading'))))close();
      reconcile();
    });
    changes.observe(chat,{childList:true});
    changes.observe(chatView,{attributes:true,attributeFilter:['hidden']});
    menu.addEventListener('toggle',reconcile);
    window.addEventListener('harness:current-conversation',reconcile);
    window.addEventListener('harness:event',event);
    reconcile();
    return ()=>{
      changes.disconnect();
      menu.removeEventListener('toggle',reconcile);
      window.removeEventListener('harness:current-conversation',reconcile);
      window.removeEventListener('harness:event',event);
    };
  });
  /** Initialize a separate working copy and return focus to the tools button on dismissal. */
  function open(){
    reconcile();
    if(dialog.open||!snapshot.scope)return;
    editor=snapshot.scope;
    selected=snapshot.choice?.libraryIds??[];
    menu.hidePopover();
    plus.focus({preventScroll:true});
    dialog.showModal();
    heading.focus();
    void load();
  }
  /** Discard management-only metadata. Only the ids and the catalog scope enter local snapshot. */
  async function load(){
    if(!editor||!current(version))return;
    const stamp=++version;
    retry=false;busy=false;ids=[];project='';receipt=undefined;notice='正在读取知识栏目…';
    try{
      const catalog=await H.api.knowledge(null,{sessionId:editor.sessionId});
      if(!current(stamp))return;
      if(!catalog||typeof catalog.projectId!=='string'||!catalog.projectId||!Array.isArray(catalog.items))throw Error('知识栏目列表不可用，请重试。');
      ids=[...new Set([...selected,...catalog.items.map(item=>item?.libraryId).filter(id=>typeof id==='string'&&id)])].sort();
      project=catalog.projectId;
      notice=ids.length?'':'当前会话没有可选栏目。';
    }catch(error){
      if(current(stamp)){notice=error instanceof Error?error.message:String(error);retry=true;}
    }
  }
  /** Preserve catalog order, invalidate in-flight previews, and keep checked controls enabled. */
  function change(id:string,input:HTMLInputElement){
    if(input.checked&&selected.length>=limit){input.checked=false;return;}
    selected=ids.filter(key=>key===id?input.checked:selected.includes(key));
    version++;busy=false;receipt=undefined;notice='';
  }
  /** Match every returned file and the entire ordered selection before exposing any filenames. */
  async function preview(){
    if(!editor||!project||busy||!current(version))return;
    const stamp=++version,libraryIds=Object.freeze([...selected]),sessionId=editor.sessionId;
    busy=true;receipt=undefined;notice='正在核对栏目目录…';
    try{
      const m=await H.api.knowledge('attachment',{sessionId,libraryIds});
      if(!current(stamp))return;
      if(m?.sessionId!==sessionId||m.projectId!==project||!Array.isArray(m.libraryIds)||
        m.libraryIds.length!==libraryIds.length||!libraryIds.every((id,i)=>id===m.libraryIds[i])||
        !Array.isArray(m.files)||m.files.length>20||m.files.some(f=>!libraryIds.includes(f?.libraryId)||typeof f.filename!=='string')){
        throw Error('目录预览与当前会话或选择不匹配，请重试。');
      }
      receipt={ids:libraryIds,files:m.files,truncated:m.truncated===true};notice='';
    }catch(error){
      if(current(stamp))notice=error instanceof Error?error.message:String(error);
    }finally{if(current(stamp))busy=false;}
  }
  /** Reset differs from explicitly staging an empty selection. */
  function commit(reset=false){
    if(!editor||!current(version)||(!reset&&!receipt)||draft.current().choice!==snapshot.choice)return;
    draft.stage(editor,reset?undefined:receipt?.ids);
    close();reconcile();
  }
</script>

<button type="button" class="chip" hidden={!snapshot.scope} aria-haspopup="dialog" aria-describedby="knowledge-attachment-status" onclick={open}>附加知识栏目</button>
<small id="knowledge-attachment-status" class="field-hint" hidden={!snapshot.scope||!snapshot.choice}>
  {snapshot.choice?.libraryIds.length?'下一轮已选 '+snapshot.choice.libraryIds.length+' 个栏目':'下一轮不使用知识栏目'}
</small>
<dialog class="modal" aria-labelledby="knowledge-attachment-title" bind:this={dialog} use:portal
  oncancel={e=>{e.preventDefault();close();}} onclose={()=>{if(!dialog.open)close();}}>
  <h2 bind:this={heading} id="knowledge-attachment-title" tabindex="-1">附加知识栏目</h2>
  <p class="modal-body">最多选择 {limit} 个栏目，确认后仅用于下一轮。</p>
  <fieldset class="field"><legend class="field-label">知识栏目</legend>
    <ul class="modal-list">{#each ids as id (id)}
      <li><label class="field-label"><input type="checkbox" value={id} checked={selected.includes(id)}
        disabled={selected.length>=limit&&!selected.includes(id)} onchange={e=>change(id,e.currentTarget)}/> {id}</label></li>
    {/each}</ul>
  </fieldset>
  {#if snapshot.choice}<button type="button" class="btn sm" onclick={()=>commit(true)}>恢复默认</button>{/if}
  <p class="field-hint" role="status">{notice}</p>
  {#if retry}<button type="button" class="btn sm" onclick={load}>重新读取</button>{/if}
  {#if receipt}
    <p class="field-label">{receipt.ids.length?'宿主确认的目录':'下一轮不使用知识栏目'}</p>
    <ul class="modal-list">{#each receipt.files as file}<li>{file.libraryId} / <span>{file.filename}</span></li>{/each}</ul>
    {#if receipt.truncated}<p class="field-hint">仅显示前 20 项。</p>{/if}
  {/if}
  <div class="modal-actions">
    <button type="button" class="btn" onclick={close}>取消</button>
    <button type="button" class="btn" disabled={!project||busy} onclick={preview}>预览目录</button>
    <button type="button" class="btn primary" disabled={!receipt} onclick={()=>commit()}>用于下一轮</button>
  </div>
</dialog>
