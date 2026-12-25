import { createHash } from 'node:crypto';
import type {CheckHint} from './adaptive-recovery.ts';
import type { Living } from './living-goals.ts';
import type { Requirement } from './requirements-ledger.ts';
import type { Turn } from './types.ts';

const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export type Boundary = {
  turn:Turn; state?:Living; rows:readonly Requirement[]; scope:string; permissions:number;
  review?:CheckHint;
  pending:boolean; cancelled:boolean; uncertainBill:boolean;
};

/** Rebuild from the current durable turn and requirement ledger, including after restart.
 * No raw tool output, assistant text, paths from tool arguments, approval grants or reasoning. */
export function transfer(b:Boundary){
  const {state,turn}=b;
  if(b.cancelled||turn.undone||turn.hidden||!b.scope||!Number.isSafeInteger(b.permissions)||b.permissions<0)
    return {hold:'cancelled'} as const;
  if(b.uncertainBill||turn.outcome||turn.operatorPause||state?.conflicts.length||b.pending||
    turn.blocks.some(v=>v.kind==='approval'&&!['allow','allow_always'].includes(v.decision)||
      v.kind==='tool'&&['running','denied'].includes(v.status)||v.kind==='subagent'&&v.status==='running'))
    return {hold:'unresolved'} as const;
  const rows=b.rows.filter(r=>r.turnId===turn.id&&r.status!=='dropped-by-user');
  const refs=turn.blocks.flatMap(v=>{
    if(v.kind==='tool')return [[v.id,v.status,v.endedAt]];
    if(v.kind==='subagent')return [[v.id,v.status,v.hostReceipt?.id??null]];
    if(v.kind==='change')return [[v.id,v.change.reverted?'reverted':'changed',null]];
    return [];
  });
  const brief={
    goal:turn.userText,revision:state?.epoch??0,requested:turn.messages?.slice(1).map(m=>m.text)??[],
    constraints:state?.rules??[],access:turn.access,scope:turn.scope,focus:state?.focus,
    remaining:state?.nodes.filter(n=>n.state==='open').map(n=>n.text)??[],
    acceptance:rows.map(r=>({id:r.id,revision:r.revision,status:r.status,criterion:r.text,
      evidence:r.evidence?hash(r.evidence):null})),
    // Positions refer to the ordered subset of active host checks, not to the full ledger.
    ...(b.review?{review:{...b.review,criteria:rows.filter(r=>!r.kind&&!r.specEvidence).map(r=>r.id)}}:{}),
    receipts:refs.slice(-16),olderReceipts:Math.max(0,refs.length-16),
    failures:refs.filter(r=>['failed','error','reverted'].includes(String(r[1]))).slice(-8),
    verifiedChecks:turn.verification?.checks.map(c=>[c.toolId,c.exitCode]).slice(-12)??[]
  };
  const body=JSON.stringify(brief);
  // Clipping a restriction or dropping a newer instruction can turn a summary into a different job.
  if(Buffer.byteLength(body)>12288)return {hold:'requires-compaction'} as const;
  const binding=hash([b.scope,b.permissions,turn.conversationId,turn.id,turn.modelId,state,refs,body]);
  return {binding,body} as const;
}

export function handoffContext(previous:string,b:Boundary){
  const fresh=transfer(b);
  if(!fresh.binding||fresh.binding!==previous)return null;
  const check=b.review?'独立验收未通过。position 从 0 起对应 review.criteria 内的需求编号。保留已通过部分，先定位失败项，修复后重新全量验收。不得自行扩权。\n':'';
  return '宿主交接记录，仅作上下文。约束和审批以当前宿主为准。按回执核对已完成工作，禁止重复有副作用的操作。\n'+check+fresh.body;
}
