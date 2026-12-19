<!-- Long-term memory writes always carry the entry hash or file revision that was reviewed. -->
<script lang="ts">
 import {onMount} from 'svelte';
 import Scope from './SettingsExtraScope.svelte';
 import type {Extra,Data} from './settings-extra.ts';
 import {message,conflict} from './settings-state.ts';
 type Entry={text:string;index:number;hash:string;meta?:{source:string;at:string}};
 type Store={file:string;chars:number;limit:number;history:number;entries:Entry[]};
 type Targets=Record<string,Store>;
 type Memory={revision:string;memory:string;user:string;skills?:{name:string;source:string;description:string}[]};
 type Event={target:string;text:string;to:string;action:'add'|'replace'|'remove';previous?:string};
 type Review={outcome:string;reason:string;at:string;conversationId:string;error?:string;added?:Event[];changed?:Event[];removed?:Event[];memoryProposals?:Event[];skills?:{name:string;action:string}[];proposal?:string};
 type History={runs:Review[];reviewTokens7d?:number};
 type Source={label:string;path:string;bytes:number;error?:string;omitted:number;candidates:{text:string;target:string;problem?:string;section?:string;selected?:boolean}[]};
 let {H,dirty,save,flash}:Extra=$props();
 let settings=$state<Data>({}),mem=$state<Memory>(),other=$state.raw<Memory>(),targets=$state.raw<Targets>(),history=$state.raw<History>();
 let error=$state(''),pending=$state(false),revision=$state(0),result=$state(''),rawDirty=$state(false),drafts=$state<Record<string,string>>({});
 let edit=$state<{key:string;item:Entry;text:string}>(),kind=$state('codex'),dir=$state(''),sources=$state<Source[]>(),imported=$state('');
 const selected=$derived(sources?.flatMap(s=>s.candidates.filter(c=>c.selected&&!c.problem).map(c=>({text:c.text,target:c.target,sourcePath:s.path})))??[]);
 const toggles=[['memory','长期记忆'],['skills','技能'],['requireAudienceApproval','全局和共享记忆需人工确认'],['correctionsOnly','只在用户纠正时自动复盘'],['review','后台回顾']];
   const SOURCE_LABEL:Record<string,string> = { user: '手动', review: '回顾', model: '模型', import: '导入' };
  const REASON_LABEL:Record<string,string> = { tools: '工具调用较多', preference: '说明了偏好', correction: '纠正', interval: '定期', manual: '手动', auto: '自动' };
  const SKIP_LABEL:Record<string,string> = {
    'review-off': '回顾已关闭', disabled: '记忆和技能都已关闭', origin: '定时任务或机器人对话', status: '本轮没有正常结束',
    budget: '已达到单轮预算，可调整预算后手动回顾', 'corrections-only': '仅在用户纠正时触发', 'no-trigger': '没有触发条件', 'read-only': '只读轮次', busy: '已有回顾在进行', cooldown: '距上次回顾不到 2 分钟', 'already-reviewed': '这一轮已经回顾过',
  };
 /** Honor skipped, proposed and applied as distinct states. */
   function outcomeText(o:string) {
    if (o === 'wrote') return '历史回顾记录';
    if (o === 'applied') return '已写入';
    if (o === 'proposed') return '已提交记忆建议，待审批';
    if (o === 'mixed') return '部分已写入，记忆建议待审批';
    if (o === 'suggested') return '已提出改进建议';
    if (o === 'nothing') return '无需保存';
    if (o === 'error') return '出错';
    if (o === 'running') return '进行中';
    if (typeof o === 'string' && o.startsWith('skipped:')) return '跳过 · ' + (SKIP_LABEL[o.slice(8)] || o.slice(8));
    return String(o || '');
  }
  function runChanges(r:Review) {
    const store = (t:string) => t === 'user' ? '用户画像' : '笔记';
    const memory = r.outcome === 'wrote' ? '历史记录（生效状态未记录）' : '已写入';
    return [
      ...(r.added || []).map(c => `${memory}：${store(c.target)}新增「${c.text}」`),
      ...(r.changed || []).map(c => `${memory}：${store(c.target)}更新「${c.to}」`),
      ...(r.removed || []).map(c => `${memory}：${store(c.target)}删除「${c.text}」`),
      ...(r.memoryProposals || []).map(c => `待审批：${store(c.target)}${{add:'新增',replace:'更新',remove:'删除'}[c.action]}「${c.text ?? c.previous}」`),
      ...(r.skills || []).map(s => `已写入：技能 ${s.name}（${s.action}）`),
      ...(r.proposal ? [`改进建议：${r.proposal}`] : []),
    ];
  }
 const stamp=(date:string)=>Number.isFinite(Date.parse(date))?new Date(date).toLocaleString('zh-CN'):'';
 const title=(id:string)=>(H.state as {convs?:Map<string,{title:string}>}).convs?.get(id)?.title;
 const changed=()=>dirty(rawDirty||!!edit||Object.values(drafts).some(Boolean));
 /** Preserve any raw file draft when another command refreshes the entry list. */
 async function read(){
  const [r,h,m]=await Promise.all([H.api.memoryEntries(),H.api.learningRuns(10),H.api.memory()]);
  targets=(r as {targets:Targets}).targets;history=h as History;
  if(!rawDirty)mem=m as Memory;
  revision++;error='';
 }
 async function refresh(){try{await read()}catch(e){error=message(e)}}
 onMount(()=>{settings=structuredClone((H.state.settings.learning??{}) as Data);void refresh()});
 async function patch(k:string,v:unknown){
  if(pending)return;pending=true;
  try{const r=await save({learning:{[k]:v}}) as {learning?:Data};settings=r?.learning??{...settings,[k]:v}}
  catch(e){flash(message(e),true)}finally{pending=false}
 }
 /** Bind every write to the active draft; show conflicts without rebasing automatically. */
 async function run(op:string,key?:string,item?:Entry){
  if(pending)return;
  pending=true;
  try{
   if(op==='review'){
    const r=await H.api.reviewNow(H.state.currentId||undefined) as {outcome:string;run?:Review};
    result='结果：'+outcomeText(r.outcome)+(r.run?' '+runChanges(r.run).join('；')+' '+(r.run.error||''):'');
   }else if(op==='files'&&mem){
    const saved=await H.api.saveMemory({expectedRevision:mem.revision,user:mem.user,memory:mem.memory}) as Memory;
    mem=saved;rawDirty=false;other=undefined;
   }else if(op==='undo')await H.api.undoMemory();
   else if(op==='add'&&key&&drafts[key]?.trim()){await H.api.addMemoryEntry(key,drafts[key]);drafts[key]=''}
   else if(op==='edit'&&edit){await H.api.editMemoryEntry(edit.key,edit.item.index,edit.item.hash,edit.text);edit=undefined}
   else if(op==='delete'&&item){
    if(!await H.confirm({title:'删除记忆条目',body:item.text,ok:'删除',danger:true}))return;
    await H.api.deleteMemoryEntry(key,item.index,item.hash);
   }else if(op==='scan'){
    sources=undefined;imported='';sources=(await H.api.importScan(kind,dir.trim()) as {sources:Source[]}).sources;return;
   }else if(op==='import'&&selected.length){
    const {results}=await H.api.importApply($state.snapshot(selected)) as {results:{status:string;text:string;reason?:string}[]};
    imported='已导入 '+results.filter(r=>r.status==='added').length+' 条，'+results.filter(r=>r.status==='duplicate').length+' 条已存在。'+results.filter(r=>['overflow','rejected'].includes(r.status)).map(r=>r.text.slice(0,40)+' · '+(r.reason||r.status)).join(' / ');
    for(const src of sources??[])for(const c of src.candidates)if(results.some(r=>r.status==='added'&&r.text===c.text.trim()))c.selected=false;
   }else return;
   changed();if(op!=='review')flash(op==='undo'?'已撤销':op==='delete'?'已删除，可撤销':'已保存');await refresh();
  }catch(e){
   flash(message(e),true);
   if(conflict(e)){
    if(op==='files'){rawDirty=true;changed();try{other=await H.api.memory() as Memory}catch{error='无法读取最新版本，请重试'}}
    await refresh();
   }
  }finally{pending=false}
 }
</script>
<h2>学习与记忆</h2>
{#if error}<p role="alert">{error}<button class="btn" onclick={refresh}>重新读取</button></p>{/if}
<section class="set-card"><h3>学习与授权</h3>
{#each toggles.slice(0,3) as [k,label]}<div class="set-row"><span>{label}</span><input aria-label={label} type="checkbox" class="switch" role="switch" disabled={pending} checked={k==='requireAudienceApproval'?settings[k]!==false:!!settings[k]} onchange={e=>{const v=e.currentTarget.checked;e.currentTarget.checked=!v;void patch(k,v)}}/></div>{/each}
</section>
<section class="set-card"><h3>自动回顾与预算</h3>
{#if !settings.review}<p>后台回顾已关闭</p>{/if}
{#each toggles.slice(3) as [k,label]}<div class="set-row"><span>{label}</span><input aria-label={label} type="checkbox" class="switch" role="switch" disabled={pending} checked={k==='requireAudienceApproval'?settings[k]!==false:!!settings[k]} onchange={e=>{const v=e.currentTarget.checked;e.currentTarget.checked=!v;void patch(k,v)}}/></div>{/each}
<p class="field-hint">开启回顾后，偏好、纠正和工具使用可触发后台模型请求。关闭人工确认后，新建议可直接生效，替代已有记忆仍需审批。</p>
<p>过去 7 天已记录的复盘消耗 {history?.reviewTokens7d??'未知'} tokens</p>
<label>每轮记忆预算（估算 tokens）<input type="number" class="input narrow" min="1" max="32768" disabled={pending} value={Number(settings.memoryTokenBudget??1536)} onchange={e=>{if(e.currentTarget.reportValidity())void patch('memoryTokenBudget',e.currentTarget.valueAsNumber)}}/></label>
<div class="grid2"><label>回顾使用的模型<select class="input" value={String(settings.reviewModelId||'')} disabled={pending} onchange={e=>patch('reviewModelId',e.currentTarget.value||null)}><option value="">跟随对话模型</option>{#each H.state.models??[] as m}<option value={m.id}>{m.name||m.id}</option>{/each}</select></label>
<label>定期回顾间隔（轮）<input type="number" min="0" max="100" class="input" disabled={pending} value={Number(settings.nudgeInterval??4)} onchange={e=>{if(e.currentTarget.reportValidity())void patch('nudgeInterval',e.currentTarget.valueAsNumber)}}/></label></div></section>
<Scope {H} {revision}/>
<section class="set-card" data-anchor="runs"><div class="card-title-row"><h3>回顾记录</h3><button class="btn" disabled={pending} onclick={()=>run('review')}>立即回顾</button></div>
<div role="status" class="review-out">{result}</div>
<ul class="run-list">{#each history?.runs??[] as r}
<li class="run-item"><div class="run-head"><span class="tag run-outcome" class:ok={r.outcome==='applied'} class:bad={r.outcome==='error'}>{outcomeText(r.outcome)}</span>
<span>{stamp(r.at)} · {REASON_LABEL[r.reason]||r.reason} {title(r.conversationId)??''}</span></div>
<ul class="run-changes">{#each runChanges(r) as change}<li>{change}</li>{/each}</ul>{#if r.error}<div class="field-error">{r.error}</div>{/if}</li>
{:else}<li class="muted">还没有回顾记录。</li>{/each}</ul></section>
{#if targets&&mem}
<section class="set-card" data-anchor="memory"><div class="card-title-row"><h3>记忆条目</h3><button class="btn sm" disabled={pending||!(targets.user.history+targets.memory.history)} onclick={()=>run('undo')}>撤销上次修改</button></div>
<div class="mem-targets">{#each ['user','memory'] as k}
{@const t=targets[k]}
{@const percent=t.limit?Math.min(100,t.chars/t.limit*100):0}
<section class="mem-target"><div class="mem-target-head"><strong>{k==='user'?'关于你':'环境与约定'}</strong> {t.file} · {t.chars}/{t.limit} 字</div>
<div class="mem-usage" class:warn={percent>=90}><span style:width={percent+'%'}></span></div>
<ul class="mem-list">{#each t.entries as item}
<li class="mem-entry">
{#if edit?.key===k&&edit?.item.hash===item.hash}
<textarea class="input" aria-label="编辑条目" bind:value={edit.text}></textarea><button class="btn sm" disabled={pending} onclick={()=>run('edit')}>保存</button><button class="btn sm" onclick={()=>{edit=undefined;changed()}}>取消</button>
{:else}
<p>{item.text}</p><small>{item.meta?(SOURCE_LABEL[item.meta.source]||item.meta.source)+' · '+stamp(item.meta.at):'来源未知'}</small>
<button class="btn sm" disabled={pending||!!edit} onclick={()=>{edit={key:k,item,text:item.text};changed()}}>编辑</button>
<button class="btn sm danger" disabled={pending} onclick={()=>run('delete',k,item)}>删除</button>{/if}
</li>{:else}<li>还没有条目。</li>{/each}</ul>
<div class="row mem-add"><textarea class="input" aria-label={'新增 '+t.file+' 条目'} rows="2" bind:value={drafts[k]} oninput={()=>dirty(true)}></textarea><button class="btn sm" disabled={pending} onclick={()=>run('add',k)}>添加</button></div></section>{/each}</div>
<details class="mem-raw"><summary>高级：直接编辑文件</summary><p>条目之间用单独一行的 § 分隔。保存前的内容可以撤销。</p>
<label>USER.md（关于你）<textarea class="input mono" aria-label="USER.md" rows="6" readonly={pending} bind:value={mem.user} oninput={()=>{rawDirty=true;changed()}}></textarea></label>
<label>MEMORY.md（环境与约定）<textarea class="input mono" aria-label="MEMORY.md" rows="9" readonly={pending} bind:value={mem.memory} oninput={()=>{rawDirty=true;changed()}}></textarea></label>
{#if other}<p role="alert">草稿已保留。请对照当前文件，在上方合并后确认基准，再保存。</p>
<label>当前 USER.md<textarea class="input" readonly value={other.user}></textarea></label><label>当前 MEMORY.md<textarea class="input" readonly value={other.memory}></textarea></label>
<button class="btn" onclick={()=>{if(mem&&other)mem.revision=other.revision;other=undefined}}>已合并，使用此版本作为基准</button>{/if}
<button class="btn primary" disabled={pending||!!other} onclick={()=>run('files')}>保存文件</button></details></section>
<section class="set-card" data-anchor="import"><div class="card-title-row"><h3>从其他工具导入</h3><button class="btn" disabled={pending} onclick={()=>run('scan')}>扫描</button></div>
<div class="grid2"><label>来源类型<select class="input" bind:value={kind} onchange={()=>sources=undefined}>{#each [['codex','Codex'],['claude','Claude Code'],['factory','Factory'],['openmausbot','OpenMausBot'],['zcode','ZCode']] as pair}<option value={pair[0]}>{pair[1]}</option>{/each}</select></label>
<label>来源目录<input class="input" bind:value={dir} placeholder="来源的绝对目录" oninput={()=>sources=undefined}/></label></div>
{#if sources}{#each sources as s}<details class="import-src"><summary>{s.label} · {s.bytes} 字节 · {s.candidates.length} 条候选 {s.omitted?'另有 '+s.omitted+' 条未列出':''}</summary>
<div class="import-path">{s.path}</div>{s.error||''}
{#each s.candidates as c}<div class="import-cand"><label><input type="checkbox" disabled={!!c.problem||pending} bind:checked={c.selected}/>{c.text}</label>
{c.section||''} {c.problem||''}<select class="input" aria-label="导入目标" bind:value={c.target}><option value="user">关于你</option><option value="memory">环境与约定</option></select></div>{/each}</details>
{:else}此目录没有符合所选类型的记忆文件。{/each}
<button class="btn primary" disabled={!selected.length||pending} onclick={()=>run('import')}>导入所选</button> 已选 {selected.length} 条<div role="status">{imported}</div>{/if}</section>
<section class="set-card" data-anchor="skills"><h3>技能（{mem.skills?.length??0}）</h3>{#each mem.skills??[] as s}<p>/{s.name} · {s.source} · {s.description}</p>{:else}还没有技能。{/each}</section>
{/if}
