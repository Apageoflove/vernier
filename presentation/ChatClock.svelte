<!-- One timer per live indicator, disposed when a turn or its panel leaves the document. -->
<script lang="ts">
  import type {Host} from './chat-host.ts';
  let {H,start,end,live,kind}:{H:Host;start?:string;end?:string|null;live:boolean;kind:'think'|'tool'|'working'}=$props();
  let ms=$derived(H.fmt.span(start,end));
  $effect(()=>{
    if(!live||!start) return;
    const timer=window.setInterval(()=>{ ms=H.fmt.span(start); },1000);
    return ()=>window.clearInterval(timer);
  });
</script>
{#if kind==='think'}<span class="think-label">{live?'思考中':'已思考'}{Number.isFinite(ms)?' '+Math.round(ms/1000)+'s':''}</span>
{:else}<span class={kind+'-time'}>{Number.isFinite(ms)?H.fmt.dur(ms):''}</span>{/if}
