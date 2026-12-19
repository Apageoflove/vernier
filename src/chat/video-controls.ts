import type { ChatStore } from './types.ts';

export type VideoStore = Pick<ChatStore, 'getState' | 'setState'> & Partial<Pick<ChatStore, 'db'>>;

/** Serialize checks and reservations across SQLite connections. */
export function atomicVideo<T>(store: VideoStore, action: () => T): T {
  if (!store.db) return action(); // synchronous in-memory stores
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    store.db.exec('COMMIT');
    return result;
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}

/** Host-issued upper bound for this exact request. Operation ID must be stable across retries. */
export type MediaQuote = { operationId: string; upperBound: number; currency: string };
export type MediaPricing = (tool: string, args: Record<string, unknown>, project: string) => MediaQuote | null;
type Entry = { tool: string; operationId: string; currency: string; approval: string; reserved: number; actual?: number };
const key = (slug: string) => `video:charges:${slug}`;
const entries = (store: VideoStore, slug: string) => store.getState<Entry[]>(key(slug)) ?? [];

function cents(value: number) {
  const amount = Math.round(value * 100);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount / 100 !== value) throw new Error('金额必须是可核对的非负金额，最多两位小数');
  return amount;
}

/** Called inside atomicVideo before dispatch. Unknown outcomes keep their reservations. */
export function reserveMedia(store: VideoStore, slug: string, approval: string, cap: number, currency: string, tool: string, quote?: MediaQuote | null) {
  if (!quote?.operationId?.trim() || quote.currency !== currency || !(quote.upperBound > 0)) return '缺少供应方可核对的单次费用上限、币种或稳定请求编号，不能付费生成';
  const ledger = entries(store, slug);
  if (ledger.some(e => e.tool === tool && e.operationId === quote.operationId)) return '该请求已经登记，请查询原任务，不能重复派发';
  if (ledger.some(e => e.currency !== currency)) return '预算币种与已有支出记录不同，须先核对';
  const reserved = cents(quote.upperBound);
  const used = ledger.reduce((sum, entry) => sum + (entry.actual ?? entry.reserved), 0);
  if (reserved > cents(cap) - used) return '剩余批准预算不足，已计入在途请求的费用上限';
  store.setState(key(slug), [...ledger, { tool, operationId: quote.operationId, approval, currency, reserved }]);
  return null;
}

/** Trusted provider settlement, including confirmed no charge. */
export function settleMedia(store: VideoStore, slug: string, tool: string, operationId: string, actual: number) {
  atomicVideo(store, () => {
    const ledger = entries(store, slug);
    const entry = ledger.find(e => e.tool === tool && e.operationId === operationId);
    const amount = cents(actual);
    if (!entry || amount > entry.reserved || (entry.actual !== undefined && entry.actual !== amount)) throw new Error('费用回执与预留记录不符');
    entry.actual = amount;
    store.setState(key(slug), ledger);
  });
}

export function settledSpend(store: VideoStore, slug: string) {
  const ledger = entries(store, slug);
  return ledger.some(e => e.actual === undefined) ? null : ledger.reduce((sum, e) => sum + e.actual!, 0) / 100;
}
