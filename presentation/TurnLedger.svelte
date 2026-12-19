<!-- Present the visible ledger. The host retains the write lock, request and dialog lifecycle. -->
<script lang="ts">
  import type {Host} from './chat-host.ts';
  import type {Locate,Mutate,Requirement} from './turn-types.ts';
  import TurnRequirement from './TurnRequirement.svelte';
  let {H,items,mutate,locate}:{H:Host;items:Requirement[];mutate:Mutate;locate:Locate}=$props();
  let text:HTMLInputElement,submit:HTMLButtonElement;
  /** Whitespace-only submissions are invalid. Preserve the original text of accepted additions. */
  function add(event:SubmitEvent){
    event.preventDefault();
    if(text.value.trim()) mutate('POST',{text:text.value},submit);
  }
</script>

<div class="modal-body requirements-list">
  {#each items as item (item.id)}
    {#if item.kind==='paragraph-coverage'}
      <article class="requirement-card">
        <strong title={item.quote}>段号覆盖 · {item.status==='done'?'段号已齐':'未完成'}</strong>
        <p>{item.evidence||'正在核对原稿段号。'}</p>
      </article>
    {:else}
      <TurnRequirement {H} {item} {locate} {mutate}/>
    {/if}
  {/each}
  <form class="requirement-add" onsubmit={add}>
    <input bind:this={text} placeholder="添加需求" aria-label="添加需求" required/>
    <button type="submit" class="btn xs" bind:this={submit}>添加</button>
  </form>
</div>
