<!-- Scope totals from the existing authenticated stream. Unknown charges never count as zero. -->
<script lang="ts">
  import {formatCharges,type Charge} from './currency.ts';
  import {onMount} from 'svelte';
  let revision=$state(0);
  onMount(()=>{const refresh=()=>revision++;window.addEventListener('vernier:money',refresh);return ()=>window.removeEventListener('vernier:money',refresh)});
  import {readings,type Reading} from './mission-budget.ts';
  type Row=Reading&{billing?:{costs:Charge[];missing:number};turnId?:string;children?:unknown[];queuedSteers?:number;state:string;questions:unknown[];approvals:unknown[];operatorPause?:string};
  let rows=$state.raw<Row[]>([]);
  /** Receive the same validated rows as the existing live detail panel. */
  export function update(next:Row[]){rows=next;}
  let usage=$derived(readings(rows));
  let amount=$derived.by(()=>{
    void revision;
    const costs=rows.flatMap(row=>row.billing?.costs??[]);
    const partial=rows.some(row=>row.turnId&&(!row.billing?.costs?.length||row.billing.missing));
    return costs.length?formatCharges(costs)+(partial?' +':''):rows.some(r=>r.turnId)?'暂无计价':'—';
  });
  let counts=$derived([
    ['待审批',rows.reduce((n,row)=>n+row.approvals.length,0)],
    ['待回答',rows.reduce((n,row)=>n+row.questions.length,0)],
    ['异常',rows.filter(row=>['failed','circuit','incomplete'].includes(row.state)).length],
    ['运行中',rows.filter(row=>row.state==='running'&&row.operatorPause!=='paused').length],
    ['子任务',rows.reduce((n,row)=>n+(row.children?.length??0),0)],
    ['排队中',rows.reduce((n,row)=>n+(row.queuedSteers??0),0)],
    ['最近轮次费用',amount]
  ]);
</script>
<dl class="mission-summary" aria-label="当前范围汇总">
  {#each counts as metric}
    <div><dt>{metric[0]}</dt><dd>{metric[1]}</dd></div>
  {/each}
</dl>
<section class="budget-ribbon" aria-label="各会话最近轮次的 Token">
 <strong>Token</strong>
 {#if usage.accounts}<span>已结算 <b>{usage.accounts?usage.actual.toLocaleString():'—'}</b></span>
 <span>在途预占 <b>{usage.accounts?usage.active.toLocaleString():'—'}</b></span>
  <span>待对账 <b>{usage.uncertain.toLocaleString()}</b></span>
  <span>可用 <b>{usage.remaining.toLocaleString()}</b></span>
 {/if}
 {#if usage.observations}<span>会话用量 <b>{usage.observed.toLocaleString()}</b> · {usage.observations} 轮上报</span>{/if}
</section>
