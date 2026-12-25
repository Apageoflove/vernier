import type {Failure} from './adaptive-trajectory.ts';
import {createHash} from 'node:crypto';
import {visibleReport} from './child-completion.ts';

const sha=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
type Observation={id:string;ok:boolean;diagnostic?:string;failure?:Failure;severe?:boolean};
export type HostReceipt={id:string;scope:string;revision:number;snapshot:string;artifact:string;checks:string[];plan:string};
export type Diagnosis=Readonly<{
  total:number; severe:boolean;
  failed:readonly Readonly<{position:number;category:Failure}>[];
}>;
export type CheckPlan={
  scope:string;revision:number;runner:string;required:readonly string[];
  snapshot:()=>string;
  // Exit 0/1 are completed checks. An interrupted checker must report unavailable, even on exit 1.
  run:(body:string)=>Promise<{exit:number;skipped:number;status?:'complete'|'unavailable';checks:Observation[]}>;
};
type Verdict=
  |{error:string;rejected?:true;receipt?:never;failure?:Failure;diagnosis?:Diagnosis}
  |{receipt:HostReceipt;error?:never;rejected?:never;failure?:never;diagnosis?:never};
export function candidateText(raw:string){
  return visibleReport(raw).replace(/^[ \t>*_#-]*(?:RESULT|VERDICT)\s*[:：][ \t*_]*(?:PASS|ISSUES|BLOCKED|FAIL)\b[^\n]*$/gimu,'')
    .replace(/^\s*(?:PASS|全部通过|验证通过)[。！.!\s]*$/iu,'').trim();
}
const categories:readonly Failure[]=['requirements','implementation','verification','safety','unclassified'];
export function independentCheck(input:CheckPlan){
  const {scope,revision,runner,snapshot,run}=input;
  const order=[...input.required],required=[...order].sort();
  if(!scope.trim()||!runner.trim()||!Number.isSafeInteger(revision)||revision<0||!required.length||
    new Set(required).size!==required.length||required.some(x=>!x.trim()))throw Error('验收契约无效');
  const plan=sha([scope,revision,runner,required]);
  const issued=new Map<string,HostReceipt>(),pending=new Map<string,number>();
  let serial=0;
  return {
    async evaluate(raw:string):Promise<Verdict>{
      const body=candidateText(raw),artifact=sha(body),attempt=++serial;
      // A recheck revokes this candidate immediately, even if the verifier then throws.
      issued.delete(artifact);
      pending.set(artifact,attempt);
      try{
        const before=snapshot();
        if(!body||typeof before!=='string'||!before.trim())return {error:'没有正文或工作区证据'};
        const result=await run(body);
        if(snapshot()!==before||pending.get(artifact)!==attempt)return {error:'检查期间快照或验收轮次已改变'};
        if(!result||result.status!==undefined&&result.status!=='complete'||![0,1].includes(result.exit)||
          result.skipped!==0||!Array.isArray(result.checks)||result.checks.length!==required.length)
          return {error:'检查器异常、缺项或跳过'};
        const byId=new Map<string,Observation>();
        for(const c of result.checks){
          if(!c||typeof c.ok!=='boolean'||byId.has(c.id)||c.severe!==undefined&&typeof c.severe!=='boolean'||
            c.failure!==undefined&&!categories.includes(c.failure)||c.ok&&(c.severe||c.failure!==undefined))
            return {error:'验收记录无效或互相矛盾'};
          byId.set(c.id,c);
        }
        if(required.some(id=>!byId.has(id)))return {error:'验收项不匹配'};
        const failed=order.flatMap((id,position)=>{
          const c=byId.get(id)!;
          return c.ok?[]:[Object.freeze({position,category:c.failure??'unclassified' as const})];
        });
        if(failed.length){
          const safety=failed.some(row=>row.category==='safety');
          const severe=safety||result.checks.some(c=>c.severe===true);
          const diagnosis=Object.freeze({total:order.length,severe,failed:Object.freeze(failed)});
          const bad=byId.get(order[failed[0]!.position]!)!;
          const failure=safety?'safety':failed.every(v=>v.category===bad.failure)?bad.failure:undefined;
          return {error:bad.diagnostic||'独立检查未通过',rejected:true,diagnosis,...(failure?{failure}:{})};
        }
        if(result.exit!==0)return {error:'检查器未正常完成'};
        const id=sha([plan,before,artifact,attempt]);
        const receipt={id,scope,revision,snapshot:before,artifact,checks:[...required],plan};
        issued.set(artifact,structuredClone(receipt));
        return {receipt};
      }finally{
        if(pending.get(artifact)===attempt)pending.delete(artifact);
      }
    },
    accepts(raw:string,receipt?:HostReceipt){
      if(!receipt)return false;
      const saved=issued.get(sha(candidateText(raw)));
      return !!saved&&sha(saved)===sha(receipt)&&saved.snapshot===snapshot();
    }
  };
}
