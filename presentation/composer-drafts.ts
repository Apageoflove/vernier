// Park live media by owner and persist only complete, serializable attachments.
import type {Chip,ComposerDocument,Payload} from './composer-document.ts';
import {toPayload} from './composer-media.ts';

type Pending={entries:Chip[]}|null;
type Live={text:string;items:Chip[];pending:Pending;selection:number[];doc?:ComposerDocument};
type Stored={text:string;payload:Payload[];selection?:number[]};
type Store=Pick<Storage,'getItem'|'setItem'|'removeItem'>;

/** Keep pending decoders attached to their original objects, even when storage is full. */
export function drafts(storage:Store) {
  const live=new Map<string,Live>();
  const slot=(key:string)=>'zh.v2.ordered.'+key;
  /** Evict first so a failed quota check cannot expose an older picture for identical text. */
  function persist(key:string,value:Live) {
    const {text,items,pending,selection}=value;
    try{
      storage.removeItem(slot(key));
      if(!items.length||pending?.entries.length||items.some(x=>x.status!=='ready'||x.original||x.videoRef||x.videoScope))return;
      storage.setItem(slot(key),JSON.stringify({text,selection,payload:items.map(item=>toPayload(item))}));
    }catch{ /* A serializable copy is optional while this window still owns the document. */ }
  }
  /** Drop empty drafts so an in-flight rejection can safely restore its attachment-only message. */
  function park(key:string,text:string,items:Chip[],pending:Pending,selection:number[],doc?:ComposerDocument){
    const value={text,items,pending,selection,doc};
    if(text||items.length||pending?.entries.length)live.set(key,value);else live.delete(key);
    persist(key,value);
  }
  /** Consume the sidecar once, checking the exact public text before joining the two stores. */
  function take(key:string,text:string):Live|Stored|null{
    const value=live.get(key);live.delete(key);
    const saved=storage.getItem(slot(key));storage.removeItem(slot(key));
    if(value)return value.text===text?value:null;
    if(!saved)return null;
    const data:Stored=JSON.parse(saved);
    return data?.text===text&&Array.isArray(data.payload)?data:null;
  }
  /** Retry serialization after parked decoders have settled. */
  function flush(){for(const [k,v] of live)persist(k,v);}
  /** Discard both ownership records on send or clear. */
  function clear(key:string){live.delete(key);storage.removeItem(slot(key));}
  return {park,take,clear,flush,has:(key:string)=>live.has(key)};
}
