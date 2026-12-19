<!-- Rewind the exact selected message. A file rollback requires the revision shown with this draft. -->
<script lang="ts">
 import {onMount} from 'svelte';
 import type {Turn} from './chat-model.ts';
 import type {StreamHost,Preview} from './stream-main.ts';
 let {H,turn,messageId,input,view,close,active}:{H:StreamHost;turn:Turn;messageId:string;input:Record<string,unknown>;view:Preview;close:()=>void;active:()=>boolean}=$props();
 let area:HTMLTextAreaElement,editor:ReturnType<StreamHost['composer']['bindInlineEdit']>|undefined;
 let busy=$state(false),revert=$state(false),composing=false,end=-Infinity;
 const running=$derived(turn.status==='running');
 const blocked=$derived(!!view.pending||!!view.conflicts.length||view.omissions.some(i=>i.blocking));
 const message=$derived(turn.messages?.find(m=>m.id===messageId));
 function fit(){area.style.height='auto';area.style.height=Math.min(area.scrollHeight,360)+'px'}
 export function sending(){return busy}
 export function focus(){fit();const box=area.parentElement?.querySelector<HTMLElement>('[contenteditable=true]');if(box)box.focus();else{area.focus();area.setSelectionRange(area.value.length,area.value.length)}}
 onMount(()=>{
  editor=H.composer.bindInlineEdit(area,message?.attachments??turn.attachments??[]);
  const frame=requestAnimationFrame(()=>{if(active())focus()});
  return ()=>{cancelAnimationFrame(frame);editor?.dispose()};
 });
 /** Keep the draft intact on transport errors and never reopen an unrelated conversation. */
 async function send(){
  if(!active()||busy||(!area.value.trim()&&!editor?.hasAttachments())||H.state.currentId!==turn.conversationId)return;
  busy=true;
  try{
   const attachments=editor?.payload();
   const result=await H.api.rewind(turn.conversationId,{...input,text:area.value,...(attachments===undefined?{}:{attachments}),
     revertFiles:revert,revision:revert?view.revision:undefined,stopRunning:running});
   if(!active())return;
   close();
   if(H.state.currentId!==turn.conversationId)return;
   await H.actions.open(turn.conversationId);
   if(result.conflicts?.length)H.alertList('部分文件未还原','以下文件在操作前已被修改。',result.conflicts);
  }catch(e){busy=false;H.toast((e as Error).message,'error')}
 }
 /** Ignore both the IME submission key and its synthetic trailing Enter. */
 function key(e:KeyboardEvent){
  if(e.isComposing||e.keyCode===229||composing)return;
  if(e.key==='Escape'&&!busy){e.preventDefault();e.stopPropagation();close();return}
  if(e.key!=='Enter'||e.shiftKey||e.altKey||performance.now()-end<60)return;
  if((e.ctrlKey||e.metaKey)===(H.state.settings?.sendKey==='ctrl-enter')){e.preventDefault();void send()}
 }
</script>
<div class="inline-edit">
<textarea bind:this={area} class="inline-edit-input" aria-label="编辑消息" rows="2" value={message?.text??turn.userText} readonly={busy} oninput={fit} oncompositionstart={()=>composing=true} oncompositionend={()=>{composing=false;end=performance.now()}} onkeydown={key}></textarea>
<div class="modal-body">
<details open><summary>已记录 {view.files.length} 项文件快照</summary><ul>{#each view.files as f}<li>{f.via==='shell'?'命令':'文件工具'} · {f.path}</li>{/each}</ul></details>
{#if view.omissions.length}<details open><summary>缺失的快照</summary><ul>{#each view.omissions as i}<li>{i.path?i.path+' · ':''}{i.reason}</li>{/each}</ul></details>{/if}
{#if view.conflicts.length}<details open><summary>以下冲突会阻止整次文件还原</summary><ul>{#each view.conflicts as conflict}<li>{conflict}</li>{/each}</ul></details>{/if}
{#if view.pending}<p role="status">检查点 {view.pending.checkpoint} 正在等待恢复。</p>{/if}
<p>文件快照覆盖工作区内已记录的路径。网络请求、后台服务等外部副作用需单独核对。</p>
</div>
<div class="inline-edit-bar">
{#if view.files.length}<label class="inline-edit-opt"><input type="checkbox" disabled={blocked||busy} bind:checked={revert}/>撤销这些轮次的文件改动</label>{/if}
<button type="button" class="btn sm ghost" disabled={busy} onclick={close}>取消</button><button type="button" class="btn sm primary" disabled={busy} onclick={send}>{running?'停止并重发':'重发'}</button>
</div></div>
