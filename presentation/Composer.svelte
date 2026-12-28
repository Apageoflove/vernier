<!-- Main workbench draft, completions, delivery and host command orchestration. -->
<script lang="ts">
  import {mentions,candidates,roleTitle} from './agent-mentions.ts';
  let nominated=$state.raw<ReturnType<typeof mentions>>([]);
  import {voiceController} from './voice-controller.ts';
  import {flushSync,mount,tick} from 'svelte';
  import ComposerQueue from './ComposerQueue.svelte';
  import ComposerToolbar from './ComposerToolbar.svelte';
  import ComposerDialogs from './ComposerDialogs.svelte';
  import {ComposerDocument,type Pair,type Chip,type Payload} from './composer-document.ts';
  import {drafts} from './composer-drafts.ts';
  import {createEditor,type Editor} from './composer-editor.ts';
  import {barText,dragSummary,imeBlocks,blocked,encode,pictureLimitMessage,restoreChips,scopeInfo} from './composer-media.ts';
  import {message,type Host,type Delivery,type QueueEntry,type Suggestion} from './composer-host.ts';

  let {H}:{H:Host}=$props();
  let input:HTMLTextAreaElement,form:HTMLFormElement,toolbar:ReturnType<typeof ComposerToolbar>,dialogs:ReturnType<typeof ComposerDialogs>;
  let queue:ReturnType<typeof ComposerQueue>,editor:Editor,initialized=false;
  let botMode=$state(false),beam=$state(false),epoch=$state(0),lock=$state(''),sending=$state(false),permission=$state(false),running=$state(false);
  let scope=$state(''),reason=$state(''),delivery=$state<Delivery>('steer'),disabled=$state(true),sendTitle=$state('发送 (Enter)');
  let warning=$state(''),canPath=$state(false),waiting=$state(false),drag=$state(''),dragWarn=$state(false);
  let suggestions=$state.raw<Suggestion[]>([]),pop=$state<'file'|'slash'|'agent'|null>(null),selected=$state(0),note=$state('');
  let skills=$state<string[]>([]),undo=$state(''),previewTimer=0,previewId=0,popStart=0,popTimer=0,popId=0,revision=0;
  let removeLayer:(()=>void)|undefined;
  let original:ReturnType<ComposerDocument['snapshot']>|undefined;
  let noteOwners=$state.raw(new Set<string>());
  /** Pass availability only. Private content never enters the draft or host state. */
  function noteState(id:string,present:boolean){
    const next=new Set(noteOwners);
    if(present)next.add(id);else next.delete(id);
    noteOwners=next;
  }
  let recall:{index:number;source:ComposerDocument}|undefined;
  const excluded=new Set<string>(),parked=drafts(sessionStorage),unsavedText=new Map<string,string>(),inFlight=new Set<string>(),unsaved=new Map<string,string>();
  const keyFor=(id:string|null)=>'zh.v2.draft.'+(id||'new.'+(H.assistant?.active()?'assistant':'coding'));
  const scopeKey=(key:string)=>'zh.v2.turn-scope.'+key;
  let key='';
  const focus=()=>editor.focus();
  let dictation:ReturnType<typeof voiceController>;
  let speech=$state({phase:'',hint:'',rms:0,elapsed:0,error:false});
  function trigger(text:string){
    if(editor.ime.composing||lock||sending)return;
    editor.read();
    const before=editor.doc.text.slice(0,editor.doc.nativeRange()[0]);
    const sep=!before||before.endsWith('\n')?'':text==='/'?'\n':/\s$/.test(before)?'':' ';
    editor.doc.replace(sep+text);editor.changed();focus();detect();
  }
  const dir=(item:Suggestion)=>['folder','dir','directory'].includes(item.kind||'');
  /** The unchanged text key is also used by project and knowledge commands. */
  function save(key:string,doc:ComposerDocument) {
    try{
      if(doc.text)sessionStorage.setItem(key,doc.text);else sessionStorage.removeItem(key);
      unsavedText.delete(key);
    }catch{unsavedText.set(key,doc.text);}
  }
  /** Selection stores the native range and the particular side of each atomic picture. */
  function park(key:string,doc:ComposerDocument){
    save(key,doc);
    parked.park(key,doc.text,doc.items,doc.waiting.length?{entries:doc.waiting}:null,
      [...doc.nativeRange(),...doc.selection],doc);
  }
  /** Live documents retain their own decoder and undo state across conversation switches. */
  function take(key:string){
    const text=unsavedText.get(key)??sessionStorage.getItem(key)??'';
    try{
      const data=parked.take(key,text);
      if(data&&'items' in data&&data.doc)return data.doc;
      if(data&&'payload' in data){
        const doc=new ComposerDocument(text,restoreChips(data.payload)),pos=data.selection;
        if(Array.isArray(pos)&&pos.every(n=>Number.isSafeInteger(n)&&n>=0&&n<=text.length+doc.items.length)){
          if(pos.length===4&&pos[2]<=pos[3])doc.select(pos[2],pos[3]);
          else if(pos.length>=2)doc.fromNative(pos[0],pos[1]);
        }
        return doc;
      }
    }catch{H.toast('附件草稿无法恢复，请重新添加附件','warning');}
    return new ComposerDocument(text);
  }
  /** Clear both stores only when ownership has moved or a send has started. */
  function clear(value:string){
    parked.clear(value);unsavedText.delete(value);sessionStorage.removeItem(value);
  }
  /** Scope failures block sending until the restriction can be persisted or explicitly reset. */
  function chooseScope(value:string){
    if(sending||lock)return;
    try{
      if(value)sessionStorage.setItem(scopeKey(key),value);else sessionStorage.removeItem(scopeKey(key));
      unsaved.delete(key);scope=value;
    }catch{scope=value||scope;unsaved.set(key,scope);}
    update();
  }
  /** Verify the same scope against the current host and exact text on every submit. */
  function scopeBlock() {
    reason=sending?'正在发送本次消息。':H.turnScopeReason?.(input.value)||'';
    return !scope?'':unsaved.has(key)?'无法保存本次限制，请重新选择或恢复原策略。':
      !scopeInfo(scope)?'本次限制无效，请恢复原策略。':reason;
  }
  /** Synchronously project current draft restrictions, capability warnings and delivery state. */
  function update(reset=false) {
    const doc=editor.doc,has=!!doc.text.trim()||doc.items.length>0;
    nominated=mentions(input.value,H.state.agents||[]);
    sending=inFlight.has(key);
    input.readOnly=sending;input.disabled=!!lock;
    const invalid=scopeBlock(),info=scopeInfo(scope),processing=doc.items.some(a=>a.status==='processing');
    const limit=pictureLimitMessage(doc.items),caps=editor.caps();
    const unsupported=blocked(doc.items,caps);
    waiting=!!doc.waiting.length;
    const rejected=waiting?doc.waiting:unsupported;
    canPath=rejected.some(x=>x.path);
    warning=limit||(rejected.length?barText(waiting?(canPath?'add':'add-nopath'):'blocked',caps,
      rejected.map(x=>x.name||''),rejected.length):'');
    const offline=H.presentation?.ready?.()===false;
    disabled=offline||!!lock||sending||permission||!has||processing||!!limit||!!invalid;
    sendTitle=offline?'正在连接，草稿保留在本机':invalid||limit||(processing?'附件处理中':running?
      delivery==='followUp'?'排队发送':'发送为引导':H.state.settings?.sendKey==='ctrl-enter'?'发送 (Ctrl+Enter)':'发送 (Enter)');
    queue.sync(!!lock||sending,!!doc.text||!!doc.items.length||waiting||editor.ime.composing||!!excluded.size,reset);
    queue.statusRows(scope?[info?.label,invalid].filter(Boolean).join(' · '):'',info?.hint||'',lock);
    input.style.height='auto';
    if(input.scrollHeight)input.style.height=Math.min(input.scrollHeight,Math.round(innerHeight*.4))+'px';
  }
  /** Invalidate older previews when text, attachments or the conversation change. */
  function preview(){
    const token=++previewId,text=input.value.trim();
    clearTimeout(previewTimer);skills=[];
    if(!text&&!editor.doc.items.length)return;
    const attachments=editor.doc.items.map(x=>x.path||x.name);
    previewTimer=window.setTimeout(async()=>{
      try{
        const result=await H.api.skillSettings('skills/route-preview',{text,attachments});
        if(token===previewId)skills=result.selected.map(x=>x.name).filter(name=>!excluded.has(name));
      }catch{ /* Route hints do not determine whether sending is possible. */ }
    },300);
  }
  let undoMatches:(()=>boolean)|undefined;
  /** Capture the actual owner, including unsent drafts that share the same null ID. */
  function capture(){
    const id=H.state.currentId,project=H.project(),assistant=H.assistant?.active(),turns=H.state.turns;
    const version=revision,doc=editor.doc,text=input.value;
    const order=()=>Array.from(editor.box.querySelectorAll<HTMLElement>('[data-att-id]'),node=>node.dataset.attId);
    const ids=order();
    return ()=>{
      if(input.disabled||input.readOnly||doc!==editor.doc||version!==revision||input.value!==text||
        H.state.currentId!==id||H.project()!==project||H.assistant?.active()!==assistant||!id&&H.state.turns!==turns)return false;
      const current=order();
      return ids.length===current.length&&ids.every((value,i)=>current[i]===value);
    };
  }
  /** A host refresh can change ownership without dispatching an input event. */
  function reconcile(){
    if(undoMatches&&!undoMatches())invalidate();
    dialogs?.reconcile();
  }
  /** One revision invalidates all pending organizer actions, even after typing and deleting. */
  function invalidate(){revision++;undo='';original=undefined;undoMatches=undefined;dialogs?.invalidate();}
  /** User edits leave recall mode and become the new saved text. */
  function changed(){
    dictation?.edited();
    invalidate();recall=undefined;
    save(key,editor.doc);update();preview();detect();
  }
  /** Applying or reverting a reviewed change restores exact attachment positions and caret. */
  function apply(kind:'draft'|'optimize',text:string){
    const before=editor.doc.snapshot();
    setText(text);original=before;undo=kind;undoMatches=capture();
  }
  /** Use the pre-application snapshot, including positions inside an equal-offset chip group. */
  function revert(){
    reconcile();
    if(!original||lock||sending)return;
    editor.doc.checkpoint();editor.doc.restore(original);editor.changed();focus();
  }
  /** Integrations can set literal user text without creating markup or replacing attachments. */
  export function setText(text:string){
    if(!editor||lock||sending)return;
    editor.read();editor.doc.setText(text);editor.changed();focus();
  }
  /** Append a local quotation as a single undoable edit, keeping the current selection intact. */
  export function annotate(text:string,file?:File){
    if(!editor || lock || sending || input.disabled || input.readOnly || editor.ime.composing || H.automation?.isActive())return false;
    editor.read();
    const doc=editor.doc, end=doc.text.length;
    doc.fromNative(end);editor.render(true);
    const before=doc.items.length+doc.waiting.length;
    editor.add(file?[file]:[],(end?'\n':'')+text+'\n');
    return file?doc.items.length+doc.waiting.length>before:doc.text.length>end;
  }
  /** Cancel outstanding lookups, including asynchronous file completions. */
  function closePop(){
    clearTimeout(popTimer);popId++;removeLayer?.();removeLayer=undefined;pop=null;suggestions=[];selected=0;
    input?.removeAttribute('aria-activedescendant');editor?.box.removeAttribute('aria-activedescendant');
  }
  /** Preserve active-descendant semantics on both native and rich input. */
  function mark(){
    for(const el of [input,editor.box]){
      if(suggestions.length)el.setAttribute('aria-activedescendant','pop-'+selected);else el.removeAttribute('aria-activedescendant');
    }
    void tick().then(()=>document.getElementById('pop-'+selected)?.scrollIntoView?.({block:'nearest'}));
  }
  /** Match the command prefix or the final @ token at the native caret only. */
  function detect(){
    if(!editor||editor.ime.composing||lock||sending)return;
    const at=input.selectionStart,prefix=input.value.slice(0,at);
    const slash=/(?:^|\n)\/([^\s/]*)$/.exec(prefix);
    const match=slash||/(?:^|[\s(（，,])@([^\s@]*)$/.exec(prefix);
    if(!match||at!==input.selectionEnd){closePop();return;}
    clearTimeout(popTimer);
    const token=++popId,q=match[1],lower=q.toLowerCase();
    if(!pop)removeLayer=H.pushLayer(closePop);
    pop=slash?'slash':'file';popStart=at-q.length-1;selected=0;
    if(!slash&&/^(?:subagent:|子代理:|suba$)/i.test(q)){
      pop='agent';
      suggestions=candidates(input.value.slice(0,popStart)+input.value.slice(at),q.split(':')[1]||'',H.state.agents||[]);
      note=nominated.length>=3?'最多组合三项能力':'未找到可用的内置能力';mark();return;
    }
    if(slash){
      suggestions=(H.state.commands||[]).map(c=>({...c,name:(c.name||'').replace(/^\//,'')}))
        .filter(c=>c.name&&[c.name,c.description].some(x=>x?.toLowerCase().includes(lower)))
        .sort((a,b)=>Number(b.name.toLowerCase().startsWith(lower))-Number(a.name.toLowerCase().startsWith(lower)));
      note='没有匹配的命令';mark();return;
    }
    const images=editor.doc.items.filter(x=>x.token&&(x.token.includes(q)||x.name?.toLowerCase().includes(lower)))
      .map(x=>({kind:'attached-image',path:x.token,name:x.name}));
    const project=H.project();suggestions=images;
    note=project?'正在查找…':'先选择项目目录，才能引用文件。';mark();
    if(!project)return;
    popTimer=window.setTimeout(async()=>{
      try{
        const result=await H.api.suggest(project,q);
        if(token!==popId)return;
        suggestions=[...images,...result.files].slice(0,50);note='没有匹配的文件';mark();
      }catch(error){if(token===popId)note=message(error);}
    },120);
  }
  /** Invoke only recognized business commands. Skills insert their host-provided template. */
  function choose(item:Suggestion) {
    if(!item||lock||sending)return;
    const file=pop==='file',attached=item.kind==='attached-image',name=item.name||'';
    const commands:Record<string,()=>void>={new:()=>H.actions.newChat(),clear:()=>H.actions.newChat(H.project()),
      model:()=>toolbar.openModelPicker(),memory:()=>H.sessionMemory?.open(),skills:()=>H.settings.open('skills'),
      plugins:()=>H.plugins?.show(),cron:()=>H.settings.open('cron'),settings:()=>H.settings.open('general'),
      strict:()=>window.open('/classic/#key='+encodeURIComponent(H.key()),'_blank','noopener'),
      undo:()=>H.actions.undoLast(),compact:()=>H.actions.compact()};
    const run=pop==='slash'&&Object.hasOwn(commands,name)?commands[name]:undefined;
    const insert=pop==='agent'?'@subagent:'+name+' ':file?(attached?'':'@')+item.path+(dir(item)?'/':' '):run?'':item.template?item.template+'\n':'/'+name+' ';
    const at=popStart+insert.length;
    const value=input.value.slice(0,popStart)+insert+input.value.slice(input.selectionStart);
    editor.doc.setText(value,[popStart,input.selectionStart]);editor.doc.fromNative(at);editor.changed();
    if(file&&!attached&&!dir(item)&&item.path)editor.path(item.path,at);
    closePop();focus();
    if(dir(item))detect();
    run?.();
  }
  function dropMention(i:number){
    if(sending||lock||editor.ime.composing)return;
    const found=mentions(input.value,H.state.agents||[])[i];
    if(!found||found.role.name!==nominated[i]?.role.name)return;
    const {start,end}=found,after=end+Number(input.value[end]===' ');
    editor.doc.setText(input.value.slice(0,start)+input.value.slice(after),[start,after]);
    editor.doc.fromNative(start);editor.changed();closePop();focus();
  }
  /** Recall does not overwrite the saved draft when browsing old user turns. */
  function browse(e:KeyboardEvent){
    if(!['ArrowUp','ArrowDown'].includes(e.key)||e.shiftKey||e.altKey||e.ctrlKey||e.metaKey||input.selectionStart!==input.selectionEnd)return false;
    const up=e.key==='ArrowUp';
    if(!recall&&(!up||input.selectionStart))return false;
    const texts=H.state.turns.filter(t=>!t.hidden).flatMap(t=>t.messages?t.messages.filter(m=>['initial','steer','followUp'].includes(m.kind)).map(m=>m.text):[t.userText]).filter((x):x is string=>!!x?.trim());
    const index=(recall?.index??texts.length)+(up?-1:1);
    if(index<0||index>texts.length)return false;
    const source=recall?.source||editor.doc;
    recall=index===texts.length?undefined:{source,index};
    const next=recall?new ComposerDocument(texts[index],source.items.map(x=>({...x,url:undefined}))):source;
    editor.reset(next);update();preview();e.preventDefault();return true;
  }
  /** Prevent duplicate native submit and never send an IME confirmation key. */
  function keydown(e:KeyboardEvent){
    if(pop){
      if(e.key==='Escape'){closePop();e.stopPropagation();e.preventDefault();return;}
      if(['ArrowUp','ArrowDown'].includes(e.key)){
        e.preventDefault();const n=suggestions.length;
        if(n)selected=(selected+n+(e.key==='ArrowDown'?1:-1))%n;
        mark();return;
      }
      if(['Enter','Tab'].includes(e.key)&&!e.shiftKey&&suggestions.length){e.preventDefault();choose(suggestions[selected]);return;}
    }
    if(browse(e))return;
    if(e.key==='Enter'&&!e.shiftKey&&!e.altKey&&(e.ctrlKey||e.metaKey)===(H.state.settings?.sendKey==='ctrl-enter')){
      e.preventDefault();void submit();
    }
  }
  /** Restore a host-confirmed withdrawal only into the current, still-empty draft. */
  function restore(entry:QueueEntry){
    editor.reset(new ComposerDocument(entry.text,restoreChips(entry.attachments||[])));
    changed();focus();
  }
  /** Optimistically clear the draft, retaining its full document for scoped failure recovery. */
  async function submit(){
    if(dictation?.active){dictation.send();return;}
    if(!editor||editor.ime.composing||input.disabled||input.readOnly||permission||H.assistant?.lockedReason(H.current()))return;
    editor.syncNative();update();
    if(disabled){if(scopeBlock())H.toast(scopeBlock(),'warning');return;}
    if(warning){form.querySelector<HTMLButtonElement>('.att-bar-btn')?.focus();return;}
    const saved=editor.doc,restriction=scope,ignored=[...excluded],mode=H.running()?delivery:undefined;
    let owner=key,payload:Payload[];
    try{payload=encode(saved.items,saved.text,editor.caps());}catch(error){H.toast(message(error),'error');return;}
    if(restriction)inFlight.add(key);
    closePop();invalidate();recall=undefined;excluded.clear();clear(key);
    editor.reset(new ComposerDocument());update();preview();
    try{
      await H.actions.send(saved.text,payload,mode,ignored,restriction||undefined,id=>{
        if(!id||key!==owner)throw new Error('草稿已切换，未发送消息。');
        const next=keyFor(id);
        if(restriction)sessionStorage.setItem(scopeKey(next),restriction);
        sessionStorage.removeItem(scopeKey(owner));clear(owner);
        if(inFlight.delete(owner))inFlight.add(next);
        key=owner=next;revision++;save(key,editor.doc);
      });
      if(restriction){sessionStorage.removeItem(scopeKey(owner));if(owner===key)scope='';}
      if(mode&&owner===key)H.toast(mode==='followUp'?'已排队，本轮结束后处理':'已发送给运行中的任务','success');
    }catch(error){
      if(owner===key&&!editor.doc.text&&!editor.doc.items.length&&!editor.doc.waiting.length&&!editor.ime.composing){
        editor.reset(saved);ignored.forEach(name=>excluded.add(name));save(owner,saved);preview();
      }else if(owner!==key&&!sessionStorage.getItem(owner)&&!parked.has(owner))park(owner,saved);
      H.toast(message(error),'error');
    }finally{
      inFlight.delete(owner);if(owner===key)update();
    }
  }
  /** Switch drafts by outgoing owner even after the workbench reducer changed modes. */
  export function loadDraft(id:string|null){
    dictation?.cancel();editor.finishComposition();dismissPopups();invalidate();
    if(key)park(key,recall?.source||editor.doc);
    recall=undefined;excluded.clear();key=keyFor(id);
    scope=unsaved.get(key)||sessionStorage.getItem(scopeKey(key))||'';
    editor.reset(take(key));H.sessionMemory?.onConversationChange(id);update(true);preview();
  }
  /** Synchronize host metadata independently of text editing and model decoding. */
  export function sync(){
    if(!editor)return;
    epoch++;H.sessionMemory?.onConversationChange(H.state.currentId);
    lock=H.assistant?.lockedReason(H.current())||'';
    running=!!H.running()&&!lock;
    const current=H.state.turns.at(-1);
    if(botMode!==!!H.assistant?.active())dictation?.cancel();
    botMode=!!H.assistant?.active();
    beam=running&&current?.status==='running'&&current.operatorPause!=='paused';
    if(lock){dictation?.cancel();dismissPopups();invalidate();}
    const title=lock||(running?'运行中，可以继续补充要求':H.assistant?.placeholder()||'给 VERNIER 发消息，@ 引用文件，/ 使用命令');
    input.title=title;input.setAttribute('aria-description',title);
    reconcile();update();editor.resolve('retry');editor.render();H.stats?.sync();
  }
  /** Keep asynchronous project picks scoped to the draft that launched them. */
  export async function pickProject(){
    if(lock||sending)return;
    const start=revision,current=H.project(),value=await H.projects.choose(current);
    if(!value)return;
    if(start!==revision||current!==H.project()||lock||sending){H.toast('草稿已切换或正在发送，未更改项目。','warning');return;}
    if(H.current())await H.actions.patchCurrent({project:value});
    else{H.state.draft.project=value;H.actions.rememberProject(value);H.view.render();}
    H.panels.reset();sync();
  }
  /** All popups share the outside-dismiss contract used by other workbench panels. */
  export function dismissPopups(){drag='';closePop();toolbar.dismiss();}
  /** Use the center pane as a drop target, with folder handoff to the project command. */
  function drops(){
    const center=document.getElementById('center')||form;
    const accepts=()=>!input.disabled&&!input.readOnly&&!editor.ime.composing&&!H.automation?.isActive();
    center.addEventListener('dragover',event=>{
      if(!event.dataTransfer?.types.includes('Files')||!accepts())return;
      event.preventDefault();
      const types=[...event.dataTransfer.items].filter(x=>x.kind==='file').map(x=>x.type);
      const summary=dragSummary(types,editor.caps());
      dragWarn=summary.warn;drag=summary.text;
    });
    center.addEventListener('dragleave',e=>{if(!center.contains(e.relatedTarget as Node|null))drag='';});
    center.addEventListener('drop',event=>{
      drag='';
      if(!accepts()||!event.dataTransfer)return;
      const dropped=H.projects?.dropEntries?.(event.dataTransfer);
      if(dropped&&(dropped.folders.length||dropped.unknownFolders)){
        event.preventDefault();void H.projects.onFolderDrop(dropped.folders,H.current()?'composer':'empty',dropped.unknownFolders);
        editor.add(dropped.files);return;
      }
      if(event.dataTransfer.files.length){event.preventDefault();editor.dropAt(event);editor.add([...event.dataTransfer.files]);}
    });
    for(const name of ['dragover','drop'] as const)document.addEventListener(name,event=>{
      if(event.dataTransfer?.types.includes('Files'))event.preventDefault();
      if(name==='drop')drag='';
    });
  }
  /** Mount the host-facing surfaces once, preserving the existing wrapper and scroll controls. */
  export function init(){
    if(initialized)return;
    const wrapper=form.parentElement!;
    queue=mount(ComposerQueue,{target:wrapper.parentElement!,anchor:wrapper,props:{H,restore}});
    editor=createEditor(H,input,new ComposerDocument(input.value),false,{key:keydown,change:changed,detect,
      composition:active=>{if(active){dictation?.edited();closePop();}else detect();update();}});
    dictation=voiceController(H,input,editor,()=>!input.disabled&&!input.readOnly&&!lock&&!sending&&!permission&&
      !!form.getClientRects().length&&!H.automation?.isActive(),s=>speech=s,()=>void submit());
    initialized=true;
    const oldKey='zh.v2.draft.new',legacy=sessionStorage.getItem(oldKey);
    if(legacy!==null){if(sessionStorage.getItem(keyFor(null))===null)sessionStorage.setItem(keyFor(null),legacy);sessionStorage.removeItem(oldKey);}
    delivery=H.state.settings?.composer?.whileRunning==='queue'?'followUp':'steer';
    drops();
    window.addEventListener('harness:current-conversation',reconcile);
    window.addEventListener('harness:event',()=>queueMicrotask(reconcile));
    const chat=document.getElementById('chat');
    const observer=new MutationObserver(records=>{
      if(records.some(record=>record.target===chat&&[...record.addedNodes].some(n=>n instanceof Element&&n.classList.contains('loading'))))invalidate();
      else reconcile();
    });
    if(chat)observer.observe(chat,{childList:true});
    observer.observe(input,{attributes:true,attributeFilter:['disabled','readonly']});
    observer.observe(editor.box,{childList:true});
    window.addEventListener('pagehide',()=>{
      editor.finishComposition();
      parked.flush();
      park(key,recall?.source||editor.doc);
    });
    input.addEventListener('blur',()=>window.setTimeout(()=>{
      if(!form.contains(document.activeElement))closePop();
    },150));
    new ResizeObserver(()=>update()).observe(form.querySelector('.composer-bar')!);
    loadDraft(H.state.currentId);sync();
  }
  /** Provide stable command identities even as the dynamic toolbar changes layout. */
  export function commands(){
    return {focus,isEmpty:()=>!input.value.trim()&&!editor.doc.items.length&&!editor.doc.waiting.length,
      openModelPicker:(opts?:{visionHint?:boolean})=>toolbar.openModelPicker(opts),
      ownsImeKey:(e:KeyboardEvent)=>(e.target===input||e.target===editor.box)&&imeBlocks(e,editor.ime,performance.now())};
  }
</script>

<form id="composer" class="composer" bind:this={form} autocomplete="off" aria-label="发送消息"
  class:running class:beam class:drop={!!drag} class:drop-warn={!!drag&&dragWarn}
  onsubmit={e=>{e.preventDefault();void submit();}}>
  {#if beam}<span class="edge-track" aria-hidden="true"></span>{/if}
  <div aria-live="polite">
    {#each skills as skill}<button type="button" class="tag" aria-label={'本轮移除 '+skill}
      onclick={()=>{excluded.add(skill);skills=skills.filter(name=>name!==skill);update();}}>将使用：{skill} ×</button>{/each}
  </div>
  <div id="attach-bar" class="att-bar" role="status" hidden={!warning}>
    <span class="att-bar-text">{warning}</span>
    {#if warning}
      <span class="att-bar-actions">
        {#if canPath}<button type="button" class="btn att-bar-btn primary" onclick={()=>{editor.resolve('path');focus();}}>{waiting?'作为路径引用':'改为路径引用'}</button>{/if}
        <button type="button" class="btn att-bar-btn" onclick={()=>toolbar.openModelPicker({visionHint:true})}>换模型…</button>
        <button type="button" class="btn att-bar-btn" onclick={()=>{editor.resolve('remove');focus();}}>{waiting?'取消':'移除这些附件'}</button>
      </span>
    {/if}
  </div>
  {#if nominated.length}
    <div class="owner-tags" aria-label="点名能力">{#each nominated as entry,i}
      <button type="button" disabled={sending||!!lock} onclick={()=>dropMention(i)} title={entry.role.description}
        aria-label={'移除 '+entry.role.name}>{i===0?'主责':i<3?'协作':'超出上限'} · {entry.role.name} <span aria-hidden="true">×</span></button>
    {/each}</div>
  {/if}
  {#if speech.phase||speech.hint}
    <div class="voice-note" role="status">
      {#if speech.phase}
        <span class="voice-signal" aria-hidden="true">{#each [4,7,10,13,9,12,6,4] as h}<i style:height={2+Math.min(1,Math.sqrt(speech.rms)*2.7)*h+'px'}></i>{/each}</span>
        <span>{speech.phase} · {speech.elapsed} s</span><span>Esc 取消灰字</span>
      {/if}
      {#if speech.hint}<span>{speech.hint}</span>{/if}
      {#if speech.error}
        <button type="button" onclick={()=>dictation?.toggle()}>重试</button>
        <button type="button" onclick={()=>H.settings.open('voice')}>语音设置</button>
        <button type="button" aria-label="关闭语音提示" onclick={()=>dictation?.cancel()}>×</button>
      {/if}
    </div>
  {/if}
  <textarea id="input" bind:this={input} rows="2" name="message" aria-label="消息输入" spellcheck="false" aria-controls="popup" placeholder={lock?'':running?'…':botMode?'Bot':'VERNIER   ·   @   /'}></textarea>
  <div class="composer-drop" id="composer-drop" aria-hidden="true" hidden={!drag}>{drag}</div>
  <ComposerToolbar bind:this={toolbar} {trigger} {botMode} phase={speech.phase} toggleVoice={()=>dictation?.toggle()} {H} {epoch} locked={!!lock} pending={sending} {running} {disabled} {sendTitle}
    {scope} {reason} {delivery} {undo} {chooseScope} {focus} {revert} {noteOwners} project={pickProject}
    files={items=>editor.add(items)} show={mode=>dialogs.show(mode)}
    chooseDelivery={value=>{delivery=value;update();focus();}} permissionBusy={value=>{permission=value;update();}}/>
  <div class="popup" id="popup" role="listbox" aria-label="建议" hidden={!pop}>
    {#if pop}
      <div class="pop-title">{pop==='agent'?'SubAgent · 选择一项能力':pop==='slash'?'命令':'引用文件'}</div>
      {#each suggestions as item,i}
        <button type="button" class="pop-item" class:active={selected===i} role="option" aria-selected={selected===i}
          id={'pop-'+i} onmousedown={e=>e.preventDefault()} onclick={()=>choose(item)}>
          <span class="pop-main mono">{pop==='agent'?roleTitle(item.name||'')+' · '+item.name:pop==='slash'?'/'+item.name:item.path}</span><span class="pop-desc">{pop==='agent'?item.description?.split(/[。.!]/)[0]:pop!=='file'?item.description||'':item.name||''}</span>
        </button>
      {:else}<div class="pop-empty">{note}</div>{/each}
    {/if}
  </div>
</form>
<ComposerDialogs bind:this={dialogs} {H} {focus} {apply} {noteState} {capture} text={()=>input.value}/>
