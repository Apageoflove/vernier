<!-- One keyed block. Text deltas update this instance without visiting sibling messages. -->
<script lang="ts">
  import {tick} from 'svelte';
  import {readOnly,type Host,type Context,type Features} from './chat-host.ts';
  import type {Block} from './chat-model.ts';
  import ChatBlock from './ChatBlock.svelte';
  import ChatMarkdown from './ChatMarkdown.svelte';
  import ChatIcon from './ChatIcon.svelte';
  import ChatCopy from './ChatCopy.svelte';
  import ChatAction from './ChatAction.svelte';
  import ChatAgent from './ChatAgent.svelte';
  import ChatParts from './ChatParts.svelte';
  import ChatResearch from './ChatResearch.svelte';
  import ChatMedia from './ChatMedia.svelte';
  let {H,b,ctx,features={},refresh,final=false}:{final?:boolean;H:Host;b:Block;ctx:Context;features?:Features;refresh?:()=>void}=$props();
  let direct=$derived(b.kind==='question'&&!!(b.learning||features.clarifyButtons)&&!!b.questionId&&!!ctx.turnId&&!!ctx.conversationId);
  let pending=$derived(direct&&b.kind==='question'&&H.questionAnswerPending(ctx,b.questionId));
  /** Mirror pending state without replacing the focused choice. */
  export function setPending(value:boolean){pending=value;}
  /** One shallow snapshot is sufficient even when the event source mutates text in place. */
  export function patch(next:Block,context?:Context){
    b={...next};
    if(context) ctx=context;
  }
  /** Preserve keyboard position during keyed child reorders and disclosure removal. */
  $effect.pre(()=>{
    if(b.kind!=='subagent') return;
    const current=document.activeElement;
    const card=current?.closest('.expert-card');
    if(!(current instanceof HTMLElement)||card?.getAttribute('data-block-id')!==b.id) return;
    void tick().then(()=>{
      if(document.activeElement===document.body&&card.isConnected)
        (current.isConnected?current:card.querySelector<HTMLElement>('summary'))?.focus({preventScroll:true});
    });
  });
  /** Prevent stale panels from opening changes in a newly selected conversation. */
  function showChange(){if(!ctx.conversationId||ctx.conversationId===H.state.currentId) H.panels.showChange(ctx.turnId,b.id);}
</script>
{#if b.kind==='text'}
  <div class="blk text" class:turn-answer={final} data-block-id={b.id}><ChatMarkdown {H} text={b.text} streaming={ctx.running===true}/></div>
{:else if b.kind==='tool'||b.kind==='thinking'||b.kind==='approval'||b.kind==='question'}
  <ChatAction {H} {b} {ctx} {direct} {pending} {refresh}/>
{:else if b.kind==='change'}
  {@const c=b.change}
  <div class="blk change-card" data-block-id={b.id} role="button" tabindex="0" title="在详情面板查看完整差异"
    onclick={showChange} onkeydown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();showChange();}}}>
    <div class="card-head"><ChatIcon {H} name="file"/><ChatParts {H} part="path" path={c.path}/>
      {#if c.created}<span class="tag">新建</span>{/if}
      {#if b.via==='shell'}<span class="tag" title="由命令改动，撤销时从命令前的快照还原">命令</span>{/if}
      {#if c.reverted}<span class="tag">已还原</span>{/if}
      <ChatParts {H} part="counts" change={c}/>
    </div>
    <ChatParts {H} part="patch" change={c} options={{mini:true}}/>
  </div>
{:else if b.kind==='subagent'}
  {@const running=b.status==='running'}
  <ChatAgent {H} {b} {ctx} expert={!ctx.nested&&features.expertCards===true&&!b.id.startsWith('supervisor:')}>
    {#snippet child(item:Block)}<ChatBlock {H} b={item} ctx={{...ctx,nested:true,running}} {features}/>{/snippet}
  </ChatAgent>
{:else if b.kind==='todo'}<ChatParts {H} part="todo" todo={b}/>
{:else if b.kind==='video_preview'}<ChatMedia {H} {b} {ctx}/>
{:else if b.kind==='error'}<div class="blk error" data-block-id={b.id} role="alert"><ChatIcon {H} name="alert"/><span>{b.message}</span></div>
{:else if b.kind==='notice'}
  {@const source=/^notice:(steer|followUp):(.+)$/.exec(b.id)}
  {#if b.id.startsWith('research:')&&ctx.conversationId}<ChatResearch {H} {b} {ctx}/>
  {:else if b.candidates}
    <details class="blk notice" data-block-id={b.id}><summary>{b.text}</summary><ul>
      {#each b.candidates as skill}<li>{skill.name} · {skill.score} · {skill.skip||skill.reasons.join('、')||'未命中'}</li>{/each}
    </ul></details>
  {:else if source}
    {@const turn=H.state.turns.find(t=>t.id===ctx.turnId)}
    {@const msg=turn?.messages?.find(m=>m.id===source[2])}
    {@const text=msg?.text??b.text.replace(/^(补充说明|排队消息)：/u,'')}
    <div class="blk user-row" data-block-id={b.id}><div class="user-bubble" data-message-id={msg?.id}>
      <small>补充</small><div class="user-text">{text}</div>
      {#if msg?.attachments?.length}<ChatMedia {H} {ctx} attachments={msg.attachments}/>{/if}
      <ChatCopy {H} label="复制补充消息" getText={()=>[text,...(msg?.attachments??[]).map(a=>'@'+(a.path??('name' in a?a.name:'附件')))].join('\n')}/>
      {#if turn&&msg&&!readOnly(H,turn.conversationId)}
        <button type="button" class="icon-btn xs" title="编辑并重发" aria-label="编辑并重发" onclick={()=>H.actions.messageAction(turn,'edit',msg.id)}><ChatIcon {H} name="edit"/></button>
      {/if}
    </div></div>
  {:else}
    {@const gate=b.id==='notice:verify-gate'}
    {@const passed=gate&&b.text.startsWith('已验证')}
    <div class="blk notice" class:verify-gate={gate} class:ok={passed} class:warn={gate&&!passed} data-block-id={b.id}>
      <ChatIcon {H} name={passed?'check-circle':gate?'alert':'info'}/><span>{b.text}</span>
    </div>
  {/if}
{:else}
  <div class="blk notice" data-block-id={(b as Block).id}>未知内容</div>
{/if}
