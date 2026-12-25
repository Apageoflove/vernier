<!-- Skills remain discoverable while their bodies load only on explicit request. -->
<script lang="ts">
 import {onMount} from 'svelte';
 import type {Extra,Data} from './settings-extra.ts';
 import {message} from './settings-state.ts';
 type Skill={pendingReview?:string;name:string;description:string;enabled:boolean;source:string;category:string;uses30d:number;covered?:string;autoRoute:boolean;triggers:string[]};
 type Catalog={skills:Skill[];budget:{mode:string};routerModel?:string;capabilities?:{label:string;activation:string}[];archived:string[]};
 let {H,flash,dirty}:Extra=$props();
 let catalog=$state.raw<Catalog>(),pending=$state(false),query=$state(''),error=$state(''),name=$state(''),content=$state(''),path=$state(''),pairs=$state(''),bodies=$state<Record<string,string>>({});
 /** The mutation and its refresh have separate outcomes. Never repeat an acknowledged mutation. */
 async function run(op='',body:Data={}){
  if(pending)return;pending=true;error='';
  try{
   if(op){
    const r=await H.api.skillSettings('skills/'+op,body) as {content:string;pairs:{a:string;b:string;similarity:number}[]};
    if(op==='view'){bodies[String(body.name)]=r.content;return}
    if(op==='duplicates'){pairs=r.pairs.map(p=>p.a+' / '+p.b+' · '+Math.round(p.similarity*100)+'%').join('\n')||'没有相似描述';return}
    flash('已保存');bodies={};catalog=undefined;
    if(op==='create'){name='';content='';dirty(false)}if(op==='import'){path='';dirty(false);flash('已导入 '+String((r as {name?:string}).name??'技能'))}
   }
   catalog=await H.api.skillSettings('skills') as Catalog;
  }catch(e){error=message(e)}finally{pending=false}
 }
 onMount(()=>{void run()});
</script>
<h2>技能</h2>
<section class="set-card"><h3>技能如何运行</h3>
<p class="field-hint">停用自动触发后仍可用 /skill 指定技能。近 30 天触发数来自路由选中记录，调用和激活可在「技能使用」核对。</p></section>
<section class="set-card skill-install"><h3>导入技能</h3>
<form class="row" onsubmit={e=>{e.preventDefault();void run('import',{path:path.trim()})}}>
<label>GitHub 链接、目录或 ZIP 的本机路径<input class="input" placeholder="https://github.com/…/tree/main/skills/…" bind:value={path} oninput={()=>dirty(true)}/></label>
<button type="submit" class="btn primary" disabled={pending||!path.trim()}>扫描并导入</button></form>
<p class="field-hint">只导入你信任的公开仓库。下载所选目录并校验文件，安装时不执行脚本。</p></section>
{#if error}<p role="alert">{error}<button class="btn" onclick={()=>run()}>重新读取</button></p>{/if}
{#if catalog}
<section class="set-card skill-catalog"><h3>已安装 · {catalog.skills.length}</h3>
{#if catalog.budget?.mode!=='fits'}<p class="field-hint">技能描述已按上下文预算缩短，所有名称仍可检索。</p>{/if}
<label>可选路由复核模型<select class="input" disabled={pending} value={catalog.routerModel||''} onchange={e=>run('router',{modelId:e.currentTarget.value||null})}><option value="">关闭（使用本地匹配）</option>{#each H.state.models??[] as m}<option value={m.id}>{m.name||m.id}</option>{/each}</select></label>
<div class="row"><input class="input" aria-label="搜索技能" placeholder="搜索技能" bind:value={query}/><button class="btn" disabled={pending} onclick={()=>run('duplicates')}>查重</button></div>
{#if pairs}<pre>{pairs}</pre>{/if}
{#each catalog.skills.filter(s=>(s.name+' '+s.description).toLowerCase().includes(query.toLowerCase())) as s (s.name)}
<div class="skill-row"><details><summary><strong>{s.name}</strong><span class:skill-active={s.enabled}>{s.enabled?'已启用':'已停用'}</span></summary>
{#if s.pendingReview}<p class="field-hint">复盘证据待核对，已暂停使用。查看原文后可重新启用。</p>{/if}
<p>{s.description}</p><p>{s.category} · 近 30 天触发 {s.uses30d} 次 {s.covered?' · 系统能力 '+s.covered:''}</p>
<div class="row wrap"><button class="btn" disabled={pending} onclick={()=>run('update',{name:s.name,enabled:!s.enabled})}>{s.enabled?'停用':s.pendingReview?'复核后启用':'启用'}</button>
<button class="btn" disabled={pending} onclick={()=>run('update',{name:s.name,autoRoute:!s.autoRoute})}>{s.autoRoute?'关闭自动触发':'开启自动触发'}</button>
<button class="btn" disabled={pending} onclick={()=>run('view',{name:s.name})}>查看 SKILL.md</button>
</div>
<form class="row" onsubmit={e=>{e.preventDefault();void run('update',{name:s.name,triggers:String(new FormData(e.currentTarget).get('words')).split(/[,，、]/).map(v=>v.trim()).filter(Boolean)})}}>
<label>触发词<input class="input" name="words" value={s.triggers.join(', ')}/></label><button class="btn" disabled={pending}>保存触发词</button></form>
{#if bodies[s.name]}<pre>{bodies[s.name]}</pre>{/if}</details>
{#if s.source==='runtime'}<button type="button" class="btn xs danger" aria-label={'移入回收站 '+s.name} disabled={pending} onclick={()=>run('delete',{name:s.name})}>移除</button>
{:else}<button class="btn xs" disabled={pending} onclick={()=>run('update',{name:s.name,enabled:!s.enabled})}>{s.enabled?'停用':s.pendingReview?'复核后启用':'启用'}</button>{/if}
</div>
{/each}</section>
<section class="set-card"><h3>创建技能</h3><label>名称<input class="input" bind:value={name} oninput={()=>dirty(true)}/></label><label>SKILL.md<textarea class="input" rows="6" bind:value={content} oninput={()=>dirty(true)}></textarea></label><button class="btn primary" disabled={pending} onclick={()=>run('create',{name,content})}>创建</button></section>
<section class="set-card"><h3>回收站</h3>{#each catalog.archived??[] as id}<button class="btn" disabled={pending} onclick={()=>run('restore',{id})}>恢复 {id.slice(37)}</button>{:else}<p class="muted">暂无可恢复的技能</p>{/each}</section>
{/if}
