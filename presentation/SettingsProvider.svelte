<!-- Edit one isolated provider draft, keeping paid diagnostics behind a separate confirmation. -->
<script lang="ts">
  import {onMount,untrack} from 'svelte';
  import type {Page} from './settings-host.ts';
  import {message} from './settings-state.ts';
  import {formats,numeric,capabilities,providerDraft,providerPayload,mergeRows,
    type Provider,type Template,type Preview,type Check,type Diagnostic,type ModelRow,type MetaKey,type ConnectionError} from './settings-provider.ts';
  let {H,flash,dirty,templates,source,copy=false,done,cancel}:Pick<Page,'H'|'flash'|'dirty'>&{
    templates:Template[];source?:Provider;copy?:boolean;done:(providers:Provider[])=>void;cancel:()=>void
  }=$props();
  let data=$state(untrack(()=>providerDraft(source,copy)));
  let nameInput:HTMLInputElement;
  let template=$derived(templates.find(t=>t.id===data.template));
  let preview=$state.raw<Preview>(),previewError=$state(''),request=$state(''),check=$state.raw<Check>(),diagnosis=$state.raw<Diagnostic>();
  let query=$state(''),manual=$state(''),alias=$state(''),notice=$state(''),loading=$state(false),saving=$state(false);
  let error=$state(''),lastOk=$state(false),untested=$state('');
  let shown=$derived(data.models.filter(r=>(r.id+' '+(r.label||'')).toLowerCase().includes(query.trim().toLowerCase())));
  const flavors:Record<string,string>={openai:'OpenAI 兼容',anthropic:'Anthropic',gemini:'Gemini（OpenAI 兼容入口）',ollama:'Ollama（OpenAI 兼容入口）'};
  const meta={auto:'自动',user:'手动',unknown:'未知'};
  const marks={pass:'✓',fail:'✗','not-run':'○'};
  const headerName=/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
  const offModes=[['','跟随模型'],['off','发送 off'],['none','发送 none'],['disabled','发送 thinking.disabled'],['omit','省略字段'],['unsupported','始终开启']];
  let timer=0,seq=0,modelSeq=0;
  /** Invalidate pending responses immediately when the address or format changes. */
  async function normalize(delay=0){
    const mine=++seq,raw=data.baseUrl.trim(),api=data.api;
    clearTimeout(timer);preview=undefined;previewError='';
    if(!raw)return;
    if(delay){timer=window.setTimeout(()=>void normalize(),delay);return;}
    try{const result=await H.api.normalizeProvider(raw,api);if(mine===seq)preview=result;}
    catch(e){if(mine===seq)previewError=message(e);}
  }
  // Authorization is scoped to this account, protocol and endpoint, including credential headers.
  function clearAuto(){
    for(const row of data.models)delete row.autoBilling;
  }
  /** Changing a connection cannot carry consent for native video to a new endpoint. */
  function address(value:string,delay=0){
    clearAuto();
    data.baseUrl=value;data.nativeVideo=false;lastOk=false;dirty(true);void normalize(delay);
  }
  /** Preserve explicitly named gateways and manual choices when selecting a template. */
  function choose(id:string){
    data.template=id;
    const item=templates.find(t=>t.id===id);
    if(item?.api)data.api=item.api;
    if(item&&(!data.name.trim()||templates.some(t=>t.name===data.name.trim())))data.name=item.name;
    if(!data.models.length&&item?.suggestedModels)data.models=item.suggestedModels.map(m=>({id:m.id,selected:true,sources:{}}));
    address(item?.baseUrl??data.baseUrl);
  }
  /** Preview each selected API format, turning off incompatible video support. */
  function format(api:string){
    clearAuto();
    data.api=api;if(api!=='openai-completions')data.nativeVideo=false;lastOk=false;dirty(true);void normalize();
  }
  /** A manual add resolves metadata locally. Only an explicit list refresh requests discovery. */
  async function discovery(fetch:boolean){
    const mine=++modelSeq;
    loading=true;notice=fetch?'正在获取模型列表…':'';
    try{
      const result=await H.api.providerModels(providerPayload(data,false,true),fetch);
      if(mine!==modelSeq)return;
      data.models=mergeRows(data.models,result.models);
      if(fetch)notice=result.error?'获取失败：'+result.error.title+'。'+(result.error.hint||'')+'可以手动添加模型。':
        '获取到 '+result.fetched+' 个模型。勾选要在模型选择器里出现的模型。';
    }catch(e){if(mine===modelSeq)notice=message(e);}finally{if(mine===modelSeq)loading=false;}
  }
  /** Confirm every billable run against the specific selected model before making any request. */
  async function connect(paid=false){
    if(request)return;
    const selected=data.models.find(row=>row.selected)??data.models[0];
    if(paid){
      if(!selected){error='先在第 3 步选一个模型，再做完整诊断';return;}
      if(!await H.confirm({title:'完整诊断',body:'会用模型“'+selected.id+'”实际发送 3 次很短的对话请求（首条消息、工具调用、工具结果回传），可能产生少量费用。',ok:'开始诊断'}))return;
    }
    request=paid?'正在诊断…':'正在测试…';error='';check=undefined;diagnosis=undefined;
    try{
      if(paid){
        diagnosis=await H.api.diagnoseProvider(providerPayload(data,false),selected.id);
        if(diagnosis.ok)lastOk=true;
      }else{
        check=await H.api.checkProvider(providerPayload(data,false));lastOk=check.ok;
        if(check.models?.length&&!data.models.some(row=>!row.manual&&!row.selected))await discovery(true);
      }
    }catch(e){error=message(e);}finally{request='';}
  }
  /** Deduplicate by exact model ID while allowing a user label to be changed. */
  function add(){
    const id=manual.trim();if(!id||loading)return;
    const row=data.models.find(m=>m.id===id);
    if(row){row.selected=true;if(alias.trim())row.label=alias.trim();}
    else data.models.push({id,label:alias.trim()||undefined,manual:true,selected:true,sources:{}});
    manual='';alias='';dirty(true);void discovery(false);
  }
  /** Search limits bulk selection to matches, including rows beyond the render cap. */
  function bulk(value:boolean){for(const row of shown){row.selected=value;if(!value)delete row.autoBilling;}dirty(true);}
  /** Mark accepted edits as manual. Blank numeric values restore automatic metadata. */
  function numberValue(row:ModelRow,key:'contextWindow'|'maxOutputTokens',input:HTMLInputElement){
    if(!input.value){delete row[key];delete row.sources[key];}
    else if(input.reportValidity()){row[key]=input.valueAsNumber;row.sources[key]='user';}
    else input.value=String(row[key]??'');
  }
  /** Show the source of capability and context metadata without implying unknown support. */
  function origin(row:ModelRow,key:MetaKey){return row.sources[key]??(row[key]===undefined?'unknown':'auto');}
  /** Keep credentials inside the provider API call, with no persistent client-side draft. */
  async function persist(){
    if(saving)return;
    const payload=providerPayload(data);
    if(!payload.name||!payload.baseUrl){H.toast('请填写名称和接口地址','warning');return;}
    if(!payload.models.length){H.toast('至少选择一个模型','warning');return;}
    if(data.headers.some(h=>h.key.trim()&&!headerName.test(h.key.trim()))){H.toast('请检查请求头名称','warning');return;}
    untested=lastOk?'':'尚未测试成功';saving=true;
    try{
      const result=await H.api.saveProvider(payload);
      dirty(false);flash('已保存');done(result.providers??[]);
      try{const fresh=await H.api.refreshModels();H.state.models=fresh.models||H.state.models;H.composer.sync();}catch{ /* SSE will refresh the confirmed catalog. */ }
    }catch(e){H.toast(message(e),'error');}finally{saving=false;}
  }
  onMount(()=>{
    nameInput.focus();void normalize();
    if(data.id&&data.models.length)void discovery(false);
    return ()=>{clearTimeout(timer);seq++;modelSeq++;};
  });
</script>
{#snippet problem(failure:ConnectionError)}
  <div class="conn-error"><strong>{failure.title}</strong>{#if failure.hint}<div class="field-hint">{failure.hint}</div>{/if}
    {#if failure.detail}<div class="muted mono conn-detail">{failure.detail}</div>{/if}</div>
{/snippet}
<div class="provider-form" aria-busy={saving} inert={saving} oninput={()=>dirty(true)}>
  <h4>{data.id?'编辑服务商':copy?'复制服务商（请重新填写地址、密钥与请求头）':'添加服务商'}</h4>
  <div class="form-step"><div class="step-title">1 选择服务商</div>
    <div class="tpl-grid" role="group" aria-label="服务商模板">
      {#each [{id:'custom',name:'自定义',baseUrl:''},...templates.filter(t=>t.id!=='custom')] as t}
        <button class="tpl" type="button" class:on={t.id===data.template} aria-pressed={t.id===data.template} title={t.baseUrl||'自己填写地址'} onclick={()=>choose(t.id)}>{t.name}</button>
      {/each}
    </div>
  </div>
  <div class="form-step"><div class="step-title">2 连接</div>
    <div class="grid2">
      <div class="field"><label for="provider-name" class="field-label">名称</label><input id="provider-name" bind:this={nameInput} class="input provider-name" placeholder="例如：公司网关" bind:value={data.name}/></div>
      <div class="field"><label for="provider-key" class="field-label">API Key</label><input id="provider-key" type="password" class="input mono provider-key" autocomplete="off"
        placeholder={template?.requiresKey===false?'本地服务通常不需要':data.id?'保持打码值则沿用原密钥':'输入密钥'} oninput={clearAuto} bind:value={data.apiKey}/>
        <div class="field-hint">只保存在本机，界面只显示打码值。</div></div>
    </div>
    <div class="field"><label for="provider-url" class="field-label">接口地址</label><div class="base-field">
      <input id="provider-url" class="input mono provider-base" placeholder="https://api.example.com/v1" value={data.baseUrl} oninput={e=>address(e.currentTarget.value,200)}/>
      <div class="url-preview" aria-live="polite">
        {#if !data.baseUrl.trim()}<span class="muted">填写地址后这里会显示实际请求的网址</span>
        {:else if previewError||preview?.error}<span class="field-error">{previewError||preview?.error}</span>
        {:else if preview}
          <div class="url-line"><span class="url-tag">对话</span><code>POST {preview.chatUrl}</code></div>
          <div class="url-line"><span class="url-tag">模型列表</span><code>GET {preview.modelsUrl}</code></div>
          <div class="url-flavor muted">按 {flavors[preview.flavor]||preview.flavor} 格式请求{preview.base!==data.baseUrl.trim()?'，保存为 '+preview.base:''}</div>
          {#each preview.notes??[] as note}<div class="url-note">{note}</div>{/each}
          {#if !preview.hasVersion&&data.api!=='anthropic-messages'}<div class="url-note warn">地址里没有版本路径（如 /v1）。多数 OpenAI 兼容服务需要 /v1，测试连接时会自动尝试。</div>{/if}
          {#if preview.suggestedApi}<div class="url-note warn">这个地址看起来是 {formats.find(f=>f[0]===preview?.suggestedApi)?.[1]||preview.suggestedApi} 格式。
            <button class="link-btn" type="button" onclick={()=>preview?.suggestedApi&&format(preview.suggestedApi)}>切换</button></div>{/if}
        {/if}
      </div>
    </div><div class="field-hint">可以直接粘贴完整地址，例如 …/v1/chat/completions，会自动去掉多余部分。</div></div>
    <div class="field"><span class="field-label">接口格式</span>
      <div class="api-choices" role="radiogroup" aria-label="接口格式">
        {#each formats as [key,label,hint]}<button type="button" role="radio" class="api-choice" class:on={key===data.api} aria-checked={key===data.api} onclick={()=>format(key)}><strong>{label}</strong><span>{hint}</span></button>{/each}
      </div></div>
    <label><input type="checkbox" bind:checked={data.nativeVideo} disabled={data.api!=='openai-completions'}/> 此端点支持通过 video_url 发送原 MP4（仅视频模型）</label>
    <details class="provider-advanced"><summary>高级：额外请求头</summary>
      <div class="header-rows">{#each data.headers as row,index (row)}
        {@const invalid=!!row.key.trim()&&!headerName.test(row.key.trim())}
        <div class="header-row"><input class="input mono header-key" class:invalid aria-invalid={invalid} placeholder="Header-Name" aria-label="请求头名称" oninput={clearAuto} bind:value={row.key}/>
          <input class="input mono header-value" placeholder="值" aria-label="请求头值" oninput={clearAuto} bind:value={row.value}/>
          <button class="chip-x" type="button" aria-label="删除这个请求头" title="删除" onclick={()=>{clearAuto();data.headers.splice(index,1);dirty(true);}}>×</button>
        </div>
      {/each}</div><button type="button" class="btn sm" onclick={()=>data.headers.push({key:'',value:''})}>添加请求头</button>
    </details>
    <div class="row"><button type="button" class="btn" disabled={!!request} onclick={()=>connect()}>测试连接</button>
      <button type="button" class="btn" disabled={!!request} onclick={()=>connect(true)}>完整诊断（会产生少量计费）</button>
      <span class="field-hint">不需要先保存。测试连接只读模型列表，完整诊断会实际发对话。</span></div>
    <div class="provider-result conn-result" role="status">
      {#if request}<span class="muted">{request}</span>{:else if error}<div class="field-error">{error}</div>
      {:else if check}
        <div class={(check.ok?'ok-text':'field-error')+' conn-summary'}>{check.ok?'✓ ':'✗ '}{check.summary}{check.ok&&check.latencyMs!=null?'（'+check.latencyMs+' ms）':''}</div>
        {#each check.steps as step}<div class="conn-step" class:ok={step.ok} class:bad={!step.ok}>
          <span class="mono">{step.name==='models'?'GET ':'POST '}{step.url}</span><span class="muted"> · {step.status??'—'} · {step.ms} ms{step.count!=null?' · '+step.count+' 个模型':''}</span>
          {#if step.error}{@render problem(step.error)}{/if}</div>{/each}
        {#if check.suggestion}<div class="url-note warn">建议改为 {check.suggestion.baseUrl}（{check.suggestion.reason}）
          <button type="button" class="link-btn" onclick={()=>check?.suggestion&&address(check.suggestion.baseUrl)}>使用这个地址</button></div>{/if}
      {:else if diagnosis}
        <div class={(diagnosis.ok?'ok-text':'field-error')+' conn-summary'}>{diagnosis.ok?'✓ ':'✗ '}{diagnosis.summary}</div>
        {#each diagnosis.stages as stage}
          <div class={'conn-step diag-stage '+stage.status}><strong>{marks[stage.status]} {stage.label}</strong>
            <span class="muted">{stage.status==='not-run'?' · 未执行 '+(stage.reason??''):' · '+(stage.ms??'—')+' ms · '+(stage.billable?'计费':'免费')}</span>
            {#if stage.detail}<div class="muted">{stage.detail}</div>{/if}
            {#each stage.http as req}<div class="mono conn-detail">{req.method} {req.url} → {req.status??(req.error||'无响应')} · {req.via}</div>{/each}
            {#if stage.error}{@render problem(stage.error)}{/if}
          </div>
        {/each}
      {/if}
    </div>
  </div>
  <div class="form-step"><div class="step-title">3 模型<span class="grow"></span>
    <button type="button" class="btn sm" disabled={loading} onclick={()=>discovery(true)}>获取模型列表</button></div>
    <p class="field-hint">勾选后可手动使用。选择 Auto 计费方式，即允许主任务、子代理和备用切换将对话与工具上下文发送到此服务。仅支持 HTTPS 或本机地址。请按实际套餐余量和费率设置，额度用尽时改回仅手动。</p>
    <div class="field-hint model-status" role="status">{notice}</div>
    <div class="model-picker">
      <div class="model-toolbar"><input class="input model-search" type="search" aria-label="搜索模型" placeholder="搜索模型" bind:value={query}/>
        <button type="button" class="btn sm" onclick={()=>bulk(true)}>全选</button><button type="button" class="btn sm" onclick={()=>bulk(false)}>全不选</button>
        <span class="muted">已选 {data.models.filter(row=>row.selected).length} / {data.models.length}</span></div>
      {#if shown.length}
        <div class="model-rows">{#each shown.slice(0,300) as row (row.id)}
          <div class="model-row" class:selected={row.selected}>
            <label class="model-row-head"><input type="checkbox" aria-label={'选择 '+row.id} onchange={(e)=>{if(!e.currentTarget.checked)delete row.autoBilling;}} bind:checked={row.selected}/><span class="mono model-id">{row.id}</span>
              {#if row.label&&row.label!==row.id}<span class="muted">{row.label}</span>{/if}
              {#if row.manual}<span class="tag">手动添加</span>{/if}{#if row.missing}<span class="tag warn">列表里已没有</span>{/if}
              <span class="muted model-ctx">{row.contextWindow?H.fmt.num(row.contextWindow)+' 上下文':'上下文未知（按 32K）'}</span>
            </label>
            {#if row.selected}
              <label class="field-hint">Auto 路由
                <select class="input" aria-label={'Auto 路由 '+row.id} value={row.autoBilling??''}
                  onchange={(e)=>{
                    const choice=e.currentTarget.value;
                    if(choice==='plan'||choice==='free'||choice==='metered')row.autoBilling=choice;
                    else delete row.autoBilling;
                    dirty(true);
                  }}>
                  <option value="">仅手动（默认）</option>
                  <option value="plan">套餐额度</option>
                  <option value="free">免费</option>
                  <option value="metered">按量付费</option>
                </select>
              </label>
              <div class="model-settings">
                {#each numeric as [key,label]}
                  {@const from=origin(row,key)}
                  <span class="set-label">{key==='contextWindow'?'上下文':label}</span>
                  <span class="num-cell"><input type="number" min="1" step="1" class={'input narrow num-'+key} value={row[key]??''} placeholder={key==='contextWindow'?'未知':'默认'}
                    aria-label={label+' '+row.id} onchange={e=>numberValue(row,key,e.currentTarget)}/>
                    <span class={'src-tag src-'+from} title={from==='auto'?'从服务商或 models.dev 自动识别':from==='user'?'你手动设置的值，刷新列表不会覆盖':'没有找到，按保守值处理'}>{meta[from]}</span></span>
                {/each}
                {#each capabilities as [key,label]}
                  <label class="cap-toggle" class:user={origin(row,key)==='user'} class:unknown={origin(row,key)==='unknown'} title={meta[origin(row,key)]}>
                    <input type="checkbox" aria-label={label+' '+row.id} checked={!!row[key]} onchange={e=>{row[key]=e.currentTarget.checked;row.sources[key]='user';}}/><span>{label}</span></label>
                {/each}
                {#if row.manual}<button type="button" class="link-btn" onclick={()=>{data.models=data.models.filter(m=>m.id!==row.id);dirty(true);}}>删除</button>{/if}
              </div>
              {#if row.reasoning}<details><summary>思考协议</summary>
                <label>可选档位 <input type="text" value={row.reasoningText??row.reasoningSubset?.join(', ')??''} placeholder="high, max" oninput={e=>{
                  row.reasoningText=e.currentTarget.value;
                  const levels=e.currentTarget.value.toLowerCase().split(/[,，\s]+/).filter(Boolean);
                  row.reasoningSubset=levels.length?[...new Set(levels)]:undefined;}}/></label>
                <label>关闭方式 <select value={row.reasoningOffMode??''} onchange={e=>row.reasoningOffMode=e.currentTarget.value||undefined}>
                  {#each offModes as [mode,text]}<option value={mode}>{text}</option>{/each}</select></label>
              </details>{/if}
            {/if}
          </div>
        {/each}</div>
      {:else}<p class="muted">{data.models.length?'没有匹配的模型':'还没有模型。点“获取模型列表”，或在下面手动添加。'}</p>{/if}
      {#if shown.length>300}<p class="muted">只显示前 300 个，用搜索缩小范围（共 {shown.length} 个）</p>{/if}
    </div>
    <div class="row manual-add">
      <input class="input mono" placeholder="模型 ID（如火山方舟接入点 ep-…）" aria-label="手动添加的模型 ID" bind:value={manual}
        onkeydown={e=>{if(e.key==='Enter'&&!e.isComposing&&e.keyCode!==229){e.preventDefault();add();}}}/>
      <input class="input" aria-label="显示名" placeholder="显示名（可选）" bind:value={alias}/>
      <button type="button" class="btn sm" onclick={add} disabled={loading}>添加</button></div>
    <p class="field-hint">自动值来自服务商或 models.dev 目录。手动值在刷新时保留，未知上下文按 32K 保守估算。</p>
  </div>
  <div class="set-row"><span class="set-row-label">启用</span><input type="checkbox" class="switch" role="switch" aria-label="启用" bind:checked={data.enabled}/></div>
  <div class="row"><button type="button" class="btn primary" disabled={saving||loading} onclick={persist}>保存</button>
    <button type="button" class="btn" onclick={cancel}>取消</button><span class="muted">{untested}</span></div>
</div>
