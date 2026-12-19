<!-- One immutable report backs all metrics, charts and the downloadable CSV. -->
<script lang="ts">
 import {quote,readPrices,writePrices,type Price} from './billing-rules.ts';
 import MoneyOptions from './MoneyOptions.svelte';
 import {formatCharges,moneyPrefs} from './currency.ts';
 import {onMount,tick} from 'svelte';
 import {money,number,csv,consumption,type Extra,type Report,type Group,type Day} from './settings-extra.ts';
 import type {SettingsHost} from './settings-host.ts';
 import Resource from './SettingsResource.svelte';
 let {H}:Extra=$props();
 const tabs=['规则','用量','请求'];
 let tab=$state('用量'),page=$state(0),search=$state(''),revision=$state(0);
 let report=$state.raw<Report>();
 const pageSize=50;
 const prices=[['input','输入'],['cacheRead','缓存读取'],['cacheWrite','缓存写入'],['output','输出']] as const;
 let rules=$state.raw<Price[]>(readPrices()),selected=$state(''),priceNote=$state('');
 const byModel=$derived(new Map(rules.map(p=>[p.model,p])));
 const available=$derived([...new Set([...rules.map(p=>p.model),...(report?.options?.model??[]),...(H.state.models??[]).map(m=>m.id)])].sort());
 const local=$derived((report?.rows??[]).flatMap(r=>quote(r,byModel.get(String(r.model)))??[]));
 function savePrice(form:HTMLFormElement,remove=false){
   const input=new FormData(form);
   const next=rules.filter(p=>p.model!==selected);
   if(!remove)next.push({model:selected,unit:input.get('unit')==='USD'?'USD':'CNY',
     input:Number(input.get('input')),output:Number(input.get('output')),
     cacheRead:Number(input.get('cacheRead')),cacheWrite:Number(input.get('cacheWrite'))});
   try{
     writePrices(next);rules=next;priceNote=remove?'已移除本地单价':'已保存本地单价';
   }catch{priceNote='保存失败，请核对单价和本地存储权限。'}
 }
 const clock=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
 function requestTime(at:unknown){
   const value=Date.parse(String(at));
   return Number.isFinite(value)?clock.format(value):'时间未知';
 }
 const filtered=$derived((report?.rows??[]).filter(row=>[row.model,row.turnId,row.requestId,row.stage,row.agent,row.channel,row.responseModel].some(v=>String(v??'').toLowerCase().includes(search.trim().toLowerCase()))).sort((a,b)=>String(b.at).localeCompare(String(a.at))));
 const visible=$derived(filtered.slice(page*pageSize,(page+1)*pageSize));
 const pageCount=$derived(Math.max(1,Math.ceil(filtered.length/pageSize)));
 const prefs=$derived.by(()=>{void revision;return moneyPrefs()});
 const ranges=[['371','近 53 周'],['90','近 90 天'],['30','近 30 天'],['7','近 7 天']];
 const filters={channel:'通道',agent:'Agent',model:'模型'};
 let values=$state<Record<string,string>>({days:'371',channel:'',agent:'',model:''});
 let options=$state.raw<Record<string,string[]>>({}),status=$state(''),calendar=$state<HTMLDivElement>();
 let generation=0;
 let peak=$derived(Math.max(1,...(report?.trend.map(d=>d.tokens||0)??[])));
 /** Changing a filter invalidates the previous export before I/O. */
 async function load(background=false){
  const id=++generation;
  const params=new URLSearchParams(Object.entries(values).filter(([,v])=>v));
  if(!background){page=0;report=undefined;status='正在读取账本…';}
  try{
   const r=await H.api.insightsGet('usage-center',params.toString()) as Report;
   if(id!==generation)return;
   options=r.options;report=r;
   for(const k of Object.keys(filters))values[k]=r.filters[k]||'';
   status=r.rows.length?r.from+' 至 '+r.to+' · '+number(r.rows.length)+' 条记录':'所选范围暂无用量记录';
   await tick();if(background&&page>=pageCount)page=pageCount-1;
   if(!background&&id===generation&&calendar)calendar.scrollLeft=calendar.scrollWidth;
  }catch{if(id===generation){if(!background)report=undefined;status='用量读取失败，请刷新重试。'}}
 }
 // Gateway and review receipts can arrive after a turn has already rendered.
 onMount(()=>{
   void load();
   let timer:ReturnType<typeof setTimeout>;
   const changed=(event:Event)=>{
     if((event as CustomEvent).detail?.type!=='usage_step')return;
     clearTimeout(timer);timer=setTimeout(()=>void load(true),400);
   };
   window.addEventListener('harness:event',changed);
   return ()=>{generation++;clearTimeout(timer);window.removeEventListener('harness:event',changed)}
 });
 /** Defer revocation until navigation has taken the in-memory snapshot. */
 function download(){
  if(!report?.rows.length)return;
  const a=document.createElement('a'),url=URL.createObjectURL(new Blob(['\uFEFF',csv(tab==='请求'?filtered:report.rows)],{type:'text/csv;charset=utf-8'}));
  try{a.href=url;a.download='usage-'+report.from+'-'+report.to+'.csv';a.click()}finally{setTimeout(()=>URL.revokeObjectURL(url),1000)}
 }
 function amount(g:Group){return formatCharges(g.costs,prefs)||'缺价'}
 function desc(g:Group){return [number(g.tokens)+' Token',consumption(g),g.costs.length?amount(g):'',g.unpriced?'缺价 '+g.unpriced+' 条':''].filter(Boolean).join(' · ')}
 function day(d:Day){return d.date+' · '+(!d.selected?'筛选范围外':!d.requests&&!d.legacyTurns?'无记录':number(d.tokens)+' Token · '+consumption(d)+(d.missingTokens?' · 未上报 '+d.missingTokens+' 条':''))}
 function metrics(s:Report['summary']){
  return [['费用',amount(s),s.zeroCost,s.unpriced,s.costs.length>1?'多币种 · '+money(s):s.costs.some(c=>c.estimated)?'含估算':''],['Token',number(s.tokens),s.zeroTokens,s.missingTokens,''],
    ['缓存读取',number(s.cacheRead),s.zeroCacheRead,s.missingCacheRead,''],['推理 Token',number(s.reasoningTokens),s.zeroReasoningTokens,s.missingReasoningTokens,'已含在输出中'],
    ['请求数',s.legacyTurns&&!s.requests?'未上报':number(s.requests),0,0,s.legacyTurns?'另有 '+number(s.legacyTurns)+' 个历史轮次未报请求数':'']];
 }
 /** Accumulate exact proportions before rounding labels. */
 function arcs(r:Report){
  let x=0;return r.channels.map((g,i)=>{const share=g.tokens&&r.summary.tokens?100*g.tokens/r.summary.tokens:0,offset=x;x+=share;
   return {share,offset,color:'uc-color-'+i%6,label:g.key+(r.summary.tokens&&g.tokens!=null?' · '+Number(share.toFixed(2))+'%':''),g}});
 }
</script>
<div class="usage-center">
<header class="set-head"><h2>用量中心</h2><div class="row"><button class="btn" onclick={()=>load()}>刷新</button><button class="btn primary" disabled={!report?.rows.length||tab==='请求'&&!filtered.length} onclick={download}>导出 CSV</button></div></header>
<div class="uc-toolbar" role="status">
 <div class="v-segment" role="group" aria-label="统计视图">
 {#each tabs as title}<button type="button" aria-pressed={title===tab} onclick={()=>{tab=title;page=0;void tick().then(()=>{if(calendar)calendar.scrollLeft=calendar.scrollWidth})}}>{title}</button>{/each}
 </div>
 <span class="uc-note">{status}</span>
</div>
<div class="uc-controls">
<label>时间范围<select class="input" name="days" value={values.days} onchange={e=>{values.days=e.currentTarget.value;void load()}}>{#each ranges as r}<option value={r[0]}>{r[1]}</option>{/each}</select></label>
{#each Object.entries(filters) as [k,title]}<label>{title}<select class="input" name={k} value={values[k]} onchange={e=>{values[k]=e.currentTarget.value;void load()}}><option value="">全部</option>
{#each [...new Set([...(options[k]??[]),values[k]])].filter(Boolean) as item}<option value={item}>{item}</option>{/each}</select></label>{/each}
</div>
{#if tab==='规则'}
<section class="set-card"><h3>换算与计价</h3>
 <MoneyOptions refresh={()=>revision++}/>
 <div class="billing-rules">
  <div><strong>服务回执</strong><span>沿用网关返回的金额与币种，实报为零的请求单独统计。</span></div>
  <div><strong>目录估算</strong><span>缺少账单时使用已有目录估价。无价格的请求只统计用量。</span></div>
  <div><strong>推理与缓存</strong><span>推理用量已计入输出。未提供的缓存读数不计作零。</span></div>
 </div>
</section>
<section class="set-card">
 <h3>本地单价 · 每百万 Token</h3>
 <p class="field-hint">仅补算缺价且用量完整的请求。已有回执、目录估价和导出文件保持原样。</p>
 <label>计价模型<select aria-label="计价模型" class="input" bind:value={selected} onchange={()=>priceNote=''}><option value="">选择模型</option>
 {#each available as model}<option value={model}>{model}{byModel.has(model)?' · 已设置':''}</option>{/each}</select></label>
 {#if selected}{#key byModel.get(selected)??selected}
 {@const current=byModel.get(selected)}
 <form class="price-editor" onsubmit={e=>{e.preventDefault();savePrice(e.currentTarget)}}>
 <label>币种<select name="unit" class="input" value={current?.unit??prefs.unit}><option>CNY</option><option>USD</option></select></label>
 {#each prices as [k,caption]}<label>{caption}<input class="input" required type="number" name={k} min="0" max="1000000000" step="any" value={current?.[k]}/></label>{/each}
 <div class="row"><button type="submit" class="btn primary">保存单价</button>
 {#if current}<button class="btn" type="button" onclick={e=>savePrice(e.currentTarget.form!,true)}>移除单价</button>{/if}</div>
 </form>{/key}{/if}
 {#if priceNote}<p role="status">{priceNote}</p>{/if}
</section>
{#if H.api.settingsResource}<Resource H={H as unknown as SettingsHost} kind="usage" title="我的筛选视图" hint="仅保存上方四项筛选。账单始终只读，导出使用当前筛选的结果。" capture={()=>({data:{...values}})} replaceLabel="用当前筛选替换" applyLabel="使用筛选" apply={async data=>{for(const k of Object.keys(values))values[k]=String(data[k]??'');await load();return status}}/>{/if}
<section class="set-card"><h3>模型计价来源</h3>
 {#each report?.agents??[] as agent}
  {#each agent.models??[] as group}
   <div class="rule-row"><span>{agent.key} / {group.key}</span><strong>{amount(group)}</strong><small>{group.unpriced?group.unpriced+' 条缺价':group.costs.some(c=>c.estimated)?'含目录估算':'已计价'}</small></div>
  {/each}
 {/each}
</section>
{:else if tab==='请求'}
<div class="uc-requests">
 <div class="uc-toolbar"><input class="input" type="search" aria-label="查找请求" placeholder="按模型、阶段、轮次或请求 ID 查找" bind:value={search} oninput={()=>page=0}/>
 <span>{number(filtered.length)} 条</span></div>
 <div class="req-scroll"><table><thead><tr><th>时间 · 北京</th><th>模型 / 代理</th><th>输入</th><th>缓存读</th><th>输出</th><th>费用</th></tr></thead>
 <tbody>{#each visible as row}
 {@const estimate=quote(row,byModel.get(String(row.model)))}
 <tr>
  <td><details><summary>{requestTime(row.at)}</summary>
   <dl>{#each [['请求',row.requestId??'历史汇总'],['轮次',row.turnId],['通道',row.channel],['阶段',row.stage],['响应模型',row.responseModel],['缓存写入',row.cacheWrite],['推理',row.reasoningTokens],['原币',row.cost==null?null:String(row.cost)+' '+row.currency]] as [label,value]}
   {#if value!=null}<dt>{label}</dt><dd>{String(value)}</dd>{/if}{/each}</dl></details></td>
  <td><strong>{String(row.model)}</strong><small>{String(row.agent)} · {String(row.stage)}</small></td>
  {#each [row.input,row.cacheRead,row.output] as n}<td>{n==null?'—':number(n)}</td>{/each}
  <td>{typeof row.cost==='number'&&row.currency?formatCharges([{amount:row.cost,currency:String(row.currency),estimated:row.costSource==='catalog'}],prefs):estimate?formatCharges([estimate],prefs):'缺价'}
   <small>{row.costSource==='catalog'?'目录估算':row.costSource==='legacy'?'历史汇总':row.cost!=null?'回执':estimate?'本地估算':''}</small></td>
 </tr>
 {:else}<tr><td colspan="6">没有匹配的请求</td></tr>{/each}</tbody></table></div>
 <div class="uc-pages"><button class="btn xs" disabled={!page} onclick={()=>page--}>上一页</button>{page+1} / {pageCount}<button class="btn xs" disabled={page+1>=pageCount} onclick={()=>page++}>下一页</button></div>
</div>
{:else if report}
{@const graph=arcs(report)}
<div class="uc-results"><div class="uc-cards">
{#each metrics(report.summary) as [title,value,zero,missing,extra]}
<dl class="uc-metric"><dt>{title}</dt><dd>{value}</dd><dd class="uc-note">{extra}{zero?' · 实报零 '+number(zero)+' 条':''}{missing?' · '+(title==='费用'?'缺价 ':'未上报 ')+number(missing)+' 条':''}</dd></dl>
{/each}</div>
 {#if local.length}<p class="uc-extra-cost">另有 {local.length} 条缺价记录按本地单价估算为 {formatCharges(local,prefs)}，未计入上方费用。</p>{/if}
<section class="set-card"><h3>每日 Token 趋势</h3>
<svg class="uc-trend" viewBox={'0 0 '+Math.max(1,report.trend.length*10)+' 100'} preserveAspectRatio="none" role="img" aria-label="每日 Token 趋势">
{#each report.trend as d,i}{@const height=d.tokens?Math.max(1,d.tokens/peak*100):0}<rect x={i*10} y={100-height} width="8" {height}><title>{day(d)}</title></rect>{/each}</svg>
<div class="uc-axis"><span>{report.from}</span><span>{report.to}</span></div>
<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users must be able to scroll the timeline.) -->
<div bind:this={calendar} class="uc-calendar" tabindex="0" role="region" aria-label="53 周每日 Token，可横向滚动">
{#each report.weeks as week}<div class="uc-week">{#each week as d}
<span class="uc-day" role="img" title={day(d)} aria-label={day(d)} data-level={!d.selected?'outside':d.tokens?Math.ceil(4*Math.sqrt(d.tokens/peak)):d.missingTokens?'unknown':d.tokens===0?'zero':'empty'}></span>
{/each}</div>{/each}</div>
<div class="uc-axis"><span>{report.weeks[0]?.[0]?.date??''}</span><span>{report.to}</span></div></section>
<section class="set-card"><h3>通道占比</h3><div class="uc-channels">
<svg class="uc-ring" role="img" aria-label="各通道 Token 占比" viewBox="0 0 100 100">
<circle cx="50" cy="50" r="41" stroke-width="12" fill="none" class="uc-track"/>
{#each graph as a}{#if a.share}<circle cx="50" cy="50" r="41" stroke-width="12" fill="none" class={a.color} pathLength="100" transform="rotate(-90 50 50)" stroke-dasharray={a.share+' '+(100-a.share)} stroke-dashoffset={-a.offset}><title>{a.label}</title></circle>{/if}{/each}
</svg><ul class="uc-legend">{#each graph as a}<li><span class={'uc-swatch '+a.color}></span><strong>{a.label}</strong><span class="uc-note">{desc(a.g)}</span></li>{/each}</ul></div></section>
<section class="set-card"><h3>Agent → 模型</h3>
{#each report.agents as g}<details class="uc-agent"><summary><strong>{g.key}</strong><span class="uc-note">{desc(g)}</span></summary><ul>{#each g.models??[] as m}<li><strong>{m.key}</strong><span class="uc-note">{desc(m)}</span></li>{/each}</ul></details>{/each}</section>
</div>{/if}</div>
