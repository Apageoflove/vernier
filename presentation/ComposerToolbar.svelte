<!-- Single-row toolbar. Secondary actions render in More when the measured width is insufficient. -->
<script lang="ts">
  import UsagePanel from './UsagePanel.svelte';
  import VoiceUsage from './VoiceUsage.svelte';
  import {voice,type VoiceView} from './voice.ts';
  import {tick} from 'svelte';
  import {fitActions} from './layout.ts';
  import {modelId,message,type Host,type Delivery} from './composer-host.ts';
  import {ladderFor,type Model} from './composer-media.ts';
  type Dialog='clarify'|'draft'|'optimize'|'note'|'guidance';
  type Props={trigger:(text:string)=>void;botMode:boolean;phase:string;toggleVoice:()=>void;H:Host;epoch:number;locked:boolean;pending:boolean;running:boolean;disabled:boolean;sendTitle:string;noteOwners:Set<string>;
    scope:string;reason:string;delivery:Delivery;undo:string;chooseScope:(value:string)=>void;chooseDelivery:(value:Delivery)=>void;
    permissionBusy:(v:boolean)=>void;show:(mode:Dialog)=>void;revert:()=>void;project:()=>void;focus:()=>void;files:(files:File[])=>void};
  let {H,trigger,botMode,phase,toggleVoice,epoch,locked,pending,running,disabled,sendTitle,scope,reason,delivery,undo,chooseScope,chooseDelivery,
    permissionBusy,show,revert,project,focus,files,noteOwners}:Props=$props();
  const modes=[
    {value:'ask',title:'手动确认',icon:'shield-ask',hint:'改文件前询问。白名单内的安全命令可以直接运行。'},
    {value:'auto-edit',title:'自动编辑',icon:'shield-edit',hint:'常规项目内编辑直接执行，项目外写入和白名单外命令要确认。'},
    {value:'full',title:'减少确认',icon:'shield-alert',hint:'项目内常规操作直接执行。跨目录写入、删除、外发和失败后重试需核对。'},
    {value:'all',title:'全部权限',icon:'unlock',hint:'Windows 隔离不可用时，主会话的前台解释器命令逐次确认。受保护路径、不可逆操作和宿主强制审批依然有效。'}
  ];
  const names:Record<string,string>={balanced:'均衡',fast:'快速',deep:'深入',off:'不思考',minimal:'极低',low:'低',medium:'中',high:'高',xhigh:'极高',max:'最大',ultra:'超强'};
  const details=$derived.by(()=>{
    void epoch;
    const conv=H.current?.(),opts=conv||H.state.draft,settings=H.state.settings;
    const auto=!!opts.autoRoute&&opts.autoRoute!=='manual';
    const id=auto?H.state.turns.at(-1)?.modelId:modelId(H),models=[...H.state.models],model=models.find(m=>m.id===id),ladder=auto?['fast','balanced','deep']:ladderFor(model);
    const selected=auto?opts.autoRoute!:[opts.thinking||settings?.thinking||'medium',model?.reasoningSpec?.defaultLevel,ladder.find(n=>n!=='off')].find(n=>n&&ladder.includes(n))||ladder[0];
    const mode=modes.find(m=>m.value===(opts.permission||settings?.permission||'auto-edit'))||modes[1];
    const disabled=!auto&&(!model||model.reasoning===false||(!model.reasoning&&!model.reasoningSpec?.supported?.length&&!model.supportedReasoningLevels?.length)||ladder.every(n=>n==='off'));
    const hint=auto?'Auto 偏好，实际档位按本轮模型能力选择':disabled?'当前模型不支持思考':!ladder.includes('off')?'当前模型要求开启思考':
      model?.reasoningSpec?.source==='absent'?'服务未声明具体档位，按兼容模式请求':model?.reasoningSpec?.source==='custom'?'使用自定义思考档位':model?.reasoningSpec?.supported?.length||model?.supportedReasoningLevels?.length?'使用模型上报的思考档位':'模型未上报档位，使用通用档位';
    const last=H.state.turns.at(-1),record=conv?.compaction,policy=conv?.compactionPolicy,config=settings?.compaction;
    const valid=policy&&(!id||id===policy.modelId)&&policy.enabled===config?.enabled&&policy.percent===config?.thresholdPercent?policy:null;
    const sample=H.stats?.state?.id===conv?.id?H.stats?.state?.summary:undefined;
    const estimated=record?.status==='success'&&(last?.endedAt||'')<=record.at;
    const used=estimated?record?.estimatedTokensAfter:(!id||last?.modelId===id||!last)?
      last?.usage?.contextTokens??sample?.context?.usedTokens??undefined:undefined;
    const count=(n?:number)=>n==null?'未知':n.toLocaleString()+' tokens';
    const windowSize=model?.contextWindowKnown===false||model?.contextWindowSource==='default'?undefined:model?.contextWindow;
    const size=valid?.effectiveWindow??windowSize,ratio=size&&used!=null?Math.min(1,used/size):0;
    const stages:Record<string,string>={success:'成功',running:'进行中',failed:'失败',timeout:'超时',cancelled:'已取消',interrupted:'上次进程中断，结果未知'};
    const reasons:Record<string,string>={manual:'手动',threshold:'达到门槛',overflow:'上下文溢出'};
    const limits=['目录窗口 '+count(windowSize),'生效窗口 '+count(size),config?.enabled===false?'自动压缩已关闭':
      '自动压缩设置门槛 '+(config?.thresholdPercent!=null?config.thresholdPercent+'%':'未知')+'，生效 token 门槛 '+count(valid?.thresholdTokens),
      valid?.paused?'自动压缩已暂停，下次请求时重新启用。':''].filter(Boolean).join('\n');
    const status=['最近用量 '+count(estimated?undefined:used)+'，剩余 '+count(!estimated&&size&&used!=null?Math.max(0,size-used):undefined),
      record?'最近压缩：'+reasons[record.reason]+' · '+stages[record.status]+' · '+new Date(record.at).toLocaleString():'尚无压缩记录',
      record&&['failed','timeout'].includes(record.status)?'原文已保留，可以继续对话或手动重试。':'',
      record?'压缩前估算 '+count(record.tokensBefore)+'，压缩后估算 '+count(record.estimatedTokensAfter):'',
      '实际触发用量：'+(record?.reason==='manual'?'手动调用，自动触发用量未知':'未知')+'，记录以来尝试 '+(record?.attempts||0)+' 次，成功 '+(record?.successes||0)+' 次'].filter(Boolean).join('\n');
    return {conv,model,models,auto,explicit:opts.modelId||null,project:H.project?.(),mode,ladder,selected,disabled,hint,
      hide:disabled||ladder.length<2,modelName:auto?'Auto':models.length?id||'默认模型':'暂无可用模型',
      used,size,estimated,turnId:last?.id,ratio,status,limits,compactDisabled:!conv||record?.status==='running',
      warn:!!(valid?.enabled&&!valid.paused&&used!=null&&valid.thresholdTokens!=null&&used>valid.thresholdTokens),
      context:size&&used!=null?'上下文 '+(estimated?'约 ':'')+H.fmt.num(used)+' / '+H.fmt.num(size)+'（'+Math.round(100*ratio)+'%）':'上下文与压缩状态'};
  });
  let level=$derived(details.selected),levelIndex=$derived(Math.max(0,details.ladder.indexOf(level)));
  const levelTitle=$derived('思考强度：'+(names[level]||level)+' · '+details.hint);
  let bar:HTMLDivElement,tools:HTMLElement,permissions:HTMLElement,picker:HTMLElement,compact:HTMLElement,file:HTMLInputElement;
  let width=$state(1000),hit=$state(32),gap=$state(4),updating=$state(false),expanded=$state(false);
  let usageOpen=$state(false);
  let help=$state(''),helpTimer=0,compactTimer=0,suppress='';
  let modelsOpen=$state(false),search=$state(''),index=$state(0),vision=$state(false),release:(()=>void)|undefined;
  let popup=$state<HTMLDivElement>()!,query=$state<HTMLInputElement>()!;
  const byId=(id:string)=>document.getElementById(id)!;
  const choices=$derived.by(()=>{
    const q=search.trim().toLowerCase();
    const groups=new Map<string,Model[]>();
    for(const m of details.models){
      if(q&&![m.label,m.id,m.providerId].some(s=>s?.toLowerCase().includes(q)))continue;
      const key=(m.source==='custom'?'自定义 · ':'Magpie · ')+(m.providerId||'');
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key)!.push(m);
    }
    const rows:{group:string;m:Model|null;auto?:boolean}[]=[];
    if((!q||'auto 智能自动路由'.includes(q))&&details.models.some(m=>m.source==='magpie'))
      rows.push({group:'',m:null,auto:true});
    if(!q&&groups.size)rows.push({group:'',m:null});
    for(const [key,group] of groups)group.forEach((m,i)=>rows.push({group:i?'':key,m}));
    return rows;
  });
  // Presentation may activate after mount or return to classic without changing the conversation.
  let enhanced=$state(!!document.documentElement.dataset.presentation);
  const options=$derived([
    {id:'clarify',dom:'btn-prompt-clarify',icon:'message',title:'聊透需求'},
    {id:'draft',dom:'btn-prompt-draft',icon:'list',title:'整理任务描述'},
    {id:'undo',dom:'btn-undo-prompt-draft',icon:'undo',title:'撤销整理',hidden:undo!=='draft'},
    {id:'optimize',dom:'btn-prompt-optimize',icon:'sparkle',title:'优化草稿'},
    {id:'undoOptimize',dom:'btn-undo-prompt-optimize',icon:'undo',title:'撤销优化',hidden:undo!=='optimize'},
    {id:'model',dom:'chip-model',icon:'cpu',title:'切换模型：'+details.modelName+' (Ctrl+M)'},
    {id:'think',dom:'thinking-menu',icon:'reason',title:levelTitle},
  ]);
  const desktop=!!voice();
  let meter=$state<HTMLElement>()!,view=$state.raw<VoiceView>();
  let extras=$derived(enhanced&&width>=(desktop?680:590));
  let meterVisible=$derived(desktop&&width>=485);
  async function usage(){
    const result=await voice()?.command('view');
    if(!result||result.error){H.toast(result?.error||'请使用桌面版');return;}
    view=result;await tick();meter.showPopover?.();
    H.place(meter,byId(meterVisible?'voice-usage':'btn-composer-tools'),{side:'top',gap:8,align:'end'});
  }
  // The classic surface keeps the stop/send pair and inline slider, moving organizers first.
  const overflow=$derived(!enhanced
    ? options.filter(item=>item.id==='clarify'&&width<640||width<320||running&&width<584&&item.id!=='optimize')
        .filter(item=>item.id!=='model'&&item.id!=='think').map(item=>item.id)
    : fitActions(['attach','permission',...(extras?['mention','slash']:[]),...(desktop?['mic']:[]),...(meterVisible?['meter']:[]),...options.filter(x=>!x.hidden).map(x=>x.id),'more','context',
    ...(running?['deliver','stop']:['send'])].map(id=>({id,width:id==='deliver'?hit*2+gap:id==='model'?Math.min(168,Math.max(78,width*.25)):id==='think'?70:hit})),width-(width<400?0:18),gap).filter(id=>desktop&&width<285||id!=='model'&&id!=='think'));
  /** Only icon nodes come from the shared vector registry. */
  function glyph(node:HTMLElement,name:string){
    const draw=(value:string)=>node.replaceChildren(H.icon(value));
    draw(name);return {update:draw};
  }
  /** Measure the rendered hit box, including coarse-pointer style overrides. */
  function measure(el:HTMLElement){
    const observer=new ResizeObserver(()=>{
      if(!el.clientWidth)return;
      width=el.clientWidth;gap=parseFloat(getComputedStyle(el).columnGap)||4;
      hit=byId('chip-permission').getBoundingClientRect().width||32;
      for(const [panel,id] of [[tools,'btn-composer-tools'],[permissions,'chip-permission'],[picker,'thinking-menu'],[compact,'ctx-ring']] as const)
        if(typeof panel?.showPopover==='function'&&panel.matches(':popover-open'))position(panel,id);
    });
    const layout=new MutationObserver(()=>{if(el.isConnected)enhanced=!!el.ownerDocument.documentElement?.dataset.presentation;});
    layout.observe(document.documentElement,{attributes:true,attributeFilter:['data-presentation']});
    observer.observe(el);
    return {destroy(){observer.disconnect();layout.disconnect();}};
  }
  /** Overflow controls are anchored to the permanently visible More button. */
  function position(panel:HTMLElement,id:string){
    const anchor=byId(id);
    if(panel===compact)panel.style.setProperty('--usage-height',Math.max(160,anchor.getBoundingClientRect().top-16)+'px');
    H.place(panel,tools.contains(anchor)?byId('btn-composer-tools'):anchor,{side:'top',gap:8,align:panel===compact?'end':'start'});
  }
  /** Release the Escape layer before returning focus to the editing surface. */
  function closePicker(restore=true){
    if(!modelsOpen)return;
    modelsOpen=false;release?.();release=undefined;
    if(restore)focus();
  }
  /** Exposed to Ctrl+M and the attachment capability bar. */
  export async function openModelPicker(opts:{visionHint?:boolean}={}){
    if(locked)return;
    if(modelsOpen){closePicker();return;}
    tools.hidePopover?.();search='';vision=!!opts.visionHint;modelsOpen=true;
    index=Math.max(0,choices.findIndex(row=>row.auto?details.auto:!details.auto&&(row.m?.id||null)===details.explicit));
    release=H.pushLayer(()=>closePicker());
    await tick();if(!modelsOpen)return;
    position(popup,'chip-model');query.focus();
    popup.querySelector('.active')?.scrollIntoView?.({block:'nearest'});
  }
  /** Close transient controls when another workbench panel takes focus. */
  export function dismiss(){
    closePicker(false);
    for(const node of [tools,permissions,compact,picker])node?.hidePopover?.();
    clearTimeout(helpTimer);help='';
  }
  /** Defaults are an explicit null on the existing host patch API. */
  // Remember choices only within this conversation. Never transplant an unsupported
  // level, or a forced-off state, when switching providers.
  const choicesByModel=new Map<string,string>();
  function choiceKey(id:string){return JSON.stringify([H.current?.()?.id||'draft',id])}
  function selectModel(m:Model|null,auto=false){
    if(locked)return;
    closePicker();
    if(details.model&&!details.auto)choicesByModel.set(choiceKey(details.model.id),details.selected);
    const next=m??details.models.find(n=>n.id===H.state.settings?.defaultModelId);
    const ladder=ladderFor(next);
    const stored=next&&choicesByModel.get(choiceKey(next.id));
    const preferred=[stored,details.disabled?null:details.selected,next?.reasoningSpec?.defaultLevel,ladder.find(v=>v!=='off'),ladder[0]].find(v=>v&&ladder.includes(v));
    const patch=next&&preferred&&preferred!==(details.conv||H.state.draft).thinking?{thinking:preferred}:{};
    void H.actions.patchCurrent(auto?{autoRoute:'balanced',modelId:null}:{modelId:m?.id||null,...patch,...(details.auto?{autoRoute:'manual'}:{})});
  }
  /** Never treat IME confirmation in the model filter as a selection. */
  function navigate(e:KeyboardEvent) {
    if(e.isComposing||e.keyCode===229)return;
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closePicker();}
    if(e.key==='Enter'){e.preventDefault();if(choices[index])selectModel(choices[index].m,choices[index].auto);}
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault();index=Math.max(0,Math.min(choices.length-1,index+(e.key==='ArrowDown'?1:-1)));
      void tick().then(()=>popup?.querySelector('.active')?.scrollIntoView?.({block:'nearest'}));
    }
  }
  /** Send a single host patch and hold submission while permission changes settle. */
  async function choose(mode:typeof modes[number],event:MouseEvent){
    if(event.detail&&suppress===mode.value){suppress='';return;}
    if(locked||updating)return;
    const id=H.state.currentId;
    permissions.hidePopover?.();byId('chip-permission').focus();
    if(details.mode.value===mode.value)return;
    updating=true;permissionBusy(true);
    try{
      await H.actions.patchCurrent({permission:mode.value});
      if(id===H.state.currentId&&(H.current()||H.state.draft).permission===mode.value)
        H.toast('已切换为'+mode.title+'，后续操作按新档位检查','success');
    }catch(error){H.toast(message(error),'error');}
    finally{updating=false;permissionBusy(false);}
  }
  /** A long touch explains the choice without changing the permission. */
  function hint(mode:typeof modes[number],touch=false){
    clearTimeout(helpTimer);help='';
    helpTimer=window.setTimeout(()=>{help=mode.hint;if(touch)suppress=mode.value;},touch?500:220);
  }
  let tip=$state(''),tooltip:HTMLDivElement;
  /** Give keyboard users the same descriptions as pointer users without adding text to the icon row. */
  async function describe(event:FocusEvent){
    const node=event.target;
    if(!(node instanceof HTMLElement)||!node.title||node.closest('[popover]')||node.id==='ctx-ring'||!node.matches(':focus-visible'))return;
    tip=node.title;
    await tick();
    if(tip&&node===document.activeElement)H.place(tooltip,node,{side:'top',gap:8,align:'start'});
  }
  /** Move keyboard focus only among visible controls in the active row or permission menu. */
  function arrows(e:KeyboardEvent){
    if(['Enter',' ','Escape'].includes(e.key))tip='';
    const node=e.target as HTMLElement,menu=permissions.contains(node);
    if(menu&&e.key==='Escape'){e.preventDefault();e.stopPropagation();permissions.hidePopover?.();byId('chip-permission').focus();return;}
    if(!menu&&node.closest('[popover],input'))return;
    const keys=menu?['ArrowUp','ArrowDown']:['ArrowLeft','ArrowRight'];
    if(![...keys,'Home','End'].includes(e.key))return;
    const buttons=[...(menu?permissions:bar).querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      .filter(el=>(menu||!el.closest('[popover]'))&&el.getClientRects().length);
    if(!buttons.length)return;
    const i=buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next=buttons[e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+buttons.length+(e.key===keys[0]?-1:1))%buttons.length];
    e.preventDefault();next.focus();
    if(menu)help=modes.find(m=>m.value===next.dataset.permission)?.hint||'';
  }
  /** Share handlers across an action's toolbar and overflow locations. */
  function act(id:string){
    if(id==='model')return openModelPicker();
    if(id==='think')return;
    tools.hidePopover?.();
    if(id==='draft'||id==='optimize'||id==='clarify')show(id);else revert();
  }
  /** Persist only change, leaving slider input as an immediate local preview. */
  function thinking(value:string){
    if(locked||details.disabled||!details.ladder.includes(value))return;
    level=value;
    void Promise.resolve(H.actions.patchCurrent(details.auto?{autoRoute:value}:{thinking:value})).catch(e=>{level=details.selected;H.toast(message(e),'error')});
  }
  /** Preserve the open state across the gap between the ring and the usage surface. */
  // Moving the toolbar under a stationary pointer also fires mouseenter. A passive
  // preview must never dismiss a menu the user is operating with the keyboard.
  function previewContext(){
    if(document.querySelector(':popover-open:not(#compact-info),dialog[open]')||modelsOpen)return;
    openContext();
  }
  function openContext(){
    clearTimeout(compactTimer);
    usageOpen=true;
    compact.showPopover?.();
    position(compact,'ctx-ring');
    void tick().then(()=>{if(usageOpen)position(compact,'ctx-ring');});
  }
  function trackPanel(el:HTMLElement){
    const observer=new ResizeObserver(()=>{if(usageOpen)position(el,'ctx-ring');});
    observer.observe(el);
    return {destroy:()=>observer.disconnect()};
  }
  const leave=()=>{compactTimer=window.setTimeout(()=>{if(!compact.contains(document.activeElement))compact.hidePopover?.();},260);};
  /** Perform grant revocation through the original host command. */
  async function revoke(){
    const id=H.state.currentId;
    if(!id||locked)return;
    tools.hidePopover?.();permissions.hidePopover?.();
    try{await H.api.revokeSessionGrants(id);H.toast('已撤销本会话授权');}catch(error){H.toast(message(error));}
  }
</script>

<svelte:window onpointerdown={e=>{if(modelsOpen&&e.target instanceof Node&&!popup?.contains(e.target)&&!byId('chip-model').contains(e.target))closePicker(false);}}/>
{#snippet icon(name:string)}<span aria-hidden="true" use:glyph={name}></span>{/snippet}
{#snippet sessionCommands()}
  <button type="button" class="chip" id="project-guidance" disabled={locked||details.conv?.origin!=='user'} onclick={()=>{tools.hidePopover?.();permissions.hidePopover?.();show('guidance');}}>本项目的授权与学习偏好</button>
  <button type="button" class="chip" id="revoke-session-grants" disabled={locked||!details.conv} onclick={revoke}>撤销本会话授权</button>
{/snippet}
{#snippet slider()}
  <label class="think-slider" id="think-slider" title={details.hint} hidden={details.hide} data-level={level} style:--level={levelIndex/Math.max(1,details.ladder.length-1)}>
    {@render icon('reason')}<input type="range" id="think-range" min="0" max={Math.max(1,details.ladder.length-1)} step="1"
      value={levelIndex} title={levelTitle} aria-label="思考强度" aria-valuetext={names[level]||level} aria-describedby="think-evidence" disabled={locked||details.disabled}
      oninput={e=>level=details.ladder[Number(e.currentTarget.value)]} onchange={e=>thinking(details.ladder[Number(e.currentTarget.value)])}/>
    <span class="think-slider-label" id="think-slider-label">{enhanced?names[level]||level:level==='off'?'0':levelIndex+Number(details.ladder[0]!=='off')}</span>
  </label>
  <small id="think-evidence" hidden={!enhanced}>{details.hint} · 请求档位，无官方算力凭据</small>
{/snippet}
{#snippet commands(more:boolean,left=false)}
  {#each options as item (item.id)}
    {#if (more||left===['draft','clarify','undo','think'].includes(item.id))&&(enhanced||item.id!=='think')&&more===overflow.includes(item.id)}

      <button type="button" class={item.id==='think'?'icon-btn':'chip'} data-action={item.id} data-label={item.id==='optimize'?'优化提示词':item.title}
        id={item.dom} title={item.id==='optimize'?'优化提示词':item.title} aria-label={item.title} hidden={item.hidden}
        disabled={locked||pending||item.id==='think'&&details.hide}
        aria-haspopup={item.id==='model'?'listbox':item.id==='draft'||item.id==='optimize'||item.id==='clarify'?'dialog':undefined}
        aria-expanded={item.id==='model'?modelsOpen:undefined}
        popovertarget={item.id==='think'?'think-popover':undefined} onclick={()=>act(item.id)}>
        {#if enhanced&&!more&&(item.id==='model'||item.id==='think')}
          {#if item.id==='model'&&details.modelName==='Auto'}<i class="auto-signal" aria-hidden="true"></i>{/if}
          {#if item.id==='think'&&!details.disabled&&width>490}
            <span class="effort-meter" aria-hidden="true">{#each [1,2,3] as n}<i class:lit={level!=='off'&&n<=Math.ceil((levelIndex+1)*3/details.ladder.length)}></i>{/each}</span>
          {/if}
          <span class="route-label">{item.id==='model'?details.modelName.split('/').at(-1):details.disabled?'无思考':names[level]||level}</span>
          <span class="route-caret" aria-hidden="true">⌄</span>
        {:else}{@render icon(item.icon)}{/if}
        {#if more&&!enhanced}{item.id==='optimize'?'优化提示词':item.title}{/if}
      </button>
    {/if}
  {/each}
{/snippet}
{#snippet deliveryButtons()}
  <div class="delivery" id="delivery" role="group" aria-label="运行中发送方式" hidden={!running} data-action="deliver">
    <button type="button" data-delivery="steer" aria-pressed={delivery==='steer'} aria-label="引导" title="引导：插入到当前运行中" onclick={()=>chooseDelivery('steer')}>{@render icon('steer')}</button>
    <button type="button" data-delivery="followUp" aria-pressed={delivery==='followUp'} aria-label="排队" title="排队：本轮结束后再处理" onclick={()=>chooseDelivery('followUp')}>{@render icon('queue')}</button>
  </div>
{/snippet}
{#snippet send()}
  <button type="submit" id="btn-send" data-action="send" data-label={sendTitle} class="round-btn send-btn" {disabled} title={sendTitle} aria-label="发送">{@render icon('arrow-up')}</button>
{/snippet}
{#snippet context()}
  <button type="button" class="ctx-ring" class:warn={details.warn} id="ctx-ring" aria-controls="compact-info" aria-expanded={usageOpen} data-action="context" data-label={details.context}
    title={details.context} aria-label={details.context} onmouseenter={previewContext} onfocus={openContext}
    onmouseleave={leave} onclick={openContext}>
    <svg class="ring" viewBox="0 0 20 20" aria-hidden="true"><circle class="ring-bg" cx="10" cy="10" r="7"/>
      <circle class="ring-fg" cx="10" cy="10" r="7" transform="rotate(-90 10 10)" stroke-dasharray={14*Math.PI} stroke-dashoffset={14*Math.PI*(1-details.ratio)}/></svg>
  </button>
{/snippet}

{#snippet prompts()}
  {#each ['@','/'] as char}
    <button type="button" class="chip" data-action={char==='@'?'mention':'slash'} aria-label={char==='@'?'引用上下文':'指令与提示词模板'} title={char==='@'?'引用上下文':'指令与提示词模板'} disabled={locked||pending} onclick={()=>{tools.hidePopover?.();trigger(char);}}>{char}{#if !extras} {char==='@'?'引用上下文':'指令与提示词模板'}{/if}</button>
  {/each}
{/snippet}
<div class="composer-bar" class:voice-bar={enhanced||desktop} data-tight={width<400} data-mini={width<285} bind:this={bar} use:measure role="toolbar" tabindex="-1" aria-label="消息操作" onkeydown={arrows}
  onfocusin={describe} onfocusout={()=>tip=''} onpointerdown={()=>tip=''}>
  <div class="bar-left">
    <button type="button" id="add-file" hidden={!enhanced&&!desktop&&width<584} class="icon-btn" data-action="attach" title="添加附件" aria-label="添加附件" disabled={pending||locked} onclick={()=>file.click()}>{@render icon(enhanced?'plus':'paperclip')}</button>
    <input bind:this={file} type="file" id="file-input" accept="image/*,video/*" multiple hidden onchange={()=>{files([...(file.files||[])]);file.value='';}}/>
    <button type="button" id="chip-permission" hidden={botMode} class="chip" data-action="permission" data-mode={details.mode.value} popovertarget="permission-menu"
      aria-haspopup="menu" aria-controls="permission-menu" aria-expanded={expanded} disabled={locked}
      title={'会话权限：'+details.mode.title+' · '+details.mode.hint} aria-label={'会话权限：'+details.mode.title} aria-describedby="permission-timing"
      onkeydown={e=>{if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();permissions.showPopover?.();}}}>
      <span id="permission-label">{@render icon(details.mode.icon)}</span>
    </button>
    {#if botMode&&(enhanced||desktop)}
      <button type="button" class="chip" data-action="bot-access" title="Bot 访问与授权" aria-label="Bot 访问与授权" onclick={()=>H.settings.open('bot')}>{@render icon('shield-ask')}</button>
    {/if}
    {#if extras}{@render prompts()}{/if}
    {@render commands(false,true)}
    {#if !enhanced}{@render slider()}{/if}
    <button type="button" class="icon-btn composer-add" id="btn-composer-tools" data-action="more" disabled={locked} popovertarget="composer-tools"
      aria-controls="composer-tools" title="附件与发送选项" aria-label="附件与发送选项">{@render icon('more')}</button>
  </div>
  <div class="bar-right">
    {#if desktop}
      {@render commands(false)}
    {:else}
      <div class="bar-left web-routes">{@render commands(false)}</div>
    {/if}
    <section bind:this={tools} popover="auto" id="composer-tools" aria-label="附件与发送选项"
      ontoggle={e=>{if(e.newState==='open')position(tools,'btn-composer-tools');}}>
      <button type="button" class="chip" id="btn-attach" title="添加附件（也可粘贴或拖入）" disabled={pending||locked} onclick={()=>{file.click();tools.hidePopover?.();}}>{@render icon('paperclip')}添加附件</button>
      <button type="button" class="chip" id="chip-project" disabled={pending||locked} title={details.project?'项目：'+details.project+'（点击更换）':'选择项目目录'}
        onclick={()=>{tools.hidePopover?.();project();}}>{@render icon('folder')}<span id="chip-project-label" class="chip-text">{details.project?H.fmt.base(details.project):'选择项目'}</span></button>
      <label class="chip select-chip" title={details.hint}>思考强度<select id="sel-thinking" aria-label="思考强度" value={level} disabled={locked||details.disabled} onchange={e=>thinking(e.currentTarget.value)}>
        {#each details.ladder as value}<option {value}>{names[value]||value}</option>{/each}
      </select></label>
      {#if !botMode}
      <fieldset id="turn-scope"><legend>仅本次发送</legend>
        <label class="chip"><input id="scope-read" type="checkbox" checked={scope.includes('read')} disabled={!!reason||locked} aria-describedby="scope-read-help"
          onchange={e=>chooseScope([e.currentTarget.checked&&'read',scope.includes('main')&&'main'].filter(Boolean).join('-'))}/>本次只读</label>
        <small id="scope-read-help">禁止写入项目和执行命令，仍可能联网。</small>
        <label class="chip"><input id="scope-main" type="checkbox" checked={scope.includes('main')} disabled={!!reason||locked} aria-describedby="scope-main-help"
          onchange={e=>chooseScope([scope.includes('read')&&'read',e.currentTarget.checked&&'main'].filter(Boolean).join('-'))}/>只用主线</label>
        <small id="scope-main-help">由主线处理，不分派子代理。</small>
        <button type="button" class="chip" id="scope-reset" disabled={pending||!scope} onclick={()=>{chooseScope('');tools.hidePopover?.();focus();}}>恢复原策略</button>
        <small id="scope-reason" role="status" hidden={!reason}>{reason}</small>
      </fieldset>
      {/if}
      <button type="button" class="chip" id="private-note-open" aria-haspopup="dialog" disabled={!details.conv} onclick={()=>{tools.hidePopover?.();show('note');}}>隐私只留本机<small>{!details.conv?'先选择会话':noteOwners.has(details.conv.id)?'恢复便笺':''}</small></button>
      {#if !botMode}
      {@render sessionCommands()}
      <button type="button" class="chip" onclick={()=>{tools.hidePopover?.();H.settings.open('permissions');}}>权限设置</button>
      {/if}
      {#if !extras}{@render prompts()}{/if}
      {#if desktop&&!meterVisible}<button class="chip" type="button" onclick={()=>{tools.hidePopover?.();void usage();}}>语音流量与额度</button>{/if}
      {@render commands(true)}
      {#if overflow.includes('deliver')}{@render deliveryButtons()}{/if}
      {#if overflow.includes('context')}{@render context()}{/if}
      {#if running&&enhanced}{@render send()}{/if}
    </section>
    <div bind:this={permissions} popover="auto" id="permission-menu" class="popover" role="menu" aria-label="会话权限"
      ontoggle={e=>{expanded=e.newState==='open';help='';clearTimeout(helpTimer);if(expanded){position(permissions,'chip-permission');permissions.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus();}}}>
      {#each modes as mode}
        <button type="button" role="menuitemradio" tabindex="-1" data-permission={mode.value} aria-checked={details.mode.value===mode.value}
          aria-describedby={help===mode.hint?'permission-help':undefined} disabled={locked||updating}
          onpointerenter={e=>{if(e.pointerType!=='touch')hint(mode);}} onpointerleave={()=>{clearTimeout(helpTimer);help='';}}
          onpointerdown={e=>{suppress='';if(e.pointerType==='touch')hint(mode,true);}} onpointerup={()=>clearTimeout(helpTimer)}
          onpointercancel={()=>clearTimeout(helpTimer)} oncontextmenu={e=>e.preventDefault()} onclick={e=>choose(mode,e)}>
          <span><strong>{mode.title}</strong></span><span data-check hidden={details.mode.value!==mode.value}>{@render icon('check')}</span>
        </button>
      {/each}
      <small id="permission-timing" role="none">此会话 · {details.mode.title}。切换后重新核对待批操作。Windows 隔离不可用时，前台解释器命令须逐次确认。</small>
      <div id="permission-help" role="tooltip" hidden={!help}>{help}</div>
    </div>
    <section class="popover level-picker" id="think-popover" bind:this={picker} popover="auto" ontoggle={e=>{if(e.newState==='open'){position(picker,'thinking-menu');(picker.querySelector<HTMLElement>('[aria-pressed=true]')??byId('think-range')).focus();}}}>
      {#if enhanced}
        <div class="effort-title">{details.auto?'自动路由偏好':details.modelName.split('/').at(-1)}</div>
        <div class="effort-choices">
          {#each details.ladder as value}
            <button type="button" aria-pressed={value===level} onclick={()=>{thinking(value);picker.hidePopover?.();focus()}}>{names[value]||value}{#if value===level}{@render icon('check')}{/if}</button>
          {/each}
        </div>
        {#if details.ladder.length>2}{@render slider()}{:else}<small id="think-evidence">{details.hint}</small>{/if}
      {/if}
    </section>
    {#if !overflow.includes('deliver')}{@render deliveryButtons()}{/if}
    {#if !overflow.includes('context')}{@render context()}{/if}
    <section bind:this={compact} popover="auto" id="compact-info" class="usage-pop" use:trackPanel aria-label="上下文与压缩" ontoggle={e=>{usageOpen=e.newState==='open';}} onmouseenter={()=>clearTimeout(compactTimer)} onmouseleave={leave}>
      {#if usageOpen}
        {#key details.conv?.id}
          <UsagePanel {H} id={details.conv?.id} used={details.used} size={details.size} estimated={details.estimated} turnId={details.turnId}/>
        {/key}
      {/if}
      <details class="usage-compression" open={!!details.conv?.compaction}><summary>上下文与压缩</summary>
      <div class="compact-section"><span id="compact-index-label" class="compact-caption">模型目录与配置</span><p id="compact-index" aria-labelledby="compact-index-label">{details.limits}</p></div>
      <div class="compact-section"><span id="compact-status-label" class="compact-caption">会话用量与压缩记录</span><p id="compact-status" aria-labelledby="compact-status-label" aria-live="polite">{details.status}</p></div>
      <button type="button" class="chip" id="run-compact" disabled={locked||running||details.compactDisabled} onclick={()=>H.actions.compact()}>立即压缩</button>
      </details>
    </section>
    {#if desktop}
      <i class="voice-divider" aria-hidden="true"></i>
      {#if meterVisible}
        <button type="button" id="voice-usage" data-action="meter" class="icon-btn" title="语音流量与额度" aria-label="语音流量与额度" onclick={usage}>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 9v2m3.5-5v8M10 3v14m3.5-10v6M17 9v2"/></svg>
        </button>
      {/if}
      <section id="voice-pop" bind:this={meter} popover="auto" aria-label="语音用量">
        {#if view}<VoiceUsage {view} compact/>{/if}
        <button type="button" class="btn" onclick={()=>{meter.hidePopover?.();H.settings.open('voice');}}>语音输入与流量监控</button>
      </section>
      <button type="button" id="voice-mic" data-action="mic" class="icon-btn" title={phase?'结束听写':'语音输入'} aria-label={phase?'结束听写':'语音输入'}
        aria-pressed={!!phase} disabled={locked||pending||phase==='收尾中'||phase==='润色中'} onclick={toggleVoice}>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round">
          {#if phase}<rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor"/>{:else}<rect x="7" y="2" width="6" height="10" rx="3"/><path d="M4 9a6 6 0 0 0 12 0M10 15v3M7 18h6"/>{/if}
        </svg>
      </button>
    {/if}
    <button type="button" id="btn-stop" class="round-btn stop-btn" data-action="stop" title="停止 (Esc)" aria-label="停止" hidden={!running} onclick={()=>H.actions.abort()}>{@render icon('square')}</button>
    {#if !running||!enhanced}{@render send()}{/if}
  </div>
</div>
<div class="composer-tip" role="tooltip" bind:this={tooltip} hidden={!tip}>{tip}</div>
{#if modelsOpen}
  <div class="popover model-pop" bind:this={popup}>
    <div class="pop-search-row">{@render icon('search')}<input bind:this={query} class="pop-search" type="search" placeholder="搜索模型" aria-label="搜索模型"
      autocomplete="off" spellcheck="false" bind:value={search} oninput={()=>index=0} onkeydown={navigate}/></div>
    {#if vision}<div class="model-hint">带“视觉”标记的模型可以看图</div>{/if}
    <div class="model-list" role="listbox" aria-label="模型">
      {#each choices as row,i}
        {@const m=row.m}
        {@const chosen=row.auto?details.auto:!details.auto&&(m?.id||null)===details.explicit}
        {#if row.group}<div class="model-group">{row.group}</div>{/if}
        <button type="button" class="model-row" class:active={i===index} role="option" data-i={i} aria-selected={chosen}
          onmousemove={()=>index=i} onclick={()=>selectModel(m,row.auto)}>
          <span class="model-main"><span class="model-label">{row.auto?'Auto · 智能自动路由':m?m.label||m.id:'默认模型'}</span><span class="model-id mono">{row.auto?'按任务匹配 SubAgent、模型与思考档位 · 子代理单独计量':m?.id||H.state.settings?.defaultModelId||'自动选择'}</span></span>
          {#if m}<span class="model-badges">{#if m.toolCall}<span class="badge">工具</span>{/if}{#if m.vision}<span class="badge">视觉</span>{/if}
            {#if m.reasoning}<span class="badge">推理</span>{/if}{#if m.contextWindow}<span class="badge ghost">{H.fmt.num(m.contextWindow)}</span>{/if}</span>{/if}
          <span class="model-check">{#if chosen}{@render icon('check')}{/if}</span>
        </button>
      {:else}<div class="pop-empty">{details.models.length?'没有匹配的模型':'还没有可用模型，去设置里刷新或添加服务商。'}</div>{/each}
    </div>
  </div>
{/if}
