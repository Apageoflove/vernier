<!-- Native modal, keyboard navigation and draft lifetime for all workbench settings sections. -->
<script lang="ts">
  import {tick} from 'svelte';
  import SettingsVoice from './SettingsVoice.svelte';
  import SettingsGeneral from './SettingsGeneral.svelte';
  import SettingsBasics from './SettingsBasics.svelte';
  import SettingsModels from './SettingsModels.svelte';
  import SettingsSupervisor from './SettingsSupervisor.svelte';
  import SettingsExtra from './SettingsExtra.svelte';
  import {editorQueue,sections,message,type Preferences,type Save,type Patch} from './settings-state.ts';
  import type {SettingsHost} from './settings-host.ts';
  import type {ExtraHost} from './settings-extra.ts';

  let {H}:{H:SettingsHost & ExtraHost}=$props();
  let dialog:HTMLDialogElement,content:HTMLDivElement,nav:HTMLElement;
  let section=$state('general'),focus=$state<string>(),query=$state(''),active=$state(false),edited=$state(false);
  let version=$state(0),generation=$state(0),status=$state(''),failed=$state(false),show=$state(false),timer=0;
  let settings=$state.raw<Preferences>(),submit:Save;
  let needle=$derived(query.toLowerCase().trim());
  const categories=[
    ['偏好设置',['general','voice']],
    ['模型与执行',['models','usage-center','agents','permissions','supervisor']],
    ['知识与自动化',['learning','skills','cron','hooks','bot']],
    ['系统',['storage','about']]
  ] as const;
  const icons:Record<string,string>={
    general:'M3 7h7m4 0h7M3 17h2m4 0h12M14 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0M9 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
    voice:'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11v1a7 7 0 0 0 14 0v-1M12 19v3',
    models:'M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5',
    'usage-center':'M4 20v-8m8 8V4m8 16V8',
    agents:'M5 20v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2M14 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0M18 5a3 3 0 0 1 0 5m1 4q3 1 3 5',
    permissions:'M12 2 3 6v5q0 7 9 11 9-4 9-11V6zM8 12l3 3 5-6',
    supervisor:'M2 12q10-16 20 0-10 16-20 0M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
    learning:'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
    skills:'M10 3Q9 12 2 13q7 0 8 9 1-9 8-9-7-1-8-10M19 2v6m-3-3h6',
    cron:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 6v6l4 2',
    hooks:'M6 9v6M8 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0M8 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0M20 7a2 2 0 1 1-4 0 2 2 0 0 1 4 0M18 9q0 7-10 8',
    bot:'M12 3v4M5 7h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V9q0-2 2-2M9 12v3m6-3v3',
    storage:'M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
    about:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 16v-5h-1m1-3h.1',
    plugin:'M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v6H3zM14 18h7m-3.5-3.5v7'
  };
  const keywords:Record<string,string>={
    general:'字体大小 界面字号 字号 主题 外观 语言 背景 输入 text size font size typography theme language appearance',
    models:'api key 密钥 厂商 供应商 路由 provider auto',voice:'麦克风 识别 听写 语音模型 speech dictation microphone',
    'usage-center':'费用 成本 计费 tokens usage spend cost',agents:'并行 并发 subagent',permissions:'审批 授权 approval',
    learning:'memory',cron:'schedule',bot:'渠道 channel',about:'版本 version'
  };
  const ordered=categories.flatMap(([,ids])=>ids.map(id=>sections.find(s=>s[0]===id)!));
  let matches=$derived(ordered.filter(([id,label])=>
    keywords[id]?.includes(needle)||label.includes(needle)||id.includes(needle)||((H as SettingsHost & {locale?:{english:(key:string)=>string}}).locale?.english(label)??'').toLowerCase().includes(needle)));
  let groupName=$derived(categories.find(([,ids])=>ids.some(id=>id===section))?.[0]);
  let extensions=$derived(!needle||'插件与 mcp plugins extensions'.includes(needle));
  let standalone=$derived(!needle||'独立插件设置与产物库 standalone plugins'.includes(needle));
  let enhanced=$derived.by(()=>{void generation;return !!document.documentElement.dataset.presentation;});
  /** Staged collections cannot be replaced silently by search or server events. */
  function hasDraft(){return edited||!!content?.querySelector('[data-dirty="true"],[aria-busy="true"]');}
  /** Block navigation during a write, and require an explicit discard otherwise. */
  function leave(){
    if(content?.querySelector('[aria-busy="true"]'))return false;
    return !hasDraft()||window.confirm(document.documentElement.lang==='en'?'Discard unsaved settings?':'当前设置尚未保存，放弃修改？');
  }
  /** Keep status feedback independent of the currently focused form control. */
  function flash(text='已保存',error=false){
    status=text;failed=error;show=true;clearTimeout(timer);
    timer=window.setTimeout(()=>show=false,error?4000:1600);
  }
  /** Expose host updates only after the settings request resolves; conflict handling stays with the editor. */
  async function save(patch:Patch){
    const saved=await submit(patch);
    H.state.settings=saved;H.applyAppearance();H.composer.sync();
    flash();return saved;
  }
  /** Accept explicit dirty notifications from sections with no collection editor. */
  function dirty(flag:boolean){edited=flag;}
  /** Reset the comparison base on a deliberate open, never on an unacknowledged edit. */
  function refresh(){
    const mine=++generation;edited=false;
    settings=H.state.settings??undefined;
    submit=editorQueue(settings??{},(patch,base)=>H.api.settings(patch,base));
    void tick().then(()=>{
      if(!dialog.open||mine!==generation)return;
      content.scrollTop=0;
      if(focus)[...content.querySelectorAll<HTMLElement>('[data-anchor]')].find(el=>el.dataset.anchor===focus)?.scrollIntoView?.({block:'start'});
    });
  }
  /** Search narrows the navigation without disrupting a draft or moving keyboard focus. */
  function search(text:string){
    query=text;
    if(needle&&matches.length&&!hasDraft()&&!matches.some(([id])=>id===section)){
      section=matches[0][0];focus=undefined;refresh();
    }
  }
  /** Explicit category changes may discard drafts only after confirmation. */
  function select(id:string){
    if(!leave())return;
    section=id;focus=undefined;refresh();
  }
  /** Open or re-target the existing native dialog; plugin settings have their own surface. */
  export function open(name='general',anchor?:string){
    if(dialog.open&&!leave())return;
    if(name==='plugins'&&H.plugins){
      if(dialog.open)dialog.close();active=false;void H.plugins.show();return;
    }
    const first=!dialog.open;
    section=sections.some(([id])=>id===name)?name:'general';
    active=true;focus=anchor;query='';show=false;refresh();
    if(first){dialog.showModal();void tick().then(()=>{
      const target=anchor==='font'?content.querySelector<HTMLElement>('.type-exact'):null;
      (target??nav.querySelector<HTMLButtonElement>('.active'))?.focus({preventScroll:true});
    });}
  }
  // Both ends of the same pointer gesture must be on the backdrop, never on a portal or scrollbar.
  function backdrop(node:HTMLDialogElement){
    let pressed:number|undefined;
    function outside(e:PointerEvent){
      const r=node.getBoundingClientRect();
      return e.target===node&&(e.clientX<r.left||e.clientX>=r.right||e.clientY<r.top||e.clientY>=r.bottom);
    }
    const events=new AbortController(), opts={signal:events.signal};
    node.addEventListener('pointerdown',e=>{pressed=e.button===0&&e.isPrimary&&outside(e)?e.pointerId:undefined;},opts);
    node.addEventListener('pointercancel',()=>{pressed=undefined;},opts);
    node.addEventListener('click',e=>{
      const ok=pressed!==undefined&&pressed===e.pointerId&&outside(e);
      pressed=undefined;
      if(ok){e.preventDefault();close();}
    },opts);
    return {destroy:()=>events.abort()};
  }
  /** Close the modal and return to the host composer, matching the workbench shortcut. */
  export function close(){
    if(!dialog.open||!leave())return;
    dialog.close();active=false;edited=false;generation++;clearTimeout(timer);H.composer.focus();
  }
  /** Report native visibility synchronously to shortcut and session access handlers. */
  export function isOpen(){return !!dialog?.open;}
  /** Refresh feature switches in place, preserving a focused checkbox. */
  export function syncDeliveryToggles(){
    if(dialog.open)for(const input of content.querySelectorAll<HTMLInputElement>('input[data-feature-toggle]')){
      input.checked=H.state.settings?.features?.[input.dataset.featureToggle!]===true;
    }
    H.panels.refresh();
  }
  /** The host owns the SSE subscription. Only idle and disposable pages can be rebuilt. */
  export function onEvent(ev:{type:string}){
    if(!dialog.open)return;
    version++;
    if((ev.type==='settings'||ev.type==='models')&&!hasDraft()&&!content.contains(document.activeElement)&&
      ['general','permissions','agents'].includes(section))refresh();
  }
</script>
<dialog use:backdrop class="settings" aria-label="设置" bind:this={dialog} oncancel={e=>{e.preventDefault();close();}}>
  <div class="set-side">
    <h2 class="set-title">设置 <span class="voice-brand"><img alt="" src="/assets/brand-mark.svg"/> VERNIER</span></h2>
    <input type="search" class="input set-search" placeholder="搜索设置" aria-label="搜索设置" spellcheck="false" value={query} oninput={e=>search(e.currentTarget.value)}/>
    <nav class="set-nav" aria-label="设置分类" bind:this={nav}>
      {#snippet icon(id:string)}
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={icons[id]}/></svg>
      {/snippet}
      {#if needle&&!matches.length&&!(enhanced&&(standalone||(H.plugins&&extensions)))}
        <p class="set-nav-empty">没有匹配的分类</p>
        {#each sections as [id,label] (id)}
          <button type="button" class="set-nav-item" class:active={section===id} aria-current={section===id?'page':undefined} onclick={()=>select(id)}>{@render icon(id)}{label}</button>
        {/each}
      {/if}
      {#each categories as [name,ids]}
        {@const found=matches.filter(([id])=>ids.some(key=>key===id))}
        {#if found.length}
          <div class="set-group" data-ui-label>{name}</div>
          {#each found as [id,label] (id)}
            <button type="button" class="set-nav-item" class:active={section===id} aria-current={section===id?'page':undefined} onclick={()=>select(id)}>{@render icon(id)}{label}</button>
          {/each}
        {/if}
      {/each}
      {#if enhanced&&(standalone||(H.plugins&&extensions))}<div class="set-group" data-ui-label>扩展</div>{/if}
      {#if enhanced&&H.plugins&&extensions}
        <button type="button" class="set-nav-item" onclick={()=>open('plugins')}>{@render icon('plugin')}插件与 MCP</button>
      {/if}
      {#if enhanced&&standalone}
        <button type="button" class="set-nav-item" id="btn-isolated-settings" onclick={()=>{close();if(!isOpen())H.presentation.library('settings');}}>{@render icon('general')}独立插件设置</button>
      {/if}
    </nav>
  </div>
  <div class="set-main"><div class="set-top"><span class="set-context" data-ui-label>{groupName}</span><span class="set-status" class:show class:field-error={failed} role="status">{status}</span><span class="grow"></span>
    <button type="button" class="icon-btn" title="关闭 (Esc)" aria-label="关闭设置" onclick={close}>×</button></div>
    <div class="set-content" bind:this={content}>
      {#if active}{#key generation}
        <svelte:boundary>
          {#if !settings&&section!=='about'&&section!=='voice'}
            <p class="field-error" role="alert">设置尚未加载。</p><button class="btn" type="button" onclick={refresh}>重新读取</button>
          {:else}
            {@const page={H,settings:settings??{},save,flash,dirty}}
            <div>
              {#if section==='general'}<SettingsGeneral {...page} {version} {refresh}/>
              {:else if section==='voice'}<SettingsVoice {dirty}/>
              {:else if section==='models'}<SettingsModels {...page} {version}/>
              {:else if section==='supervisor'}<SettingsSupervisor {...page} {version}/>
              {:else if ['permissions','agents','storage','about'].includes(section)}<SettingsBasics {...page} {version} {section}/>
              {:else}<SettingsExtra {H} {section} {focus} {save} {flash} {dirty} {version}/>{/if}
            </div>
          {/if}
          {#snippet failed(error,reset)}
            <p class="field-error" role="alert">{section==='hooks'?'钩子页读取失败，请检查本机连接与项目访问权限。':message(error)}</p>
            <button class="btn" type="button" onclick={reset}>重新读取</button>
          {/snippet}
        </svelte:boundary>
      {/key}{/if}
    </div>
  </div>
</dialog>
