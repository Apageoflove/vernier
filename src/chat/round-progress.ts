import {createHash} from 'node:crypto';
import {limits} from './limits.ts';

type Result = {toolName:string; isError:boolean; content:unknown; structuredContent?:unknown};
const planTools = new Set(['todo_write']);

function fingerprint(value:unknown) {
  return createHash('sha256').update(JSON.stringify(value,(_,item)=>{
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]]));
    }
    return item;
  })).digest('hex');
}

// Normalize log-line clocks only. Dates or numbers inside an assertion may be the failing value.
// The shell tool also reports how long the command took (pi-agent bash.d.ts: `wall_time_seconds`).
// That is a measurement of this run, not a fact about the failure: it changes on every run, so if it
// were part of the fingerprint two identical failures would never share a signature and the breaker's
// sameError counter could only reach 1 (seen in the Phase E serial run under load). Everything else in
// structuredContent — output, exit_code, truncated, full_output_path — describes the failure and stays.
const RUN_MEASUREMENT_KEYS = new Set(['wall_time_seconds']);

function withoutMeasurements(value:unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out:Record<string,unknown> = {};
  for (const [key,item] of Object.entries(value as Record<string,unknown>)) if (!RUN_MEASUREMENT_KEYS.has(key)) out[key]=item;
  return out;
}

function observedResult(result:Result) {
  let timestamped=false;
  const content = Array.isArray(result.content) ? result.content.map(block=>{
    if (block.type !== 'text' || typeof block.text !== 'string') return block;
    const text=block.text.replace(/^(\s*)\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:\d\d)?\]?\s+/gm,'$1');
    timestamped ||= text !== block.text;
    return {...block,text};
  }) : result.content;
  return {timestamped,key:fingerprint([result.toolName,result.isError,content,withoutMeasurements(result.structuredContent)])};
}

export class RoundProgress {
  private evidence = new Set<string>();
  private previousDiagnostic = '';
  private emptyRounds = 0;
  /** C1 breaker feed: what the last finish() saw. Read-only; finish() owns the values. */
  private last: {diagnostic: string; fresh: boolean} = {diagnostic: '', fresh: false};

  /** The diagnostic fingerprint and freshness of the most recent round, for the circuit breaker. */
  observed() {
    return {...this.last};
  }

  finish(results:readonly Result[]) {
    const diagnostics:string[]=[];
    let fresh=false;
    for (const result of results) {
      const {timestamped,key}=observedResult(result);
      if (result.isError || timestamped) diagnostics.push(key);
      if (result.isError) continue;
      if (planTools.has(result.toolName)) continue;

      if (!this.evidence.has(key)) {
        this.evidence.add(key);
        if (this.evidence.size>limits.evidenceMemory) this.evidence.delete(this.evidence.values().next().value!);
        fresh=true;
      }
    }
    const diagnostic=diagnostics.length ? fingerprint(diagnostics.sort()) : '';
    this.last = {diagnostic, fresh};
    const repeated=Boolean(diagnostic && !fresh && diagnostic===this.previousDiagnostic);
    this.previousDiagnostic=diagnostic;
    const planning = results.length>0 && results.every(r=>!r.isError && planTools.has(r.toolName));
    this.emptyRounds=planning ? this.emptyRounds+1 : 0;
    if (repeated) {
      const ledger = results.find(result => result.toolName === 'ledger_update' && result.isError);
      if (ledger) return '需求更新连续失败，已暂停。请展开工具结果查看错误码。缺少证据时先验证，需求 ID 无效时先调用 ledger_read。';
      return '连续两轮出现相同断言或日志，未取得新证据，已暂停。请复核断言或提供新的证据。';
    }
    if (this.emptyRounds>=limits.replanRounds && results.length && results.every(r=>planTools.has(r.toolName))) return this.replanReason();
  }
  blockedReply(){ this.emptyRounds++; }
  replanReason() {
    if (this.emptyRounds>=limits.replanRounds) return '连续三轮重新规划，未取得新工具结果或产物，已暂停。请核对已有证据后再继续。';
  }
}