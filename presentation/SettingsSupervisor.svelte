<!-- Global policy drafts, mode changes and path grants have distinct revision and scope checks. -->
<script lang="ts">
  import {onMount,untrack} from 'svelte';
  import SettingsResource from './SettingsResource.svelte';
  import SettingsModelSelect from './SettingsModelSelect.svelte';
  import type {Page} from './settings-host.ts';
  import {codingConversation,conflict,lines,message,policyBody,writerPaths,type Patch,type Policy} from './settings-state.ts';
  let {H,dirty,version}:Page=$props();
  const conversation=untrack(()=>{const c=codingConversation(H.state);return c?{...c}:null;});
  let confirmed=$state.raw<Policy>(),revision=$state<number|null>(null),draft=$state<Policy>();
  let allow=$state(''),families=$state(''),status=$state(''),blocked=$state(false),busy=$state(false),changed=$state(false);
  let paths=$state(''),pathCount=$state(0),grantRevision=$state<number|null>(null),grantMessage=$state(''),grantBusy=$state(false),grantBlocked=$state(false),grantDirty=$state(false);
  let mode=$state<boolean>(),modeStatus=$state(''),switching=$state(false);
  let models=$derived.by(()=>{void version;return H.state.models;});
  let allowed=$derived([...new Set(lines(allow))].filter(id=>id!=='inherit'));
  $effect(()=>{dirty(changed||grantDirty);});
  /** Preserve the confirmed summary while staging an optional policy preset. */
  function fill(policy:Policy){
    draft={...policy,tierModels:{...policy.tierModels}};
    allow=policy.modelAllowlist.join('\n');
    families=Object.entries(policy.modelFamilies??{}).map(pair=>pair.join(' ')).join('\n');
  }
  /** Never submit a stale revision again after a conflict. */
  async function policyRequest(write=false){
    if(busy||(write&&(blocked||revision===null||!draft)))return;
    busy=true;status='';
    try{
      const result=await H.api.supervisorPolicy(write?{expectedRevision:revision,...policyBody(draft!,allow,families)}:undefined);
      revision=result.revision;blocked=revision===null;
      if(blocked){status='已保存的数据无法读取。';draft=undefined;return;}
      confirmed=result.policy;fill(result.policy);changed=false;
      if(write)status='策略已保存，后续派发按新策略校验。';
    }catch(error){
      blocked=!write||conflict(error);
      status=message(error)+(blocked?'。重新读取会替换当前表单。':'');
    }finally{busy=false;}
  }
  /** Both project and conversation identity must still match the snapshot displayed in this panel. */
  function currentId(){
    const current=codingConversation(H.state);
    if(!conversation||current?.id!==conversation.id||current.project!==conversation.project)
      throw Error('当前编程对话已切换，请重新打开监督策略。');
    return conversation.id;
  }
  /** Mode is independent of grants and does not authorize writing. */
  async function modeRequest(write=false){
    if(switching)return;
    switching=true;
    try{
      const result=await H.api.supervisorMode(currentId(),write?{enabled:!mode}:undefined);
      currentId();mode=result.enabled;modeStatus=write?'下一轮生效。':'';
    }catch(error){modeStatus=message(error);}finally{switching=false;}
  }
  /** Writer grants always use a separate server revision. Empty paths explicitly revoke the grant. */
  async function grants(write=false){
    if(grantBusy||(write&&(grantBlocked||grantRevision===null)))return;
    grantBusy=true;grantMessage='';
    try{
      const result=await H.api.supervisorWriterGrant(currentId(),write?{expectedRevision:grantRevision,paths:writerPaths(paths)}:undefined);
      currentId();grantRevision=result.revision;grantBlocked=grantRevision===null;
      if(grantBlocked){grantMessage='已保存的数据无法读取。';return;}
      paths=result.paths.join('\n');pathCount=result.paths.length;grantDirty=false;
      if(write)grantMessage='授权已保存。';
    }catch(error){grantBlocked=!write||conflict(error);grantMessage=message(error)+(grantBlocked?'。重新读取会替换当前表单。':'');}
    finally{grantBusy=false;}
  }
  /** Loading an unconfirmed policy never changes the revision or any grants. */
  function preset(value:Patch){
    if(!window.confirm('用预设替换当前表单？保存监督策略前不会生效。'))return '已取消。';
    fill(value as Policy);changed=true;
    return status='已填入预设，尚未生效。请核对后保存监督策略。';
  }
  onMount(()=>{void policyRequest();if(conversation){void modeRequest();void grants();}});
</script>
<div class="set-head"><div><h2>监督策略</h2><p class="set-desc">配置监督子任务的路由、资源上限和写入授权。</p></div></div>
<section class="set-card"><h3>全局策略</h3>
  {#if draft&&confirmed}
    <form onsubmit={e=>{e.preventDefault();void policyRequest(true);}} oninput={()=>changed=true} aria-busy={busy} inert={busy} data-dirty={changed}>
      <p class="field-hint">{revision===0?'默认值，尚未保存':'已保存'} · {confirmed.mode==='auto'?'自动':'锁定'} · 白名单 {confirmed.modelAllowlist.length} 个模型 · 并行 {confirmed.maxParallel} · 会话 {confirmed.sessionTokenLimit} tokens · 单任务 {confirmed.childDurationMs/1000} 秒 · {confirmed.costCeilingUSD==null?'未设费用上限':'费用上限 '+confirmed.costCeilingUSD+' USD'}</p>
      <p class="field-hint">默认分工为 T1 探索、T2 写入、T3 核验。锁定时保持所选档位。自动模式下，失败信号、白名单和预算都允许时，每个子任务最多升一档，T3 已到顶。主会话的备用模型只用于接续对话。</p>
      {#if !allowed.length}<p class="field-error">白名单为空，暂时无法派发监督子任务。</p>{/if}
      <div class="field"><label class="field-label" for="super-mode">执行模式</label><select class="input" id="super-mode" bind:value={draft.mode}>
        <option value="locked">锁定（默认）</option><option value="auto">自动</option></select></div>
      <SettingsModelSelect {models} label="添加模型" empty="选择要加入白名单的模型" onchange={id=>{if(id&&!allowed.includes(id)){allow=[...lines(allow),id].join('\n');changed=true;}}}/>
      <div class="field"><label class="field-label" for="super-allow">模型白名单</label><textarea id="super-allow" class="input mono" rows="4" bind:value={allow}></textarea>
        <div class="field-hint">每行填写一个完整的模型 ID，区分大小写。跟随对话模型时，该模型也必须在白名单内。</div></div>
      {#each Object.entries(draft.tierModels) as [tier,selected]}
        <div class="field"><label class="field-label" for={'super-'+tier}>{tier} 模型</label>
          <select class="input" id={'super-'+tier} value={selected} onchange={e=>{if(draft)draft.tierModels[tier]=e.currentTarget.value;changed=true;}}>
            <option value="inherit">跟随对话模型</option>{#each allowed as id}<option value={id}>{id}</option>{/each}
            {#if selected!=='inherit'&&!allowed.includes(selected)}<option value={selected}>{selected}（已移出白名单）</option>{/if}
          </select></div>
      {/each}
      <div class="field"><label class="field-label" for="super-families">独立核验模型族</label><textarea class="input mono" id="super-families" rows="3" bind:value={families}></textarea>
        <div class="field-hint">每行填写白名单模型 ID、一个空格和模型族。指向同一模型族的别名使用同一名称。</div></div>
      <div class="field"><label class="field-label" for="super-parallel">最大并行数</label><select class="input" id="super-parallel" bind:value={draft.maxParallel}>
        {#each [3,4,5] as n}<option value={n}>{n}</option>{/each}</select></div>
      <div class="field"><label class="field-label" for="super-tokens">会话 Token 预算</label>
        <input id="super-tokens" class="input" type="number" min="1" max="1000000" required bind:value={draft.sessionTokenLimit}/>
        <div class="field-hint">按预留额度派发，按供应商返回的实际用量结算。1 至 1,000,000。</div></div>
      <div class="field"><label class="field-label" for="super-duration">单个子任务最长时长（毫秒）</label>
        <input id="super-duration" class="input" type="number" min="1000" max="1800000" required bind:value={draft.childDurationMs}/></div>
      <div class="field"><label class="field-label" for="super-cost">会话费用上限（USD，可选）</label>
        <input id="super-cost" class="input" type="number" min="0" step="any" bind:value={draft.costCeilingUSD}/>
        <div class="field-hint">留空表示不设费用上限。设置上限后，费用无法估算时将阻止派发。</div></div>
      <div class="row"><button class="btn primary" type="submit" disabled={busy||blocked}>保存监督策略</button></div>
    </form>
    {#if H.api.settingsResource}<SettingsResource {H} kind="policy" title="监督策略预设" hint="以已保存的全局策略建立快照，不包含会话写入授权。载入后仍需核对并保存监督策略。"
      capture={()=>({sourceRevision:revision})} replaceLabel="用已保存策略替换" applyLabel="载入表单" apply={preset}/>{/if}
  {:else if busy}<div class="loading">正在读取…</div>{/if}
  <p class="field-hint" role="status">{status}</p>
  {#if blocked}<button type="button" class="btn" onclick={()=>policyRequest()}>重新读取</button>{/if}
</section>
{#if conversation}
  <section class="set-card"><h3>当前对话模式</h3><div class="row">
    <span class="field-hint">{mode===undefined?switching?'正在读取对话模式…':'模式未知':mode?'当前为总管模式':'当前为编程模式'}</span>
    <button class="btn" type="button" disabled={switching} onclick={()=>modeRequest(mode!==undefined)}>{mode===undefined?'重新读取':mode?'切回编程模式':'切到总管模式'}</button>
    <span class="field-hint" role="status">{modeStatus}</span></div>
    <p class="field-hint">总管负责拆分任务、派发和安排独立核验。切换只影响本对话的下一轮，不会授予写入权限。</p></section>
{/if}
<section class="set-card"><h3>当前编程对话的写入授权</h3>
  {#if !conversation}<p class="muted">请先打开一个已有项目的编程对话。写入授权只能由你在此设置。</p>
  {:else if grantRevision!==null}
    <form onsubmit={e=>{e.preventDefault();void grants(true);}} inert={grantBusy} aria-busy={grantBusy} data-dirty={grantDirty}>
      <p>{conversation.title||'未命名对话'}</p><p class="field-hint mono">{conversation.project}</p>
      <p class="field-hint">{pathCount?'本对话已授权 '+pathCount+' 条路径。':'本对话尚未授权写入路径。'}</p>
      <p class="field-hint">保存路径授权后，写入子任务才能在隔离工作树内修改获准路径。完成后可手动交接到编程对话审阅。模型无法发起或修改授权。</p>
      <div class="field"><label for="super-paths" class="field-label">允许写入的项目相对路径</label>
        <textarea id="super-paths" class="input mono" rows="4" placeholder="例如 src/main.ts" bind:value={paths} oninput={()=>grantDirty=true}></textarea>
        <div class="field-hint">每行一个明确的文件或目录路径。留空后保存即可撤销全部授权。</div></div>
      <div class="row"><button class="btn primary" type="submit" disabled={grantBusy||grantBlocked}>保存写入授权</button></div>
    </form>
  {/if}
  <p class="field-hint" role="status">{grantMessage}</p>
  {#if grantBlocked}<button type="button" class="btn" onclick={()=>grants()}>重新读取</button>{/if}
</section>
