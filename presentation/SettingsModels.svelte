<!-- Main model, provider catalog and proxy preferences stay attached to the existing host APIs. -->
<script lang="ts">
  import {onMount} from 'svelte';
  import SettingsModelSelect from './SettingsModelSelect.svelte';
  import SettingsProvider from './SettingsProvider.svelte';
  import {message} from './settings-state.ts';
  import {templatesFor,type Template,type Provider} from './settings-provider.ts';
  import type {Page,ProxyInfo} from './settings-host.ts';
  let {H,save,flash,settings,dirty,version}:Page=$props();
  let providers=$state.raw<Provider[]>(),templates=$state.raw<Template[]>([]),error=$state(''),editing=$state.raw<{source?:Provider;copy:boolean}>();
  let proxy=$state<ProxyInfo>(),proxyError=$state(''),savingProxy=$state(false);
  let refreshed=$state(0),refreshing=$state(false),primary=$derived(settings.defaultModelId);
  let catalog=$derived.by(()=>{void refreshed;void version;return [...H.state.models];});
  let tests=$state<Record<string,{running:boolean;ok?:boolean;summary?:string;models?:string[]}>>({});
  /** Fetch the current catalog without treating discovery failures as a successful refresh. */
  async function refresh(){
    refreshing=true;
    try{
      const result=await H.api.refreshModels();H.state.models=result.models??[];refreshed++;H.composer.sync();
      if(result.error)H.toast(result.error,'warning');else flash('已刷新');
    }catch(e){H.toast(message(e),'error');}finally{refreshing=false;}
  }
  /** Keep the confirmed choice on a conflict. */
  async function choose(id:string|null){
    try{primary=(await save({defaultModelId:id})).defaultModelId;}catch(e){H.toast(message(e),'error');}
  }
  /** Failure in one independent card must not block another card from rendering. */
  async function loadProviders(){
    error='';
    try{const data=await H.api.providers();providers=data.providers??[];templates=templatesFor(data.templates);}
    catch(e){error=message(e);}
  }
  /** Clear private form state on either exit path. */
  function finish(rows?:Provider[]){
    if(rows)providers=rows;
    editing=undefined;dirty(false);tests={};
  }
  /** Provider deletion is a separate, explicitly confirmed action. */
  async function remove(p:Provider){
    if(!await H.confirm({title:'删除服务商',body:'删除“'+p.name+'”？使用它的对话需要改用其他模型。',ok:'删除',danger:true}))return;
    try{finish((await H.api.deleteProvider(p.id)).providers??[]);flash('已删除');}catch(e){H.toast(message(e),'error');}
  }
  /** Record the result next to the tested provider rather than a subsequent selection. */
  async function test(id:string){
    tests[id]={running:true};
    try{
      const result=await H.api.testProvider(id);
      tests[id]={running:false,ok:result.ok,summary:(result.ok?'连接成功':'连接失败')+(result.detail?'：'+result.detail:''),models:result.models};
    }catch(e){tests[id]={running:false,ok:false,summary:message(e)};}
  }
  /** Use the host-resolved proxy, including any normalized URL. */
  async function readProxy(){
    proxyError='';
    try{proxy=await H.api.proxy();}catch(e){proxyError=message(e);}
  }
  /** Wait for a complete custom address and roll back rejected values to the host snapshot. */
  async function persist(){
    if(!proxy||savingProxy)return;
    const {mode,url,magpie}=proxy.setting;
    if(mode==='custom'&&!url.trim())return;
    savingProxy=true;
    try{const result=await H.api.saveProxy({mode,url:url.trim(),magpie});proxy.setting=result.setting;flash('已保存');}
    catch(e){H.toast(message(e),'error');await readProxy();}finally{savingProxy=false;}
  }
  onMount(()=>{void loadProviders();void readProxy();});
</script>
<div class="set-head"><div><h2>模型</h2><p class="set-desc">Auto 使用 Magpie 中已勾选的模型，以及下方单独授权的其他中转和厂商直连模型。优先使用套餐额度，其次免费，最后按量付费。</p></div></div>
<section class="set-card"><h3>默认模型</h3>
  <SettingsModelSelect models={catalog} label="新对话默认使用" empty="自动选择" value={primary} onchange={choose}/>
  <div class="row"><button type="button" class="btn" disabled={refreshing} onclick={refresh}>刷新模型列表</button><span class="muted">共 {catalog.length} 个可用模型</span></div>
</section>
<section class="set-card" data-anchor="providers">
  <div class="card-title-row"><h3>自定义服务商</h3><button type="button" class="btn primary" disabled={!!editing} onclick={()=>editing={copy:false}}>添加服务商</button></div>
  <div class="provider-list">
    {#if editing}<SettingsProvider {H} {templates} {dirty} {flash} source={editing.source} copy={editing.copy} done={finish} cancel={()=>finish()}/>
    {:else if error}<p class="field-error" role="alert">{error}</p><button type="button" class="btn" onclick={loadProviders}>重新读取</button>
    {:else if !providers}<div class="loading">正在读取…</div>
    {:else}
      {#each providers as p (p.id)}
        {@const result=tests[p.id]}
        <div class="provider-item" class:disabled={p.enabled===false}>
          <div class="provider-main"><strong>{p.name}</strong><span class="tag">{p.template}</span>
            {#if p.enabled===false}<span class="tag">已停用</span>{/if}
            <span class="muted mono provider-url">{p.baseUrl}</span><span class="muted">{p.models?.length?p.models.length+' 个模型':'自动获取模型'}</span></div>
          <div class="provider-actions">
            <button class="btn sm" type="button" disabled={!!result?.running} onclick={()=>test(p.id)}>测试连接</button>
            <button class="btn sm" type="button" title="不复制连接地址、密钥和请求头" onclick={()=>editing={source:p,copy:true}}>复制配置</button>
            <button class="btn sm" type="button" onclick={()=>editing={source:p,copy:false}}>编辑</button>
            <button class="btn sm danger" type="button" onclick={()=>remove(p)}>删除</button>
          </div>
          <div class="provider-result" role="status">
            {#if result?.running}<span class="muted">正在测试…</span>
            {:else if result}<div class={result.ok?'ok-text':'field-error'}>{result.summary}</div>
              {#if result.models?.length}<div class="muted mono">发现 {result.models.length} 个模型：{result.models.slice(0,12).join('、')}{result.models.length>12?'…':''}</div>{/if}
            {/if}
          </div>
        </div>
      {:else}<p class="muted">可添加其他中转或厂商直连。填写接口地址和密钥，在第 3 步选择模型及 Auto 计费方式。</p>{/each}
    {/if}
  </div>
</section>
<section class="set-card" data-anchor="proxy"><h3>网络代理</h3><div class="proxy-card" inert={savingProxy}>
  {#if proxyError}<p class="field-error">{proxyError}</p><button class="btn" type="button" onclick={readProxy}>重新读取</button>
  {:else if proxy}
    <p class="field-hint">只用于自定义服务商（测试连接、获取模型和对话）。本机和局域网地址始终直连。</p>
    <div class="field"><span class="field-label">模式</span><div class="seg" role="radiogroup" aria-label="代理模式">
      {#each [['system','跟随系统代理'],['none','不使用'],['custom','自定义']] as [id,label]}
        <button type="button" role="radio" aria-checked={proxy.setting.mode===id} class:on={proxy.setting.mode===id}
          onclick={()=>{if(proxy){proxy.setting.mode=id;void persist();}}}>{label}</button>
      {/each}</div></div>
    <div class="field-hint proxy-system">{proxy.system.source==='none'?'系统当前没有设置代理':'系统代理：'+proxy.system.server+'（'+(proxy.system.source==='registry'?'Windows 设置':'环境变量')+'）'}</div>
    <div class="field" hidden={proxy.setting.mode!=='custom'}><label class="field-label" for="proxy-url">代理地址</label>
      <input id="proxy-url" class="input mono proxy-url" placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080" bind:value={proxy.setting.url} onchange={persist}/></div>
    <div class="set-row"><span class="set-row-text"><span class="set-row-label">Magpie 网关也走代理</span><span class="field-hint">Magpie 通常在本机运行，默认直连。</span></span>
      <input type="checkbox" class="switch" aria-label="Magpie 网关也走代理" role="switch" checked={proxy.setting.magpie}
        onchange={e=>{if(proxy){proxy.setting.magpie=e.currentTarget.checked;void persist();}}}/></div>
  {:else}<div class="loading">正在读取…</div>{/if}
</div></section>
