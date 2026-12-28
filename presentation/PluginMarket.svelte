<!-- Search, review, and operate the host catalog. All writes share one lock and one view generation. -->
<script lang="ts">
  import {tick} from 'svelte';
  import SessionApps from './SessionApps.svelte';
  import LocalUtilities from './LocalUtilities.svelte';
  import {utilityList} from './local-tools.ts';
  import PluginCard from './PluginCard.svelte';
  import {categories,failure,matches,miniAppGroup,safety,type Inspection,type MiniApp,type Plugin,type PluginHost,type Run} from './plugin-catalog.ts';

  let {H,view,entry}:{H:PluginHost;view:HTMLElement;entry:HTMLElement}=$props();
  let title:HTMLHeadingElement;
  const uid=$props.id();
  let query=$state(''),category=$state('全部分类'),installedOnly=$state(false);
  let plugins=$state.raw<Plugin[]>([]),apps=$state.raw<MiniApp[]>([]),openId=$state('');
  let loading=$state(false),pending=$state(false),error=$state(false),notice=$state(''),unavailable=$state(false);
  let importing=$state(false),path=$state(''),review=$state.raw<(Inspection&{path:string})>();
  let generation=0,edit=0,revision=$state(0);
  let previews=$state<Record<string,boolean>>({});
  const busy=$derived(loading||pending);
  const visibleApps=$derived(apps.filter(p=>matches(p,query,category,installedOnly)));
  const visiblePlugins=$derived(plugins.filter(p=>matches(p,query,category,installedOnly)));
  let shown=$state(false);
  const tools=$derived(utilityList.filter(tool=>matches({id:tool.id,title:tool.name,detail:tool.zh,description:tool.help,
    source:'VERNIER',exampleQueries:[tool.en,tool.keywords,'本地工具'],installed:true,preview:''} as MiniApp,query,category,installedOnly)));
  const localApps=[
    {id:'tokens',title:'用量看板',detail:'按日期与模型对比 Token 用量'},
    {id:'trajectory',title:'会话轨迹',detail:'回看工具调用与中断位置'},
    {id:'revisions',title:'文件时间线',detail:'按文件追踪改动、撤销与核验'}
  ];
  const matchesLocal=$derived(localApps.filter(a=>matches({...a,source:'VERNIER',installed:true,preview:''} as MiniApp,query,category,installedOnly)));
  const count=$derived(visibleApps.length+visiblePlugins.length+tools.length+matchesLocal.length);

  /** Clear filtered previews permanently, even if the same search is restored later. */
  function filter(){
    for(const p of apps)if(!matches(p,query,category,installedOnly))delete previews[p.id];
  }
  /** Use both the sidebar state and the opening generation to reject late completions. */
  function active(stamp:number){return !view.hidden&&stamp===generation;}
  /** Publish local errors as text in the live region. */
  function report(text:string,failed=false){notice=text;error=failed;}
  /** Block duplicate clicks synchronously, without allowing an old operation to unlock a new page. */
  const run:Run=async operation=>{
    if(busy||view.hidden)return;
    const stamp=generation;
    const current=()=>active(stamp);
    pending=true;report('');
    try{await operation(current);}
    catch(e){if(current())report(failure(e),true);}
    finally{if(current())pending=false;}
  };
  /** A catalog replacement clears sensitive editors. Restore focus only if it was displaced. */
  function replace(items:Plugin[],id:string,message:string){
    // Retain access to existing configurations, omit the vendor-specific suggestion.
    plugins=items.filter(p=>p.id!=='minimax'||p.installed);openId=id;revision++;previews={};report(message);
    const stamp=generation;
    void tick().then(()=>{
      if(!active(stamp)||view.contains(document.activeElement))return;
      const card=[...view.querySelectorAll<HTMLElement>('[data-plugin]')].find(el=>el.dataset.plugin===id&&!el.hidden);
      (card?.querySelector('summary')??title).focus({preventScroll:true});
    });
  }
  /** MiniApps are independent of the plugin service and can fail without breaking its configuration. */
  async function reload(current:()=>boolean){
    const [catalog,mini]=await Promise.allSettled([H.api.plugins(),H.api.miniApps()]);
    if(!current())return;
    if(catalog.status==='rejected')throw catalog.reason;
    unavailable=false;apps=mini.status==='fulfilled'?mini.value:[];
    replace(catalog.value,'','');
    if(mini.status==='rejected')report('无法读取 MiniApps',true);
  }
  /** Edits revoke both a rendered import button and any pending inspection request. */
  function changePath(value:string){path=value;review=undefined;edit++;}
  /** Require the exact reviewed path and digest before enabling a local import. */
  function inspect(){
    return run(async current=>{
      const location=path.trim(),ticket=edit;
      review=undefined;
      if(!location)throw Error('请输入插件目录绝对路径');
      const result=await H.api.plugin('inspect',{path:location});
      if(!current()||ticket!==edit)return;
      if(!result?.hash||!result.plugin?.id)throw Error('请重新审阅清单并确认信任');
      review={...result,path:location};
    });
  }
  /** Only clear the import form belonging to this acknowledgement. */
  function accept(){
    return run(async current=>{
      const approved=review;
      if(!approved||approved.path!==path.trim())return;
      const rows=await H.api.plugin('import',{path:approved.path,hash:approved.hash,trust:true});
      if(!current())return;
      if(review===approved){changePath('');importing=false;}
      query='';category='全部分类';
      replace(rows,approved.plugin.id,approved.plugin.title+' 已导入');
    });
  }
  /** Drop all previews and unsubmitted secrets on navigation away from the marketplace. */
  export function hide(){
    if(view.hidden)return;
    shown=false;view.hidden=true;generation++;entry.removeAttribute('aria-current');
    changePath('');importing=false;previews={};plugins=[];apps=[];openId='';revision++;
  }
  /** Coordinate with sibling workbench surfaces without registering another global router. */
  export async function show(){
    H.automation?.showChat();H.insights?.hide();H.composer?.dismissPopups?.();H.layout?.closeNarrowLeft?.();
    const chat=document.getElementById('chat-view');
    if(chat)chat.hidden=true;
    document.getElementById('chat-tab')?.setAttribute('aria-selected','false');
    shown=true;view.hidden=false;entry.setAttribute('aria-current','page');view.scrollTop=0;
    const stamp=++generation;
    pending=false;loading=true;unavailable=false;report('');title.focus({preventScroll:true});
    try{await reload(()=>active(stamp));}
    catch(e){if(active(stamp)){unavailable=true;report(failure(e),true);}}
    finally{if(active(stamp))loading=false;}
  }
  /** Restore chat focus through the same command used by the navigation tabs. */
  function back(){hide();H.automation?.showChat();document.getElementById('chat-tab')?.focus();}
</script>

<div class="market-shell">
  <header class="market-header">
    <div><h1 id="plugins-title" bind:this={title} tabindex="-1">插件市场</h1><p>打开本地工具，或为对话连接外部服务。</p></div>
    <div class="market-actions">
      <button type="button" class="btn" disabled={busy} onclick={()=>run(reload)}>刷新</button>
      <button type="button" class="btn" onclick={back}>返回对话</button>
    </div>
  </header>
  <details class="market-import" bind:open={importing}>
    <summary>从本地清单导入 MCP</summary>
    <div class="market-detail">
      <p class="market-meta">{safety}</p>
      <label class="field" for={uid+'-path'}><span class="field-label">本地插件目录</span>
        <input class="input" id={uid+'-path'} autocomplete="off" spellcheck="false" placeholder="插件目录绝对路径"
          value={path} oninput={e=>changePath(e.currentTarget.value)}/>
      </label>
      <button type="button" class="btn" disabled={busy} onclick={inspect}>审阅清单</button>
      <div class="market-preview">
        {#if review}
          <h2>{review.plugin.title}</h2><p class="market-meta">{review.plugin.source}</p><pre>{review.plugin.detail}</pre>
          <button type="button" class="btn" disabled={busy} onclick={accept}>信任并导入该 MCP</button>
        {/if}
      </div>
    </div>
  </details>
  <div class="market-filters">
    <label class="field" for={uid+'-query'}><span class="field-label">搜索插件</span>
      <input type="search" class="input" id={uid+'-query'} aria-label="搜索插件" autocomplete="off" spellcheck="false"
        placeholder="名称、功能或来源" value={query} oninput={e=>{query=e.currentTarget.value;filter();}}/>
    </label>
    <label class="field" for={uid+'-category'}><span class="field-label">分类</span>
      <select id={uid+'-category'} class="input" aria-label="插件分类" value={category}
        oninput={e=>{category=e.currentTarget.value;filter();}} onchange={e=>{category=e.currentTarget.value;filter();}}>
        {#each ['全部分类',miniAppGroup,...categories.map(c=>c.name)] as name}<option value={name}>{name}</option>{/each}
      </select>
    </label>
    <label class="market-installed" for={uid+'-installed'}>
      <input type="checkbox" class="switch" role="switch" id={uid+'-installed'} aria-label="仅看已安装"
        checked={installedOnly} oninput={e=>{installedOnly=e.currentTarget.checked;filter();}}/>仅看已安装
    </label>
  </div>
  <p class="market-notice" class:field-error={error} role="status" hidden={!notice}>{notice}</p>
  <p class="market-meta" role="status">{loading?'正在读取插件…':unavailable?'':count?'显示 '+count+' 个插件，共 '+(apps.length+plugins.length+utilityList.length+localApps.length)+' 个':'没有符合条件的插件'}</p>
  {#if shown}<SessionApps {H} items={matchesLocal}/>{/if}
  <LocalUtilities {H} items={tools} open={shown}/>
  <div class="market-results">
    {#key revision}
      {#each apps as app (app.id)}
        <details class="market-card" hidden={!visibleApps.includes(app)} ontoggle={e=>{if(!e.currentTarget.open)delete previews[app.id];}}>
          <summary>
            <span class="market-icon market-icon-branded" aria-hidden="true"><img src={app.icon} alt="" width="32" height="32"/></span>
            <span class="market-summary"><strong>{app.title}</strong></span><span class="market-state">可预览</span>
          </summary>
          <div class="market-detail">
            <p>{app.description}</p><p class="market-meta">{app.category} · {app.version} · MIT</p>
            <p class="market-meta">预览在隔离页面运行，关闭后重置设置。当前仅支持静态客户端。</p>
            <div class="market-actions">
              <button class="btn" type="button" aria-expanded={!!previews[app.id]} onclick={()=>previews[app.id]=!previews[app.id]}>
                {previews[app.id]?'关闭预览':'打开预览'}</button>
              <a class="btn" href={app.source} target="_blank" rel="noopener noreferrer">上游源码</a>
            </div>
            <div class="market-miniapp-preview">
              {#if previews[app.id]&&visibleApps.includes(app)}
                <iframe src={app.preview} title={app.title} sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
              {/if}
            </div>
          </div>
        </details>
      {/each}
      {#each plugins as p (p.id)}
        <PluginCard {H} {p} open={openId===p.id} hidden={!visiblePlugins.includes(p)} {busy} {run} {replace}/>
      {/each}
    {/key}
  </div>
</div>
