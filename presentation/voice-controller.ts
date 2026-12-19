import {voice,mirror,shortcut,cleanSpeech,type VoiceEvent,type VoiceSettings} from './voice.ts';
import type {Editor} from './composer-editor.ts';
import {modelId,type Host} from './composer-host.ts';

type State={phase:string;hint:string;elapsed:number;rms:number;error:boolean};
export function voiceController(H:Host,area:HTMLTextAreaElement,editor:Editor,enabled:()=>boolean,
  publish:(s:State)=>void,submit:()=>void){
  const api=voice();
  if(!api)return;
  let phase='',hint='',rms=0,since=0,id='',generation=0,writing=false,held='',timer=0,waiting=false;
  let opts:VoiceSettings,partial='',inserted='',start=0,uncover:(()=>void)|undefined;
  let stream:MediaStream|undefined,context:AudioContext|undefined,node:AudioWorkletNode|undefined;
  let key='Alt+V',hold=false;
  const paint=(error=false)=>publish({phase,hint,rms,error,elapsed:since?Math.floor((Date.now()-since)/1000):0});
  function clear(){uncover?.();uncover=undefined;partial='';}
  function release(){
    stream?.getTracks().forEach(t=>t.stop());stream=undefined;
    node?.disconnect();node?.port.close();node=undefined;
    void context?.close().catch(()=>{});context=undefined;
    clearInterval(timer);rms=0;
  }
  function cancel(message=''){
    const previous=id;
    generation++;clear();release();phase='';hint=message;id=held='';since=0;waiting=false;paint(!!message);
    if(previous)void api?.command('cancel',{id:previous}).catch(()=>{});
  }
  function insert(text:string){
    clear();
    const next=opts.clean?cleanSpeech(text,opts.dictionary):text;
    if(!next)return;
    writing=true;
    try{
      editor.doc.fromNative(start+inserted.length);
      editor.doc.replace(next);inserted+=next;editor.changed();editor.focus();
    }finally{writing=false;}
  }
  async function complete(e:VoiceEvent){
    const current=generation;
    release();id='';
    if(e.code==='cancel'){cancel();return;}
    if(partial&&(!e.message||e.code==='quota'||e.code==='silence'))insert(partial);
    clear();
    if(e.message){cancel(e.message);return;}
    if(opts.polish&&inserted){
      phase='润色中';paint();
      try{
        const model=modelId(H);
        if(!model||!H.state.models.some(m=>m.id===model))throw Error();
        const r=await H.api.skillSettings('prompt-optimize',{modelId:model,text:inserted,voicePolish:true,confirmBilling:true});
        if(current!==generation)return;
        if(!r.text||r.reason||r.modelId!==model||!enabled())throw Error();
        if(r.text!==inserted){
          writing=true;
          try{editor.doc.fromNative(start,start+inserted.length);editor.doc.replace(r.text);editor.changed();editor.focus();}
          finally{writing=false;}
        }
      }catch{if(current===generation)cancel('润色未完成，已保留本地听写稿');return;}
    }
    const send=!!inserted&&(waiting||opts.autoSend)&&enabled();
    cancel();if(send)submit();
  }
  async function capture(){
    const current=generation;
    try{
      if(!navigator.mediaDevices?.getUserMedia){cancel('当前环境无法使用麦克风，请检查系统权限');return;}
      const source=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
      if(current!==generation||phase!=='连接中'){source.getTracks().forEach(t=>t.stop());return;}
      stream=source;
      const ctx=context=new AudioContext({latencyHint:'interactive'});
      await Promise.all([ctx.resume(),ctx.audioWorklet.addModule('/assets/voice-capture.js')]);
      if(current!==generation||phase!=='连接中')return;
      const processor=node=new AudioWorkletNode(ctx,'vernier-pcm',{numberOfOutputs:0});
      processor.port.onmessage=({data})=>{
        if(current!==generation)return;
        if(data.done){release();void api?.command('stop',{id});return;}
        if(data.pcm){api?.pcm(id,new Uint8Array(data.pcm));rms=data.rms;paint();}
      };
      processor.onprocessorerror=()=>{if(current===generation)cancel('音频处理异常，请重试');};
      source.getAudioTracks()[0].onended=()=>{if(current===generation)cancel('麦克风已断开，请重新连接');};
      ctx.createMediaStreamSource(source).connect(processor);
      since=Date.now();phase='听写中';paint();
    }catch(e){
      if(current!==generation)return;
      const name=(e as Error).name;
      cancel(name==='NotAllowedError'?'请在 Windows 隐私设置中允许桌面应用使用麦克风':
        name==='NotFoundError'?'未找到麦克风，请检查设备':'麦克风不可用，请检查占用、权限和音频模块');
    }
  }
  function receive(e:VoiceEvent){
    if(!id||id!==e.id)return;
    if(!enabled()||editor.ime.composing){cancel();return;}
    if(e.type==='ready'&&phase==='连接中')void capture();
    if(e.type==='partial'){
      clear();partial=e.text||'';
      uncover=mirror(area,editor.box,start+inserted.length,partial);
    }
    if(e.type==='final')insert(e.text||'');
    if(e.type==='warn'){hint=e.message||'';paint();}
    if(e.type==='finishing'){release();phase='收尾中';paint();}
    if(e.type==='done'||e.type==='error')void complete(e);
  }
  async function begin(){
    if(!api||!enabled()||editor.ime.composing||phase||document.querySelector('dialog[open]'))return;
    editor.read();editor.focus();
    start=editor.doc.nativeRange()[0];inserted='';hint='';phase='连接中';paint();
    const current=++generation;
    try{
      const view=await api.command('view');
      if(generation!==current)return;
      if(view.error){cancel(view.error);return;}
      opts=view.settings;
      const result=await api.command('begin');
      if(current!==generation){if(result.id)void api.command('cancel',{id:result.id});return;}
      if(result.error){cancel(result.error);return;}
      id=result.id;
    }catch{if(current===generation)cancel('无法连接桌面语音服务');}
  }
  function stop(){
    if(phase==='连接中'){cancel();return;}
    if(phase!=='听写中')return;
    phase='收尾中';paint();
    stream?.getTracks().forEach(t=>t.stop());
    node?.port.postMessage('flush');
    const current=generation;
    timer=window.setTimeout(()=>{if(current===generation&&node){release();void api?.command('stop',{id});}},180);
  }
  function toggle(){if(phase)stop();else void begin();}
  function down(e:KeyboardEvent){
    if(e.isComposing||editor.ime.composing||e.metaKey||e.keyCode===229)return;
    const esc=phase&&e.key==='Escape';
    if(!esc&&(shortcut(e)!==key||!enabled()||document.querySelector('dialog[open]')||
      (e.target instanceof HTMLElement&&e.target.matches('input,textarea,[contenteditable=true]')&&e.target!==area&&e.target!==editor.box)))return;
    e.preventDefault();e.stopImmediatePropagation();
    if(e.repeat)return;
    if(esc)cancel();else if(hold){if(!phase){held=e.code;void begin();}}else toggle();
  }
  function up(e:KeyboardEvent){if(held&&e.code===held){held='';stop();}}
  function refresh(){
    try{
      const v=JSON.parse(localStorage.getItem('vernier.voice.shortcut')||'{}');
      key=v.key||'Alt+V';hold=v.hold===true;
    }catch{key='Alt+V';}
  }
  const blur=()=>{if(held)stop();};
  const hide=()=>{if(document.hidden)cancel();};
  const edited=()=>{if(phase&&!writing)cancel();};
  const off=api.listen(receive);
  refresh();
  window.addEventListener('vernier:voice-settings',refresh);
  window.addEventListener('keydown',down,true);window.addEventListener('keyup',up,true);
  window.addEventListener('blur',blur);window.addEventListener('pagehide',cancelOnHide);
  document.addEventListener('visibilitychange',hide);
  function cancelOnHide(){cancel();}
  return {toggle,cancel,edited,get active(){return !!phase;},send(){waiting=true;stop();},
    dispose(){
      cancel();off();window.removeEventListener('vernier:voice-settings',refresh);
      window.removeEventListener('keydown',down,true);window.removeEventListener('keyup',up,true);
      window.removeEventListener('blur',blur);window.removeEventListener('pagehide',cancelOnHide);
      document.removeEventListener('visibilitychange',hide);
    }};
}
