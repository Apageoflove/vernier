import {checkpoint,type Checkpoint} from './adaptive-trajectory.ts';
import type {TurnBlock} from './types.ts';

type Case={family:string;after:Checkpoint['after'];vector:readonly number[]};
type Example=Case&{failure:boolean;tools:number};
const natural=(x:number)=>Number.isSafeInteger(x)&&x>=0;
const dimensions=7;
export function prefixVector(n:Checkpoint['after'],query:number,output:number,largest:number,args:number,
  errors:number,uniqueArgs:number,uniqueOutputs:number){
  if(![4,12].includes(n)||![query,output,largest,args,errors,uniqueArgs,uniqueOutputs].every(natural)||
      largest>output||output>largest*n||errors>n||!uniqueArgs||uniqueArgs>n||!uniqueOutputs||uniqueOutputs>n)
    throw Error('无效的阶段计数');
  return [Math.log1p(query),Math.log1p(output),Math.log1p(largest),Math.log1p(args),
    errors/n,1-uniqueArgs/n,1-uniqueOutputs/n];
}

/** Count sizes and repetition only. Raw arguments and output must not escape this call. */
export function measurePrefix(prompt:string,blocks:readonly TurnBlock[]){
  const point=checkpoint(blocks);
  if(!point)return null;
  const tools=blocks.filter(b=>b.kind==='tool');
  const args=tools.map(b=>JSON.stringify(b.args??null));
  const outputs=tools.map(b=>b.result);
  const sizes=outputs.map(s=>Buffer.byteLength(s));
  return prefixVector(point.after,Buffer.byteLength(prompt),sizes.reduce((a,b)=>a+b,0),Math.max(...sizes),
    args.reduce((s,x)=>s+Buffer.byteLength(x),0),tools.filter(t=>t.status==='error').length,
    new Set(args).size,new Set(outputs).size);
}

function check(c:Case){
  if(!c.family||![4,12].includes(c.after)||c.vector.length!==dimensions||
     !Array.from(c.vector).every((x,i)=>Number.isFinite(x)&&x>=0&&x<=(i<4?40:1)))throw Error('无效的轨迹特征');
}

/** Standardize within the training partition. Solve the positive definite normal
 * equations for two responses together. No fitting on the held-out task. */
export function landmarkModel(target:Case,input:readonly Example[]){
  check(target);
  const seen=new Set([target.family]);
  const rows=input.filter(row=>{
    check(row);
    if(typeof row.failure!=='boolean'||!natural(row.tools))throw Error('无效的轨迹标签');
    if(seen.has(row.family)||row.after!==target.after)return false;
    seen.add(row.family);return true;
  });
  const n=rows.length;
  if(n<30)return null;
  const mean=(f:(r:Example)=>number)=>rows.reduce((s,r)=>s+f(r),0)/n;
  const mu=target.vector.map((_,j)=>mean(r=>r.vector[j]!));
  const sigma=mu.map((m,j)=>Math.sqrt(mean(r=>(r.vector[j]!-m)**2)));
  const scale=(r:Case)=>mu.map((m,j)=>sigma[j]!>1e-9?(r.vector[j]!-m)/sigma[j]!:0);
  const d=dimensions,intercept=[mean(r=>+r.failure),mean(r=>Math.log1p(r.tools))];
  const a=mu.map((_,i)=>Array.from({length:d+2},(_,j)=>i===j?n/4:0));
  for(const r of rows){
    const x=scale(r),z=[...x,+r.failure-intercept[0]!,Math.log1p(r.tools)-intercept[1]!];
    for(let i=0;i<d;i++)for(let j=0;j<d+2;j++)a[i]![j]=a[i]![j]!+x[i]!*z[j]!;
  }
  for(let k=0;k<d;k++){
    const pivot=a[k]![k]!;
    for(let j=k;j<d+2;j++)a[k]![j]=a[k]![j]!/pivot;
    for(let i=0;i<d;i++)if(i!==k){
      const multiple=a[i]![k]!;
      for(let j=k;j<d+2;j++)a[i]![j]=a[i]![j]!-multiple*a[k]![j]!;
    }
  }
  const [risk,logTools]=intercept.map((c,j)=>scale(target).reduce((s,x,i)=>s+x*a[i]![d+j]!,c));
  return {n,risk:Math.min(1,Math.max(0,risk!)),tools:Math.min(Number.MAX_SAFE_INTEGER,Math.max(0,Math.expm1(logTools!)))};
}
