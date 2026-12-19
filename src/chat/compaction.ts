import { markRuntimeStreamFunction } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js';
import { randomUUID } from 'node:crypto';
import type { JournalEvent } from './journal.ts';
import type { AgentSession, ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import type { CompactionRecord, EventBus } from './types.ts';
import { writeCompactionSnapshot } from './compaction-snapshot.ts';

type StoredCompaction = CompactionRecord & {compactionId?: string; turnId?: string | null};

/** Both journal boundaries are committed before their SQLite snapshots. */
export function recoverCompaction(conversationId: string, previous: StoredCompaction | undefined, row: JournalEvent | undefined, bus: EventBus): StoredCompaction | undefined {
  // A running DB snapshot can outlive its journal (for example, an older runtime).
  if (previous?.status === 'running' && row && previous.compactionId && row.payload.compactionId !== previous.compactionId && row.ts <= previous.at) row = undefined;
  const payload = row?.payload;
  const journalId = typeof payload?.compactionId === 'string' ? payload.compactionId : undefined;
  const legacyPending = !previous?.compactionId && (previous?.status === 'running' || previous?.status === 'interrupted');
  const sameAttempt = legacyPending || (!!journalId && journalId === previous?.compactionId);
  if (previous?.status !== 'running') {
    if (!row) return;
    if (row.type === 'compaction_end' && (sameAttempt || !journalId)) return;
  }
  const compactionId = journalId ?? previous?.compactionId ?? row?.event_id ?? randomUUID();
  const turnId = row ? (typeof payload?.turnId === 'string' ? payload.turnId : null) : previous?.turnId ?? null;
  const reason = payload?.reason === 'manual' || payload?.reason === 'overflow' || payload?.reason === 'threshold' ? payload.reason : previous?.reason ?? 'manual';
  const status = row?.type === 'compaction_end' ? payload?.status : undefined;
  const terminal = status === 'success' || status === 'failed' || status === 'timeout' || status === 'cancelled' ? status : 'interrupted';
  const tokensBefore = row ? (typeof payload?.beforeTokens === 'number' ? payload.beforeTokens : null) : previous?.tokensBefore ?? null;
  const estimatedTokensAfter = typeof payload?.afterTokens === 'number' ? payload.afterTokens : null;
  if (row?.type !== 'compaction_end') {
    bus.emit({type:'compaction_end',conversationId,payload:{compactionId,turnId,reason,status:terminal,beforeTokens:tokensBefore,afterTokens:null}});
  }
  const newAttempt = !previous || (!!row && !sameAttempt);
  return {compactionId, turnId, reason, status:terminal, tokensBefore, estimatedTokensAfter,
    at:row?.type === 'compaction_end' ? row.ts : new Date().toISOString(),
    attempts:(previous?.attempts ?? 0) + Number(newAttempt), successes:(previous?.successes ?? 0) + Number(terminal === 'success')};
}

/** Stop waiting even if the provider stream ignores the Pi cancellation signal. */
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('上下文压缩已取消'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

type SelectSummaryModel = (signal: AbortSignal) => Promise<NonNullable<AgentSession['model']>>;

/** Where to write the pre-compaction transcript snapshot (C5). Omitted for sessions that have no durable conversation. */
export type CompactionSnapshotTarget = {runtime: string; conversationId: string};

export function trackCompaction(session: AgentSession, runtime: ModelRuntime, timeoutMs: number, previous: CompactionRecord | undefined,
  publish: (record: StoredCompaction) => void,
  exposeSwitch?: (change: (select: SelectSummaryModel) => void) => void, projectRules?: () => string | undefined,
  snapshotTarget?: CompactionSnapshotTarget) {
  let latest: StoredCompaction | undefined = previous;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let before: number | null = null;
  let selectModel: SelectSummaryModel | undefined;
  let request: AbortController | undefined;
  exposeSwitch?.(select => {
    selectModel = select;
    request?.abort();
  });
  const stream = session.agent.streamFunction;
  session.agent.streamFunction = async (initial, context, options) => {
    if (!timer || !options?.signal || options.cacheRetention !== 'none') return stream(initial, context, options);
    const deadline = options.signal;
    const dispatch = async () => {
      while (true) {
        const selection = selectModel;
        request = new AbortController();
        const signal = AbortSignal.any([request.signal, deadline]);
        try {
          signal.throwIfAborted();
          const model = selection ? await untilAbort(selection(signal), signal) : initial;
          const requestOptions = selection
            ? {...options, signal, maxTokens: Math.min(options.maxTokens ?? model.maxTokens, model.maxTokens)}
            : {...options, signal};
          // Pi constructs its summary prompt independently of the normal agent context projection.
          const rules = projectRules?.();
          const requestContext = rules ? {...context, messages:context.messages.map((message, index) => {
            if (index !== 0 || message.role !== 'system') return message;
            const section = '\n\nCurrent project rules (supplied afresh on subsequent turns):\n' + rules;
            return {...message, content:typeof message.content === 'string' ? message.content + section : [...message.content, {type:'text' as const, text:section}]};
          })} : context;
          const source = await untilAbort(Promise.resolve(stream(model, requestContext, requestOptions)), signal);
          return {source, signal, selection};
        } catch (error) {
          if (deadline.aborted || selection === selectModel) throw error;
        }
      }
    };
    let attempt = await dispatch();
    const source = attempt.source;
    const firstResult = source.result.bind(source);
    source.result = async () => {
      let result = firstResult;
      while (true) {
        try {
          const message = await untilAbort(result(),attempt.signal);
          if ((message.stopReason === 'stop' || message.stopReason === 'length') && !message.content.some(part => part.type==='text' && part.text.trim())) throw new Error('Empty compaction summary');
          return message;
        } catch (error) {
          if (deadline.aborted || attempt.selection === selectModel) throw error;
          attempt = await dispatch();
          result = attempt.source.result.bind(attempt.source);
        }
      }
    };
    return source;
  };
  markRuntimeStreamFunction(session.agent.streamFunction,runtime);
  const off = session.subscribe(event => {
    if (event.type !== 'compaction_start' && event.type !== 'compaction_end') return;
    const started = event.type === 'compaction_start';
    if (started) {
      before = session.getContextUsage()?.tokens ?? null;
      timedOut = false;
      timer = setTimeout(() => { timedOut = true; session.abortCompaction(); }, timeoutMs);
    } else {
      request = undefined;
      selectModel = undefined;
      clearTimeout(timer);
      timer = undefined;
    }
    const result = event.type === 'compaction_end' ? event.result : undefined;
    const compactionId = started || latest?.status !== 'running' ? randomUUID() : latest.compactionId ?? randomUUID();
    if (started && snapshotTarget) {
      // C5: the transcript is about to be replaced. Write it out first; a failure here is not a compaction failure.
      writeCompactionSnapshot(snapshotTarget.runtime, {
        compactionId, conversationId: snapshotTarget.conversationId, takenAt: new Date().toISOString(), reason: event.reason ?? 'manual',
        tokensBefore: before, entries: session.sessionManager.getBranch() as unknown[],
      });
    }
    latest = {
      compactionId,
      status: event.type === 'compaction_start' ? 'running' : result ? 'success' : timedOut ? 'timeout' : event.aborted ? 'cancelled' : 'failed',
      reason: event.reason, at: new Date().toISOString(),
      attempts: (latest?.attempts ?? 0) + Number(started || latest?.status !== 'running'),
      successes: (latest?.successes ?? 0) + Number(!!result),
      tokensBefore: result?.tokensBefore ?? before, estimatedTokensAfter: result?.estimatedTokensAfter ?? null,
    };
    publish(latest);
    if (!started) { timedOut = false; before = null; }
  });
  return () => { if (timer) session.abortCompaction(); clearTimeout(timer); off(); };
}
