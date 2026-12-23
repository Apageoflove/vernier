<script lang="ts">
 import {deliveryLabel,type Turn} from './chat-model.ts';
 import {onMount,tick} from 'svelte';
 import {complex,propose,payload,positions,runtimeTree,diffPairs,files,roles,labels,type Board,type Draft,type Unit} from './graph-view.ts';
 let {H,chat}:{H:any;chat:HTMLElement}=$props();
 type View='linear'|'split'|'canvas';
 let mode=$state<View>('linear'),cid=$state(''),suggest=$state(false),hidden=$state(false);
 let board=$state<Board|null>(null),policy=$state(0),grant=$state(0),paths=$state<string[]>([]);
 let pinned=$state(''),advanced=$state(false),snapshotAt=$state(0);
 let choicesByTurn=$state.raw<{id:string;title:string}[]>([]);
 let anchor='';
 let jobs=$state.raw<any[]>([]),querying=false;
 async function refreshJobs(){
   const owner=cid;
   if(!owner||pinned||querying||!H.api.backgroundJobs)return;
   querying=true;
   try{const next=await H.api.backgroundJobs(owner);if(cid===owner&&!pinned)jobs=next;}
   catch{if(cid===owner)jobs=[];}
   finally{querying=false;}
 }
 let manual=$state(false),live=$state.raw<any>(null),clock=$state(Date.now());
 let picked=$state('');
 let tree=$derived(runtimeTree(live?.items??[],live?.steps??[],pinned?[]:jobs));
 let showLive=$derived(!manual&&(!!pinned||!board||live?.id!==board.id));
 let detail=$derived(tree.branches.flatMap(g=>g.points).find(p=>p.id===picked));
 // Refit only when the layout grows, never on every elapsed-time tick.
 $effect(()=>{
   const w=tree.width,h=tree.height;
   if(showLive&&w&&h&&scroller&&fitViewport)void fit();
 });
 let editing=$state(true),goal=$state(''),drafts=$state<Draft[]>([]),selected=$state(''),error=$state(''),pending=$state(false);
 let revision=$state(''),extending=$state(false),changing=$state(false),patch=$state(''),file=$state(0),partial=$state(false),proof=$state(''),checked=$state('');
 let history=$state(false),version=$state(0),serial=0,generation=0;
 let view=$derived(positions(board?.nodes??[])),chunks=$derived(files(patch));
 let dimensions=$derived(showLive?tree:view);
 let node=$derived(board?.nodes.find(n=>n.requestId===selected)??board?.nodes[0]);
 let plan=$derived(payload(goal,drafts));
 const choices:[View,string,string][]=[['linear','纯对话','M4 4h16v12H9l-5 4Z'],['split','分屏协作','M3 4h18v16H3ZM12 4v16'],['canvas','全屏任务图','M3 4h6v5H3ZM15 15h6v5h-6ZM9 6h9v9M6 9v9h9']];
 let zoom=$state(1),side=$state(false),scroller=$state<HTMLElement>(null!);
 let fitViewport=true;
 let drag:{id:number;x:number;y:number}|undefined;
 let comparisons=$derived(chunks.map(part=>diffPairs(part.text)));
 let changed=$derived(new Set(board?.history.at(-1)?.nodes.filter(old=>{
   const current=board?.nodes.find(n=>n.requestId===old.requestId);
   return current&&(old.task!==current.task||old.attempt!==current.attempt);
 }).map(n=>n.requestId)));
 function pan(el:HTMLElement){
   const down=(e:PointerEvent)=>{
     if(e.button!==0||(e.target as Element).closest('button'))return;
     fitViewport=false;
     el.setPointerCapture(e.pointerId);
     drag={id:e.pointerId,x:e.clientX+el.scrollLeft,y:e.clientY+el.scrollTop};
     el.classList.add('grabbing');
   };
   const move=(e:PointerEvent)=>{
     if(drag?.id!==e.pointerId)return;
     el.scrollTo(drag.x-e.clientX,drag.y-e.clientY);
   };
   // Pointer-anchored zoom keeps the node under the cursor stationary.
   const wheel=async(e:WheelEvent)=>{
     if(!(e.ctrlKey||e.metaKey)||!e.deltaY)return;
     e.preventDefault();
     const box=el.getBoundingClientRect(),x=e.clientX-box.left,y=e.clientY-box.top;
     const a=(el.scrollLeft+x)/zoom,b=(el.scrollTop+y)/zoom;
     fitViewport=false;
     zoom=Math.min(2,Math.max(.25,Math.round(zoom*Math.exp(Math.max(-.25,Math.min(.25,-e.deltaY*.002)))*100)/100));
     await tick();
     if(el===scroller)el.scrollTo(a*zoom-x,b*zoom-y);
   };
   el.addEventListener('wheel',wheel,{passive:false});
   const release=()=>{drag=undefined;el.classList.remove('grabbing');};
   el.addEventListener('pointerdown',down);el.addEventListener('pointermove',move);
   el.addEventListener('lostpointercapture',release);
   // Keep an overview through DPI and split-pane changes until the user
   // deliberately pans, zooms, or focuses an individual node.
   fitViewport=true;
   const observer=new ResizeObserver(()=>{
     if(fitViewport && el.clientWidth && el.clientHeight && scroller===el)
       void fit();
   });
   observer.observe(el);
   return {destroy(){observer.disconnect();release();el.removeEventListener('wheel',wheel);el.removeEventListener('pointerdown',down);el.removeEventListener('pointermove',move);el.removeEventListener('lostpointercapture',release);}};
 }
 function fit(){
   if(!scroller)return;
   return center(undefined,Math.min(1,Math.max(1,scroller.clientWidth-(showLive?32:0))/dimensions.width,Math.max(1,scroller.clientHeight-(showLive?132:54))/dimensions.height),true);
 }
 async function center(id?:string,scale=zoom,fitting=false){
   fitViewport=fitting;
   zoom=Math.min(2,Math.max(.25,Math.round(scale*100)/100));
   await tick();
   if(!scroller)return;
   const pos=showLive?tree.branches.flatMap(g=>g.points).find(p=>p.id===id):view.points.find(p=>p.n.requestId===id);
   scroller.scrollTo({left:(pos?pos.x+100:dimensions.width/2)*zoom-scroller.clientWidth/2,
     top:(pos?pos.y+48:dimensions.height/2)*zoom-scroller.clientHeight/2});
 }
 function navigate(e:KeyboardEvent,id:string){
   if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
   const nodes=view.points,index=nodes.findIndex(p=>p.n.requestId===id);
   if(index<0)return;
   const target=e.key==='Home'?0:e.key==='End'?nodes.length-1:
     ['ArrowDown','ArrowRight'].includes(e.key)?index+1:['ArrowUp','ArrowLeft'].includes(e.key)?index-1:-1;
   const next=nodes[target]?.n.requestId;
   if(!next)return;
   e.preventDefault();select(next);void center(next);
   scroller.querySelectorAll<HTMLButtonElement>('.graph-node')[target]?.focus({preventScroll:true});
 }
 function reviewKeys(e:KeyboardEvent){
   if(!patch||hidden||mode==='linear'||e.defaultPrevented||!e.altKey||e.ctrlKey||e.metaKey||document.querySelector('dialog[open]'))return;
   if(!['ArrowUp','ArrowDown'].includes(e.key))return;
   e.preventDefault();file=(file+(e.key==='ArrowDown'?1:-1)+chunks.length)%chunks.length;
 }
 function portal(el:HTMLElement){
   const target=chat.parentElement?.querySelector('.topbar-actions');
   if(target)target.prepend(el);
   return {destroy:()=>el.remove()};
 }
 function text(){return (document.getElementById('input') as HTMLTextAreaElement|null)?.value??'';}
 function suggestPlan(){
   const current=text().trim();
   suggest=complex(current);
 }
 function clearProof(){patch='';checked='';proof='';partial=false;file=0;changing=false;history=false;}
 function select(id:string){selected=id;clearProof();}
 function reset(){
   pinned='';advanced=false;choicesByTurn=[];picked='';
   jobs=[];manual=false;live=null;generation++;serial++;pending=false;board=null;error='';editing=true;clearProof();goal='';drafts=[];selected='';
   cid=H.state.currentId||'';policy=0;grant=0;paths=[];suggest=false;
   if(mode!=='linear')void switchView('linear');
   suggestPlan();
 }
 function prepare(){
   goal=text().trim();
   drafts=propose(goal);editing=true;clearProof();
 }
 function adopt(next:Board|null){
   if(next&&board&&next.id===board.id&&next.revision<board.revision)return;
   if(next?.id!==board?.id){selected=next?.nodes[0]?.requestId??'';editing=!next;clearProof();}
   if(next&&node&&node.runId!==next.nodes.find(n=>n.requestId===node?.requestId)?.runId)clearProof();
   board=next;
 }
 async function load(all=false){
   if(!cid||hidden)return;
   const seq=++serial,owner=cid;
   try{
     const [next,p,a]=await Promise.all([H.api.taskGraph(owner),all&&H.api.supervisorPolicy(),all&&H.api.supervisorWriterGrant(owner)]);
     if(seq!==serial||owner!==cid)return;
     if(all){policy=p?.revision??0;grant=a?.revision??0;paths=a?.paths??[];error='';}
     adopt(next);
   }catch(e){if(seq===serial)error=(e as Error).message;}
 }
 async function switchView(to:View){
   const scroll=document.getElementById('chat-scroll');
   const y=scroll?.scrollTop??0;
   if(to!=='linear'&&H.layout.rightOpen?.())H.layout.toggleRight(false,false);
   mode=to;chat.dataset.studio=mode;
   for(const el of Array.from(chat.children))if(el instanceof HTMLElement&&!el.classList.contains('studio'))el.inert=to==='canvas';
   if(to!=='linear'){
     refreshLive();void refreshJobs();if(!drafts.length)prepare();
     cid=H.state.currentId||'';
     void load(true);
   }
   await tick();if(scroll)scroll.scrollTop=y;
 }
 async function act(action:string,extra:Record<string,unknown>={}){
   if(pending||!cid||H.state.currentId!==cid)return;
   pending=true;error='';const epoch=generation;
   try{
     const data={action,graphId:board?.id,revision:board?.revision,...extra};
     const updated=await H.api.taskGraph(cid,data);
     if(epoch!==generation)return;
     adopt(updated);editing=false;clearProof();
   }catch(e){if(epoch===generation){error=(e as Error).message;void load();}}
   finally{if(epoch===generation)pending=false;}
 }
 async function review(n:Unit){
   if(!n.runId||!cid||pending)return;
   pending=true;error='';const epoch=generation;
   try{
     const diff=await H.api.graphDiff(cid,n.runId);
     if(epoch!==generation||n.runId!==diff.runId||(!history&&node?.runId!==diff.runId))return;
     patch=diff.patch;partial=diff.truncated;proof=diff.fingerprint;file=0;checked=n.runId!;
     await tick();
     if(scroller&&epoch===generation)void fit();
   }catch(e){if(epoch===generation)error=(e as Error).message;}
   finally{if(epoch===generation)pending=false;}
 }
 async function handoff(){
   const run=node?.runId;
   if(!run||checked!==run||pending||partial)return;
   const epoch=generation;pending=true;
   try{
     const result=await H.api.supervisorHandoff(cid,run);
     if(epoch!==generation||result.diffFingerprint!==proof)throw Error('差异已变化，请重新核对');
     const target=await H.api.conversation(result.conversationId);
     if(epoch!==generation)return;
     H.state.convs.set(result.conversationId,target.conversation);
     await H.actions.open(result.conversationId);
   }catch(e){if(epoch===generation)error=(e as Error).message;}
   finally{if(epoch===generation)pending=false;}
 }
 function refreshLive(){
   const visible:Turn[]=(H.state.turns??[]).filter((t:Turn)=>!t.hidden&&t.conversationId===H.state.currentId);
   const latest=visible.at(-1);
   const signature=latest?[latest.id,latest.status,latest.blocks.length,latest.endedAt].join('/'):'';
   choicesByTurn=visible.map((row,i)=>({id:row.id,title:(i+1)+' · '+(row.userText||'空白消息').replace(/\s+/g,' ').slice(0,55)}));
   const t=pinned?visible.find(row=>row.id===pinned):latest;
   if(!t){live=null;picked='';return;}
   if(pinned&&live?.id===pinned){
     if(anchor!==signature)advanced=true;
     return;
   }
   anchor=signature;
   const assessment=t.undone?undefined:pinned?t.assessment:H.current()?.assessment??t.assessment;
   const phase=t.undone?'已撤销':t.status==='running'?H.stopLabel?.(t)||'执行中':deliveryLabel(assessment)||H.stopLabel?.(t)||'已结束';
   const items=t.blocks.findLast(b=>b.kind==='todo')?.items??[];
   const steps=t.blocks.filter(b=>b.kind==='tool'||b.kind==='subagent');
   if(live?.id!==t.id)picked='';
   live={id:t.id,phase,assessment,archived:!!H.current()?.archived,canResume:!t.undone&&['incomplete','aborted','error'].includes(t.status),model:t.modelId,title:t.userText,running:!pinned&&t.status==='running',start:t.startedAt,end:t.endedAt||(pinned?new Date(snapshotAt).toISOString():undefined),
     items:items.map((i:any)=>({...i})),steps:steps.map((b:any)=>({...b}))};
 }
 function inspectTurn(id:string){
   pinned=id;
   advanced=false;
   snapshotAt=Date.now();
   picked='';live=null;jobs=[];manual=false;
   refreshLive();
   if(!pinned)void refreshJobs();
 }
 const states:Record<string,string>={done:'调用完成',completed:'已完成',failed:'失败',killed:'已停止',error:'出错',denied:'已拒绝',pending:'待处理'};
 function elapsed(start:string|undefined,end:string|undefined,now:number){
   if(!start)return "";
   const ms=(end?Date.parse(end):now)-Date.parse(start);
   return Number.isFinite(ms)&&ms>=0?(ms/1000).toFixed(1)+' 秒':'';
 }
 async function intervene(){
   if(!cid||pending||!live||pinned)return;
   const owner=cid,turnId=live.id,scope={scope:'session',conversationId:cid};
   pending=true;
   try{
     const action=live.phase==='已暂停'?'resume':'pause';
     const data=await H.api.missionSnapshot(scope);
     const card=data.rows.find((r:any)=>r.turnId===turnId)?.controls.find((c:any)=>c.action===action);
     if(!card||owner!==H.state.currentId||live?.id!==turnId)throw Error('轮次状态已变化，请刷新');
     const {expectedVersion,resourceId}=card;
     await H.api.missionAct(scope,{action,conversationId:owner,turnId,expectedVersion,resourceId,idempotencyKey:crypto.randomUUID()});
     error='';
   }catch(e){error=(e as Error).message;}
   finally{pending=false;}
 }
 function add(){
   const id='t'+(drafts.length+1);
   drafts.push({requestId:id,task:'',role:'explorer',paths:'',after:[]});
 }
 onMount(()=>{
   // Svelte may flush this effect after its host was detached.
   if(!chat.isConnected)return;
   const handler=(event:Event)=>{
     const ev=(event as CustomEvent).detail;
     if(mode!=='linear'&&!manual&&['block','turn','conversation'].includes(ev?.type)){
       if(pinned&&(ev?.conversationId??ev?.turn?.conversationId)===cid&&['block','turn'].includes(ev.type))advanced=true;
       queueMicrotask(refreshLive);
     }
     if(ev?.type==='supervisor_run'&&ev.conversationId===cid&&ev.payload?.operation==='graph')void load();
   };
   const update=()=>{hidden=chat.hidden||!!H.assistant?.active?.();if(hidden&&mode!=='linear')void switchView('linear');};
   const reopen=()=>{if(mode!=='linear')void load(true);};
   const listener=(e:Event)=>{if((e.target as Element)?.id==='input')suggestPlan();};
   const obs=new MutationObserver(update);
   obs.observe(chat,{attributes:true,attributeFilter:['hidden']});
   const sw=document.getElementById('mode-switch');if(sw)obs.observe(sw,{subtree:true,attributes:true,attributeFilter:['aria-checked']});
   reset();update();
   const timer=setInterval(()=>{if(!hidden&&mode!=='linear'&&!manual){clock=Date.now();refreshLive();void refreshJobs();}},750);
   window.addEventListener('harness:current-conversation',reset);
   window.addEventListener('harness:stream-open',reopen);
   window.addEventListener('harness:event',handler);
   chat.addEventListener('input',listener);
   return ()=>{clearInterval(timer);obs.disconnect();window.removeEventListener('harness:current-conversation',reset);window.removeEventListener('harness:stream-open',reopen);
     window.removeEventListener('harness:event',handler);chat.removeEventListener('input',listener);};
 });
</script>

<svelte:window onkeydown={reviewKeys}/>
<div use:portal class="graph-switch" hidden={hidden}>
 {#if suggest&&mode==='linear'}<button class="promote" title="预览并行拆分，确认前不会派发" onclick={()=>{manual=true;prepare();void switchView('split');}}>拆成任务图</button>{/if}
 {#each choices as [key,label,d]}
  <button data-view={key} aria-pressed={mode===key} aria-label={label} title={label} onclick={()=>{if(mode==='linear')manual=false;void switchView(key);}}>
   <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path {d}/></svg>
   {#if key==='canvas'&&board?.nodes.some(n=>n.phase==='running')}<i></i>{/if}
  </button>
 {/each}
</div>
<section class="studio" class:live-mode={!!(showLive&&live)} aria-label="异步任务图" hidden={mode==='linear'||hidden}>
 {#if mode!=='linear'}
 <header class="graph-top">
  <div><span class="facet"></span><strong>任务图</strong>{#if board&&!showLive}<small>意图 v{board.intent}　{board.nodes.filter(n=>n.phase==='succeeded').length} / {board.nodes.length}</small>{/if}</div>
  <div>
   <button aria-pressed={!manual&&!pinned} onclick={()=>inspectTurn('')}>实时运行图</button>
   <button aria-pressed={manual} onclick={()=>manual=true}>手动编排并行图</button>
   {#if manual&&board&&!editing}<button disabled={!board.history.length} onclick={()=>{clearProof();history=true;version=board!.history.length-1;}}>历史</button>
   <button onclick={prepare}>新建</button>{:else if board}<button onclick={()=>{manual=true;editing=false;}}>返回当前图</button>{/if}
   <button onclick={()=>load(true)} title="重新读取模型策略和节点状态">刷新</button>
  </div>
 </header>
 {#if error}<div role="alert" class="graph-error">{error}</div>{/if}
  {#if showLive}
   <div class="graph-history">
    <select aria-label="回看轮次" data-native="true" value={pinned} onchange={event=>inspectTurn(event.currentTarget.value)}>
      <option value="">跟随最新轮次</option>
      {#each choicesByTurn as option (option.id)}<option value={option.id}>{option.title}</option>{/each}
    </select>
    {#if pinned}
      <span role="status">{advanced?'有新进展':'只读回看'}</span>
      <button onclick={()=>inspectTurn('')}>返回实时</button>
    {/if}
    {#if live?.assessment?.blocked}
      <details><summary>受阻 {live.assessment.blocked} 项</summary>
        {#each live.assessment.reasons as reason}<div>{reason}</div>{/each}
      </details>
    {/if}
   </div>
   {#if live}
  <div class="runtime-plane">
  <div class="run-tools">
   <div><b>{live.phase}</b><small>{live.model||'当前会话'} · {elapsed(live.start,live.end,clock)}</small></div>
   <div>
   {#if !pinned&&!live.archived}
   {#if live.running}
    <button disabled={pending} onclick={intervene}>{live.phase==='已暂停'?'恢复':'暂停'}</button>
   {:else}
    <button onclick={()=>{
      const t=H.state.turns.at(-1);
      if(!pinned&&t?.id===live.id&&cid===H.state.currentId&&!H.current()?.archived)
        live.canResume?H.actions.continueTurn(t):H.actions.retry(t);
    }}>{live.canResume?'继续未完步骤':'重新执行'}</button>
   {/if}
   {/if}
   <button onclick={async()=>{await switchView('linear');H.composer.focus();}}>{pinned?'返回对话':'返回对话干预'}</button>
   </div>
  </div>
   <div class="zoom-strip">
    <button aria-label="缩小运行图"  disabled={zoom<=.25} onclick={()=>center(picked,zoom-.15)}>−</button>
    <button title="原始大小" onclick={()=>center(picked,1)}>{Math.round(zoom*100)}%</button>
    <button aria-label="放大运行图" disabled={zoom>=2} onclick={()=>center(picked,zoom+.15)}>＋</button>
    <button onclick={()=>fit()}>适应画布</button>
   </div>
  <div class="live-scroll" bind:this={scroller} use:pan>
   <div class="live-size" style:width={tree.width*zoom+'px'} style:height={tree.height*zoom+'px'}>
    <div class="live-world" style:width={tree.width+'px'} style:height={tree.height+'px'} style:transform={'scale('+zoom+')'}>
     <svg width={tree.width} height={tree.height} aria-hidden="true">
      {#each tree.branches as g}
       {#each g.points as p}
        <path d={p.path}/>
        {#if live.running&&live.phase!=='已暂停'&&['running','in_progress'].includes(p.status)}
          <path pathLength="100" class="pulse" d={p.path}/>
        {/if}
       {/each}
      {/each}
     </svg>
     <div class="live-root" style:left={tree.rootX+'px'} style:top={tree.rootY+'px'} title={live.title}>
       <small>主任务 · {live.phase}</small>
       <strong>{live.title||'当前轮次'}</strong>
       <small>{elapsed(live.start,live.end,clock)}</small>
     </div>
     {#each tree.branches as g (g.title)}
      {#each g.points as p (p.id)}
       {@const item=p.item}
       {@const time=elapsed(item.startedAt,item.endedAt||(p.id.startsWith('process/')?undefined:live.end),clock)}
       {@const phase=states[p.status]||(p.id.startsWith('process/')?'运行中':live.phase)}
       <button class="live-box" data-state={phase} data-owner={p.parent} aria-pressed={picked===p.id}
        style:top={p.y+'px'} style:left={p.x+'px'} title={p.title}
        onclick={()=>picked=picked===p.id?'':p.id}>
        <span><i></i>{g.title}<small>{time||p.hint}</small></span>
        <strong>{p.title}</strong>
        <small>{phase}{time&&p.hint?' · '+p.hint:''}</small>
       </button>
      {/each}
     {/each}
    </div>
   </div>
  </div>
  {#if detail}
   <aside class="live-inspect" aria-label="节点详情">
    <header><span>节点详情</span><button aria-label="关闭节点详情" onclick={()=>picked=''}>×</button></header>
    <h2>{detail.title}</h2>
    <dl>
     <dt>角色</dt><dd>{detail.hint||detail.parent}</dd>
     <dt>状态</dt><dd>{states[detail.status]||live.phase}</dd>
     <dt>耗时</dt><dd>{elapsed(detail.item.startedAt,detail.item.endedAt||live.end,clock)||'—'}</dd>
     <dt>模型</dt><dd>{detail.item.modelId||live.model||'—'}</dd>
    </dl>
    {#if detail.info}<pre>{detail.info}</pre>{/if}
   </aside>
  {:else}
   <div class="live-hint">拖动画布 · Ctrl + 滚轮缩放</div>
  {/if}
  </div>
  {:else}<p class="live-hint">{pinned?'所选轮次已移出当前分支。':'此会话还没有运行记录。'}</p>{/if}
 {:else if editing||!board}
 <div class="graph-scroll">
  <div class="graph-form">
   <h2>把目标分成可核验的任务</h2>
   <p>同一会话，最多三个节点同时执行。确认后可随时切回对话。</p>
   <textarea rows="2" aria-label="任务图目标" placeholder="这次希望交付什么？" maxlength="1600" bind:value={goal}></textarea>
   <div class="graph-line"><button onclick={()=>drafts=propose(goal)}>按步骤拆分</button><span>分号或换行分隔步骤</span></div>
   {#each drafts as draft,i (draft.requestId)}
    <div class="draft">
     <div class="graph-line"><b>0{i+1}</b>
      <select aria-label={'节点 '+(i+1)+' 角色'} bind:value={draft.role}><option value="explorer">只读探索</option><option value="writer">隔离写入</option></select>

      {#if drafts.length>2&&i===drafts.length-1}<button onclick={()=>drafts.pop()}>移除</button>{/if}
     </div>
     <input aria-label={'节点 '+(i+1)+' 任务'} placeholder="具体任务" bind:value={draft.task}/>
     {#if draft.role==='writer'}
      <input aria-label="写入路径" placeholder="相对文件路径，逗号分隔" bind:value={draft.paths}/>
      <div class="graph-line"><small>已授权 {paths.join('、')||'无'} · 独立核验</small>
</div>
     {/if}
     {#if i>0}<div class="graph-line"><small>等待</small>{#each drafts.slice(0,i) as previous,j}
       <label><input type="checkbox" value={previous.requestId} bind:group={draft.after}/> 0{j+1}</label>
      {/each}{#if !draft.after.length}<small>无，独立执行</small>{/if}</div>{/if}
    </div>
   {/each}
   <div class="graph-line"><button onclick={add} disabled={plan.length>=8}>＋ 添加节点</button><button onclick={()=>H.settings.open('supervisor')}>总管设置</button></div>
   {#if !cid}<p>请先在项目中打开一个编程会话，再确认派发。</p>
   {:else if !policy}<p>只读节点沿用当前会话模型。写入仍需授权和独立核验。</p>{/if}
   <p>公开的任务说明会交给所选模型。依赖只等待成功，工作树互不合并。</p>
   <button class="graph-primary" disabled={pending||!cid||!goal.trim()||plan.length>8||drafts.some(n=>!n.task.trim()||n.role==='writer'&&(!n.paths.trim()))}
     onclick={()=>act('start',{goal,policy,grant,nodes:plan})}>确认并行执行 · {plan.length} 节点</button>
  </div>
 </div>
 {:else}
 <div class="graph-body" class:reviewing={!!patch}>
  <div class="graph-map">
   <div class="map-title"><small>当前目标</small><h2>{board.goal}</h2></div>
   <div class="map-tools">
    <button aria-label="缩小任务图" disabled={zoom<=.25} onclick={()=>center(selected,zoom-.2)}>−</button>
    <button title="恢复原始大小" onclick={()=>center(selected,1)}>{Math.round(zoom*100)}%</button>
    <button aria-label="放大任务图" disabled={zoom>=2} onclick={()=>center(selected,zoom+.2)}>＋</button>
    <button title="适应画布 · Ctrl + 滚轮缩放 · 方向键切换节点" onclick={()=>fit()}>居中</button>
   </div>
   <div class="map-scroll" bind:this={scroller} use:pan>
    <div class="map-size" style:width={view.width*zoom+'px'} style:height={view.height*zoom+'px'}>
    <div class="map-world" style:transform={"scale("+zoom+")"} style:width={view.width+'px'} style:height={view.height+'px'}>
     <svg width={view.width} height={view.height} aria-hidden="true">
      {#each view.wires as w}<path d={w.d} fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx={w.x} cy={w.y} r="3" fill="currentColor"/>{/each}
     </svg>
     {#each view.points as pos (pos.n.requestId)}
      {@const n=pos.n}
      <button class="graph-node" onkeydown={e=>navigate(e,n.requestId)} title={n.task} data-phase={n.phase} aria-pressed={node===n} style:top={pos.y+'px'} style:left={pos.x+'px'} onclick={()=>select(n.requestId)}>
       <span><b>{roles[n.role]}</b>{#if changed.has(n.requestId)}<small class="intent-revision">v{board.intent} · 重审</small>{/if}<small>{n.requestId}</small></span>
       <strong>{n.task.split('\n')[0]}</strong>
       <span><i></i>{#if n.parents.length}<small class="from">↳ {n.parents.join(', ')}</small>{/if}{n.paused?'等待停止':labels[n.phase]}<small>#{n.attempt}</small></span>
      </button>
     {/each}
    </div></div>
   </div>
   <div class="map-mini" aria-label="任务图缩略导航" style:aspect-ratio={view.width+'/'+view.height}>
    {#each view.points as pos}
     <button title={'定位 '+pos.n.task} aria-label={'定位 '+pos.n.requestId} aria-pressed={pos.n===node}
       style:top={pos.y/view.height*100+'%'} style:left={pos.x/view.width*100+'%'} style:width={200/view.width*100+'%'} style:height={97/view.height*100+'%'}
       onclick={()=>{select(pos.n.requestId);void center(pos.n.requestId);}}></button>
    {/each}
   </div>
  </div>
  <div class="graph-info">
   {#if !patch}
   {#if history}
    <div class="graph-line"><strong>意图与回执</strong><button onclick={clearProof}>返回</button></div>
    <select aria-label="历史版本" bind:value={version}>{#each board.history as h,i}<option value={i}>v{h.intent} · {h.reason} · {h.time.slice(11,19)} UTC</option>{/each}</select>
    {#each board.history[version]?.nodes??[] as old}
     <div class="draft"><strong>{old.requestId} · {labels[old.phase]}</strong><p>{old.task}</p>
      <button disabled={pending} onclick={()=>act('restore',{id:old.requestId,version})}>以此任务重跑下游</button>
      {#if old.runId&&old.role==='writer'}<button disabled={pending} onclick={()=>review(old)}>历史差异</button>{/if}</div>
    {/each}
   {:else if node}
    <div class="graph-line"><strong>{roles[node.role]} · {labels[node.phase]}</strong></div>
    <p>{node.task}</p>
    {#if node.allowedPaths?.length}<p class="graph-path">{node.allowedPaths.join(' · ')}</p>{/if}
    {#if node.result}<pre class="graph-result">{node.result}</pre>{/if}
    <div class="graph-line">
     {#if ['running','queued'].includes(node.phase)}
      <button disabled={pending||node.paused} onclick={()=>act('pause',{id:node?.requestId})}>暂停</button>
     {:else if node.phase==='paused'||node.phase==='failed'}
      <button disabled={pending} onclick={()=>act(node?.phase==='paused'?'resume':'retry',{id:node?.requestId})}>{node.phase==='paused'?'重新派发':'局部重试'}</button>
     {/if}
     {#if node.phase!=='running'}
      <button disabled={pending} onclick={()=>{revision=node!.task;extending=false;changing=!changing;}}>修改方向</button>
      {#if node.phase==='succeeded'&&board.nodes.length<8}
       <button disabled={pending} onclick={()=>{revision='';extending=true;changing=true;}}>追加检查</button>
      {/if}
      {#if node.phase!=='cancelled'}<button disabled={pending} onclick={()=>act('cancel',{id:node?.requestId})}>撤销分支</button>{/if}
      {#if node.role==='writer'&&node.runId}<button class="graph-primary" disabled={pending} onclick={()=>review(node!)}>审查差异</button>{/if}
     {/if}
    </div>
    {#if changing}<textarea aria-label="修订目标" rows="4" bind:value={revision}></textarea>
     <button class="graph-primary" disabled={pending||!revision.trim()} onclick={()=>act(extending?'extend':'revise',{id:node?.requestId,task:revision})}>{extending?'追加只读节点':'作废下游并重跑'}</button>{/if}
    {#if node.phase==='interrupted'}<p class="graph-caution">上次运行的结果未知。请核对消耗和工作树差异，确认后再决定是否取消。</p>{/if}
    {#if node.phase==='running'||node.phase==='paused'}<p>暂停会请求停止当前派发。继续时再次预留额度，已写入的隔离文件会保留。</p>{/if}
   {/if}
   {/if}
   {#if patch}
    <div class="graph-line"><button onclick={clearProof}>← 返回节点</button><strong>隔离工作树</strong><small>{partial?'不完整差异':'差异指纹'} · {proof.slice(0,12)}</small></div>
    <div class="file-index" title="Alt + ↑ / ↓ 切换文件">
     {#each chunks as f,i}
      <button aria-pressed={file===i} onclick={()=>file=i}><span>{f.name}</span>
       <ins>+{comparisons[i].added}</ins> <del>−{comparisons[i].removed}</del></button>
     {/each}
    </div>
    <div class="graph-line"><select aria-label="逐文件差异" bind:value={file}>{#each chunks as f,i}<option value={i}>{f.name}</option>{/each}</select>
     <small class="file-count" title="Alt + 上下方向键切换文件">{file+1} / {chunks.length}</small>
     <button aria-pressed={!side} onclick={()=>side=false}>行内</button><button aria-pressed={side} onclick={()=>side=true}>分栏</button></div>
    {#key file}
    {#if side}
     <div class="graph-diff paired">{#each comparisons[file]?.out??[] as row}
      <code class:minus={!row.context&&!!row.before}>{row.before}</code><code class:plus={!row.context&&!!row.after}>{row.after}</code>
     {/each}</div>
    {:else}
     <pre class="graph-diff">{#each chunks[file]?.text.split('\n')??[] as line}<span class:plus={line.startsWith('+')} class:minus={line.startsWith('-')}>{line+'\n'}</span>{/each}</pre>
    {/if}{/key}
    {#if !history}<button class="graph-primary" disabled={pending||partial||node?.runId!==checked} onclick={handoff}>交给人工审查</button>
    <p>跳转至核验过的工作树，不会自动提交或合并。</p>{/if}
   {/if}
  </div>
 </div>
 {/if}
 {/if}
</section>
