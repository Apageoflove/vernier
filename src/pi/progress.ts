/** Project explicitly user-facing provider events into bounded UI snapshots. */
import { changedAssertions, isTestSource } from './assertion-review.ts';
import { redact } from '../security/policy.ts';
import { createPatch } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/diff/libesm/index.js';

export type ProgressItem = { kind:'summary'|'note'|'answer'|'tool'; id:string; text:string; status:'active'|'done'|'error' };
export type FileChange = {path:string; line:number; before:string; after:string; truncated:boolean; previewState?: 'binary' | 'oversize' | 'io-error'; patch?:string; patchTruncated?:boolean; assertionLines?:number[]; net?:boolean; created?:boolean; reverted?:boolean};
export type Interaction = { onProgress?:(item:ProgressItem)=>void; onChange?:(change:FileChange)=>void; question?:string; history?:string; signal?:AbortSignal };
const limit = 24_000;
const toolTitles:Record<string,string> = {read_file:'读取文件',apply_edit:'修改文件',list_dir:'查看目录',grep:'搜索内容'};

/** Normalize the SDK end-event flag and the result shape used by compatible adapters. */
export function toolFailed(event:unknown):boolean {
  return record(event) && (event.isError===true || (record(event.result)&&event.result.isError===true));
}

/** Store the bounded changed region of a successful edit with shared leading and trailing lines removed. */
export function changePreview(path:string, original:string, updated:string):FileChange {
  const lines=(text:string)=>text ? redact(text).split(/\r?\n/) : [];
  const a=lines(original), b=lines(updated);
  let start=0, endA=a.length, endB=b.length;
  while(start<endA && start<endB && a[start]===b[start]) start++;
  while(endA>start && endB>start && a[endA-1]===b[endB-1]) {endA--;endB--;}
  const before=a.slice(start,endA).join('\n'), after=b.slice(start,endB).join('\n');
  const unified = createPatch(redact(path),redact(original),redact(updated),'','',{context:2,timeout:180,maxEditLength:4000});
  const first = unified?.indexOf('@@ ') ?? -1;
  const body=first>=0 ? unified!.slice(first) : '';
  return {path:redact(path),line:start+1,before:before.slice(0,2400),after:after.slice(0,2400),truncated:before.length>2400||after.length>2400,
    ...(isTestSource(path) ? {assertionLines: changedAssertions(path, original, updated, 1, body)} : {}),
    patch:body.slice(0,24000),patchTruncated:unified===undefined||body.length>24000};
}

/** Keep each file's first baseline for the lifetime of a single model turn. */
export class TurnChanges {
  private initial = new Map<string,{text:string;created:boolean}>();
  private bytes = 0;
  private full = false;
  /** Publish net changes when the baseline fits in memory, otherwise return an individual edit. */
  committed(path:string,before:string,after:string,created:boolean):FileChange {
    const key=path.toLowerCase();
    let base=this.initial.get(key);
    if(!base && !this.full){
      this.full=this.initial.size>=50 || this.bytes+before.length*2>8*1024*1024;
      if(!this.full){base={text:before,created};this.initial.set(key,base);this.bytes+=before.length*2;}
    }
    return {...changePreview(path,base?.text??before,after),net:!!base,created:base?.created??created,reverted:!!base&&!base.created&&base.text===after};
  }
}

/** Keep metadata such as signatures, prompt payloads, and private reasoning out of the view. */
export class PublicStream {
  private seq=0;
  private values=new Map<string,string>();
  private ids=new Map<number,string>();
  private readonly emit:(item:ProgressItem)=>void;
  constructor(emit:(item:ProgressItem)=>void) { this.emit=emit; }
  /** Each assistant message in a tool loop can reuse content indices. */
  beginRequest() { this.seq++; this.ids.clear(); }
  /** Observe only allowlisted public summary fields before pi normalizes provider events. */
  provider(raw:unknown) {
    if (!record(raw)) return;
    const item=record(raw.item)?raw.item:undefined;
    if(item?.type==='reasoning' && typeof item.id==='string' && typeof raw.output_index==='number') this.ids.set(raw.output_index,item.id);
    const key = String(raw.item_id ?? item?.id ?? this.ids.get(Number(raw.output_index)) ?? raw.output_index ?? 'item');
    const index=Number.isInteger(raw.summary_index)?String(raw.summary_index):'0';
    const id='summary-'+key+'-'+index;
    if(raw.type==='response.reasoning_summary_text.delta' && typeof raw.delta==='string') this.set('summary',id,raw.delta,'active',true);
    if(raw.type==='response.reasoning_summary_text.done' && typeof raw.text==='string') this.set('summary',id,raw.text,'done');
    if(raw.type==='response.output_item.done' && item?.type==='reasoning' && Array.isArray(item.summary)) {
      item.summary.forEach((part,i)=>{if(record(part)&&part.type==='summary_text'&&typeof part.text==='string') this.set('summary','summary-'+key+'-'+i,part.text,'done');});
    }
  }
  /** Consume answer text and the known host tool operations from the session stream. */
  session(raw:unknown) {
    if(!record(raw))return;
    const delta=raw.assistantMessageEvent;
    if(record(delta) && delta.type==='text_delta' && typeof delta.delta==='string') this.set('answer','answer-'+String(delta.contentIndex??0),delta.delta,'active',true);
    if(record(delta) && delta.type==='text_end' && typeof delta.content==='string') this.set('answer','answer-'+String(delta.contentIndex??0),delta.content,'done');
    if((raw.type!=='tool_execution_start' && raw.type!=='tool_execution_end') || !Object.hasOwn(toolTitles,String(raw.toolName)))return;
    const key='tool-'+String(raw.toolCallId??raw.toolName);
    const path=record(raw.args)&&typeof raw.args.path==='string'?raw.args.path:'';
    const pattern=raw.toolName==='grep'&&record(raw.args)&&typeof raw.args.pattern==='string'?raw.args.pattern.slice(0,200):'';
    const title=toolTitles[String(raw.toolName)]+(pattern?' · '+pattern:'')+(path?' · '+path:'');
    const status=raw.type==='tool_execution_start'?'active':toolFailed(raw)?'error':'done';
    this.set('tool',key,raw.type==='tool_execution_end'?this.values.get(this.seq+':'+key)??title:title,status);
  }
  /** Publish an intentional user-facing note from the model's progress tool. */
  note(id:string,text:string) { this.set('note','note-'+id,text,'done'); }
  private set(kind:ProgressItem['kind'],key:string,value:string,status:ProgressItem['status'],append=false) {
    const id=this.seq+':'+key;
    if(this.values.size>=100&&!this.values.has(id))return;
    const text=((append?this.values.get(id)??'':'')+value).slice(0,limit);
    this.values.set(id,text);
    const safe=redact(text.replace(/<think(?:ing)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/gi,''));
    if(safe.trim()) this.emit({kind,id,text:safe,status});
  }
}
function record(x:unknown):x is Record<string,unknown>{return x!==null&&typeof x==='object'&&!Array.isArray(x);}
