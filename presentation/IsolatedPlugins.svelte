<!-- The isolated library belongs to one Coding conversation for the entire lifetime of the modal. -->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { configuration, money, safeError, geometry, media, example, type Config, type Profile,
    type Snapshot, type Job, type Shot, type Base, type Artifact } from './library-model.ts';
  import { session, type Client, type Command } from './library-session.ts';
  type Mode='library'|'settings';
  let {api,conversationId,initialMode,close}:{api?:Client;conversationId:string;initialMode:Mode;close:()=>void}=$props();
  let dialog:HTMLDialogElement;
  let mode=$state<Mode>('library');
  let snapshot=$state.raw<Snapshot>();
  let searchJobs=$state(''),bucket=$state('all');
  const filters=[['all','全部'],['active','进行中'],['review','需处理'],['done','已完成']];
  function jobGroup(job:Job){
    if(job.state==='succeeded')return 'done';
    if(['running','cancelling'].includes(job.state))return 'active';
    return job.state==='cancelled'?'cancelled':'review';
  }
  const results=$derived((snapshot?.jobs??[]).filter(job=>
    (bucket==='all'||jobGroup(job)===bucket)&&[job.id,job.input?.scene,job.profile,job.plugin,states[job.state],...works(job).map(a=>a.format)]
      .join(' ').toLowerCase().includes(searchJobs.trim().toLowerCase())));

  let error=$state(''),notice=$state(''),busy=$state(false);
  let client=$state.raw<ReturnType<typeof session>>();
  let draft=$state<Config>(),revision=$state(0),removing=$state<Profile>();
  let latest=$derived(snapshot?.profiles.find(p=>p.id===draft?.id));
  let stale=$derived(!!draft&&revision>0&&latest?.revision!==revision);

  const states:Record<Job['state'],string>={
    awaiting_approval:'待审核',running:'执行中',cancelling:'取消中',cancelled:'已取消',succeeded:'已完成',
    failed:'失败',interrupted:'已中断',reconciliation_required:'待对账',reconciled:'已对账'
  };
  const phases:Record<string,string>={starting:'启动',shots:'生成镜头',composing:'合成',validating:'校验',verified:'校验通过',
    eval:'建模',inspect:'检查',export:'导出',lint:'几何检查',preview:'预览'};
  let enabled=$derived(snapshot?.profiles.filter(p=>p.enabled&&!p.deleted)??[]);
  let composing=$state(false),profileId=$state(''),scene=$state(''),baseRevision=$state(0),code=$state('');
  let selected=$derived(enabled.find(p=>p.id===profileId));
  let shots=$state<Shot[]>([]),base=$state.raw<Base>(),redoShotId=$state('');
  let duration=$derived(shots.reduce((sum,s)=>sum+(s.seconds||0),0));
  let decision=$state.raw<{job:Job;action:'approve'|'cancel'|'reconcile'}>();
  let password:HTMLInputElement|undefined;
  let body=$state.raw<HTMLDivElement>(undefined!);
  let request:{signature:string;id:string}|undefined;
  let preview=$state.raw<Artifact>(),url=$state(''),loading=$state(false);
  let canvas=$state.raw<HTMLCanvasElement>();
  let orbit=$state.raw<ReturnType<typeof import('./library-viewer.ts').viewer>>();
  let ticket=0;
  const downloads=new Map<string,ReturnType<typeof setTimeout>>();
  const types={png:'image/png',glb:'model/gltf-binary',mp4:'video/mp4',json:'application/json',zip:'application/zip',stl:'model/stl'};
  const names={png:'四视图',glb:'三维模型',mp4:'视频',json:'清单',zip:'压缩包',stl:'打印模型'};

  onMount(()=>{
    mode=initialMode;
    dialog.showModal();
    if(conversationId&&api?.isolated){
      client=session(conversationId,api,data=>{snapshot=data;},message=>{error=message;});
      void client.refresh();
    }
    return ()=>{
      clearDecision();client?.close();clearPreview();
      for(const [link,timer] of downloads) {clearTimeout(timer);URL.revokeObjectURL(link);}
      downloads.clear();
    };
  });

  /** User-initiated refresh clears old feedback, unlike background polling. */
  function refresh(){
    error=notice='';void client?.refresh();
  }
  /** Protect the displayed revision and block duplicate commands until the post-write read. */
  async function submit(action:Command,body:Record<string,unknown>,message:string) {
    if(!client||busy) return false;
    error=notice='';busy=true;
    try {
      const accepted=await client.write(action,body);
      if(accepted&&!error) notice=message;
      return accepted;
    } finally {busy=false;}
  }
  /** Keep routing local. Switching sections never starts a second subscription. */
  function navigate(next:Mode) {
    if(next!==mode) {clearDecision();clearPreview();mode=next;error=notice='';removing=undefined;body.scrollTop=0;}
  }
  /** Copies and new profiles always start disabled, with no attached credentials. */
  function edit(profile?:Profile,copy=false) {
    error=notice='';removing=undefined;
    revision=profile&&!copy?profile.revision:0;
    draft=profile?{...configuration(profile),...(copy?{id:'',enabled:false}:{})}:
      {id:'',plugin:'sculta',enabled:false,rate:0,limit:0};
  }
  /** Preserve the edited snapshot when a concurrent write invalidates the draft. */
  async function save(source:Config,base:number) {
    try {
      const config=configuration(source);
      if(await submit('configure',{config,revision:base},'已保存配置 '+config.id)) draft=undefined;
    }catch(cause){error=safeError(cause);}
  }
  /** Submit the revision seen at confirmation time, even when polling replaced the list. */
  async function remove(profile:Profile) {
    if(await submit('remove',{id:profile.id,revision:profile.revision},'已删除配置，历史任务和作品仍保留。')) removing=undefined;
  }

  /** New work and redo always begin with an editable proposal, never an immediate execution. */
  function compose(job?:Job,shotId?:string) {
    error=notice='';request=undefined;
    profileId=job?.profile??enabled[0]?.id??'';
    const original=job?.input;
    scene=original?.scene??job?.id??'';code='';
    baseRevision=job?(original?.baseRevision??0)+1:0;
    base=job&&original?.shots?{id:job.id,shots:original.shots}:undefined;
    redoShotId=shotId??'';
    shots=base?base.shots.map(s=>({...s})):[{id:'shot1',prompt:'',seconds:3}];
    composing=true;body.scrollTop=0;
  }
  /** Keep existing IDs stable even after deleting a shot from the middle. */
  function addShot(){
    let n=shots.length+1;
    while(shots.some(s=>s.id==='shot'+n)) n++;
    shots.push({id:'shot'+n,prompt:'',seconds:3});
  }
  /** Reuse the idempotency key on ambiguous network failures for an unchanged draft. */
  async function propose(){
    if(!selected||busy) return;
    try {
      const input=selected.plugin==='sculta'?geometry(scene,baseRevision,code):media(shots,base,redoShotId);
      const signature=JSON.stringify([selected.id,input]);
      if(request?.signature!==signature) request={signature,id:crypto.randomUUID()};
      const proposal={profile:selected.id,input,requestId:request.id};
      if(await submit('propose',{proposal},'任务已提交，审核通过后才会执行。')){
        composing=false;request=undefined;body.scrollTop=0;
      }
    } catch(cause){error=safeError(cause);}
  }
  /** Erase the field on every removal, including invalidation during a background poll. */
  function transientKey(node:HTMLInputElement) {
    password=node;
    return {destroy(){
      node.value='';
      if(password===node) password=undefined;
    }};
  }
  /** Never bind the password to a reactive value, store or configuration. */
  function clearDecision(){
    if(password) password.value='';
    decision=undefined;
  }
  /** Freeze the review content and compare it with fresh state after each poll. */
  function review(job:Job,action:'approve'|'cancel'|'reconcile'){
    error=notice='';decision={job,action};body.scrollTop=0;
  }
  /** Only authorize the exact saved task and quote; a receipt check cannot dispatch work. */
  async function confirmDecision(){
    if(!decision||busy||!snapshot) return;
    const {job,action}=decision;
    const {id,revision}=job;
    const live=snapshot.jobs.find(j=>j.id===id);
    const remote=job.plugin==='orchestral'&&action!=='cancel';
    const key=remote?password?.value.trim():undefined;
    if(password) password.value='';
    if(!live||live.revision!==revision||live.state!==job.state||live.cost!==job.cost||
      (action!=='cancel'&&!enabled.some(p=>p.id===job.profile&&p.revision===job.profileRevision))||
      (remote&&snapshot.offline)){
      error='任务、配置或连接状态已变化，请返回列表重新核对。';return;
    }
    if(remote&&(!key||key.length>4096)){error='请填写本次操作的临时密钥。';return;}
    const params={id,revision,...(action==='approve'?{amount:job.cost}:{}),...(key?{key}:{})};
    const message=action==='reconcile'?'已查询账单，未重新提交。':action==='cancel'?'取消请求已提交，请核对最终状态。':'已批准本次任务。';
    if(await submit(action,params,message)) clearDecision();
  }

  /** Only the intersection of the finished job and published manifest is addressable. */
  function works(job:Job) {
    return job.state==='succeeded'?snapshot?.artifacts.filter(a=>a.jobId===job.id&&a.plugin===job.plugin&&
      job.artifacts.includes(a.id)&&Object.hasOwn(types,a.format))??[]:[];
  }
  /** Invalidate file promises first so late results cannot reactivate a closed preview. */
  function clearPreview(){
    ticket++;loading=false;
    orbit?.destroy();orbit=undefined;
    if(url) URL.revokeObjectURL(url);
    url='';preview=undefined;
  }
  /** Delay URL retirement until the browser has consumed the authorized blob. */
  async function download(file:Artifact,blob:Blob){
    const bridge=(window as Window & {harnessDesktop?:{saveArtifact?:(name:string,bytes:ArrayBuffer)=>Promise<boolean>}}).harnessDesktop;
    if(bridge?.saveArtifact){
      await bridge.saveArtifact('trutina-'+file.id.replace(/[^\w-]/g,'_')+'.'+file.format,await blob.arrayBuffer());
      return;
    }
    const link=URL.createObjectURL(blob),anchor=document.createElement('a');
    downloads.set(link,setTimeout(()=>{URL.revokeObjectURL(link);downloads.delete(link);},1000));
    anchor.href=link;anchor.download='trutina-'+file.id.replace(/[^\w-]/g,'_')+'.'+file.format;
    anchor.click();
  }
  /** A missing or lost WebGL context must not prevent access to the CPU-rendered views. */
  function fallback(){
    clearPreview();error='无法显示此 3D 模型，请查看四视图或下载 GLB。';
  }
  /** Resolve one file on an explicit gesture, never from an arbitrary path or external URL. */
  async function read(file:Artifact,saveOnly=false){
    if(!api||loading) return;
    clearPreview();error=notice='';loading=true;
    const token=ticket;
    try {
      const blob=await api.libraryFile(conversationId,file.id);
      if(token!==ticket) return;
      const job=snapshot?.jobs.find(j=>j.id===file.jobId);
      if(!job||!works(job).some(a=>a.id===file.id&&a.sha256===file.sha256)||
        blob.size!==file.bytes||blob.size<=0||blob.size>64*1024*1024||blob.type.split(';')[0]!==types[file.format]) throw Error();
      if(saveOnly){await download(file,blob);return;}
      preview=file;body.scrollTop=0;
      if(file.format==='glb'){
        const [{viewer},data]=await Promise.all([import('./library-viewer.ts'),blob.arrayBuffer(),tick()]);
        if(token!==ticket) return;
        if(!canvas) throw Error();
        orbit=viewer(canvas,data,fallback);
      } else if(file.format==='png'||file.format==='mp4'){
        url=URL.createObjectURL(blob);
      }
    } catch(cause) {
      if(token!==ticket) return;
      if(file.format==='glb'&&!saveOnly) fallback();
      else {clearPreview();error=safeError(cause);}
    } finally {if(token===ticket) loading=false;}
  }
</script>

<dialog bind:this={dialog} class="ip-library" aria-labelledby="ip-title" onclose={close}>
  <header>
    <h2 id="ip-title">{mode==='library'?'产物库':'插件与作品'}</h2>
    {#if snapshot}<span class="ip-tag">{snapshot.offline?'离线模式':'本地工作台'}</span>{/if}
    <div class="ip-actions">
      {#if client}<button onclick={refresh} disabled={busy}>刷新</button>{/if}
      <button onclick={()=>dialog.close()}>关闭</button>
    </div>
  </header>
  {#if !conversationId}
    <p class="ip-empty">请先打开一个编程会话，再查看该项目的插件和作品。</p>
  {:else if !api?.isolated}
    <p class="ip-empty">当前服务暂不支持独立插件。</p>
  {:else}
    <nav aria-label="插件工作区">
      <button aria-pressed={mode==='library'} onclick={()=>navigate('library')} disabled={busy}>作品库</button>
      <button aria-pressed={mode==='settings'} onclick={()=>navigate('settings')} disabled={busy}>插件设置</button>
    </nav>
    {#if error}<p class="ip-error" role="alert">{error}</p>{:else if notice}<p class="ip-notice" role="status">{notice}</p>{/if}
    <div class="ip-body" bind:this={body}>
      {#if !snapshot}
        {#if !error}<p role="status">正在读取当前会话…</p>{/if}
      {:else if mode==='settings'}
        <div class="ip-line">
          <h3>项目配置</h3>
          <button class="ip-primary" onclick={()=>edit()} disabled={busy||!!draft}>新建配置</button>
        </div>
        <p>Sculta 在本机执行 Pipe。Orchestral 使用指定视频服务，须逐单审核。新配置默认禁用。</p>
        {#if draft}
          <form class="ip-card" onsubmit={event=>{event.preventDefault();if(draft&&!stale) void save(draft,revision);}} autocomplete="off">
            <fieldset disabled={busy}>
              <legend>{revision?'编辑配置 · 修订 '+revision:'新建配置'}</legend>
              <div class="ip-pair">
                <label>配置 ID<input name="profileId" bind:value={draft.id} required maxlength="96" disabled={!!revision} placeholder="字母、数字、短横线或下划线" /></label>
                <label>插件<select data-native name="plugin" bind:value={draft.plugin} disabled={!!revision}>
                  <option value="sculta">Sculta · 本地建模</option><option value="orchestral">Orchestral · 视频</option>
                </select></label>
              </div>
              {#if draft.plugin==='orchestral'}
                <label>HTTPS 服务地址<input name="endpoint" bind:value={draft.endpoint} type="url" required spellcheck="false" /></label>
                <label>视频模型 ID<input name="modelId" bind:value={draft.modelId} required maxlength="200" spellcheck="false" /></label>
                <div class="ip-pair">
                  <label>每秒单价（微美元）<input name="rate" type="number" min="0" step="1" required bind:value={draft.rate} /></label>
                  <label>项目预算（微美元）<input name="limit" type="number" min="0" step="1" required bind:value={draft.limit} /></label>
                </div>
                <p>1 美元等于 1,000,000 微美元。此处不填写密钥。</p>
              {/if}
              <label class="ip-check"><input type="checkbox" bind:checked={draft.enabled} />启用此配置</label>
              {#if stale}
                <p role="alert">修订冲突。{latest?'当前修订为 '+latest.revision+'，重新载入会放弃本地更改。':'配置已删除。'}</p>
                {#if latest}<button type="button" onclick={()=>edit(latest)}>载入最新修订</button>{/if}
              {/if}
              <div class="ip-line">
                <button type="button" onclick={()=>{draft=undefined;error='';}}>放弃编辑</button>
                <button class="ip-primary" type="submit" disabled={stale}>保存配置</button>
              </div>
            </fieldset>
          </form>
        {/if}
        {#each snapshot.profiles as profile (profile.id)}
          <article class="ip-card">
            <div class="ip-line">
              <h4>{profile.id}</h4>
              <span class="ip-tag" class:ip-on={profile.enabled}>{profile.enabled?'已启用':'已禁用'}</span>
            </div>
            <p>{profile.plugin==='sculta'?'Sculta · 本地建模':'Orchestral · 视频'} · 修订 {profile.revision}</p>
            {#if profile.plugin==='orchestral'}
              <p>{profile.modelId} · {profile.endpoint}</p>
              <p>每秒 {money(profile.rate)} · 项目预算 {money(profile.limit)}</p>
            {/if}
            {#if removing?.id===profile.id}
              <p>确认删除配置 {profile.id}？历史作品和账单会保留。</p>
              <div class="ip-line">
                <button disabled={busy} onclick={()=>{removing=undefined;}}>保留配置</button>
                <button class="ip-danger" disabled={busy} onclick={()=>removing&&remove(removing)}>确认删除</button>
              </div>
            {:else}
              <fieldset class="ip-actions" disabled={busy||!!draft}>
                <button onclick={()=>edit(profile)}>编辑</button>
                <button onclick={()=>edit(profile,true)}>复制</button>
                <button onclick={()=>save({...profile,enabled:!profile.enabled},profile.revision)}>{profile.enabled?'禁用':'启用'}</button>
                <button class="ip-danger" onclick={()=>{removing=profile;}}>删除</button>
              </fieldset>
            {/if}
          </article>
        {:else}
          <div class="ip-start"><section><strong>Sculta</strong><span>本地建模</span>
            <p>连接 Pipe 后在本机生成模型，核对四视图与任务记录。</p></section>
            <section><strong>Orchestral</strong><span>视频制作</span>
            <p>先审阅分镜和预估费用，再决定是否生成。合成在本地完成。</p></section></div>
          <p class="ip-empty">还没有配置。可先新建一个 Sculta 配置，在本地试做模型。</p>
        {/each}
      {:else if preview}
        <div class="ip-line">
          <h3>{names[preview.format]} · {preview.format.toUpperCase()}</h3>
          <button onclick={clearPreview}>关闭预览</button>
        </div>
        <div class="ip-stage">
          {#if preview.format==='glb'}
            <canvas bind:this={canvas} aria-label="本地 3D 模型">请使用下方控制或查看四视图。</canvas>
          {:else if preview.format==='png'&&url}
            <img src={url} alt="Sculta 模型四视图" onerror={()=>{clearPreview();error='图片预览失败，请下载查看。';}} />
          {:else if preview.format==='mp4'&&url}
            <video src={url} controls muted playsinline preload="metadata"
              onerror={()=>{clearPreview();error='视频预览失败，请下载查看。';}}></video>
          {/if}
        </div>
        {#if orbit}
          <p>拖动模型旋转，滚动鼠标滚轮缩放。也可使用下方按钮。</p>
          <div class="ip-actions">
            <button onclick={()=>orbit?.move(-.25,0)}>左转</button>
            <button onclick={()=>orbit?.move(.25,0)}>右转</button>
            <button onclick={()=>orbit?.move(0,-.25)}>上转</button>
            <button onclick={()=>orbit?.move(0,.25)}>下转</button>
            <button onclick={()=>orbit?.move(0,0,1.2)}>放大</button>
            <button onclick={()=>orbit?.move(0,0,1/1.2)}>缩小</button>
            <button onclick={()=>orbit?.reset()}>复位</button>
          </div>
        {/if}
        <p>任务 {preview.jobId} · {preview.bytes.toLocaleString()} 字节</p>
        <p>SHA-256 · {preview.sha256}</p>
      {:else if composing}
        <form class="ip-card" autocomplete="off" onsubmit={event=>{event.preventDefault();void propose();}}>
          <fieldset disabled={busy}>
            <legend>{base?'重做镜头 '+redoShotId:'新建任务'}</legend>
            <label>已启用的配置
              <select data-native name="profile" bind:value={profileId} disabled={!!base}>
                {#each enabled as profile (profile.id)}
                  <option value={profile.id}>{profile.id} · {profile.plugin==='sculta'?'Sculta':'Orchestral'} · 修订 {profile.revision}</option>
                {/each}
              </select>
            </label>
            {#if !selected}
              <p role="alert">配置不可用，请返回列表后重新选择。</p>
            {:else if selected.plugin==='sculta'}
              <div class="ip-pair">
                <label>场景 ID<input name="scene" required maxlength="96" bind:value={scene} placeholder="例如 flange" /></label>
                <label>基础修订<input name="baseRevision" required min="0" step="1" type="number" bind:value={baseRevision} /></label>
              </div>
              <div class="ip-line">
                <p>新场景从修订 0 开始。后续脚本会追加到已有场景。</p>
                <button type="button" onclick={()=>{code=example;if(!scene) scene='flange';}}>填入示例</button>
              </div>
              <label>Sculta Pipe · 毫米
                <textarea class="ip-code" name="code" bind:value={code} required rows="7" spellcheck="false" placeholder={example}></textarea>
              </label>
              <p>本地运行。生成四视图 PNG 和 GLB，无需联网或密钥。</p>
            {:else}
              <p>{selected.modelId} · 每秒 {money(selected.rate)} · {duration} / 24 秒</p>
              {#if base}
                <label>重做镜头
                  <select data-native name="redoShotId" bind:value={redoShotId} onchange={()=>{
                    if(base) shots=base.shots.map(s=>({...s}));
                  }}>
                    {#each base.shots as target}
                      <option value={target.id}>{target.id} · {target.seconds} 秒</option>
                    {/each}
                  </select>
                </label>
                <p>仅重做所选镜头。切换镜头会丢弃当前修改。其余内容按原顺序复用，原任务 {base.id}</p>
              {/if}
              {#each shots as shot,i}
                {#if !base||shot.id===redoShotId}
                  <div class="ip-shot">
                    <div class="ip-pair">
                      <label>镜头 ID<input name="shotId" required disabled={!!base} bind:value={shot.id} maxlength="96" /></label>
                      <label>时长（秒）<input required name="seconds" type="number" min="1" max="8" step="1" bind:value={shot.seconds} /></label>
                    </div>
                    <label>镜头描述<textarea required name="prompt" rows="3" bind:value={shot.prompt}></textarea></label>
                    {#if !base&&shots.length>1}
                      <button type="button" onclick={()=>shots.splice(i,1)}>移除镜头</button>
                    {/if}
                  </div>
                {:else}
                  <p>复用 {shot.id} · {shot.seconds} 秒 · {shot.prompt}</p>
                {/if}
              {/each}
              {#if !base}<button type="button" disabled={shots.length>=12} onclick={addShot}>添加镜头</button>{/if}
              <p>最多 12 个镜头，每个 1 至 8 秒。提交仅创建本地提案，审核时确认金额和外发内容。</p>
            {/if}
            <div class="ip-line ip-footer">
              <button type="button" onclick={()=>{composing=false;error='';}}>返回列表</button>
              <button type="submit" disabled={!selected} class="ip-primary">提交审核</button>
            </div>
          </fieldset>
        </form>
      {:else if decision}
        {@const job=decision.job}
        {@const action=decision.action}
        {@const profile=enabled.find(p=>p.id===job.profile&&p.revision===job.profileRevision)}
        {@const remote=job.plugin==='orchestral'&&action!=='cancel'}
        {@const changed=!snapshot.jobs.some(j=>j.id===job.id&&j.revision===job.revision&&j.state===job.state&&j.cost===job.cost)}
        <article class="ip-card">
          <h3>{action==='cancel'?'确认取消任务':action==='reconcile'?'查询供应商账单':'审核本次执行'}</h3>
          <p>{job.profile} · 配置修订 {job.profileRevision} · 任务 {job.id} · 修订 {job.revision}</p>
          {#if action==='cancel'}
            <p>{job.state==='running'?'已发出的请求可能仍会计费，最终状态以服务回执为准。':'此提案尚未执行。'}</p>
          {:else if remote}
            <p>服务地址 {profile?.endpoint} · 模型 {profile?.modelId}</p>
            <strong>本次费用上限 {money(job.cost)}</strong>
            {#if action==='reconcile'}
              <p>只查询这笔任务的账单，不会重新生成。未取得有效回执前继续保留预算。</p>
            {:else}
              <p>以下待生成的镜头描述和时长将发送给指定服务。批准后可能计费，仍须宿主授权。</p>
              {#each job.input?.shots??[] as shot}
                <div class="ip-shot">
                  <strong>{job.input?.redoShotId&&job.input.redoShotId!==shot.id?'复用':'生成'} · {shot.id} · {shot.seconds} 秒</strong>
                  <pre>{shot.prompt}</pre>
                </div>
              {/each}
            {/if}
          {:else}
            <p>仅本地执行 · 场景 {job.input?.scene??job.id} · 基础修订 {job.input?.baseRevision??0} · {money(job.cost)}</p>
            <pre>{job.input?.code}</pre>
          {/if}
          {#if changed||(!profile&&action!=='cancel')}
            <p role="alert">任务或配置已更新，请返回列表重新核对。</p>
          {:else if remote&&snapshot.offline}
            <p role="alert">离线模式下无法连接视频服务。</p>
          {:else if remote}
            <label>单次 BYOK 密钥
              <input type="password" use:transientKey autocomplete="off" maxlength="4096" spellcheck="false" disabled={busy} />
            </label>
            <p>仅本次使用，提交或退出审核时清空。</p>
          {/if}
          <div class="ip-line ip-footer">
            <button disabled={busy} onclick={()=>{clearDecision();error='';}}>返回列表</button>
            <button class={action==='cancel'?'ip-danger':'ip-primary'}
              disabled={busy||changed||(!profile&&action!=='cancel')||(remote&&snapshot.offline)} onclick={confirmDecision}>
              {action==='cancel'?'确认取消':action==='reconcile'?'仅查询账单':remote?'确认授权并执行':'批准本地执行'}
            </button>
          </div>
        </article>
      {:else}
        <p class="ip-intro">按任务查找本会话生成的三维模型、四视图与视频。审核后执行，完成后可预览或下载。</p>
        <div class="ip-line">
          <h3>当前会话 · {snapshot.jobs.length} 个任务 · {snapshot.artifacts.length} 件作品</h3>
          {#if enabled.length}
            <button class="ip-primary" disabled={busy} onclick={()=>compose()}>新建任务</button>
          {:else}
            <button class="ip-primary" onclick={()=>navigate('settings')}>配置插件</button>
          {/if}
        </div>
        {#if snapshot.offline}<p>当前离线，Sculta 可在本地运行。视频生成和对账暂停。</p>{/if}
        {#if !enabled.length}<p>请先在插件设置中启用配置。已有作品仍可查看。</p>{/if}
        {#if loading}<p role="status">正在读取本地作品…</p>{/if}
        {#if snapshot.jobs.length}
          <div class="ip-find">
            <div class="ip-actions">{#each filters as choice}
              <button aria-pressed={bucket===choice[0]} onclick={()=>bucket=choice[0]}>{choice[1]} <small>{snapshot.jobs.filter(j=>choice[0]==='all'||jobGroup(j)===choice[0]).length}</small></button>
            {/each}</div>
            <input type="search" aria-label="查找产物" placeholder="任务名、插件或格式" bind:value={searchJobs}/>
          </div>
        {/if}
        <div class="ip-deck">
        {#each results as job (job.id)}
          {@const active=job.state==='running'||job.state==='cancelling'}
          {@const profile=enabled.find(p=>p.id===job.profile&&p.revision===job.profileRevision)}
          {@const canReview=['awaiting_approval','failed','interrupted'].includes(job.state)}
          {@const remote=job.plugin==='orchestral'}
          <article class="ip-card">
            <div class="ip-line">
              <h4>{remote?'Orchestral':'Sculta'} · {job.input?.scene??job.profile}</h4>
              <span class="ip-tag" class:ip-on={job.state==='succeeded'}>{states[job.state]}</span>
            </div>
            <p>{job.profile} · 修订 {job.profileRevision} · {new Date(job.created).toLocaleString()} · 尝试 {job.attempt} 次</p>
            <p>{remote?(job.spent==null?'费用上限 '+money(job.cost):'已结算 '+money(job.spent)):
              '本地建模 · 基础修订 '+(job.input?.baseRevision??0)}</p>
            {#if active}
              <p>{phases[job.phase]??job.phase} {job.total?job.completed+' / '+job.total:''}</p>
              {#if job.total}<progress aria-label="当前阶段进度" value={job.completed} max={job.total}></progress>
              {:else}<progress aria-label="等待进度"></progress>{/if}
              {#if job.state==='cancelling'}<p>已请求取消，正在等待最终结果。</p>{/if}
            {/if}
            <details>
              <summary>任务详情</summary>
              <p>任务 {job.id} · 修订 {job.revision}</p>
              {#if remote}
                {#each job.input?.shots??[] as shot}
                  <p>{shot.id} · {shot.seconds} 秒 · {shot.prompt}</p>
                {/each}
              {:else}
                <pre>{job.input?.code}</pre>
              {/if}
            </details>
            {#each works(job) as file (file.id)}
              <div class="ip-line ip-work">
                <div>
                  <strong>{names[file.format]} · {file.format.toUpperCase()}</strong>
                  <p>{file.bytes.toLocaleString()} 字节 · SHA-256 {file.sha256.slice(0,12)}…</p>
                </div>
                <div class="ip-actions">
                  {#if ['glb','png','mp4'].includes(file.format)}
                    <button disabled={loading} onclick={()=>read(file)}>
                      {file.format==='glb'?'3D 预览':file.format==='png'?'查看四视图':'播放视频'}
                    </button>
                  {/if}
                  <button disabled={loading} onclick={()=>read(file,true)}>下载 {file.format.toUpperCase()}</button>
                </div>
              </div>
            {/each}
            {#if (canReview||job.state==='reconciliation_required')&&!profile}
              <p>原配置已禁用或修订已变更，请重新核对配置。</p>
            {/if}
            <div class="ip-actions">
              {#if canReview}
                <button class="ip-primary" disabled={busy||!profile||(remote&&snapshot.offline)||!job.input}
                  onclick={()=>review(job,'approve')}>{job.state==='awaiting_approval'?'查看审核':'审核重试'}</button>
              {/if}
              {#if job.state==='running'||job.state==='awaiting_approval'}
                <button disabled={busy} onclick={()=>review(job,'cancel')}>取消任务</button>
              {:else if job.state==='reconciliation_required'}
                <button disabled={busy||!profile||snapshot.offline} onclick={()=>review(job,'reconcile')}>对账</button>
              {:else if job.state==='succeeded'&&profile}
                {#if remote&&job.input?.shots?.length}
                  <button disabled={busy} onclick={()=>compose(job,job.input?.shots?.[0].id)}>重做镜头</button>
                {:else if !remote}
                  <button disabled={busy} onclick={()=>compose(job)}>继续建模</button>
                {/if}
              {/if}
            </div>
          </article>
        {:else}
          {#if snapshot.jobs.length}
            <div class="ip-empty">没有符合筛选条件的产物。<button onclick={()=>{bucket='all';searchJobs='';}}>清除筛选</button></div>
          {:else}
            <div class="ip-empty ip-start">
              <strong>此会话还没有任务</strong>
              <p>提交提案后，可在这里审核、跟踪进度和查看作品。</p>
              <div><span>01　选择插件</span><span>02　审核任务</span><span>03　预览与下载</span></div>
            </div>
          {/if}
        {/each}
        </div>
      {/if}
    </div>
  {/if}
</dialog>
