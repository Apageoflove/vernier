import { directCatalog, eligibleSource, wireIdentity, type DirectPermit } from './direct-route.ts';
import type {traceStore} from './adaptive-trace-store.ts';
import {benefit,type Proof} from './adaptive-intervention.ts';
import type {ReferenceGate} from './adaptive-reference.ts';
import { domainOf, effortFor } from './auto-route.ts';
import { authorized, type TurnPolicy, type TurnPlan } from './turn-plane.ts';
import { selectPrimary } from './route-planes.ts';
import { recommend, type RoutingInput } from './adaptive-route.ts';
import { identity, type profiles } from './adaptive-profile.ts';
import { type Progress } from './adaptive-work.ts';
import type { requestDispatch } from './request-dispatch.ts';
import type { ModelInfo, ModelCatalog, ThinkingLevel } from './types.ts';

type TraceEstimate=NonNullable<ReturnType<ReturnType<typeof traceStore>['inspect']>>['estimate'];
type Account=ReturnType<typeof requestDispatch>;
type Result=ReturnType<typeof recommend>&{coverage:{
  expert:'absent'|'unproven'|'paired';
  guard:'off'|'reference'|'dynamic'|'hold';
  considered:number;unpriced:number;comparable:number;basis:'none'|'single'|'cold'|'partial'|'evidence'
}};
export type RouteObservation={boundary:'start'|'progress'|'resume';baseline:string;result:Result};
export type AdaptiveHost={
  mode:'shadow'|'primary';
  shadowDirect?:readonly DirectPermit[];
  shadowHealth?:Pick<import('./adaptive-health.ts').RouteHealth,'available'>;
  observe?:(event:RouteObservation)=>void;
  // Host binds this handle to the same tenant/project as the task. No renderer callback.
  history?:ReturnType<typeof profiles>;
  trajectory?:{store:ReturnType<typeof traceStore>;observe?:(estimate:TraceEstimate)=>void};
  intervention?:{scope:string;policy:string;proof:Proof};
  reference?:{gate:ReferenceGate;current:()=>string};
  revision?:(modelId:string)=>string;
};
type Params={
  host:AdaptiveHost;baseline:string;text:string;progress:Progress;limit:number;catalog:ModelCatalog;
  preferred:ThinkingLevel;scope:string;pin?:string|null;handoffTokens:number;
  trusted?:{account:Account;policy:TurnPolicy;plan:TurnPlan};
  boundary:RouteObservation['boundary'];
};

export function liveIdentity(host:AdaptiveHost,catalog:ModelCatalog,m:ModelInfo){
  const target=catalog.relayTarget?.(m.id);
  if(!target?.trusted||target.id!==m.id||!target.served)return;
  const revision=host.revision?.(m.id);
  return identity(m,target.served,target.revision?JSON.stringify([target.revision,revision]):revision);
}

function validReference(ref:NonNullable<AdaptiveHost['reference']>,service:string|undefined){
  const {gate}=ref;
  return !!service&&!!gate.revision&&gate.revision===ref.current()&&Number.isSafeInteger(gate.until)&&
    gate.until>Date.now()&&(gate.assessment.dynamic?gate.assessment.services.includes(service):service===gate.assessment.reference);
}

/** Pure projection of authorized candidates. Errors in a shadow cannot replace, modify or veto Auto. */
export function routeAtBoundary(p:Params){
  const {host,baseline,scope,progress,preferred,limit,trusted}=p;
  try{
    const catalog=host.mode==='shadow'&&host.shadowDirect?directCatalog(p.catalog,host.shadowDirect,scope):p.catalog;
    const domain=domainOf(p.text);
    const history=(m:ModelInfo,role:string)=>{
      const id=liveIdentity(host,catalog,m);
      return id?host.history?.get(id,domain,role,p.text):undefined;
    };
    const order=trusted?.policy.order;
    const pool=catalog.list().filter(m=>(eligibleSource(m,'main')||eligibleSource(m,'child'))&&(!order||order.includes(m.id)));
    const offers:RoutingInput['offers'][number][]=[];
    for(const m of pool){
      if(!eligibleSource(m,'main'))continue;
      const wire=wireIdentity(m);
      if(host.mode==='shadow'&&host.shadowHealth&&!host.shadowHealth.available(wire.provider+'/'+wire.id))continue;
      if(!m.toolCall||!m.pricing||m.contextWindowKnown===false||pool.filter(row=>row.id===m.id).length!==1)continue;
      const target=catalog.relayTarget?.(m.id);
      // A fresh attestation can establish a window omitted by the legacy picker. Never authorize a guessed one.
      const model=m.contextWindowKnown===true?m:{...m,contextWindowKnown:m.contextWindowKnown===true||target?.context===m.contextWindow||
        (!trusted&&m.contextWindowKnown===undefined)};
      let thinking=preferred;
      if(trusted){
        if(!trusted.plan.primary||!selectPrimary({work:trusted.plan.work,preferred,context:progress.context,limit,
          order:trusted.policy.order,models:[model],budget:Number.MAX_SAFE_INTEGER,pin:p.pin,
          eligible:c=>authorized(catalog,trusted.account,scope,c,false)}))continue;
        thinking=trusted.plan.primary.thinking;
      }else{
        try{thinking=effortFor(m,preferred==='high'?2:preferred==='medium'?1:0);}catch{continue;}
      }
      offers.push({model,thinking,profile:history(m,'primary'),rank:order&&order.length>1?
        1-order.indexOf(m.id)/(order.length-1):undefined});
    }
    const picked=trusted?.plan.advisor?.pick;
    const child=picked&&pool.find(m=>m.id===picked.model);
    const budget=trusted?trusted.account.remaining(scope):Number.MAX_SAFE_INTEGER;
    const study=host.intervention;
    const target=(m:ModelInfo,thinking:ThinkingLevel)=>({model:m.id,thinking,
      served:catalog.relayTarget?.(m.id)?.served??'',version:liveIdentity(host,catalog,m)??''});
    const decision=recommend({text:p.text,progress:budget===null?{...progress,pause:'bill'}:progress,offers,
      budget:budget??0,limit,pin:p.pin,handoffTokens:p.handoffTokens,
      ...(study&&host.mode==='shadow'&&child&&picked&&trusted?.policy.mode==='shadow'&&
        p.boundary==='start'&&!p.pin&&pool.filter(m=>m.id===child.id).length===1&&
        authorized(catalog,trusted.account,scope,child,true)?
        {expert:{role:picked.role,independent:false,
          measured:(main,level,sub)=>benefit(study.proof,{main:target(main,level),child:target(sub,picked.thinking),
            scope:study.scope,policy:study.policy,role:picked.role,fingerprint:picked.fingerprint,domain}),
          offers:[{model:child,thinking:picked.thinking,profile:history(child,picked.role)}]}}:{})});
    const compared=new Set(decision.candidates.map(c=>c.model));
    const learned=new Set(decision.candidates.filter(c=>c.evidence.information>0).map(c=>c.model));
    const coverage:Result['coverage']={guard:'off',
      expert:decision.candidates.some(c=>c.specialist)?'paired':picked?'unproven':'absent',considered:pool.length,unpriced:pool.filter(m=>!m.pricing).length,
      comparable:compared.size,basis:!compared.size?'none':compared.size===1?'single':
        !learned.size?'cold':learned.size<compared.size?'partial':'evidence'};
    let result:Result={...decision,coverage};
    // Intersect with the priced, budgeted and authorized shortlist. No new offer can be
    // introduced by a reference. Manual pins and approved continuations keep their own locks.
    if(host.reference&&decision.selected&&!p.pin&&p.boundary==='start'){
      const ref=host.reference;
      const dynamic=ref.gate.assessment.dynamic;
      const selected=decision.candidates.find(c=>{
        if(c.specialist||dynamic&&c!==decision.selected)return false;
        const offer=offers.find(o=>o.model.id===c.model);
        return !!offer&&validReference(ref,liveIdentity(host,catalog,offer.model));
      });
      if(!selected){
        coverage.guard='hold';
        result={coverage,candidates:decision.candidates,action:'wait',reason:'reference-unavailable',selected:null};
      }else{
        coverage.guard=dynamic?'dynamic':'reference';
        result={coverage,candidates:decision.candidates,action:selected.action,reason:dynamic?decision.reason:'validated-reference',selected};
      }
    }
    try{host.observe?.(structuredClone({boundary:p.boundary,baseline,result}));}catch{/* diagnostic only */}
    return result;
  }catch(e){
    if(host.mode==='primary')throw e;
    return null;
  }
}

/** No automatic retry, effort escalation, child or extra tool is implied by an initial selection. */
export function bindPrimary(p:Params,result:Result|null){
  const selected=result?.selected;
  if(p.host.mode!=='primary'||!p.trusted||p.trusted.policy.mode!=='primary-only'||!selected||
    selected.specialist||selected.thinking!==p.preferred||(p.boundary!=='start'&&(p.boundary!=='resume'||p.pin!==selected.model)))throw Error('缺少主模型授权或需先核对预算');
  const {catalog,host,scope,trusted}=p;
  const model=catalog.get(selected.model);
  const version=model&&liveIdentity(host,catalog,model);
  if(!model||!version||p.pin&&p.pin!==selected.model||!trusted.policy.order.includes(model.id)||
    !authorized(catalog,trusted.account,scope,model,false))throw Error('主模型身份未确认');
  const reference=!p.pin&&p.boundary==='start'?host.reference:undefined;
  if(reference&&!validReference(reference,version))throw Error('参照策略已过期');
  const rates=JSON.stringify(model.pricing);
  const current=identity(model,version);
  // Between streams only the current model is eligible. A different recipient needs a new relay permit.
  function progress(text:string,state:Progress){
    const next=routeAtBoundary({...p,text,progress:state,boundary:'progress',baseline:selected!.model,pin:selected!.model});
    if(!next?.selected||next.selected.model!==selected!.model||next.selected.thinking!==selected!.thinking)
      throw Error('剩余工作超出授权或需核对进度');
    return next.selected;
  }
  return {selected,version,progress,check(wire:{provider:string;id:string;contextWindow:number;maxTokens:number}){
    const fresh=catalog.get(selected.model);
    if((reference&&(reference!==host.reference||!validReference(reference,version)))||
      !fresh||fresh.id!==selected.model||catalog.list().filter(r=>r.id===fresh.id).length!==1||
      wire.provider!==wireIdentity(fresh).provider||wire.id!==wireIdentity(fresh).id||wire.contextWindow!==fresh.contextWindow||wire.maxTokens!==fresh.maxOutputTokens||
      liveIdentity(host,catalog,fresh)!==version||identity(fresh,version)!==current||JSON.stringify(fresh.pricing)!==rates||
      trusted.account.remaining(scope)===null||!trusted.policy.order.includes(fresh.id)||
      !authorized(catalog,trusted.account,scope,fresh,false))throw Error('调度条件已变化，挂起本次调用');
  }};
}
