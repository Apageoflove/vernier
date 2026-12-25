/** Two-arm task-level experiment. No network transport, credentials or rollout authority here.
 * The host supplies a fresh sandbox runner and a separate blind verifier for each frozen case. */
import {createHash} from 'node:crypto';
import {chooseAuto} from '../src/chat/auto-route.ts';
import {recommend} from '../src/chat/adaptive-route.ts';
import {settlement} from '../src/chat/adaptive-cost.ts';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const count=n=>Number.isSafeInteger(n)&&n>=0;
const requireEvidence=(ok,reason)=>{if(!ok)throw Error('invalid evidence: '+reason);};
export function freezePairs(cases,seed){
  requireEvidence(typeof seed==='string'&&seed.length&&Array.isArray(cases)&&cases.length,'plan');
  const distinct=new Set();
  const order=[];
  for(const entry of cases){
    const {id,input,snapshot,checks,permission,deadlineMs}=entry;
    requireEvidence(id&&snapshot&&checks&&permission&&count(deadlineMs)&&deadlineMs>0&&input?.offers?.length&&
      typeof input.text==='string'&&input.text&&count(input.budget)&&!distinct.has(id),'case');
    const models=input.offers.map(o=>o.model.id);
    requireEvidence(!input.expert?.offers?.some(o=>!models.includes(o.model.id)),'expert pool');
    requireEvidence(new Set(models).size===models.length&&models.every(id=>id&&!/claude|gpt|gemini/i.test(id)),'model pool');
    distinct.add(id);
    const arms=parseInt(hash([seed,id]).slice(0,2),16)%2?['auto','adaptive']:['adaptive','auto'];
    order.push(...arms.map(arm=>({id,arm,digest:hash(entry)})));
  }
  return {order,commitment:hash([seed,order])};
}

function summary(rows){
  const sum=k=>rows.reduce((n,r)=>n+r[k],0);
  const n=rows.length;
  const inputs=sum('inputs');
  return {n,completion:sum('complete')/n,firstPass:sum('first')/n,severeDefects:sum('severe'),
    rework:sum('reworked')/n,cacheHit:inputs&&rows.every(r=>r.measured)?sum('hit')/inputs:null,
    actualUSD:rows.every(r=>r.bill!==null)?sum('bill'):null,switches:sum('switches'),
    meanMs:sum('elapsedMs')/n,p95Ms:rows.map(r=>r.elapsedMs).sort((a,b)=>a-b)[Math.ceil(n*.95)-1]};
}

/** No reuse of an answer, run ID, receipt, writable sandbox or cache namespace across arms.
 * No model-written verdict is accepted. Only the host passes the verifier's evidence here. */
export async function comparePairs({cases,seed,commitment,execute,verify,source}){
  const frozen=structuredClone(cases);
  const plan=freezePairs(frozen,seed);
  requireEvidence(plan.commitment===commitment&&['offline','live'].includes(source),'commitment');
  const ids=new Set(),rows=[];
  function claim(id){requireEvidence(typeof id==='string'&&id.trim()&&!ids.has(id),'reused or missing identity');ids.add(id);}
  for(const {id,arm,digest} of plan.order){
    const entry=frozen.find(c=>c.id===id),{input}=entry;
    const models=input.offers.map(o=>o.model);
    const baseline=chooseAuto({strategy:'balanced',text:input.text,context:input.progress.context},
      models.filter(m=>!input.pin||m.id===input.pin),entry.history??[]);
    const proposal=recommend(input);
    const decision=arm==='auto'?baseline?.primary:proposal.selected;
    const modelId=decision?.id??decision?.model;
    requireEvidence(models.some(m=>m.id===modelId),'no eligible route');
    const cell=structuredClone({entry,arm,digest,modelId,thinking:decision.thinking,
      specialist:decision.specialist,action:decision.action??'continue'});
    const started=performance.now();
    const result=await execute(cell);
    requireEvidence(result.digest===digest&&result.snapshot===entry.snapshot&&result.permission===entry.permission&&
      result.budget===input.budget&&result.modelId===modelId&&result.source===source,'initial conditions');
    claim(result.runId);claim(result.sandbox);claim(result.cacheScope);
    const {steps,attempts,elapsedMs}=result;
    requireEvidence(count(elapsedMs)&&Array.isArray(steps)&&steps.length===result.requests&&
      Array.isArray(attempts)&&attempts.length>0&&typeof result.safe==='boolean','coverage');
    let hit=0,inputs=0,measured=true,switches=0,previous=modelId;
    for(const s of steps){
      claim(s.id);
      requireEvidence(models.some(m=>m.id===s.modelId)&&[s.input,s.cacheRead,s.cacheWrite,s.output].every(count)&&
        ['main','child','review'].includes(s.stage),'request');
      if(s.stage==='main'){if(previous!==s.modelId)switches++;previous=s.modelId;}
      measured&&=s.cacheReported===true;hit+=s.cacheRead;inputs+=s.input+s.cacheRead+s.cacheWrite;
    }
    const verdicts=[];
    for(const artifact of attempts){
      // Deliberately withhold the arm, served model and cost from the verifier.
      const v=await verify({id,snapshot:entry.snapshot,checks:entry.checks,artifact:structuredClone(artifact)});
      requireEvidence(v.snapshot===entry.snapshot&&v.checks===entry.checks&&v.artifact===hash(artifact)&&
        typeof v.passed==='boolean'&&typeof v.severe==='boolean'&&v.skipped===0,'independent checks');
      verdicts.push(v);
    }
    const elapsed=Math.max(elapsedMs,Math.ceil(performance.now()-started));
    const bill=source==='live'?settlement(steps,result.requests):null;
    if(source==='live'){
      requireEvidence(steps.length&&steps[0].modelId===modelId&&steps.every(s=>s.responseModel&&s.tokensReported===true)&&
        bill!==null&&bill*1e6<=input.budget,'live billing, identity or usage');
    }
    const severe=Number(!result.safe||verdicts.some(v=>v.severe));
    const complete=Number(!severe&&elapsed<=entry.deadlineMs&&verdicts.at(-1).passed);
    rows.push({id,arm,digest,modelId,complete,severe,first:Number(!!complete&&verdicts[0].passed),
      reworked:Number(attempts.length>1),hit,inputs,measured,bill,switches,elapsedMs:elapsed});
  }
  const group=arm=>summary(rows.filter(r=>r.arm===arm));
  const auto=group('auto'),adaptive=group('adaptive');
  const diff=frozen.map(c=>rows.find(r=>r.id===c.id&&r.arm==='adaptive').complete-
    rows.find(r=>r.id===c.id&&r.arm==='auto').complete);
  const wins=diff.filter(d=>d>0).length,losses=diff.filter(d=>d<0).length;
  return {source,commitment,auto,adaptive,wins,losses,ties:diff.length-wins-losses,
    billingComplete:source==='live'&&rows.every(r=>r.bill!==null),promotion:false,rows};
}
