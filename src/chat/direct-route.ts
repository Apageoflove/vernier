import type { ModelCatalog, ModelInfo } from './types.ts';
import type { RelayTarget } from './relay-policy.ts';
import { highestRate } from './adaptive-cost.ts';
import { retryAfterMs } from './errors.ts';
import { createHash } from 'node:crypto';

export type DirectKey={id:string;api:ModelInfo['api'];endpoint:string;generation:string;local:boolean};
export function endpointDigest(url:string){
  return createHash('sha256').update(url.replace(/\/+$/,'')).digest('hex');
}

/** Domain names, query strings and paths are never parsed as provider/model aliases. */
export function directService(value:unknown):value is string {
  return typeof value==='string'&&value.length<=200&&value.split('/').every(
    part=>/^[a-zA-Z0-9][a-zA-Z0-9_.:@+-]*$/.test(part));
}
export function directId(id:string){
  const split=id.indexOf('/');
  return split>0&&/^custom:[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(id.slice(0,split))&&
    directService(id.slice(split+1));
}

/** Preserve nested upstream names. The provider prefix belongs only to the picker. */
export function wireIdentity(info:Pick<ModelInfo,'source'|'providerId'|'id'>) {
  const provider = info.source === 'magpie' ? 'magpie' : info.id.startsWith('custom:') ? 'custom-'+info.providerId : info.providerId;
  const id = info.source === 'magpie' ? info.id : info.id.slice(info.id.indexOf('/')+1);
  return {provider,id};
}

type Lane='main'|'child'|'review';
export type DirectPermit=DirectKey&{
  scope:string;served:string;revision:string;until:number;stages:readonly Lane[];
  context:number;output:number;tools:boolean;image:boolean;
  billing:'metered'|'local'|'included';
  /** All five rates in USD per token. Missing prices are never treated as zero. */
  price:Required<NonNullable<ModelInfo['pricing']>>;
};

/** Derive both the wire name and the conservative reservation rate from one signed-off offer. */
export function directTerm(permit:DirectPermit,maxRequests?:number) {
  if(!directId(permit.id))throw Error('无效的直连标识');
  const split=permit.id.indexOf('/');
  return {provider:'custom-'+permit.id.slice('custom:'.length,split),id:permit.id.slice(split+1),
    served:permit.served,nanoUSDPerToken:Math.ceil(highestRate(permit.price)*1e9),
    ...(maxRequests===undefined?{}:{maxRequests}),direct:structuredClone(permit)};
}

const permits=new WeakMap<ModelInfo,{live:()=>boolean;permit:DirectPermit}>();

/** A renderer copy, provider discovery record or manually constructed model cannot confer authority. */
export function eligibleSource(m:ModelInfo,stage:Lane){
  if(m.source==='magpie')return true;
  const active=permits.get(m);
  return !!active&&active.permit.stages.includes(stage)&&active.live();
}
export function directPermit(m:ModelInfo) {
  const active=permits.get(m);
  return active?.live()?structuredClone(active.permit):undefined;
}

function valid(key:DirectKey|undefined,p:DirectPermit,m:ModelInfo,scope:string) {
  if(!key||!directId(m.id)||m.source!=='custom'||!m.id.startsWith('custom:'+m.providerId+'/')||
    key.id!==m.id||key.api!==m.api||key.api!==p.api||key.id!==p.id||key.local!==p.local||
    key.generation!==p.generation||!key.generation||key.endpoint!==p.endpoint||!key.endpoint||
    !scope.trim()||p.scope!==scope||!Number.isSafeInteger(p.until)||p.until<=Date.now()||
    !directService(p.served)||typeof p.revision!=='string'||!/^[\w.:+-]{1,128}$/.test(p.revision)||
    !Array.isArray(p.stages)||!p.stages.length||p.stages.some(s=>!['main','child','review'].includes(s))||
    !Number.isSafeInteger(p.context)||p.context<=0||!Number.isSafeInteger(p.output)||p.output<=0||
    p.context!==m.contextWindow||p.output!==m.maxOutputTokens||p.tools!==true||!m.toolCall||
    p.image!==m.vision||!p.price)return false;
  const rates=[p.price.prompt,p.price.completion,p.price.cacheRead,p.price.cacheWrite,p.price.reasoning];
  if(!rates.every(rate=>Number.isFinite(rate)&&rate>=0&&Number.isSafeInteger(Math.ceil(rate*1e9))))return false;
  const zero=rates.every(rate=>rate===0);
  return p.billing==='metered'?!zero:zero&&(p.billing==='included'||p.billing==='local'&&key.local);
}

/** Wrap the catalog only inside the trusted engine. Retain the raw picker and existing manual workflows. */
export function directCatalog(base:ModelCatalog,grants:readonly DirectPermit[],scope:string):ModelCatalog {
  const approved=new Map<string,DirectPermit>();
  for(const approval of grants){
    if(approved.has(approval.id))throw Error('直连模型授权重复');
    approved.set(approval.id,structuredClone(approval));
  }
  function project(m:ModelInfo):ModelInfo {
    const p=approved.get(m.id);
    if(!p||m.source!=='custom')return m;
    const live=()=>{
      try{
        const fresh=base.get(p.id);
        return !!fresh&&base.list().filter(row=>row.id===p.id).length===1&&
          valid(base.directKey?.(p.id),p,fresh,scope);
      }catch{return false;}
    };
    if(!live())return m;
    const candidate={...m,contextWindowKnown:true,pricing:structuredClone(p.price)};
    permits.set(candidate,{permit:p,live});
    return candidate;
  }
  function get(id:string){const m=base.get(id);return m?project(m):null;}
  function relayTarget(id:string):RelayTarget|undefined {
    if(!id.startsWith('custom:'))return base.relayTarget?.(id);
    const m=get(id),p=m&&directPermit(m);
    if(!p)return;
    // Changing the endpoint or deployment revision separates learned performance.
    const revision=createHash('sha256').update(JSON.stringify([p.endpoint,p.revision])).digest('hex');
    return {id,direct:true,served:p.served,revision,trusted:true,api:p.api,context:p.context,
      output:p.output,tools:p.tools,image:p.image,price:p.price};
  }
  return {...base,get,relayTarget,list:()=>base.list().map(project),pick:(...ids)=>project(base.pick(...ids))};
}

/** Pi omits responseModel for an unchanged wire name. Observe the provider envelope,
 * not request.message.model, assistant text, function arguments or nested output items. */
export function directEcho(api:ModelInfo['api'],served:string) {
  let response:string|undefined;
  let invalid=false;
  function reject():never {invalid=true;throw Error('直连服务响应身份不一致或缺失');}
  function accept(value:unknown) {
    if(invalid||!value||typeof value!=='object')return reject();
    const event=value as Record<string,unknown>;
    if(api==='anthropic-messages'&&event.type==='ping')return;
    const envelope=api==='openai-completions'&&Array.isArray(event.choices)?event:
      api==='anthropic-messages'&&event.type==='message_start'?event.message:
      api==='openai-responses'&&['response.created','response.in_progress','response.completed','response.incomplete']
        .includes(String(event.type))?event.response:undefined;
    if(envelope&&typeof envelope==='object'){
      const {model,id}=envelope as {model?:unknown;id?:unknown};
      if((id!==undefined&&(typeof id!=='string'||!id.trim()||id.length>256||response&&id!==response))||
        (model!==undefined&&model!==served))return reject();
      if(!response&&model===served&&typeof id==='string'&&directService(model))response=id;
    }
    if(!response)reject();
  }
  function confirm(id?:string) {
    if(invalid||!response||id!==response)reject();
    return served;
  }
  return {accept,confirm};
}

type Rejection={status:number;responseId?:string;retryMs?:number};
const rejections=new WeakMap<object,Rejection>();
export const directFailure=(message:object)=>rejections.get(message);

/** One SDK request, no redirects. Preserve only the bounded receipt locator and waiting hint.
 * An HTTP error never establishes zero consumption by itself. */
export function directTransport(p:Pick<DirectKey,'api'|'endpoint'>,live:()=>boolean,send:typeof fetch=globalThis.fetch) {
  let sent=false;
  let failure:Rejection|undefined;
  const request:typeof fetch=async(input,init)=>{
    const url=new URL(input instanceof Request?input.url:input);
    const method=init?.method??(input instanceof Request?input.method:'GET');
    const suffix=p.api==='anthropic-messages'?'/v1/messages':p.api==='openai-responses'?'/responses':'/chat/completions';
    if(sent||!live()||method!=='POST'||url.username||url.password||url.hash||!url.pathname.endsWith(suffix)||
      endpointDigest(url.origin+url.pathname.slice(0,-suffix.length))!==p.endpoint)
      throw Error('直连请求地址、次数或授权不符');
    sent=true;
    const response=await send(input,{...init,redirect:'error'});
    if(response.status>=400){
      const id=response.headers.get('x-request-id')??response.headers.get('request-id');
      const delay=retryAfterMs('Retry-After: '+(response.headers.get('retry-after')??''));
      failure={status:response.status,...(id&&/^[\w.:-]{1,200}$/.test(id)?{responseId:id}:{}),
        ...(delay!==null&&Number.isSafeInteger(delay)?{retryMs:delay}:{})};
    }
    return response;
  };
  return {request,record(message:object){if(failure)rejections.set(message,failure);}};
}
