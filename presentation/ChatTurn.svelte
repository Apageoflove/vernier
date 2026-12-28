<!-- A stable article owns its keyed message blocks, live flow, plan and evidence disclosures. -->
<script lang="ts">
  import {flushSync,untrack} from 'svelte';
  import {readOnly,type Host,type Handoff} from './chat-host.ts';
  import {groups,deferHistory,eagerBlockLimit,flowFacts,stepLabels,changedPaths,type Turn,type Block} from './chat-model.ts';
  import ChatBlock from './ChatBlock.svelte';
  import ChatIcon from './ChatIcon.svelte';
  import ChatCopy from './ChatCopy.svelte';
  import ChatMedia from './ChatMedia.svelte';
  import ChatParts from './ChatParts.svelte';
  import ChatFooter from './ChatFooter.svelte';
  import ChatWhy from './ChatWhy.svelte';
  import ChatWatch from './ChatWatch.svelte';
  let {H,initial}:{H:Host;initial:Turn}=$props();
  let source=$state.raw(untrack(()=>initial));
  let turn=$state.raw({...untrack(()=>initial)});
  let features=$state.raw({...untrack(()=>H.state.settings?.features)});
  let running=$derived(turn.status==='running'),locked=$derived(readOnly(H,turn.conversationId));
  let ctx=$derived({running,turnId:turn.id,conversationId:turn.conversationId});
  let scope=$derived(H.composer?.scopeInfo?.(turn.scope));
  let versions=$derived(turn.versions??[]),index=$derived(versions.indexOf(turn.id));
  let article:HTMLElement;
  let focusAnchor=$state<string>();
  let deferred=$derived(deferHistory(turn.blocks,running));
  let opened=$state<Record<string,boolean>>({});
  // Only the last visible historical turn can own the idle task monitor's shell links.
  let monitor=$derived(deferred&&'taskMonitor' in features&&features.taskMonitor===true&&
    H.state.turns.findLast(t=>!t.hidden&&t.conversationId===turn.conversationId)?.id===turn.id);
  // Full turn events may reuse and mutate the previous object. Snapshot display data while
  // retaining the live decision records used by approval and video callbacks.
  let entries=$derived(groups(turn.blocks.map(b=>b.kind==='approval'||b.kind==='video_preview'?b:{...b}),
    running,{draft:turn.planReview?.kind==='draft',monitor,focusAnchor}));
  let files=$derived(running?0:changedPaths(turn));
  let plan=$derived(turn.planReview?.kind==='draft'?H.planReviewState(turn):'');
  let facts=$derived(flowFacts(turn));
  let trace=$derived(document.documentElement.dataset.presentation?H.presentation?.activity(turn):undefined);
  const actionLabels:Record<string,string>={add:'新增',replace:'修改',remove:'删除'};
  const targets={user:'关于你',memory:'环境与约定'};
  // Bot mirrors and watch histories share handoffs, but only the app can confirm new watches.
  let assistant=$derived.by(()=>{
    const conv=H.state.convs?.get(turn.conversationId);
    const rules=H.assistantLogic;
    if(running||!conv||!rules?.isAssistant(conv)) return;
    const watches=conv.origin==='assistant:app'&&!turn.hidden?turn.blocks.flatMap(b=>{
      if(b.kind!=='tool'||b.name!=='propose_watch'||b.status!=='done') return [];
      const args=b.args;
      if(!args||typeof args!=='object'||!('prompt' in args)||typeof args.prompt!=='string'||!args.prompt) return [];
      return [{id:b.id,prompt:args.prompt,result:b.result}];
    }):[];
    return {watches,handoffs:rules.handoffs(turn),updates:rules.isMirror(conv)?undefined:rules.memoryUpdates(turn)};
  });
  let title=$derived([facts?.title,trace?.failures&&trace.failures+' 项异常'].filter(Boolean).join(' · '));
  // Keep a stable DOM for tool inspection and targeted navigation. The answer
  // comes from the main turn only, never from a nested expert's progress text.
  let expanded=$state(false);
  let answer=$derived((turn.status==='done'||turn.status==='incomplete')&&!turn.undone&&
    turn.outcome!=='unconfirmed'&&turn.planReview?.kind!=='draft'
    ?turn.blocks.findLast(b=>b.kind==='text'&&!!b.text.trim()):undefined);
  // Pauses and failures show a labelled partial reply, never a fabricated final answer.
  let stopped=$derived(turn.status==='aborted');
  let partial=$derived(stopped&&!turn.undone&&!turn.planReview
    ?turn.blocks.findLast(b=>b.kind==='text'&&!!b.text.trim()):undefined);
  let compact=$derived(!running&&!expanded&&(!!answer||stopped&&!turn.undone&&!turn.planReview));
  let issues=$derived(!!answer&&turn.blocks.some(b=>b.kind==='tool'&&(b.status==='denied'||b.status==='error')));
  let flowOpen=$state(false);
  let previousFailures=0;
  const controls:Record<string,ReturnType<typeof ChatBlock>|undefined>=Object.create(null);
  $effect(()=>{
    const failures=trace?.failures??0;
    // Replayed failures have visible cards. Do not expand hundreds of steps on cold start.
    if(running&&!deferred&&failures&&!previousFailures) flowOpen=true;
    previousFailures=failures;
  });
  /** Preserve the host object for identity-sensitive actions and snapshot its mutable fields for Svelte. */
  export function update(next:Turn){
    // Preserve the live block's key when a terminal snapshot folds its neighbours.
    if(!deferred&&deferHistory(next.blocks,next.status==='running')){
      const active=document.activeElement?.closest<HTMLElement>('.blocks > [data-block-id]');
      focusAnchor=active&&article.contains(active)?active.dataset.blockId:undefined;
    }
    if(next.status==='running')expanded=false;
    else if(running && next.planReview?.kind!=='draft'){
      // Preserve an explicitly focused inspector until its reader leaves. All
      // other disclosures fold even if a native toggle event is still queued.
      const inspecting=document.activeElement?.closest('.tool.open,.operator-flow[open]');
      const collapse=()=>{
        expanded=false;flowOpen=false;opened={};
        article?.querySelectorAll<HTMLDetailsElement>('.operator-flow[open],.turn-process[open]').forEach(el=>el.open=false);
      };
      if(inspecting&&article?.contains(inspecting)){
        expanded=true;
        const leave=(event:Event)=>{
          if(inspecting.contains((event as FocusEvent).relatedTarget as Node|null))return;
          // A keyed replacement can synchronously detach and restore focus.
          queueMicrotask(()=>{
            if(inspecting.contains(document.activeElement))return;
            inspecting.removeEventListener('focusout',leave);
            if(!running)collapse();
          });
        };
        inspecting.addEventListener('focusout',leave);
      }else collapse();
    }
    source=next;
    turn={...next};
    features={...H.state.settings?.features};
  }
  /** Text events from the host are already batched. Avoid rebuilding long lists for each token. */
  export function patchBlock(next:Turn,b:Block,streaming=false){
    const instance=controls[b.id];
    if(streaming&&instance&&(b.kind==='text'||b.kind==='thinking')&&next.status===turn.status&&next.usage===turn.usage){
      instance.patch(b);
      return;
    }
    update(next);
    if(instance&&next.blocks.includes(b)) instance.patch(b);
  }
  /** Toggle the answer latch without detaching the current keyboard target. */
  export function question(id:string,value:boolean){controls[id]?.setPending(value);}
  /** Plan requests can change without a new turn snapshot. */
  export function patchPlan(next:Turn){plan=H.planReviewState(next);}
  /** Include references in the copied message but no base64 data. */
  function copyMessage(){
    return [turn.userText,...(turn.attachments??[]).map(a=>'@'+(a.path??('name' in a?a.name:'附件')))].filter(Boolean).join('\n');
  }
  /** Switch the selected branch through the existing host operation. */
  function select(delta:number){H.actions.messageAction({...source,id:versions[(index+delta+versions.length)%versions.length]},'switch');}
  /** An already detached plan has no event path to Svelte's document-level click delegate. */
  function decide(event:MouseEvent,kind:'approve'|'dismiss'){
    if(!(event.currentTarget instanceof HTMLButtonElement)||!event.currentTarget.isConnected){
      H.toast('这份计划已过期，请查看当前会话的最新轮。','warning');
      return;
    }
    H.actions.decidePlan(source,kind);
  }
  /** Navigate before inserting the unsent draft so a conversation load cannot overwrite it. */
  async function openInCoding(hd:Handoff){
    H.assistant?.setMode('coding',{keep:true});
    if(hd.conversationId&&H.state.convs.has(hd.conversationId)) await H.actions.open(hd.conversationId);
    else H.actions.newChat(hd.project||undefined);
    H.composer.setText(hd.prompt);
    H.toast('已在编程模式填好草稿，确认后再发送','info');
  }
</script>
{#snippet action(label:string,name:string,run:()=>void)}
  <button type="button" class="icon-btn xs" title={label} aria-label={label} onclick={run}><ChatIcon {H} {name}/></button>
{/snippet}
{#snippet block(b:Block,process:boolean)}
  <ChatBlock {H} {b} {features} final={(answer??partial)?.id===b.id} ctx={process?{...ctx,process}:ctx} bind:this={controls[b.id]} refresh={()=>update(source)}/>
{/snippet}
<article bind:this={article} class={'turn st-'+turn.status} class:undone={turn.undone} class:answer-only={compact} data-turn-id={turn.id}>
  <div class="user-row"><div class="user-bubble" data-message-id={turn.messages?.[0]?.id??turn.id}>
    {#if scope}<details class="turn-scope-info"><summary title={scope.hint}>{scope.label}</summary><div>{scope.hint}</div></details>{/if}
    {#if turn.attachments?.length}<ChatMedia {H} {ctx} attachments={turn.attachments}/>{/if}
    {#if turn.userText}<div class="user-text">{turn.userText}</div>{/if}
    <div class="foot-actions">
      <ChatCopy {H} getText={copyMessage} label="复制消息"/>
      {#if !locked}
        {@render action(running?'编辑消息':'编辑并重发','edit',()=>H.actions.messageAction(source,'edit'))}
        {#if !running}
          {@render action('重发消息','retry',()=>H.actions.retry(source))}
          {@render action('撤回','undo',()=>H.actions.messageAction(source,'retract'))}
        {/if}
      {/if}
      {#if versions.length>1}
        {@render action('上一个分支','chevron-left',()=>select(-1))}{index+1}/{versions.length}{@render action('下一个分支','chevron-right',()=>select(1))}
      {/if}
    </div>
  </div></div>
  <div class="assistant">
    {#if compact && stopped}<div class="partial-label">{partial?'中断前的最后回复':'运行中断，尚无最终回复'}</div>{/if}
    {#if (answer || stopped&&!turn.undone&&!turn.planReview) && (turn.blocks.length>1 || stopped || facts || turn.usage || turn.verification || turn.assessment || turn.modelId)}
      <button type="button" class="turn-steps" class:issues aria-expanded={expanded} onclick={()=>flushSync(()=>{expanded=!expanded;})}>
        <ChatIcon {H} name="chevron-right"/>
        <span data-ui-label>{expanded?'收起执行过程':issues?'查看执行过程与异常':'查看执行过程'}</span>
      </button>
    {/if}
    {#if facts}
      <details bind:open={flowOpen} class="operator-flow" class:attention={trace?.urgent}>
        <summary {title}>{title}</summary>
        {#if flowOpen||(!deferred&&(trace?.steps.length??0)<=eagerBlockLimit)}
          <div class="operator-flow-body">
            {#if !facts.context}<p>暂无上下文读数</p>{/if}
            {#if facts.items.length}<ChatParts {H} part="flow" items={facts.items}/>{/if}
            {#if trace}
              {#if trace.steps.length}
                <ol class="activity-steps">{#each trace.steps as step}
                  <li><span>{step.name}{#if step.status==='denied'} · {turn.blocks.findLast(b=>b.kind==='tool'&&b.status==='denied'&&b.name===step.name)?.kind==='tool'?'查看下方拦截原因':'操作被拦截'}{/if}</span><span>{stepLabels[step.status??'']||'状态未知'}</span><time>{step.status==='denied'||step.duration==null?'':H.fmt.dur(step.duration)}</time></li>
                {/each}</ol>
              {/if}
              {#each trace.files as file (file.id)}
                <button class="activity-file" type="button" onclick={()=>H.panels.showChange(turn.id,file.id)}>{file.path}</button>
              {/each}
            {:else if facts.history.length}<p>最近调用 · {facts.history.join(' → ')}</p>{/if}
          </div>
        {/if}
      </details>
    {/if}
    <div class="blocks">
      {#if files}
        {#if features.turnReview}
          <button class="blk btn sm delivery-overview turn-review-button" type="button" aria-controls="pane-changes" title={'项目变更 · '+files+' 个文件'}
            onclick={()=>H.panels.showTurnReview(turn.conversationId,turn.id)}><ChatIcon {H} name="diff"/>审查本轮</button>
        {:else}<div class="blk notice delivery-overview"><ChatIcon {H} name="file"/><strong>项目变更 · {files} 个文件</strong></div>{/if}
      {/if}
      {#each entries as group (group.key)}
        {#if group.label}
          <details class="turn-process" bind:open={opened[group.key]}><summary>{group.label}</summary>
            {#if !deferred||opened[group.key]}
              {#each group.blocks as b (b.id)}{@render block(b,true)}{/each}
            {/if}
          </details>
        {:else}{@render block(group.blocks[0],false)}{/if}
      {:else}
        {#if running}<div class="blk-pending"><span class="shimmer">正在准备…</span></div>{/if}
      {/each}
      {#each assistant?.handoffs??[] as hd (hd.id)}
        {@const destination=H.state.convs.get(hd.conversationId)}
        <div class="blk handoff">
          <div class="handoff-head">
            <ChatIcon {H} name="terminal"/><strong>交给编程模式</strong>
            <span class="muted">{destination?'继续「'+(destination.title||'对话')+'」':hd.project?'项目 '+hd.project:'由你选择项目'}</span>
          </div>
          <pre class="handoff-prompt">{hd.prompt}</pre>
          <div class="row">
            <button type="button" class="btn sm primary" onclick={()=>openInCoding(hd)}><ChatIcon {H} name="external"/>在编程模式打开</button>
            <span class="field-hint">只会填进输入框，按发送后才执行。</span>
          </div>
        </div>
      {/each}
      {#each assistant?.watches??[] as watch (watch.id)}
        <ChatWatch {H} turnId={turn.id} blockId={watch.id} prompt={watch.prompt} result={watch.result}/>
      {/each}
    </div>
    {#if assistant?.updates}
      <details class="mem-line">
        <summary><ChatIcon {H} name="sparkle"/><span class="mem-text">记忆：本轮记录 {assistant.updates.length} 条</span></summary>
        <div class="mem-body">
          <ul class="mem-list">
            {#each assistant.updates as change}
              <li class="mem-upd">
                <span class="tag">{change.pending?'待审批 · ':''}{actionLabels[change.action]||change.action} · {targets[change.target]}</span>
                <span>{change.text||'（条目已删除）'}</span>
              </li>
            {/each}
          </ul>
          <button type="button" class="link-btn" onclick={()=>H.sessionMemory.open()}>查看当前会话记忆</button>
        </div>
      </details>
    {/if}
    {#if turn.planReview?.kind==='execution'}
      {@const draft=turn.planReview.draftTurnId}
      <div class="blk card plan-review">
        <div class="card-head"><ChatIcon {H} name="check-circle"/><span class="card-title">执行已批准的计划</span></div>
        <div class="plan-controls"><button class="btn sm" type="button" onclick={()=>H.actions.showPlan(turn.conversationId,draft)}>查看计划</button></div>
      </div>
    {:else if turn.planReview?.kind==='draft'}
      <div class="blk card plan-review" data-block-id="plan-review">
        <div class="card-head"><ChatIcon {H} name="file"/><span class="card-title">{turn.planReview.dismissed?'计划已放弃':'计划草案'}</span></div>
        <div class="plan-controls" data-state={plan} hidden={!plan}>
          {#if plan==='pending'}<span class="plan-revision">正在提交计划决定…</span>
          {:else if plan}
            {#if plan==='approve'}<button type="button" class="btn sm primary" onclickcapture={e=>decide(e,'approve')}>批准并执行</button>{/if}
            <button type="button" class="btn sm" onclickcapture={e=>decide(e,'dismiss')}>放弃计划</button>
            <span class="plan-revision">修订请发送 <code>/plan 修改内容</code></span>
          {/if}
        </div>
      </div>
    {/if}
    <ChatFooter answer={compact&&answer?.kind==='text'?answer.text:undefined} {H} {turn} {source} {locked} receipt={features.deliverySummary===true}/>
    <ChatWhy {H} {turn}/>
  </div>
</article>
