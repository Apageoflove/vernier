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
  let matches=$derived(sections.filter(([,label])=>label.toLowerCase().includes(needle)));
  let enhanced=$derived.by(()=>{void generation;return !!document.documentElement.dataset.presentation;});
  /** Staged collections cannot be replaced silently by search or server events. */
  function hasDraft(){return edited||!!content?.querySelector('[data-dirty="true"],[aria-busy="true"]');}
  /** Block navigation during a write, and require an explicit discard otherwise. */
  function leave(){
    if(content?.querySelector('[aria-busy="true"]'))return false;
    return !hasDraft()||window.confirm('当前设置尚未保存，放弃修改？');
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
    if(first){dialog.showModal();void tick().then(()=>nav.querySelector<HTMLButtonElement>('.active')?.focus());}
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
<dialog class="settings" aria-label="设置" bind:this={dialog} oncancel={e=>{e.preventDefault();close();}}>
  <div class="set-side">
    <h2 class="set-title">设置 <span class="voice-brand"><img alt="" src="/assets/brand-mark.svg"/> VERNIER</span></h2>
    <input type="search" class="input set-search" placeholder="搜索设置" aria-label="搜索设置" spellcheck="false" value={query} oninput={e=>search(e.currentTarget.value)}/>
    <nav class="set-nav" aria-label="设置分类" bind:this={nav}>
      {#each (matches.length?matches:sections) as [id,label] (id)}
        <button type="button" class="set-nav-item" class:active={section===id} aria-current={section===id?'page':undefined} onclick={()=>select(id)}>{label}</button>
      {/each}
      {#if needle&&!matches.length}<p class="set-nav-empty">没有匹配的分类</p>{/if}
      {#if enhanced&&H.plugins&&'插件与 mcp'.includes(needle)}
        <button type="button" class="set-nav-item" onclick={()=>open('plugins')}>插件与 MCP</button>
      {/if}
      {#if enhanced&&'独立插件设置与产物库'.includes(needle)}
        <button type="button" class="set-nav-item" id="btn-isolated-settings" onclick={()=>{close();if(!isOpen())H.presentation.library('settings');}}>独立插件设置</button>
      {/if}
    </nav>
  </div>
  <div class="set-main"><div class="set-top"><span class="set-status" class:show class:field-error={failed} role="status">{status}</span><span class="grow"></span>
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
