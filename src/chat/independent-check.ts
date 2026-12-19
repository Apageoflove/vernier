import {createHash} from 'node:crypto';
import {visibleReport} from './child-completion.ts';

const sha=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
type Observation={id:string;ok:boolean;diagnostic?:string};
export type HostReceipt={id:string;scope:string;revision:number;snapshot:string;artifact:string;checks:string[];plan:string};
export type CheckPlan={
  scope:string;revision:number;runner:string;required:readonly string[];
  snapshot:()=>string;
  // Host code owns the executable and the expected assertions. Candidate text is data only.
  run:(body:string)=>Promise<{exit:number;skipped:number;checks:Observation[]}>;
};
export function candidateText(raw:string){
  return visibleReport(raw).replace(/^[ \t>*_#-]*(?:RESULT|VERDICT)\s*[:：][ \t*_]*(?:PASS|ISSUES|BLOCKED|FAIL)\b[^\n]*$/gimu,'')
    .replace(/^\s*(?:PASS|全部通过|验证通过)[。！.!\s]*$/iu,'').trim();
}
export function independentCheck(input:CheckPlan){
  const {scope,revision,runner,snapshot,run}=input;
  const required=[...input.required].sort();
  if(!scope||!runner||!Number.isSafeInteger(revision)||!required.length||new Set(required).size!==required.length||required.some(x=>!x.trim()))throw Error('验收契约无效');
  const plan=sha([scope,revision,runner,required]);
  const issued=new Map<string,HostReceipt>();
  return {
    async evaluate(raw:string){
      const body=candidateText(raw),before=snapshot();
      if(!body||!before)return {error:'没有正文或工作区证据'};
      const result=await run(body);
      if(snapshot()!==before)return {error:'检查期间快照已改变'};
      const ids=result.checks.map(c=>c.id).sort();
      if(result.exit!==0||result.skipped!==0||sha(ids)!==sha(required)||result.checks.some(c=>c.ok!==true)){
        const bad=result.checks.find(c=>!c.ok);
        return {error:bad?.diagnostic||'检查未通过、缺项或跳过'};
      }
      const artifact=sha(body),id=sha([plan,before,artifact]);
      const receipt={id,scope,revision,snapshot:before,artifact,checks:ids,plan};
      issued.set(id,structuredClone(receipt));
      return {receipt};
    },
    accepts(raw:string,receipt?:HostReceipt){
      if(!receipt)return false;
      const saved=issued.get(receipt.id);
      return !!saved && sha(saved)===sha(receipt) && saved.snapshot===snapshot() && saved.artifact===sha(candidateText(raw));
    }
  };
}
