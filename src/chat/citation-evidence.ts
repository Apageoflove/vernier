/** Evidence checks are local. Only the host supplies source bodies, never the agent asking for a verdict. */
import {createHash} from 'node:crypto';
import type {TurnBlock} from './types.ts';

export type RecordText={id:string; text:string; origin:string; kind:'document'|'snippet'|'metadata'; withdrawn?:boolean};
type Citation={claim:string; sourceId:string; quote:string; location?:string};
const digest=(value:string)=>createHash('sha256').update(value,'utf8').digest('hex');
const tidy=(s:string)=>s.normalize('NFC').replace(/\s+/gu,' ').trim();
const negative=/(?:禁止|不得|没有|无法|不能|并非|不支持|未能|不应|\b(?:no|not|never|cannot|without|failed|unable|lacks?)\b)/iu;
const values=(s:string)=>s.match(/(?<![\w.])[+-]?\d+(?:[.,]\d+)*(?:\s?(?:%|％|ms|kg|ppm|万元|小时|秒|倍))?/giu)??[];

/** Keep excerpt matches distinct from semantic support. No outcome grants tools or declares acceptance. */
export function reviewEvidence(sources:RecordText[], citations:Citation[]){
  if(!Array.isArray(sources)||sources.length>100||!Array.isArray(citations)||!citations.length||citations.length>32)
    throw Error('Expected 1–32 claims and at most 100 sources');
  const index=new Map<string,RecordText>();
  let bytes=0;
  for(const src of sources){
    if(!src||typeof src.id!=='string'||!src.id.trim()||src.id.length>500||index.has(src.id)||
        !['document','snippet','metadata'].includes(src.kind)||typeof src.origin!=='string'||src.origin.length>4096||
        typeof src.text!=='string'||(bytes+=Buffer.byteLength(src.text))>4_000_000)throw Error('Invalid or ambiguous source');
    index.set(src.id,src);
  }
  const rows=citations.map((entry,i)=>{
    if(!entry||typeof entry.claim!=='string'||!entry.claim.trim()||typeof entry.quote!=='string'||
        typeof entry.sourceId!=='string'||entry.sourceId.length>500||entry.claim.length>1600||entry.quote.length>2000)
      throw Error('Invalid citation');
    const source=index.get(entry.sourceId);
    const quote=tidy(entry.quote),claim=tidy(entry.claim);
    const out={claim:i+1,sourceId:entry.sourceId};
    if(!source)return {...out,state:'source_missing'};
    const trace={...out,origin:source.origin,sha256:digest(source.text),kind:source.kind};
    if(source.withdrawn)return {...trace,state:'retraction_notice'};
    if(quote.replace(/\s/gu,'').length<8)return {...trace,state:'insufficient_quote'};
    const content=tidy(source.text);
    const offset=content.indexOf(quote);
    if(offset<0)return {...trace,state:'quote_not_found'};
    const flags:string[]=[];
    if(content.indexOf(quote,offset+1)>=0)flags.push('ambiguous_location');
    if(values(claim).some(n=>!values(quote).includes(n)))flags.push('number_or_unit');
    const before=content.slice(Math.max(0,offset-100),offset).split(/[.!?。！？]/u).at(-1)||'';
    if(negative.test(claim)!==negative.test(before+quote))flags.push('negation');
    if(source.kind!=='document')flags.push('full_text_required');
    return {...trace,state:flags.length?'review_required':'quote_located',normalizedOffset:offset,flags};
  });
  return {version:1,rows,claims:rows.length,located:rows.filter(r=>r.state==='quote_located').length,
    distinctBodies:new Set(rows.flatMap(row=>'sha256'in row?[row.sha256]:[])).size,
    semanticVerdict:'not_assessed',mayAutoApprove:false};
}

/** Only completed reads from this turn. Do not mix file bodies, snippets and citation metadata. */
export function turnSources(blocks:readonly TurnBlock[]):RecordText[]{
  const out:RecordText[]=[];
  for(const block of blocks.slice(-120)){
    if(block.kind!=='tool'||block.status!=='done'||typeof block.result!=='string'||!block.result)continue;
    const arg=block.args as {path?:string}|null;
    if(['read','read_document','knowledge_read'].includes(block.name)){
      out.push({id:block.id,text:block.result.slice(0,24000),kind:'document',origin:arg?.path||block.name});
    }else if(block.name==='public_research_search'||block.name==='paper_lookup'){
      for(const line of block.result.split('\n').slice(0,16)){
        if(!line.startsWith('{'))continue;
        try{
          const row=JSON.parse(line);
          if(typeof row.url!=='string')continue;
          const publication=block.name==='paper_lookup';
          const text=publication?[row.title,row.abstract].filter(Boolean).join(' '):row.excerpt;
          if(typeof text==='string')out.push({id:block.id+'/'+digest(line).slice(0,16),text:text.slice(0,6000),kind:publication?'metadata':'snippet',
            origin:row.url,withdrawn:publication&&row.retractionNotice===true});
        }catch{/* Truncated tool output cannot anchor a citation. */}
      }
    }
  }
  return [...new Map(out.map(source=>[source.id,source])).values()].slice(-100);
}
