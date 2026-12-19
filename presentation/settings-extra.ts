// Typed settings contracts. Project responses into whitelisted payloads, never submit a full server view.
export type Data=Record<string,unknown>;
export type ExtraHost={
 api:Record<string,(...args:unknown[])=>Promise<unknown>>;
 state:{currentId?:string|null;settings:Data;models?:{id:string;name?:string}[]};
 project:()=>string;pickFolder:(dir:string)=>Promise<string|undefined>;actions:{open:(id:string)=>void};
 settings:{close?:()=>void};confirm:(args:Data)=>Promise<boolean>;
 current?:()=>{id:string;origin?:string;project?:string};
};
export type Extra={H:ExtraHost;section:string;focus?:string;save:(p:Data)=>Promise<unknown>;flash:(msg:string,error?:boolean)=>void;dirty:(v:boolean)=>void;version:number};
export type Schedule={type:string;time?:string;weekdays?:number[];at?:string;everyMinutes?:number;expression?:string;anchor?:string};
export type Job={name:string;id?:string;schedule:Schedule;timeZone?:string;enabled:boolean;project?:string;modelId?:string|null;prompt?:string;access?:string;overlap?:string;timeoutMinutes?:number;deliver?:string;assistantWatch?:boolean;releaseSourceId?:string;conversationId?:string;lastStatus?:string;lastError?:string;nextRunAt?:string};
export const week=['日','一','二','三','四','五','六'];
/** Discard obsolete fields when a user changes the schedule type. */
function schedule(s:Schedule):Schedule {
 const {type}=s,time=s.time||'09:00';
 switch(type){
 case 'once': if(!s.at)throw Error('请选择时间');return {type,at:new Date(s.at).toISOString()};
 case 'daily':return {type,time};
 case 'weekly':if(!s.weekdays?.length)throw Error('至少选择一天');return {type,time,weekdays:[...s.weekdays].sort()};
 case 'interval':return {type,everyMinutes:Math.max(1,Number(s.everyMinutes)||60)};
 case 'cron':if(!s.expression?.trim())throw Error('请填写表达式');return {type,expression:s.expression.trim()};
 default:throw Error('请核对任务频率');
 }
}
/** Watch jobs cannot inherit arbitrary projects or delivery permissions from a form. */
export function jobPayload(j:Job){
 const name=j.name.trim(),prompt=j.prompt?.trim(),project=j.project?.trim();
 const watch=j.assistantWatch&&j.releaseSourceId;
 if(!name||(!watch&&(!prompt||!project)))throw Error('请填写名称、消息和项目目录');
 return {name,schedule:schedule(j.schedule),timeZone:j.timeZone?.trim()||'Asia/Shanghai',enabled:j.enabled,
 ...(j.id?{id:j.id}:{}),...(watch?{}:{prompt,project,modelId:j.modelId||null,overlap:j.overlap||'skip',timeoutMinutes:j.timeoutMinutes||30}),
 ...(j.assistantWatch?{}:{access:j.access||'read',deliver:j.deliver||'conversation'})};
}
/** Normalize human-entered lists without silently broadening an empty allowlist. */
export const lines=(value:string)=>value.split('\n').map(s=>s.trim()).filter(Boolean);
export type Channel={kind:string;enabled:boolean;token?:string;proxy?:string;appId?:string;appSecret?:string;allowUsers?:string[]};
export type Bot={name:string;persona:string;enabled:boolean;project:string;access:string;modelId?:string|null;channels?:Channel[]};
export type Profile={id:string;name:string;soul?:string;error?:string;omitted:boolean;routines:{name:string;schedule:Schedule;prompt:string;error?:string}[]};
/** Only import explicitly reviewed identity fields. Never retain channel secrets. */
export function decodeBots(input:unknown):Profile[]{
 if(!Array.isArray(input))throw Error('bots.json 顶层应为角色数组。');
 const rows:Profile[]=input.filter(b=>b&&typeof b.id==='string'&&typeof b.name==='string').map(b=>({
  id:b.id.toLowerCase(),name:b.name.trim(),soul:typeof b.soul==='string'?b.soul:undefined,
  omitted:Object.keys(b).some(k=>!['id','name','soul'].includes(k)),routines:[],
  error:!b.name.trim()||b.name.trim().length>40||(b.soul!==undefined&&(typeof b.soul!=='string'||b.soul.length>4000))?'此角色不符合名称或人格字段限制。':''
 }));
 if(new Set(rows.map(r=>r.id)).size!==rows.length)throw Error('存在重复角色 UUID，请核对源配置。');
 return rows;
}
/** Preserve redacted credentials verbatim. */
export function botPatch(b:Bot,channels:(Channel&{allow:string})[]){
 return {name:b.name.trim()||'Trutina',enabled:b.enabled,project:b.project.trim(),persona:b.persona,modelId:b.modelId||null,access:b.access,
 channels:channels.map(c=>({kind:c.kind,enabled:c.enabled,allowUsers:lines(c.allow),...(c.kind==='feishu'?{appId:c.appId?.trim(),appSecret:c.appSecret}:{token:c.token,proxy:c.proxy?.trim()})}))};
}
export type Count={requests:number;legacyTurns:number;missingTokens?:number;tokens:number|null};
export type Group=Count&{key:string;unpriced:number;costs:{currency:string;amount:number;estimated?:boolean}[];models?:Group[]};
export type Day=Count&{date:string;selected:boolean;level:number};
export type Report={rows:Data[];summary:Group&Record<string,number>;agents:Group[];channels:Group[];trend:Day[];weeks:Day[][];from:string;to:string;filters:Record<string,string>;options:Record<string,string[]>};
/** Keep estimates and currencies separate. */
export function money(s:Group){
 return s.costs.map(c=>c.currency+' '+Number(c.amount.toPrecision(12))+(c.estimated?'（含估算）':'')).join(' / ')||'缺价';
}
/** Preserve unknown counts. */
export function number(n:unknown){return typeof n==='number'?n.toLocaleString('zh-CN'):'未上报'}
/** Legacy aggregates have no request counts. */
export function consumption(group:Count){
     const measured = number(group.requests) + ' 次请求';
    if (!group.legacyTurns) return measured;
    return (group.requests ? measured + ' · 另有 ' : '') + number(group.legacyTurns) + ' 个历史轮次请求数未上报';
  }
/** Neutralize spreadsheet formulas even after control characters. */
  function csvCell(value:unknown) {
    const raw = String(value ?? '');
    const safe = /^[\s\p{Cf}\p{Cc}]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(raw) ? "'" + raw : raw;
    return '"' + safe.replaceAll('"', '""') + '"';
  }
/** Export exactly the current filtered report. */
export function csv(rows:Data[]){
    const lines:unknown[][] = [['请求 ID','轮次 ID','时间','日期（上海）','阶段','通道','Agent','模型','响应模型','请求数',
      '未缓存输入','缓存读取','缓存写入','输出（含推理）','推理 Token','Token','费用','币种','价格来源']];
    for (const r of rows) {
      lines.push([r.requestId ?? '历史汇总',r.turnId,r.at,r.date,r.stage,r.channel,r.agent,r.model,r.responseModel ?? '未上报',
        r.requestId === null ? '未上报' : 1,r.input ?? '未上报',r.cacheRead ?? '未上报',r.cacheWrite ?? '未上报',
        r.output ?? '未上报',r.reasoningTokens ?? '未上报',r.tokens ?? '未上报',r.cost ?? '缺价',r.currency,r.costSource ?? '未上报']);
    }
 return lines.map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n';
}
