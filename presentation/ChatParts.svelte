<!-- Shared typed fragments for the chat timeline, change panel and agent pane. -->
<script lang="ts">
  import {countPatch,patchPreview,todoDiff,type Change,type Options,type Card,type Item} from './chat-model.ts';
  import type { Host } from './chat-host.ts';
  import ChatIcon from './ChatIcon.svelte';
  type Part='path'|'counts'|'patch'|'models'|'list'|'flow'|'dock'|'todo';
  let {H,part,change={},path='',options={},agent,tag='div',expert=false,items=[],phase='',todo}:{
    H:Host;part:Part;change?:Change;path?:string;options?:Options;agent?:Card<'subagent'>;tag?:'div'|'p';expert?:boolean;
    items?:Item[];phase?:string;todo?:Card<'todo'>}=$props();
  const source:Record<string,string>={role:'角色定义',settings:'设置覆盖',parent:'父会话',host:'宿主默认'};
  let todos=$derived(todo?.items??items);
  let done=$derived(todos.filter(i=>i.status==='completed').length);
  /** Refresh the dock from host events, without replacing its focused button. */
  export function update(next:Item[],state=''){items=next.slice();phase=state;}
</script>
{#if part==='path'}
  <span class="path" title={path}><span class="path-dir">{H.fmt.dir(path)}</span><span class="path-base">{H.fmt.base(path)}</span></span>
{:else if part==='counts'&&!change.previewState}
  {@const counts=countPatch(change)}
  <span class="counts"><span class="c-add">+{counts.add}</span><span class="c-del">−{counts.del}</span></span>
{:else if part==='patch'}
  {@const preview=options.preview??patchPreview(change,options)}
  {#if !preview.rows.length}<div class="patch-more">{preview.message}</div>
  {:else}
    <div class="patch-wrap"><div class="patch" class:mini={options.mini}>
      {#each preview.rows as row}
        <div class={'pl '+row.cls}>
          {#if row.cls==='hunk'}<span class="pl-hunk">{row.text}</span>
          {:else}<span class="ln">{row.a}</span><span class="ln">{row.b}</span><span class="sig">{row.sig}</span><span class="code">{row.text}</span>{/if}
        </div>
      {/each}
    </div>
      {#if preview.hidden}<div class="patch-more">还有 {preview.hidden} 行</div>{/if}
      {#if preview.truncated}<div class="patch-more">差异已截短</div>{/if}
    </div>
  {/if}
{:else if part==='models'&&agent}
  {#if tag==='p'||agent.modelId||agent.modelSource}
    <svelte:element this={tag} class="agent-choice" data-model-source={agent.modelSource||''}>派发选择：{agent.modelId||'未指定'}{agent.modelSource?'（'+(agent.abilities?.length&&agent.modelSource==='host'?'Auto':source[agent.modelSource]||agent.modelSource)+'）':''}</svelte:element>
  {/if}
  {#if agent.status!=='running'||(expert&&agent.responseModel)}
    <svelte:element this={tag} class="agent-reported">{agent.responseModel?'供应商回报：'+agent.responseModel:'供应商型号未确认'}</svelte:element>
  {/if}
{:else if part==='list'}
  <ul class="todo-list">{#each todos as item}
    <li class={'todo-item st-'+item.status}><ChatIcon {H} name={item.status==='completed'?'check-circle':item.status==='in_progress'?'circle-dot':'circle'}/><span>{item.text}</span></li>
  {/each}</ul>
{:else if part==='flow'}
  <ol class="todo-flow">{#each todos as item,i}
    <li class={'todo-node st-'+item.status} title={item.text}><span class="todo-dot">{item.status==='completed'?'✓':i+1}</span><span class="todo-text">{item.text}</span></li>
  {/each}</ol>
{:else if part==='dock'}
  <div class="todo-dock" id="todo-dock" hidden={done===todos.length} data-items={JSON.stringify(todos)}>
    <button type="button" class="link-btn" title="打开待办侧栏" onclick={()=>H.panels.show('todo')}>
      {#if !phase}<span class="todo-ring" style:--p={todos.length?done/todos.length:0}></span><span class="todo-dock-title">{todos.find(i=>i.status==='in_progress')?.text??'计划'}</span>{:else}<span>{phase} · </span>{/if}
      <span class="count">{done}/{todos.length}</span>
    </button>
  </div>
{:else if part==='todo'&&todo}
  {@const diff=todoDiff(todo.previous,todos)}
  <details class="blk todo-card" data-block-id={todo.id} open={done<todos.length}>
    <summary class="card-head"><span class="card-title">{diff.length?'计划已调整':'计划'}</span><span class="count">{done}/{todos.length}</span></summary>
    {#if diff.length}<ul class="todo-diff">
      {#each diff as [before,after]}<li>{#if before}<s>{before}</s>{:else}<em>新增</em>{/if}<span class="todo-arrow">{' -> '}</span>{#if after}<span>{after}</span>{:else}<em>移除</em>{/if}</li>{/each}
    </ul>{/if}
    <button type="button" class="link-btn" onclick={()=>H.panels.show('todo')}>查看待办</button>
  </details>
{/if}
