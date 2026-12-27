<!-- Preview a local role registry before applying identity or scheduling a disabled copy. -->
<script lang="ts">
 import {decodeBots,type Profile,type ExtraHost} from './settings-extra.ts';
 import {message} from './settings-state.ts';
 let {H,apply}: {H:ExtraHost;apply:(p:Profile,persist:boolean)=>Promise<void>}=$props();
 let profiles=$state.raw<Profile[]>([]),selected=$state('0'),busy=$state(false),notice=$state(''),source=$state('');
 let profile=$derived(profiles[Number(selected)]),generation=0;
 type Routine=Profile['routines'][number];
 /** Read only the two known file names, with a per-file size limit. */
 async function parse(f:File){
  if(f.size>16*1024*1024)throw Error('配置文件超过 16 MiB。');
  try{return JSON.parse((await f.text()).replace(/^\uFEFF/,'')) as unknown}catch{throw Error('无法读取配置文件，请检查 JSON 格式。')}
 }
 /** Keep the chooser read-only, and ignore any registry superseded by a later pick. */
 async function load(files?:File[]){
  const id=++generation;
  profiles=[];selected='0';notice='';
  try{
   if(!files){
    const pick=(window as Window&{showDirectoryPicker?:(opts:{mode:string})=>Promise<FileSystemDirectoryHandle>}).showDirectoryPicker;
    if(!pick)throw Error('当前浏览器请使用文件选择器打开 bots.json。');
    const dir=await pick({mode:'read'});
    files=[await (await dir.getFileHandle('bots.json')).getFile()];
    try{files.push(await (await dir.getFileHandle('routines.json')).getFile())}
    catch(e){if(!(e instanceof DOMException&&e.name==='NotFoundError'))throw e}
   }
   const bots=files.find(f=>f.name==='bots.json'),jobs=files.find(f=>f.name==='routines.json');
   if(!bots||files.length!==(jobs?2:1))throw Error('请选择同一数据目录的 bots.json 和可选 routines.json。');
   const rows=decodeBots(await parse(bots));
   let skipped=0;
   if(jobs){
    const data=await parse(jobs) as {routines?:{name?:string;botId?:string}[]};
    if(!Array.isArray(data?.routines))throw Error('routines.json 缺少 routines 数组。');
    const path='/maus-routine.mjs';
    const {mausRoutine}=await import(path) as {mausRoutine:(r:unknown,id:string)=>Routine};
    for(const task of data.routines){
     const owner=rows.find(r=>typeof task?.botId==='string'&&task.botId.toLowerCase()===r.id);
     if(!owner){skipped++;continue}
     try{owner.routines.push(mausRoutine(task,owner.id))}
     catch(e){owner.routines.push({name:task.name||'未命名任务',error:message(e),schedule:{type:'invalid'},prompt:''})}
    }
   }
   if(id===generation){profiles=rows;notice=(rows.length?'选择角色并核对预览。':'没有可选角色。')+(skipped?' 有 '+skipped+' 项任务缺少匹配的 botId，无法导入。':'')}
  }catch(e){if(id===generation)notice=message(e)}
 }
 /** An imported routine is always a disabled draft. Applying a role is a separate explicit write. */
 async function submit(p:Profile,persist:boolean,job?:Routine){
  if(busy||p.error)return;
  busy=true;
  try{
   if(persist){await apply(p,true);profiles=[];notice='所选角色已应用。'}
   else{
    const r=await H.api.importMaus({id:p.id,name:p.name,soul:p.soul},job) as {jobId?:string;roleId:string};
    notice=r.jobId?'已关联定时任务 '+r.jobId+'。重复导入保留现有状态。':'已保存角色 '+r.roleId;
   }
  }catch(e){notice=message(e)}finally{busy=false}
 }
 /** Pasted profiles never carry integration credentials. */
 async function preview(){
  try{
   const data=JSON.parse(source);
   if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(k=>!['name','soul'].includes(k)))throw Error('请只粘贴一个角色的 name 和可选 soul 字段。');
   const p=decodeBots([{...data,id:'preview'}])[0];
   if(!p||p.error)throw Error('请核对角色名称和人格。');
   await apply(p,false);notice='已预览到表单，尚未保存。';
  }catch(e){notice=message(e)}
 }
 let chooser:HTMLInputElement;let selection=$state('未选择文件');
</script>
<section class="set-card"><h3>导入 MausBot 角色</h3>
<p class="field-hint">只读取所选配置。任务需单独导入，初始为暂停。不会导入密钥或接收名单。</p>
<div class="row wrap"><button class="btn" disabled={busy} onclick={()=>load()}>选择 MausBot 数据目录</button>
<button type="button" class="btn" disabled={busy} onclick={()=>chooser.click()}>选择文件</button><span class:file-name={selection!=='未选择文件'} data-ui-label>{selection}</span>
<input bind:this={chooser} hidden type="file" multiple accept=".json" disabled={busy} aria-label="选择 bots.json 和可选 routines.json" onchange={e=>{const files=Array.from(e.currentTarget.files??[]);selection=files.map(f=>f.name).join('、');e.currentTarget.value='';void load(files)}}/></div>
<select class="input" aria-label="待迁移角色" disabled={busy} bind:value={selected}>{#each profiles as p,i}<option value={String(i)}>{p.name} · {p.id}</option>{/each}</select>
{#if profile}
<pre class="field-hint">{profile.name} · {profile.id}{'\n'}{profile.soul??'原角色无 soul；新引擎角色人格为空'}{profile.error}{profile.omitted?' · 其余设置留在原文件。':''}</pre>
<button class="btn" disabled={busy||!!profile.error} onclick={()=>submit(profile,true)}>确认应用所选角色</button>
{#if !profile.error}
<button class="btn" disabled={busy} onclick={()=>submit(profile,false)}>确认保存引擎角色</button>
{#each profile.routines as r}<p>{r.name} · {r.error||r.schedule.at||('每 '+r.schedule.everyMinutes+' 分钟，锚点 '+(r.schedule as {anchorAt?:string}).anchorAt)}</p>
{#if !r.error}<details><summary>查看任务提示</summary><pre>{r.prompt}</pre></details><button class="btn" disabled={busy} onclick={()=>submit(profile,false,r)}>确认导入此停用草稿</button>{/if}
{/each}{/if}{/if}
<span role="status">{notice}</span>
<details><summary>粘贴单个角色</summary><textarea class="input" rows="3" aria-label="角色 JSON" bind:value={source}></textarea><button class="btn" disabled={busy} onclick={preview}>预览到表单</button></details>
</section>
