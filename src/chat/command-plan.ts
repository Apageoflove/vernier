import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { resultText } from './engine-stream.ts';
import { dispatchReady } from './supervisor-plan.ts';
import type { ToolDefinition } from './types.ts';
import { createHash } from 'node:crypto';

const nodeName = Type.String({pattern:'^[A-Za-z][A-Za-z0-9_-]{0,31}$'});
const parameters = Type.Object({
  slots: Type.Optional(Type.Integer({minimum:1,maximum:4})),
  nodes: Type.Array(Type.Object({
    id: nodeName,
    after: Type.Optional(Type.Array(nodeName,{maxItems:7,uniqueItems:true})),
    command: Type.String({minLength:1,maxLength:8192}),
    timeout: Type.Optional(Type.Integer({minimum:1,maximum:120})),
  },{additionalProperties:false}),{minItems:2,maxItems:8}),
},{additionalProperties:false});

type CommandNode = {id:string;after?:string[];command:string;timeout?:number};
const reference = /\{\{([a-z][a-z0-9_-]*)\}\}/giu;

type Step = {id:string;state:'started'|'succeeded'|'failed';callId?:string;integer?:string};
export type CommandPoint = {digest:string;steps:Step[]};
type Journal = {previous?:CommandPoint;save:(point:CommandPoint)=>void};

// A command may change its cwd, follow an alias or call a script. An unproven
// target must not be treated as disjoint merely because its spelling differs.
let writerTail=Promise.resolve();
async function withWriterSlot<T>(work:()=>Promise<T>,signal?:AbortSignal){
  const previous=writerTail;
  const next=Promise.withResolvers<void>();
  writerTail=previous.then(()=>next.promise);
  const cancelled=Promise.withResolvers<never>();
  const abort=()=>cancelled.reject(Error('命令已取消'));
  signal?.addEventListener('abort',abort,{once:true});
  try{
    signal?.throwIfAborted();
    await Promise.race([previous,cancelled.promise]);
    signal?.throwIfAborted();
    return await work();
  }finally{
    signal?.removeEventListener('abort',abort);
    next.resolve();
  }
}

// This is a scheduling classification only. Every child still goes through Pi.
function computation(shell:string,command:string){
  if(shell==='bash')return /^echo +[-+]?\d+$/u.test(command.trim());
  const body=command.trim().replace(/^Start-Sleep +-Seconds +\d+\r?\n/iu,'');
  if(/^[\d(][\d.()\s+*/%-]*$/u.test(body))return true;
  if(/^\[math\]::(?:Pow|Max|Min|Abs|Sqrt)\([\d., +*-]+\)$/iu.test(body))return true;
  if(/^\(\d+\.\.\d+ *\| *Measure-Object +-(?:Sum|Minimum|Maximum|Average)\)\.\w+$/iu.test(body))return true;
  // A local numeric accumulator over a bounded range, without arbitrary cmdlets.
  return /^(?:\[long\])?\$(\w+) *= *\d+\s+foreach *\(\$(\w+) +in +\d+\.\.\d+\) *\{ *\$\1 *[+*-]= *\$\2 *\}\s+\$\1$/iu.test(body);
}

/** Validate the entire plan before requesting even the first tool. */
export function commandGraph(nodes:CommandNode[]) {
  if (!Array.isArray(nodes) || nodes.length<2 || nodes.length>8) throw Error('请提交 2–8 个命令节点');
  const jobs=nodes.map(({id,after,command,timeout})=>({
    requestId:id, parents:after??[], command, timeout,
  }));
  const ids=new Set(jobs.map(job=>job.requestId));
  if (ids.size!==jobs.length) throw Error('命令节点名称重复');
  for (const job of jobs) {
    if (!job.command.trim() || job.parents.some(id=>!ids.has(id))) throw Error('命令为空或依赖不存在');
    for (const match of job.command.matchAll(reference)) {
      if (!job.parents.includes(match[1])) throw Error('只能引用直接依赖的整数结果');
    }
  }
  const reachable=new Set<string>();
  for (let pass=0;pass<jobs.length;pass++) {
    for (const job of jobs) if (job.parents.every(id=>reachable.has(id))) reachable.add(job.requestId);
  }
  if (reachable.size!==jobs.length) throw Error('命令图存在循环依赖');
  return jobs;
}

/** Pi dispatches each child through the same tool_call, permission, approval,
 * cancellation and tool_result handlers as a direct foreground shell call. */
export function commandPlanTool(shell:'bash'|'powershell',begin:()=>()=>boolean,journal?:()=>Journal):ToolDefinition {
  return {
    name:'run_commands',label:'按依赖执行前台命令',parameters,exposure:'model-only',executionMode:'sequential',
    description:'当多个独立前台命令需要并行或按依赖调度时，提交 2–8 个 '+shell+' 节点。after 列出直接依赖的 id，成功后立即就绪。slots 默认 3，最多 4。每条命令独立校验和审批。只可用 {{id}} 引用直接依赖输出的单个安全整数。不要并发操作相同的可写目标。失败时只补未完成项。',
    async execute(_,params,signal,_update,ctx) {
      const {nodes,slots=3}=params as {nodes:CommandNode[];slots?:number};
      if (!Number.isSafeInteger(slots) || slots<1 || slots>4) throw Error('并发数须在 1–4 之间');
      const jobs=commandGraph(nodes);
      const valid=begin();
      const active=()=>!signal?.aborted && valid();
      const store=journal?.();
      const digest=createHash('sha256').update(JSON.stringify([shell,jobs])).digest('hex');
      const saved=store?.previous;
      const prior=saved?.digest===digest && Array.isArray(saved.steps) ? saved.steps : [];
      const steps=new Map(prior.map(step=>[step.id,step]));
      const record=(step:Step)=>{
        steps.set(step.id,step);
        store?.save({digest,steps:[...steps.values()]});
      };
      const results=new Map<string,{callId:string;output:string}>();
      const rows=await dispatchReady(jobs,slots,active,()=>true,async (job,_,receipt)=>{
        const previous=steps.get(job.requestId);
        if(previous?.state==='started')return 'refused';
        if(previous?.state==='succeeded' && previous.callId){
          receipt.replayed=true;
          results.set(job.requestId,{callId:previous.callId,output:previous.integer??''});
          return 'succeeded';
        }
        // Never splice arbitrary child text into an executable string. Substitution
        // precedes the normal permission check so the operator sees the final input.
        const command=job.command.replace(reference,(_,id:string)=>{
          const value=results.get(id)?.output.trim();
          if (!value || !/^-?\d{1,16}$/u.test(value) || !Number.isSafeInteger(Number(value))) {
            throw Error('依赖没有返回单个安全整数');
          }
          return String(Number(value));
        });
        const input=job.timeout ? {command,timeout:job.timeout} : {command};
        const dispatch=async()=>{
          if(!active())return 'cancelled' as const;
          // Persist intent before dispatch. A missing result after a crash is
          // ambiguous, and must never be interpreted as permission to repeat.
          record({id:job.requestId,state:'started'});
          const child=await ctx.executeTool(shell,input,{signal});
          const output=resultText(child.result);
          const callId=child.toolCall.id;
          results.set(job.requestId,{callId,output});
          if (signal?.aborted) return 'cancelled' as const;
          const state=child.isError?'failed' as const:'succeeded' as const;
          const value=output.trim();
          record({id:job.requestId,state,callId,
            ...(/^-?\d{1,16}$/u.test(value)&&Number.isSafeInteger(Number(value))?{integer:value}:{})});
          return state;
        };
        return computation(shell,command)?dispatch():withWriterSlot(dispatch,signal);
      });
      const receipts=rows.map(row=>{
        const result=results.get(row.id);
        return {...row,callId:result?.callId,output:result?.output.slice(0,1500),
          ...(steps.get(row.id)?.state==='started'?{uncertain:true,reason:'未确认上次操作结果，请先核实，禁止自动重放。'}:{})};
      });
      const output={settled:rows.every(row=>row.state==='succeeded'),receipts};
      return {content:[{type:'text',text:JSON.stringify(output)}],details:output};
    },
  };
}
