<!-- Read the same visible branch as chat. No background model calls or external service. -->
<script lang="ts">
  import type {PluginHost} from './plugin-catalog.ts';
  import type {Turn} from '../src/chat/types.ts';
  type App={id:string;title:string;detail:string};
  let {H,items}:{H:PluginHost;items:App[]}=$props();
  let chosen=$state(''),filter=$state(''),limit=$state(40),version=$state(0);
  let usage=$state<Record<string,number>>({});
  const key='vernier.localAppClicks.v1';
  try{
    const saved=JSON.parse(localStorage.getItem(key)||'{}');
    for(const id of ['tokens','trajectory','revisions'])if(Number.isSafeInteger(saved[id])&&saved[id]>0)usage[id]=saved[id];
  }catch{/* Storage is optional. */}
  const sorted=$derived([...items].sort((a,b)=>(usage[b.id]||0)-(usage[a.id]||0)));
  const active=$derived(items.find(a=>a.id===chosen));
  function toggle(id:string){
    chosen=id===chosen?'':id;filter='';limit=40;version++;
    if(!chosen)return;
    usage[id]=(usage[id]||0)+1;
    try{localStorage.setItem(key,JSON.stringify(usage));}catch{/* No history outside this view. */}
  }
  const states={running:'执行中',done:'已结束',incomplete:'待补齐',error:'出错',aborted:'已中断'};
  type Row={title:string;detail:string;n:number;turn?:Turn};
  function build(mode:string,_version:number){
    const turns=(H.state?.turns??[]).filter(t=>t.conversationId===H.current()?.id&&!t.hidden&&!t.withdrawnAt);
    const rows:Row[]=[];
    if(mode==='tokens'){
      const counts=new Map<string,{tokens:number;calls:number}>();
      for(const t of turns){
        if(!t.usage)continue;
        const label=new Date(t.startedAt).toLocaleDateString()+' · '+(t.modelId||'未记录模型');
        const r=counts.get(label)??{tokens:0,calls:0};
        r.tokens+=t.usage.totalTokens+(t.usage.childTokens??0)+(t.usage.reviewTokens??0);r.calls++;counts.set(label,r);
      }
      for(const [title,r] of counts)rows.push({title,n:r.tokens,detail:r.calls+' 轮 · '+r.tokens.toLocaleString()+' tokens'});
      return rows.sort((a,b)=>b.n-a.n);
    }
    for(const [i,t] of turns.entries()){
      if(mode==='trajectory'){
        const calls=t.blocks.filter(b=>b.kind==='tool');
        const last=t.blocks.findLast(b=>b.kind==='notice'&&b.id.startsWith('hook:loop:'));
        const info=[states[t.status],t.modelId,calls.length+' 次工具调用',...calls.slice(-5).map(b=>b.name),
          last?.kind==='notice'?last.text:''].filter(Boolean);
        rows.push({title:'第 '+(i+1)+' 轮 · '+(t.userText||'附件').slice(0,90),n:calls.length,detail:info.join(' · '),turn:t});
      }else for(const b of t.blocks){
        if(b.kind!=='change')continue;
        const status=t.undone||b.change.reverted?'已撤销':t.assessment?.verification==='verified'?'已核验':t.assessment?.verification==='failed'?'检查失败':'待核对';
        rows.push({title:b.change.path,n:0,detail:'第 '+(i+1)+' 轮 · '+status+' · '+new Date(t.startedAt).toLocaleString(),turn:t});
      }
    }
    return rows.reverse();
  }
  const rows=$derived(active?build(chosen,version):[]);
  const filtered=$derived(rows.filter(r=>(r.title+' '+r.detail).toLowerCase().includes(filter.trim().toLowerCase())));
  const max=$derived(rows.reduce((n,r)=>Math.max(n,r.n),1));
  $effect(()=>{
    if(!active)return;
    const sync=()=>version++;
    window.addEventListener('harness:current-conversation',sync);
    const onEvent=(e:Event)=>{if((e as CustomEvent).detail?.type==='turn')sync();};
    window.addEventListener('harness:event',onEvent);
    return ()=>{window.removeEventListener('harness:current-conversation',sync);window.removeEventListener('harness:event',onEvent);};
  });
</script>
{#if items.length}
  <section class="session-apps" aria-label="会话工具">
    <header><strong>会话工具</strong><small>仅本地 · 按本机打开次数排序</small></header>
    <div class="session-launchers">
      {#each sorted as app (app.id)}
        <button type="button" data-session-app={app.id} aria-pressed={app.id===chosen} onclick={()=>toggle(app.id)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true">
            {#if app.id==='tokens'}<path d="M4 20V11M11 20V4M18 20V8M2 20h20"/>
            {:else if app.id==='trajectory'}<circle cx="6" cy="5" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M9 5h7a3.5 3.5 0 0 1 0 7H8a3.5 3.5 0 0 0 0 7h7"/>
            {:else}<path d="M6 3h8l5 5v13H6zM14 3v6h5M10 13h5M10 17h3"/>{/if}
          </svg>
          <span><strong>{app.title}</strong><small>{app.detail}</small></span>
        </button>
      {/each}
    </div>
    {#if active}
      <div class="session-sheet">
        <header><strong>{active.title} · 当前会话</strong><button type="button" class="link-btn" onclick={()=>toggle(chosen)}>收起</button></header>
        {#if rows.length}
          <input class="input" type="search" aria-label="筛选会话记录" placeholder="按模型、文件或关键词筛选" bind:value={filter}/>
          <small>{filtered.length} 条记录{chosen==='tokens'?' · 共 '+filtered.reduce((n,r)=>n+r.n,0).toLocaleString()+' tokens（含子代理与复盘，按主轮归组）':''}</small>
          {#each filtered.slice(0,limit) as row}
            <div class="session-line">
              {#if row.turn}<button class="link-btn" type="button" onclick={()=>H.actions?.open(row.turn!.conversationId,{turnId:row.turn!.id})}>{row.title}</button>
              {:else}<strong>{row.title}</strong><progress max={max} value={row.n} aria-label={row.title}></progress>{/if}
              <small>{row.detail}</small>
            </div>
          {/each}
          {#if filtered.length>limit}<button class="btn" onclick={()=>limit+=40}>显示更多</button>{/if}
        {:else}<p>当前会话暂无对应记录。打开有历史记录的会话后再查看。</p>{/if}
      </div>
    {/if}
  </section>
{/if}
