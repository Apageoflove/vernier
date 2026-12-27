// Keep connection secrets out of copied providers and preserve manual model choices across discovery.
import {providerCopy} from './copies.ts';

export const formats=[
  ['openai-completions','OpenAI 兼容','适用于多数兼容服务和本地端点'],
  ['anthropic-messages','Anthropic 兼容','自动拼接 /v1/messages'],
  ['openai-responses','OpenAI Responses','OpenAI 官方新接口'],
] as const;
export const capabilities=[['vision','图片'],['video','视频'],['toolCall','工具'],['reasoning','推理']] as const;
export const numeric=[['contextWindow','上下文窗口'],['maxOutputTokens','最大输出']] as const;
export type MetaKey=(typeof numeric)[number][0]|(typeof capabilities)[number][0];
type Origin='auto'|'user'|'unknown';
export type Metadata={id:string;autoBilling?:'plan'|'free'|'metered';label?:string;manual?:boolean;selected?:boolean;missing?:boolean;contextWindow?:number;
  maxOutputTokens?:number;vision?:boolean;video?:boolean;toolCall?:boolean;reasoning?:boolean;sources?:Partial<Record<MetaKey,Origin>>;
  supportedReasoningLevels?:string[];reasoningSubset?:string[];reasoningOffMode?:string};
export type ModelRow=Metadata & {selected:boolean;sources:Partial<Record<MetaKey,Origin>>;reasoningText?:string};
export type Provider={id:string;name:string;template:string;api:string;baseUrl:string;apiKey?:string;
  enabled:boolean;nativeVideo?:boolean;headers?:Record<string,string>;models:Metadata[]};
export type Draft=Omit<Provider,'headers'|'models'> & {headers:{key:string;value:string}[];models:ModelRow[];apiKey:string};
export type Template={id:string;name:string;template?:string;label?:string;api?:string;requiresKey?:boolean;baseUrl?:string;suggestedModels?:Metadata[]};
export type Templates=Template[]|Record<string,Partial<Template>>;
export type ConnectionError={title:string;hint?:string;detail?:string};
export type Check={ok:boolean;summary:string;latencyMs:number|null;models?:string[];suggestion?:{baseUrl:string;reason:string};
  steps:{name:string;ok:boolean;url:string;status?:number;ms:number;count?:number;error?:ConnectionError}[]};
export type Diagnostic={ok:boolean;summary:string;stages:{status:'pass'|'fail'|'not-run';label:string;reason?:string;ms?:number;billable?:boolean;
  detail?:string;error?:ConnectionError;http:{method:string;url:string;status?:number;error?:string;via:string}[]}[]};
export type Preview={chatUrl:string;modelsUrl:string;flavor:string;base:string;notes:string[];hasVersion:boolean;suggestedApi?:string;error?:string};
/** Older servers use a keyed object, newer ones return an ordered array. */
export function templatesFor(input:Templates={}):Template[]{
  const values=Array.isArray(input)?input:Object.entries(input).map(([id,t])=>({...t,id:t.id||id}));
  return values.map(t=>({...t,id:t.id||t.template||'',name:t.name||t.label||t.id}));
}
/** Start from an isolated form. Copies use the same public allowlist as the rest of the workbench. */
export function providerDraft(source?:Provider,copy=false):Draft{
  const data:Partial<Provider>=copy&&source?providerCopy(source):source||{};
  return {id:data.id||'',name:data.name||'',template:data.template||'custom',api:data.api||'openai-completions',
    baseUrl:data.baseUrl||'',apiKey:data.apiKey||'',enabled:data.enabled!==false,nativeVideo:!!data.nativeVideo,
    headers:Object.entries(data.headers||{}).map(([key,value])=>({key,value})),
    models:(data.models||[]).map(m=>({...m,selected:true,sources:{...m.sources}}))};
}
/** Send only model metadata that belongs to the provider API, excluding picker and discovery state. */
export function collectModels(rows:ModelRow[],selectedOnly=true):Metadata[]{
  return rows.filter(row=>!selectedOnly||row.selected).map(row=>{
    const model:Metadata={id:row.id};
    if(row.label)model.label=row.label;
    if(row.manual)model.manual=true;
    if(row.selected && row.autoBilling)model.autoBilling=row.autoBilling;
    for(const [key] of [...numeric,...capabilities]){
      if(row[key]==null)continue;
      Object.assign(model,{[key]:row[key]});
      (model.sources??={})[key]=row.sources[key]==='user'?'user':'auto';
    }
    if(row.supportedReasoningLevels?.length)model.supportedReasoningLevels=[...row.supportedReasoningLevels];
    if(row.reasoningSubset?.length)model.reasoningSubset=[...row.reasoningSubset];
    if(row.reasoningOffMode)model.reasoningOffMode=row.reasoningOffMode;
    return model;
  });
}
/** Preserve explicit choices when a discovery response arrives after an edit. */
export function mergeRows(current:ModelRow[],fetched:Metadata[]):ModelRow[]{
  const prior=new Map(current.map(m=>[m.id,m]));
  const next=fetched.map(m=>{
    const old=prior.get(m.id);
    prior.delete(m.id);
    const row:ModelRow={...m,selected:old?.selected??!!m.selected,sources:{...m.sources}};
    // A remote /models response may describe capabilities, never billing consent.
    delete row.autoBilling;
    if(old){
      if(old.selected && old.autoBilling)row.autoBilling=old.autoBilling;
      for(const [key] of [...numeric,...capabilities])if(old.sources[key]==='user'){
        Object.assign(row,{[key]:old[key]});row.sources[key]='user';
      }
      if(old.manual)row.manual=true;
      if(old.label)row.label=old.label;
      row.reasoningSubset=old.reasoningSubset;
      row.reasoningText=old.reasoningText;
      row.reasoningOffMode=old.reasoningOffMode??m.reasoningOffMode;
    }
    return row;
  });
  return [...next,...[...prior.values()].filter(m=>m.manual||m.selected).map(m=>({...m,missing:!m.manual}))];
}
/** Only mint a new identity on save, never when checking draft connection details. */
export function providerPayload(data:Draft,save=true,all=false) {
  const name=data.name.trim();
  const slug=(name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'provider').slice(0,30).replace(/-$/,'');
  return {id:data.id||(save?slug+'-'+Math.random().toString(36).slice(2,6):undefined),name,template:data.template,api:data.api,
    baseUrl:data.baseUrl.trim(),apiKey:data.apiKey,headers:Object.fromEntries(data.headers.filter(h=>h.key.trim()).map(h=>[h.key.trim(),h.value.trim()])),
    enabled:data.enabled,nativeVideo:data.api==='openai-completions'&&!!data.nativeVideo,models:collectModels(data.models,!all)};
}
