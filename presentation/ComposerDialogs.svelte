<!-- Review drafts, manage project grants, and isolate window-only notes from message data. -->
<script lang="ts">
  import {tick} from 'svelte';
  import {message,modelId as currentModel,type Guidance,type Host} from './composer-host.ts';
  type Mode='clarify'|'draft'|'optimize'|'guidance'|'note';
  let {H,text,apply,focus,noteState,capture}:{H:Host;capture:()=>()=>boolean;text:()=>string;apply:(mode:'draft'|'optimize',value:string)=>void;focus:()=>void;
    noteState:(id:string,available:boolean)=>void}=$props();
  let mode=$state<Mode|null>(null),dialog=$state<HTMLDialogElement>()!;
  let original=$state(''),boundary=$state(''),acceptance=$state(''),assumption=$state(''),preview=$state('');
  const prompts=[
    ['目标','谁会使用它？你希望他们能完成什么？','写下期望的结果和使用场景'],
    ['边界','这次能改哪些地方？有哪些限制？','例如需要保留的数据、时间或预算'],
    ['验收标准','做完后，你会怎么判断结果符合预期？','给一个能直接核对的例子'],
    ['待确认','还有哪些问题需要先确认？','写下不确定的地方，避免把猜测当成要求']
  ];
  let cursor=$state(0),answers=$state<string[]>([]);
  function advance(index:number){
    if(!current(revision) || (index>cursor && !cursor && !original.trim() && !answers[0]?.trim()))return;
    cursor=index;
    if(cursor===prompts.length){
      preview=[original,...prompts.map(([label],i)=>answers[i].trim()?label+'\n'+answers[i].trim():'')].filter(Boolean).join('\n\n');
    }else preview='';
    void tick().then(()=>dialog.querySelector<HTMLTextAreaElement>('#clarify-answer')?.focus());
  }
  let checks=$state<{value:string;checked:boolean}[]>([]);
  let status=$state(''),model=$state(''),suggestion=$state<string|null>(null),proposal=$state(''),usage=$state('');
  // Keep the validated model text separate from the editable copy, even across version switches.
  type Version={accepted:string;edited:string;extra:string;style:string;local:boolean};
  let versions=$state<Version[]>([]),picked=$state(-1),discarded=$state(0);
  let feedback=$state(''),reference=$state(''),share=$state(false),target=$state('');
  let style=$state('表达清晰'),reviewing=$state(false),recover=$state(false);
  const styles=['表达清晰','更简洁','突出验收标准'];
  // Only user-authored requirements belong in the baseline. Never promote a project summary or a prior suggestion.
  function source(extra:string){
    if(!extra.trim())return original;
    const separator=/[\n\r]/u.test(original)?'\n':/[。！？!?；;.]$/u.test(original.trimEnd())?' ':'。';
    return original+separator+extra.trim();
  }
  function revisit(index:number) {
    if(busy||!versions[index]||!current(revision))return;
    if(picked>=0)versions[picked].edited=proposal;
    picked=index;
    const version=versions[index];
    proposal=version.edited;suggestion=version.accepted;
    feedback=version.extra;style=version.style;
    reviewing=true;recover=false;status='';
  }
  async function present(value:string,local:boolean){
    if(picked>=0)versions[picked].edited=proposal;
    if(versions.length===8)discarded++;
    versions=[...versions.slice(-7),{accepted:value,edited:value,extra:feedback,style,local}];
    picked=versions.length-1;
    proposal=suggestion=value;reviewing=true;recover=false;
    status=local?'已用你写的内容创建本地草稿，未再调用模型。':value===original?'模型未改动原稿。你可以直接编辑建议。':'';
    const token=revision;
    await tick();
    if(current(token))dialog.querySelector<HTMLTextAreaElement>('#prompt-optimize-edit')?.focus();
  }
  function localEdit(){
    if(busy||!current(revision))return;
    const value=source(feedback);
    if(new Blob([value]).size>8192){status='原稿和补充要求合计超过 8192 字节，请先缩短。';return;}
    void present(value,true);
  }
  function adjust(){
    if(busy||!current(revision))return;
    reviewing=false;recover=false;status='';
  }
  let stale=$state(false),busy=$state(false),guidance=$state.raw<Guidance>();
  let project=$state<string|null>(null),id=$state<string|null>(null),revision=0;
  let note=$state(''),truncated=$state(false),composing=false;
  let notes=new Map<string,string>(),guard:AbortController|undefined;
  const diff=$derived.by(()=>{
    const a=Array.from(original),b=Array.from(proposal);
    let left=0,right=0;
    while(left<a.length&&a[left]===b[left])left++;
    while(right<Math.min(a.length,b.length)-left&&a.at(-1-right)===b.at(-1-right))right++;
    return {remove:a.slice(left,a.length-right).join(''),add:b.slice(left,b.length-right).join('')};
  });
  let matches:(()=>boolean)|undefined;
  /** Ignore unrelated workbench updates, but latch actual changes until the next open. */
  export function reconcile(){if(matches&&!matches())invalidate();}
  /** Stale dialogs stay readable but may no longer mutate a different draft. */
  export function invalidate(){
    if(mode==='clarify'){stale=true;status='草稿、附件或会话已变更，请重新打开聊透需求。';}
    if(mode==='draft'||mode==='optimize'){stale=true;status=mode==='draft'?'草稿或会话已变更，请重新打开整理。':'草稿、附件或会话已变更，请重新打开优化。';}
    if(mode==='guidance'&&H.state.currentId!==id)close();
  }
  /** Clear undo-bearing private DOM before returning to the ordinary input. */
  function close(keep=true){
    revision++;
    matches=undefined;
    const privateNote=mode==='note',opener=mode==='draft'||mode==='optimize'||mode==='clarify'?document.getElementById('btn-prompt-'+mode):null;
    if(mode==='note'&&id){
      if(keep&&note&&H.state.convs.has(id))notes.set(id,note);else notes.delete(id);
      noteState(id,notes.has(id));
    }
    guard?.abort();guard=undefined;note='';mode=null;dialog?.close();
    if(opener)(opener.closest('[popover]')?document.getElementById('btn-composer-tools'):opener)?.focus();
    else if(!privateNote)focus();
    else if(id===H.state.currentId)document.getElementById('btn-composer-tools')?.focus();
  }
  /** Block copy, drag, rich insertion and global shortcuts for the entire lifetime of a private note. */
  function isolate(){
    guard=new AbortController();
    const opts={capture:true,signal:guard.signal};
    const block=(e:Event)=>{e.preventDefault();e.stopImmediatePropagation();};
    for(const name of ['copy','cut','contextmenu','dragstart','dragover','drop'])window.addEventListener(name,block,opts);
    // Chromium may route a new, empty note's native undo back to the public message.
    window.addEventListener('beforeinput',e=>{
      if(/^history(?:Undo|Redo)$/.test(e.inputType)&&!dialog.contains(e.target as Node))block(e);
    },opts);
    window.addEventListener('paste',e=>{
      block(e);
      const area=e.target;
      if(composing||!(area instanceof HTMLTextAreaElement)||!dialog.contains(area))return;
      const raw=e.clipboardData?.getData('text/plain')?.replace(/\r\n?/g,'\n')||'';
      const room=area.maxLength-area.value.length+area.selectionEnd-area.selectionStart;
      const insert=raw.slice(0,Math.max(0,room)).replace(/[\uD800-\uDBFF]$/,'');
      if(insert)area.setRangeText(insert,area.selectionStart,area.selectionEnd,'end');
      note=area.value;truncated=insert.length<raw.length;
    },opts);
    dialog.addEventListener('keydown',e=>{
      e.stopPropagation();
      if(e.isComposing||e.keyCode===229||composing)return;
      if((e.ctrlKey||e.metaKey)&&!e.altKey&&!/^(a|v|z|y|arrow\w+|home|end|backspace|delete)$/i.test(e.key)||e.shiftKey&&e.key==='Delete')e.preventDefault();
    },{signal:guard.signal});
    dialog.addEventListener('beforeinput',e=>{if(/Paste|Drop|Cut|Drag|Yank/.test(e.inputType))e.preventDefault();},{signal:guard.signal});
    for(const name of ['beforeinput','input','compositionstart','compositionupdate','compositionend','keyup','keypress'])
      dialog.addEventListener(name,e=>e.stopPropagation(),{signal:guard.signal});
  }
  /** Do not attach window-only notes to a draft, route preview or any persistent store. */
  function watch(_node:HTMLElement){
    const abort=new AbortController(),opts={signal:abort.signal};
    window.addEventListener('harness:current-conversation',()=>{if(mode==='note')close();else invalidate();},opts);
    window.addEventListener('harness:event',event=>{
      const data=(event as CustomEvent).detail;
      if(data?.type==='conversation_deleted'){
        notes.delete(data.conversationId);
        noteState(data.conversationId,false);
        if(data.conversationId===id&&mode==='note')close(false);
      }
    },opts);
    window.addEventListener('pagehide',()=>{if(mode==='note')close(false);for(const key of notes.keys())noteState(key,false);notes.clear();},opts);
    return {destroy(){abort.abort();guard?.abort();}};
  }
  /** Initialize local UI only. Opening optimization never triggers a billable request. */
  export async function show(next:Mode) {
    if(mode||document.querySelector('dialog[open]'))return;
    id=H.state.currentId;project=H.project();
    if((next==='note'||next==='guidance')&&!id)return;
    original=next==='draft'||next==='optimize'||next==='clarify'?text():'';
    cursor=0;answers=prompts.map(()=>'');
    if((next==='draft'||next==='optimize')&&!original.trim()){H.toast('请先在消息框输入任务描述。');focus();return;}
    revision++;status=usage=proposal=model=preview=assumption=boundary=acceptance='';
    feedback='';versions=[];picked=-1;discarded=0;share=false;
    reviewing=recover=false;style=styles[0];
    const session=H.current()||H.state.draft;
    target=session.autoRoute&&session.autoRoute!=='manual'?'Auto':currentModel(H)||'';
    reference=[project?'项目 · '+H.fmt.base(project):'',...H.state.turns.filter(t=>t.conversationId===id&&!t.hidden&&t.status==='done')
      .slice(-2).map(t=>'近期目标 · '+(t.userText||'').slice(0,200))].filter(Boolean).join('\n');
    checks=[];busy=stale=truncated=composing=false;guidance=undefined;suggestion=null;
    note=next==='note'&&id?notes.get(id)||'':'';
    matches=next==='draft'||next==='optimize'||next==='clarify'?capture():undefined;
    mode=next;
    await tick();
    if(mode!==next)return;
    dialog.showModal();
    if(next==='optimize')dialog.querySelector<HTMLElement>('#prompt-optimize-title')?.focus();
    if(next==='note')isolate();
    if(next==='clarify')advance(0);
    if(next==='guidance')void refresh();
  }
  /** Only the host can persist learning preferences and command grant IDs. */
  async function refresh(change?:object){
    if(!id||busy||id!==H.state.currentId||mode!=='guidance')return;
    const token=revision;
    busy=true;status='';
    try{
      const data=await H.api.projectGuidance(id,change);
      if(token===revision&&id===H.state.currentId)guidance=data;
    }catch(error){if(token===revision)status=message(error);}
    finally{if(token===revision)busy=false;}
  }
  /** Only checked assumptions may become part of the reviewed text. */
  function review(){
    if(!current(revision))return;
    const assumptions=checks.filter(c=>c.checked).map(c=>'- '+c.value);
    const sections=[boundary.trim()&&'边界\n'+boundary,acceptance.trim()&&'验收标准\n'+acceptance,
      assumptions.length?'假设\n'+assumptions.join('\n'):''].filter(Boolean);
    preview=sections.length?[original,...sections].join('\n\n'):'';
    status=preview?'':'填写边界、验收标准或勾选一项假设后再预览。';
  }
  /** An edit invalidates the previous preview and its error, never a stale ownership warning. */
  function resetPreview(){
    if(!stale)status=preview='';
  }
  /** New assumptions require a separate deliberate opt-in. */
  function add(){
    if(!assumption.trim()||!current(revision))return;
    checks.push({value:assumption.trim(),checked:false});assumption='';resetPreview();
    const token=revision;
    void tick().then(()=>{
      if(token===revision)dialog.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[checks.length-1]?.focus();
    });
  }
  /** Reject stale responses even if an identical draft was reopened. */
  function current(token:number) {
    if(token!==revision||stale||!dialog?.open)return false;
    if(!matches?.()){invalidate();return false;}
    return true;
  }
  /** Only opt-in excerpts are sent. Window notes, attachments and hidden turns stay local. */
  async function generate(){
    const token=revision,modelId=model;
    if(busy||reviewing||!modelId||!current(token))return;
    if(!H.state.models.some(m=>m.id===modelId)){status='模型列表已更新，请重新打开优化。';return;}
    const basis=source(feedback);
    if(new Blob([basis]).size>8192){status='原稿和补充要求合计超过 8192 字节，请先缩短。';return;}
    busy=true;recover=false;usage='';status='正在生成建议，原稿保持不变。';
    try{
      const context=[style===styles[0]?'':'润色方向 · '+style,share?reference.trim():'',
        proposal?'上一版 · '+proposal.slice(0,800):''].filter(Boolean).join('\n');
      const destination=target==='Auto'?(H.state.turns.at(-1)?.modelId||modelId):target||modelId;
      const result=await H.api.skillSettings('prompt-optimize',{modelId,text:basis,confirmBilling:true,...(context||destination!==modelId?{target:destination,context}:{})});
      if(!current(token)||result.modelId!==modelId||model!==modelId)return;
      const u=result.usage;
      usage=u?'上次模型调用共 '+u.totalTokens+' tokens，输入 '+u.input+'，缓存读写 '+(u.cacheRead+u.cacheWrite)+'，输出 '+u.output+'（上限 '+result.maxTokens+'）。':'模型未返回本次用量。';
      if(result.reason!==null||typeof result.text!=='string'||!result.text.trim()){
        recover=true;
        status=result.reason==='否定条件已变化'?'模型新增、删掉或改写了否定句，已拦下这版建议。原稿和补充要求都还在。':
          (result.reason||'未获得完整建议')+'。原稿和补充要求都还在。';
        return;
      }
      await present(result.text,false);
    }catch(error){
      if(current(token))status=error instanceof Error&&'status' in error&&error.status===400?
        error.message:'优化请求失败，已保留原稿。';
      if(current(token))recover=true;
    }
    finally{if(token===revision)busy=false;}
  }
  /** Validate edited proposals locally and recheck the draft before writing. */
  async function commit(){
    const token=revision;
    if(busy||!current(token)||mode!=='draft'&&mode!=='optimize'&&mode!=='clarify')return;
    const value=mode==='optimize'?proposal:preview,kind=mode==='optimize'?'optimize':'draft';
    if(!value.trim()||value===original)return;
    if(mode==='optimize'&&(!reviewing||picked<0))return;
    if(mode==='optimize'&&(versions[picked].local||suggestion!==proposal)){
      busy=true;
      try{
        const check=await H.api.skillSettings('prompt-optimize/validate',{text:source(versions[picked].extra),proposal});
        if(!current(token)||value!==proposal)return;
        if(check.reason!==null){status=(check.reason||'无法核对编辑结果')+'。请对照原稿和补充要求恢复相关内容，再应用。复核不调用模型。';return;}
      }catch{if(current(token))status='本地复核失败，原稿保持不变。';return;}
      finally{if(token===revision)busy=false;}
    }
    close();apply(kind,value);
  }
</script>
<span use:watch hidden></span>
{#if mode}
  <dialog bind:this={dialog} class="modal" class:private-note={mode==='note'} class:prompt-draft-dialog={mode==='draft'||mode==='optimize'||mode==='clarify'}
    aria-labelledby={mode==='note'?'private-note-title':mode==='guidance'?'project-guidance-title':'prompt-'+mode+'-title'}
    oncancel={event=>{event.preventDefault();if(!composing)close();}}>
    {#if mode==='clarify'}
      <h2 id="prompt-clarify-title">聊透需求</h2>
      <div class="clarify-flow">
        {#if original}<div class="clarify-original">{original}</div>{/if}
        {#each prompts as [label],i}
          {#if i<cursor&&answers[i].trim()}
            <button type="button" disabled={stale} onclick={()=>advance(i)} title="回到这一问修改">
              <b>{label}</b><span>{answers[i]}</span>
            </button>
          {/if}
        {/each}
        {#if cursor<prompts.length}
          <label class="field" for="clarify-answer"><span>{prompts[cursor][1]}</span></label>
          <textarea class="input" id="clarify-answer" rows="4" maxlength="2000" disabled={stale}
            placeholder={prompts[cursor][2]} bind:value={answers[cursor]}
            onkeydown={e=>{if(e.key==='Enter'&&!e.isComposing&&(e.ctrlKey||e.metaKey)){e.preventDefault();advance(cursor+1);}}}></textarea>
        {:else}
          <label class="field">草稿预览<textarea class="input" rows="7" readonly value={preview}></textarea></label>
        {/if}
      </div>
      <p role="status" class="field-hint">{status||(cursor===prompts.length?'确认后填回输入框，可继续编辑。':'本地整理 · '+(cursor+1)+' / '+prompts.length+' · Ctrl + Enter 下一步')}</p>
      <div class="modal-actions">
        <button type="button" class="btn" onclick={()=>close()}>取消</button>
        {#if cursor>0}<button type="button" class="btn" disabled={stale} onclick={()=>advance(cursor-1)}>上一问</button>{/if}
        {#if cursor<prompts.length}
          <button type="button" class="btn primary" disabled={stale||(!cursor&&!original.trim()&&!answers[0]?.trim())}
            onclick={()=>advance(cursor+1)}>{cursor===prompts.length-1?'预览草稿':answers[cursor]?.trim()?'下一问':'跳过'}</button>
        {:else}
          <button type="button" class="btn primary" disabled={stale||!preview||preview===original} onclick={commit}>应用到草稿</button>
        {/if}
      </div>
    {:else if mode==='draft'}
      <h2 id="prompt-draft-title">整理任务描述</h2>
      <label class="field"><span class="field-label">边界</span><textarea rows="2" class="input" placeholder="时间、成本或改动范围" bind:value={boundary} oninput={resetPreview}></textarea></label>
      <label class="field"><span class="field-label">验收标准</span><textarea rows="2" class="input" placeholder="完成后能看到什么，用什么核对" bind:value={acceptance} oninput={resetPreview}></textarea></label>
      <details><summary class="field-label">查看验收写法</summary><p class="field-hint">写下完成后能直接核对的结果，例如「<span>切换会话后保留草稿</span>」。</p></details>
      <fieldset class="field prompt-draft-assumptions"><legend class="field-label">假设</legend>
        <div class="prompt-draft-add"><input class="input" aria-label="假设内容" placeholder="写下一项待确认的假设" bind:value={assumption}
          onkeydown={e=>{if(e.key==='Enter'&&!e.isComposing&&e.keyCode!==229){e.preventDefault();add();}}}/>
          <button type="button" class="btn sm" disabled={!assumption.trim()} onclick={add}>添加假设</button></div>
        {#each checks as check}<label class="prompt-draft-option"><input type="checkbox" value={check.value} bind:checked={check.checked} oninput={resetPreview}/><span>{check.value}</span></label>{/each}
      </fieldset>
      <label class="field" hidden={!preview}><span class="field-label">草稿预览</span><textarea class="input mono" rows="5" readonly value={preview}></textarea></label>
      <p role="status" class="field-error prompt-draft-notice">{status}</p>
      <div class="modal-actions"><button type="button" class="btn" onclick={()=>close()}>取消</button>
        <button type="button" class="btn" disabled={stale} onclick={review}>预览</button>
        <button type="button" class="btn primary" disabled={!preview||stale} onclick={commit}>应用到草稿</button></div>
    {:else if mode==='optimize'}
      {@const destination=target==='Auto'?(H.state.turns.at(-1)?.modelId||model):target||model}
      <div class="optimize-scroll">
      <div class="intent-head"><h2 id="prompt-optimize-title" tabindex="-1">优化草稿</h2>
        <span class="intent-badge">{reviewing?'2 / 2　核对修改':'1 / 2　设置要求'}</span>
      </div>
      <p class="optimize-intro">{reviewing?'建议可以直接编辑。应用只会替换输入框里的文字，发送前还可以撤销。':'选一个模型生成提示词建议，满意后再放回输入框。不会自动发送。'}</p>
      {#if reviewing&&versions.length>1}
        <div class="draft-versions" role="group" aria-label="本次共创版本">
          <span>对比版本</span>
          {#each versions as version,i}
            <button type="button" disabled={busy||stale} title={version.edited.slice(0,120)} aria-pressed={i===picked} onclick={()=>revisit(i)}>第 {discarded+i+1} 版{version.local?' · 本地':''}</button>
          {/each}
        </div>
      {/if}
      <div class="intent-pair" class:comparing={reviewing}>
        <label class="field">{reviewing&&feedback.trim()?'原稿与补充要求':'原稿'}<textarea class="input mono" id="prompt-optimize-original" readonly rows="3" value={reviewing?source(feedback):original}></textarea></label>
        <div hidden={!reviewing}>
          <label class="field">{versions[picked]?.local?'本地草稿':'优化建议'}（可编辑）<textarea id="prompt-optimize-edit" class="input mono" rows="4" maxlength="8192" readonly={busy||stale} oninput={()=>{if(current(revision))status='';}} bind:value={proposal}></textarea></label>
        </div>
      </div>
      {#if reviewing}
        <details class="optimize-details"><summary>与原稿的差异</summary><div class="detail-pre">
          {#if diff.remove}<div>删去　<del>{diff.remove}</del></div>{/if}{#if diff.add}<div>新增　<ins>{diff.add}</ins></div>{/if}
          {#if !diff.remove&&!diff.add}与原稿相同{/if}
        </div></details>
      {:else}
        <label class="field">补充要求（选填，将与原稿一起提交）<textarea class="input" id="prompt-feedback" onkeydown={e=>{if(!e.isComposing&&(e.ctrlKey||e.metaKey)&&e.key==='Enter'&&feedback.trim()){e.preventDefault();void generate();}}} rows="2" maxlength="300" disabled={busy||stale} bind:value={feedback} placeholder="例如：我想自己动手做，请只给思路和验证方法。" title="填写补充要求后，可按 Ctrl + Enter 生成建议（可能计费）"></textarea></label>
        <div class="intent-models">
          <div class="field"><span>润色方向</span><div class="optimize-styles" role="group" aria-label="润色方向">
            {#each styles as item}
              <button type="button" aria-pressed={style===item} disabled={busy||stale} onclick={()=>style=item}>{item}</button>
            {/each}
          </div></div>
          <label class="field">优化模型<select id="prompt-optimize-model" class="input" aria-label="优化模型" bind:value={model} disabled={busy||stale||!H.state.models.length}>
            <option value="">{H.state.models.length?'请选择模型':'暂无模型，请先在设置中添加'}</option>
            {#each H.state.models as m}<option value={m.id}>{m.label&&m.id!==m.label?m.label+' · ':''}{m.id}</option>{/each}
          </select></label>
        </div>
        <details class="optimize-details"><summary>发送内容与可选上下文</summary>
          <p>提交原稿、补充要求和润色方向。再次生成时会附上上一版的前 800 个字符。附件和私密便笺留在本机。输出上限 2048 tokens。</p>
          <p>对话模型保持{target==='Auto'?' Auto':destination||'不变'}。优化模型只负责改写文字。</p>
          {#if reference}
            <label class="intent-share"><input type="checkbox" bind:checked={share} disabled={busy||stale}/> 附上项目与会话摘要（可编辑）</label>
            {#if share}<textarea class="input" aria-label="项目与会话摘要" rows="2" maxlength="650" disabled={busy||stale} bind:value={reference}></textarea>{/if}
          {/if}
        </details>
      {/if}
      <p id="prompt-optimize-usage" class="field-hint">{usage}</p>
      </div>
      <p id="prompt-optimize-status" role="status" class="prompt-draft-notice" class:blocked={recover||stale}>{status}</p>
      <div class="modal-actions optimize-actions">
        <span class="field-hint">{reviewing?'编辑和应用不调用模型':!H.state.models.length?'请在设置中添加模型':(!model?'请先选择模型 · ':'')+'每次生成可能计费'}{!reviewing&&share?' · 将附上摘要':''}</span>
        <button type="button" class="btn" id="prompt-optimize-cancel" onclick={()=>close()}>取消</button>
        {#if !reviewing}
          {#if picked>=0}<button type="button" class="btn" disabled={busy||stale} onclick={()=>revisit(picked)}>返回对比</button>{/if}
          {#if recover||!H.state.models.length}<button type="button" id="prompt-local-edit" class="btn primary" disabled={busy||stale} onclick={localEdit}>本地编辑（免费）</button>{/if}
          {#if H.state.models.length}
            <button type="button" class="btn" class:primary={!recover} id="prompt-optimize-generate" disabled={stale||busy||!model} onclick={generate}>{picked>=0||recover?'重新生成建议':'生成建议'}</button>
          {/if}
        {:else}
          <button type="button" class="btn" id="prompt-refine" disabled={busy||stale} onclick={adjust}>调整要求</button>
        {/if}
        <button type="button" class="btn primary" id="prompt-optimize-apply" hidden={!reviewing} disabled={!reviewing||stale||busy||!proposal.trim()||proposal===original} onclick={commit}>应用到草稿</button>
      </div>
    {:else if mode==='guidance'}
      <h2 id="project-guidance-title">本项目的授权与学习偏好</h2><p>{project}</p>
      <div aria-live="polite" inert={busy}>
        {#if status}<p role="alert">{status}</p>{:else if !guidance}正在读取项目偏好…{:else}
          <label><input type="checkbox" checked={guidance.learning} onchange={e=>refresh({action:'learning',enabled:e.currentTarget.checked})}/>工程任务开始前，读代码并问一次学习问题</label>
          <label>本项目 SubAgent 自动调度<select class="input" value={guidance.routing} onchange={e=>refresh({action:'routing',mode:e.currentTarget.value})}>
            <option value="shadow">只记录匹配理由</option><option value="off">关闭自动调度</option><option value="auto">按任务调度子代理</option>
          </select></label>
          <p>Auto 会为子代理选择模型和思考档位，调用可能计费。需要写入时仅在授权范围内使用独立工作树，等待人工审阅。</p>
          <p>本项目只记住完整命令。撤销项目授权后，本会话的单独授权仍可在权限菜单中撤销。</p>
          {#each [guidance.grants,guidance.candidates] as grants,i}
            <h3>{i?'本会话可记住的命令':'项目授权'}</h3>
            {#each grants as grant}<p><code>{grant.tool} · {grant.command}</code><button type="button" class="btn sm" onclick={()=>refresh({action:i?'remember':'revoke',id:grant.id})}>{i?'记到本项目':'撤销'}</button></p>{:else}<p>暂无</p>{/each}
          {/each}
        {/if}
      </div>
      <button type="button" class="btn" onclick={()=>close()}>关闭</button>
    {:else}
      <h2 id="private-note-title">隐私只留本机</h2>
      <p id="private-note-help" class="modal-body">只在当前窗口临时保留，关闭窗口清空，不发给模型或工具。收起后可在本会话恢复，刷新页面也会清空。</p>
      <textarea aria-label="临时便笺" class="input" aria-describedby="private-note-limit" rows="7" maxlength="4000" autocomplete="off" spellcheck="false"
        autocapitalize="off" translate="no" {...{autocorrect:'off',writingsuggestions:'false'}}
        bind:value={note} oncompositionstart={()=>composing=true} oncompositionend={()=>composing=false}></textarea>
      <div id="private-note-limit">仅粘贴纯文本，禁用复制、剪切和拖放。<span>{truncated?'已截短，':''}{note.length} / 4000</span></div>
      <div class="modal-actions"><button type="button" class="btn danger" onclick={()=>close(false)}>彻底清空</button>
        <button type="button" class="btn primary" onclick={()=>close()}>收起</button></div>
    {/if}
  </dialog>
{/if}
