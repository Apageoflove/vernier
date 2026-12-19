<!-- Read plans on disclosure and bind each decision to the confirmed version digest. -->
<script lang="ts">
  import {message,type Context,type Host,type Research} from './chat-host.ts';
  import type {Card} from './chat-model.ts';
  let {H,ctx,b}:{H:Host;ctx:Context;b:Card<'notice'>}=$props();
  const desktop=(window as Window & {harnessDesktop?:{confirmResearch(input:{sessionId:string;runId:string;action:string;digest:string}):Promise<unknown>}}).harnessDesktop;
  const statuses:Record<string,string>={research:'调研中',awaiting_approval:'等待审核',approved:'已批准',rejected:'已拒绝',executing:'执行中',blocked:'已阻塞',completed:'已完成',cancelled:'已取消'};
  const tasks:Record<string,string>={waiting:'等待依赖',running:'执行中',passed:'通过',failed:'失败',uncertain:'结果待确认',cancelled:'已取消'};
  let run=$derived(b.id.slice('research:'.length)),session=$derived(ctx.conversationId??'');
  let revision=0,busy=$state(false),error=$state(''),workflow=$state.raw<Research>();
  let plan=$derived(workflow?.plans.at(-1));
  /** Drop late responses when a panel is reopened or the active conversation changes. */
  async function refresh(){
    const request=++revision;
    workflow=undefined;error='';
    try{
      const value=await H.api.research(session,run);
      if(revision===request&&H.state.currentId===session) workflow=value;
    }catch(e){if(revision===request) error=message(e);}
  }
  /** Native confirmation and the backend must see the same operation and digest. */
  async function decide(action:string){
    if(busy||!desktop?.confirmResearch||H.state.currentId!==session||(!plan&&action!=='cancel')) return;
    const digest=action==='cancel'?'':plan!.digest;
    const request=revision;
    busy=true;
    try{
      const proof=await desktop.confirmResearch({sessionId:session,runId:run,action,digest});
      if(!proof||request!==revision||H.state.currentId!==session) return;
      await H.api.researchDecide(session,run,action,digest,proof);
      await refresh();
    }catch(e){H.toast(message(e),'error');}finally{busy=false;}
  }
  /** Export only the recorded text, never generated markup. */
  function download(markdown:string){
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([markdown],{type:'text/markdown;charset=utf-8'}));
    link.download='plan.md';link.click();
    window.setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
</script>
{#snippet action(value:string,label:string)}
  <button type="button" class="btn sm" disabled={busy||!desktop?.confirmResearch} title={desktop?.confirmResearch?'':'请在 Trutina 桌面窗口确认'} onclick={()=>decide(value)}>{label}</button>
{/snippet}
<details class="blk notice research-card" data-block-id={b.id} ontoggle={e=>{if(e.currentTarget.open) void refresh();}}>
  <summary>调研与方案审核</summary>
  <div class="research-card-body">
    {#if error}<p role="status">{error}</p>
    {:else if !workflow}<p>读取调研记录…</p>
    {:else}
      <p>{statuses[workflow.status]||workflow.status}</p><p>{workflow.question}</p>
      {#each workflow.candidates as item}<p>{item.title} · {item.rationale}</p>{/each}
      {#each workflow.tasks as item}<p>{item.task.role} · {tasks[item.status]??item.status}</p>{/each}
      {#if plan}
        {@const version=plan}
        <details open={workflow.status==='awaiting_approval'}><summary>plan.md · 第 {version.version} 版</summary>
          <pre class="research-plan-markdown">{version.markdown}</pre><p class="mono">{version.digest}</p>
          <button type="button" class="btn sm" onclick={()=>download(version.markdown)}>下载 plan.md</button>
        </details>
      {/if}
      {#if workflow.status==='awaiting_approval'&&plan}
        <div class="approval-actions">{@render action('approve','批准此版本')}{@render action('revise','要求修改')}{@render action('reject','拒绝')}</div>
      {:else if ['research','approved','executing','blocked'].includes(workflow.status)}
        <div class="approval-actions">{#if workflow.status==='approved'}<button type="button" class="btn sm" disabled={busy} onclick={()=>H.panels.show('research')}>在调研面板查看并派发</button>{/if}
          {@render action('cancel','取消本次调研')}</div>
      {/if}
    {/if}
  </div>
</details>
