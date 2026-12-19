<!-- The host owns delivery and withdrawal. Reconcile live invalidations against an authoritative read. -->
<script lang="ts">
  import {tick} from 'svelte';
  import {message,type Host,type QueueEntry,type Message} from './composer-host.ts';
  import {restoreChips} from './composer-media.ts';
  let {H,restore}:{H:Host;restore:(entry:QueueEntry)=>void}=$props();
  const labels={steer:'改为引导',recall:'移回编辑',remove:'删除',up:'上移',down:'下移'};
  type Action=keyof typeof labels;
  const commands=Object.keys(labels) as Action[];
  const returned=new Map<string,QueueEntry>(),pending=new Set<string>();
  let owner=$state<string|null>(null),locked=$state(false),occupied=$state(false),ready=$state(false);
  let scope=$state(''),hint=$state(''),notice=$state('');
  /** Status rows stay adjacent to the queue, outside the composition form. */
  export function statusRows(label:string,help:string,reason:string){scope=label;hint=help;notice=reason;}
  let entries=$state.raw<QueueEntry[]>([]),legacy=$state.raw<Message[]>([]);
  let recovering=$state.raw<QueueEntry|undefined>(),busy=$state(false);
  let controller:AbortController|undefined,scheduled=false,dirty=false,generation=0;
  let list:HTMLDivElement;
  let dragged=$state.raw<QueueEntry>(),target=$state.raw<QueueEntry>(),announcement=$state('');
  const dragType='application/x-workbench-queue';
  let movable=$derived(ready&&!busy&&!locked&&entries.length>1);
  /** Drive both old supplemental rows and the opt-in editable queue from the current host state. */
  export function sync(disabled:boolean,inUse:boolean,reset=false){
    locked=disabled;occupied=inUse;
    const enabled=H.state.settings?.features?.queueBar===true;
    const next=enabled?H.state.currentId:null;
    legacy=enabled?[]:(H.state.turns.find(t=>['running','awaiting-approval'].includes(t.status))?.messages||[])
      .filter(m=>['steer','followUp'].includes(m.kind));
    if(owner!==next||reset){
      endDrag();announcement='';
      generation++;controller?.abort();controller=undefined;ready=false;entries=[];owner=next;
      if(next)schedule();
    }
    busy=!!next&&pending.has(next);
    recovering=next?returned.get(next):undefined;
  }
  /** Batch stream events, deferring reads until the turn reducer has run. */
  function schedule(){
    if(!owner)return;
    // Acknowledgements can retire actions before the replacement snapshot reaches us.
    ready=false;dirty=true;endDrag();
    if(scheduled)return;
    scheduled=true;
    queueMicrotask(()=>{scheduled=false;if(owner&&!controller&&!pending.has(owner))void read(owner);});
  }
  /** A late read can never replace entries from a different draft. */
  async function read(id:string) {
    const active=controller=new AbortController();
    dirty=false;
    try{
      const response=await H.api.steerQueue(id,active.signal);
      if(active.signal.aborted||id!==owner||id!==H.state.currentId)return;
      if(!Array.isArray(response.entries))throw new Error('队列响应缺少条目');
      if(!dirty){
        // A keyed DOM move may blur a descendant even though it is still the same button.
        const focused=document.activeElement;
        const saved=returned.get(id);
        if(saved){
          const final=withdrawn(response.entries,saved);
          if(final){returned.set(id,final);recovering=final;}
        }
        entries=response.entries.filter(x=>x.conversationId===id&&['queued','requeued','delivered'].includes(x.status));
        ready=true;
        if(focused instanceof HTMLButtonElement&&list.contains(focused)){
          await tick();
          if(id===owner&&focused.isConnected&&document.activeElement===document.body) focused.focus({preventScroll:true});
        }
      }
      return dirty||active.signal.aborted?undefined:response.entries;
    }catch(error){
      if(!active.signal.aborted&&owner===id&&!dirty){ready=false;H.toast('无法读取队列：'+message(error),'error');}
    }finally{
      if(controller===active){controller=undefined;if(dirty)schedule();}
    }
  }
  /** Verify reconstructability before making a destructive withdrawal. */
  function issue(entry:QueueEntry){
    try{restoreChips(entry.attachments||[]);return '';}catch(error){return message(error);}
  }
  /** Another window may have changed the text before the host committed the withdrawal. */
  function withdrawn(snapshot:QueueEntry[]|undefined,entry:QueueEntry){
    return snapshot?.find(x=>x.id===entry.id&&x.conversationId===entry.conversationId&&x.status==='withdrawn');
  }
  /** An occupied draft includes whitespace, IME candidates and selections with no visible text. */
  function recover(){
    if(!owner||!ready||busy||!recovering||recovering.conversationId!==owner||occupied||locked||owner!==H.state.currentId)return;
    const problem=issue(recovering);
    if(problem){H.toast(problem,'warning');return;}
    restore(recovering);returned.delete(owner);recovering=undefined;
  }
  /** Revalidate actions at click time as well as when computing aria-disabled. */
  function disabled(entry:QueueEntry,action:Action,index:number){
    return !ready||busy||locked||index<0||action==='up'&&index===0||action==='down'&&index===entries.length-1||
      action==='recall'&&(occupied||!!recovering||!!issue(entry));
  }
  /** Keep the item and its ID local. Only transfer a marker, never a message or attachment. */
  function startDrag(event:DragEvent,entry:QueueEntry){
    const transfer=event.dataTransfer;
    if(!movable||!transfer||event.target instanceof Element&&event.target.closest('button')){
      event.preventDefault();return;
    }
    dragged=entry;
    transfer.effectAllowed='move';
    transfer.setData(dragType,'move');
  }
  /** Native drags preview an insertion edge. The host decides the final DOM order. */
  function over(event:DragEvent,entry:QueueEntry){
    if(!movable||!dragged||!event.dataTransfer?.types.includes(dragType))return;
    event.preventDefault();
    event.dataTransfer.dropEffect='move';
    target=entry===dragged?undefined:entry;
  }
  /** Cancel on navigation, invalidation, or a drop outside the queue. */
  function endDrag(){dragged=undefined;target=undefined;}
  /** Both drag and keyboard use the same scoped reorder operation. */
  function drop(event:DragEvent,entry:QueueEntry){
    if(!dragged||!event.dataTransfer?.types.includes(dragType))return;
    event.preventDefault();
    const source=dragged,from=entries.indexOf(source),to=entries.indexOf(entry);
    endDrag();
    if(movable&&from>=0&&to>=0&&from!==to)void run(source,from<to?'down':'up',to);
  }
  /** Retain the withdrawn item even if navigation or typing wins the race with the host. */
  async function run(entry:QueueEntry,action:Action,destination?:number){
    const id=owner,index=entries.indexOf(entry),revision=generation;
    if(!id||id!==H.state.currentId||pending.has(id)||disabled(entry,action,index))return;
    pending.add(id);busy=true;controller?.abort();controller=undefined;
    let recalled=false,moved=false;
    try{
      if(action==='steer'){
        const result=await H.api.editSteer(id,entry.id,{mode:'steer'});
        if(result.entry?.id!==entry.id||result.entry.mode!=='steer')throw new Error('宿主未确认引导方式已更新');
      }else if(action==='recall'||action==='remove'){
        if(!(await H.api.withdrawSteer(id,entry.id)).ok)throw new Error('队列条目已变化，无法撤回');
        recalled=action==='recall';
      }else{
        const ids=entries.map(x=>x.id),other=destination??index+(action==='up'?-1:1);
        ids.splice(index,1);ids.splice(other,0,entry.id);
        if(!(await H.api.reorderSteer(id,ids)).moved)throw new Error('队列顺序已变化，请重试');
        moved=true;
      }
    }catch(error){if(id===owner)H.toast(message(error),'error');}
    finally{
      let latest=revision===generation?await read(id):undefined;
      // Pending mutations own the refresh. An SSE event during it invalidates that snapshot.
      while(revision===generation&&id===H.state.currentId&&dirty) latest=await read(id);
      if(recalled){
        returned.set(id,withdrawn(latest,entry)??entry);
      }
      pending.delete(id);
      if(id===owner){
        busy=false;recovering=returned.get(id);
        if(moved&&ready&&revision===generation){
          const position=entries.findIndex(x=>x.id===entry.id);
          if(position>=0&&position!==index){
            announcement=(entries[position].text.trim().slice(0,80)||'仅附件')+' 已移至第 '+(position+1)+' 项，共 '+entries.length+' 项';
            list.querySelectorAll<HTMLElement>('[data-steer-id]')[position]?.scrollIntoView({block:'nearest',inline:'nearest'});
          }
        }
        if(recalled&&revision===generation)recover();
        if(revision!==generation||dirty)schedule();
      }
    }
  }
  /** Keep the delivery phase visible until the append is acknowledged. */
  function status(entry:QueueEntry) {
    const phase:Record<string,string>={tool_gap:'提交时工具正在运行',approval:'提交时正在等待审批',compaction:'提交时正在压缩上下文',retry_backoff:'提交时正在等待重试'};
    const label=entry.status==='delivered'?'已投递，仍可撤回':entry.status==='requeued'?'重新排队，等待下次投递':
      entry.mode==='followUp'?'等待本轮结束':'等待下一次引导边界';
    return [label,phase[entry.while||'']].filter(Boolean).join(' · ');
  }
  /** Subscribe once per mounted workbench and coalesce invalidations. */
  function watch(_element:HTMLElement){
    const listener=(event:Event)=>{
      const data=(event as CustomEvent).detail;
      if(owner&&((data?.type?.startsWith('steer_')&&data.conversationId===owner)||data?.turn?.conversationId===owner))schedule();
    };
    window.addEventListener('harness:event',listener);window.addEventListener('harness:stream-open',schedule);
    return {destroy(){controller?.abort();window.removeEventListener('harness:event',listener);window.removeEventListener('harness:stream-open',schedule);}};
  }
</script>

<div bind:this={list} use:watch id="send-queue" class="send-queue" role="list" hidden={!entries.length&&!legacy.length&&!recovering}
  aria-label={owner?'待处理的排队和引导消息':'本轮已发送的补充与排队消息'}>
  {#each legacy as m,i}
    <div class="send-queue-item" role="listitem" data-kind={m.kind}>
      <span class="send-queue-tag">{m.kind==='steer'?'引导':'排队'}</span>
      <span class="send-queue-text">{m.text?.replace(/\s+/g,' ').trim()}</span><span class="send-queue-pos">{i+1}</span>
    </div>
  {/each}
  {#each entries as entry,i (entry.id)}
    {@const text=entry.text.replace(/\s+/g,' ').trim()||'仅附件'}
    {@const warning=issue(entry)}
    <div class="send-queue-item" role="listitem" data-kind={entry.mode} data-steer-id={entry.id}
      draggable={movable} ondragstart={e=>startDrag(e,entry)} ondragend={endDrag}
      ondragover={e=>over(e,entry)} ondrop={e=>drop(e,entry)}
      style:box-shadow={target===entry&&dragged?'inset 0 '+(i<entries.indexOf(dragged)?'2px':'-2px')+' var(--brand-text)':undefined}>
      <span class="send-queue-tag" style:cursor={movable?'grab':undefined} title={movable?'拖动排序，也可使用上移和下移按钮':undefined}>{entry.mode==='steer'?'引导':'排队'}</span>
      <span class="send-queue-text" title={text}>{text}</span>
      <span class="send-queue-status">{status(entry)}</span>
      <div class="send-queue-actions">
        {#each commands as action}
          <button type="button" data-command={action} hidden={action==='steer'&&entry.mode==='steer'}
            aria-label={labels[action]+'：'+text.slice(0,80)} aria-disabled={disabled(entry,action,i)}
            title={action==='recall'?warning||(recovering?'请先处理已取回的草稿':occupied?'草稿已有内容，请清空后再移回编辑':''):undefined}
            aria-describedby={action==='recall'?'queue-note-'+i:undefined} onclick={()=>run(entry,action)}>{labels[action]}</button>
        {/each}
      </div>
      <span class="send-queue-note" id={'queue-note-'+i} hidden={!warning}>{warning}</span>
    </div>
  {/each}
  {#if recovering&&ready&&!busy}
    <div role="listitem" class="send-queue-recovery"><button type="button" aria-disabled={occupied||busy||locked} onclick={recover}>恢复已取回的草稿</button></div>
  {/if}
</div>
<div class="sr-only" role="status" aria-atomic="true">{announcement}</div>
<div id="turn-scope-status" role="status" hidden={!scope} title={hint}>{scope}</div>
<div id="read-only-notice" role="status" hidden={!notice}>{notice}</div>
