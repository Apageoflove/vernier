<!-- General preferences keep the displayed revision until the host acknowledges a patch. -->
<script lang="ts">
  import MoneyOptions from "./MoneyOptions.svelte";
  import {fields,preference,setField} from './kinetic.ts';
  let field=$state(preference());
  import SettingsResource from './SettingsResource.svelte';
  import type {Page} from './settings-host.ts';
  import {generalDiff,conflict,type Patch} from './settings-state.ts';
  let {H,settings,save,flash,refresh}:Page&{refresh?:()=>void}=$props();
  let st=$derived(settings),status=$state(''),failed=$state(false),loading=$state(false);
  const sizes = [[12,'小号'],[14,'标准'],[15,'大号'],[16,'特大']] as const;
  let preview=$state<number>(),size=$derived(preview??st.fontSize??14),write=0;
  // Only the released slider value is persisted. Undo an interrupted drag on close.
  $effect(()=>()=>{if(preview!==undefined)H.applyAppearance();});
  function previewSize(value:number){
    preview=value;
    document.documentElement.style.setProperty('--ui-font-size',value+'px');
  }
  async function setSize(value:number){
    const id=++write;
    previewSize(value);
    await commit({fontSize:value});
    if(id===write)preview=undefined;
    else if(preview!==undefined)previewSize(preview);
  }
  const uid=$props.id();
  const flags=[
    ['对话与运行',[
      ['planGate','计划审批','用 /plan 建立只读计划，批准后再执行。'],
      ['clarifyButtons','定向澄清','点击澄清选项直接回答对应问题，保留输入框草稿。'],
      ['conversationStatus','会话状态','显示会话当前的运行或待处理状态。'],
      ['queueBar','队列条','在输入框上方管理尚未消费的排队和引导消息。'],
      ['taskMonitor','任务监视器','把待办面板切换为本轮运行记录。'],
      ['expertCards','专家卡片','在同一张 SubAgent 卡片展开过程与报告，仅影响显示。']]],
    ['交付与审查',[
      ['turnReview','本轮改动审查','在轮次中打开该轮记录的文件差异。'],
      ['deliverySummary','交付证据','在完成或中断的轮次中展开查看改动和验证记录。']]]
  ] as const;
  /** Roll back transient appearance changes on rejection without remounting focused controls. */
  async function commit(patch:Patch){
    try{
      st=await save(patch);failed=false;
      status=patch.engine||patch.compaction?'已保存，预算和压缩从下一次检查起使用。':
        patch.features||patch.steer?'已保存，后续操作使用新设置。':'已保存，外观或输入设置已更新。';
      return true;
    }catch(error){
      H.applyAppearance();failed=true;
      status=conflict(error)?'编辑冲突，未覆盖其他窗口的值。请重新读取后再修改。':'未保存，请检查输入后重试。';
      return false;
    }
  }
  /** Preserve an active control and apply only the feature that was changed. */
  async function toggle(input:HTMLInputElement,key:string){
    const accepted=await commit({features:{[key]:input.checked}});
    input.checked=(accepted?st:H.state.settings)?.features?.[key]===true;
    H.refreshDeliverySettings();
  }
  /** Refresh the edit base only after an explicit discard decision. */
  async function reload(){
    if(!window.confirm('重新读取将放弃当前页面未保存的输入，继续吗？'))return;
    loading=true;
    try{
      H.state.settings=(await H.api.bootstrap()).settings;
      H.applyAppearance();H.composer.sync();refresh?.();
    }catch{status='重新读取失败，请稍后重试。';}finally{loading=false;}
  }
  /** Only apply allowlisted differences after a user-visible comparison. */
  async function restore(target:Patch,scope=''){
    const result=generalDiff(H.state.settings??st,target,scope);
    if(!result.lines.length)return '所选设置没有差异。';
    if(!window.confirm('确认更新以下设置？\n'+result.lines.join('\n')))return '已取消，设置未改变。';
    if(!await commit(result.patch))return '未应用，请检查通用设置顶部提示。';
    flash(status);return '已保存。';
  }
  /** Keep private URL fragments out of the replacement view. */
  function switchView(){
    if(!H.composer.isEmpty()||document.querySelector('dialog.settings [data-dirty="true"]')){
      status='请先保留或清空草稿并保存设置，再切换视图。';return;
    }
    if(!window.confirm('将重新载入当前窗口。请先保留其他会话里的图片和未保存内容。继续吗？'))return;
    const target=new URL(location.href);target.hash='';
    if(document.documentElement.dataset.presentation)target.searchParams.set('view','legacy');else target.searchParams.delete('view');
    location.replace(target.href);
  }
</script>
{#snippet choice(label:string,options:string[][],current:string,patch:(value:string)=>Patch,hint='')}
  <div class="field" class:theme-options={label==='主题'}><span class="field-label">{label}</span>
    <div class="seg" role="radiogroup" aria-label={label}>
      {#each options as [value,text]}
        <button type="button" role="radio"
          data-palette={label==='主题'?(value==='dark'?'Obsidian':value==='light'?'Platinum':undefined):undefined}
          aria-checked={current===value} class:on={current===value} onclick={()=>commit(patch(value))}>{#if label==='主题'}<span aria-hidden="true" class="theme-swatch" data-theme-choice={value}></span>{/if}{text}</button>
      {/each}
    </div>
    {#if hint}<div class="field-hint">{hint}</div>{/if}
  </div>
{/snippet}
{#snippet feature(key:string,label:string,hint:string)}
  <div class="set-row"><span class="set-row-text"><span class="set-row-label">{label}</span>
    <span class="field-hint" id={uid+key}>{hint}</span></span>
    <input type="checkbox" class="switch" role="switch" checked={st.features?.[key]===true} data-feature-toggle={key}
      aria-label={label} aria-describedby={uid+key} onchange={e=>toggle(e.currentTarget,key)}/>
  </div>
{/snippet}
<div class="set-head"><div><h2>通用</h2><p class="set-desc">外观和输入习惯。</p></div></div>
<div class="row" hidden={!status&&!failed}><p class="field-hint" role="status">{status}</p>
  <button class="btn" type="button" hidden={!failed} disabled={loading} onclick={reload}>重新读取</button></div>
<section class="set-card appearance"><h3>外观</h3>
  {@render choice('主题',[['system','跟随系统'],['light','浅色'],['dark','深色']],st.theme||'system',theme=>({theme}))}
  {@render choice('界面语言',[['zh-CN','简体中文'],['en','English']],st.language||'zh-CN',language=>({language}),'立即生效。不会翻译你的消息、文件或模型回复。')}
  <div class="field type-control" data-anchor="font">
    <div class="type-heading">
      <label class="field-label" for={uid+'font'}>字体大小</label>
      <button class="link-btn" type="button" disabled={size===14} onclick={()=>setSize(14)}>恢复默认字号</button>
    </div>
    <div class="type-presets" role="group" aria-label="常用字号">
      {#each sizes as [value,label]}
        <button type="button" data-size={value} aria-pressed={size===value} onclick={()=>setSize(value)}>
          <span>{label}</span> <span>{value}</span>
        </button>
      {/each}
    </div>
    <div class="range-row">
      <button class="btn" type="button" disabled={size<=11} aria-label="减小字号" onclick={()=>setSize(size-1)}>−</button>
      <input type="range" id={uid+'font'} aria-label="界面字号" aria-valuetext={size+' px'} min="11" max="20" step="1" class="range" value={size}
        oninput={e=>previewSize(e.currentTarget.valueAsNumber)} onchange={e=>setSize(e.currentTarget.valueAsNumber)}/>
      <button class="btn" type="button" disabled={size>=20} aria-label="增大字号" onclick={()=>setSize(size+1)}>+</button>
      <select data-native class="type-exact" aria-label="选择字号" value={size} onchange={e=>setSize(Number(e.currentTarget.value))}>
        {#each Array.from({length:10},(_,i)=>i+11) as n}
          <option value={n}>{n} px</option>
        {/each}
      </select>
    </div>
    <div class="type-sample" aria-label="字号预览">
      <span><span>对话正文</span> · {size} px</span>
      <span>Bot · {Math.max(11,size-1)} px</span>
      <span class="type-code"><span>代码</span> · {Math.max(11,size-2)} px</span>
    </div>
    <div class="type-reading">
      <span>调整到你觉得舒适的大小，松开滑块后自动保存。</span>
      <code>const fontSize = {size};</code>
    </div>
  </div>
  <div class="field"><span class="field-label">工作台视图</span>
    <button type="button" class="btn" onclick={switchView}>{document.documentElement.dataset.presentation?'切换到经典视图':'切换到新版视图'}</button></div>
  <div class="field">
    <label class="field-label" for={uid+'field'}>主页动态背景</label>
    <select class="input" id={uid+'field'} bind:value={field} onchange={e=>setField(e.currentTarget.value)}>
      {#each fields as [key,label]}<option value={key}>{label}</option>{/each}
    </select>
  </div>
</section>
<section class="set-card"><h3>输入</h3>
  {@render choice('发送方式',[['enter','Enter 发送，Shift+Enter 换行'],['ctrl-enter','Ctrl+Enter 发送，Enter 换行']],st.sendKey||'enter',sendKey=>({sendKey}))}
  {@render choice('运行中发送',[['steer','引导：插入到当前运行中'],['queue','排队：本轮结束后再处理']],st.composer?.whileRunning??'steer',whileRunning=>({composer:{whileRunning}}),'每次发送前仍可在输入框上方临时切换。')}
  {@render choice('引导时待批的操作',[['cancel','作废'],['keep','保留']],st.steer?.pendingApproval??'cancel',pendingApproval=>({steer:{pendingApproval}}),'作废会在引导送达前取消仍待确认的操作。选择保留后，原操作仍可点击。')}
</section>
{#each flags as [title,items]}<section class="set-card"><h3>{title}</h3>
  {#each items as [key,label,hint]}{@render feature(key,label,hint)}{/each}
</section>{/each}
<section class="set-card"><h3>用量</h3>
  <MoneyOptions/>
  <div class="field"><label class="field-label" for={uid+'budget'}>单轮预算（tokens）</label>
    <input class="input narrow" id={uid+'budget'} type="number" required min="0" max="1000000000" step="1" value={st.engine?.turnBudgetTokens??0}
      onchange={e=>{if(e.currentTarget.reportValidity())void commit({engine:{turnBudgetTokens:e.currentTarget.valueAsNumber}});}}/>
    <div class="field-hint">0 表示关闭。达到预算后，下次请求前等待确认。已发出的请求可能超过预算。</div></div>
</section>
<section class="set-card"><h3>上下文</h3>
  {@render feature('promptCacheLayers','提示词缓存分层','分层构建普通对话的提示词。缓存读写量以轮次用量记录为准。')}
  <div class="set-row"><span class="set-row-text"><span class="set-row-label">自动压缩上下文</span><span class="field-hint">接近上下文窗口上限时自动压缩旧内容。</span></span>
    <input type="checkbox" role="switch" class="switch" aria-label="自动压缩上下文" checked={!!st.compaction?.enabled}
      onchange={async e=>{const input=e.currentTarget;if(!await commit({compaction:{enabled:input.checked}}))input.checked=!!st.compaction?.enabled;}}/></div>
  <div class="field"><label class="field-label" for={uid+'threshold'}>触发阈值（%）</label>
    <input class="input narrow" id={uid+'threshold'} type="number" required min="50" max="95" value={st.compaction?.thresholdPercent??80}
      onchange={e=>{if(e.currentTarget.reportValidity())void commit({compaction:{thresholdPercent:e.currentTarget.valueAsNumber}});}}/></div>
</section>
{#if H.api.settingsResource}<SettingsResource {H} kind="general" title="通用预设与恢复" hint="从已保存的外观、输入、预算和压缩设置创建。恢复前会列出差异，不包含权限、审批或密钥。"
  apply={restore} capture={()=>({capture:true})} replaceLabel="用已保存设置替换"/>{/if}
