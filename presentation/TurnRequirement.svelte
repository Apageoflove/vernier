<!-- Editable ledger entry with the same sanitized Markdown pipeline as chat messages. -->
<script lang="ts">
  import type {Host} from './chat-host.ts';
  import type {Acceptance,Locate,Mutate,Requirement,RequirementStatus} from './turn-types.ts';
  import ChatMarkdown from './ChatMarkdown.svelte';
  let {H,item,locate,mutate}:{H:Host;item:Requirement;locate:Locate;mutate:Mutate}=$props();
  const labels:Record<RequirementStatus,string>={
    open:'待完成',in_progress:'进行中',done:'已完成',blocked:'阻塞','dropped-by-user':'已取消'
  };
  const acceptance:Record<Acceptance,string>={accepted:'已验收',outdated:'已过期',pending:'待检查',unverified:'未核验'};
  let source=$derived(item.turnId===null?'手动添加':item.turnId===item.sourceMessageId?'首条消息':'追加消息');
  let text:HTMLTextAreaElement,evidence:HTMLTextAreaElement,status:HTMLSelectElement,save:HTMLButtonElement;
  /** Keep the Markdown root as the direct card child for the existing styles and selectors. */
  function styleContent(card:HTMLElement){
    card.querySelector(':scope > .md')?.classList.add('requirement-content');
  }
  /** A substantive revision reopens the requirement and invalidates its old completion evidence. */
  function submit(event:SubmitEvent){
    event.preventDefault();
    const trimmed=text.value.trim();
    if(!trimmed)return;
    if(trimmed!==item.text){
      mutate('PATCH',{id:item.id,text:text.value,status:'open',evidence:''},save);
    }else if(Object.hasOwn(labels,status.value)){
      mutate('PATCH',{id:item.id,status:status.value as RequirementStatus,evidence:evidence.value},save);
    }
  }
</script>

<article class="requirement-card" use:styleContent>
  <header class="requirement-meta">
    <span>{labels[item.status]||item.status}</span>
    {#if item.turnId}
      {@const id=item.turnId}
      <button type="button" class="link-btn" title="定位原始消息" onclick={()=>locate(id)}>{source}</button>
    {:else}<span>{source}</span>{/if}
  </header>
  <ChatMarkdown {H} text={item.text}/>
  {#if item.evidence}<p class="requirement-evidence">{item.evidence}</p>{/if}
  {#each item.specEvidence??[] as link}
    <p class="requirement-evidence">需求 v{item.revision} · 任务 {link.taskId} · {acceptance[link.acceptanceState]} · {link.runId||'暂无运行记录'}</p>
  {/each}
  <details class="requirement-edit">
    <summary>编辑需求</summary>
    <form class="requirement-form" onsubmit={submit}>
      <textarea rows="3" class="requirement-text" aria-label="需求文本" required bind:this={text} value={item.text}></textarea>
      <select aria-label="需求状态" bind:this={status}>
        {#each Object.entries(labels) as [value,label]}<option {value} selected={item.status===value}>{label}</option>{/each}
      </select>
      <textarea rows="2" placeholder="完成证据或阻塞原因" aria-label="证据" bind:this={evidence} value={item.evidence||''}></textarea>
      <button type="submit" class="btn xs" bind:this={save}>保存</button>
    </form>
  </details>
</article>
