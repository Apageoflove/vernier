<!-- Root of the conversation timeline, including progressive history, branch switching and errors. -->
<script lang="ts">
 import type {StreamHost,Frame} from './stream-main.ts';
 let {H,more}:{H:StreamHost;more:()=>void}=$props();
 let frame=$state.raw<Frame>({mode:'loading',text:'正在连接…',items:[]}),payload=$state(''),pending=$state(false),stamp=0;
 export function update(next:Frame){
  if(frame.conversation!==next.conversation||next.mode!=='chat'){stamp++;pending=false;payload=''}
  frame=next;
 }
 /** Adopt Svelte-owned articles for the visible history slice. Disposal is delayed until after synchronous moves. */
 function locate(marker:HTMLTemplateElement,node:HTMLElement){
  marker.before(node);
  return {destroy(){node.remove()}};
 }
 async function inspect(){
  if(!frame.conversation||pending)return;
  const token=++stamp;pending=true;
  try{const r=await H.api.replay(frame.conversation);if(stamp===token)payload=JSON.stringify(r,null,2)}
  catch(e){if(stamp===token)payload=(e as Error).message}finally{if(stamp===token)pending=false}
 }
</script>
{#if frame.mode==='loading'}<div class="loading"><span class="spin"></span>{frame.text}</div>
{:else if frame.mode==='error'||frame.mode==='fatal'}<div class:fatal={frame.mode==='fatal'}><div class="blk error" role="alert">{frame.text}</div>
{#if frame.mode==='fatal'}<button class="btn" onclick={()=>H.reload()}>重试</button>{/if}</div>
{:else}
{#key frame.conversation}
{#if frame.conversation}
<details class="session-replay" ontoggle={e=>{if(e.currentTarget.open)void inspect()}}><summary>事件回放</summary><pre>{pending?'正在读取…':payload}</pre></details>
{#if frame.branches?.length}<select class="chip" aria-label="切换到历史分支" onchange={e=>{const id=e.currentTarget.value;e.currentTarget.value='';if(id&&frame.conversation)H.actions.messageAction({conversationId:frame.conversation,id},'switch')}}>
<option value="">历史分支</option>{#each frame.branches as b}<option value={b.id}>{b.text??b.id}</option>{/each}</select>{/if}
{/if}
{#if frame.earlier}<div class="load-more"><button class="btn" onclick={more}>加载更早的 {Math.min(frame.earlier,200)} 轮（共 {frame.earlier} 轮未显示）</button></div>{/if}
{#each frame.items as node (node)}<template use:locate={node}></template>{/each}
{/key}
{/if}
