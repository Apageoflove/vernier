import type { DatabaseSync } from 'node:sqlite';
import { indexTransaction, sourceIndex } from './journal-source-index.ts';
import { statSync, closeSync, existsSync, fstatSync, openSync, readSync, truncateSync, writeSync, fsyncSync, ftruncateSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalFile, redact } from '../security/policy.ts';
import type { ChatEvent, KernelPayloads } from './types.ts';

export interface JournalEvent {
  version: 0; seq: number; event_id: string; parent_id: string | null; session_id: string;
  agent_id: string; mode: string; type: ChatEvent['type']; ts: string;
  payload: Record<string, unknown>; visibility: 'private' | 'session';
}
// Every declared payload field needs an explicit projection. Unknown runtime fields stay private.
const compactionFields = { beforeTokens: true, afterTokens: true, compactionId: true, reason: true, status: true, turnId: true } as const;
const fields = {
  plugin_job:{id:true,plugin:true,state:true,phase:true,revision:true,completed:true,total:true,cost:true,spent:true},
  compaction_start: compactionFields,
  compaction_end: { ...compactionFields, cacheBeforeStepId: true, cacheBoundaryStepId: true },
  context_window_changed: { rawWindow: true, effectiveWindow: true, threshold: true, modelId: true, windowKnown: true, enabled: true },
  tool_registry_changed: { tools: true, source: true, added: true, removed: true, entry: true, turnId: true },
  turn_launched: { turnId: true, triggerKind: true, runId: true, ruleVersion: true, runBuild: true },
  injection: { source: true, tokens: true, entry: true, bytes: true, entries: true, turnId: true, ruleVersion: true },
  hook_fired: { hook: true, toolCallId: true, toolName: true, runId: true, outcome: true, ms: true, stdoutBytes: true, exitCode: true, turnId: true },
  model_routed: { tier: true, actualModel: true, selectedModel: true, reason: true, trigger: true, turnId: true },
  expert_routed: { turnId: true, mode: true, complexity: true, expert: true, fingerprint: true, reason: true, rejected: true, calls: true, dispatched: true },
  disk_space: { level: true, summary: true },
  insights_health: { checkedAt: true, level: true, warnCount: true, errorCount: true, summary: true },
  supervisor_run: { rootRunId: true, parentRunId: true, runId: true, requestId: true, sessionId: true, processId: true, attemptId: true, turnId: true, status: true, tier: true, actualModel: true, operation: true },
  steer_submitted: { steerId: true, turnId: true, mode: true, status: true, while: true, duplicate: true, text: true },
  steer_delivered: { steerId: true, turnId: true, mode: true, while: true },
  steer_acknowledged: { steerId: true, turnId: true, mode: true, while: true },
  steer_withdrawn: { steerId: true, turnId: true, reason: true },
  steer_requeued: { steerId: true, turnId: true },
  steer_blocked: { steerId: true, turnId: true, reason: true },
  steer_reordered: { turnId: true, orderedIds: true, moved: true },
  steer_preempt_started: { steerId: true, turnId: true, while: true, wastedTokensEstimate: true, preservedToolResults: true, at: true },
  steer_preempt_ended: { steerId: true, turnId: true, at: true, ok: true, wastedTokensEstimate: true, preservedToolResults: true },
  steer_fallback: { steerId: true, turnId: true, reason: true },
  steer_history_repaired: { turnId: true, toolCallIds: true, skipped: true },
  tool_slow: { turnId: true, toolCallId: true, toolName: true, skippable: true, at: true },
  tool_skipped: { turnId: true, toolCallId: true, toolName: true, at: true },
  steer_approval_voided: { steerId: true, turnId: true, approvalIds: true, at: true },
  steer_retry_cancelled: { steerId: true, turnId: true, attempt: true, at: true },
} satisfies { [K in keyof KernelPayloads]: Record<keyof KernelPayloads[K], true> };
function label(value: string) { return redact(value).replace(/Bearer\s+\S+/gi,'Bearer [REDACTED]').slice(0,256); }
function blockIdentifier(turnId: string, id: string): string {
  if (!id.startsWith('change:')) return label(id);
  return 'change:' + createHash('sha256').update(JSON.stringify([turnId, id])).digest('hex');
}
function payload(event: ChatEvent): Record<string, unknown> {
  if ('payload' in event) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(fields[event.type])) {
      const value = (event.payload as Record<string, unknown>)[key];
      if (event.type === 'turn_launched') {
        const manual = event.payload.triggerKind === 'manual';
        if (key === 'runBuild') {
          if (manual && typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) result.runBuild = value;
          continue;
        }
        if (manual && (key === 'runId' || key === 'ruleVersion')) continue;
      }
      if (typeof value === 'string') result[key] = label(value);
      else if (value === null || typeof value === 'number' || typeof value === 'boolean') result[key] = value;
      else if (['tools', 'added', 'removed'].includes(key) && Array.isArray(value)) result[key] = value.filter(x => typeof x === 'string').map(label);
      else if (['orderedIds', 'toolCallIds', 'approvalIds'].includes(key) && Array.isArray(value)) result[key] = value.filter(x => typeof x === 'string').map(label);
    }
    return result;
  }
  switch (event.type) {
    case 'conversation': return event.created === true && event.conversation.origin === 'user' ? {created: true} : {};
    case 'block': return {turnId: label(event.turnId), blockId: blockIdentifier(event.turnId, event.block.id), kind: event.block.kind, ...('status' in event.block ? {status:event.block.status} : {}), ...(event.block.kind === 'tool' ? {name:label(event.block.name)} : {})};
    case 'turn': return {turnId: label(event.turn.id), status: event.turn.status};
    case 'delta': return {turnId: label(event.turnId), blockId:blockIdentifier(event.turnId, event.blockId), characters:event.delta.length};
    case 'notification': return {level:event.level};
    case 'models': return {count:event.models.length};
    case 'usage_step': return { turnId: label(event.turnId), modelId: label(event.step.modelId), stage: event.step.stage ?? 'main',
      ...(event.step.responseModel ? { responseModel: label(event.step.responseModel) } : {}) };
    case 'usage_live': return {outputTokens:event.outputTokens};
    default: return {};
  }
}
export function sessionOf(event: ChatEvent) {
  if ('conversationId' in event) return event.conversationId;
  if (event.type === 'conversation') return event.conversation.id;
  if (event.type === 'turn') return event.turn.conversationId;
  if (event.type === 'cron') return event.job.conversationId;
}
export function journalEvent(event: ChatEvent, seq: number, session: string, previous: string | null, mode: string): JournalEvent {
  return {version:0,seq,event_id:randomUUID(),parent_id:event.parent_id === undefined ? previous : event.parent_id,
    session_id:session, agent_id:label(event.agent_id ?? 'main'), mode:label(event.mode ?? mode), type:event.type,
    ts:new Date().toISOString(),payload:payload(event),visibility:event.visibility ?? (session ? 'session' : 'private')};
}
const filename = (runtime: string) => canonicalFile(runtime,'chat-events.jsonl');
/** Newline commits a record. A reader snapshots file length and ignores a concurrent partial append. */
function scan(path: string, visit: (row: JournalEvent) => void, committed = 0, seq = 0) {
  if (!existsSync(path)) return {committed, size:0, seq};
  const fd = openSync(path,'r');
  try {
    const size = fstatSync(fd).size;
    const chunk = Buffer.allocUnsafe(65536);
    let pending = Buffer.alloc(0), position = committed;
    while (position < size) {
      const count = readSync(fd,chunk,0,Math.min(chunk.length,size-position),position);
      if (!count) throw new Error('Event journal changed while reading');
      position += count;
      const bytes = Buffer.concat([pending,chunk.subarray(0,count)]);
      let start = 0, end: number;
      while ((end = bytes.indexOf(10,start)) >= 0) {
        const row: JournalEvent = JSON.parse(bytes.toString('utf8',start,end));
        if (row.version !== 0 || row.seq !== ++seq || !row.event_id) throw new Error('Invalid event journal sequence');
        visit(row);
        committed += end-start+1;
        start = end+1;
      }
      pending = bytes.subarray(start);
    }
    return {committed,size,seq};
  } finally { closeSync(fd); }
}
export function replaySession(runtime: string, session: string): JournalEvent[] {
  if (!session) throw new Error('Expected a session id');
  const rows: JournalEvent[] = [];
  scan(filename(runtime),row => { if (row.session_id === session && row.visibility === 'session') rows.push(row); });
  return rows;
}
export function visitSessionEvents(runtime: string, visit: (event: JournalEvent) => void) {
  scan(filename(runtime), event => { if (event.visibility === 'session') visit(event); });
}
/** Catch up readers without a bound writer and repair interrupted projection updates. */
export function journalSources(runtime: string, db: DatabaseSync) {
  const path = filename(runtime);
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  const index = sourceIndex(db);
  const cursor = index.position();
  if (cursor?.bytes !== size) indexTransaction(db, () => {
    const resume = cursor && cursor.bytes <= size ? cursor : null;
    if (!resume) index.clear();
    const state = scan(path, row => index.add(row), resume?.bytes, resume?.seq);
    index.commit(state.seq, state.committed);
  });
  return index;
}
/** createChatStack holds the runtime writer lock for the lifetime of this journal. */
export function openJournal(runtime: string, restore: (row: JournalEvent) => void, db?: DatabaseSync) {
  const path = filename(runtime);
  const index = db ? sourceIndex(db) : null;
  // Compare all projected columns, including automation eligibility. The cursor alone
  // cannot prove integrity. Avoid rewriting the entire SQLite index on every healthy boot.
  const state = db && index ? indexTransaction(db, () => {
    const cursor=index.position();
    if(cursor && cursor.bytes===(statSync(path,{throwIfNoEntry:false})?.size??0)){
      const rows=db.prepare('SELECT j.*, a.seq AS eligible FROM journal_sources j LEFT JOIN journal_automation_sources a ON a.seq=j.seq ORDER BY j.seq').iterate();
      let same=true;
      const result=scan(path,row=>{
        restore(row);
        if(!same||row.visibility!=='session'||!row.session_id)return;
        const p=rows.next().value;
        same=!!p&&p.seq===row.seq&&p.event_id===row.event_id&&p.session_id===row.session_id&&p.type===row.type&&p.ts===row.ts&&
          p.turn_id===(typeof row.payload.turnId==='string'?row.payload.turnId:null)&&
          p.eligible===(row.type==='conversation'&&row.mode==='coding'&&row.payload.created===true?row.seq:null);
      });
      const done=rows.next().done;rows.return?.();
      if(same&&done&&cursor.seq===result.seq&&!db.prepare('SELECT 1 FROM journal_automation_sources a LEFT JOIN journal_sources j ON j.seq=a.seq WHERE j.seq IS NULL LIMIT 1').get())return result;
      index.clear();
      const repaired=scan(path,row=>index.add(row));
      index.commit(repaired.seq,repaired.committed);
      return repaired;
    }
    index.clear();
    const result = scan(path, row => { restore(row); index.add(row); });
    index.commit(result.seq, result.committed);
    return result;
  }) : scan(path,restore);
  if (state.size !== state.committed) truncateSync(path,state.committed);
  let offset = state.committed;
  return {seq: state.seq, append(row: JournalEvent) {
    const bytes = Buffer.from(JSON.stringify(row)+'\n');
    const fd = openSync(path,'a',0o600);
    try {
      if (fstatSync(fd).size !== offset) throw new Error('Event journal writer lost ownership');
      try {
        if (writeSync(fd,bytes) !== bytes.length) throw new Error('Incomplete event journal write');
        fsyncSync(fd);
        offset += bytes.length;
      } catch (error) { ftruncateSync(fd,offset); throw error; }
    } finally { closeSync(fd); }
    // A projection failure cannot roll back the durable JSONL or reuse its sequence.
    if (db && index) {
      try {
        indexTransaction(db, () => {
          if (index.position()?.bytes !== offset - bytes.length) return;
          index.add(row);
          index.commit(row.seq, offset);
        });
      } catch { /* journalSources repairs a stale cursor from the committed tail */ }
    }
  }};
}
