<!-- Scope-bound hook trust, editable event groups and redacted run receipts. -->
<script lang="ts">
 import {onMount} from 'svelte';
 import type {Data,Extra} from './settings-extra.ts';
 import {message} from './settings-state.ts';
 let {H,dirty,flash}:Extra=$props();
 type Spec={type:string;enabled?:boolean;timeout?:number;name?:string;command?:string;onFailure?:string};
 type Config={hooks:Record<string,{matcher?:string;hooks:Spec[]}[]>};
 type View={config:Config;trusted:boolean;events:string[];learningEnabled?:boolean;verifyNotice?:boolean;learning?:string;verification?:string;recentRuns?:{event:string;decision:string;ms:number;builtin:string}[]};
 const session=$derived(H.state as Extra['H']['state']&{convs:Map<string,{project?:string;archived?:boolean}>;selectedProject?:string});
 const events:Record<string,string>={SessionStart:'会话开始',UserPromptSubmit:'提交消息',PreToolUse:'工具调用前',PostToolUse:'工具调用后',Stop:'回复结束',PreCompact:'压缩上下文前',SessionEnd:'会话结束'};
 const labels:Record<string,string>={...events,ToolLoop:'工具循环',NoProgress:'无进展保护',Breaker:'故障熔断',SubagentStop:'子代理停机补证','destructive-operation-gate':'高风险操作','compaction-guard':'压缩保护'};
 const results:Record<string,string>={allow:'放行',block:'阻止',error:'脚本错误',timeout:'超时',pause:'暂停',retry:'请求补证',ask:'请求审批',deny:'拒绝',preserve:'保留上下文'};
 const builtin:Record<string,string>={'completion-gate':'完工声明检查','verify-gate':'验证检查','ledger-gate':'账本检查'};
 let user=$state.raw<View>(),local=$state.raw<View>(),config=$state<Config>({hooks:{}}),event=$state('Stop'),advanced=$state(false),raw=$state(''),waiting=$state(false),status=$state(''),project=$state<string>(),id=$state<string|null>(),epoch=0;
 let history=$derived(id&&Array.isArray(local?.recentRuns)?local.recentRuns.filter(r=>r&&Object.hasOwn(labels,r.event)&&Object.hasOwn(results,r.decision)).slice(0,20):[]);
 const none='无可核记录';
 const last=(...names:string[])=>{const r=history.find(r=>names.includes(r.event)||names.includes(r.builtin));return r?results[r.decision]:none};
 /** Match trusted built-in identifiers only, never a command string or arbitrary event label. */
 function source(name:string){
  const entries=[user,local].flatMap(v=>v?.trusted&&Array.isArray(v.config.hooks.Stop)?v.config.hooks.Stop.flatMap(g=>Array.isArray(g?.hooks)?g.hooks.filter(h=>h?.type==='builtin'&&h.name===name).map(h=>({on:h.enabled!==false&&(g.matcher??'*')==='*',source:v===local?'项目配置':'用户配置'})):[]):[]);
  const enabled=[...new Set(entries.filter(e=>e.on).map(e=>e.source))];
  return enabled.join('、')||(!user||(project&&!local)?'配置未核实':entries.length?'配置已停用或不匹配':name==='completion-gate'?'宿主默认':'未配置');
 }
 function current(){return session.currentId===id&&(id?session.convs.get(id)?.project===project&&!session.convs.get(id)?.archived:session.selectedProject===project)}
 const scope=()=>id?{project,conversationId:id}:{project};
 function valid(c:Config){return !!c?.hooks&&typeof c.hooks==='object'&&!Array.isArray(c.hooks)}
 function editable(c:Config){return valid(c)&&Object.entries(c.hooks).every(([k,groups])=>user?.events.includes(k)&&Array.isArray(groups)&&groups.every(g=>(g?.matcher==null||typeof g.matcher==='string')&&Array.isArray(g?.hooks)&&g.hooks.every(h=>['builtin','command'].includes(h?.type))))}
 /** Treat the user and project files independently. Discard both on conversation changes. */
 async function read(){
  const stamp=++epoch;id=session.currentId;project=id?session.convs.get(id)?.project:session.selectedProject;
  waiting=true;status='';user=undefined;local=undefined;dirty(false);
  const [a,b]=await Promise.allSettled([H.api.skillSettings('hooks'),project?H.api.skillSettings('hooks/inspect',scope()):null]);
  if(stamp!==epoch)return;waiting=false;if(!current()){status='会话已切换，请重新读取。';return}
  const u=a.status==='fulfilled'?a.value as View:null,p=b.status==='fulfilled'?b.value as View:null;
  if(u&&valid(u.config)&&Array.isArray(u.events)&&u.events.length&&u.events.every(k=>Object.hasOwn(events,k))){
   user=u;config=structuredClone(u.config);event=u.events[0];advanced=!editable(config);raw=JSON.stringify(config,null,2);
  }
  if(p&&valid(p.config)&&typeof p.trusted==='boolean')local=p;
 }
 onMount(()=>{void read();const sync=()=>{if(!current())void read()};window.addEventListener('harness:current-conversation',sync);return ()=>{epoch++;window.removeEventListener('harness:current-conversation',sync)}});
 function switchMode(){
  try{
   if(advanced){const c=JSON.parse(raw);if(!editable(c))throw Error('请修正 JSON 中的事件、钩子组或执行类型后返回表单');config=c}
   else raw=JSON.stringify(config,null,2);
   advanced=!advanced;
  }catch(e){flash(message(e),true)}
 }
 /** Never carry a project trust grant across a change of session. */
 async function commit(kind:'user'|'project'){
  if(!current())return read();if(waiting)return;
  const stamp=epoch;waiting=true;
  try{
   if(kind==='user')await H.api.skillSettings('hooks/save',{config:advanced?JSON.parse(raw):$state.snapshot(config),trust:true});
   else if(local)await H.api.skillSettings(local.trusted?'hooks/revoke':'hooks/save',local.trusted?scope():{...scope(),config:local.config,trust:true});
   if(stamp===epoch){flash('已保存');await read()}
  }catch(e){
   if(stamp!==epoch)return;
   if([401,403].includes((e as {status:number})?.status))await read();
   else status='操作未完成。请核对配置、脚本路径和信任状态后重试。';
  }finally{if(stamp===epoch)waiting=false}
 }
 /** Do not rewrite an unsupported command unless its field is actually changed. */
 function path(command?:string){const m=/^node\s+(?:"([^"\r\n]+)"|([^\s"\x27]+))$/.exec(command??'');return m?.[1]||m?.[2]||''}
 const agents=$derived(H.state.settings.subagents as {enabled?:boolean;verifyGate?:boolean}|undefined);
 const verification=new Map([['passed','已通过'],['failed','未通过'],['unverified','未验证']]);
 const learning=new Map([['answered','已答复'],['pending','待答复'],['cancelled','已取消']]);
</script>
<div class="operator-hooks">
<header class="set-head"><h2>钩子</h2><button class="btn" onclick={read}>刷新记录</button></header>
{#if waiting}<p role="status">正在核对…</p>{/if}
{#if status}<p role="alert">{status}</p>{/if}

<section class="set-card"><h3>内置保护</h3><ul class="operator-protections">
{#each [['完工声明检查',source('completion-gate'),'核对实跑证据',last('completion-gate')],['完成前验证',agents?.enabled&&agents.verifyGate!==false?'子代理设置开启':'子代理设置未开启','高风险编辑轮次独立验证',id&&local?.verifyNotice?'有验证提醒':none],['工具循环与熔断','宿主自动','重复调用、缺少进展或连续失败时停下',last('ToolLoop','NoProgress','Breaker')],['子代理停机补证','宿主自动','缺少必要证据时要求补充一次',last('SubagentStop')],['操作权限','宿主权限策略','高风险操作审批',last('destructive-operation-gate')],['学习反问',!id||typeof local?.learningEnabled!=='boolean'?'项目状态未知':local.learningEnabled?'项目已开启':'项目已关闭','编辑轮次命中学习目标时询问',learning.get(local?.learning||'')||none]] as row}
<li><strong>{row[0]}</strong><span>{row[1]}</span><p class="field-hint">{row[2]} · {row[3]}</p></li>{/each}</ul>
<p>最近结果仅取当前会话可核实的记录。最近轮次核验 · {verification.get(local?.verification||'')||none}</p>
<details><summary>回复结束时的可选检查</summary>{#each ['verify-gate','ledger-gate'] as k}<p>{builtin[k]} · {source(k)} · {last(k)}</p>{/each}</details></section>
<section class="set-card"><h3>用户钩子</h3><p class="field-hint">设置跨项目生效。脚本会收到事件与相应数据，只信任已核对的内容。</p>
{#if user}
<form oninput={()=>dirty(true)} onsubmit={e=>{e.preventDefault();void commit('user')}}>
{#if advanced}<label>钩子配置 JSON<textarea class="input mono" rows="12" bind:value={raw}></textarea></label>
{:else}
<div class="hook-add"><label>触发事件<select class="input" bind:value={event}>{#each user.events as k}<option value={k}>{events[k]} ({k})</option>{/each}</select></label>
<button class="btn" type="button" onclick={()=>{config.hooks[event]=[...(config.hooks[event]||[]),{hooks:[{type:'command',command:''}]}];dirty(true)}}>添加钩子组</button></div>
<div class="hook-list">
{#each Object.entries(config.hooks) as [key,groups]}
{#each groups as group,i (group)}
<fieldset class="hook-group" data-event={key}><legend>{events[key]} ({key})</legend>
<label>匹配工具<input class="input" placeholder="默认 *，多项用 | 分隔" value={group.matcher??''} oninput={e=>{group.matcher=e.currentTarget.value.trim()||undefined}}/></label>
{#each group.hooks as spec,j (spec)}
<div class="hook-row"><div class="row"><strong>钩子 {j+1}</strong><button class="btn sm" type="button" onclick={()=>{group.hooks.splice(j,1);dirty(true)}}>移除此钩子</button></div>
<div class="set-row"><span>启用此钩子</span><input aria-label="启用此钩子" type="checkbox" role="switch" class="switch" checked={spec.enabled!==false} onchange={e=>spec.enabled=e.currentTarget.checked}/></div>
<label>执行方式<select class="input" value={spec.type} onchange={e=>{spec.type=e.currentTarget.value;delete spec.name;delete spec.command;if(spec.type==='builtin')spec.name='';else spec.command=''}}>
<option value="command">运行本机 Node.js 脚本</option>{#if key==='Stop'||spec.type==='builtin'}<option value="builtin">使用内置检查</option>{/if}</select></label>
{#if spec.type==='builtin'}<label>内置检查<select class="input" bind:value={spec.name}><option value="">选择内置检查</option>{#each Object.entries(builtin) as [k,name]}<option value={k}>{name}</option>{/each}</select></label>
{:else}<label>脚本路径<input class="input mono" value={path(spec.command)} placeholder="脚本绝对路径，支持 .js、.mjs 或 .cjs" oninput={e=>spec.command='node "'+e.currentTarget.value.trim()+'"'}/></label>
{#if spec.command&&!path(spec.command)}<small>已有命令格式无法显示，请在高级 JSON 中核对。</small>{/if}{/if}
<div class="hook-options"><label>超时（秒）<input class="input" type="number" min="0.05" max="120" step="any" placeholder="默认 30 秒" value={spec.timeout} oninput={e=>spec.timeout=e.currentTarget.value?e.currentTarget.valueAsNumber:undefined}/></label>
<label>出错或超时<select class="input" value={spec.onFailure??''} onchange={e=>spec.onFailure=e.currentTarget.value||undefined}><option value="">跟随执行类型默认值</option><option value="allow">继续</option><option value="block">阻止</option></select></label></div>
</div>{/each}
<div class="row"><button class="btn sm" type="button" onclick={()=>{group.hooks.push({type:'command',command:''});dirty(true)}}>在此组添加钩子</button>
<button type="button" class="btn sm" onclick={()=>{groups.splice(i,1);if(!groups.length)delete config.hooks[key];dirty(true)}}>移除钩子组</button></div>
</fieldset>{/each}
{:else}<p>尚未设置用户钩子。选择触发事件以添加钩子组。</p>{/each}</div>
{/if}
<div class="row"><button class="btn primary" disabled={waiting}>信任并保存</button><button type="button" class="btn" onclick={switchMode}>{advanced?'返回表单':'编辑高级 JSON'}</button></div>
</form>
{:else if !waiting}<p>用户配置读取失败或内容不完整。已暂停编辑。</p><button class="btn" onclick={read}>重新读取</button>{/if}</section>
<section class="set-card"><h3>当前项目</h3>
{#if local}<p>{local.trusted?'当前配置已受信任。':'当前配置尚未受信任。'}</p>
<details><summary>审阅项目配置</summary><pre class="hook-preview">{JSON.stringify(local.config,null,2)}</pre></details>
<button class="btn" disabled={waiting} onclick={()=>commit('project')}>{local.trusted?'撤销信任':'信任此配置与脚本'}</button>
{:else if project&&!waiting}<p>无权访问当前会话，或项目配置读取失败。</p><button class="btn" onclick={read}>重新读取</button>
{:else if !project}<p>打开本地项目对话后可核对该项目的配置和运行记录。</p>{/if}</section>
<section class="set-card"><h3>工具与扩展</h3><p>只读轮次、子代理、机器人和定时任务不运行自定义脚本。安装扩展不会自动信任脚本。</p></section>
<section class="set-card"><h3>最近运行</h3><p class="field-hint">仅核对当前会话最近 32 轮和日志末尾 256 KiB，最多 20 条。较早记录可能不全。</p>
<ul class="hook-runs">{#each history as r}<li>{Object.hasOwn(builtin,r.builtin)?builtin[r.builtin]:labels[r.event]} · {results[r.decision]} {Number.isSafeInteger(r.ms)&&r.ms>=0?r.ms+' ms':''}</li>{:else}<li>当前会话无可核记录。</li>{/each}</ul></section>
</div>
