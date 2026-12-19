<!-- Each selection owns its request epoch, including a switch away and back to the same conversation. -->
<script lang="ts">
 import {onMount,flushSync,tick} from 'svelte';
 import type {ExtraHost} from './settings-extra.ts';
 import {message} from './settings-state.ts';
 let {H,revision}:{H:ExtraHost;revision:number}=$props();
 type Proposal={id:string;key:string;reason:string;version:string;expiresAt:string;status:string;before:boolean;after:boolean;sources:number;checks:number;regressions:number;rollbackPoint:string};
 type Replay={enabled:boolean;busy:boolean;pending:number;message:string;proposals:Proposal[]};
 type Entry={id:string;text:string;scope:string;source_kind:string;status:string;audienceLabel?:string;agent_id:string;supersedes:string[]};
 type Bindings={project:string;bots:{id:string;audience:boolean;channel:string;account:string;chat:string;sender:string;home:string}[]};
 const origin=()=>{const id=H.state.currentId;const c=id?(H.state as ExtraHost['state']&{convs:Map<string,{origin?:string;project?:string}>}).convs.get(id):undefined;return {id,project:c?.project,owner:!!c&&(c.origin??'user')==='user'}};
 let scope=$state.raw(origin()),replay=$state.raw<Replay>(),problem=$state(''),pending=$state(false),region=$state<HTMLElement>();
 let entries=$state.raw<Entry[]>(),bindings=$state.raw<Bindings>(),proposals=$state.raw<Entry[]>(),feedback=$state(''),writing=$state(false);
 let controller=new AbortController(),query=0;
 function current(s:ReturnType<typeof origin>){const next=origin();return s===scope&&s.id===next.id&&s.project===next.project&&s.owner===next.owner&&!controller.signal.aborted}
 /** Flush old controls before the caller may dispatch another action in the same task. */
 function sync(){
  if(current(scope))return;
  controller.abort();controller=new AbortController();
  flushSync(()=>{scope=origin();replay=undefined;problem='';pending=false;entries=undefined;proposals=undefined;bindings=undefined;feedback='';writing=false});
  void send('view');
 }
 onMount(()=>{
  const event=(ev:Event)=>{if(['conversation','conversation_deleted'].includes((ev as CustomEvent).detail?.type))queueMicrotask(()=>{if(!controller.signal.aborted)sync()})};
  window.addEventListener('harness:current-conversation',sync);window.addEventListener('harness:event',event);void send('view');
  return ()=>{controller.abort();window.removeEventListener('harness:current-conversation',sync);window.removeEventListener('harness:event',event)};
 });
 /** Suppress raw backend errors and never accept an ambiguous opt-in state. */
 async function send(action:string,id?:string){
  const s=scope;
  if(!current(s)||!s.id||!s.owner||!s.project||pending)return;
  const focused=region?.contains(document.activeElement);pending=true;problem='';
  try{
   const r=await H.api.learningReplay(s.id,action,id,controller.signal) as Replay;
   if(typeof r?.enabled!=='boolean'||typeof r.busy!=='boolean'||!Array.isArray(r.proposals))throw Error('invalid');
   if(current(s))replay=r;
  }catch(e){if(current(s)){replay=undefined;problem=[401,403].includes((e as {status:number})?.status)?'当前会话无权查看离线提案。':'当前宿主暂不支持离线提案或连接不可用。'}}
  finally{if(current(s)){
   pending=false;await tick();
   if(focused&&current(s)&&document.activeElement===document.body)region?.querySelector<HTMLElement>(['enable','disable'].includes(action)?'input':'button:not(:disabled)')?.focus({preventScroll:true});
  }}
 }
 /** Fail independently when one of the three host features is unavailable. */
 async function read(s:ReturnType<typeof origin>){
  if(!s.id)return;
  const seq=++query;
  const result=await Promise.allSettled(['memoryProposals','ownerMemoryEntries','memoryBindings'].map(async (op,i)=>!i||s.owner?H.api[op](s.id):null));
  if(!current(s)||query!==seq)return;
  const [p,c,b]=result.map(r=>r.status==='fulfilled'?r.value:null);
  proposals=(p as {proposals?:Entry[]})?.proposals;entries=(c as {entries?:Entry[]})?.entries;bindings=b as Bindings|undefined;
  if(result.some(r=>r.status==='rejected'))feedback='部分记忆数据读取失败，请刷新。';
 }
 $effect(()=>{void revision;void read(scope)});
 async function change(op:string,...args:unknown[]){
  const s=scope;if(!current(s)||!s.id||writing)return;
  writing=true;feedback='';
  try{await H.api[op](s.id,...args)}catch(e){if(current(s))feedback=message(e)}
  finally{if(current(s)){await read(s);if(current(s))writing=false}}
 }
 function status(item:Proposal){return item.status==='revoked'?'已撤销':item.status==='expired'||(item.expiresAt&&Date.parse(item.expiresAt)<=Date.now())?'已失效':item.status==='proposal-only'?'仅提案':'待核实'}
 const value=(v:boolean)=>v===true?'开启':v===false?'关闭':'未知';
 const count=(n:number)=>Number.isSafeInteger(n)&&n>=0?n:'未知';
</script>
<section bind:this={region} class="set-card" data-anchor="learning-replay"><h3>本项目离线故障提案</h3>
<div class="replay-content" aria-busy={pending}>
{#if !scope.id||!scope.owner||!scope.project}<span>打开本人的项目对话后，可在这里查看离线提案。</span>
{:else if problem}<div role="status">{problem}</div><button class="btn sm" onclick={()=>send('view')}>重新读取</button>
{:else if replay}
<div class="field-hint">仅限当前对话所属项目 · {scope.project}</div>
<div class="set-row"><span>采集本项目故障</span><input type="checkbox" class="switch" role="switch" disabled={pending} aria-label="采集本项目故障" checked={replay.enabled} onchange={e=>{const enabled=e.currentTarget.checked;e.currentTarget.checked=!enabled;void send(enabled?'enable':'disable')}}/></div>
<p class="field-hint">默认关闭。仅采集开启后你手动发起的任务中的脱敏故障事实，只保存在本机，不外发。</p>
<div class="run-head"><span role="status">{replay.busy?'正在回放 · ':''}待重试 {count(replay.pending)} 条</span>
<button class="btn sm replay-action" disabled={pending||!replay.enabled||replay.busy||!(replay.pending>0)} onclick={()=>send('replay')}>重试已授权故障</button>
<button class="btn sm replay-action" disabled={pending} onclick={()=>send('view')}>刷新</button></div>
{#if replay.message}<div role="status">{replay.message}</div>{/if}
<p class="field-hint">仅生成提案。未验证实际收益前，不进入影子运行，也不生效。</p>
<ul class="run-list">
{#each replay.proposals as item}
{@const label=item.key==='splitByDeliverable'?'按交付物分工':item.key==='resumeMissingOutput'?'续写缺失的输出':'其他策略'}
<li class="run-item"><div class="run-head"><strong>{label}</strong> {value(item.before)} → {value(item.after)} <span class="tag">{status(item)}</span>
{#if item.id&&status(item)==='仅提案'}<button class="btn sm replay-action" aria-label={'撤销提案 · '+label} disabled={pending} onclick={()=>send('revoke',item.id)}>撤销提案</button>{/if}</div>
<div>{item.reason==='uncovered-writer'?'交付物缺少负责人':item.reason==='output-limit'?'输出达到上限':'原因待核实'} · 脱敏来源 {count(item.sources)} 条 · 反例 {count(item.checks)} 项 · 退化 {count(item.regressions)} 项</div>
<div class="field-hint">版本 {item.version||'未知'} · 失效时间 {item.expiresAt?new Date(item.expiresAt).toLocaleString('zh-CN'):'未知'} · 回滚点 {item.rollbackPoint||'未知'}</div></li>
{/each}</ul>{#if !replay.proposals.length}<span class="muted">暂无离线提案。</span>{/if}
{:else}正在读取…{/if}</div></section>
{#if entries}<section class="set-card owner-memory-entries"><h3>项目记忆（只读）</h3>{#each entries as e}<div class="set-row"><p>{e.text}</p><span class="field-hint">{e.scope} · {e.source_kind} · {e.status}</span></div>{:else}暂无可浏览条目。{/each}</section>{/if}
{#if bindings}<section class="set-card"><h3>项目与机器人共享记忆</h3><p>{bindings.project}</p>
{#each bindings.bots as b}<div class="set-row"><span>{b.channel} · {b.account} · {b.chat} · {b.sender} · {b.home}</span>
<button class="btn sm" disabled={writing} onclick={()=>change('bindMemoryBot',b.id,!b.audience)}>{b.audience?'撤销绑定':'双向绑定'}</button></div>{:else}尚无已验证的渠道机器人。{/each}</section>{/if}
<section class="set-card"><h3>当前对话的记忆建议</h3>
{#each proposals??[] as p}<p>{p.text}</p><p class="field-hint">{p.audienceLabel??p.scope} · {p.source_kind} · {p.agent_id}</p>
{#if p.supersedes?.length}<p>将替代 {p.supersedes.join('、')}</p>{/if}
{#each [['approve','批准'],['reject','拒绝']] as pair}<button class="btn sm" disabled={writing} onclick={()=>change('decideMemoryProposal',p.id,p.scope,pair[0])}>{pair[1]}</button>{/each}
{:else}{scope.id?'当前对话没有待审批建议。':'打开对话后可查看其记忆建议。'}{/each}
{#if feedback}<div role="alert">{feedback}<button class="btn" onclick={()=>read(scope)}>刷新</button></div>{/if}</section>
