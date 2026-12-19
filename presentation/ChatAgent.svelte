<!-- Expert disclosures and managed-run handoff/retry actions keep their own identity. -->
<script module lang="ts">
  import {message,type Host,type Context,type Listing} from './chat-host.ts';
  import {agentStatus,argSummary,type Block,type Card} from './chat-model.ts';
  const requests=new Map<string,Promise<Listing>>(),active=new Set<string>();
  /** Share requests from a single paint, without caching stale status for the next update. */
  function listing(H:Host,id:string){
    if(!requests.has(id)) requests.set(id,Promise.resolve().then(()=>{requests.delete(id);return H.api.supervisor(id);}));
    return requests.get(id)!;
  }
  /** Count recorded tool calls only. */
  export function agentSteps(b:Card<'subagent'>){return b.childTurns?.filter(k=>k.kind==='tool').length??0;}
</script>
<script lang="ts">
  import {roleTitle} from './agent-mentions.ts';
  import type {Snippet} from 'svelte';
  import ChatIcon from './ChatIcon.svelte';
  import ChatParts from './ChatParts.svelte';
  import ChatMarkdown from './ChatMarkdown.svelte';
  let {H,b,ctx,expert=false,child}:{H:Host;b:Card<'subagent'>;ctx:Context;expert?:boolean;child?:Snippet<[Block]>}=$props();
  let run=$derived(b.id.startsWith('supervisor:')?b.id.slice(11):'');
  let running=$derived(b.status==='running'),delegation=$derived(b.delegation),owner=$derived(ctx.conversationId??'');
  let listingData=$state.raw<Listing>(),busy=$state(false),submitted=$state(false);
  let receipt=$derived(listingData?.runs?.find(r=>r.runId===run)),retry=$derived(listingData?.retryActions?.[run]);
  let open=$state(false),loaded=$state(false);
  let hasProcess=$derived(!!b.childTurns?.length),report=$derived(!running&&b.summary);
  let meta=$derived.by(()=>{
    const last=b.childTurns?.findLast(k=>k.kind==='tool');
    return [agentSteps(b)+' 个步骤',b.startupTokens!=null&&'启动上下文 '+H.fmt.num(b.startupTokens)+' tokens',
      b.totalTokens!=null&&'总计 '+H.fmt.num(b.totalTokens)+' tokens',running&&last&&last.name+' '+argSummary(last.args),
      b.modelId&&!expert&&(run?'所选模型 '+b.modelId:b.modelId),run&&!running&&(b.responseModel?'供应商回报 '+b.responseModel:'供应商型号未确认'),
      run&&'运行 ID '+run,delegation&&delegation.parallel>1&&'并行 '+delegation.parallel,
      delegation?.writer&&(delegation.files?.length?'负责 '+delegation.files.length+' 项文件':'写入')].filter(Boolean).join(' · ');
  });
  $effect(()=>{
    if(!run||!owner||running) return;
    let alive=true;
    const status=b.status;
    void listing(H,owner).then(data=>{if(alive&&b.status===status) listingData=data;},()=>{if(alive) listingData=undefined;});
    return ()=>{alive=false;};
  });
  /** Preserve keyboard access to the non-expert card without nesting action buttons. */
  function show(){if(!owner||owner===H.state.currentId) H.panels.showAgent(b.id,ctx.turnId);}
  /** Require confirmation before retry and never overwrite a draft after handoff. */
  async function perform(kind:'retry'|'handoff'){
    const key=owner+':'+run;
    if(H.state.currentId!==owner||active.has(key)||busy||submitted) return;
    active.add(key);busy=true;
    try{
      if(kind==='retry'&&retry){
        const action=retry;
        const reason=action.trigger==='consecutive-no-progress'?'重复轮次未取得新证据':'补证未通过';
        const ok=await H.confirm({title:'确认升档重试',ok:'开始重试',body:reason+'。将使用 '+action.tier+'（'+action.modelId+'）创建一次只读重试，可能产生费用。'});
        if(!ok||owner!==H.state.currentId||b.status!=='failed') return;
        await H.api.supervisorRetry(owner,run,action.tier);
        submitted=true;
      }else if(kind==='handoff'){
        const packet=await H.api.supervisorHandoff(owner,run),target=packet.conversationId;
        if(!target) throw Error('交接缺少工作树会话');
        if(H.state.currentId!==owner) return;
        if(!H.state.convs.has(target)) H.state.convs.set(target,(await H.api.conversation(target)).conversation);
        if(H.state.currentId!==owner) return;
        await H.actions.open(target);
        if(String(H.state.currentId)===target&&H.composer?.isEmpty()) H.composer.setText('请审阅以下已核验的工作树交接资料，再决定下一步。\n'+JSON.stringify(packet));
      }
    }catch(e){H.toast(message(e),'error');}finally{active.delete(key);busy=false;}
  }
</script>
{#snippet facts()}
  <div class="card-head">
    <ChatIcon {H} name="bot"/><span class="agent-type">{b.abilities?.length?'SubAgent':b.agentType||'子代理'}</span><span class="agent-desc">{b.description}</span>
    {#if b.verdict}<span class={'pill verdict v-'+b.verdict.toLowerCase()}>{b.verdict}</span>{/if}
    <span class={'pill st-'+b.status}>{#if running}<span class="spin"></span>{/if}{agentStatus[b.status]||b.status}</span>
  </div>
  {#if b.abilities?.length}
    {@const steps=b.childTurns?.filter(step=>step.kind==='tool')??[]}
    <div class="agent-trace">
      <strong>{roleTitle(b.abilities[0]?.name||'')||'执行'}</strong><span>{b.workspace?'独立工作树':'子会话'}</span>
      {#if steps.length}<span>{steps.length} 次工具调用</span>{:else}<span>直接推理</span>{/if}
      {#if b.verdict}<span>核验 · {b.verdict}</span>
      {:else if b.status==='completed'}<span>已回传</span>
      {:else if running}<span>执行中</span>{/if}
    </div>
    <div class="agent-meta" title={b.abilities.map(a=>a.name+' · '+a.sha256).join('\n')}>
      <span class="ability-name">{b.abilities.map(a=>a.name).join(' + ')}</span> · {b.modelId||'未指定'}{b.thinking?' · '+b.thinking:''}
      {#if delegation?.reason?.includes('按需查阅')}<small class="guide-mode">按需查阅</small>{/if}
    </div>
    <div class="agent-why" title={delegation?.reason}>{delegation?.reason?.split(' · ')[0]} · {b.workspace?'隔离写入':delegation?.writer?'写入':b.delegation?.reason?.endsWith('只读')?'只读':'按授权执行'}
      {#if b.totalTokens!=null} · {H.fmt.num(b.totalTokens)} tokens{/if}
      {#if b.responseModel&&b.responseModel!==b.modelId} · 供应商回报 {b.responseModel}{/if}
    </div>
  {:else}
    <div class="agent-meta">{meta}</div>
  {/if}
  {#if b.workspace}<div class="agent-why">独立工作树 · {b.workspace} · 等待人工审阅</div>{/if}
  {#if !run&&!b.abilities?.length}<ChatParts {H} part="models" agent={b} {expert}/>{/if}
  {#if !b.abilities?.length&&delegation?.reason&&(expert||!delegation.rejected)}<div class="agent-why" title={delegation.files?.join('\n')}>委派原因：{delegation.reason}</div>{/if}
  {#if delegation?.rejected}<div class="agent-why" title={delegation.files?.join('\n')}>未启动：{delegation.rejected}</div>{/if}
  {#if !expert&&report}<div class="agent-summary">{report}</div>{/if}
{/snippet}
{#snippet detail(outer:boolean)}
  <div class={outer?'blk agent-card st-'+b.status:undefined} data-block-id={outer?b.id:undefined} role="button" tabindex="0" title="在详情面板查看子代理过程"
    onclick={show} onkeydown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();show();}}}>{@render facts()}</div>
{/snippet}
{#if expert}
  <div class={'blk agent-card expert-card st-'+b.status} data-block-id={b.id}>
    <div>{@render facts()}</div>
    {#if !ctx.agentPanel}<button class="link-btn expert-open" type="button" onclick={show}>查看子代理详情</button>{/if}
    <details class="expert-evidence" hidden={!hasProcess&&!report} bind:open ontoggle={e=>{if(e.currentTarget.open) loaded=true;}}>
      <summary>{hasProcess?(report?'过程与报告':'过程记录'):'报告'}</summary>
      <div class="blocks nested">
        {#if open||loaded}{#each b.childTurns??[] as item (item.id)}{@render child?.(item)}{/each}{/if}
      </div>
      <div class="agent-final" hidden={!report}>{#if report&&(open||loaded)}<div class="field-label">报告</div><ChatMarkdown {H} text={report}/>{/if}</div>
    </details>
  </div>
{:else if !run}{@render detail(true)}
{:else}
  <div class={'blk agent-card st-'+b.status} data-block-id={b.id}>
    {@render detail(false)}
    {#if !running&&receipt}
      {#if receipt.settlement}
        {@const cost=receipt.settlement.actualCostMicros}
        <div class="agent-meta">{Number.isSafeInteger(cost)?'实际费用 US$'+(Number(cost)/1000000).toFixed(6):'实际费用未确认'}</div>
      {/if}
      {#if listingData?.preservedWriters?.includes(run)}<div class="agent-why">已保留隔离工作树，请复核其中可能存在的部分改动。</div>{/if}
      {#if b.status==='failed'&&retry}
        <div class="approval-actions"><button class="btn sm primary" type="button" disabled={busy||submitted} onclick={()=>perform('retry')}>{submitted?'重试已提交':'申请升档重试 · '+retry.tier+' · '+retry.modelId}</button></div>
      {:else if b.status==='completed'&&receipt.role==='writer'&&receipt.settlement?.outcome==='succeeded'}
        <div class="approval-actions"><button class="btn sm primary" type="button" disabled={busy} onclick={()=>perform('handoff')}>交接并打开编程会话</button></div>
      {/if}
    {/if}
  </div>
{/if}
