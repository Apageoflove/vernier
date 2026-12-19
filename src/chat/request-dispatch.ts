/** At Pi dispatch, turn an operator-attested ceiling into one durable debit before starting the stream. */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createRequestLedger, type RequestGrant } from './request-ledger.ts';

type Terms = { provider:string; id:string; served:string; nanoUSDPerToken:number; maxRequests?:number };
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
type Identity = { provider:string; id:string; contextWindow:number; maxTokens:number };
type Response = { responseModel?:string; stopReason:string; usage?: {
  totalTokens:number; input:number; output:number; cacheRead:number; cacheWrite:number;
} };

/** Use integer multiplication and upward rounding. A committed debit cannot understate the quoted maximum. */
function microUSD(tokens:number,price:number) {
  return Number((BigInt(tokens)*BigInt(price)+999n)/1000n);
}

/** Bind terms to a particular turn. This interface is available only to the trusted embedding host. */
export function requestDispatch(db:DatabaseSync,approval:DispatchGrant,onRefused?:()=>void) {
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
  const termsDigest = createHash('sha256').update(JSON.stringify(grant.textSegments === undefined ? bound : [bound,grant.textSegments])).digest('hex');
  const ledger = createRequestLedger(db,{ ...grant,termsDigest });
  // A lost process can no longer deliver its result. Its worst case remains charged.
  if(grant.unknownCost)ledger.recover(Math.max(0,Date.now()-3600000));
  let failed = false;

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
    if (intent && (stage !== 'main' || !(intent.kind === 'continuation'
      ? continuationModel === route && intent.from === route
      : intent.kind === 'relay' && relay?.from === intent.from && relay?.to === route && route !== intent.from
        && grant.models.includes(intent.from) && target.served === intent.served
        && Number.isSafeInteger(intent.nanoUSDPerToken) && intent.nanoUSDPerToken >= 0
        && intent.nanoUSDPerToken <= target.nanoUSDPerToken))) {
      throw new Error('缺少本轮续写或接力授权');
    }
    return {target, debit:{scope,stage,model:route,tokens,microUSD:microUSD(tokens,target.nanoUSDPerToken),
      maxRequests:target.maxRequests,relay:intent?.kind==='relay'}};
  }

  /** A positive hint is never a permit or a reservation. Recheck the actual wire model at dispatch. */
  function available(scope:string,model:Identity,intent:DispatchIntent) {
    try { return ledger.available(quote(scope,'main',model,intent).debit); } catch { return false; }
  }

  /** Sidecar accounting must not consume the stream, replace Pi's async iterator or count a result twice. */
  async function call<T extends { result():Promise<Response> }>(scope:string|null,stage:Stage,
    model:Identity,send:()=>Promise<T>|T,intent?:DispatchIntent,signal?:AbortSignal):Promise<T> {
    signal?.throwIfAborted();
    let priced:ReturnType<typeof quote>;
    let key:string;
    try {
      priced = quote(scope,stage,model,intent);
      key = ledger.reserve(priced.debit);
    } catch (error) {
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
        const known = u && (grant.unknownCost || !['error','aborted'].includes(stopReason)) && responseModel === target.served &&
          [u.totalTokens,u.input,u.output,u.cacheRead,u.cacheWrite].every(n=>Number.isSafeInteger(n) && n>=0) &&
          u.totalTokens === u.input+u.output+u.cacheRead+u.cacheWrite && (grant.meterOnly===true || u.output <= model.maxTokens);
        const suspicious = !!grant.unknownCost && ((!!responseModel && responseModel!==target.served) ||
          (!!u && !known && (u.totalTokens>0 || u.output>model.maxTokens)));
        cleanup();
        ledger.settle(key,suspicious ? {model:route,tokens:-1,microUSD:0}:known && u && u.totalTokens>0 ? {model:route,tokens:u.totalTokens,microUSD:microUSD(u.totalTokens,target.nanoUSDPerToken)} : null);
      },interrupt).catch(()=>{ interrupt(); failed=true; });
      return stream;
    } catch (error) {
      interrupt();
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
  return { available,mainAvailable,childAvailable,childBudget,call,balance:ledger.balance,accounting:ledger.accounting };
}
