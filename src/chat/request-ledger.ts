/** Durable, opt-in hard limits for an operator-approved batch shared by all dispatchers. */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { kernelFor } from './native-kernel.ts';
const nativeKernel = kernelFor('budget');

type Amounts = { requests:number; tokens:number; microUSD:number };
export type RequestGrant = Amounts & {
  id:string; scope:string; until:number; main:Amounts; models:readonly string[];
  termsDigest?:string;
  /** Only a trusted host may request observational accounting. Never inferred from an overflow. */
  meterOnly?:boolean;
  /** Pinned opt-in. Legacy contracts freeze on an ambiguous transport outcome. */
  unknownCost?: 'ceiling';
};
type Charge = { model:string; tokens:number; microUSD:number };
type Reservation = Charge & {
  scope:string; stage:'main'|'child'|'review'; maxRequests?:number; relay?:boolean; confirmedOnly?:boolean;
};
const units = ['requests','tokens','microUSD'] as const;

/** Only integer upper bounds can participate in the shared budget. A missing price is never free. */
function integer(value: number, min = 0) {
  return Number.isSafeInteger(value) && value >= min;
}

/** Do not dispatch while a reservation can still roll back with an enclosing database transaction. */
function exclusive<T>(db:DatabaseSync, operation:()=>T):T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = operation();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** A grant comes from the trusted host, never an HTTP request, prompt or model tool call. */
export function createRequestLedger(db:DatabaseSync, approval:RequestGrant, now:()=>number = Date.now) {
  const grant = structuredClone(approval);
  const { id,scope,main,models,until } = grant;
  const meter = grant.meterOnly===true;
  if(meter && grant.unknownCost!=='ceiling') throw Error('仅记账模式必须跟踪未决回执');
  if ((grant.unknownCost !== undefined && grant.unknownCost !== 'ceiling') || ![id,scope].every(s => typeof s === 'string' && !!s.trim() && s.length <= 256)
    || !integer(until,1) || !Array.isArray(models) || !models.length || models.some(m => typeof m !== 'string' || !m.trim())
    || units.some(k => !integer(grant[k],k === 'microUSD' ? 0 : 1) || !integer(main?.[k]) || main[k]>grant[k])) {
    throw new Error('授权范围或限额无效');
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([id,scope,until,models,grant.termsDigest,units.map(k=>[grant[k],main[k]]),...(grant.unknownCost?[grant.unknownCost]:[]),...(meter?['meter-v1']:[])])).digest('hex');
  db.exec(`CREATE TABLE IF NOT EXISTS request_limits(
    id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, frozen INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS request_charges(
      grant_id TEXT NOT NULL, request_id TEXT PRIMARY KEY, stage TEXT NOT NULL, model TEXT NOT NULL,
      tokens INTEGER NOT NULL, microUSD INTEGER NOT NULL, reserved_at INTEGER NOT NULL,
      receipt TEXT, settled_tokens INTEGER, settled_microUSD INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS request_denials ON request_charges(receipt) WHERE receipt LIKE 'declined:%';
    CREATE INDEX IF NOT EXISTS requests_per_grant ON request_charges(grant_id);`);
  db.prepare('INSERT OR IGNORE INTO request_limits(id,fingerprint) VALUES (?,?)').run(id,fingerprint);
  const state = db.prepare('SELECT fingerprint,frozen FROM request_limits WHERE id=?');
  // Pending rows consume capacity too, across all lanes and all processes using this grant.
  const modelCount = db.prepare('SELECT count(*) AS n FROM request_charges WHERE grant_id=? AND model=?');
  // One sqlite snapshot prevents an in-flight row from disappearing between two sums.
  const totals = db.prepare(`SELECT CASE WHEN receipt IS NULL THEN 'active'
    WHEN settled_tokens IS NULL OR receipt LIKE 'cap:%' THEN 'uncertain' ELSE 'actual' END bucket,
    count(*) requests, coalesce(sum(coalesce(settled_tokens,tokens)),0) tokens,
    coalesce(sum(coalesce(settled_microUSD,microUSD)),0) microUSD,
    coalesce(sum(tokens),0) historical
    FROM request_charges WHERE grant_id=? GROUP BY bucket`);
  /** The original ceiling is pinned permanently to its approval ID across restarts. */
  function verify() {
    const row = state.get(id);
    if (row?.fingerprint !== fingerprint) throw new Error('同一授权的范围或限额已变更');
    return !!row.frozen;
  }
  verify();

  /** Pending and unconfirmed costs remain debited at their worst case. */
  function balance() {
    const frozen=verify();
    const {actual,uncertain,active}=accounting();
    // Prior approval IDs must keep their fail-closed semantics.
    return {frozen,spent:grant.unknownCost?plus(actual,uncertain):actual,held:grant.unknownCost?active:plus(active,uncertain)};
  }

  function plus(a:Amounts,b:Amounts):Amounts {
    return {requests:a.requests+b.requests,tokens:a.tokens+b.tokens,microUSD:a.microUSD+b.microUSD};
  }
  function accounting(){
    const zero=():Amounts=>({requests:0,tokens:0,microUSD:0});
    const totalsByState={actual:zero(),active:zero(),uncertain:zero()};
    let historical=0;
    for(const r of totals.all(id)){
      const key=r.bucket as keyof typeof totalsByState;
      totalsByState[key]={requests:Number(r.requests),tokens:Number(r.tokens),microUSD:Number(r.microUSD)};
      historical+=Number(r.historical);
    }
    const {actual,active,uncertain}=totalsByState;
    const debited=plus(plus(actual,active),uncertain);
    return {...totalsByState,debited,historical,remaining:meter?Infinity:grant.tokens-debited.tokens,
      ...(meter?{mode:'measured',estimated:historical,committed:null,pending:active.requests+uncertain.requests}:{})};
  }

  /** Never credit a timeout. Commit the whole quote, then allow exactly one authenticated
   * late receipt for that key to replace it. A stale owner cannot cancel another lease. */
  function recover(before:number) {
    if(!grant.unknownCost || !integer(before) || before>now())throw Error('无效的过期预占边界');
    return exclusive(db,()=>{
      verify();
      return Number(db.prepare(`UPDATE request_charges SET receipt='cap:interrupted',
        settled_tokens=tokens, settled_microUSD=microUSD
        WHERE grant_id=? AND receipt IS NULL AND reserved_at<?`).run(id,before).changes);
    });
  }

  /** Use the same limits for the read-only hint and for the final check under the writer lock. */
  function check(request:Reservation) {
    const { frozen,spent,held } = balance();
    if (frozen) throw new Error('预算已冻结，先确认账单');
    const time = now();
    if (!integer(time) || time >= until) throw new Error('授权已过期');
    if (request.scope !== scope || !models.includes(request.model) || !['main','child','review'].includes(request.stage)
      || !integer(request.microUSD) || !integer(request.tokens,1)) throw new Error('请求缺少有效授权、用量或计价');
    if ((request.relay&&held.requests)||((request.relay||request.confirmedOnly)&&accounting().uncertain.requests))
      throw new Error('仍有请求未核账，不能接力');
    if (meter) return time;
    if (request.maxRequests !== undefined) {
      if (!integer(request.maxRequests) || request.maxRequests > grant.requests) throw new Error('模型请求上限无效');
      if (Number(modelCount.get(id,request.model)?.n) >= request.maxRequests) {
        // No transport has run, no money is released, and only an independently approved route can take over.
        throw new Error('insufficient_quota · 此模型已达到本轮请求上限');
      }
    }
    const debit = { ...request,requests:1 };
    const denied = nativeKernel
      ? nativeKernel.permitsDebit(grant, main, spent, held, debit, request.stage === 'main') !== true
      : units.some(k => debit[k] > grant[k]-spent[k]-held[k]-(request.stage === 'main' ? 0 : main[k]));
    if (denied) {
      throw new Error('任务已达到共享限额');
    }
    return time;
  }

  /** An unavailable database or stale grant cannot authorize another model call. */
  function available(request:Reservation) {
    try { check(request); return true; } catch { return false; }
  }

  /** Reserve the worst case on disk before any external effect. Children must leave a main-thread reserve. */
  function reserve(request:Reservation) {
    return exclusive(db,()=> {
      const time = check(request);
      const key = randomUUID();
      db.prepare('INSERT INTO request_charges(grant_id,request_id,stage,model,tokens,microUSD,reserved_at) VALUES(?,?,?,?,?,?,?)')
        .run(id,key,request.stage,request.model,request.tokens,request.microUSD,time);
      return key;
    });
  }

  /** Settle exactly once. Conflicting or unknown results must never free the same money twice. */
  function settle(key:string, actual:Charge|null) {
    return exclusive(db,()=> {
      verify();
      const row = db.prepare('SELECT * FROM request_charges WHERE grant_id=? AND request_id=?').get(id,key);
      if (!row) throw new Error('未找到预留');
      const receipt = createHash('sha256').update(JSON.stringify([actual?.model,actual?.tokens,actual?.microUSD])).digest('hex');
      const capped = String(row.receipt).startsWith('cap:');
      const conservative = grant.unknownCost === 'ceiling' && capped;
      const classify = () => {
        if (nativeKernel) return nativeKernel.receiptOutcome({
          previous: !!row.receipt, same: row.receipt === receipt, capped, allowCeiling: grant.unknownCost === 'ceiling',
          missing: actual === null, modelMatches: actual?.model === row.model, measured: meter,
          reservedTokens: Number(row.tokens), reservedMicros: Number(row.microUSD),
          tokens: typeof actual?.tokens === 'number' ? actual.tokens : NaN,
          micros: typeof actual?.microUSD === 'number' ? actual.microUSD : NaN,
        });
        if (row.receipt === receipt) return 'duplicate';
        if (row.receipt && !conservative) return 'conflict';
        if (actual === null && grant.unknownCost === 'ceiling') return conservative ? 'duplicate' : 'ceiling';
        if (!actual || actual.model !== row.model || !integer(actual.tokens,1) || !integer(actual.microUSD)
          || (!meter && (actual.tokens > Number(row.tokens) || actual.microUSD > Number(row.microUSD)))) return 'frozen';
        return 'settled';
      };
      const outcome = classify();
      if (outcome === 'duplicate') return 'duplicate';
      if (outcome === 'conflict') throw new Error('请求回执冲突');
      if (outcome === 'ceiling') {
        db.prepare(`UPDATE request_charges SET receipt='cap:unconfirmed',settled_tokens=tokens,
          settled_microUSD=microUSD WHERE grant_id=? AND request_id=?`).run(id,key);
        return 'ceiling';
      }
      if (outcome !== 'settled' || !actual) {
        db.prepare('UPDATE request_limits SET frozen=1 WHERE id=?').run(id);
        db.prepare('UPDATE request_charges SET receipt=?,settled_tokens=NULL,settled_microUSD=NULL WHERE request_id=?').run(receipt,key);
        return 'frozen';
      }
      db.prepare('UPDATE request_charges SET receipt=?,settled_tokens=?,settled_microUSD=? WHERE request_id=?')
        .run(receipt,actual.tokens,actual.microUSD,key);
      return 'settled';
    });
  }
  /** A host-verified pre-inference rejection still consumes one request. No retroactive credits. */
  function decline(key:string,model:string,proof:string) {
    if(typeof proof!=='string'||!proof.trim()||proof.length>256)throw Error('缺少拒绝回执');
    const receipt='declined:'+createHash('sha256').update(proof).digest('hex');
    exclusive(db,()=>{
      if(verify())throw Error('授权已冻结');
      const result=db.prepare(`UPDATE request_charges SET receipt=?,settled_tokens=0,settled_microUSD=0
        WHERE grant_id=? AND request_id=? AND model=? AND receipt IS NULL`).run(receipt,id,key,model);
      if(!result.changes)throw Error('拒绝回执与预占不匹配');
    });
  }
  return { available,reserve,settle,decline,balance,accounting,recover };
}
