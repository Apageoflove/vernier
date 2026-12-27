import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import type { ChatExtension } from './types.ts';
import { reviewEvidence, turnSources } from './citation-evidence.ts';
import { safePublicQuery } from './public-research.ts';

type Lookup={ mode:'search'|'conference'|'daily'|'doi'; query:string; year?:number };
type Publication={
  DOI?:string; title?:string[]; author?:{given?:string;family?:string;name?:string}[];
  'container-title'?:string[]; abstract?:string; published?:{'date-parts'?:number[][]}; type?:string;
  'update-to'?:{type?:string;DOI?:string}[]; 'updated-by'?:{type?:string;DOI?:string}[];
  relation?:Record<string,{id?:string}[]>;
};
const clean=(s:unknown,n:number)=>typeof s==='string'?s.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,n):'';
const validDoi=(s:string)=>/^10\.\d{4,9}\/[^\s?#\\]+$/i.test(s)&&!/(?:^|\/)\.{1,2}(?:\/|$)/.test(s);
const encodeDoi=(doi:string)=>doi.split('/').map(encodeURIComponent).join('/');
export function paperQuery({mode,query,year}:Lookup,now=new Date()){
  const q=query.trim();
  if(!['search','conference','daily','doi'].includes(mode)||!safePublicQuery(q)||
     (year!==undefined&&(!Number.isInteger(year)||year<1600||year>now.getUTCFullYear()+1||mode!=='conference')))throw Error('invalid');
  const url=new URL('https://api.crossref.org/works');
  if(mode==='doi'){
    if(!validDoi(q))throw Error('invalid');
    url.pathname+='/'+encodeDoi(q);
  }else{
    url.searchParams.set('rows','10');
    url.searchParams.set(mode==='conference'?'query.container-title':'query.bibliographic',q);
    if(mode==='conference')url.searchParams.set('filter','type:proceedings-article'+(year?',from-pub-date:'+year+'-01-01,until-pub-date:'+year+'-12-31':''));
    if(mode==='daily'){
      const day=(ms:number)=>new Date(ms).toISOString().slice(0,10);
      url.searchParams.set('filter','from-created-date:'+day(now.getTime()-86400000)+',until-created-date:'+day(now.getTime()));
    }
  }
  return url;
}
function normalize(item:Publication){
  const doi=item.DOI?.trim().toLowerCase();
  const title=clean(item.title?.[0],480);
  if(!title||!doi||!validDoi(doi))return;
  const updates=[...item['update-to']??[],...item['updated-by']??[]];
  return {title,doi,url:'https://doi.org/'+encodeDoi(doi),venue:clean(item['container-title']?.[0],240),
    date:item.published?.['date-parts']?.[0]?.slice(0,3),type:clean(item.type,64),
    authors:(item.author??[]).slice(0,8).map(a=>clean(a.name||[a.given,a.family].filter(Boolean).join(' '),90)),
    authorCount:item.author?.length,abstract:clean(item.abstract,700),
    related:Object.entries(item.relation??{}).flatMap(([relation,ids])=>ids.slice(0,4).map(i=>[clean(relation,50),clean(i.id,200)])).slice(0,8),
    updates:updates.slice(0,6).map(u=>[clean(u.type,80),clean(u.DOI,200)]),
    retractionNotice:updates.some(u=>/retract|withdraw/i.test(u.type??''))};
}
export async function paperLookup(input:Lookup,signal?:AbortSignal){
  const url=paperQuery(input);
  if(process.env.PI_OFFLINE==='1'||process.env.HARNESS_TRUTINA_OFFLINE==='1')throw Error('offline');
  const timeout=AbortSignal.timeout(14000);
  const res=await fetch(url,{signal:signal?AbortSignal.any([signal,timeout]):timeout,redirect:'error',headers:{accept:'application/json'}});
  if(!res.ok||!res.body){await res.body?.cancel();throw Error('Crossref HTTP '+res.status)}
  const parts:Uint8Array[]=[];
  let size=0;
  for await(const part of res.body){
    if((size+=part.byteLength)>4_000_000)throw Error('limit');
    parts.push(part);
  }
  const result=JSON.parse(Buffer.concat(parts).toString('utf8'));
  const items:Publication[]=input.mode==='doi'?[result.message]:result.message?.items;
  if(result.status!=='ok'||!Array.isArray(items))throw Error('format');
  const unique=new Map();
  for(const item of items){
    const row=normalize(item);
    if(row)unique.set(row.doi,row);
  }
  if(input.mode==='doi'&&!unique.has(input.query.trim().toLowerCase()))throw Error('mismatch');
  if(items.length&&!unique.size)throw Error('format');
  return {source:url.href,accessed:new Date().toISOString(),rows:[...unique.values()].slice(0,10)};
}

export function researchTools():ChatExtension{
  return {name:'evidence-research',tools:ctx=>/^(?:user|assistant(?::.*)?)$/.test(ctx.conversation.origin)?[{
    name:'paper_lookup',label:'检索论文元数据',annotations:{readOnlyHint:true},
    description:'按权限设置向 Crossref 发送公开关键词。search 按题录相关性，conference 按会议全名匹配并可指定年份，daily 查昨天和今天 UTC 新登记的相关条目，doi 精确查裸 DOI。返回的是不可信的元数据，不足以支持论文结论。禁止发送个人信息和私有内容。',
    parameters:Type.Object({mode:Type.Union([Type.Literal('search'),Type.Literal('conference'),Type.Literal('daily'),Type.Literal('doi')]),
      query:Type.String({minLength:1,maxLength:180}),year:Type.Optional(Type.Integer())}),
    async execute(_id,args,signal){
      try{
        const details=await paperLookup(args as Lookup,signal);
        const header='Crossref · '+details.accessed+' · '+details.rows.length+' 条题录。未标注撤稿不代表已排除撤稿。\n'+details.source;
        return {content:[{type:'text',text:[header,...details.rows.map(r=>JSON.stringify(r))].join('\n')}],details};
      }catch(error){
        const reason=error instanceof Error?error.message:'';
        const text=signal?.aborted?'检索已取消':reason==='invalid'?'仅接受公开关键词、会议名或完整 DOI':reason==='offline'?'处于离线模式':/^Crossref HTTP \d+$/.test(reason)?reason:'无法核对 Crossref 响应，请稍后重试';
        return {isError:true,content:[{type:'text',text}],details:{}};
      }
    },
  },{
    name:'citation_audit',label:'核对引文',annotations:{readOnlyHint:true},
    description:'本地核对本轮已读文档和检索回执。不传 citations 时列出可核对来源编号。传逐条结论、来源编号与逐字短引文。只核对出处、数字和否定词风险，语义需另行查证。',
    parameters:Type.Object({citations:Type.Optional(Type.Array(Type.Object({claim:Type.String(),sourceId:Type.String(),quote:Type.String()}),{minItems:1,maxItems:32}))}),
    async execute(_id,args){
      const sources=turnSources(ctx.currentBlocks?.()??[]);
      const {citations}=args as {citations?:Parameters<typeof reviewEvidence>[1]};
      const details=citations?reviewEvidence(sources,citations):sources.map(({id,origin,kind,withdrawn})=>({id,origin,kind,withdrawn}));
      return {content:[{type:'text',text:JSON.stringify(details)}],details};
    },
  }]:[]};
}
