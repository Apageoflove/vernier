/** At Pi dispatch, turn an operator-attested ceiling into one durable debit before starting the stream. */
import { createHash } from 'node:crypto';
import { directFailure, directPermit, eligibleSource, endpointDigest, wireIdentity, type DirectPermit } from './direct-route.ts';
import { highestRate } from './adaptive-cost.ts';
import type { ModelCatalog } from './types.ts';
import type { HealthEvent, RouteHealth } from './adaptive-health.ts';
import { classifyModelError, retryAfterMs } from './errors.ts';
import type { Admission } from './adaptive-capacity.ts';
import type { DatabaseSync } from 'node:sqlite';
import { createRequestLedger, type RequestGrant } from './request-ledger.ts';

type Terms = { provider:string; id:string; served:string; nanoUSDPerToken:number; maxRequests?:number; direct?:DirectPermit };
export type DispatchGrant = RequestGrant & {
  terms:readonly Terms[];
  /** Exact provider/id in this grant's scope, independent of the list of billable models. */
  continuationModel?:string;
  /** Separate opt-in for tool-free text only, including the first request. */
  textSegments?:number;
  relay?:{ from:string; to:string };
};
export type DispatchIntent = {kind:'continuation';from:string} | {kind:'relay';from:string;served:string;nanoUSDPerToken:number};
type Stage = 'main'|'child'|'review';
type Identity = { baseUrl?:string; api?:string; provider:string; id:string; contextWindow:number; maxTokens:number };
type Response = { responseId?:string; errorMessage?:string; responseModel?:string; stopReason:string; usage?: {
  totalTokens:number; input:number; output:number; cacheRead:number; cacheWrite:number;
} };

/** Only an independent host receipt may attest non-execution and a shared scope.
 * The callback must correlate an actual gateway request, never parse a tool or model message. */
type Refusal={route:string;responseId:string;proof:string;phase:'before-inference';tokens:0;microUSD:0;
  event:Extract<HealthEvent,{scope:unknown}>};
export type DispatchHealth={gate:RouteHealth;verify?:(input:{route:string;responseId:string})=>Refusal|undefined};

function rejection(health:DispatchHealth,route:string,r:Response) {
  const remote=directFailure(r);
  if(remote&&r.responseId&&remote.responseId!==r.responseId)return;
  const responseId=r.responseId??remote?.responseId;
  if(r.stopReason!=='error'||typeof responseId!=='string'||!responseId.trim()||responseId.length>256||
    (r.usage&&![r.usage.totalTokens,r.usage.input,r.usage.output,r.usage.cacheRead,r.usage.cacheWrite].every(n=>n===0)))return;
  const proof=health.verify?.({route,responseId});
  if(!proof||proof.route!==route||proof.responseId!==responseId||proof.phase!=='before-inference'||
    proof.tokens!==0||proof.microUSD!==0||!proof.event)return;
  const {kind,scope,retryMs}=proof.event;
  if(retryMs!==undefined&&(!Number.isSafeInteger(retryMs)||retryMs<=0))return;
  const validScope=kind==='quota'?(scope==='pool'||scope==='quota'):kind==='auth'?scope==='credential':
    ['network','overloaded','rate_limit'].includes(kind)&&['quota','pool','service','credential'].includes(scope);
  if(!validScope)return;
  if(remote){
    if([401,403].includes(remote.status)&&kind!=='auth')return;
    if(remote.retryMs&&kind!=='auth'&&(kind!=='quota'||retryMs!==undefined))
      return {...proof,event:{...proof.event,retryMs:Math.max(remote.retryMs,retryMs??0)}};
  }
  return proof;
}

// Provider text is weak evidence. It can delay one model briefly but never release money or lock a shared account.
function hint(message?:string):HealthEvent {
  const kind=classifyModelError(message);
  if(kind==='rate_limit'||kind==='overloaded'||kind==='network')
    return {kind,scope:'quota',retryMs:retryAfterMs(message)??undefined};
  if(kind==='quota')return {kind,scope:'quota',retryMs:60000};
  return {kind:'cancel'};
}

/** Use integer multiplication and upward rounding. A committed debit cannot understate the quoted maximum. */
function microUSD(tokens:number,price:number) {
  return Number((BigInt(tokens)*BigInt(price)+999n)/1000n);
}

/** Bind terms to a particular turn. This interface is available only to the trusted embedding host. */
export function requestDispatch(db:DatabaseSync,approval:DispatchGrant,onRefused?:()=>void,admission?:Admission,health?:DispatchHealth,catalog?:ModelCatalog) {
  const grant = structuredClone(approval);
  const { terms, continuationModel, relay } = grant;
  // Limits are host-supplied, fingerprinted with the full quote and never read from a tool or provider error.
  for (const {maxRequests} of terms) {
    if (maxRequests !== undefined && (!Number.isSafeInteger(maxRequests) || maxRequests < 0 || maxRequests > grant.requests)) {
      throw new Error('模型请求上限无效');
    }
  }
  // Preserve existing fingerprints for grants that never allowed either additional action.
  const bound = continuationModel === undefined && relay === undefined ? terms
    : [terms,continuationModel,relay?.from,relay?.to];
  if (grant.textSegments !== undefined && (!continuationModel || !Number.isSafeInteger(grant.textSegments)
    || grant.textSegments < 2 || grant.textSegments > Math.min(16,grant.requests))) throw Error('无效的正文续写上限');
  const pinned=terms.map(t=>health?.gate.fingerprint(t.provider+'/'+t.id));
  const quoteTerms=grant.textSegments===undefined?bound:[bound,grant.textSegments];
  const termsDigest=createHash('sha256').update(JSON.stringify(health?[quoteTerms,pinned]:quoteTerms)).digest('hex');
  const ledger = createRequestLedger(db,{ ...grant,termsDigest });
  // A lost process can no longer deliver its result. Its worst case remains charged.
  if(grant.unknownCost)ledger.recover(Math.max(0,Date.now()-3600000));
  let failed = false;

  /** Price hints need no transport. At the wire, check the actual origin and path too.
   * The permit is captured in the ledger fingerprint, including recipient, stage and key generation. */
  function checkDirect(term:Terms,stage:Stage,model:Identity,atWire=false){
    const p=term.direct;
    if(!p){
      if(catalog&&term.provider.startsWith('custom-')&&terms.some(t=>t.direct))
        throw Error('缺少直连模型授权');
      return;
    }
    const entry=catalog?.get(p.id);
    const live=entry&&directPermit(entry);
    const wire=entry&&wireIdentity(entry);
    if(!entry||!live||!eligibleSource(entry,stage)||!wire||wire.provider!==model.provider||wire.id!==model.id||
      p.scope!==grant.scope||term.served!==p.served||JSON.stringify(live)!==JSON.stringify(p)||
      p.context!==model.contextWindow||p.output!==model.maxTokens||Math.ceil(highestRate(p.price)*1e9)>term.nanoUSDPerToken||
      (atWire&&(p.api!==model.api||!model.baseUrl||endpointDigest(model.baseUrl)!==p.endpoint)))
      throw Error('直连身份、用途或计价授权已变化');
  }

  /** Both paths price the same maximum. Only trusted host code may attach an action to a main request. */
  function quote(scope:string|null,stage:Stage,model:Identity,intent?:DispatchIntent) {
    const routes = terms.filter(item => item.provider === model.provider && item.id === model.id);
    const [target] = routes;
    if (failed || !scope || routes.length !== 1 || typeof target?.served !== 'string' || !target.served.trim() || !Number.isSafeInteger(target.nanoUSDPerToken)
      || target.nanoUSDPerToken < 0 || ![model.contextWindow,model.maxTokens].every(n=>Number.isSafeInteger(n) && n>0)) {
      throw new Error('未取得有效授权或可验证的价格上限');
    }
    // Reserve even when the provider excludes output tokens from the advertised input window.
    const tokens = model.contextWindow+model.maxTokens;
    const route = model.provider+'/'+model.id;
    checkDirect(target,stage,model);
    const binding=pinned[terms.indexOf(target)];
    if(health&&(!health.gate.available(route)||binding!==health.gate.fingerprint(route)))
      throw Error('服务已暂停或额度范围变化');
    if (intent && (stage !== 'main' || !(intent.kind === 'continuation'
      ? continuationModel === route && intent.from === route
      : intent.kind === 'relay' && relay?.from === intent.from && relay?.to === route && route !== intent.from
        && grant.models.includes(intent.from) && target.served === intent.served
        && Number.isSafeInteger(intent.nanoUSDPerToken) && intent.nanoUSDPerToken >= 0
        && intent.nanoUSDPerToken <= target.nanoUSDPerToken))) {
      throw new Error('缺少本轮续写或接力授权');
    }
    return {target,binding, debit:{scope,stage,model:route,tokens,microUSD:microUSD(tokens,target.nanoUSDPerToken),
      maxRequests:target.maxRequests,relay:intent?.kind==='relay',confirmedOnly:!!health}};
  }

  /** A positive hint is never a permit or a reservation. Recheck the actual wire model at dispatch. */
  function available(scope:string,model:Identity,intent:DispatchIntent) {
    try { return ledger.available(quote(scope,'main',model,intent).debit); } catch { return false; }
  }

  /** Sidecar accounting must not consume the stream, replace Pi's async iterator or count a result twice. */
  async function call<T extends { result():Promise<Response> }>(scope:string|null,stage:Stage,
    model:Identity,send:()=>Promise<T>|T,intent?:DispatchIntent,signal?:AbortSignal,beforeReserve?:()=>void):Promise<T> {
    signal?.throwIfAborted();
    let priced:ReturnType<typeof quote>;
    let key:string;
    let probe:ReturnType<RouteHealth['begin']>|undefined;
    function report(event:HealthEvent){
      try{probe?.finish(event);}catch{failed=true;}
      probe=undefined;
    }
    let release:(()=>boolean)|undefined;
    function free(){
      try { release?.(); } catch { failed=true; }
      release=undefined;
    }
    try {
      priced = quote(scope,stage,model,intent);
      if(admission){
        if(!ledger.available(priced.debit))throw Error('缺少可用的请求额度');
        const {gate,user,project}=admission;
        release=await gate.acquire({user,project,stage,tokens:priced.debit.tokens,microUSD:priced.debit.microUSD},signal);
        signal?.throwIfAborted();
        const fresh=quote(scope,stage,model,intent);
        if(JSON.stringify(fresh.debit)!==JSON.stringify(priced.debit))throw Error('等待期间请求报价已变更');
      }
      beforeReserve?.();
      signal?.throwIfAborted();
      if(terms.some(t=>t.direct)&&(priced.target.provider!==model.provider||priced.target.id!==model.id))
        throw Error('直连线路已变化');
      checkDirect(priced.target,stage,model,true);
      probe=health?.gate.begin(priced.debit.model,priced.binding);
      key = ledger.reserve(priced.debit);
    } catch (error) {
      report({kind:'cancel'});
      free();
      // The host observes only a refusal. Its callback cannot replace the original dispatch error.
      try { onRefused?.(); } catch { /* Observation is best effort. */ }
      throw error;
    }
    const {target,debit:{model:route}} = priced;
    // Observe cancellation before send() can stall. Closing a lease is not
    // evidence of zero usage. A verified late receipt may replace the cap.
    let capped = false;
    const interrupt = () => {
      if (capped) return;
      capped = true;
      report({kind:'cancel'});
      cleanup();
      try { ledger.settle(key,null); } catch { failed = true; }
    };
    const timer = setTimeout(interrupt, Math.max(1,Math.min(3600000,grant.until-Date.now())));
    timer.unref();
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort',interrupt);
    }
    signal?.addEventListener('abort',interrupt,{once:true});
    try {
      const stream = await send();
      void stream.result().then(response => {
        if (capped && !grant.unknownCost) return;
        if (!response) return interrupt();
        const {usage:u,responseModel,stopReason} = response;
        if(health&&!capped&&stopReason==='error'&&(!responseModel||responseModel===target.served)){
          const denied=rejection(health,route,response);
          if(denied){
            ledger.decline(key,route,denied.proof);
            cleanup();
            report(denied.event);
            return;
          }
        }
        const known = u && (grant.unknownCost || !['error','aborted'].includes(stopReason)) && responseModel === target.served &&
          [u.totalTokens,u.input,u.output,u.cacheRead,u.cacheWrite].every(n=>Number.isSafeInteger(n) && n>=0) &&
          u.totalTokens === u.input+u.output+u.cacheRead+u.cacheWrite && (grant.meterOnly===true || u.output <= model.maxTokens);
        const suspicious = !!grant.unknownCost && ((!!responseModel && responseModel!==target.served) ||
          (!!u && !known && (u.totalTokens>0 || u.output>model.maxTokens)));
        cleanup();
        const remote=directFailure(response);
        const signalText=remote?'HTTP '+remote.status+(remote.retryMs?' retry-after-ms: '+remote.retryMs:''):response.errorMessage;
        if(health&&!capped)report(stopReason==='error'?hint(signalText):
          known&&stopReason!=='aborted'?{kind:'success'}:{kind:'cancel'});
        // A partial error can carry valid usage without proving final consumption.
        const complete=!health||!['error','aborted'].includes(stopReason);
        ledger.settle(key,suspicious ? {model:route,tokens:-1,microUSD:0}:complete&&known&&u&&u.totalTokens>0
          ? {model:route,tokens:u.totalTokens,microUSD:microUSD(u.totalTokens,target.nanoUSDPerToken)} : null);
      },error=>{
        if(health&&!signal?.aborted)report(hint(error instanceof Error?error.message:undefined));
        interrupt();
      }).catch(()=>{ interrupt(); failed=true; }).finally(free);
      return stream;
    } catch (error) {
      if(health&&!signal?.aborted)report(hint(error instanceof Error?error.message:undefined));
      interrupt();
      free();
      throw error;
    }
  }
  /** Check a proposed child against the same shared debit and protected main reserve as call(). */
  function childAvailable(scope:string,model:Identity,served:string,rate:number) {
    try {
      const {target,debit}=quote(scope,'child',model);
      return served===target.served && Number.isSafeInteger(rate) && rate>=0 &&
        rate<=target.nanoUSDPerToken && ledger.available(debit);
    } catch { return false; }
  }
  /** A live ceiling is only a hint. Recheck the model-specific quote and reserve before sending. */
  function childBudget(scope:string|null) {
    if(failed || scope!==grant.scope || Date.now()>=grant.until)return null;
    try{
      const {frozen,spent,held}=ledger.balance();
      if(!frozen && grant.meterOnly===true)return Number.MAX_SAFE_INTEGER;
      if(frozen || spent.requests+held.requests+grant.main.requests>=grant.requests ||
         spent.tokens+held.tokens+grant.main.tokens>=grant.tokens)return null;
      const left=grant.microUSD-grant.main.microUSD-spent.microUSD-held.microUSD;
      return Number.isSafeInteger(left)&&left>=0?left:null;
    }catch{return null;}
  }
  /** A cheap primary is subject to a main debit, not to the extra child reserve. */
  function mainAvailable(scope:string,model:Identity,served:string,rate:number) {
    try {
      const {target,debit}=quote(scope,'main',model);
      return served===target.served && Number.isSafeInteger(rate) && rate>=0 &&
        rate<=target.nanoUSDPerToken && ledger.available(debit);
    } catch { return false; }
  }
  function remaining(scope:string) {
    const account=ledger.accounting();
    if(failed||scope!==grant.scope||Date.now()>=grant.until||grant.meterOnly||ledger.balance().frozen||
      account.uncertain.requests||account.active.requests)return null;
    const left=grant.microUSD-account.debited.microUSD;
    return Number.isSafeInteger(left)&&left>=0?left:null;
  }
  return { available,mainAvailable,childAvailable,childBudget,remaining,call,balance:ledger.balance,accounting:ledger.accounting };
}
