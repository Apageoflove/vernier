import { eligibleSource, wireIdentity } from './direct-route.ts';
import { highestRate } from './adaptive-cost.ts';
import { adviseExpert, assessWork, selectPrimary, type Evidence, type ExpertAdvice, type PrimaryPick, type Work } from './route-planes.ts';
import type { ModelCatalog, ModelInfo, ThinkingLevel } from './types.ts';
import type { ExpertRouteProfile } from './expert-route.ts';
import type { requestDispatch } from './request-dispatch.ts';

export type TurnPlan={work:Work;primary:PrimaryPick|null;advisor:ExpertAdvice|null};
export type TurnPolicy={
  mode:'shadow'|'primary-only';
  /** Trusted capability order, never supplied by the renderer. */
  order:readonly string[];
  observe?:(plan:TurnPlan)=>void;
};
type Account=Pick<ReturnType<typeof requestDispatch>,'mainAvailable'|'childAvailable'|'childBudget'>;

export function authorized(catalog:ModelCatalog,account:Account,scope:string,info:ModelInfo,child:boolean) {
  if(!eligibleSource(info,child?'child':'main'))return false;
  const live=catalog.relayTarget?.(info.id);
  if(!live?.trusted||live.id!==info.id||!live.served||!live.tools||live.api!==info.api||
      live.context!==info.contextWindow||live.output!==info.maxOutputTokens||
      (info.vision&&!live.image)||!live.price||!info.pricing||
      info.pricing.prompt!==live.price.prompt||info.pricing.completion!==live.price.completion)return false;
  const identity={...wireIdentity(info),contextWindow:info.contextWindow,maxTokens:info.maxOutputTokens};
  const rate=Math.ceil(Math.max(highestRate(live.price),highestRate(info.pricing))*1e9);
  return child?account.childAvailable(scope,identity,live.served,rate):account.mainAvailable(scope,identity,live.served,rate);
}

/** A main debit is checked separately from the protected remainder for children.
 * The observer receives ids and costs only. Its return value cannot authorize a dispatch. */
export function planTurn(input:{policy:TurnPolicy;catalog:ModelCatalog;account:Account;scope:string;
    text:string;context:number;verification?:Evidence;preferred:ThinkingLevel;limit:number;pin?:string|null;attestWindow?:boolean;
    roles:()=>readonly ExpertRouteProfile[];overrides:Record<string,string|null|undefined>;mainOnly:boolean}) {
  const {policy,catalog,account,scope,text,preferred,limit,context}=input;
  const task={text,contextTokens:context,...(input.verification?{verification:input.verification}:{})};
  const work=assessWork(task);
  const models=catalog.list().filter(m=>policy.order.includes(m.id)).map(m=>{
    // Legacy picker rows omit provenance. Only a matching fresh wire limit can fill that gap.
    if(!input.attestWindow)return m;
    const target=catalog.relayTarget?.(m.id);
    return m.contextWindowKnown===undefined&&target?.trusted&&target.context===m.contextWindow?
      {...m,contextWindowKnown:true}:m;
  });
  const primary=selectPrimary({work,models,preferred,limit,context,order:policy.order,pin:input.pin,
    budget:Number.MAX_SAFE_INTEGER,eligible:m=>authorized(catalog,account,scope,m,false)});
  const advisor=!input.mainOnly&&primary&&work.expert?adviseExpert({task,main:primary.id,
    profiles:input.roles(),models:()=>models,preferred,budget:account.childBudget(scope),limit,
    overrides:input.overrides,eligible:m=>m.maxOutputTokens>=limit&&m.contextWindow>=context+limit&&
      models.filter(row=>row.id===m.id).length===1&&authorized(catalog,account,scope,m,true)}):null;
  const result={work,primary,advisor};
  try{policy.observe?.(structuredClone(result));}catch{/* Observability cannot replace routing policy. */}
  return result;
}