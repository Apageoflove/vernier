<!-- Render recorded delivery evidence, usage and scoped actions separately from the answer stream. -->
<script lang="ts">
  import {external,type Host} from './chat-host.ts';
  import {countPatch,deliveryLabel,changedPaths,turnText,verificationLabels,type Turn} from './chat-model.ts';
  import ChatClock from './ChatClock.svelte';
  import ChatCopy from './ChatCopy.svelte';
  import ChatIcon from './ChatIcon.svelte';
  let {H,turn,locked,receipt,source,answer}:{answer?:string;H:Host;turn:Turn;locked:boolean;receipt:boolean;source?:Turn}=$props();
  const states={running:'',done:'',aborted:'已停止',error:'运行出错',incomplete:'运行中断'};
  let bot=$derived(/^(assistant|bot:)/.test(H.state.convs.get(turn.conversationId)?.origin??''));
  let denied=$derived(turn.blocks.findLast(b=>b.kind==='tool'&&b.status==='denied'));
  let paused=$derived(turn.status==='aborted'&&turn.blocks.some(b=>b.id.startsWith('hook:loop:')));
  let pause=$derived(turn.blocks.findLast(b=>b.kind==='notice'&&b.id.startsWith('hook:loop:')));
  let debt=$derived(turn.blocks.findLast(b=>b.kind==='notice'&&b.id==='notice:live-goals'));
  let explanation=$derived.by(()=>{
    const a=turn.assessment;
    if(!a)return '';
    const rule=a.verification==='verified'?'本轮已结束，当前版本有目标验收回执或改动后的有效验证记录。':
      a.verification==='failed'?'实际检查未通过。展开交付证据可核对命令和退出码。':
      '尚无足够证据确认当前版本达标。需要结束本轮，核销待办，并取得有效检查结果或目标验收回执。';
    return [rule,...a.reasons,debt?.kind==='notice'?debt.text.split('\n').slice(0,2).join('\n'):''].filter(Boolean).join('\n');
  });
  async function askAndContinue(){
    const id=turn.conversationId;
    if(!canContinue||id!==H.state.currentId||!H.actions.patchCurrent)return;
    try{
      await H.actions.patchCurrent({permission:'ask'});
      if(id===H.state.currentId&&canContinue&&(H.state.convs.get(id) as {permission?:string})?.permission==='ask')
        H.actions.continueTurn(source??turn);
    }catch(e){H.toast(String(e),'error');}
  }
  let v=$derived(turn.verification),checks=$derived(v?.checks??[]),label=$derived(verificationLabels[v?.state??'']);
  let results=$derived(checks.map(c=>'退出码 '+(c.exitCode??'未知')+' · '+c.command).join('\n'));
  let files=$derived(changedPaths(turn)),restored=$derived(turn.undone?0:changedPaths(turn,true));
  let edits=$derived(turn.blocks.flatMap(b=>b.kind==='change'&&!b.change.reverted?[b]:[]));
  let delta=$derived(edits.reduce((total,b)=>{
    const n=countPatch(b.change);
    return {add:total.add+n.add,del:total.del+n.del,partial:total.partial||!!(b.change.truncated||b.change.patchTruncated||b.change.previewState)};
  },{add:0,del:0,partial:false}));
  let canContinue=$derived(!locked&&!turn.undone&&!!states[turn.status]&&H.actions.isLastTurn?.(source??turn));
  let ms=$derived(H.fmt.span(turn.startedAt,turn.endedAt)),usage=$derived(turn.usage);
  let facts=$derived([paused?'已暂停':states[turn.status],turn.outcome==='unconfirmed'&&'结果待确认',
    files?'记录了 '+files+' 个文件的改动':'未记录文件改动',
    turn.undone?'改动已撤销':restored?'已记录 '+restored+' 个文件的还原':'',
    label?'':checks.length?'未记录验证结论':'未记录验证证据'].filter(Boolean));
</script>
{#if turn.status==='running'}
  <div class="working" data-started={turn.startedAt}>
    {#if H.motif}<span class="chat-contents" use:external={()=>H.motif?.working()}></span>{:else}<span class="spin"></span>{/if}
    <span class="working-text">工作中</span><ChatClock {H} kind="working" start={turn.startedAt} live/>
  </div>
{:else}
  {#if !turn.undone&&edits.length}
    <div class="change-receipt">
      <button type="button" class="review-link" onclick={()=>H.panels.showChange(turn.id,edits[0].id)}>
        <ChatIcon {H} name="file"/><span>已更改 {new Set(edits.map(b=>b.change.path)).size} 个文件</span>
        {#if delta.add||delta.del}<span class="line-add">+{delta.add}</span><span class="line-del">−{delta.del}</span>{/if}
        {#if delta.partial}<small>部分记录</small>{/if}
      </button>
      <button type="button" class="review-link" onclick={()=>H.panels.showChange(turn.id,edits[0].id)}>审查</button>
      <button type="button" class="review-link foot-undo" disabled={locked||turn.checkpointRetired} title={turn.checkpointRetired?'检查点已清理':'预览本轮及之后的变更'} aria-label="撤销本轮改动" onclick={()=>H.actions.undo(source??turn)}><ChatIcon {H} name="undo"/>撤销</button>
    </div>
  {/if}
  {#if paused && pause?.kind==='notice'}
    <div class="pause-reason" role="status"><strong>自动暂停</strong><span>{pause.text.replace(/^已暂停\s*·?\s*/,'')}</span></div>
  {/if}
  <div class="turn-foot">
    {#if turn.assessment&&!turn.undone}
      <details class="acceptance-rule"><summary class="foot-flag delivery-state" title="查看判断依据">{deliveryLabel(turn.assessment)}</summary>
        <div>{explanation}</div>
      </details>
    {/if}
    <svelte:element this={receipt?'div':'span'} class="foot-meta">
      {#if bot}
        <span>{H.state.convs.get(turn.conversationId)?.origin?.startsWith('assistant:watch:')?
          (turn.status==='done'?'简报已保存至本机':'简报未完成'):turn.blocks.some(b=>b.kind==='tool'&&b.name==='propose_watch'&&b.status==='done')?'关注草案 · 调度状态见卡片':'Bot · '+(states[turn.status]||'本轮结束')}</span>
      {:else if receipt}
        <details class="verification-evidence turn-delivery-receipt">
          <summary><span>交付证据</span>{#if label}<span class={'foot-flag verify-'+v?.state}>{label}</span>{/if}</summary>
          <div class="turn-delivery-body" data-block-id="verification-evidence">
            <ul>{#each facts as fact}<li>{fact}</li>{/each}</ul>
            {#if checks.length}
              <ul class="turn-delivery-checks" aria-label="已记录的命令检查">
                {#each checks as check}<li><code>{check.command}</code><span>退出码 {check.exitCode??'未知'}</span></li>{/each}
              </ul>
            {/if}
          </div>
        </details>
      {:else}
        {#if turn.status==='aborted'&&!paused}<span class="foot-flag">已停止</span>{/if}
        {#if turn.status==='error'}<span class="foot-flag err">出错</span>{/if}
        {#if turn.undone}<span class="foot-flag">改动已撤销</span>{/if}
        {#if turn.outcome==='unconfirmed'}<span class="foot-flag warn" title="进程在工具执行中退出，Trutina没有自动重跑">结果待确认</span>{/if}
        {#if label}
          <span class={'foot-flag verify-'+v?.state} data-block-id={checks.length?undefined:'verification-evidence'} title={results||'改动后没有运行命令'}>
            {label}{checks.length?' · '+checks.filter(c=>c.exitCode===0).length+'/'+checks.length:''}
          </span>
        {:else if checks.length}<span class="foot-flag" title={results}>已运行 {checks.length} 条命令</span>{/if}
        {#if checks.length}<details class="verification-evidence"><summary>验证详情</summary><pre data-block-id="verification-evidence">{results}</pre></details>{/if}
      {/if}
      {#if turn.modelId}<span class="mono">{turn.modelId}</span>{/if}
      {#if Number.isFinite(ms)}<span>{H.fmt.dur(ms)}</span>{/if}
      {#if usage}
        <span title={'输入 '+usage.input+' · 输出 '+usage.output+' · 缓存读 '+usage.cacheRead+' · 缓存写 '+usage.cacheWrite}>
          {H.fmt.num(usage.totalTokens+(usage.childTokens??0)+(usage.reviewTokens??0))} tokens{#if usage.childTokens||usage.reviewTokens}（主轮 {H.fmt.num(usage.totalTokens)} · 子代理 {H.fmt.num(usage.childTokens??0)} · 复盘 {H.fmt.num(usage.reviewTokens??0)}）{/if}
        </span>
      {/if}
    </svelte:element>
    <span class="foot-actions">

    {#if canContinue&&denied?.kind==='tool'&&/隔离|权限策略|PERMISSION_DENIED/.test(denied.result)}
      <button type="button" class="btn xs" onclick={askAndContinue}>切换为手动确认并继续</button>
    {/if}
      <button type="button" class="link-btn" onclick={()=>H.sessionMemory.openInjections(turn.id)}>本轮注入</button>
      <ChatCopy {H} getText={()=>answer??turnText(turn)} label="复制回答"/>
      {#if !locked}<button type="button" class="icon-btn xs" title="重新生成，作为新一轮执行" aria-label="重新生成" onclick={()=>H.actions.retry(turn)}><ChatIcon {H} name="retry"/></button>{/if}
      {#if canContinue}
        <span class="resume-actions"><button class="btn xs foot-continue" type="button" aria-label="继续" title="沿用当前模型，接着未完成的一轮执行" onclick={()=>H.actions.continueTurn(source??turn)}><ChatIcon {H} name="play"/></button>
          {#if H.state.models?.some(m=>m.id!==turn.modelId)}<button type="button" class="btn xs foot-switch" title="选择备用模型或查看接力顺序" aria-label="使用备用模型" onclick={()=>H.actions.continueTurn(source??turn,true)}><ChatIcon {H} name="switch-model"/></button>{/if}
        </span>
      {/if}
    </span>
  </div>
{/if}
