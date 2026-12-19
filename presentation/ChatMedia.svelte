<!-- User attachment lightbox, authenticated video previews, and explicit QA review actions. -->
<script lang="ts">
  import {onDestroy,untrack} from 'svelte';
  import {message,type Context,type Host,type Media,type Lesson} from './chat-host.ts';
  import type {Attachment,Card} from './chat-model.ts';
  import ChatIcon from './ChatIcon.svelte';
  import ChatMarkdown from './ChatMarkdown.svelte';
  let {H,ctx,b,attachments=[]}:{H:Host;ctx:Context;b?:Card<'video_preview'>;attachments?:Attachment[]}=$props();
  const owner=untrack(()=>ctx.conversationId??H.state.currentId);
  const labels={approved:'已确认',revise:'已提修改意见',cancelled:'已取消',pending:'等待你的决定'};
  const blobs=new Map<string,Promise<string>>();
  const urls=new Set<string>();
  let disposed=false;
  /** Keep object URLs local to this view. Late file responses cannot outlive the view. */
  function url(blob:Blob){
    if(disposed) return '';
    const src=URL.createObjectURL(blob);
    urls.add(src);return src;
  }
  onDestroy(()=>{disposed=true;for(const src of urls) URL.revokeObjectURL(src);});
  /** Decode local thumbnails only. The lightbox never receives the original video bytes. */
  function image(a:{dataBase64:string;mime:string}){
    try{return url(new Blob([Uint8Array.from(atob(a.dataBase64),c=>c.charCodeAt(0))],{type:a.mime}));}
    catch{return '';}
  }
  /** Deduplicate only within one authorized card. */
  function videoBlob(path:string){
    if(!blobs.has(path)) blobs.set(path,H.api.videoFile(path).then(url).catch(()=>''));
    return blobs.get(path)!;
  }
  let media=$derived.by(()=>{
    const rows:Media[]=[];
    attachments.forEach((a,i)=>{
      if(a.kind==='image'&&a.dataBase64) rows.push({i,name:a.name,kind:a.kind,src:image(a),caption:a.width?a.width+'×'+a.height:''});
      if(a.kind==='video'){
        const frames=(a.frames??[]).map(f=>({src:image(f),atSec:f.atSec}));
        rows.push({i,name:a.name,kind:a.kind,src:null,poster:frames[0]?.src,frames,caption:H.attach.formatDuration(a.durationSec)+' · '+a.path});
      }
    });
    return rows;
  });
  let final=$derived(b?.stage==='final'),decision=$derived(b?.decision),pending=$derived(decision==='pending');
  let note=$state(''),savedNote=$derived(b?.note),style=$derived(b?.recommendedStyle||b?.styles?.[0]?.id||'');
  let area=$state<HTMLTextAreaElement>(),busy=$state(false);
  let proposals=$state<Lesson[]>([]),lessonError=$state(''),submitting=$state('');
  let revision=0;
  let thumbs=$derived.by(()=>{
    const rows:{path:string;label:string}[]=[];
    for(const s of b?.styles??[]) if(s.frame) rows.push({path:s.frame,label:s.id+' · '+s.label+(s.id===b?.recommendedStyle?'（推荐）':'')});
    for(const path of b?.frames??[]) if(!rows.some(r=>r.path===path)) rows.push({path,label:H.fmt.base(path)});
    if(b?.contactSheet) rows.push({path:b.contactSheet,label:'联系表'});
    return rows;
  });
  /** Preserve the host currency and distinguish estimates from actual costs. */
  function metadata(video:Card<'video_preview'>){
    const money=(n:number)=>(n??0)+' '+(video.currency||'');
    const spend=video.spent==null?'实际费用待核对':'已花费 '+money(video.spent);
    return [video.durationSec?'时长 '+video.durationSec+' 秒':'',final?spend:'预估 '+money(video.costEstimate)+' · 预算上限 '+money(video.budgetCap),
      video.style?'风格 '+video.style:'',video.dir].filter(Boolean).join(' · ');
  }
  /** Never submit a revision without an operator note. */
  async function decide(action:string){
    if(!b||busy||!pending||owner!==H.state.currentId) return;
    const text=note.trim();
    if(action==='revise'&&!text){area?.focus();H.toast('先写下修改意见','error');return;}
    busy=true;
    try{
      const body:Record<string,string>={conversationId:owner,slug:b.slug,stage:b.stage,decision:action};
      if(text) body.note=text;
      if((b.styles?.length??0)>1) body.style=style;
      const result=await H.api.videoDecision(body);
      if(b.slug===body.slug&&b.stage===body.stage){
        decision=b.decision=result.decision||b.decision;
        savedNote=b.note=text;
      }
    }catch(e){H.toast(message(e),'error');}finally{busy=false;}
  }
  /** Fetch QA proposals on disclosure, never as a side effect of opening history. */
  async function lessons(){
    if(!b||owner!==H.state.currentId) return;
    const request=++revision;
    lessonError='';
    try{
      const next=await H.api.videoLessons({conversationId:owner,slug:b.slug});
      if(request===revision) proposals=next;
    }catch(e){if(request===revision) lessonError=message(e);}
  }
  /** Only a recorded acceptance can write a lesson to memory. */
  async function review(item:Lesson,action:string){
    if(!b||submitting||owner!==H.state.currentId) return;
    submitting=item.id;
    try{
      const result=await H.api.videoLessons({conversationId:owner,slug:b.slug,id:item.id,decision:action});
      item.status=result.status;
    }catch(e){H.toast(message(e),'error');await lessons();}finally{submitting='';}
  }
</script>
{#if !b}
  <div class="bubble-atts">
    {#each attachments as a,i}
      {#if a.kind==='file'}<span class="att-chip" title={a.path}><ChatIcon {H} name="file"/><span>{H.fmt.base(a.path)}</span></span>
      {:else}
        {@const index=media.findIndex(m=>m.i===i)}
        {@const src=media[index]?.src||media[index]?.poster}
        <button type="button" class="att-chip image" class:att-chip-video={a.kind==='video'} title={a.name+(a.path?'\n'+a.path:'')}
          onclick={()=>{if(index>=0&&(src||a.kind==='video')) H.lightbox(media,index);}}>
          {#if src}<img {src} alt={a.name}/>{:else}<ChatIcon {H} name={a.kind==='video'?'play':'image'}/>{/if}
          <span>{a.name}{a.kind==='video'?' · '+H.attach.formatDuration(a.durationSec):''}</span>
        </button>
      {/if}
    {/each}
  </div>
{:else if decision}
  <div class="blk video-card" class:pending data-block-id={b.id}>
    <div class="card-head"><ChatIcon {H} name={final?'check-circle':'image'}/><span class="card-title">{final?'成片验收 · ':'视频预览 · '}{b.title||b.slug}</span><span class="pill">{labels[decision]}</span></div>
    <div class="vp-meta">{metadata(b)}</div>
    {#if b.video}
      <div class="vp-player">
        {#await videoBlob(b.video) then src}
          {#if src}
            <!-- svelte-ignore a11y_media_has_caption (the supplied local review asset has no separate caption track) -->
            <video class="vp-video" controls playsinline preload="metadata" {src}></video>
          {:else}<span class="vp-missing">无法加载：{H.fmt.base(b.video)}</span>{/if}
        {/await}
        <div class="vp-caption">{final?'':'动画小样 · '}{H.fmt.base(b.video)}</div>
      </div>
    {/if}
    {#if thumbs.length}
      <div class="vp-thumbs">
        {#each thumbs as thumb}
          <figure class="vp-figure">
            {#await videoBlob(thumb.path) then src}
              {#if src}<a href={src} target="_blank" rel="noopener noreferrer"><img class="vp-thumb" {src} alt={thumb.label} title={thumb.path}/></a>
              {:else}<span class="vp-missing">无法加载：{thumb.label}</span>{/if}
            {/await}
            <figcaption>{thumb.label}</figcaption>
          </figure>
        {/each}
      </div>
    {/if}
    {#if b.summary}<details class="vp-summary" open={pending&&!final}><summary>{final?'质检报告':'预览说明（镜头表和预算）'}</summary><ChatMarkdown {H} text={b.summary}/></details>{/if}
    {#if final}
      <details class="vp-summary" ontoggle={e=>{if(e.currentTarget.open) void lessons();}}>
        <summary>审核 QA 经验建议</summary>
        {#if lessonError}{lessonError}
        {:else}
          {#each proposals as item (item.id)}
            <p>{item.text}</p><div class="approval-actions">
              {#if item.status==='approved'||item.status==='rejected'}{item.status==='approved'?'已同意':'已拒绝'}
              {:else}
                <button type="button" class="btn sm" disabled={!!submitting} onclick={()=>review(item,'approve')}>同意写入长期记忆</button>
                {#if item.status!=='approving'}<button type="button" class="btn sm" disabled={!!submitting} onclick={()=>review(item,'reject')}>拒绝</button>{/if}
              {/if}
            </div>
          {:else}当前没有建议{/each}
        {/if}
      </details>
    {/if}
    {#if pending}
      <textarea class="vp-note" rows="2" bind:this={area} bind:value={note} placeholder={final?'哪里要改？':'修改意见，例如“换成 B 风格，第二个镜头再快一点”'}></textarea>
      <div class="approval-actions">
        {#if b.styles&&b.styles.length>1}<select class="vp-style" title="选择风格" bind:value={style}>{#each b.styles as s}<option value={s.id}>风格 {s.id}</option>{/each}</select>{/if}
        <button class="btn sm primary" type="button" disabled={busy} onclick={()=>decide('approve')}>{final?'验收通过':'确认制作'}</button>
        <button class="btn sm" type="button" disabled={busy} onclick={()=>decide('revise')}>修改意见</button>
        {#if !final}<button class="btn sm danger" type="button" disabled={busy} onclick={()=>decide('cancel')}>取消</button>{/if}
      </div>
    {:else}<div class={'approval-result dec-'+(decision==='approved'?'allow':'deny')}>{labels[decision]}{savedNote?'：'+savedNote:''}</div>{/if}
  </div>
{/if}
