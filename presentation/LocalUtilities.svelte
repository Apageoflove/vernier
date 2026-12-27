<!-- First-party local tools, independent of external executables and the MCP registry. -->
<script lang="ts">
  import {onMount} from 'svelte';
  import type {PluginHost} from './plugin-catalog.ts';
  import {byteLabel,calendar,folderSizes,secondsLeft,utilityList,type Utility,type WeekTask,type WeekRequest} from './local-tools.ts';
  let {H,items,open}:{H:PluginHost;items:readonly typeof utilityList[number][];open:boolean}=$props();
  let en=$state(document.documentElement.lang==='en');
  const tr=(zh:string,english:string)=>en?english:zh;
  let active=$state<Utility>(), offset=$state(0), selected=$state(''), draft=$state(''), important=$state(false);
  let tasks=$state.raw<WeekTask[]>([]), busy=$state(false), err=$state(''), edit=$state.raw<WeekTask>();
  let days=$state(calendar()), completed=$derived(tasks.filter(t=>t.done).length);
  let chooser=$state<HTMLInputElement>();
  let report=$state.raw<ReturnType<typeof folderSizes>>(), limited=$state(false);
  let minutes=$state(25), remain=$state(1500), end=$state(0), complete=$state(false);
  let clock=$derived(String(Math.floor(remain/60)).padStart(2,'0')+':'+String(remain%60).padStart(2,'0'));
  let token=0;
  function resetDraft(){draft='';important=false;edit=undefined;}
  function dismiss(){
    token++;busy=false;active=undefined;tasks=[];report=undefined;limited=false;err='';
  }
  $effect(()=>{
    if(active&&(!open||!items.some(i=>i.id===active)))dismiss();
  });
  async function request(payload:Omit<WeekRequest,'start'>){
    if(busy)return;
    const mine=++token;
    busy=true;err='';
    try{
      const result=await H.api.plugin('weekly',{...payload,start:days[0]});
      if(mine!==token)return;
      tasks=result;
      if(payload.op==='edit'||payload.op==='add'||payload.task&&edit?.id===payload.task)resetDraft();
    }catch{
      if(mine===token)err=tr('未能同步，请刷新后核对。输入已保留。','Could not sync. Refresh to check your tasks. Your draft is safe.');
    }finally{if(mine===token)busy=false;}
  }
  function loadWeek(n:number){
    if(busy)return;
    if((draft.trim()||edit)&&n!==offset&&!window.confirm(tr('切换周会放弃未保存的任务，继续吗？','Discard the unsaved task and change weeks?')))return;
    if(n!==offset){tasks=[];resetDraft();selected='';}
    offset=n;days=calendar(n);
    if(!days.includes(selected))selected=n?days[0]:days[(new Date().getDay()+6)%7];
    void request({op:'list'});
  }
  function toggle(id:Utility){
    if(busy)return;
    const previous=active;dismiss();
    if(id===previous)return;
    active=id;
    if(id==='weekly')loadWeek(offset);
  }
  function change(task:WeekTask,op:'check'|'remove'){
    if(op==='remove'&&!window.confirm(tr('删除这项任务？','Delete this task?')))return;
    return request({op,task:task.id,revision:task.revision});
  }
  function tick(){
    if(!end)return;
    remain=secondsLeft(end);
    if(!remain){end=0;complete=true;}
  }
  function reset(n:number){end=0;minutes=n;remain=n*60;complete=false;}
  function run(){
    if(end){tick();end=0;return;}
    if(!remain)reset(minutes);
    end=Date.now()+remain*1000;
  }
  onMount(()=>{
    const language=()=>en=document.documentElement.lang==='en';

    window.addEventListener('vernier-language',language);
    return ()=>window.removeEventListener('vernier-language',language);
  });
  $effect(()=>{
    if(!end)return;
    const timer=window.setInterval(tick,500);
    return ()=>window.clearInterval(timer);
  });
  // One unobtrusive indicator survives navigation. No system notifications or sound permissions.
  $effect(()=>{
    const indicator=document.getElementById('focus-status');
    if(!indicator)return;
    indicator.hidden=!complete&&!end&&remain===minutes*60;
    indicator.textContent=complete?tr('起身休息','Stretch'):clock;
    indicator.title=tr('在插件中打开番茄钟','Open Focus timer in Plugins');
  });
  function scan(input:HTMLInputElement){
    const files=input.files;
    if(!files?.length)return;
    try{report=folderSizes(files);limited=false;}
    catch{limited=true;report=undefined;}
    finally{input.value='';}
  }
</script>
{#if open&&items.length}
  <section class="native-tools" aria-label={tr('本地工具','Local tools')}>
    <div class="tiles">
      {#each items as item (item.id)}
        <button type="button" data-utility={item.id} aria-pressed={active===item.id} onclick={()=>toggle(item.id)} disabled={busy}>
          <svg viewBox="0 0 24 24" width="20" height="20" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">
            {#if item.id==='weekly'}<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-13 5 3 3 5-5"/>
            {:else if item.id==='focus'}<circle cx="12" cy="14" r="8"/><path d="M9 2h6m-3 0v4m0 4v4l3 2m3-8 2-2"/>
            {:else}<path d="M10 3a9 9 0 1 0 11 11H10ZM14 2v8h8a9 9 0 0 0-8-8Z"/>{/if}
          </svg>
          <span><strong>{en?item.en:item.name}</strong><small>{item.id==='focus'&&(end||complete)?(complete?tr('起身休息','Stretch'):clock):en?item.help:item.zh}</small></span>
        </button>
      {/each}
    </div>
    {#if active}
      <div class="sheet">
        {#if active==='weekly'}
          <div class="actions">
            <button class="btn" disabled={busy||offset<=-520} onclick={()=>loadWeek(offset-1)}>{tr('上周','Previous')}</button>
            <button class="btn" disabled={busy} onclick={()=>loadWeek(0)}>{tr('本周','Today')}</button>
            <button class="btn" disabled={busy||offset>=520} onclick={()=>loadWeek(offset+1)}>{tr('下周','Next')}</button>
            <strong>{days[0]} – {days[6]}</strong>
            <span>{tr('已完成','Done')} {completed}/{tasks.length}</span>
          </div>
          <progress max={tasks.length||1} value={completed} aria-label={tr('每周进度','Weekly progress')}></progress>
          <form onsubmit={e=>{e.preventDefault();if(!busy&&draft.trim())void request({op:edit?'edit':'add',task:edit?.id,revision:edit?.revision,title:draft,day:selected,important});}}>
            <input class="input task-text" aria-label={tr('任务名称','Task name')} placeholder={tr('写下要做的事','What needs doing?')} maxlength="180" disabled={busy} bind:value={draft}/>
            <select data-native class="input" disabled={busy} aria-label={tr('任务日期','Task date')} bind:value={selected}>
              {#each days as date,i}<option value={date}>{(en?['Mon','Tue','Wed','Thu','Fri','Sat','Sun']:['周一','周二','周三','周四','周五','周六','周日'])[i]} · {date.slice(5)}</option>{/each}
            </select>
            <label><input type="checkbox" bind:checked={important} disabled={busy}/> {tr('重要','Important')}</label>
            <button class="btn primary" disabled={busy||!draft.trim()||!!err}>{edit?tr('保存','Save'):tr('添加','Add')}</button>
            {#if edit}<button type="button" class="btn" disabled={busy} onclick={resetDraft}>{tr('取消','Cancel')}</button>{/if}
          </form>
          {#if err}<p role="alert">{err} <button class="btn" onclick={()=>{edit=undefined;void request({op:'list'});}}>{tr('刷新','Refresh')}</button></p>{/if}
          {#each tasks as task (task.id)}
            <div class="task">
              <label class:done={task.done===1}><input type="checkbox" disabled={busy||!!edit} checked={!!task.done} onchange={async e=>{
                const box=e.currentTarget;
                await change(task,'check');
                if(err&&box.isConnected)box.checked=!!task.done;
              }}/>
                <small>{task.day.slice(5)} {task.important?tr('重要','High'):''}</small><span data-user-content>{task.title}</span></label>
              <button class="btn" disabled={busy||!!edit||!!draft.trim()} onclick={()=>{edit=task;draft=task.title;important=!!task.important;selected=task.day;}}>{tr('编辑','Edit')}</button>
              <button class="btn" disabled={busy||!!edit} onclick={()=>change(task,'remove')}>{tr('删除','Delete')}</button>
            </div>
          {/each}
          <small>{tr('保存在此设备的当前配置中，不会自动发送给模型。','Saved in this profile on this device. Tasks are not sent to a model.')}</small>
        {:else if active==='focus'}
          <div class="timer">
            <div class="actions">
              {#each [15,25,45,60] as n}
                <button class="btn" aria-pressed={minutes===n} disabled={!!end} onclick={()=>reset(n)}>{n} {tr('分钟','min')}</button>
              {/each}
            </div>
            <strong role="timer">{clock}</strong>
            <span role="status">{complete?tr('这段专注结束了，起来活动一下吧。','Time to stand up and stretch.'):tr('回到对话后继续计时，退出应用即停止。','Runs while you chat. Quitting the app stops the timer.')}</span>
            <div class="actions">
              <button class="btn primary" onclick={run}>{end?tr('暂停','Pause'):complete?tr('再来一轮','Start again'):remain<minutes*60?tr('继续','Resume'):tr('开始','Start')}</button>
              <button class="btn" onclick={()=>reset(minutes)}>{tr('重置','Reset')}</button>
            </div>
          </div>
        {:else}
          <p>{tr('仅在本机汇总文件名和大小，不读取内容、不上传、不删除。建议选项目子目录，最多 10 万个文件。','Names and sizes only. Nothing is uploaded, opened or deleted. Choose a subfolder with up to 100,000 files.')}</p>
          <div class="actions"><button type="button" class="btn" onclick={()=>chooser?.click()}>{tr('选择文件夹','Choose folder')}</button></div>
          <input hidden bind:this={chooser} type="file" aria-label={tr('选择文件夹','Choose folder')} {...{webkitdirectory:''}} multiple onchange={e=>scan(e.currentTarget)}/>
          {#if limited}<p role="alert">{tr('目录过大或不可用，请选择更小的子目录。','Folder too large or unavailable. Choose a smaller subfolder.')}</p>{/if}
          {#if report}
            <div class="actions"><strong>{byteLabel(report.bytes)} · {report.count} {tr('个文件','files')}</strong>
              <button class="btn" onclick={()=>report=undefined}>{tr('清除结果','Clear results')}</button></div>
            <h3>{tr('占用最多的一级目录','Largest top-level folders')}</h3>
            {#each report.groups as [name,size]}
              <div class="usage"><span data-user-content>{name||tr('根目录文件','Top-level files')}</span><progress max={report.bytes||1} value={size} aria-label={name||'/'}></progress><span>{byteLabel(size)}</span></div>
            {/each}
            <h3>{tr('最大的文件','Largest files')}</h3>
            {#each report.largest as file}
              <div class="task"><span data-user-content>{file.path}</span><span>{byteLabel(file.size)}</span></div>
            {/each}
          {/if}
        {/if}
      </div>
    {/if}
  </section>
{/if}
