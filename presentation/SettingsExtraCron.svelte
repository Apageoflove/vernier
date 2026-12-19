<!-- Schedule editor. Submit only fields allowed by the task kind and keep live updates out of drafts. -->
<script lang="ts">
 import {untrack} from 'svelte';
 import {cronCopy} from './copies.ts';
 import {jobPayload,week,type Extra,type Job,type Schedule} from './settings-extra.ts';
 import {message} from './settings-state.ts';
 let {H,save,dirty,flash,version}:Extra=$props();
 type Task=Job&{maus?:{roleName:string};lastRunAt?:string};
 let list=$state.raw<{jobs:Task[];roles?:{id:string;name:string;soul:string}[]}>(),draft=$state<Job>(),busy=$state(false),error=$state(''),seq=0;
 let enabled=$state(false),watch=$derived(!!draft?.assistantWatch&&!!draft.releaseSourceId);
 const types={once:'一次',interval:'固定间隔',daily:'每天',weekly:'每周',cron:'cron 表达式'};
 /** Never replace an in-flight form or an acknowledged update with a stale fetch. */
 async function reload(){
  const id=++seq;
  try{const r=await H.api.cron() as typeof list;if(id===seq){list=r;error='';enabled=!!(H.state.settings.cron as {enabled?:boolean})?.enabled}}
  catch(e){if(id===seq)error=message(e)}
 }
 $effect(()=>{void version;untrack(()=>{if(!busy&&!draft)void reload()})});
 /** Represent local datetime controls without changing the instant on roundtrip. */
 function edit(job?:Job){
  const j:Job=job?JSON.parse(JSON.stringify(job)):{name:'',enabled:true,project:H.project(),prompt:'',timeZone:'Asia/Shanghai',access:'read',deliver:'conversation',modelId:'',schedule:{type:'daily'}};
  if(j.schedule.at){const d=new Date(j.schedule.at);j.schedule.at=new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,16)}
  j.schedule={weekdays:[1],time:'09:00',everyMinutes:60,expression:'0 9 * * 1-5',...j.schedule};
  draft=j;dirty(true);
 }
 /** Confirm paid runs and irreversible removals independently. */
 async function change(op:string,j?:Job){
  if(busy)return;
  busy=true;
  try{
   if(op==='all')await save({cron:{...(H.state.settings.cron as object),enabled:!enabled}});
   else if(op==='save'&&draft)await H.api.saveCron(jobPayload(draft));
   else if(op==='toggle'&&j)await H.api.saveCron({id:j.id,enabled:!j.enabled});
   else if(j&&op==='run'){
    if(!await H.confirm({title:'立即运行任务',body:'立即执行“'+j.name+'”可能使用模型额度，并触发任务配置的操作。',ok:'立即运行'}))return;
    await H.api.runCron(j.id);
   }else if(j&&op==='delete'){
    if(!await H.confirm({title:'删除定时任务',body:'删除“'+j.name+'”？已经生成的对话会保留。',ok:'删除',danger:true}))return;
    await H.api.deleteCron(j.id);
   }
   draft=undefined;dirty(false);if(op!=='cancel')flash(op==='run'?'已开始运行':op==='delete'?'已删除':'已保存');
   await reload();
  }catch(e){flash(message(e),true)}finally{busy=false}
 }
 /** Human-readable recurrence with no implicit conversion of wall-clock schedules. */
 function label(s:Schedule){return s.type==='once'?stamp(s.at):s.type==='daily'?'每天 '+s.time:s.type==='weekly'?'每周'+s.weekdays?.map(i=>week[i]).join('、')+' '+s.time:s.type==='interval'?'每 '+s.everyMinutes+' 分钟':'cron '+s.expression}
 const stamp=(s?:string)=>s?new Date(s).toLocaleString('zh-CN'):'—';
</script>
<header class="set-head"><h2>定时任务</h2><button class="btn primary" disabled={busy||!!draft} onclick={()=>edit()}>新建任务</button></header>
<div class="set-card set-row"><span>启用定时任务</span><input aria-label="启用定时任务" type="checkbox" role="switch" class="switch" checked={enabled} disabled={busy||!list||!!draft} onchange={e=>{e.currentTarget.checked=enabled;void change('all')}}/></div>
{#if error}<p class="field-error">{error}<button class="btn" onclick={reload}>刷新</button></p>{/if}
{#each list?.roles??[] as role}<details><summary>{role.name} · {role.id}</summary><pre>{role.soul||'未设置人格'}</pre></details>{/each}
<div class="job-list">
{#if draft}
<form class="set-card job-form" onsubmit={e=>{e.preventDefault();void change('save')}}>
<h3>{draft.id?'编辑任务':draft.name?'复制任务（默认暂停）':'新建任务'}</h3>
<label>名称<input class="input" bind:value={draft.name} required/></label>
{#if watch}官方发布来源 {draft.releaseSourceId}{:else}<label>发送的消息<textarea class="input" rows="4" bind:value={draft.prompt} required></textarea></label>{/if}
<div class="grid2"><label>频率<select class="input" bind:value={draft.schedule.type}>{#each Object.entries(types) as [id,title]}<option value={id}>{title}</option>{/each}</select></label><label>时区<input class="input" bind:value={draft.timeZone}/></label></div>
{#if draft.schedule.type==='once'}<label>时间<input class="input" type="datetime-local" bind:value={draft.schedule.at} required/></label>
{:else if draft.schedule.type==='cron'}<label>表达式<input class="input mono" bind:value={draft.schedule.expression} required/></label>
{:else if draft.schedule.type==='interval'}<label>间隔（分钟）<input class="input" type="number" min="1" bind:value={draft.schedule.everyMinutes}/></label>
{:else}<label>时刻<input class="input" type="time" bind:value={draft.schedule.time}/></label>
{#if draft.schedule.type==='weekly'}<div class="week-row">{#each week as w,i}<label class="week-day"><input type="checkbox" value={i} bind:group={draft.schedule.weekdays}/>周{w}</label>{/each}</div>{/if}{/if}
{#if !watch}
<div class="row"><label>项目目录<input class="input" bind:value={draft.project} required/></label><button class="btn" type="button" onclick={async()=>{const d=draft;if(d){const p=await H.pickFolder(d.project||'');if(p)d.project=p}}}>选择</button></div>
<label>模型<select class="input" bind:value={draft.modelId}><option value="">默认模型</option>{#each H.state.models??[] as m}<option value={m.id}>{m.name||m.id}</option>{/each}</select></label>
{/if}
{#if !draft.assistantWatch}<div class="grid2"><label>访问权限<select class="input" bind:value={draft.access}><option value="read">只读</option><option value="edit">可修改</option></select></label><label>结果投递<select class="input" bind:value={draft.deliver}><option value="conversation">只写入对话</option><option value="bot">同时推送机器人</option></select></label></div>{/if}
<div class="row"><span>启用</span><input aria-label="启用当前任务" role="switch" class="switch" type="checkbox" bind:checked={draft.enabled}/><button class="btn primary" disabled={busy}>保存</button><button type="button" class="btn" disabled={busy} onclick={()=>change('cancel')}>取消</button></div>
</form>
{:else if list}
{#each list.jobs as j (j.id)}
{@const copy=cronCopy(j)}
<div class="job-item" class:disabled={!j.enabled}><div class="job-main"><strong>{j.name}</strong> {j.maus?'MausBot · '+j.maus.roleName:''}
<div class="muted">{label(j.schedule)} · {j.timeZone}</div>
<div class="job-meta">下次 {stamp(j.nextRunAt)} · 上次 {stamp(j.lastRunAt)} {j.lastStatus??''} {j.lastError??''} {j.project??''}</div></div>
<div class="row wrap"><input aria-label={'启用 '+j.name} role="switch" class="switch" type="checkbox" disabled={busy} checked={j.enabled} onchange={e=>{e.currentTarget.checked=j.enabled;void change('toggle',j)}}/>
{#if j.conversationId}<button class="btn sm" onclick={()=>{H.settings.close?.();H.actions.open(j.conversationId!)}}>查看对话</button>{/if}
<button class="btn sm" disabled={busy} onclick={()=>change('run',j)}>立即运行</button>
{#if copy}<button type="button" class="btn sm" disabled={busy} onclick={()=>edit({...copy,access:'read'})}>复制</button>{/if}
<button class="btn sm" disabled={busy} onclick={()=>edit(j)}>编辑</button><button class="btn sm danger" disabled={busy} onclick={()=>change('delete',j)}>删除</button>
</div></div>
{:else}<p class="muted">还没有定时任务。</p>{/each}
{/if}</div>
