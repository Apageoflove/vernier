/** Single audited HTTPS connector. The approved endpoint must enforce the cumulative per-job maximum. */
import type { Remote } from './host-service.ts';
import type { OrchestralTransport,OrchestralReply } from './orchestral.ts';

export type Approval={project:string;conversationId:string;profile:string;jobId:string;modelId:string;endpoint:string;rate:number;limit:number;until:number};
const refuse=():never=>{throw Error('缺少匹配当前任务的宿主预算批复，或通道未确认账单');};

/** Cap the actual streamed bytes, including responses without Content-Length. */
async function bytes(response:Response,max:number){
  if(!response.ok||response.redirected||!response.body) return refuse();
  const chunks:Buffer[]=[];
  let n=0;
  for await(const chunk of response.body){
    n+=chunk.byteLength;
    if(n>max) return refuse();
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** No secret in the DB or subprocess. Re-read the operator grant before every provider operation. */
export function singleChannel(grant:()=>Approval|undefined,gate:()=>void,request:typeof fetch=fetch){
  function authorize({config,job}:Remote){
    gate();
    const a=grant();
    if(!a||a.endpoint!==config.endpoint||!a.endpoint.startsWith('https://')||a.project!==job.project||a.conversationId!==job.conversationId||
       a.jobId!==job.id||a.profile!==config.id||config.modelId!==a.modelId||!Number.isSafeInteger(a.until)||Date.now()>=a.until||
       a.rate!==config.rate||a.limit!==config.limit||job.cost>a.limit||!a.rate) return refuse();
  }
  async function send(r:Remote,input:Record<string,unknown>,signal:AbortSignal){
    authorize(r);
    const init:RequestInit={method:'POST',signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),credentials:'omit',redirect:'error',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+r.key,'Idempotency-Key':String(input.requestId??r.job.id)+'-'+input.op},
      body:JSON.stringify({...input,modelId:r.config.modelId,jobId:r.job.id,rate:r.config.rate,maxMicroUSD:r.job.cost})};
    try{
      signal.throwIfAborted();
      if(input.op==='submit')r.beforeSubmit?.();
      const response=await request(r.config.endpoint!,init);
      if(input.op==='download'){
        if(response.headers.get('content-type')?.split(';')[0]!=='video/mp4')return refuse();
        return {state:'downloaded',bytes:await bytes(response,16*1024*1024)};
      }
      return JSON.parse((await bytes(response,8192)).toString()) as Record<string,unknown>;
    }catch{return refuse();}
  }
  function transport(r:Remote):OrchestralTransport{
    return async(input,key,signal)=>{
      if(key!==r.key||input.modelId!==r.config.modelId) return refuse();
      const reply=await send(r,{...input},signal);
      if(!['accepted','pending','done','cancelled','unknown','downloaded','rejected'].includes(String(reply.state))) return refuse();
      return reply as OrchestralReply;
    };
  }
  async function settle(r:Remote){
    const invoice:Record<string,unknown>=await send(r,{op:'invoice'},AbortSignal.timeout(8000));
    if(invoice.state!=='settled'||invoice.jobId!==r.job.id||typeof invoice.microUSD!=='number'||!Number.isSafeInteger(invoice.microUSD)
      ||invoice.microUSD<0||invoice.microUSD>r.job.cost) return refuse();
    return invoice.microUSD;
  }
  return {authorize,transport,settle};
}
