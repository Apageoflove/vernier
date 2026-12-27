export type VoiceSettings={
  protocol:'dashscope'|'transcriptions';model:string;endpoint:string;vocabulary:string;dictionary:string;shortcut:string;hold:boolean;autoSend:boolean;clean:boolean;polish:boolean;
  monthly:boolean;price:number;limit:number;offset:number;expires:string;warn:number;critical:number;stop:boolean;
  disfluency_removal_enabled:boolean;punctuation_prediction_enabled:boolean;semantic_punctuation_enabled:boolean;
  inverse_text_normalization_enabled:boolean;heartbeat:boolean;
};
export type Usage={seconds:number;bytes:number;calls:number;estimated:number;successes:number;timeouts:number;failures:number};
export type VoiceView={settings:VoiceSettings;mask:string;source:string;canImport:boolean;fingerprint:string;model:string;
  today:Usage;week:Usage;month:Usage;total:Usage;billable:number;estimatedCny:number|null;period:string;remaining:number;used:number;expired:boolean;
  recent:{started:number;ended:number;bytes:number;firstMs:number|null;official:number|null;state:string;clientSeconds:number}[]};
export type VoiceEvent={id:string;type:'ready'|'partial'|'final'|'finishing'|'done'|'error'|'warn';message?:string;text?:string;code?:string};
export type VoiceBridge={
  command:(action:string,arg?:object)=>Promise<VoiceView & {error?:string;id:string;file?:string}>;
  listen:(fn:(e:VoiceEvent)=>void)=>()=>void;
  pcm:(id:string,bytes:Uint8Array)=>void;
};
export const voice=()=> (window as unknown as {harnessDesktop?:{voice?:VoiceBridge}}).harnessDesktop?.voice;
export const duration=(n:number)=>n<60?Number(n.toFixed(2))+' 秒':Math.floor(n/60)+' 分 '+Math.floor(n%60)+' 秒';
export const traffic=(n:number)=>(n/1048576).toFixed(3)+' MB';
export function cleanSpeech(value:string,dictionary:string){
  // Match only isolated fillers. Quoted strings, code, structured numbers and ordinary clauses keep their meaning.
  const rules=dictionary.split(/\r?\n/).filter(l=>l.trim()).map(l=>l.split('=').map(s=>s.trim())).filter(([a,b])=>a&&b);
  return value.split(/(\x60[^\x60]*\x60|https?:\/\/[^\s，。]+|“[^”]*”|"[^"]*")/g).map((part,i)=>{
    if(i%2)return part;
    let text=part.replace(/(^|[，,。！？!?、；;：:\n])[\t ]*(?:(?:嗯+|呃+|啊+|那个|就是说|然后呢)(?:[，,、；;。]+[\t ]*|$))+/gu,'$1')
      .replace(/(^|[，,。！？!?\s])((?:我|你|请|把|要|这|那|它|在))\2{2,}/gu,'$1$2')
      .replace(/(^|[，,。！？!?\s])(我们|请把|需要|帮我)[，,、]\2/gu,'$1$2')
      .replace(/([，,。！？!?、；;])\1+/gu,'$1');
    for(const [src,dest] of rules){
      const escaped=src.replace(/[.*+?^$()|[\]\\{}]/g,'\\$&');
      const word=new RegExp((/^\w/.test(src)?'(?<![a-zA-Z0-9_])':'')+escaped+(/\w$/.test(src)?'(?![a-zA-Z0-9_])':''),'giu');
      text=text.replace(word,()=>dest);
    }
    return text.replace(/([\p{Script=Han}]) *([A-Za-z0-9])/gu,'$1 $2')
      .replace(/([a-zA-Z0-9]) *([\p{Script=Han}])/gu,'$1 $2').replace(/ +([，。！？；、])/g,'$1');
  }).join('').trim();
}
export function previewParts(text:string,at:number,partial:string){
  return [text.slice(0,at),partial,text.slice(at)] as const;
}
export function shortcut(e:KeyboardEvent){
  return [e.ctrlKey?'Ctrl':'',e.altKey?'Alt':'',e.shiftKey?'Shift':'',e.key.toUpperCase()].filter(Boolean).join('+');
}
/** Clone layout only while provisional text exists. The editor and its undo stack never see interim hypotheses. */
export function mirror(area:HTMLTextAreaElement,box:HTMLElement,at:number,partial:string){
  const rich=area.classList.contains('inline-source'),source=rich?box:area;
  const layer=document.createElement('div'),draft=document.createElement('span');
  layer.className='voice-mirror';layer.setAttribute('aria-hidden','true');layer.inert=true;
  draft.className='voice-partial';draft.textContent=partial;
  if(rich){
    let n=0;
    for(const child of Array.from(box.children)){
      const run=child.cloneNode(true) as HTMLElement;
      for(const el of [run,...run.querySelectorAll('[id]')])el.removeAttribute('id');
      if(run.classList.contains('ordered-fragment')){
        const value=run.textContent||'';
        if(!draft.parentNode&&at<=n+value.length){
          const [a,,b]=previewParts(value,at-n,partial);
          run.replaceChildren(a,draft,b);
        }
        n+=value.length;
      }
      layer.append(run);
    }
    if(!draft.parentNode)layer.append(draft);
  }else{
    const [a,,b]=previewParts(area.value,at,partial);
    layer.append(a,draft,b+'\u200b');
  }
  source.after(layer);
  const saved=source.style.minHeight;
  function sync(){
    const s=getComputedStyle(source);
    for(const name of ['font','font-kerning','font-feature-settings','letter-spacing','line-height','padding','border','box-sizing','text-align','text-indent','white-space','word-break','overflow-wrap','tab-size','direction'])
      layer.style.setProperty(name,s.getPropertyValue(name));
    layer.style.left=source.offsetLeft+'px';layer.style.top=source.offsetTop+'px';
    layer.style.width=source.offsetWidth+'px';
    layer.style.height='auto';
    const h=Math.min(layer.scrollHeight,Math.round(innerHeight*.4));
    source.style.minHeight=h+'px';
    layer.style.height=source.offsetHeight+'px';
    layer.scrollTop=source.scrollTop;
    const delta=draft.getBoundingClientRect().bottom-layer.getBoundingClientRect().bottom;
    if(delta>0)layer.scrollTop+=Math.ceil(delta);
  }
  source.classList.add('voice-covered');sync();
  const scroll=()=>{layer.scrollTop=source.scrollTop;layer.scrollLeft=source.scrollLeft;};
  source.addEventListener('scroll',scroll);
  const ro=new ResizeObserver(sync);ro.observe(source);
  return ()=>{ro.disconnect();source.removeEventListener('scroll',scroll);layer.remove();source.classList.remove('voice-covered');source.style.minHeight=saved;};
}
