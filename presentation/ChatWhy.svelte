<!-- Local on-demand receipt viewer. A manual opt-in alone never authorizes replay. -->
<script lang="ts">
  import {formatCharges} from './currency.ts';
  import {external,type Host,type Why} from './chat-host.ts';
  import type {Turn} from './chat-model.ts';
  let {H,turn,data}:{H:Host;turn?:Turn;data?:Why}=$props();
  type Fact=Why['routes']['items'][number];
  type Pair=[string,unknown];
  const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const reasons:Record<string,string>={
    'mode-off':'自动分派已关闭','mode-shadow':'影子模式','simple-task':'任务简单，由主会话处理','no-selection':'没有匹配角色',
    'dispatch-limit':'已到分派上限','budget-blocked':'预算不足','unknown-price':'价格未知','invalid-budget':'预算无效',
    'unavailable-model':'模型不可用','missing-token-cap':'缺少 token 上限','invalid-token-cap':'token 上限无效',
    'unverified-expert':'角色定义未通过核对','unlocked-model':'模型未锁定','paid-model-unbounded':'付费模型缺少预算限制',
    'invalid-owner-turn':'轮次无效',aborted:'本轮已中止'};
  const changes:Record<string,string>={first_request:'首次测量',unchanged:'前缀未变',tools_changed:'首个变化为工具定义',
    system_changed:'首个变化为系统内容',prefix_messages_changed:'首个变化为历史消息',model_changed:'首个变化为模型或协议'};
  let manual=$derived(!!turn&&H.state.convs?.get(turn.conversationId)?.origin==='user'&&uuid.test(turn.conversationId));
  let details=$state<HTMLDetailsElement>(),receipt=$state.raw<Why>(),status=$state(''),revision=0;
  /** Only local, eligible turns may load per-turn evidence. */
  function eligible(t:Turn,local:boolean){
    if(!uuid.test(t.id)||!['done','incomplete','aborted','error'].includes(t.status)) return false;
    if(/^\/m(?:\/|$)/.test(location.pathname)||!['','127.0.0.1','localhost','[::1]'].includes(location.hostname)) return false;
    const conv=H.state.convs?.get(t.conversationId);
    if(conv&&conv.origin!=='user') return false;
    let pref=null;
    try{pref=localStorage.getItem('harness.showTurnWhy');}catch { /* Retain local defaults. */ }
    return pref!=='0'&&H.showTurnWhy!==false&&(local||H.showTurnWhy===true||pref==='1');
  }
  /** Invalidate previous reads on close and retain the last valid receipt on price refresh failure. */
  async function load(background=false){
    const request=++revision,t=turn;
    if(!t||!details?.open){receipt=undefined;status='';return;}
    const active=()=>request===revision&&details?.isConnected&&details.open&&H.state.currentId===t.conversationId;
    if(!background){receipt=undefined;status='正在读取本轮记录…';}
    try{
      const result=await H.api.why(t.conversationId,t.id);
      if(!active()) return;
      if(result.schemaVersion!==1||result.turnId!==t.id||result.conversationId!==t.conversationId) throw Error('Receipt mismatch');
      receipt=result;
    }catch{if(active()&&!receipt) status='无法读取本轮记录，请重新展开重试。';}
  }
  /** Price updates refresh an existing disclosure without moving the active control. */
  function pricing(node:HTMLElement){
    const refresh=()=>void load(true);
    node.addEventListener('pricechange',refresh);
    return {destroy:()=>node.removeEventListener('pricechange',refresh)};
  }
  /** Format fields without treating zero as missing. */
  function fields(...pairs:Pair[]){return pairs.filter(([key,value])=>value!=null&&value!==''&&value!=='legacy'&&!(key.startsWith('未计价')&&value===0)).map(([key,value])=>key+' '+value).join(' · ');}
  const labels:Record<string,string>={manual:'手动',user:'用户会话',cron:'定时任务',bot:'机器人',automation:'自动化',
    turn:'开始轮次',resume:'继续',main:'主会话',child:'子代理',review:'回顾',fallback:'切换备用模型',thinking:'思考参数',
    'wire-main':'主会话请求','wire-child':'子代理请求','wire-review':'回顾请求','turn-response':'收到响应','provider-reported':'服务回执'};
  function label(value:unknown){return labels[String(value)]??value}
  /** Preserve unrecorded durations. */
  function duration(ms:unknown){return ms==null?null:H.fmt.dur(Number(ms));}
  /** Link every row to its host journal event where available. */
  function title(event:Fact['event']){return event?'#'+event.seq+' '+event.eventId:undefined;}
  /** Separate suggested experts from actual dispatches. */
  function expert(item:Fact){
    const reason=String(item.reason??''),sent=item.dispatched===true;
    const suggested=item.expert&&(reason==='mode-shadow'||reason.includes('仅记录角色建议'));
    const parts=[sent?'已分派':suggested?'仅建议':'未分派'];
    if(item.expert) parts.push(String(item.expert));
    if(!sent||reason!=='dispatched') parts.push(reasons[reason]||reason||'原因未记录');
    if(Array.isArray(item.rejected)) for(const candidate of item.rejected)
      parts.push('未选 '+candidate.name+'（'+(reasons[candidate.reason]||candidate.reason)+'）');
    return parts.join(' · ');
  }
  /** Keep the original quoted amount next to the display conversion. */
  function fieldsCost(value:unknown){
    const cost=value as {amount:number;currency:string;estimated?:boolean;source?:string};
    return formatCharges([{...cost,estimated:cost.estimated||cost.source==='catalog'}])+'（原币 '+Number(cost.amount.toPrecision(12))+' '+cost.currency+'）';
  }
  /** Structural stability is never evidence of provider-reported cache hits. */
  function cache(item:Fact,user:boolean):Pair[]{
    if(!user||item.stage!=='main') return [['缓存读',item.cacheRead],['缓存写',item.cacheWrite]];
    const valid=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>=0;
    const read=item.reportedCacheRead;
    const pairs:Pair[]=[['缓存读取',valid(read)&&read===item.cacheRead?'服务实报 '+read+' tokens':'服务未上报或无法核实（未知）']];
    if(valid(item.cacheWrite)&&item.cacheWrite>0) pairs.push(['账本缓存写',item.cacheWrite]);
    const wire=item.wirePrefix as Fact|undefined,change=changes[String(wire?.cause)];
    if(wire&&change&&[wire.toolBytes,wire.systemBytes,wire.messageBytes].every(valid))
      pairs.push(['请求结构',change+'（工具 '+wire.toolBytes+'、系统 '+wire.systemBytes+'、消息 '+wire.messageBytes+' 字节）']);
    return pairs;
  }
</script>
{#snippet section(name:string,list:Why['routes'],format:(item:Fact)=>string)}
  {#snippet entries()}
    {#each list.items as item}
      <li title={title(item.event)}>{format(item)}</li>
    {/each}
  {/snippet}
  {#if list.items.length||list.omitted}<section><strong>{name}</strong>
    {#if list.items.length>2&&['路由','注入','用量步骤'].includes(name)}
      <details class="why-group"><summary>{list.items.length} 条
        {#if name==='路由'} · {list.items[0]?.modelId||'查看调用记录'}
        {:else if name==='注入'} · 查看来源与上下文占用
        {:else} · 查看每次请求的用量与费用{/if}
      </summary><ol>{@render entries()}</ol></details>
    {:else if list.items.length}<ul>{@render entries()}</ul>{/if}
    {#if list.omitted}<p>省略 {list.omitted} 条</p>{/if}
  </section>{/if}
{/snippet}
{#snippet summary(d:Why)}
  {@const {launch,projectRules:rules,usage,result}=d}
  {@const totals=usage.totals}
  {@const costs=totals?.costs?.map(fieldsCost).join(' / ')||'暂无计价'}
  {@const state=({done:'已完成',aborted:'已中止',incomplete:'中断',error:'运行出错',running:'运行中'} as Record<string,string>)[String(result.status)]}
  <div class="turn-why-view">
    <div class="why-caption"><strong>{state||'轮次记录'}</strong><code title={d.turnId}>轮次 {d.turnId?.slice(0,8)}</code></div>
    <ul>
      <li title={title(launch.event)}>{fields(['触发',label(launch.trigger)],['会话来源',label(launch.sessionOrigin)],['运行 ID',launch.runId],['启动规则版本',launch.ruleVersion])}</li>
      {#if rules}<li title={title(rules.event)}>项目规则 {fields(['名称',rules.entry],['版本',rules.ruleVersion])}</li>{/if}
      <li title={title(result.provenance.journal)}>{fields(['轮次耗时',duration(result.elapsedMs)])}</li>
      {#if turn?.timing}
        {@const t=turn.timing}
        <li>{fields(['审批覆盖',duration(t.approval)],['派发前等待',duration(t.queue)],['脚本启动',duration(t.launch)],
          ['工具执行',duration(t.tool)],['模型请求',duration(t.model)],['宿主复核',duration(t.check??0)],['未归因',duration(t.unknown)])}
          {t.partial?' · 部分时间戳缺失':''}</li>
      {/if}
      <li>{totals?fields(['Tokens',totals.totalTokens],['LLM',duration(totals.llmMs)],['工具',duration(totals.toolMs)??'未记录'],
        ['费用',costs],['未计价步骤',totals.unpricedSteps],['未计价历史轮次',totals.unpricedLegacyTurns]):'用量 未记录'}</li>
    </ul>
    {#if d.expertRoutes?.items.length}{@render section('子代理分派',d.expertRoutes,expert)}{/if}
    {@render section('派工',d.dispatches,i=>fields(['ID',i.runId],['状态',i.status],['档位',label(i.tier)],['模型',i.modelId]))}
    {@render section('路由',d.routes,i=>fields(['模型',i.modelId],['所选模型',i.selectedModel===i.modelId?null:i.selectedModel],['档位',label(i.tier)],['调用点',label(i.triggerCode)],
      ['代理',label(i.agentId)],['证据',label(i.modelEvidence)],['目录',i.catalogSource],['原因',i.reason]))}
    {@render section('注入',d.injections,i=>fields(['来源',i.source],['条目',i.entry],['接收方',label(i.agentId)],['字节',i.bytes],['估算 tokens',i.tokens],['条数',i.entries]))}
    {@render section('用量步骤',usage.steps,i=>fields(['ID',i.usageId],['阶段',label(i.stage)],['模型',i.modelId],['输入',i.input],['输出',i.output],
      ...cache(i,launch.sessionOrigin==='user'),['LLM',duration(i.llmMs)],['工具',duration(i.toolMs)],['TTFT',duration(i.ttftMs)],['解码',duration(i.decodeMs)],
      ['费用',i.cost?fieldsCost(i.cost):null]))}
  </div>
{/snippet}
{#if data}{@render summary(data)}
{:else if turn&&eligible(turn,manual)}
  {@const current=turn}
  <details class="turn-why" bind:this={details} ontoggle={()=>load()} use:pricing>
    <summary>为什么这样运行</summary>
    <div role="status">{#if receipt}{@render summary(receipt)}{:else}{status}{/if}</div>
    {#if manual&&H.faultReplay?.control}<div class="chat-contents" use:external={()=>H.faultReplay?.control?.(current)}></div>{/if}
  </details>
{/if}
