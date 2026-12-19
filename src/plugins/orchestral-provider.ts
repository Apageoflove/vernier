// Single-channel BYOK bridge. The host owns its transport, credentials, authorization and billing.
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

export interface OrchestralShot { id: string; prompt: string; seconds: number }
export interface ShotRequest extends OrchestralShot { requestId: string; jobId: string; modelId: string }
type Denied = 'quota_exceeded' | 'quote_changed' | 'unauthorized';
type Request = ({ op: 'submit' } & ShotRequest) |
  { op: 'poll' | 'download' | 'cancel'; requestId: string; taskId: string; modelId: string };
export type OrchestralReply =
  | { state: 'accepted'; taskId: string }
  | { state: 'done' | 'pending' | 'cancelled' | 'unknown' }
  | { state: 'downloaded'; bytes: Uint8Array }
  // The trusted connector may use rejected only for a confirmed, unbilled refusal.
  | { state: 'rejected'; code: 'rate_limited' | Denied };
export type OrchestralTransport = (request: Request, key: string, signal: AbortSignal) => Promise<OrchestralReply>;

export interface OrchestralProvider {
  modelId: string;
  connect: () => (request: Request, signal: AbortSignal) => Promise<OrchestralReply>;
  authorize?: (shot: ShotRequest) => Promise<'approved' | Denied>;
}

/** Keep the key in a closure and discard provider errors, which can contain headers and URLs. */
export function createOrchestralProvider(options: {
  modelId: string; readKey: () => string | undefined; transport: OrchestralTransport;
  authorize?: OrchestralProvider['authorize'];
}): OrchestralProvider {
  const { modelId, readKey, transport, authorize } = options;
  return {
    modelId, authorize,
    connect() {
      let key: string | undefined;
      try { key = readKey()?.trim(); } catch { throw Error('missing_key'); }
      if (!key) throw Error('missing_key');
      return async (request, signal) => {
        if (request.modelId !== modelId) throw Error('missing_video_model');
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        // The connector may ignore cancellation. A local timeout cannot prove remote failure.
        let stop!: () => void;
        const timeout = new Promise<never>((_, reject) => {
          stop = () => reject(Error('reconciliation_required'));
          bounded.addEventListener('abort', stop, { once: true });
        });
        try {
          bounded.throwIfAborted();
          const reply = await Promise.race([transport(request, key, bounded), timeout]);
          // Reject reflected authorization material before it reaches the task ledger.
          if (reply?.state === 'accepted' && reply.taskId.includes(key)) throw Error('reflected_key');
          return reply;
        } catch { throw Error('reconciliation_required'); }
        finally { bounded.removeEventListener('abort', stop); }
      };
    },
  };
}

const refusals = new Set(['quota_exceeded', 'quote_changed', 'unauthorized', 'rate_limited']);

/** Make one durable claim before submission. Unknown commits are never silently retried. */
export async function obtainClip(db: DatabaseSync, shot: ShotRequest, provider: OrchestralProvider, signal: AbortSignal) {
  if (provider?.modelId !== shot.modelId || !shot.modelId) throw Error('missing_video_model');
  const { requestId, modelId } = shot;
  db.exec(`CREATE TABLE IF NOT EXISTS remote(
    k TEXT PRIMARY KEY, state TEXT NOT NULL, task TEXT, reason TEXT)`);
  const row = db.prepare('SELECT * FROM remote WHERE k=?').get(requestId);
  if (row?.state === 'rejected' && refusals.has(String(row.reason))) throw Error(String(row.reason));
  if (row?.state === 'cancelled') throw Error('cancelled');
  if (row && (!row.task || !['accepted', 'done'].includes(String(row.state)))) throw Error('reconciliation_required');
  if (signal.aborted) throw Error('cancelled');
  const send = provider.connect();
  let taskId = String(row?.task ?? '');
  if (!row) {
    if (provider.authorize) {
      const decision = await provider.authorize({ ...shot }).catch(() => 'unauthorized');
      if (decision !== 'approved') throw Error(refusals.has(decision) ? decision : 'unauthorized');
    }
    if (signal.aborted) throw Error('cancelled');
    if (!db.prepare("INSERT OR IGNORE INTO remote(k,state) VALUES (?,'sending')").run(requestId).changes)
      throw Error('reconciliation_required');
    // Allow an acknowledgement that wins an abort race to supply a queryable task ID.
    const result = await send({ ...shot, op: 'submit' }, AbortSignal.timeout(5000));
    if (result?.state === 'rejected' && refusals.has(result.code)) {
      db.prepare("UPDATE remote SET state='rejected',reason=? WHERE k=?").run(result.code, requestId);
      throw Error(result.code);
    }
    if (result?.state !== 'accepted' || typeof result.taskId !== 'string' || !/^[\w.-]{1,128}$/.test(result.taskId))
      throw Error('reconciliation_required');
    taskId = result.taskId;
    db.prepare("UPDATE remote SET state='accepted',task=? WHERE k=?").run(taskId, requestId);
  }
  const identity = { requestId, taskId, modelId };
  const finish = db.prepare("UPDATE remote SET state=? WHERE k=? AND state='accepted'");
  if (row?.state !== 'done') {
    let done = false;
    for (let count = 0; count < 20 && !signal.aborted; count++) {
      const status = await send({ op: 'poll', ...identity }, signal).catch(() => null);
      if (signal.aborted) break;
      if (status?.state === 'done') { done = true; break; }
      if (status?.state === 'cancelled') { finish.run('cancelled', requestId); throw Error('cancelled'); }
      if (status?.state !== 'pending') throw Error('reconciliation_required');
      await delay(100, undefined, { signal }).catch(() => {});
    }
    if (signal.aborted) {
      // Never infer cancellation from a local abort or even a successful cancel request.
      await send({ op: 'cancel', ...identity }, AbortSignal.timeout(750)).catch(() => {});
      const final = await send({ op: 'poll', ...identity }, AbortSignal.timeout(750));
      if (final?.state !== 'cancelled' && final?.state !== 'done') throw Error('reconciliation_required');
      finish.run(final.state, requestId);
      throw Error(final.state === 'done' ? 'completed_after_cancel' : 'cancelled');
    }
    if (!done || !finish.run('done', requestId).changes) throw Error('reconciliation_required');
  }
  const media = await send({ op: 'download', ...identity }, signal).catch(() => null);
  if (signal.aborted) throw Error('completed_after_cancel');
  if (media?.state !== 'downloaded' || !(media.bytes instanceof Uint8Array) || !media.bytes.length || media.bytes.length > 8_388_608)
    throw Error('invalid_download');
  return { bytes: Buffer.from(media.bytes), taskId };
}
