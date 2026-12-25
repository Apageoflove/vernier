import {createHash} from 'node:crypto';
import {settlement} from './adaptive-cost.ts';
import {upperTail} from './adaptive-reference.ts';
import {THINKING_LEVELS,type StepUsage,type ThinkingLevel} from './types.ts';

type Service={model:string;served:string;version:string;thinking:ThinkingLevel};
export type Intervention={main:Service;child:Service;domain:string;role:string;fingerprint:string;policy:string;scope:string};
type Scenario={family:string;snapshot:string;target:string;permission:string;checks:string;budget:number;deadline:number};
/** Trusted host view of a run. The reader checks the billed request chain and the independent
 * artifact verdict before returning it. run is the dedicated ledger turn ID. Each arm
 * uses its own conversation. This is not a schema for renderer/model input. */
export type Receipt=Scenario&{commitment:string;run:string;sandbox:string;cache:string;expert:boolean;
  source:'live';main:Service;child:Service|null;role:string|null;fingerprint:string|null;
  revision:string;requests:number;steps:StepUsage[];elapsed:number;
  rework:boolean;skipped:number;passed:boolean;severe:boolean;independent:boolean};
const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const count=(v:number)=>Number.isSafeInteger(v)&&v>=0;
function requireValid(ok:unknown):asserts ok{
  if(!ok)throw Error('专家配对证据缺失、重复或不匹配');
}
function text(s:string){return typeof s==='string'&&s.trim()===s&&s.length>0;}
const same=(a:Service,b:Service)=>a&&a.model===b.model&&a.served===b.served&&a.version===b.version&&a.thinking===b.thinking;
function key(b:Intervention){
  const fields=[b.scope,b.policy,b.domain,b.role,b.fingerprint];
  for(const s of [b.main,b.child]){
    requireValid(THINKING_LEVELS.includes(s.thinking));
    fields.push(s.model,s.version,s.served,s.thinking);
  }
  requireValid(fields.every(text));
  return hash(fields);
}
const contract=(t:Scenario)=>[t.family,t.snapshot,t.target,t.permission,t.checks,t.budget,t.deadline];
const issued=new WeakSet<object>();

/** One frozen comparison. Both arms must account for all requests. Missing trials cannot
 * disappear from the denominator. A late run is scored as a loss of completion. */
export function freezeIntervention(input:Intervention,bank:readonly Scenario[],until:number){
  const binding=structuredClone(input),scope=key(binding),trials=structuredClone(bank);
  requireValid(count(until)&&until&&trials.length&&new Set(trials.map(t=>t.family)).size===trials.length&&
    new Set(trials.map(t=>hash([t.snapshot,t.target]))).size===trials.length);
  for(const t of trials)requireValid([t.family,t.snapshot,t.target,t.permission,t.checks].every(text)&&
    count(t.budget)&&count(t.deadline)&&t.deadline);
  const commitment=hash([scope,trials.map(contract),until]);
  let consumed=false;
  return Object.freeze({commitment,assess(read:(trial:Readonly<Scenario>,expert:boolean)=>Receipt,now=Date.now()){
    // A reader cannot inspect the first verdict and substitute a different trial on this handle.
    requireValid(!consumed&&count(now)&&now<until);
    consumed=true;
    const metrics=()=>({completed:0,firstPass:0,severe:0,reworked:0,elapsed:0,requests:0,cost:0,read:0,input:0});
    const control=metrics(),assisted=metrics();
    function summary(m:ReturnType<typeof metrics>){
      const {read,input,cost,...rest}=m;
      const actualMicroUSD=Math.round(cost);
      requireValid([actualMicroUSD,input,read,m.requests,m.elapsed].every(count));
      return Object.freeze({...rest,actualMicroUSD,cacheHit:input?read/input:null});
    }
    const seen=new Set<string>();
    function claim(id:string){
      requireValid(text(id)&&!seen.has(id));seen.add(id);
    }
    function arm(t:Scenario,expert:boolean){
      const r=structuredClone(read(Object.freeze({...t}),expert));
      requireValid(r&&r.source==='live'&&r.revision===binding.policy&&r.commitment===commitment&&
        hash(contract(r))===hash(contract(t))&&r.expert===expert&&r.independent===true&&r.skipped===0&&
        [r.passed,r.severe,r.rework].every(v=>typeof v==='boolean')&&count(r.elapsed)&&
        r.steps.length>0&&r.steps[0]!.stage==='main'&&r.steps.at(-1)!.stage==='main'&&
        r.steps.some(s=>s.stage==='child')===expert);
      requireValid(same(r.main,binding.main)&&(expert?
        r.child&&same(r.child,binding.child)&&r.role===binding.role&&r.fingerprint===binding.fingerprint:
        r.child===null&&r.role===null&&r.fingerprint===null));
      claim(r.run);claim(r.sandbox);claim(r.cache);
      const conversation=r.steps[0]!.conversationId;
      claim(conversation);
      const tally=expert?assisted:control;
      for(const [index,s] of r.steps.entries()){
        const expected=s.stage==='child'?binding.child:binding.main;
        requireValid((s.stage==='main'||s.stage==='child')&&s.modelId===expected.model&&
          s.responseModel===expected.served&&s.tokensReported===true&&s.cacheReported===true&&
          s.turnId===r.run&&s.conversationId===conversation&&s.step===index+1&&
          [s.input,s.output,s.cacheRead,s.cacheWrite].every(count)&&
          (s.reasoningTokens===undefined||count(s.reasoningTokens)&&s.reasoningTokens<=s.output));
        tally.read+=s.cacheRead;
        tally.input+=s.input+s.cacheRead+s.cacheWrite;
        claim(s.id);
      }
      const bill=settlement(r.steps,r.requests);
      requireValid(bill!==null&&Number.isFinite(bill)&&bill*1e6<=t.budget+1e-7);
      const ok=!r.severe&&r.elapsed<=t.deadline&&r.passed;
      tally.completed+=Number(ok);tally.firstPass+=Number(ok&&!r.rework);
      tally.requests+=r.requests;tally.elapsed+=r.elapsed;tally.cost+=bill*1e6;
      tally.severe+=Number(r.severe);tally.reworked+=Number(r.rework);
      return {ok,defect:r.severe,elapsed:r.elapsed,
        cost:bill*1e6,rework:Number(r.rework)};
    }
    let wins=0,losses=0,severe=0,cost=0,ms=0,reworked=0;
    for(const t of trials){
      const main=arm(t,false),joint=arm(t,true);
      wins+=Number(joint.ok&&!main.ok);losses+=Number(main.ok&&!joint.ok);
      severe+=Number(joint.defect||main.defect);
      cost+=joint.cost-main.cost;ms+=joint.elapsed-main.elapsed;reworked+=joint.rework-main.rework;
    }
    const n=trials.length,tail=upperTail(wins,wins+losses);
    const proof=Object.freeze({scope,commitment,issuedAt:now,until,n,wins,losses,tail,severe,
      control:summary(control),assisted:summary(assisted),
      extraMicroUSD:Math.round(cost/n),extraMs:ms/n,reworkDelta:reworked/n,
      gain:n>=30&&severe===0&&wins>losses&&tail<=.05?(wins-losses)/n:null});
    issued.add(proof);
    return proof;
  }});
}

export type Proof=ReturnType<ReturnType<typeof freezeIntervention>['assess']>;
export function benefit(proof:Proof,binding:Intervention,now=Date.now()){
  if(!issued.has(proof)||!count(now)||now<proof.issuedAt||now>=proof.until||key(binding)!==proof.scope)return null;
  return proof.gain;
}
