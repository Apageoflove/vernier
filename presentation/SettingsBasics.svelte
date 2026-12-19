<!-- Permission and role edits, checkpoint retention and product information share host-owned commands. -->
<script lang="ts">
  import {roleTitle} from './agent-mentions.ts';
  import {onMount,untrack} from 'svelte';
  import SettingsResource from './SettingsResource.svelte';
  import ResourceEditor from './ResourceEditor.svelte';
  import SettingsModelSelect from './SettingsModelSelect.svelte';
  import type {Page,Agent,StorageInfo} from './settings-host.ts';
  import {message,preferenceQueue,type Patch,type Preferences} from './settings-state.ts';
  let {H,settings,save,flash,section,version}:Page&{section:string}=$props();
  let st=$derived(settings),confirmed=$derived(settings),sub=$derived(st.subagents??{});
  let pending=$state(false),blocked=$state(false);
  const enqueue=untrack(()=>preferenceQueue(settings,save,view=>{
    st=view.draft;confirmed=view.confirmed;pending=view.pending;blocked=view.blocked;
  },e=>H.toast(message(e),'error')));
  let busy=$state(false),storage=$state.raw<StorageInfo>(),error=$state('');
  let models=$derived.by(()=>{void version;return H.state.models;});
  let filter=$state('');
  let roster=$derived((H.state.agents??[]).filter(a=>[roleTitle(a.name),a.name,a.description,...(a.tools??[])].join(' ').toLowerCase().includes(filter.toLowerCase().trim())));
  let uses=$derived.by(()=>{
    void version;
    const count=new Map<string,number>();
    for(const t of H.state.turns??[])for(const b of t.blocks??[]){
      if(b.kind!=='subagent')continue;
      for(const name of new Set([b.agentType,...(b.abilities??[]).map(a=>a.name)]))
        if(name)count.set(name,(count.get(name)??0)+1);
    }
    return count;
  });
  let floor=$derived(H.state.protectedRootsFloor??[]);
  const levels=[
    ['ask','询问','改文件和运行白名单外的命令前都先确认。'],
    ['auto-edit','自动编辑','项目内改文件直接执行，白名单外的命令先确认。'],
    ['full','减少确认','普通编辑和通过检查的命令直接运行，前序失败可能触发确认。'],
    ['all','全部权限','重新读取目标后，普通编辑不因前序工具报错单独确认。宿主强制审批继续生效。']
  ];
  const labels:Record<string,string>={sqlite:'SQLite 数据库及日志',sessions:'会话记录',checkpoints:'撤销检查点',shadow:'Shell 快照',other:'其他'};
  const licenses=[['ZCode','Apache License 2.0','界面配色、字号体系与交互参考'],['Hermes Agent','MIT','记忆与技能学习流程参考'],
    ['marked','MIT','Markdown 解析'],['DOMPurify','Apache License 2.0 / MPL 2.0','HTML 清理'],['highlight.js','BSD-3-Clause','代码高亮']];
  const sourceText={role:'角色定义固定',settings:'此处覆盖生效',inherit:'跟随对话模型，未指定时使用宿主默认'};
  const commands=[['project-guidance','本项目的授权与学习偏好'],['revoke-session-grants','撤销本会话授权']];
  let available=$state.raw<Record<string,boolean>>({});
  /** Use the actual Composer command in either layout, and respect a cancelled close. */
  function invoke(id:string){
    const control=document.getElementById(id);
    if(!(control instanceof HTMLButtonElement)||control.disabled||!H.settings)return;
    H.settings.close();
    if(!H.settings.isOpen()&&!control.disabled&&control.isConnected)control.click();
  }
  /** Mirror live command eligibility, including conversation changes while the modal is open. */
  function watchCommands(){
    const controls=commands.map(([id])=>document.getElementById(id));
    const sync=()=>{available=Object.fromEntries(controls.map(node=>[node?.id,node instanceof HTMLButtonElement&&!node.disabled]));};
    const observer=new MutationObserver(sync);
    for(const node of controls)if(node)observer.observe(node,{attributes:true,attributeFilter:['disabled']});
    sync();
    return ()=>observer.disconnect();
  }
  /** Never let the editable list remove the fixed platform floor. */
  function extras(roots:string[]=[]){return roots.filter(path=>!floor.includes(path));}
  /** Check the displayed collection and let the host apply its own concurrent-write guard too. */
  async function commitList(patch:Record<string,string[]>,base:string[]){
    const key=Object.keys(patch)[0];
    const latest=(await H.api.bootstrap()).settings;
    const current=key==='protectedRoots'?extras(latest.protectedRoots):latest.commandAllowlist??[];
    if(JSON.stringify(current)!==JSON.stringify(base))throw Error('读取后其他窗口已更改这一组设置。请先保留草稿，再重新打开核对。');
    const saved=await save(patch);
    return {[key]:key==='protectedRoots'?extras(saved.protectedRoots):saved.commandAllowlist??[]};
  }
  /** Capture primitive values at input time, without retaining the event or the live control. */
  function commit(patch:Preferences){enqueue(()=>patch);}
  /** Fixed role definitions take priority over all saved overrides. */
  function source(agent:Agent,override?:string){
    return agent.model&&agent.model!=='inherit'?'role':override?'settings':'inherit';
  }
  /** Clear an explicit override when the role goes back to its inherited default. */
  function modelFor(agent:Agent,id:string|null){
    enqueue(base=>{
      const models={...base.subagents?.models};
      if(id)models[agent.name]=id;else delete models[agent.name];
      return {subagents:{models}};
    });
  }
  /** Merge one role switch with the most recently acknowledged values. */
  function switchRole(agent:Agent,checked:boolean){
    enqueue(base=>{
      const agents={...base.subagents?.agents};
      if(checked===agent.enabledByDefault)delete agents[agent.name];else agents[agent.name]=checked;
      return {subagents:{agents}};
    });
  }
  /** Never send a rounded, empty or out-of-range parallelism value. */
  function limit(input:HTMLInputElement){
    if(!Number.isSafeInteger(input.valueAsNumber)||!input.checkValidity()){
      H.toast('并行上限须为正整数','error');
      input.value=String(sub.maxParallel??8);
    }else commit({subagents:{maxParallel:input.valueAsNumber}});
  }
  /** A mutation is followed by a fresh inventory, even if the write failed. */
  async function inventory(patch?:Patch){
    if(busy)return;
    busy=true;error='';
    try{
      if(patch){try{await H.api.storage(patch);flash('已保存');}catch(e){H.toast(message(e),'error');}}
      storage=await H.api.storage();
    }catch(e){error=message(e);}finally{busy=false;}
  }
  /** Check explicit consent before enabling destructive retention. */
  async function retention(control:HTMLInputElement){
    const enabled=control.checked;
    if(!enabled||await H.confirm({title:'启用自动清理？',body:'持续清理归档满 30 天且无近期活动的会话检查点。清理后无法撤销对应轮次。',ok:'启用',danger:true}))
      await inventory({action:'policy',enabled});
    control.checked=!!storage?.enabled;
  }
  onMount(()=>{
    if(section==='permissions')return watchCommands();
    if(section==='storage')void inventory();
  });
</script>
{#snippet head(title:string,hint='')}
  <div class="set-head"><div><h2>{title}</h2>{#if hint}<p class="set-desc">{hint}</p>{/if}</div></div>
{/snippet}
{#if blocked}
  <div data-dirty="true"><p class="field-error" role="alert">保存冲突，已保留本页未提交的选择。请记下这些选择，重新打开设置后核对。</p></div>
{:else if pending}
  <p class="field-hint" role="status" aria-busy="true">正在保存选择…</p>
{/if}
{#if section==='permissions'}
  {@render head('权限','会话授权只作用于当前会话。默认档位用于新对话。')}
  <section class="set-card"><h3>当前会话</h3><div class="row">
    {#each commands as [id,label]}
      <button type="button" class="btn" disabled={!available[id]} onclick={()=>invoke(id)}>{label}</button>
    {/each}
  </div></section>
  <section class="set-card"><h3>默认权限</h3><div class="perm-cards" role="radiogroup" aria-label="默认权限">
    {#each levels as [id,label,hint]}
      <button type="button" role="radio" class="perm-card" class:on={st.permission===id} aria-checked={st.permission===id}
        onclick={()=>commit({permission:id})}><strong>{label}</strong><span>{hint}</span></button>
    {/each}
  </div></section>
  <section class="set-card"><h3>命令白名单</h3><p class="field-hint">允许匹配前缀的命令直接运行。保存前请检查每一项。</p>
    <ResourceEditor field="commandAllowlist" initial={settings.commandAllowlist??[]} save={commitList}/></section>
  <section class="set-card"><h3>受保护目录</h3><p class="field-hint">系统固定目录受保护，无法移除。下方可以追加绝对路径。</p>
    <div class="allow-list">{#each floor as path}<span class="allow-chip mono" title="系统目录，固定受保护">{path}</span>{:else}<span class="muted">无</span>{/each}</div>
    <ResourceEditor field="protectedRoots" initial={extras(settings.protectedRoots)} {floor} save={commitList}/></section>
  <section class="set-card"><h3>命令行</h3><div class="field"><span class="field-label">Shell</span>
    <div class="seg" role="radiogroup" aria-label="Shell">{#each [['powershell','PowerShell'],['bash','Bash（Git Bash）']] as [id,label]}
      <button type="button" role="radio" class:on={(st.shell??'powershell')===id} aria-checked={(st.shell??'powershell')===id} onclick={()=>commit({shell:id})}>{label}</button>
    {/each}</div><div class="field-hint">Bash 需要本机存在 Git Bash。</div></div></section>
{:else if section==='agents'}
  {@render head('子代理','让模型把独立的子任务交给隔离的子会话处理。')}
  {#if H.api.settingsResource}<SettingsResource {H} kind="role" title="角色副本" hint="保存内置角色的来源、正文指纹、工具与技能清单和说明。副本是草稿，不会加入可派发角色或修改内置文件。"/>{/if}
  <section class="set-card"><h3>选角色与配模型</h3>
    <p class="field-hint">启用角色只让它可以接任务，实际派给谁看本轮记录。角色固定模型优先，其次是手动配置。都未指定时，Auto 按子代理能力和任务匹配模型，手动模式沿用父会话或宿主默认。</p>
    <p class="field-hint">监督子任务另按监督策略升档。主对话中断后，可在出现“使用备用模型”时选择接续模型。</p>
  </section>
  <section class="set-card">
    {#each [['enabled','启用子代理','关闭后模型只能自己完成全部工作。'],['verifyGate','完成前强制验证','一轮改了 3 个以上文件、公共接口、持久化数据或安全逻辑时，没拿到 verify 的 PASS 就提醒模型运行一次 verify，并把本轮标为“未验证”。']] as [key,label,hint]}
      <div class="set-row"><span class="set-row-text"><span class="set-row-label">{label}</span><span class="field-hint">{hint}</span></span>
        <input type="checkbox" class="switch" role="switch" aria-label={label} checked={(key==='enabled'?sub.enabled:sub.verifyGate)!==false}
          onchange={e=>commit({subagents:{[key]:e.currentTarget.checked}})}/></div>
    {/each}
    <div class="field"><label class="field-label" for="settings-agent-limit">会话并行上限</label>
      <input id="settings-agent-limit" type="number" min="1" max={Number.MAX_SAFE_INTEGER} step="1" value={sub.maxParallel??8} aria-label="会话并行上限" onchange={e=>limit(e.currentTarget)}/>
      <div class="field-hint">默认 8。会话满额时，新的 Agent 委派立即返回错误，已有任务继续运行。并行写入最多 3 个，且文件归属不能重叠。</div></div>
  </section>
  <section class="set-card"><h3>子代理如何运行</h3>
    <p class="field-hint">Auto 可以直接调度子代理。用 @subagent:implement 点名，追加 @subagent:test-writer 让同一位子代理兼顾测试。主模型通过 Agent 工具委派任务时也使用同一份角色定义。子会话从角色定义、工作目录和委派说明开始，主模型需交代目标、背景、范围和验收条件。子代理不能直接查看主对话历史、询问用户或再次委派。</p>
    <p class="field-hint">基础工具来自角色定义，shell 使用设置中的终端。子代理权限最多与主对话相同。询问模式会移除 edit 和 write。只读轮次和未获完全权限的项目角色仅保留 read、grep、find 和 ls。并行写入必须声明各自负责的文件。</p>
    <p class="field-hint">对话卡片显示运行状态、模型和委派原因。打开卡片查看执行步骤。子代理报告返回主模型，由主模型作出最终判断和回复。</p>
  </section>
  <section class="set-card"><h3>子代理列表</h3><div class="override-list">
    <div class="role-filter"><strong>能力图鉴 · {roster.length}</strong>
      <input type="search" aria-label="搜索子代理" class="input" bind:value={filter} placeholder="按名称、用途或工具筛选"/>
    </div>
    {#each roster as agent (agent.name)}
      {@const override=sub.models?.[agent.name]}
      {@const kind=source(agent,confirmed.subagents?.models?.[agent.name])}
      {@const chosen=kind==='role'?agent.model:override}
      {@const missing=chosen&&!models.some(m=>m.id===chosen)}
      <div class="set-card agent-row" data-model-source={kind}>
        <div class="set-row"><span class="set-row-text"><span>{#if roleTitle(agent.name)}<strong>{roleTitle(agent.name)}</strong>　{/if}<span class="set-row-label mono">{agent.name}</span></span> <small>当前会话记录 {uses.get(agent.name)??0} 次</small>
          <span class="field-hint">{agent.source==='built-in'?'内置':agent.source==='user'?'自定义':'项目'} · {agent.enabledByDefault?'默认开启':'默认关闭'}
            {#if agent.modelHint} · {agent.modelHint==='fast'?'建议用便宜快速的模型':agent.modelHint==='inherit'?'可自动选型或沿用对话模型':'模型提示 '+agent.modelHint}{/if}</span></span>
          <input type="checkbox" class="switch" role="switch" aria-label={'启用 '+agent.name}
            checked={sub.agents?.[agent.name]??agent.enabledByDefault} onchange={e=>switchRole(agent,e.currentTarget.checked)}/></div>
        <p class="field-hint">{agent.description}</p><p class="field-hint">定义中的工具：{agent.tools?.join('、')||'无'}（运行时按权限规则筛选）</p>
        <p class="field-hint">模型来源：{missing&&kind!=='role'?'手动配置待核实':sourceText[kind]}</p>
        {#if missing}<p class="field-error">当前目录未找到 {chosen}。指定模型不可用时会停止委派，不会自动换成父会话模型。</p>{/if}
        {#if kind==='role'}<p class="field-hint">模型由定义文件指定：{agent.model}</p>
        {:else}<SettingsModelSelect {models} value={override} label="模型" empty="跟随对话模型" onchange={id=>modelFor(agent,id)}/>{/if}
      </div>
    {:else}<p class="muted">{filter?'未找到匹配的能力。':'没有读到子代理定义。'}</p>{/each}
  </div></section>
{:else if section==='storage'}
  {@render head('存储',storage?.runtime)}
  {#if error}<p class="field-error" role="alert">{error}</p><button class="btn" type="button" onclick={()=>inventory()}>重新读取</button>
  {:else if storage}
    <section class="set-card"><h3>运行目录占用</h3>{#each Object.entries(storage.bytes) as [key,bytes]}<p>{labels[key]??key}　{bytes.toLocaleString()} 字节</p>{/each}</section>
    <section class="set-card"><h3>检查点保留</h3><div class="set-row"><span class="set-row-text"><span class="set-row-label">自动清理归档满 30 天的检查点</span><span class="field-hint">每小时检查。清理后，这些轮次将无法撤销。</span></span>
      <input type="checkbox" class="switch" role="switch" aria-label="自动清理归档满 30 天的检查点" checked={storage.enabled} disabled={busy} onchange={e=>retention(e.currentTarget)}/></div></section>
    <section class="set-card"><h3>已归档会话</h3>{#each storage.archived as row}
      <div class="set-row"><span>{row.title}{row.expired?'（归档满 30 天）':''}</span><button type="button" class="btn sm" disabled={busy}
        onclick={async()=>{if(await H.confirm({title:'清理这个会话的检查点？',body:'“'+row.title+'”的历史轮次将无法撤销。聊天记录会保留。',ok:'清理',danger:true}))await inventory({action:'clean',id:row.id,updatedAt:row.updatedAt});}}>清理检查点</button></div>
    {/each}</section>
  {:else}<div class="loading">正在读取…</div>{/if}
{:else}
  {@render head('关于')}
  <section class="set-card"><div class="about-brand"><span class="brand-mark big" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
  <polygon points="5.5,6.5 8.5,6.5 17.5,25.5 14.5,25.5" fill="currentColor"/>
  <rect x="20.5" y="12.5" width="1.5" height="13" fill="currentColor" fill-opacity="0.72"/>
  <rect x="23.5" y="6.5" width="3" height="3" fill="currentColor"/>
</svg></span><div><strong>VERNIER</strong><details><summary>应用标识</summary>Trutina Harness</details><div class="muted mono">版本 {H.state.version||'未知'}</div></div></div></section>
  <section class="set-card"><h3>严格模式</h3><p class="field-hint">需要开工规格、红灯基线和独立验收的任务，请使用原来的严格模式工作台。</p>
    <button type="button" class="btn" onclick={()=>window.open('/classic/#key='+encodeURIComponent(H.key()),'_blank','noopener')}>打开严格模式工作台</button></section>
  <section class="set-card"><h3>开源许可</h3><ul class="lic-list">{#each licenses as [name,license,hint]}
    <li><strong>{name}</strong><span class="tag">{license}</span><span class="muted">{hint}</span></li>{/each}</ul>
    <p class="field-hint">图标为本项目自绘。第三方许可文本见 workbench/vendor/。</p></section>
{/if}
