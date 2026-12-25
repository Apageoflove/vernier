import {createHash} from 'node:crypto';
import {candidateText,type Diagnosis} from './independent-check.ts';

type ReviewContext={
  conversation:string;turn:string;scope:string;permissions:number;epoch:number;service:string;thinking:string;
  runner:string;revision:number;plan:string;snapshot:string;
  criteria:readonly {id:string;revision?:number;text:string}[];
};
export type ReviewNote=Diagnosis&{
  binding:string; attempt:string; state:'failed'|'repeated'; proof:string;
};
export type CheckHint=ReturnType<typeof recoverChecks>;
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const text=(s:string)=>typeof s==='string'&&s.trim().length>0;
function requireValid(ok:unknown):asserts ok{
  if(!ok)throw Error('独立验收检查点不完整或已过期，需核对任务');
}
function bind(c:ReviewContext){
  const {turn,conversation,scope,permissions,epoch,service,thinking,runner,revision,plan,snapshot,criteria}=c;
  requireValid([turn,conversation,scope,service,thinking,runner,plan,snapshot].every(text)&&
    [permissions,epoch,revision].every(count)&&criteria.length&&new Set(criteria.map(r=>r.id)).size===criteria.length);
  const rows=criteria.map(r=>{
    requireValid(text(r.id)&&text(r.text)&&count(r.revision??0));
    return [r.id,r.revision??0,r.text];
  });
  return digest([conversation,turn,scope,permissions,epoch,service,thinking,runner,revision,plan,snapshot,rows]);
}
function check(d:Diagnosis,total:number){
  requireValid(d.total===total&&typeof d.severe==='boolean'&&Array.isArray(d.failed)&&d.failed.length&&
    d.failed.length<=total&&new Set(d.failed.map(r=>r.position)).size===d.failed.length);
  for(const f of d.failed)requireValid(count(f.position)&&f.position<total&&
    ['requirements','implementation','verification','safety','unclassified'].includes(f.category));
}

// This checksum detects stale or damaged local state. Only the host can supply a trusted note.
export function noteRejection(context:ReviewContext,d:Diagnosis,body:string,previous?:ReviewNote):ReviewNote{
  const binding=bind(context),candidate=candidateText(body);
  check(d,context.criteria.length);
  requireValid(text(candidate));
  const failed=d.failed.map(({position,category})=>({position,category})).sort((a,b)=>a.position-b.position);
  const severe=d.severe||failed.some(r=>r.category==='safety');
  const attempt=digest([binding,candidate,failed,severe]);
  const state=previous?.attempt===attempt?'repeated' as const:'failed' as const;
  const record={binding,attempt,state,total:d.total,severe,failed};
  return {...record,proof:digest(record)};
}

export function recoverChecks(note:ReviewNote,c:ReviewContext){
  const {proof,...record}=note;
  requireValid(proof===digest(record)&&note.binding===bind(c)&&/^[0-9a-f]{64}$/.test(note.attempt));
  check(note,c.criteria.length);
  if(note.severe||note.failed.some(f=>f.category==='safety'))throw Error('严重缺陷待独立复核，禁止自动恢复');
  if(note.state==='repeated')throw Error('同一产物重复未通过相同检查，停止重复调用');
  requireValid(note.state==='failed');
  const failed=note.failed.map(({position,category})=>({position,category}));
  const kinds=new Set(failed.map(r=>r.category));
  const action=kinds.has('requirements')?'clarify':kinds.has('implementation')?'repair':
    kinds.size===1&&kinds.has('verification')?'verify':'inspect';
  return {action,passed:note.total-failed.length,failed};
}
