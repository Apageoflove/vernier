import {independentCheck} from './independent-check.ts';

/** Only an explicit row contract permits structural repair. Never invent a row,
 * execute markup, or select one of several candidate answers. */
export function guardRows(raw:string,size:number,matrix=false):unknown[]{
 if(!Number.isSafeInteger(size)||size<1||size>10000)throw Error('无效的行契约');
 // A matrix contract has exactly two dimensions. Some transports wrap each JSONL row as a one-row matrix.
 const flat=(row:unknown):row is unknown[]=>Array.isArray(row)&&!row.some(Array.isArray);
 const valid=(v:unknown):v is unknown[]=>Array.isArray(v)&&v.length===size&&(!matrix||v.every(flat));
 const unwrap=(v:unknown)=>matrix&&Array.isArray(v)&&v.length===size&&v.every(x=>Array.isArray(x)&&x.length===1&&flat(x[0]))
   ? v.map(x=>x[0]) : v;
 const parse=(s:string)=>{try{return JSON.parse(s)}catch{return undefined}};
 const source=raw.trim();
 const plain=unwrap(parse(source));
 if(valid(plain))return plain;
 // Strip complete transport envelopes at the boundary only. Preserve JSON strings byte-for-byte.
 const text=source.replace(/^(?:<tool_calls?>[\s\S]*?<\/tool_calls?>\s*)+/iu,'')
   .replace(/\s*<tool_calls?>[^<>]*<\/tool_calls?>$/iu,'')
   .replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/giu,'').trim();
 const direct=unwrap(parse(text));
 if(valid(direct))return direct;
 const lines=text.split(/\r?\n/u).map(line=>parse(line.replace(/,\s*$/u,'')));
 const separate=unwrap(lines);
 if(valid(separate)&&separate.every(Array.isArray))return separate;
 // One missing outer bracket or a trailing comma is unambiguous only with complete inner rows.
 if(/^\[\s*\[/u.test(text)){
   const closed=parse(text.replace(/,\s*$/u,'')+']');
   if(valid(closed)&&closed.every(Array.isArray))return closed;
   const trailing=parse(text.replace(/,\s*\]$/u,']'));
   if(valid(trailing)&&trailing.every(Array.isArray))return trailing;
 }
 throw Error('未按契约提交完整数组');
}

/** For machine-readable tasks whose host explicitly declares independently checkable rows.
 * Never splice a program or a free-form review. Recheck the entire assembled artifact.
 */
export function checkedRows(plan:{
 scope:string;revision:number;runner:string;size:number;matrix?:boolean;snapshot:()=>string;
 verify:(index:number,row:unknown)=>boolean;
}){
 if(!Number.isSafeInteger(plan.size)||plan.size<1||plan.size>10000)throw Error('无效的行契约');
 const ids=Array.from({length:plan.size},(_,i)=>String(i));
 const snapshot=plan.snapshot;
 const baseline=snapshot();
 const parse=(text:string):unknown[]=>{
   return guardRows(text,ids.length,plan.matrix);
 };
 const check=(rows:unknown[])=>ids.map((id,i)=>({id,ok:plan.verify(i,rows[i])===true}));
 const gate=independentCheck({...plan,required:ids,run:async body=>({exit:0,skipped:0,checks:check(parse(body))})});
 let prior:unknown[]|undefined;
 let version=0,checking=false;
 return {
   async submit(raw:string,expected:number){
    if(!baseline||snapshot()!==baseline||version!==expected)throw Error('题面或候选版本已变更');
    const incoming=parse(raw);
    const kept:number[]=[];
    const merged=incoming.map((row,i)=>{
     if(prior&&plan.verify(i,prior[i])===true){kept.push(i);return prior[i]}
     return row;
    });
    const body=JSON.stringify(merged);
    // Identical merged candidates race on the same verifier key. Only the first
    // submission for this version may own the check, including when it fails.
    if(checking)throw Error('本版本正在复核');
    checking=true;
    let verification;
    try{verification=await gate.evaluate(body);}
    finally{checking=false;}
    if(snapshot()!==baseline||version!==expected)throw Error('复核期间版本已变更');
    const marks=check(merged).map(c=>c.ok);
    if(marks.every(Boolean)!==gate.accepts(body,verification.receipt))throw Error('验卷不一致');
    prior=merged;version++;
    return {version,kept,body,marks,receipt:verification.receipt,failed:ids.filter((_,i)=>!marks[i])};
   },
   accepts:gate.accepts
 };
}
