// Typed host-facing media policy, wire projection and bounded local decoders.
import type {Chip,Payload,Frame} from './composer-document.ts';

export type Model = {
  id:string; label?:string; providerId?:string; source?:string; vision?:boolean; video?:boolean;
  api?:string; nativeVideoScope?:string; reasoning?:boolean; toolCall?:boolean;
  contextWindow?:number; contextWindowKnown?:boolean; contextWindowSource?:string;
  supportedReasoningLevels?:string[]; reasoningSpec?:{supported?:string[];source?:string;defaultLevel?:string};
};
const MB=1024*1024;
export const LIMITS={maxAttachments:20,maxMedia:10,maxPictures:20,maxVideos:2,maxImageBytes:20*MB,
  totalBase64:14*MB,targetBase64:1.5*MB,hardBase64:4.5*MB,maxEdge:2000,minEdge:768,
  nativeVideoBase64:2*MB,maxVideoBytes:100*MB,frameBase64:2_000_000,frameTimeoutMs:3000,imeGraceMs:30};
export const IMAGE_MIMES=['image/png','image/jpeg','image/webp','image/gif'];
export const VIDEO_MIMES=['video/mp4','video/webm','video/quicktime','video/x-m4v'];
const extensions:Record<string,string>={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',
  gif:'image/gif',bmp:'image/bmp',heic:'image/heic',avif:'image/avif',mp4:'video/mp4',mov:'video/quicktime',
  webm:'video/webm',m4v:'video/x-m4v',avi:'video/x-msvideo',mkv:'video/x-matroska'};
let serial=0;
/** Keep identities unique across main and rewind editors. */
export function nextId(){return 'att-'+ ++serial;}
/** Resolve the desktop file extension only when Chromium supplies no MIME type. */
export function mimeOf(file:File){return file.type||extensions[file.name.split('.').pop()?.toLowerCase()||'']||'';}
/** Keep the model capability test independent of file decoding. */
export function modelCaps(models:Model[],id?:string|null) {
  const model=models.find(m=>m.id===id);
  return {known:!!model,vision:!model||!!model.vision,video:!!model?.video,id:id||null,label:model?.label||id||'默认模型',
    ...(model?.api==='openai-completions'&&model.video&&model.nativeVideoScope?{nativeVideoScope:model.nativeVideoScope}:{})};
}
export type Caps=ReturnType<typeof modelCaps>;
/** Only use model-specific upper rungs when the selected catalog entry provides them. */
export function ladderFor(model?:Model|null) {
  if(model?.reasoning===false)return ['off'];
  const supported=model?.reasoningSpec?.supported;
  if(Array.isArray(supported)&&supported.length)return [...new Set(supported)];
  const reported=model?.supportedReasoningLevels;
  const levels=new Set((Array.isArray(reported)?reported:[]).map(level=>String(level).toLowerCase())
    .filter(level=>!['default','none','off'].includes(level)));
  return levels.size?['off',...levels]:['off','low','medium','high'];
}
/** Turn restrictions are attached to a single draft, independent of session permissions. */
export function scopeInfo(scope:string) {
  if(!['read','main','read-main'].includes(scope))return null;
  const read=scope.includes('read'),main=scope.includes('main');
  return {label:[read&&'本次只读',main&&'只用主线'].filter(Boolean).join(' · '),
    hint:(read?'禁止写入项目和执行命令，仍可能联网。':'')+(main?'由主线处理，不分派子代理。':'')};
}
/** Guard the confirmation key even when the platform has already fired compositionend. */
export function imeBlocks(event:KeyboardEvent,state:{composing:boolean;compositionEndAt:number},now:number) {
  return !!(event.isComposing||event.keyCode===229||state.composing||
    event.key==='Enter'&&state.compositionEndAt>0&&now-state.compositionEndAt<LIMITS.imeGraceMs);
}
/** Summarize video duration in the format consumed by sent message bubbles. */
export function formatDuration(seconds:number) {
  const n=Math.max(0,Math.round(seconds||0));
  return [Math.floor(n/3600),Math.floor(n/60)%60,n%60].slice(n>=3600?0:1)
    .map((v,i)=>i?String(v).padStart(2,'0'):v).join(':');
}
/** Render binary rather than decimal units to match the upload budgets. */
export function formatBytes(bytes:number) {
  return bytes>=MB?Number((bytes/MB).toFixed(1))+' MB':bytes>=1024?Math.round(bytes/1024)+' KB':bytes+' B';
}
/** Include both frames and any scoped originals when testing the total. */
export function budget(list:Payload[],candidate:Payload) {
  const all=[...list,candidate];
  if(all.length>LIMITS.maxAttachments)return '一条消息最多 20 个附件';
  if(all.filter(item=>item.kind!=='file').length>LIMITS.maxMedia)return '一条消息最多 10 个图片或视频';
  if(all.filter(item=>item.kind==='video').length>LIMITS.maxVideos)return '一条消息最多 2 个视频';
  const size=all.reduce((total,item)=>total+(item.dataBase64?.length||0)+(item.original?.dataBase64.length||0)+
    (item.frames||[]).reduce((sum,f)=>sum+f.dataBase64.length,0),0);
  return size>LIMITS.totalBase64?'本条消息附件总大小已达上限':null;
}
/** Frames and stills share the host's per-request image count. */
export function pictureLimitMessage(list:Payload[]) {
  const n=list.reduce((sum,x)=>sum+(x.kind==='image'?1:x.frames?.length||0),0);
  return n>LIMITS.maxPictures?'图片和视频关键帧共 '+n+' 张，上限为 20 张。请移除图片或视频后发送。':'';
}
/** The scope is assigned by the catalog, never inferred from a provider label. */
export function sendsOriginal(item:Payload,caps?:Caps) {
  return !!item.original?.scope && item.original.scope===caps?.nativeVideoScope;
}
/** Return all unsupported items so removal or conversion requires explicit consent. */
export function blocked(list:Chip[],caps:Caps){
  return list.filter(x=>!caps.vision&&x.kind!=='file'&&!(x.kind==='video'&&sendsOriginal(x,caps)));
}
/** Whitelist transport fields. Local handles, blob URLs and editing tokens never leave the UI. */
export function toPayload(item:Chip,caps?:Caps):Payload {
  const {kind,name,mime,path,width,height,dataBase64,original}=item;
  const pos=Number.isSafeInteger(item.textOffset)&&item.textOffset!>=0?{textOffset:item.textOffset}:{};
  if(kind==='image'){
    if(!dataBase64 || !IMAGE_MIMES.includes(mime||''))throw new Error('图片附件缺少可回填的数据，无法完整恢复');
    return {kind,name,mime,dataBase64,...pos,...(path&&{path}),...(item.token&&{reference:item.token}),
      ...(width&&{width}),...(height&&{height})};
  }
  if(!path)throw new Error(kind==='video'?'视频“'+name+'”没有本地路径，无法发送':'附件缺少原始路径，无法完整恢复');
  if(kind==='file')return {kind,path,...pos};
  if(kind!=='video')throw new Error('附件类型无法在编辑框中完整恢复');
  return {kind,path,name,mime,...pos,sizeBytes:item.sizeBytes||0,durationSec:item.durationSec||0,
    ...(sendsOriginal(item,caps)&&{original}),
    frames:(item.frames||[]).map(({atSec,dataBase64})=>({atSec,mime:'image/jpeg',dataBase64}))};
}
/** Check before withdrawing a queued message or offering an editable copy of a sent message. */
export function restoreChips(list:Payload[]) {
  const result:Chip[]=[];
  for(const source of list) {
    if(source.kind==='video'&&(source.videoRef||source.videoScope||source.original||!source.frames?.length))
      throw new Error('视频附件的原片受会话保护或关键帧不全，无法完整恢复');
    const item:Chip={...source,id:nextId(),status:'ready',token:source.reference};
    const problem=budget(result,item);
    if(problem)throw new Error(problem);
    result.push({...toPayload(item),id:item.id,status:'ready',token:item.token});
  }
  const issue=pictureLimitMessage(result);
  if(issue)throw new Error(issue);
  return result;
}
/** Explicit references override positions. Never add an offset to a historical unpositioned set. */
export function encode(items:Chip[],text:string,caps:Caps) {
  if(items.some(x=>x.status!=='ready'))throw new Error('附件处理中，请稍候');
  if(blocked(items,caps).length)throw new Error('当前模型不支持此附件，请切换模型后重试');
  const issue=pictureLimitMessage(items);
  if(issue)throw new Error(issue);
  const data=items.map((item,i)=>{
    const problem=budget(items.slice(0,i),item);
    if(problem)throw new Error(problem);
    return toPayload(item,caps);
  });
  if(!data.some(x=>x.textOffset!=null))return data;
  const refs=new Map<string,number>();
  for(const match of text.matchAll(/@图片[1-9]\d*/gu)) if(!refs.has(match[0]))refs.set(match[0],match.index+match[0].length);
  const named=data.every(x=>x.kind==='image'&&refs.has(x.reference||''));
  for(const x of data) {
    if(named)delete x.textOffset;
    else if(x.kind==='image'&&refs.has(x.reference||''))x.textOffset=refs.get(x.reference!);
  }
  return data;
}
/** Choose evenly spaced middle frames, avoiding potentially blank title and end cards. */
export function frameTimes(seconds:number) {
  if(!(seconds>0&&Number.isFinite(seconds)))return [];
  const count=Math.min(8,Math.max(4,Math.ceil(seconds/10)));
  return Array.from({length:count},(_,i)=>Math.round(seconds*(i+.5)/count*1000)/1000);
}
/** Use FileReader for actual bytes, retaining no data URL prefix in the wire model. */
export function blobToBase64(blob:Blob) {
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=()=>reject(reader.error||new Error('读取失败'));
    reader.readAsDataURL(blob);
  });
}
/** Downsample using a bounded canvas, filling transparent pixels only when encoding JPEG. */
async function raster(source:CanvasImageSource,width:number,height:number,edge:number,mime:string,quality?:number) {
  const size=fitWithin(width,height,edge);
  const canvas=document.createElement('canvas');
  canvas.width=size.width;
  canvas.height=size.height;
  const ctx=canvas.getContext('2d');
  if(!ctx)throw new Error('无法创建图像画布');
  if(mime==='image/jpeg'){ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);}
  ctx.drawImage(source,0,0,canvas.width,canvas.height);
  const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('编码失败')),mime,quality));
  return {blob,width:canvas.width,height:canvas.height,mime};
}
const encodedSize=(size:number)=>Math.ceil(size/3)*4;
/** Classification is independent of the invoking surface (paste, drop, picker or rewind). */
export function kindOf(file:File):Payload['kind'] {
  const type=mimeOf(file).split('/')[0];
  return type==='image'||type==='video'?type:'file';
}
/** Never substitute a local file for a media transfer without asking. */
export function classify(kind:Payload['kind'],local:boolean,caps:Caps){
  if(kind==='file')return local?'path':'reject';
  if(kind==='video'&&!local)return 'reject';
  if(caps.vision||kind==='video'&&caps.nativeVideoScope)return kind;
  return local?'prompt-path':'prompt-model';
}
/** Keep the longer side under the selected limit without upscaling. */
export function fitWithin(width:number,height:number,edge:number) {
  if(!(width>0&&height>0))return {width:0,height:0};
  const scale=Math.min(1,edge/Math.max(width,height));
  return {width:Math.max(1,Math.round(width*scale)),height:Math.max(1,Math.round(height*scale))};
}
type CompressionInput={width:number;height:number;mime:string;bytes:number;animated?:boolean;hasAlpha?:boolean};
/** Try PNG for alpha-bearing sources first, then reduce JPEG quality before reducing resolution. */
export function planCompression(source:CompressionInput) {
  const {width,height,mime,bytes}=source;
  const steps:{width:number;height:number;mime:string;quality?:number}[]=[];
  const keep=IMAGE_MIMES.includes(mime)&&Math.max(width,height)<=LIMITS.maxEdge&&encodedSize(bytes)<=LIMITS.targetBase64;
  if(!keep){
    let size=fitWithin(width,height,LIMITS.maxEdge);
    if(mime==='image/png'||source.hasAlpha||source.animated)steps.push({...size,mime:'image/png'});
    do{
      for(const quality of [.85,.75,.6])steps.push({...size,mime:'image/jpeg',quality});
      size={width:Math.round(.75*size.width),height:Math.round(.75*size.height)};
    }while(Math.max(size.width,size.height)>=LIMITS.minEdge);
  }
  return {keep,steps};
}
/** Sample near the start without seeking past short clips. */
export function posterTime(duration:number){return Number.isFinite(duration)&&duration>0?Math.min(duration/10,1):0;}
/** Native video transport has a separate encoded size cap and a minimum signature length. */
export function fitsOriginal(mime:string,bytes:number) {
  return mime==='video/mp4'&&bytes>=12&&encodedSize(bytes)<=LIMITS.nativeVideoBase64;
}
/** Merge item and file views of a single clipboard transfer. */
export function pasteFiles(data:DataTransfer|null) {
  const files:File[]=[];
  for(const file of [...(data?.items||[])].map(entry=>entry.kind==='file'?entry.getAsFile():null).concat([...(data?.files||[])])){
    if(file&&!files.some(f=>f.name===file.name&&f.type===file.type&&f.size===file.size))files.push(file);
  }
  return files;
}
/** Only generated clipboard names get replaced. */
export function genericPasteName(name:string){return !name||/^image\.(?:png|jpe?g|gif|webp|bmp)$/i.test(name);}
/** Build a Windows-safe local timestamp without changing the operator's timezone. */
export function pastedName(at:Date,mime:string) {
  const pad=(n:number)=>String(n).padStart(2,'0');
  const day=[at.getFullYear(),pad(at.getMonth()+1),pad(at.getDate())].join('-');
  const time=[at.getHours(),at.getMinutes(),at.getSeconds()].map(pad).join('.');
  return '粘贴的图片 '+day+' '+time+'.'+(mime==='image/jpeg'?'jpg':mime.split('/')[1]?.replace('+xml','')||'png');
}
/** Show exactly which bytes and representation will be sent. */
export function chipTitle(item:Chip,caps?:Caps){
  if(item.kind==='file')return item.path||'';
  const {name,width,height,orig,frames}=item;
  if(item.kind==='image'){
    const parts=[name,width&&height?width+'×'+height:'',item.dataBase64?formatBytes(Math.floor(item.dataBase64.length*.75)):''];
    const compressed=orig&&(orig.width!==width||orig.height!==height)?
      '（已压缩，原图 '+orig.width+'×'+orig.height+'）':item.recompressed?'（已压缩）':'';
    return parts.filter(Boolean).join(' · ')+compressed+(item.note?'，'+item.note:'');
  }
  const label=[name,item.durationSec&&formatDuration(item.durationSec),item.sizeBytes&&formatBytes(item.sizeBytes)].filter(Boolean).join(' · ');
  if(sendsOriginal(item,caps))return label+'（将发送原视频）';
  const payload=frames?.length?'（发送 '+frames.length+' 张关键帧和本地路径）':item.status==='ready'?'（无法抽帧，只发送路径）':'';
  return label+payload+((item.durationSec||0)>600?'，帧间隔较大，细节可能缺失':'');
}
/** Select an adjacent chip after keyboard removal or return to the textarea. */
export function focusAfterRemove(index:number,length:number){return Math.min(length-2,index);}
/** An empty selection at the native start is the only backspace handoff. */
export function backspaceToChip(_text:string,a:number,b:number,count:number){return count>0&&!a&&!b;}
/** Interpret a focused chip independently of rich document selection. */
export function chipKey(key:string,index:number,length:number) {
  if(key==='Escape'||key==='ArrowRight'&&index===length-1)return {type:'input'} as const;
  if(key==='ArrowLeft'||key==='ArrowRight')return {type:'focus',index:Math.max(0,index+(key==='ArrowLeft'?-1:1))} as const;
  if(key==='Backspace'||key==='Delete')return {type:'remove'} as const;
  if(key==='Enter'||key===' ')return {type:'preview'} as const;
  return null;
}
/** Dragover exposes types only, so avoid claiming a local path has already been read. */
export function dragSummary(types:string[],caps:Caps){
  const images=types.filter(t=>t.startsWith('image/')).length,videos=types.filter(t=>t.startsWith('video/')).length;
  if(!types.some(Boolean))return {text:'松开以添加文件',warn:false};
  if(videos&&!images&&caps.nativeVideoScope)return {text:'松开以添加视频（小 MP4 可发送原视频）',warn:false};
  if((images||videos)&&!caps.vision)return {text:'当前模型不支持图片，松开后可作为文件路径引用',warn:true};
  const unit=videos&&!images?(videos>1?videos+' 个':'')+'视频（将抽取关键帧）':
    images===types.length?(images>1?images+' 张':'')+'图片':types.length+' 个文件';
  return {text:'松开以添加'+(/^\d/.test(unit)?' ':'')+unit,warn:false};
}
/** Explain model capability changes before offering destructive attachment actions. */
export function barText(mode:'add'|'add-nopath'|'blocked',caps:Caps,names:string[],count=0){
  const prefix='当前模型「'+caps.label+'」不支持图片';
  if(mode==='blocked')return prefix+'，这条消息里的 '+count+' 个图片/视频附件不会发给模型。';
  if(mode==='add-nopath')return prefix+'，'+names.join('、')+' 没有本地路径，只能换一个支持图片的模型。';
  return prefix+'。'+names.join('、')+' 可以作为文件路径引用，模型能用工具读取它们的路径。';
}
/** Preserve small originals, then try lossless and descending JPEG sizes within the hard limit. */
export async function processImage(file:File):Promise<Partial<Chip>> {
  if(file.size>LIMITS.maxImageBytes)throw new Error('图片超过 20MB');
  const bitmap=await createImageBitmap(file,{imageOrientation:'from-image'});
  try {
    const {width,height}=bitmap,mime=mimeOf(file),orig={width,height,bytes:file.size};
    const plan=planCompression({...orig,mime,hasAlpha:mime!=='image/jpeg',animated:mime==='image/gif'});
    if(plan.keep)return {orig,mime,width,height,dataBase64:await blobToBase64(file)};
    let best:Awaited<ReturnType<typeof raster>>|undefined;
    for(const step of plan.steps){
      const sample=await raster(bitmap,step.width,step.height,LIMITS.maxEdge,step.mime,step.quality);
      if(!best||sample.blob.size<best.blob.size)best=sample;
      if(encodedSize(best.blob.size)<=LIMITS.targetBase64)break;
    }
    if(!best||encodedSize(best.blob.size)>LIMITS.hardBase64)throw new Error('图片压缩后仍然太大');
    return {orig,mime:best.mime,width:best.width,height:best.height,dataBase64:await blobToBase64(best.blob),
      recompressed:true,note:mime==='image/gif'?'动图已转为静态首帧':''};
  } finally {bitmap.close();}
}
/** A failed video cannot leave the editor in the processing state indefinitely. */
function waitVideo(video:HTMLVideoElement,type:string) {
  return new Promise<void>((resolve,reject)=>{
    const off=()=>{clearTimeout(timer);video.removeEventListener(type,ok);video.removeEventListener('error',fail);};
    const ok=()=>{off();resolve();},fail=()=>{off();reject(new Error('视频解码失败'));};
    const timer=window.setTimeout(fail,LIMITS.frameTimeoutMs*(type==='loadeddata'?2:1));
    video.addEventListener(type,ok);
    video.addEventListener('error',fail);
  });
}
/** Decode locally. Only a matching MP4 signature and explicit scope allow a native original. */
export async function processVideo(file:File,caps:Caps):Promise<Partial<Chip>> {
  const mime=mimeOf(file),scope=caps.nativeVideoScope;
  const original=scope&&fitsOriginal(mime,file.size)&&
    await file.slice(4,8).text()==='ftyp'?{scope,dataBase64:await blobToBase64(file)}:undefined;
  const frames:Frame[]=[];
  let durationSec=0;
  if(VIDEO_MIMES.includes(mime)&&file.size<=LIMITS.maxVideoBytes) {
    const video=document.createElement('video');
    const url=URL.createObjectURL(file);
    try {
      video.muted=true;video.preload='auto';video.src=url;
      await waitVideo(video,'loadeddata');
      if(!Number.isFinite(video.duration)){video.currentTime=1e101;await waitVideo(video,'seeked');}
      durationSec=Number.isFinite(video.duration)?video.duration:0;
      if(durationSec>0){
        video.currentTime=posterTime(durationSec);
        await waitVideo(video,'seeked');
      }
      for(const atSec of frameTimes(durationSec)) {
        video.currentTime=atSec;
        await waitVideo(video,'seeked');
        const {blob}=await raster(video,video.videoWidth,video.videoHeight,1024,'image/jpeg',.8);
        if(encodedSize(blob.size)<=LIMITS.frameBase64)frames.push({atSec,mime:'image/jpeg',dataBase64:await blobToBase64(blob)});
      }
    } catch { /* Keep already decoded frames, otherwise offer a path reference. */ }
    finally {video.removeAttribute('src');video.load();URL.revokeObjectURL(url);}
  }
  return frames.length||original?{durationSec,frames,original}:{kind:'file'};
}
