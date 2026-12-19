<!-- One plugin and its unsaved fields. A successful mutation refreshes the catalog and clears all input values. -->
<script lang="ts">
  import PluginPanel from './PluginPanel.svelte';
  import {connection,failure,groupFor,safety,serviceArtwork,status,type Change,type Connection,type Plugin,type PluginHost,type Run} from './plugin-catalog.ts';

  let {H,p,open=false,hidden,busy,run,replace}:{
    H:PluginHost;p:Plugin;open?:boolean;hidden:boolean;busy:boolean;run:Run;
    replace:(items:Plugin[],id:string,message:string)=>void
  }=$props();
  const group=$derived(groupFor(p.id)),art=$derived(serviceArtwork.get(p.id)??[]);
  const size=$derived(p.id==='github'?24:p.id==='blender'?36:32);
  const uid=$props.id();
  let values=$state<Record<string,string>>({}),mcp=$state<Connection>({mode:'keep',program:'',args:'',url:'',raw:''});
  let feedback=$state(''),stderr=$state('');

  /** Keep the host's vector fallback available until a theme-specific icon has loaded. */
  function glyph(node:HTMLElement){
    node.prepend(H.icon(group.glyph));
  }
  /** Omit unchanged empty fields, especially credentials that the host never returns. */
  function config(){
    return Object.fromEntries(p.fields.map(f=>[f.key,f.key==='url'?connection(mcp,f.label):(values[f.key]??'').trim()])
      .filter(([,value])=>value));
  }
  /** Installation and enabling require explicit trust. Uninstall also needs a separate confirmation. */
  function change(name:Change){
    return run(async current=>{
      if(name==='uninstall'&&!window.confirm('卸载 '+p.title+' 并清除该插件配置？'))return;
      const trust=name==='install'||name==='enable';
      const result=await H.api.plugin(name,{id:p.id,...(trust?{trust:true as const}:{}),...(trust||name==='configure'?{config:config()}:{})});
      if(current())replace(result,p.id,p.title+' · '+(name==='configure'?'配置已保存':name==='uninstall'?'已卸载':'状态已更新'));
    });
  }
  /** Discovery changes server-side definitions. Read them back, including diagnostic output on failure. */
  function discover(){
    return run(async current=>{
      feedback='正在连接…';stderr='';
      try{
        const {tools}=await H.api.plugin('test',{id:p.id});
        if(!current())return;
        const items=await H.api.plugins();
        if(current())replace(items,p.id,'已发现 '+tools.length+' 项启用工具');
      }catch(e){
        if(!current())return;
        feedback=failure(e);
        const row=(await H.api.plugins()).find(item=>item.id===p.id);
        if(current())stderr=row?.lastStderr??'';
      }
    });
  }
  /** Adjust just one tool while retaining all other opt-outs. */
  function toggleTool(name:string,disabled:boolean){
    return run(async current=>{
      const disabledTools=disabled?p.disabledTools.filter(tool=>tool!==name):[...p.disabledTools,name];
      const result=await H.api.plugin('configure',{id:p.id,disabledTools});
      if(current())replace(result,p.id,name+' · '+(disabled?'已启用':'已停用'));
    });
  }
</script>

<details class="market-card" data-plugin={p.id} bind:open {hidden}>
  <summary>
    <span class="market-icon" aria-hidden="true" use:glyph>
      {#each art as file,i}
        <img class={'market-icon-'+(art.length===1?'single':i===0?'light':'dark')} alt="" width={size} height={size}
          onload={e=>e.currentTarget.classList.add('market-icon-ready')} src={'/assets/marketplace/'+file}/>
      {/each}
    </span>
    <span class="market-summary"><strong>{p.title}</strong></span>
    <span class="market-state" data-state={status(p)}>{status(p)}</span>
  </summary>
  <div class="market-detail">
    <p class="market-meta">{group.name} · {p.source}</p><p>{p.description||p.detail}</p>
    {#if p.description&&p.detail&&p.description!==p.detail}<pre>{p.detail}</pre>{/if}
    {#each p.fields as f,i (f.key)}
      {@const configured=p.configured.includes(f.key)}
      {#if f.key==='url'}
        <div class="market-config">
          <label class="field" for={uid+'-mode'}><span class="field-label">MCP 连接方式</span>
            <select class="input" id={uid+'-mode'} bind:value={mcp.mode}>
              <option value="keep">{configured?'保留当前连接':'请选择连接方式'}</option>
              <option value="http">本地 HTTP 或 HTTPS 服务</option><option value="stdio">本机程序 (stdio)</option>
              <option value="advanced">高级配置（原始值）</option>
            </select>
          </label>
          <label class="field" hidden={mcp.mode!=='http'} for={uid+'-url'}><span class="field-label">MCP 服务地址</span>
            <input class="input" type="url" autocomplete="off" spellcheck="false" id={uid+'-url'} placeholder="http://127.0.0.1:端口/mcp" bind:value={mcp.url}/>
            <span class="field-hint">仅接受回环地址。</span>
          </label>
          <div hidden={mcp.mode!=='stdio'}>
            <label class="field" for={uid+'-program'}><span class="field-label">程序路径</span>
              <input class="input" autocomplete="off" spellcheck="false" id={uid+'-program'} placeholder="可执行程序的绝对路径" bind:value={mcp.program}/></label>
            <label class="field" for={uid+'-args'}><span class="field-label">参数（可选）</span>
              <textarea class="input" rows="3" spellcheck="false" id={uid+'-args'} bind:value={mcp.args}></textarea>
              <span class="field-hint">每行一个参数，空格保留在同一个参数中。需要空参数时可使用高级配置。</span>
            </label>
          </div>
          <label class="field" hidden={mcp.mode!=='advanced'} for={uid+'-raw'}><span class="field-label">MCP 原始配置</span>
            <textarea class="input" rows="3" spellcheck="false" id={uid+'-raw'} bind:value={mcp.raw}></textarea>
            <span class="field-hint">可填回环 URL，或填 JSON 字符串数组。数组首项为程序绝对路径。</span>
          </label>
        </div>
      {:else}
        <label class="field" for={uid+'-f'+i}><span class="field-label">{f.label}</span>
          <input class="input" id={uid+'-f'+i} type={f.secret?'password':'text'} maxlength="8192" autocomplete="off" spellcheck="false"
            placeholder={configured?'已配置，留空保留':'尚未配置'} bind:value={values[f.key]}/>
        </label>
      {/if}
    {/each}
    {#if !p.installed||!p.enabled}<p class="market-meta">启用前请核对来源与权限。{safety}</p>{/if}
    <div class="market-actions">
      {#if !p.installed}
        <button type="button" class="btn" disabled={busy} onclick={()=>change('install')}>信任并安装</button>
      {:else}
        {#if p.fields.length}<button type="button" class="btn" disabled={busy} onclick={()=>change('configure')}>保存配置</button>{/if}
        <button type="button" class="btn" disabled={busy} onclick={()=>change(p.enabled?'disable':'enable')}>{p.enabled?'停用':'信任并启用'}</button>
        {#if p.enabled&&!p.localPanel}<button type="button" class="btn" disabled={busy} onclick={discover}>发现工具</button>{/if}
        <button type="button" class="btn" disabled={busy} onclick={()=>change('uninstall')}>卸载并清除配置</button>
      {/if}
    </div>
    {#if p.installed&&!p.localPanel}
      <p class="market-meta">{p.definitionTokens==null?'尚未发现工具':'已启用 '+p.toolCount+' 项 · 全量定义约 '+p.definitionTokens+' tokens（按 UTF-8 字节数估算）'}</p>
      {#if p.lastStderr}<pre>{p.lastStderr}</pre>{/if}
      <div class="market-actions">
        {#each p.toolNames as name}
          {@const disabled=p.disabledTools.includes(name)}
          <button type="button" class="btn" disabled={busy} onclick={()=>toggleTool(name,disabled)}>{disabled?'启用 ':'停用 '}{name}</button>
        {/each}
      </div>
    {/if}
  </div>
  {#if p.localPanel&&p.installed&&p.enabled}
    {#if open&&!hidden}<PluginPanel {H} id={p.id} {run} {busy}/>{/if}
  {:else}
    <div class="market-feedback" role="status">{feedback}{#if stderr}<pre>{stderr}</pre>{/if}</div>
  {/if}
</details>
