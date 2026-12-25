<!-- Interactive tool, thinking, approval, and directed question blocks. -->
<script lang="ts">
  import { untrack } from 'svelte';
  import MemorySource from './MemorySource.svelte';
  import {message,type Host,type Context} from './chat-host.ts';
  import {argSummary,publicThought,shellNames,type Card} from './chat-model.ts';
  import ChatIcon from './ChatIcon.svelte';
  import ChatClock from './ChatClock.svelte';
  import ChatCopy from './ChatCopy.svelte';
  type Action=Card<'thinking'|'approval'|'question'|'tool'>;
  let {H,b,ctx,direct=false,pending=false,refresh}:{H:Host;b:Action;ctx:Context;direct?:boolean;pending?:boolean;refresh?:()=>void}=$props();
  const statuses={running:'运行中',done:'完成',error:'失败',denied:'已拒绝'};
  const decisions={allow:'已允许',allow_always:'已允许，本会话不再询问同类操作',deny:'已拒绝',interrupted:'审批已失效',pending:''};
  const choices=[['allow','允许','primary'],['allow_always','本会话总是允许',''],['deny','拒绝','danger']] as const;
  const icons:[RegExp,string][]=[[/^(read|view|cat)/,'eye'],[/^(edit|write|apply|patch|multi_?edit)/,'edit'],[/grep|find|search|glob/,'search'],
    [/^ls$|list_?dir/,'folder'],[/todo/,'list'],[/task|agent|spawn/,'bot'],[/web|fetch|http|browser|url/,'globe'],[/memory|skill/,'sparkle']];
  const scope=untrack(()=>ctx.conversationId||H.state.currentId);
  let busy=$state(false),card=$state<HTMLDivElement>();
  let expanded=$state(untrack(()=>H.ui.openTools.has(b.id)));
  let full=$state({args:false,result:false});
  let live=$derived(b.kind==='thinking'&&!b.endedAt&&!!ctx.running);
  let thought=$derived.by(()=>{
    if(b.kind!=='thinking') return false;
    try { const saved=localStorage.getItem('zh.think.'+b.id);if(saved!==null) return saved==='1'; }catch { /* Nonpersistent browser. */ }
    return live;
  });
  let decision=$derived(b.kind==='approval'?b.decision:'pending');
  /** Keep disclosure preferences separate from streaming content. */
  function toggleThought(){
    thought=!thought;
    try{localStorage.setItem('zh.think.'+b.id,thought?'1':'0');}catch { /* Keep the in-memory choice. */ }
  }
  /** Keep command detail open across full snapshots. */
  function toggleTool(){
    expanded=!expanded;
    if(expanded) H.ui.openTools.add(b.id);else H.ui.openTools.delete(b.id);
  }
  /** Show original command text in full, independent of the single-line summary. */
  function command(args:unknown){
    const a=args as {command?:string;cmd?:string}|null;
    return a?.command||a?.cmd||argSummary(args);
  }
  /** Protect the rest of the card from malformed or cyclic tool arguments. */
  function pretty(args:unknown){
    try{return typeof args==='string'?args:JSON.stringify(args,null,2)??'';}catch{return String(args);}
  }
  /** Prevent double submission and ignore responses delivered to an obsolete card. */
  async function decide(value:'allow'|'allow_always'|'deny'){
    if(b.kind!=='approval'||busy||decision!=='pending'||scope!==H.state.currentId) return;
    if(card?.contains(document.activeElement)) H.composer.focus();
    busy=true;
    const request=b.approvalId;
    try{
      await H.api.approval(request,value);
      if(b.approvalId===request&&b.decision==='pending'){
        b.decision=value;
        decision=value;
        refresh?.();
      }
    }catch(e){H.toast(message(e),'error');}finally{busy=false;}
  }
  /** Direct answers target only the pending host question. Legacy choices prefill the composer. */
  function choose(choice:string){
    if(b.kind!=='question'||pending||scope!==H.state.currentId) return;
    if(direct&&b.questionId&&ctx.turnId&&ctx.conversationId) void H.actions.answerQuestion(ctx,b.questionId,choice);
    else {H.composer.setText(choice);H.composer.focus();}
  }
</script>
{#snippet output(text:string,cls:string,empty:string,field:'args'|'result')}
  <pre class={cls} class:empty={!text}>{text?(full[field]?text:text.slice(0,8000)):empty}</pre>
  {#if text?.length>8000&&!full[field]}<button class="link-btn" type="button" onclick={()=>full[field]=true}>显示全部（{H.fmt.num(text.length)} 字符）</button>{/if}
{/snippet}
{#if b.kind==='thinking'}
  <div class="blk think" class:live={live&&!ctx.process} class:open={ctx.process||thought} data-block-id={b.id} data-started={live?b.startedAt:undefined}>
    {#if !ctx.process}
      <button class="row-head think-head" type="button" aria-expanded={thought} onclick={toggleThought}>
        <ChatIcon {H} name="sparkle"/><ChatClock {H} start={b.startedAt} end={b.endedAt} {live} kind="think"/><ChatIcon {H} name="chevron-right" cls="chev"/>
      </button>
    {/if}
    <div class="think-body" hidden={!ctx.process&&!thought}>{publicThought(b,live)}</div>
  </div>
{:else if b.kind==='tool'}
  {@const tool=b}
  {@const shell=shellNames.has(tool.name.toLowerCase())}
  {@const status=statuses[tool.status]||tool.status}
  {@const running=tool.status==='running'}
  {@const empty=running?'运行中…':'（无输出）'}
  <div bind:this={card} class={'blk tool st-'+tool.status} class:open={expanded} class:shell data-block-id={tool.id} data-started={running?tool.startedAt:undefined}>
    <button type="button" class="row-head tool-head" aria-expanded={expanded} title={tool.name+' · '+status} onclick={toggleTool}>
      <span class="tool-ic"><ChatIcon {H} name={shell?'terminal':icons.find(([pattern])=>pattern.test(tool.name.toLowerCase()))?.[1]??'tool'}/></span>
      <span class="tool-name">{tool.name}</span><span class="tool-arg">{argSummary(tool.args)}</span>
      {#if tool.status==='denied'||tool.status==='error'}<span class="tool-flag">{status}</span>{/if}
      <span class="sd" aria-label={status}></span>
      <ChatClock {H} kind="tool" start={tool.status==='denied'?undefined:tool.startedAt} end={tool.endedAt} live={running}/>
      <ChatIcon {H} name="chevron-right" cls="chev"/>
    </button>
    {#if tool.status==='denied'}
      <p class="denial-note" role="status">{tool.result||'命令被策略拦截，未执行。请核对会话权限。'}</p>
    {/if}
    <div class="tool-body"  hidden={!expanded}>
      {#if expanded&&shell}
        {@const cmd=command(tool.args)}
        <div class="term">
          <div class="term-cmd"><span class="term-prompt">{tool.name.toLowerCase()==='bash'?'$':'PS>'}</span><span class="term-text">{cmd}</span><ChatCopy {H} getText={()=>cmd} label="复制命令"/></div>
          {@render output(tool.result,'term-out',empty,'result')}
        </div>
      {:else if expanded}
        <div class="detail-label">参数<ChatCopy {H} getText={()=>pretty(tool.args)} label="复制参数"/></div>
        {@render output(pretty(tool.args),'detail-pre','（无）','args')}
        <div class="detail-label">结果{#if tool.result}<ChatCopy {H} getText={()=>tool.result} label="复制结果"/>{/if}</div>
        {@render output(tool.result,'detail-pre',empty,'result')}
        {#if ['memory_search','memory_read'].includes(tool.name)}
          {#each tool.memorySources??[] as entry (entry.id+':'+entry.sourceRef)}
            <MemorySource {H} id={scope} ref={entry.sourceRef} label={'定位出处事件 · '+entry.id} current={()=>!!card?.isConnected&&H.state.currentId===scope}/>
          {/each}
        {/if}
      {/if}
    </div>
  </div>
{:else if b.kind==='approval'}
  <div bind:this={card} class="blk approval" class:pending={decision==='pending'} data-block-id={b.id}>
    <div class="card-head"><ChatIcon {H} name="shield"/><span class="card-title">{decision==='pending'?'需要你的确认':'确认请求'}</span><span class="tool-name">{b.toolName}</span></div>
    {#if b.context}
      {@const info=b.context}
      <div class="approval-scope">{({ask:'手动确认','auto-edit':'自动编辑',full:'减少确认',all:'全部权限'})[info.mode]} · {info.scope}
        {info.isolation==='one-shot'?' · 单次前台授权':info.isolation==='required'?' · 隔离执行':''}</div>
      {#if info.command}
        <details class="approval-command"><summary>查看完整命令与工作目录</summary>
          <div>{info.project}</div><pre>{info.command}</pre>
          {#if b.impact?.targets?.length}<div>影响目标　{b.impact.targets.join('、')}</div>{/if}
        </details>
      {/if}
    {/if}
    <div class="approval-summary">{b.summary}</div>
    {#if decision==='pending' && b.expiresAt}
      <div class="approval-scope">有效至 {new Date(b.expiresAt).toLocaleString()}</div>
    {/if}
    {#if b.impact}
      {@const impact=b.impact}
      <div class="approval-impact" class:warn={!!impact.capped||Number(impact.files)>100} title={impact.targets?.join('\n')}>
        {impact.files==null?'影响的文件数未知':'会影响 '+H.fmt.num(impact.files)+(impact.capped?'+':'')+' 个文件'}
      </div>
    {/if}
    {#if decision==='pending'}
      <div class="approval-actions">
        {#each choices as [value,label,cls]}
          {#if value!=='allow_always'||b.allowAlwaysPrefix}<button class={'btn sm '+cls} type="button" disabled={busy} onclick={()=>decide(value)}>{label}</button>{/if}
        {/each}
      </div>
    {:else}<div class={'approval-result dec-'+decision}>{decision==='interrupted'&&!b.decidedAt?'运行已中断，审批已失效':decisions[decision]}</div>{/if}
  </div>
{:else}
  {@const open=b.answer===undefined&&!b.cancelled}
  <div class="blk question" class:pending={open} data-block-id={b.id}>
    <div class="card-head"><ChatIcon {H} name="message"/><span class="card-title">{open?'模型在等你回答':'提问'}</span></div>
    <div class="question-text">{b.question}</div>
    {#if open}
      {#if b.choices?.length}
        <div class="question-choices">{#each b.choices as choice}<button type="button" class="btn sm question-choice" aria-disabled={pending?'true':undefined} onclick={()=>choose(choice)}>{choice}</button>{/each}</div>
      {/if}
      <div class="question-hint">{!b.choices?.length?'在输入框里回答，发送即可。':direct?'点选后直接回答本题，也可以在输入框回答。':'点一个选项填入输入框，也可以直接输入；发送即回答。'}回答前不会改动文件或运行命令。</div>
    {:else if b.cancelled||b.answer===null}<div class="question-result cancelled">已取消（本轮被中止，模型没有拿到回答）</div>
    {:else}<div class="question-answer">{b.answer}</div>{/if}
  </div>
{/if}
