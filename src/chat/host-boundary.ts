/** Host-owned off switch, continuation authority and allowlisted wire observations. */
import { createHash } from 'node:crypto';
import { existsSync,lstatSync,realpathSync,readFileSync } from 'node:fs';
import type { DispatchGrant } from './request-dispatch.ts';
import type { ContinuationReservation } from './delivery-checkpoint.ts';
import { describeModelReasoning, resolveThinkingLevel } from './model-reasoning.ts';
import { THINKING_LEVELS, type ModelInfo } from './types.ts';

type Environment = Record<string,string | undefined>;
type Lane = 'main'|'child'|'writer'|'review'|'route'|'optimize'|'automation'|'plugin'|'diagnose'|'discovery';

/** Capture the host flag once. No renderer, provider or prompt can reopen an offline session. */
export function endpointGate(env: Environment = process.env) {
  const offline = [env.HARNESS_TRUTINA_OFFLINE,env.TRUTINA_OFFLINE].some(value=>value!==undefined && value!=='0');
  return Object.assign((lane: Lane) => {
    if (offline) throw new Error('宿主离线，已在外呼前阻止请求 · '+lane);
  }, {offline});
}

/** Accept a host-injected grant only. The existing SQL ledger rechecks identity, expiry and cost at dispatch. */
export function hostGrant(env: Environment = process.env): {
  requestGrant?: DispatchGrant; reserveContinuation?: (request:ContinuationReservation)=>boolean
} {
  const raw=env.TRUTINA_HOST_GRANT;
  if (raw===undefined) return {};
  let grant:DispatchGrant;
  try {
    if (!raw.length || raw.length>32768) throw Error();
    grant=JSON.parse(raw);
    if (!grant || !Array.isArray(grant.models) || !grant.models.length || !Array.isArray(grant.terms) ||
      !grant.terms.length || !grant.scope || !Number.isSafeInteger(grant.until) ||
      grant.terms.some(t=>!t.provider || !t.id || !t.served || !grant.models.includes(t.provider+'/'+t.id) ||
        !Number.isSafeInteger(t.nanoUSDPerToken) || t.nanoUSDPerToken<0)) throw Error();
  } catch { throw new Error('宿主授权格式错误，未启用外呼'); }
  const spent=new Set<number>();
  return {requestGrant:structuredClone(grant),reserveContinuation(r) {
    if (r.turnId!==grant.scope || Date.now()>=grant.until || r.access!=='edit' || ![1,2].includes(r.attempt)
      || spent.has(r.attempt) || !r.inputDigest || (r.remainingTokens!==null && r.remainingTokens<r.maxOutputTokens)) return false;
    const permit=grant.terms.find(t=>grant.continuationModel===t.provider+'/'+t.id);
    if (!permit || (permit.provider==='magpie' ? permit.id : 'custom:'+permit.provider.replace(/^custom-/u,'')+'/'+permit.id)!==r.modelId) return false;
    spent.add(r.attempt);
    return true;
  }};
}

/** Bind an operator-provisioned grant to a single exact manual text request, with no credential fields. */
export function desktopGrant(raw:string){
  const entry=JSON.parse(raw) as {conversationId:string;project:string;digest:string;grant:DispatchGrant};
  const bound=hostGrant({TRUTINA_HOST_GRANT:JSON.stringify(entry?.grant)});
  const g=bound.requestGrant;
  if(!g || Date.now()>=g.until || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(g.scope)||
    !entry.project||!entry.conversationId||!/^[a-f0-9]{64}$/.test(entry.digest))throw Error('无效的任务授权');
  const summary={conversationId:entry.conversationId,requestId:g.scope,digest:entry.digest,until:g.until,requests:g.requests,microUSD:g.microUSD};
  function guard(input:{id:string;project:string;text:string;requestId:string;attachment?:boolean}){
    if(input.id!==entry.conversationId || input.project!==entry.project || input.requestId!==g!.scope ||
       input.attachment || Date.now()>=g!.until || createHash('sha256').update(input.text).digest('hex')!==entry.digest)
      throw Error('本次任务与已审批内容不一致，未发出请求');
  }
  return {...bound,summary,guard};
}

/** This file is supplied separately by an operator. The application never creates a grant on first use. */
export function readDesktopGrant(){
  const file='E:\\agent\\codex\\tmp\\trutina-plugins\\authority\\dispatch.json';
  if(process.env.HARNESS_DESKTOP!=='1'||!existsSync(file))return;
  const s=lstatSync(file);
  if(!s.isFile()||s.size>65536||s.nlink!==1||realpathSync.native(file).toLowerCase()!==file.toLowerCase())throw Error('任务授权路径不受信任');
  return desktopGrant(readFileSync(file,'utf8'));
}

/** Automatic relay never weakens reasoning and cannot infer a capability from a marketing name. */
export function relayEffort(info:ModelInfo,choice:typeof THINKING_LEVELS[number]){
  try{
    if(choice!=='off'&&!info.supportedReasoningLevels?.includes(choice))return false;
    return describeModelReasoning(info).supported.includes(choice);
  }catch{return false;}
}

/** Read only documented categorical fields. Payloads, prompt text and unknown strings never enter events. */
function observed(value:unknown):string|null {
  const body=value as {thinking?:{type?:unknown};reasoning?:{effort?:unknown};reasoning_effort?:unknown;output_config?:{effort?:unknown}}|null;
  const raw=body?.reasoning_effort ?? body?.reasoning?.effort ?? body?.output_config?.effort;
  if (body?.thinking?.type==='disabled' || raw==='none') return 'off';
  return typeof raw==='string' && THINKING_LEVELS.some(level=>level===raw) ? raw : null;
}

/** Only explicit same-model response fields constitute an upstream echo. Token counts have no effort semantics. */
export function wireEvidence(info:ModelInfo, choice:string, payload:unknown, response?:unknown) {
  const requested=THINKING_LEVELS.find(level=>level===choice) ?? 'off';
  const resolved=resolveThinkingLevel(requested,describeModelReasoning(info)).level;
  const wire=observed(payload);
  const reply=response as {model?:unknown}|null;
  const id=info.source==='magpie'?info.id:info.id.slice(info.id.indexOf('/')+1);
  const confirmed=wire && reply?.model===id && observed(reply)===wire ? wire : null;
  return {requested,resolved,wire,confirmed};
}

/** Show the strongest claim supported by the transport; a reasoning token count cannot identify an effort. */
export function describeWire(evidence:ReturnType<typeof wireEvidence>,replied:boolean):string {
  const {requested,resolved,wire,confirmed}=evidence;
  const downgrade=requested!==resolved ? '（已降级或调整）' : '';
  const limit=replied && !confirmed && ['ultra','max','xhigh','high'].includes(requested)
    ? ' · 未获上游档位回显，无法证实官方最高档' : '';
  return '选定 '+requested+' → 解析 '+resolved+
    (replied?' → 发出 ':' → 待发送 ')+(wire ?? '未核实')+' → 上游确认 '+(confirmed ?? '未核实')+downgrade+limit;
}
