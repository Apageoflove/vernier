/**
 * S1: Trutina owns the steer queue.
 *
 * A message sent while a turn runs is no longer handed to the session and forgotten: it becomes a durable entry
 * this module can withdraw, edit, re-mode, reorder, coalesce and reconcile against what the session still holds.
 *
 * Statuses:
 *   queued       - recorded by Trutina, not yet handed to the session
 *   delivered    - handed to the session's queue; the session still has to drain it
 *   acknowledged - the session injected it into the transcript; it can no longer be withdrawn
 *   requeued     - the process ended before the session acknowledged it; safe to deliver again
 *   withdrawn    - removed before the session drained it
 *   blocked      - a UserPromptSubmit hook refused it; it never reached the queue
 */
import type { Attachment, SteerCoalesce, SteerEntry, SteerModeAlias, SteerStatus, SteerWhile } from './types.ts';

export type { SteerCoalesce, SteerEntry, SteerModeAlias, SteerStatus, SteerWhile };
export type SteerMode = 'steer' | 'followUp';

export const STEER_QUEUE_VERSION = 1;
export const STEER_QUEUE_LIMIT = 200;

export function steerQueueKey(conversationId: string): string {
  return `chat:steer-queue:${conversationId}`;
}

const MODES: readonly SteerMode[] = ['steer', 'followUp'];
/** The plan's own spelling of the two delivery modes; `queue` is the follow-up mode. */
export const MODE_ALIASES: readonly SteerModeAlias[] = ['steer', 'queue'];
export const COALESCES: readonly SteerCoalesce[] = ['all', 'one'];
const STATUSES: readonly SteerStatus[] = ['queued', 'delivered', 'acknowledged', 'requeued', 'withdrawn', 'blocked'];
const WHILES: readonly SteerWhile[] = ['idle', 'model_stream', 'tool_gap', 'approval', 'compaction', 'retry_backoff', 'turn_end'];

/** What pi calls the drain mode: hand over everything at one boundary, or only the oldest message. */
export function piQueueMode(coalesce: SteerCoalesce): 'all' | 'one-at-a-time' {
  return coalesce === 'all' ? 'all' : 'one-at-a-time';
}

/**
 * Resolve the delivery mode from the two spellings. `delivery` is the engine's own field and wins when both
 * are present; an unknown alias is rejected rather than silently defaulted to steering.
 */
export function resolveMode(delivery?: SteerMode, mode?: SteerModeAlias): SteerMode {
  if (delivery !== undefined) {
    if (!MODES.includes(delivery)) throw new SteerQueueError('bad_mode', `发送方式只能是 ${MODES.join(' 或 ')}`);
    return delivery;
  }
  if (mode === undefined) return 'steer';
  if (!MODE_ALIASES.includes(mode)) throw new SteerQueueError('bad_mode', `发送方式（mode）只能是 ${MODE_ALIASES.join(' 或 ')}`);
  return mode === 'queue' ? 'followUp' : 'steer';
}

/** Resolve the coalesce setting, rejecting an unknown value instead of falling back to a default. */
export function resolveCoalesce(coalesce?: SteerCoalesce): SteerCoalesce | undefined {
  if (coalesce === undefined) return undefined;
  if (!COALESCES.includes(coalesce)) throw new SteerQueueError('bad_coalesce', `合并方式（coalesce）只能是 ${COALESCES.join(' 或 ')}`);
  return coalesce;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Read a persisted queue back defensively: a damaged row must not take the conversation down. */
export function parseSteerQueue(value: unknown): SteerEntry[] {
  const raw = isRecord(value) ? value.entries : null;
  if (!Array.isArray(raw)) return [];
  const out: SteerEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const { id, conversationId, turnId, text, attachments, mode, status, while: at, submittedAt } = item;
    if (typeof id !== 'string' || !id) continue;
    if (typeof conversationId !== 'string' || typeof turnId !== 'string') continue;
    if (typeof text !== 'string') continue;
    if (!MODES.includes(mode as SteerMode) || !STATUSES.includes(status as SteerStatus)) continue;
    if (!WHILES.includes(at as SteerWhile) || typeof submittedAt !== 'string') continue;
    const entry: SteerEntry = {
      id, conversationId, turnId, text, mode: mode as SteerMode, status: status as SteerStatus, while: at as SteerWhile, submittedAt,
      attachments: Array.isArray(attachments) ? attachments as Attachment[] : [],
    };
    if (typeof item.expanded === 'string') entry.expanded = item.expanded;
    if (COALESCES.includes(item.coalesce as SteerCoalesce)) entry.coalesce = item.coalesce as SteerCoalesce;
    if (typeof item.reason === 'string') entry.reason = item.reason;
    if (typeof item.deliveredAt === 'string') entry.deliveredAt = item.deliveredAt;
    if (typeof item.acknowledgedAt === 'string') entry.acknowledgedAt = item.acknowledgedAt;
    if (typeof item.withdrawnAt === 'string') entry.withdrawnAt = item.withdrawnAt;
    if (typeof item.wastedTokensEstimate === 'number' && Number.isFinite(item.wastedTokensEstimate)) entry.wastedTokensEstimate = item.wastedTokensEstimate;
    if (typeof item.preservedToolResults === 'number' && Number.isFinite(item.preservedToolResults)) entry.preservedToolResults = item.preservedToolResults;
    out.push(entry);
  }
  return out.slice(-STEER_QUEUE_LIMIT);
}

export function serializeSteerQueue(entries: readonly SteerEntry[]) {
  return { version: STEER_QUEUE_VERSION, entries: entries.slice(-STEER_QUEUE_LIMIT) };
}

/** True when the entry has not reached the transcript and may still be changed or taken back. */
export function isMutable(entry: SteerEntry): boolean {
  return entry.status === 'queued' || entry.status === 'delivered' || entry.status === 'requeued';
}

export function pendingEntries(entries: readonly SteerEntry[], turnId?: string): SteerEntry[] {
  return entries.filter((entry) => isMutable(entry) && (turnId === undefined || entry.turnId === turnId));
}

export function findEntry(entries: readonly SteerEntry[], id: string): SteerEntry | undefined {
  return entries.find((entry) => entry.id === id);
}

export class SteerQueueError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SteerQueueError';
    this.code = code;
  }
}

export type SubmitInput = {
  id: string;
  conversationId: string;
  turnId: string;
  text: string;
  attachments?: Attachment[];
  mode: SteerMode;
  while: SteerWhile;
  at: string;
  coalesce?: SteerCoalesce;
};

/**
 * Append an entry, or return the one a resend already created. The same client message id must never
 * produce a second entry, whether or not the first one has already been delivered.
 */
export function submitSteer(entries: readonly SteerEntry[], input: SubmitInput): { entries: SteerEntry[]; entry: SteerEntry; duplicate: boolean } {
  const existing = findEntry(entries, input.id);
  if (existing) return { entries: entries.slice(), entry: existing, duplicate: true };
  const entry: SteerEntry = {
    id: input.id, conversationId: input.conversationId, turnId: input.turnId, text: input.text,
    attachments: input.attachments ?? [], mode: input.mode, status: 'queued', while: input.while, submittedAt: input.at,
    ...(input.coalesce ? { coalesce: input.coalesce } : {}),
  };
  return { entries: [...entries, entry].slice(-STEER_QUEUE_LIMIT), entry, duplicate: false };
}

/** Record that the session accepted the entry into its own queue. */
export function markDelivered(entries: readonly SteerEntry[], id: string, expanded: string, at: string): SteerEntry[] {
  return entries.map((entry) => (entry.id === id && isMutable(entry) ? { ...entry, status: 'delivered' as const, expanded, deliveredAt: at } : entry));
}

/** Record that the session injected the entry into the transcript; from here it can no longer be withdrawn. */
export function markAcknowledged(entries: readonly SteerEntry[], id: string, at: string): SteerEntry[] {
  return entries.map((entry) => (entry.id === id && isMutable(entry) ? { ...entry, status: 'acknowledged' as const, acknowledgedAt: at } : entry));
}

export function markWithdrawn(entries: readonly SteerEntry[], id: string, at: string, reason?: string): SteerEntry[] {
  return entries.map((entry) => (entry.id === id ? { ...entry, status: 'withdrawn' as const, withdrawnAt: at, ...(reason ? { reason } : {}) } : entry));
}

export function markBlocked(entries: readonly SteerEntry[], id: string, at: string, reason: string): SteerEntry[] {
  return entries.map((entry) => (entry.id === id ? { ...entry, status: 'blocked' as const, reason, withdrawnAt: at } : entry));
}

/**
 * A process restart leaves entries the session never acknowledged. They become requeued so the next turn
 * delivers them again; an acknowledged entry is never replayed.
 */
export function requeueUnacknowledged(entries: readonly SteerEntry[]): { entries: SteerEntry[]; requeued: SteerEntry[] } {
  const requeued: SteerEntry[] = [];
  const next = entries.map((entry) => {
    if (entry.status !== 'queued' && entry.status !== 'delivered') return entry;
    const moved = { ...entry, status: 'requeued' as const };
    requeued.push(moved);
    return moved;
  });
  return { entries: next, requeued };
}

/**
 * Match the session's own queue listing against what we handed it. An entry the session no longer lists was
 * drained into the transcript, so it becomes acknowledged. Matching is by the exact expanded text we sent.
 */
export function reconcile(entries: readonly SteerEntry[], steering: readonly string[], followUp: readonly string[]): { entries: SteerEntry[]; acknowledged: SteerEntry[] } {
  const acknowledged: SteerEntry[] = [];
  // Pi drains FIFO. Consume duplicate counts from the tail, leaving the oldest acknowledged.
  const inventory=(list:readonly string[])=>{
    const counts=new Map<string,number>();
    for(const text of list)counts.set(text,(counts.get(text)??0)+1);
    return counts;
  };
  const queues={steer:inventory(steering),followUp:inventory(followUp)};
  const next = entries.slice().reverse().map((entry) => {
    if (entry.status !== 'delivered' || entry.expanded === undefined) return entry;
    const counts=queues[entry.mode],n=counts.get(entry.expanded)??0;
    if(n){counts.set(entry.expanded,n-1);return entry}
    const moved = { ...entry, status: 'acknowledged' as const };
    acknowledged.push(moved);
    return moved;
  });
  next.reverse();
  acknowledged.reverse();
  return { entries: next, acknowledged };
}

/** Withdraw an entry the session has not drained. Anything else is refused with a reason the user can read. */
export function withdrawSteer(entries: readonly SteerEntry[], id: string, at: string): { entries: SteerEntry[]; entry: SteerEntry } {
  const entry = findEntry(entries, id);
  if (!entry) throw new SteerQueueError('not_found', '这条消息不在队列里');
  if (entry.status === 'acknowledged') throw new SteerQueueError('already_delivered', '这条消息已经送达模型，无法撤回');
  if (entry.status === 'withdrawn' || entry.status === 'blocked') throw new SteerQueueError('already_gone', '这条消息已经撤回');
  return { entries: markWithdrawn(entries, id, at), entry: { ...entry, status: 'withdrawn', withdrawnAt: at } };
}

export type EditInput = { text?: string; mode?: SteerMode };

/** Change the text or the delivery mode of an entry the session has not drained yet. */
export function editSteer(entries: readonly SteerEntry[], id: string, patch: EditInput): { entries: SteerEntry[]; entry: SteerEntry } {
  const entry = findEntry(entries, id);
  if (!entry) throw new SteerQueueError('not_found', '这条消息不在队列里');
  if (!isMutable(entry)) throw new SteerQueueError('already_delivered', '这条消息已经送达模型，无法修改');
  const text = patch.text === undefined ? entry.text : patch.text;
  if (!text.trim()) throw new SteerQueueError('empty', '消息内容不能为空');
  const mode = patch.mode === undefined ? entry.mode : patch.mode;
  if (!MODES.includes(mode)) throw new SteerQueueError('bad_mode', '发送方式只能是引导或排队');
  // Editing rewrites what the session holds, so the old text no longer identifies this entry there.
  const updated: SteerEntry = { ...entry, text, mode, expanded: undefined, status: entry.status === 'delivered' ? 'queued' : entry.status };
  return { entries: entries.map((item) => (item.id === id ? updated : item)), entry: updated };
}

/** Reorder the entries that have not been drained. Ids that are not pending are ignored, not rejected. */
export function reorderSteer(entries: readonly SteerEntry[], orderedIds: readonly string[]): { entries: SteerEntry[]; moved: SteerEntry[] } {
  const pending = entries.filter(isMutable);
  const byId = new Map(pending.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const ordered: SteerEntry[] = [];
  for (const id of orderedIds) {
    const entry = byId.get(id);
    if (!entry || seen.has(id)) continue;
    seen.add(id);
    ordered.push(entry);
  }
  // Anything the caller did not name keeps its relative position at the end rather than being dropped.
  for (const entry of pending) if (!seen.has(entry.id)) ordered.push(entry);
  const moved = ordered.filter((entry, index) => pending[index]?.id !== entry.id);
  if (!moved.length) return { entries: entries.slice(), moved: [] };
  let cursor = 0;
  const next = entries.map((entry) => (isMutable(entry) ? ordered[cursor++]! : entry));
  return { entries: next, moved };
}

/** How many entries to hand the session at one boundary. `one` keeps the rest withdrawable. */
export function drainBatch(entries: readonly SteerEntry[], turnId: string, coalesce: SteerCoalesce): SteerEntry[] {
  const pending = entries.filter((entry) => entry.status === 'queued' && entry.turnId === turnId);
  return coalesce === 'one' ? pending.slice(0, 1) : pending;
}

/** Entries the session still holds, in the order they must be pushed back after its queue was cleared. */
export function sessionHeld(entries: readonly SteerEntry[], turnId: string): SteerEntry[] {
  return entries.filter((entry) => entry.status === 'delivered' && entry.turnId === turnId);
}
