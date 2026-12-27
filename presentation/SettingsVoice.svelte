<script lang="ts">
  import {onMount} from 'svelte';
  import VoiceUsage from './VoiceUsage.svelte';
  import {voice,duration,type VoiceSettings,type VoiceView} from './voice.ts';
  let {dirty}:{dirty:(flag:boolean)=>void}=$props();
  const api=voice();
  let view=$state.raw<VoiceView>(),opts=$state<VoiceSettings>(),password=$state(''),note=$state(''),busy=$state(false),testing=$state('');
  const custom=$derived(opts?.protocol==='transcriptions');
  const pending=$derived(!!password||opts?.protocol!==view?.settings.protocol||opts?.endpoint!==view?.settings.endpoint||opts?.model!==view?.settings.model);
  function provider(value:string){
    if(!opts||!view)return;
    password='';note='';dirty(true);
    opts.protocol=value==='transcriptions'?'transcriptions':'dashscope';
    const restore=opts.protocol===view.settings.protocol;
    opts.endpoint=restore?view.settings.endpoint:value==='dashscope'?'wss://dashscope.aliyuncs.com/api-ws/v1/inference':'';
    opts.model=restore?view.model:value==='dashscope'?'paraformer-realtime-v2':'';
  }
  const flags=[
    ['disfluency_removal_enabled','服务端过滤语气词'],['punctuation_prediction_enabled','预测标点'],
    ['semantic_punctuation_enabled','语义断句'],['inverse_text_normalization_enabled','数字与单位规范化'],
    ['heartbeat','保持心跳'],['clean','本地去口水词与热词纠偏'],['polish','AI 深度润色 · 仅将听写部分发给当前模型，另计 Token'],
    ['autoSend','说完自动发送'],['hold','快捷键按住说话，松开结束']
  ] as const;
  async function request(action:string,mode=''){
    if(!api||busy)return;
    busy=true;note='';
    try{
      const arg=action==='save'?{mode,key:mode==='connect'?password.trim():undefined,settings:mode==='settings'||mode==='connect'?$state.snapshot(opts):{}}:{};
      password='';
      const result=await api.command(action,arg);
      if(result.error){note=result.error;return;}
      if(action==='probe'){testing=result.id;note='正在测试已保存的配置…';return;}
      if(action==='export'){note='已导出到 '+result.file;return;}
      view=result;opts={...result.settings};dirty(false);
      if(action==='save'){
        note=mode==='settings'?'语音偏好与额度已保存':'服务配置已更新，请核对下方额度和触顶停用设置';
        localStorage.setItem('vernier.voice.shortcut',JSON.stringify({key:opts.shortcut,hold:opts.hold}));
        window.dispatchEvent(new Event('vernier:voice-settings'));
      }
      if(action==='clear')note='记录已清空，原用量已计入偏移量';
    }catch{note='操作失败，请检查本地桌面服务';}
    finally{busy=false;}
  }
  onMount(()=>{
    const off=api?.listen(e=>{
      if(!testing||e.id!==testing||!['done','error'].includes(e.type))return;
      testing='';note=e.message||(custom?'地址响应正常。未上传录音，模型和权限需听写验证。':'已完成实时握手，未上传麦克风音频');
    });
    void request('view');
    return ()=>{off?.();if(testing)void api?.command('cancel',{id:testing});};
  });
</script>
<div class="set-head"><div><h2>语音输入与流量监控</h2><p class="set-desc">录音仅在主动听写时发送到你选择的语音服务。本机不保存录音。</p></div></div>
{#if !api}<p class="field-hint">请在 VERNIER 本机桌面中配置语音输入。</p>
{:else}
  <div class="voice-settings" aria-busy={busy} oninput={()=>dirty(true)}>
    {#if note}<div class="voice-feedback" role="status">{note}</div>{/if}
    {#if opts&&view}
    <section class="set-card">
      <h3>语音识别服务</h3>
      <div class="voice-fields">
        <label>接口协议<select class="input" aria-label="语音识别协议" value={opts.protocol}
          onchange={e=>provider(e.currentTarget.value)}>
          <option value="dashscope">百炼实时识别</option>
          <option value="transcriptions">自定义 · OpenAI 兼容转写</option>
        </select></label>
        <label>语音模型 ID<input class="input mono" aria-label="语音模型 ID" bind:value={opts.model} placeholder="填写服务商提供的模型 ID"/></label>
      </div>
      {#if custom}
        <label class="field">完整转写地址<input class="input mono" type="url" aria-label="完整转写地址" bind:value={opts.endpoint}
          oninput={()=>password=''} placeholder="https://服务商域名/v1/audio/transcriptions"/></label>
        <p class="field-hint">可接厂商、中转或本机服务。停止录音后以 WAV 文件提交，接口接收 file 和 model 字段。远程使用 HTTPS，本机可用 HTTP 并留空密钥。更换地址后请重新填写密钥。</p>
      {:else}
        <label class="field">实时服务地址<input class="input mono" type="url" bind:value={opts.endpoint} list="asr-regions" oninput={()=>password=''}/></label>
        <datalist id="asr-regions"><option value="wss://dashscope.aliyuncs.com/api-ws/v1/inference">北京</option><option value="wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference">新加坡</option></datalist>
        <p class="field-hint">模型须支持百炼实时语音识别协议。使用其他服务时，请切换上方接口协议。</p>
      {/if}
      <p class="field-hint">当前生效 · {view.model} · {view.source} · {view.mask}</p>
      <label class="field">新密钥<input type="password" class="input" bind:value={password} placeholder="仅在更换时输入" autocomplete="new-password" spellcheck="false"/></label>
      <div class="voice-actions">
        <button type="button" class="btn primary" disabled={busy||!!testing||!opts.model.trim()||!opts.endpoint.trim()} onclick={()=>request('save','connect')}>保存服务并加密密钥</button>
        {#if !custom}<button type="button" class="btn" disabled={busy||pending||!view.canImport} onclick={()=>request('save','import')}>导入环境变量</button>{/if}
        <button type="button" class="btn" disabled={busy||pending||!!testing||!view.fingerprint} onclick={()=>request('probe')}>{custom?'检查地址':'测试连通性'}</button>
        {#if view.source==='DPAPI'}<button type="button" class="btn" disabled={busy||pending} onclick={()=>{if(confirm('移除当前服务保存的密钥？'))void request('save','forget');}}>移除密钥</button>{/if}
      </div>
    </section>
    {#if pending}<p class="field-hint">先保存服务，再为此模型设置可用额度和单价。</p>{/if}
    <div inert={pending}>
      <section class="set-card">
        <h3>流量与计费时长</h3>
        <VoiceUsage {view}/>
        <p class="field-hint">按当前服务、密钥和模型独立统计。首次使用请设置可用秒数，或确认费率后关闭触顶停用。日期按北京时间当日结束计算。</p>
        <div class="voice-fields">
          <label>计费方案<select class="input" value={opts.monthly?'month':'fixed'} onchange={e=>{
            if(!opts)return;
            opts.monthly=e.currentTarget.value==='month';dirty(true)
          }}><option value="month">每月 1 日 · 北京时间</option><option value="fixed">固定额度或按量付费</option></select></label>
          <label>超额单价 · 元 / 秒<input class="input" type="number" min="0" step="0.00001" bind:value={opts.price}/></label>
          <label>免费上限 · 秒<input class="input" type="number" min="0" bind:value={opts.limit}/></label>
          <label>已用偏移 · 秒<input class="input" type="number" min="0" step="0.1" bind:value={opts.offset}/></label>
          <label>到期日<input class="input" type="date" bind:value={opts.expires}/></label>
          <label>首次预警 · %<input class="input" type="number" min="1" max="99" bind:value={opts.warn}/></label>
          <label>再次预警 · %<input class="input" type="number" min="2" max="100" bind:value={opts.critical}/></label>
        </div>
        {#if !custom}<button type="button" class="btn" onclick={()=>{if(opts){Object.assign(opts,{monthly:true,limit:36000,price:.00024,stop:true,expires:''});dirty(true)}}}>套用北京区每月 10 小时</button>{/if}
        <p class="field-hint">按量付费可将免费上限设为 0，确认单价后关闭触顶停用。校准量在新月份归零，估算不代表云端账单。</p>
        <div class="set-row"><span>达免费额度上限自动停用语音</span><input type="checkbox" class="switch" role="switch" aria-label="达免费额度上限自动停用语音" bind:checked={opts.stop}/></div>
        <button type="button" class="btn primary" disabled={busy} onclick={()=>request('save','settings')}>保存语音设置</button>
      </section>
      <section class="set-card">
        <h3>识别与输入</h3>
        <div class="voice-fields">
          {#if !custom}<label>百炼热词 ID<input class="input" bind:value={opts.vocabulary} placeholder="可选"/></label>{/if}
          <label>语音快捷键<input class="input" bind:value={opts.shortcut} placeholder="Alt+V"/></label>
        </div>
        {#each (custom?flags.slice(5):flags) as [key,label]}
          <div class="set-row"><span>{label}</span><input type="checkbox" class="switch" role="switch" aria-label={label} bind:checked={opts[key]}/></div>
        {/each}
        <label class="field">工程热词 · 每行一组误识与正确写法<textarea class="input mono" rows="7" bind:value={opts.dictionary} spellcheck="false"></textarea></label>
        <button type="button" class="btn primary" disabled={busy} onclick={()=>request('save','settings')}>保存识别偏好</button>
      </section>
      <section class="set-card">
        <div class="voice-line"><h3>最近 20 次</h3>
          <div class="voice-actions">
            <button type="button" class="btn" onclick={()=>request('export')}>导出 CSV</button>
            <button type="button" class="btn" onclick={()=>{if(confirm('清空此密钥的本机记录？已用额度将转入偏移量。'))void request('clear');}}>清空本地统计</button>
          </div>
        </div>
        {#each view.recent as row}
          <div class="voice-record">
            <span>{new Date(row.started).toLocaleString()} · {({ok:'成功',failed:'失败',cancelled:'已取消',timeout:'超时',interrupted:'中断'} as Record<string,string>)[row.state]}</span>
            <small>首字 {row.firstMs==null?'—':row.firstMs+' ms'} · {(row.bytes/1024).toFixed(1)} KB · 实发 {duration(row.clientSeconds)} · {row.official==null?'估算':'回执'} {duration(row.official??row.clientSeconds)}</small>
          </div>
        {:else}<p class="field-hint">还没有语音调用记录。</p>{/each}
      </section>
    </div>
    {/if}
  </div>
{/if}
