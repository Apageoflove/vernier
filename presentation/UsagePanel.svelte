<script lang="ts">
  import {onMount} from 'svelte';
  import type {ConversationUsage,ChatEvent,StepUsage} from '../src/chat/types.ts';
  import type {Host} from './composer-host.ts';
  import {elapsed,short,tokens,usageView,type RequestData,type Scope} from './usage-view.ts';
  let {H,id,turnId,used,size,estimated}:{H:Host;id?:string;turnId?:string;used?:number;size?:number;estimated:boolean}=$props();
  const choices:Scope[]=['最近请求','本轮','全会话'];
  const format=(n?:number|null)=>n==null?'—':n.toLocaleString('en-US');
  const pct=(n?:number)=>n==null?'—':Number(n.toFixed(1))+'%';
  let summary=$state.raw<ConversationUsage>(),data=$state.raw<RequestData>();
  let live=$state<number|null>(),scope=$state<Scope>('全会话'),limit=$state(12);
  let view=$derived(usageView(summary,data,turnId,scope));
  let currentContext=$state<number>();
  let contextTokens=$derived(estimated?used:currentContext??used);
  let pctUsed=$derived(size&&contextTokens!=null?Math.min(100,Math.round(100*contextTokens/size)):undefined);
  let speed=$derived(live??view.speed);
  let timing=$derived(view.timing);
  let t=$derived(view.total!=null?view.counts:undefined);
  let cache=$derived(view.cache?t:undefined);
  let phases=$derived(timing?[
    ['审批等待',timing.approval],['派发前等待',timing.queue],['脚本启动',timing.launch],['模型请求',timing.model],
    ['工具执行',timing.tool],['宿主复核',timing.check??0],['未归因',timing.unknown]
  ] as const:[]);
  onMount(()=>{
    if(!id)return;
    let generation=0,alive=true;
    const updates=new Map<string,StepUsage>();
    const stats=H.stats?.state;
    if(stats?.id===id){summary=stats.summary??undefined;live=stats.live?.tokensPerSecond;}
    async function refresh(){
      if(!id)return;
      const serial=++generation;
      updates.clear();
      const [usage,details]=await Promise.allSettled([H.api.usage(id),H.api.usageRequests(id)]);
      if(!alive||serial!==generation||id!==H.state.currentId)return;
      if(!updates.size && usage.status==='fulfilled' && usage.value?.conversationId===id)summary=usage.value;
      if(details.status==='fulfilled' && details.value?.conversationId===id && Array.isArray(details.value.steps)){
        // A step or its final charge can arrive during either HTTP request.
        const steps=new Map(details.value.steps.map(step=>[step.id,step]));
        for(const [key,step] of updates)steps.set(key,step);
        data={...details.value,steps:[...steps.values()]};
      }
      updates.clear();
    }
    function receive(event:Event){
      const e=(event as CustomEvent<ChatEvent>).detail;
      if(e.type==='turn'&&e.turn.conversationId===id&&e.turn.status!=='running'){live=null;void refresh();}
      if(!('conversationId' in e)||e.conversationId!==id)return;
      if(e.type==='usage_live')live=e.tokensPerSecond;
      if(e.type==='usage_step'){
        live=null;summary=e.summary;
        if(e.step.stage!=='review'&&e.step.stage!=='child'&&(!turnId||turnId===e.turnId)){
          currentContext=e.summary.context?.usedTokens??undefined;
        }
        updates.set(e.step.id,e.step);
        if(!data){
          data={conversationId:e.conversationId,steps:[e.step],timings:[]};
          return;
        }
        const index=data.steps.findIndex(s=>s.id===e.step.id);
        const steps=data.steps.slice();
        if(index<0)steps.push(e.step);else steps[index]=e.step;
        data={...data,steps};
      }
    }
    void refresh();
    window.addEventListener('harness:event',receive);
    return ()=>{alive=false;window.removeEventListener('harness:event',receive);};
  });
</script>

<div class="usage-body">
  <div class="usage-line usage-remaining"><b>剩余 {estimated&&size&&contextTokens!=null?'约 ':''}{short(size&&contextTokens!=null?Math.max(0,size-contextTokens):null)} tokens</b>
    <b>{pctUsed==null?'—':100-pctUsed+'%'}</b></div>
  <div class="usage-line usage-window"><span>上下文窗口</span><span>{estimated&&contextTokens!=null?'约 ':''}{short(contextTokens)} / {short(size)} tokens <em>{pct(pctUsed)}</em></span></div>
  <div class="usage-track"><i style:width={(pctUsed??0)+'%'}></i></div>
  <div class="usage-cards">
    <div>本轮合计<b>{short(tokens(view.current))}</b></div>
    <div>生成速度<b>{speed==null?'—':speed.toFixed(1)+' tokens/s'}</b></div>
  </div>
  <div class="usage-line usage-sum"><span>会话累计</span><span>{short(tokens(summary))}</span></div>
  <div class="usage-switch" role="group" aria-label="统计范围">
    {#each choices as option}
      <button type="button" aria-pressed={scope===option} onclick={()=>{scope=option;limit=12;}}>{option}</button>
    {/each}
  </div>
  <div class="usage-line usage-total"><b>Token 消耗明细</b><span>合计 <b>{format(view.total)}</b></span></div>
  <div class="usage-line usage-parent"><span><i class="input-dot"></i>输入</span><b>{format(view.input)}</b></div>
  <div class="usage-line usage-child"><span><i class="hit-dot"></i>缓存命中</span>{format(cache?.cacheRead)}</div>
  <div class="usage-line usage-child"><span><i class="miss-dot"></i>缓存未命中</span>{format(cache?.input)}</div>
  <div class="usage-line usage-child"><span><i class="write-dot"></i>缓存写入</span>{format(cache?.cacheWrite)}</div>
  <div class="usage-line usage-parent"><span><i class="output-dot"></i>输出</span><b>{format(t?.output)}</b></div>
  <div class="usage-line usage-child usage-output">思考过程<span>{format(view.reasoning)}</span></div>
  <div class="usage-line usage-child usage-output">回复内容<span>{format(t&&view.reasoning!=null?t.output-view.reasoning:undefined)}</span></div>
  <div class="usage-line usage-rate"><span><svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M7 1h5L8 7h5L5 15l2-6H3z" stroke="currentColor" stroke-linejoin="round" fill="none"/></svg>缓存命中率</span><b>{pct(view.hit)}</b></div>
  <div class="usage-track">
    <i class="hit-dot" style:width={(view.hit??0)+'%'}></i>
    <i class="write-dot" style:width={(view.write??0)+'%'}></i>
    <i class="miss-dot" style:width={(view.miss??0)+'%'}></i>
  </div>
  <div class="usage-line usage-legend">
    <span><i class="hit-dot"></i>命中 {pct(view.hit)}</span>
    <span><i class="write-dot"></i>写入 {pct(view.write)}</span>
    <span><i class="miss-dot"></i>未命中 {pct(view.miss)}</span>
  </div>
  {#if view.partial}<p class="usage-incomplete">部分请求缺少用量明细，合计仅含已记录用量。</p>{/if}
  <details class="usage-calls">
    <summary><b>模型调用明细</b><span>{data?view.rows.length+' 次':'—'} · {view.requestTime==null?'—':(view.requestTime/1000).toFixed(2)+'秒'}</span></summary>
    {#each view.rows.slice(-limit).reverse() as step (step.id)}
      <div class="usage-request">
        <div class="usage-line"><b title={step.modelId}>{step.responseModel??step.modelId}</b><span>{elapsed(step.llmMs)}</span></div>
        <div class="usage-line"><span>{new Date(step.at).toLocaleTimeString()} · {step.stage==='review'?'复盘':step.stage==='child'?'子代理':'主会话'}</span><span>{step.tokensReported===false?'—':format(tokens(step))} tokens</span></div>
        <div class="usage-line"><span>首字等待 {elapsed(step.ttftMs)}</span><span>生成 {elapsed(step.decodeMs)}</span></div>
      </div>
    {:else}<p>暂无逐次调用记录</p>{/each}
    {#if view.rows.length>limit}<button type="button" class="chip" onclick={()=>limit+=25}>查看更多调用</button>{/if}
  </details>
  <div class="usage-time">
    {#if scope==='最近请求'}
      <div class="usage-line">请求总耗时<span>{elapsed(view.requestTime)}</span></div>
      <div class="usage-line">首字等待<span>{elapsed(t?.ttftMs)}</span></div>
      <div class="usage-line">生成耗时<span>{elapsed(t?.decodeMs)}</span></div>
    {:else}
      <div class="usage-line">{scope==='本轮'?'本轮总耗时':'会话总耗时'}<span>{elapsed(timing?.total)}{timing?.total?' · 100%':''}</span></div>
      <div class="usage-line" title="首字等待包含网络和服务端处理，无法单独计算网络时间">网络请求耗时<span>—</span></div>
      {#each phases as [name,time]}
        {#if time>0||name==='工具执行'||name==='模型请求'||name==='未归因'}
          <div class="usage-line">{name}<span>{elapsed(time)} · {timing?.total?Math.round(time*100/timing.total)+'%':'—'}</span></div>
        {/if}
      {/each}
      {#if timing?.paused}<div class="usage-line">暂停间隔（已扣除）<span>{elapsed(timing.paused)}</span></div>{/if}
      {#if timing?.partial}<p>部分事件缺少时间戳</p>{/if}
    {/if}
  </div>
</div>
