// Coordinate the native textarea, Svelte chip surface, clipboard and local file processing.
import {flushSync,mount,unmount} from 'svelte';
import ComposerSurface from './ComposerSurface.svelte';
import {ComposerDocument,runs,sort,type Chip,type Pair,type Payload} from './composer-document.ts';
import {modelId,message,type Host} from './composer-host.ts';
import {modelCaps,blocked,budget,encode,imeBlocks,mimeOf,nextId,processImage,processVideo,restoreChips} from './composer-media.ts';
import {kindOf,classify,pasteFiles,pastedName,genericPasteName,chipKey,focusAfterRemove,backspaceToChip} from './composer-media.ts';

type Hooks={key?:(event:KeyboardEvent)=>void;change?:()=>void;detect?:()=>void;composition?:(active:boolean)=>void};
type Desktop=Window&{harnessDesktop?:{getPathForFile?(file:File):string}};

/** Distinguish real atomic nodes from Svelte block markers and Chromium's transient IME nodes. */
function chip(node:Node):node is HTMLElement {return node instanceof HTMLElement&&node.hasAttribute('data-att-id');}
const lengthOf=(node:Node)=>chip(node)?1:node.nodeType===8?0:node.textContent?.length||0;

/** Convert live browser ranges into one UTF-16 coordinate per character plus one per chip. */
function logical(box:HTMLElement,target:Node,at:number) {
  let pos=0;
  for(const [i,node] of [...box.childNodes].entries()){
    if(target===box&&at===i)break;
    if(node.contains(target)){
      if(chip(node))return pos+Number(at>0);
      const range=document.createRange();
      range.selectNodeContents(node);range.setEnd(target,at);
      return pos+range.toString().length;
    }
    pos+=lengthOf(node);
  }
  return pos;
}
/** Do not land a caret in a button label or compiler comment. */
function endpoint(box:HTMLElement,n:number):[Node,number] {
  for(const [i,node] of [...box.childNodes].entries()){
    const length=lengthOf(node);
    if(!length)continue;
    if(chip(node)&&!n)return [box,i];
    if(!chip(node)&&n<=length)return [node.firstChild||node,n];
    n-=length;
  }
  return [box,box.childNodes.length];
}
/** Desktop paths are optional and must come from the preload bridge. */
function desktopPath(file:File) {
  try{return (window as Desktop).harnessDesktop?.getPathForFile?.(file)||undefined;}
  catch{return undefined;}
}
/** Each mounted editor owns its own ranges, decoders, listeners and undo history. */
export function createEditor(H:Host,area:HTMLTextAreaElement,initial:ComposerDocument,inline:boolean,hooks:Hooks={},protectedReason='') {
  let doc=initial,disposed=false,rich=false,mirroring=false,range:Pair|undefined;
  if(inline)doc.fromNative(area.selectionStart,area.selectionEnd);
  const ime={composing:false,compositionEndAt:0};
  const caps=()=>modelCaps(H.state.models,modelId(H));
  const locked=()=>disposed||area.disabled||area.readOnly;
  const listeners=new AbortController(),options={signal:listeners.signal};
  const visible=new Set<Chip>();
  const component=mount(ComposerSurface,{target:area.parentElement!,anchor:area,props:{inline,remove,preview}});
  flushSync();
  const box=component.node();
  /** Release only view resources. A parked draft or undo snapshot still owns the original bytes. */
  function release(item:Chip) {
    if(item.url?.startsWith('blob:'))URL.revokeObjectURL(item.url);
    delete item.url;visible.delete(item);
  }
  /** Highlight only the chips inside the logical selection. */
  function highlight(){
    const positions=doc.positions(),[a,b]=doc.selection;
    box.querySelectorAll('[data-att-id]').forEach((el,i)=>el.toggleAttribute('data-selected',a<=positions[i]&&positions[i]<b));
  }
  /** Keep the last matching file visibly aligned with the caret without scrolling the page. */
  function markCaret(){
    const at=area.selectionStart;
    const index=at===area.selectionEnd?doc.items.findLastIndex(item=>item.textOffset===at):-1;
    const nodes=box.querySelectorAll<HTMLElement>('[data-att-id]');
    nodes.forEach((node,i)=>node.setAttribute('aria-current',i===index?'location':'false'));
    if(nodes[index]&&box.scrollHeight>box.clientHeight){
      const active=nodes[index].getBoundingClientRect(),bounds=box.getBoundingClientRect();
      box.scrollTop+=Math.max(0,active.bottom-bounds.bottom)+Math.min(0,active.top-bounds.top);
    }
  }
  /** Mirror affinity without resetting a native selection that already matches. */
  function place(backward=false) {
    const [a,b]=doc.nativeRange();
    if(area.selectionStart!==a||area.selectionEnd!==b)area.setSelectionRange(a,b);
    markCaret();
    if(!rich||ime.composing)return;
    highlight();
    if(document.activeElement!==box)return;
    const [left,right]=doc.selection.map(n=>endpoint(box,n));
    document.getSelection()?.setBaseAndExtent(...(backward?right:left),...(backward?left:right));
  }
  /** Adopt independent textarea selections before consulting possibly stale selectionchange events. */
  function read() {
    if(ime.composing||disposed)return;
    const [a,b]=doc.nativeRange();
    if(a!==area.selectionStart||b!==area.selectionEnd){
      doc.fromNative(area.selectionStart,area.selectionEnd);
      place();return;
    }
    const sel=document.getSelection();
    if(!rich||document.activeElement!==box||!sel?.rangeCount)return;
    const current=sel.getRangeAt(0);
    if(!box.contains(current.startContainer)||!box.contains(current.endContainer))return;
    doc.select(logical(box,current.startContainer,current.startOffset),logical(box,current.endContainer,current.endOffset));
    const [start,end]=doc.nativeRange();
    if(area.selectionStart!==start||area.selectionEnd!==end)area.setSelectionRange(start,end);
    highlight();
  }
  /** Restore the visible editing host, also for callers that focus the hidden textarea. */
  function focus(){
    if(disposed||area.disabled)return;
    if(area.selectionStart!==doc.nativeRange()[0]||area.selectionEnd!==doc.nativeRange()[1])
      doc.fromNative(area.selectionStart,area.selectionEnd);
    (rich?box:area).focus({preventScroll:true});
    place();
  }
  /** The editor is the only owner of the DOM projection, never of the host's send operation. */
  function render(rebuild=false) {
    if(disposed||ime.composing)return;
    const focused=document.activeElement===box||document.activeElement===area;
    if(area.value!==doc.text)area.value=doc.text;
    for(const item of visible)if(!doc.items.includes(item))release(item);
    for(const item of doc.items){
      visible.add(item);
      if(!item.url&&item.kind==='image'&&item.dataBase64)item.url=H.base64Url(item.dataBase64,item.mime!);
      if(!item.url&&item.kind==='video'&&item.frames?.length)item.url=H.base64Url(item.frames[0].dataBase64,item.frames[0].mime);
    }
    rich=doc.items.some(x=>x.kind==='image'&&x.textOffset!=null);
    area.classList.toggle('inline-source',rich);
    if(rich)area.tabIndex=-1;else area.removeAttribute('tabindex');
    flushSync(()=>component.render(rich?runs(doc.text,doc.items):[...doc.items],rich,locked(),caps(),rebuild));
    place();
    if(focused&&document.activeElement!==(rich?box:area))focus();
  }
  /** Notify host textarea consumers once, including for an attachment-only change. */
  function changed(notify=true,rebuild=false) {
    if(disposed)return;
    doc.commit();
    render(rebuild);
    if(notify){
      mirroring=true;
      try {area.dispatchEvent(new Event('input',{bubbles:true}));}finally{mirroring=false;}
    }
    hooks.change?.();
  }
  /** Synchronize explicit value assignments from host integrations. */
  function syncNative() {
    if(mirroring||ime.composing||disposed)return;
    if(area.value!==doc.text)doc.setText(area.value,range,true);
    range=undefined;
    if(!rich||area.selectionStart!==doc.nativeRange()[0]||area.selectionEnd!==doc.nativeRange()[1])
      doc.fromNative(area.selectionStart,area.selectionEnd);
  }
  /** Return to the remaining sibling or the active input after chip deletion. */
  function remove(item:Chip) {
    const i=doc.items.indexOf(item);
    if(i<0||locked()||ime.composing)return;
    const next=focusAfterRemove(i,doc.items.length);
    doc.checkpoint();doc.items.splice(i,1);
    if(item.textOffset==null&&item.token&&/^@图片[1-9]\d*$/.test(item.token))
      doc.text=doc.text.replace(new RegExp(item.token+'(?!\\d) ?','g'),'');
    doc.fromNative(area.selectionStart);
    changed();
    if(next>=0&&!inline)box.querySelectorAll<HTMLButtonElement>('.composer-preview')[next]?.focus();
    else focus();
  }
  /** Preview sent bytes and clean temporary frame URLs when the lightbox closes. */
  function preview(item:Chip) {
    const media=doc.items.filter(x=>x.kind!=='file'&&x.status==='ready');
    if(!media.includes(item))return;
    const urls:string[]=[];
    const temp=(url:string)=>{if(url.startsWith('blob:'))urls.push(url);return url;};
    H.lightbox(media.map(x=>({kind:x.kind,name:x.name,caption:x.name,
      src:x.kind==='image'?x.url:x.file?temp(URL.createObjectURL(x.file)):null,poster:x.url,
      frames:x.frames?.map(f=>({atSec:f.atSec,src:temp(H.base64Url(f.dataBase64,f.mime))}))})),media.indexOf(item),
      {onRemove:i=>remove(media[i]),onClose:()=>{urls.forEach(url=>URL.revokeObjectURL(url));focus();}});
  }
  /** Commit a browser-owned composition in one operation, ignoring compiler anchors. */
  function commitRich(){
    let text='';
    const keep:Chip[]=[];
    for(const child of box.childNodes){
      if(chip(child)){
        const item=doc.items.find(x=>x.id===child.dataset.attId);
        if(item)keep.push(item);
      } else if(child.nodeType!==8)text+=child.textContent||'';
    }
    if(ime.composing){area.value=text;return;}
    const old=doc.snapshot();
    doc.checkpoint();
    doc.items=keep;doc.text=text;
    for(const item of keep)if(item.textOffset!=null){
      const node=box.querySelector<HTMLElement>('[data-att-id="'+item.id+'"]')!;
      item.textOffset=logical(box,node,0)-keep.indexOf(item);
    }
    const selection=document.getSelection();
    if(selection?.focusNode&&box.contains(selection.focusNode))doc.select(logical(box,selection.focusNode,selection.focusOffset));
    else doc.select(Math.min(old.selection[0]+text.length-old.text.length,text.length+keep.length));
    changed(true,true);
  }
  /** End outstanding preedit on the outgoing document before any conversation switch. */
  function finishComposition(){
    if(!ime.composing)return;
    ime.composing=false;ime.compositionEndAt=performance.now();
    if(rich)commitRich();else{syncNative();changed(false);}
    hooks.composition?.(false);
  }
  /** Resolve late decodes only against the document that accepted the file. */
  async function prepare(item:Chip,owner:ComposerDocument) {
    try{
      const fields=await (item.kind==='image'?(H.attach?.processImage??processImage)(item.file!):
        (H.attach?.processVideo??processVideo)(item.file!,caps()));
      Object.assign(item,fields,{status:'ready'});
      if(item.kind==='video'&&!item.frames?.length&&!item.original)item.kind='file';
      const error=budget(owner.items.filter(x=>x!==item),item);
      if(error)throw new Error(error);
      if(!disposed&&owner.items.includes(item)&&item.kind==='file')H.toast('视频无法抽取关键帧，改为文件路径引用','info');
    } catch(error) {
      item.status='failed';
      if(!owner.items.includes(item)||disposed)return;
      owner.items.splice(owner.items.indexOf(item),1);
      H.toast(message(error),'warning',item.path?{action:{label:'作为路径引用',run:()=>{
        if(doc===owner&&!locked())path(item.path!,item.textOffset);
      }}}:undefined);
    }
    if(!disposed&&doc===owner&& !ime.composing){render();hooks.change?.();}
  }
  /** Insert a project reference after completion or explicit media conversion. */
  function path(value:string,at=area.selectionStart) {
    if(locked()||doc.items.some(x=>x.kind==='file'&&x.path===value))return;
    const item:Chip={kind:'file',path:value,id:nextId(),textOffset:at,status:'ready'};
    const issue=budget(doc.items,item);
    if(issue){H.toast(issue,'warning');return;}
    doc.checkpoint();doc.items.push(item);sort(doc.text,doc.items);doc.fromNative(area.selectionStart);
    changed();
  }
  /** Process the entire transfer as one undoable edit, including mixed text and files. */
  function add(files:File[],plain='',pasted=false) {
    if(locked()||ime.composing||H.automation?.isActive())return;
    if(protectedReason&&files.length){H.toast(protectedReason,'warning');return;}
    read();syncNative();
    const c=caps(),added:Chip[]=[],waiting:Chip[]=[];
    for(const file of files){
      const mime=mimeOf(file),local=desktopPath(file);
      const kind=kindOf(file),decision=classify(kind,!!local,c);
      if(decision==='reject'){H.toast('无法获取本地路径，请在桌面版中使用或用 @ 引用项目内文件','warning');continue;}
      const name=pasted&&kind==='image'&&genericPasteName(file.name)?pastedName(new Date(),mime):file.name;
      const all=[...doc.items,...doc.waiting,...added,...waiting];
      if(kind==='file'&&all.some(x=>x.path===local&&x.kind==='file'))continue;
      const item:Chip={id:nextId(),kind,path:local,mime,name,file,sizeBytes:file.size,status:kind==='file'?'ready':'processing'};
      const issue=budget(all,item);
      if(issue){H.toast(issue,'warning');continue;}
      if(kind==='image'){
        let n=1;
        while(all.some(x=>x.token==='@图片'+n)||new RegExp('@图片'+n+'(?!\\d)').test(doc.text+plain))n++;
        item.token='@图片'+n;
      }
      if(decision==='prompt-model'||decision==='prompt-path'){
        if(inline)H.toast('当前模型不支持此附件，请切换模型后重试','warning');else waiting.push(item);
      }else added.push(item);
    }
    if(!plain&&!added.length&&!waiting.length)return;
    doc.replace(plain.replace(/\r\n?/g,'\n'),added,waiting);
    changed();focus();
    for(const item of added)if(item.status==='processing')void prepare(item,doc);
  }
  /** Waiting files retain their original anchor while a new model is being selected. */
  function resolve(action:'retry'|'path'|'remove') {
    if(locked())return;
    const pending=doc.waiting.length>0;
    const list=pending?doc.waiting:blocked(doc.items,caps());
    if(!list.length)return;
    if(action==='retry'&&(!pending||!list.every(item=>caps().vision||item.kind==='video'&&caps().nativeVideoScope)))return;
    doc.checkpoint();
    if(pending)doc.waiting=[];
    else doc.items=doc.items.filter(x=>!list.includes(x));
    for(const item of list){
      if(action==='retry'){doc.items.push(item);void prepare(item,doc);}
      if(action==='path'){
        if(item.path)doc.items.push({id:nextId(),kind:'file',path:item.path,status:'ready',textOffset:item.textOffset});
        else if(!pending)doc.items.push(item);
        else H.toast(item.name+' 没有本地路径，已取消','warning');
      }
    }
    sort(doc.text,doc.items);doc.fromNative(area.selectionStart);changed();
  }
  /** Drop at the pointer instead of a stale native selection. */
  function dropAt(e:DragEvent) {
    if(locked()||ime.composing)return;
    // A drop can arrive before selectionchange. Resolve the latest selection in both hosts first.
    read();
    const target=rich?box:area,{clientX:x,clientY:y}=e;
    const bounds=target.getBoundingClientRect();
    if(!bounds.width||x<bounds.left||x>bounds.right||y<bounds.top||y>bounds.bottom)return;
    const part=rich?document.elementFromPoint?.(x,y)?.closest<HTMLElement>('.ordered-fragment,[data-att-id]'):null;
    // Hit testing blank space otherwise returns the nearest glyph, possibly on a different line.
    if(rich&&part?.parentElement!==box)return;
    if(part&&part.hasAttribute('data-att-id')){
      const rect=part.getBoundingClientRect();
      doc.select(logical(box,part,Number((x>rect.left+rect.width/2)!==(getComputedStyle(box).direction==='rtl'))));
    }else{
      const hit=document.caretPositionFromPoint?.(x,y);
      if(!hit||!target.contains(hit.offsetNode))return;
      if(rich)doc.select(logical(box,hit.offsetNode,hit.offset));else doc.fromNative(hit.offset);
    }
    place();
  }
  /** Handle only editor shortcuts. Host send and Escape remain owned by their original form. */
  function key(e:KeyboardEvent){
    if(locked()||imeBlocks(e,ime,performance.now())||e.defaultPrevented)return;
    read();
    if((e.ctrlKey||e.metaKey)&&!e.altKey&&/^[zy]$/i.test(e.key)){
      if(doc.history(e.shiftKey||e.key.toLowerCase()==='y'?1:-1)){e.preventDefault();changed();}
      return;
    }
    if(e.currentTarget===box){
      const target=(e.target as Element).closest<HTMLElement>('[data-att-id]');
      const i=doc.items.findIndex(x=>x.id===target?.dataset.attId);
      if(i>=0){
        const command=chipKey(e.key,i,doc.items.length);
        if(!command)return;
        e.preventDefault();
        if(command.type==='input')focus();
        if(command.type==='preview')preview(doc.items[i]);
        if(command.type==='remove')remove(doc.items[i]);
        if(command.type==='focus')box.querySelectorAll<HTMLButtonElement>('.composer-preview,.att-chip:is(button)')[command.index]?.focus();
        return;
      }
      const [a,b]=doc.selection,positions=doc.positions(),left=['ArrowLeft','Backspace'].includes(e.key);
      if(!e.ctrlKey&&!e.metaKey&&!e.altKey){
        if(!e.shiftKey&&b===a+1&&positions.includes(a)&&['Enter',' '].includes(e.key)){
          e.preventDefault();preview(doc.items[positions.indexOf(a)]);return;
        }
        if(['Backspace','Delete'].includes(e.key)&&(a!==b||positions.includes(left?a-1:b))){
          e.preventDefault();
          if(a===b)doc.select(left?a-1:a,left?b:b+1);
          doc.replace('');changed();return;
        }
        if(['ArrowLeft','ArrowRight'].includes(e.key)&&a===b&&positions.includes(left?a-1:b)){
          e.preventDefault();const dest=left?a-1:b+1;doc.select(e.shiftKey?a:dest,dest);place(left);return;
        }
      }
      if(inline&&['Enter','Escape'].includes(e.key)){
        if(e.key==='Enter'&&performance.now()-ime.compositionEndAt<60){e.preventDefault();return;}
        const event=new KeyboardEvent('keydown',{key:e.key,cancelable:true,ctrlKey:e.ctrlKey,altKey:e.altKey,shiftKey:e.shiftKey,metaKey:e.metaKey});
        if(!area.dispatchEvent(event)){e.preventDefault();e.stopPropagation();}
        return;
      }
    } else if(!rich&&e.key==='Backspace'&&backspaceToChip(area.value,area.selectionStart,area.selectionEnd,doc.items.length)){
      e.preventDefault();[...box.querySelectorAll<HTMLButtonElement>('button:not(.att-x)')].at(-1)?.focus();return;
    }
    hooks.key?.(e);
  }
  /** Prevent formatted insertions and delete chip labels only as whole nodes. */
  function before(e:InputEvent) {
    if(ime.composing||e.isComposing)return;
    if(locked()){e.preventDefault();return;}
    read();
    const type=e.inputType;
    if(type==='historyUndo'||type==='historyRedo'){
      if(doc.history(type==='historyUndo'?-1:1)){e.preventDefault();changed();}
      return;
    }
    if(e.target===area){
      range=[area.selectionStart,area.selectionEnd];
      if(type==='deleteContentBackward'&&range[0]===range[1])range[0]=Math.max(0,range[0]-1);
      return;
    }
    e.preventDefault();
    if(type.startsWith('delete')){
      const target=e.getTargetRanges?.()[0];
      if(target)doc.select(logical(box,target.startContainer,target.startOffset),logical(box,target.endContainer,target.endOffset));
      doc.replace('');
    }else if(type==='insertText'||type==='insertReplacementText')doc.replace(e.data||'');
    else if(type==='insertParagraph'||type==='insertLineBreak')doc.replace('\n');
    else return;
    changed();
  }
  for(const node of [area,box] as HTMLElement[]){
    node.addEventListener('keydown',key,options);
    node.addEventListener('beforeinput',before,options);
    node.addEventListener('compositionstart',()=>{
      read();range=[area.selectionStart,area.selectionEnd];ime.composing=true;hooks.composition?.(true);
    },options);
    node.addEventListener('compositionend',finishComposition,options);
    node.addEventListener('paste',event=>{
      const files=pasteFiles(event.clipboardData);
      if(files.length||node===box){
        event.preventDefault();event.stopPropagation();
        add(files,event.clipboardData?.getData('text/plain')||'',true);
      }
    },options);
    node.addEventListener('click',()=>{read();hooks.detect?.();},options);
    node.addEventListener('keyup',e=>{if(e.key.startsWith('Arrow')||['Home','End'].includes(e.key)){read();hooks.detect?.();}},options);
  }
  area.addEventListener('input',()=>{if(!mirroring&&!ime.composing){syncNative();changed(false);}},options);
  area.addEventListener('selectionchange',markCaret,options);
  area.addEventListener('focus',()=>{if(rich)focus();},options);
  box.addEventListener('input',e=>{if(e.target===box&&rich)commitRich();},options);
  document.addEventListener('selectionchange',()=>{if(document.activeElement===box)read();},options);
  const observer=new MutationObserver(()=>{if(!disposed)render();});
  observer.observe(area,{attributes:true,attributeFilter:['disabled','readonly']});
  if(inline){
    const parent=area.closest<HTMLElement>('.inline-edit')||area.parentElement!;
    parent.addEventListener('dragover',e=>{if(e.dataTransfer?.types.includes('Files')){e.preventDefault();e.stopPropagation();}},options);
    parent.addEventListener('drop',e=>{
      if(!e.dataTransfer?.files.length)return;
      e.preventDefault();e.stopPropagation();dropAt(e);add([...e.dataTransfer.files]);
    },options);
  }
  render();
  return {box,focus,render,changed,read,ime,add,resolve,path,dropAt,syncNative,finishComposition,caps,
    get doc(){return doc;},reset(next:ComposerDocument){doc=next;range=undefined;render(true);},
    dispose(){disposed=true;listeners.abort();observer.disconnect();visible.forEach(release);area.classList.remove('inline-source');
      area.removeAttribute('tabindex');void unmount(component);}};
}
export type Editor=ReturnType<typeof createEditor>;

/** Preserve host-owned protected attachments with undefined, and explicit removals with an empty list. */
export function bindInlineEdit(H:Host,area:HTMLTextAreaElement,attachments:Payload[]=[]) {
  let items:Chip[]=[],issue='',closed=false;
  try{items=restoreChips(attachments);}catch(error){issue=message(error);}
  const editor=createEditor(H,area,new ComposerDocument(area.value,items),true,{},issue);
  return {hasAttachments:()=>!closed&&!!editor.doc.items.length,
    payload(){
      if(closed||issue||!attachments.length&&!editor.doc.items.length)return undefined;
      editor.syncNative();return encode(editor.doc.items,editor.doc.text,editor.caps());
    },
    dispose(){if(!closed)editor.dispose();closed=true;}};
}
