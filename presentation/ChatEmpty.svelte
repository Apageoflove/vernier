<!-- Empty conversation with mode-specific access information and composer shortcuts. -->
<script lang="ts">
  import {onMount} from 'svelte';
  import {external,message,type Host} from './chat-host.ts';
  import {mountField} from './kinetic.ts';
  onMount(mountField);
  import ChatIcon from './ChatIcon.svelte';
  let {H}:{H:Host}=$props();
  let assistant=$derived(H.assistant?.active()===true);
  let access=$state<string>();
  let level=$derived(access??H.assistant?.info?.settings?.codingAccess);
  // The opt-out renderer retains its original welcome controls and keyboard contracts.
  const modern=document.documentElement.hasAttribute('data-presentation');
  const reviewTools=[['变更','diff','changes'],['文件','folder','files'],['子代理','grid','agents'],['待办','check-circle','todo']];
  const botSuggestions=[
    ['今天做了什么','我今天在编程这边做了什么？还有什么没做完？','calendar'],
    ['最近的用量','汇总最近 7 天的助手用量。','clock'],
    ['订阅更新','帮我设置一个每天早上的资讯简报。','folder'],
    ['记住偏好','记住：回答我时先给结论，再给细节。','sparkle']
  ];
  const codeSuggestions=[
    ['梳理项目结构','梳理这个项目的目录结构和关键模块，说明它们之间怎么协作。','grid'],
    ['检查最近改动','看一下 git 里最近的改动，找出可能的 bug 或遗漏的边界情况。','diff'],
    ['补充测试','找出缺少测试的核心函数，为它们补充单元测试并运行。','check-circle'],
    ['解释启动流程','解释这个项目从启动到处理第一个请求的完整流程。','play']
  ];
  // Settings can change while a different conversation is open.
  onMount(()=>{
    if(assistant) void H.assistant?.refresh().then(info=>{access=info?.settings?.codingAccess;});
  });
  /** The host serves the rooms module separately from the workspace bundle. */
  async function rooms(){
    const path='/maus-rooms.mjs';
    try{await (await import(path)).openRooms(H);}
    catch(error){H.toast(message(error),'error');}
  }
</script>
{#if modern}
  <div class="empty instrument-home" class:assistant-empty={assistant}>
    <div class="vernier-sign">
      <span class="home-mark" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
  <polygon points="5.5,6.5 8.5,6.5 17.5,25.5 14.5,25.5" fill="currentColor"/>
  <rect x="20.5" y="12.5" width="1.5" height="13" fill="currentColor" fill-opacity="0.72"/>
  <rect x="23.5" y="6.5" width="3" height="3" fill="currentColor"/>
</svg></span>
      <h2>VERNIER</h2>
      <span>{assistant?'Bot · 本地助手':H.project()?'工作区已就绪':'等待选择工作区'}</span>
    </div>
    <div class="home-actions">
      {#if assistant}
        <button type="button" class="suggest-item" title="今日回顾" onclick={()=>H.composer.setText(botSuggestions[0]![1]!)}><ChatIcon {H} name="calendar"/>今日回顾</button>
        <button type="button" onclick={rooms}>MausBot 房间</button>
        <details class="bot-access">
          <summary>{level==='off'?'未授权':'只读授权'}</summary>
          <section>
            <strong>有什么可以帮你？</strong>
            <p>可整理当天简报、订阅网页或 RSS，使用当前会话获准的记忆。</p>
            <p>{level==='off'?'未开放其他对话':level==='full'?'可只读查看对话全文':'可只读查看对话摘要'}，不能改文件或运行命令。</p>
            <button type="button" onclick={()=>H.settings.open('bot')}>调整授权</button>
          </section>
        </details>
      {:else}
        {#if H.projects}
          <button type="button" class="project-chip other" title={H.project()||'选择项目文件夹'} onclick={()=>H.projects?.chooseOther()}>
            <ChatIcon {H} name="folder"/><span>{H.project().split(/[\\/]/).filter(Boolean).at(-1)||'选择项目文件夹'}</span>
          </button>
        {/if}
        <!-- When the side rail collapses, keep direct access to the four review panes. -->
        <div class="review-shortcuts" role="group" aria-label="审阅工具">
          {#each reviewTools as [title,name,pane]}
            <button type="button" class="suggest-item" {title} aria-label={title} onclick={()=>H.panels.show(pane)}><ChatIcon {H} {name}/></button>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{:else}
<div class="empty" class:assistant-empty={assistant}>
  <div class="vernier-sign"><span class="home-mark" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
  <polygon points="5.5,6.5 8.5,6.5 17.5,25.5 14.5,25.5" fill="currentColor"/>
  <rect x="20.5" y="12.5" width="1.5" height="13" fill="currentColor" fill-opacity="0.72"/>
  <rect x="23.5" y="6.5" width="3" height="3" fill="currentColor"/>
</svg></span>VERNIER</div>
  {#if assistant}
    <h2>有什么可以帮你？</h2>
    <button type="button" class="btn" onclick={rooms}>MausBot 房间</button>
    <p class="empty-project">助手只使用当前会话获准的记忆 · {level==='off'?'已关闭编程数据访问':level==='full'?'可只读查看编程对话全文':'可只读查看编程摘要'} · 不能改文件或运行命令 <button type="button" class="link-btn" onclick={()=>H.settings.open('bot')}>调整</button></p>
  {:else}
    <h2>今天想做点什么？</h2>
    {#if H.projects}<div class="chat-contents" use:external={()=>H.projects?.bar()}></div>{:else}<p class="empty-project">{H.project()}</p>{/if}
  {/if}
  <div class="suggest">
    {#each (assistant?botSuggestions:codeSuggestions) as [title,prompt,name]}
      <button type="button" class="suggest-item" onclick={()=>H.composer.setText(prompt)}><ChatIcon {H} {name}/><strong>{title}</strong><span>{prompt}</span></button>
    {/each}
  </div>
  {#if !assistant}<p class="empty-hint"><kbd>Enter</kbd> 发送　<kbd>Shift Enter</kbd> 换行　<kbd>@</kbd> 引用文件　<kbd>/</kbd> 命令</p>{/if}
</div>
{/if}
