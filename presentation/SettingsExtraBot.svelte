<!-- Local integration settings use masked drafts. Channel status is refreshed separately from credentials. -->
<script lang="ts">
 import {untrack} from 'svelte';
 import {message} from './settings-state.ts';
 import {botPatch,lines,type Profile,type Bot,type Channel,type Extra,type Data} from './settings-extra.ts';
 import Maus from './SettingsExtraMaus.svelte';
 let {H,flash,dirty,version}:Extra=$props();
 type Reply={settings:Bot;status?:{enabled:boolean;channels?:{kind:string;state:string}[]}};
 type Assistant={settings:{codingAccess:string;excludedProjects:string[];digest:{enabled:boolean;time:string;timeZone:string;deliverToBot:boolean}};digest?:{lastStatus:string;lastRunAt:string;nextRunAt:string};projects?:{name:string;path:string}[];run?:{status:string;error?:string}};
 let reply=$state.raw<Reply>(),b=$state<Bot>(),channels=$state<(Channel&{allow:string})[]>([]),error=$state(''),busy=$state(false),touched=false,sequence=0;
 let assistant=$state.raw<Assistant>(),pending=$state(false),problem=$state('');
 /** A push updates live status but leaves typed secrets and access lists untouched. */
 async function read(){
  const id=++sequence;
  try{const data=await H.api.bot() as Reply;if(id!==sequence)return;
   reply=data;error='';if(touched||busy)return;
   b={enabled:false,name:'Trutina',project:'',access:'read',persona:'',...structuredClone(data.settings as Partial<Bot>)};
   channels=['feishu','telegram'].map(kind=>{
    const c=data.settings.channels?.find(row=>row.kind===kind);
    return {enabled:false,kind,token:'',proxy:'',appId:'',appSecret:'',...c,allow:(c?.allowUsers??[]).join('\n')};
   });
  }catch(e){if(id===sequence)error=message(e)}
 }
 $effect(()=>{void version;untrack(()=>{void read()})});
 /** Save the complete reviewed channel draft only on submit. */
 async function submit(){
  if(!b||busy)return;busy=true;sequence++;
  try{reply=await H.api.saveBot(botPatch(b,channels)) as Reply;touched=false;dirty(false);flash('已保存并应用')}
  catch(e){flash(message(e),true)}finally{busy=false;if(!touched)await read()}
 }
 /** A role update is deliberately independent of any unsaved channel credentials. */
 async function apply(p:Profile,persist:boolean){
  if(!b||busy)throw Error('请等待配置读取完成。');
  if(persist){busy=true;try{reply=await H.api.saveBot({name:p.name,...(p.soul===undefined?{}:{persona:p.soul})}) as Reply}finally{busy=false}}
  else touch();
  b.name=p.name;if(p.soul!==undefined)b.persona=p.soul;
 }
 function touch(){touched=true;dirty(true)}
 /** Digest actions cannot close over a draft bot token or change other assistant settings. */
 async function update(patch?:Data,run=false){
  if(pending)return;pending=true;
  try{
   if(run&&!await H.confirm({title:'立即生成简报',body:'可能使用模型额度，并按已有投递配置推送。',ok:'生成'}))return;
   assistant=await (run?H.api.runDigest():patch?H.api.saveAssistant(patch):H.api.assistant()) as Assistant;
   problem='';
   if(run)flash(assistant.run?.status==='posted'?'简报已生成':assistant.run?.status==='quiet'?'没有新内容，未生成简报':'生成失败 '+(assistant.run?.error||''),assistant.run?.status==='failed');
   else if(patch)flash('已保存');
  }catch(e){problem=message(e)}finally{pending=false}
 }
 $effect(()=>{untrack(()=>{void update()})});
 const states:Record<string,string>={off:'未启动',connecting:'连接中',online:'在线',error:'出错',posted:'已生成',quiet:'无新内容',failed:'失败'};
</script>
<div class="set-head"><h2>机器人</h2></div>
{#if error}<div role="alert">{error}<button class="btn" onclick={read}>重新读取</button></div>{/if}
{#if b&&reply}
<section class="set-card"><h3>状态</h3>
<div class="bot-status" data-bot-status="">
{#each reply.status?.channels??[] as c}<span class={'bot-chan st-'+c.state}><i class="dot"></i>{c.kind==='feishu'?'飞书':c.kind} · {states[c.state]||c.state}{c.state==='error'?' 请核对凭据和连接。':''}</span>
{:else}{!reply.status?.channels?'渠道实时状态未知，请重新打开本页核对。':reply.status.enabled?'没有启用的渠道':'机器人未启用'}{/each}
</div><p class="field-hint">{reply.settings.enabled?'机器人已启用':'机器人已关闭'} · {reply.settings.access==='edit'?'私聊可修改':'私聊只读'} · 群聊只读
{#each reply.settings.channels??[] as c} · {c.kind==='feishu'?'飞书':c.kind==='telegram'?'Telegram ':c.kind}{c.enabled?'已启用，'+(c.allowUsers?.length?'名单 '+c.allowUsers.length+' 项':'名单为空，不接收消息'):'已关闭'}{/each}</p>
<p class="field-hint">发送者需要通过配对和渠道名单检查。消息会发回外部聊天。Bunny 空间按项目与成员隔离，按只读权限处理。在已配对的私聊中用 /bunny 查看只读派发命令。</p></section>
<section class="set-card" data-anchor="assistant"><h3>助手模式</h3>
{#if problem}<p role="alert">{problem}<button class="btn" onclick={()=>update()}>重新读取</button></p>{/if}
{#if assistant}
{@const s=assistant.settings}
<p class="field-hint">仅摘要可阅读项目、标题、请求开头、改动与结论。完整只读还包括最近几轮原文。助手无法改文件和运行命令，密钥样式的内容会隐藏。</p>
<label>编程数据访问<select disabled={pending} class="input" value={s.codingAccess} onchange={e=>update({codingAccess:e.currentTarget.value})}><option value="off">关闭</option><option value="summary">仅摘要</option><option value="full">完整只读</option></select></label>
<label>排除的项目及子目录<textarea class="input mono" rows="3" disabled={pending} value={(s.excludedProjects??[]).join('\n')} onchange={e=>update({excludedProjects:lines(e.currentTarget.value)})}></textarea></label>
{#each (assistant.projects??[]).slice(0,8) as p}<button class="chip xs" title={p.path} disabled={pending} onclick={()=>update({excludedProjects:[...new Set([...(s.excludedProjects??[]),p.path])]})}>+ {p.name}</button>{/each}
<div class="set-row"><span>每日简报</span><input aria-label="每日简报" class="switch" role="switch" type="checkbox" disabled={pending} checked={s.digest.enabled} onchange={e=>update({digest:{enabled:e.currentTarget.checked}})}/></div>
<label>简报时间（{s.digest.timeZone}）<input type="time" class="input" value={s.digest.time} disabled={pending} onchange={e=>update({digest:{time:e.currentTarget.value}})}/></label>
<div class="set-row"><span>同时推送到机器人渠道</span><input aria-label="同时推送到机器人渠道" type="checkbox" role="switch" class="switch" disabled={pending} checked={s.digest.deliverToBot} onchange={e=>update({digest:{deliverToBot:e.currentTarget.checked}})}/></div>
<button class="btn" disabled={pending} onclick={()=>update(undefined,true)}>立即生成</button>
<span class="field-hint">{assistant.digest?.lastStatus?(states[assistant.digest.lastStatus]??assistant.digest.lastStatus)+' · '+assistant.digest.lastRunAt:'还没有运行过'} {assistant.digest?.nextRunAt?'下次 '+assistant.digest.nextRunAt:''}</span>
{/if}</section>
<Maus {H} {apply}/>
<form onsubmit={e=>{e.preventDefault();void submit()}} oninput={touch} onchange={touch}>
<section class="set-card"><h3>基本</h3>
<div class="set-row"><span>启用机器人</span><input aria-label="启用机器人" type="checkbox" role="switch" class="switch" bind:checked={b.enabled}/></div>
<div class="grid2"><label>名称<input class="input" bind:value={b.name}/></label>
<label>模型<select class="input" bind:value={b.modelId}><option value="">默认模型</option>{#each H.state.models??[] as m}<option value={m.id}>{m.name||m.id}</option>{/each}</select></label></div>
<label>人格<textarea class="input" rows="3" bind:value={b.persona}></textarea></label>
<div class="row"><label>项目目录<input class="input" bind:value={b.project}/></label><button class="btn" type="button" onclick={async()=>{if(b){const dir=await H.pickFolder(b.project);if(dir){b.project=dir;touch()}}}}>选择</button></div>
<label>访问权限<select class="input" bind:value={b.access}><option value="read">只读（推荐）</option><option value="edit">可修改</option></select></label></section>
{#each channels as c (c.kind)}
{@const title=c.kind==='feishu'?'飞书':'Telegram'}
<section class="set-card"><div class="set-row"><span>启用{title}</span><input aria-label="启用{title}" type="checkbox" role="switch" class="switch" bind:checked={c.enabled}/></div>
<div class="grid2">{#if c.kind==='feishu'}<label>App ID<input class="input" bind:value={c.appId}/></label><label>App Secret<input type="password" autocomplete="off" class="input" bind:value={c.appSecret}/></label>
{:else}<label>Bot Token<input type="password" autocomplete="off" class="input" bind:value={c.token}/></label><label>代理<input class="input" bind:value={c.proxy}/></label>{/if}</div>
<label>允许的用户<textarea class="input mono" rows="2" bind:value={c.allow} placeholder="每行一个用户 ID，留空不接收消息"></textarea></label></section>
{/each}
<div class="row sticky-actions"><button class="btn primary" disabled={busy}>保存并应用</button><span class="field-hint">密钥只保存在本机，保持打码值即可沿用。</span></div>
</form>{/if}
