/**
 * 成本日报: usage_steps ledger folded into per-day rows by model or by project (Asia/Shanghai local days).
 * Unpriced steps are counted separately from zero-cost ones, and catalog estimates stay marked as estimates.
 */
import { usageLedger } from '../usage.ts';
import type { InsightsDeps, SectionHandle } from './index.ts';

export type CostRow = {
  date: string;
  key: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** cacheRead / billed input, null when nothing was billed. */
  cacheHitRate: number | null;
  costs: { currency: string; amount: number; estimated: boolean }[];
  unpricedSteps: number;
  unpricedTurns: number;
  turns: number;
};
type Rate = { cnyPerUsd: number; date: string | null; source: 'frankfurter' | 'fallback' };
export type CostReport = { exchangeRate?: Rate; group: 'model' | 'project'; days: number; timeZone: string; generatedAt: string; rows: CostRow[] };

const DAY_MS = 86_400_000;
const SHANGHAI_OFFSET = 8 * 3_600_000;
const DAYS_ALLOWED = [7, 14, 30];

type Row = {
  at: string; model_id: string; turn_id: string; conversation_id: string;
  input: number; cache_read: number; cache_write: number; output: number;
  cost: number | null; currency: string | null; cost_source: string | null; historical?: true;
};

/** Local calendar day in Asia/Shanghai without a tz database round-trip: UTC+8 has no DST. */
function localDay(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '未知日期';
  return new Date(t + SHANGHAI_OFFSET).toISOString().slice(0, 10);
}

function projectOf(conversation: { project?: unknown; origin?: unknown; title?: unknown }): string {
  const raw = typeof conversation.project === 'string' ? conversation.project.trim() : '';
  if (raw) {
    const tail = raw.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
    if (tail) return tail;
  }
  if (typeof conversation.origin === 'string' && conversation.origin && conversation.origin !== 'user') return conversation.origin;
  return typeof conversation.title === 'string' && conversation.title.trim() ? conversation.title.trim() : '未命名项目';
}

export function createCostSection(deps: InsightsDeps, fetchRate: typeof fetch = (...args) => fetch(...args)): SectionHandle {
  const ledger = usageLedger(deps.store.db);
  let cached: { day: string; rate: Rate; expires: number } | undefined;
  let pending: { day: string; promise: Promise<Rate> } | undefined;

  async function refreshRate(): Promise<Rate> {
    let rate: Rate = { cnyPerUsd: 7.2, date: null, source: 'fallback' };
    try {
      const response = await fetchRate('https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY', {
        signal: AbortSignal.timeout(3500), redirect: 'error',
      });
      if (!response.ok) throw new Error(`Exchange rate HTTP ${response.status}`);
      const quote = await response.json() as { base?: unknown; date?: unknown; rates?: { CNY?: unknown } };
      const amount = quote.rates?.CNY;
      if (quote.base === 'USD' && typeof quote.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(quote.date) &&
        typeof amount === 'number' && Number.isFinite(amount) && amount > 0) {
        rate = { cnyPerUsd: amount, date: quote.date, source: 'frankfurter' };
      }
    } catch { /* Keep the report available when the quote provider is offline. */ }
    return rate;
  }

  function rateFor(day: string) {
    if (cached?.day === day && cached.expires > Date.now()) return Promise.resolve(cached.rate);
    if (pending?.day === day) return pending.promise;
    const promise: Promise<Rate> = refreshRate().then(rate => {
      if (pending?.promise === promise) {
        cached = { day, rate, expires: rate.source === 'fallback' ? Date.now() + 15 * 60_000 : Infinity };
        pending = undefined;
      }
      return rate;
    });
    pending = { day, promise };
    return promise;
  }
  return {
    get(query) {
      const daysParam = Number(query.get('days') ?? '14');
      const days = DAYS_ALLOWED.includes(daysParam) ? daysParam : 14;
      const group = query.get('group') === 'project' ? 'project' : 'model';
      const db = deps.store.db;
      const today = Math.floor((Date.now() + SHANGHAI_OFFSET) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET;
      const since = new Date(today - (days - 1) * DAY_MS).toISOString();
      const until = new Date(today + DAY_MS).toISOString();
      const rows = db.prepare(`SELECT at, model_id, turn_id, conversation_id, input, cache_read, cache_write, output, cost, currency, cost_source
        FROM usage_steps WHERE at >= ? AND at < ?`).all(since, until) as unknown as Row[];

      for (const old of ledger.historicalBetween(since, until)) {
        rows.push({ at: old.at, turn_id: old.turnId, conversation_id: old.conversationId,
          model_id: old.modelId ?? '未知模型', input: old.input, output: old.output, cache_read: old.cacheRead,
          cache_write: old.cacheWrite, cost: old.cost, currency: old.cost === null ? null : 'USD',
          cost_source: null, historical: true });
      }

      const projects = new Map<string, { id: string; label: string }>();
      if (group === 'project') {
        const pathsByLabel = new Map<string, Set<string>>();
        const conversations = new Map(deps.store.listConversations().map(conversation => [conversation.id, conversation]));
        for (const conversationId of new Set(rows.map(row => row.conversation_id))) {
          const conversation = conversations.get(conversationId);
          if (!conversation) continue;
          const raw = typeof conversation.project === 'string' ? conversation.project.trim() : '';
          const path = raw.replace(/\\/g, '/').replace(/\/+$/, '');
          const label = projectOf(conversation);
          const id = path ? (process.platform === 'win32' ? path.toLowerCase() : path) : conversationId;
          if (path) {
            const paths = pathsByLabel.get(label) ?? new Set<string>();
            paths.add(id);
            pathsByLabel.set(label, paths);
          }
          projects.set(conversationId, { id: path ? `path:${id}` : `conversation:${id}`, label });
        }
        for (const [conversationId, project] of projects) {
          if ((pathsByLabel.get(project.label)?.size ?? 0) > 1) {
            project.label = conversations.get(conversationId)?.project?.trim() || project.label;
          }
        }
      }

      const byKey = new Map<string, { row: CostRow; costs: Map<string, { currency: string; amount: number; estimated: boolean }>; turns: Set<string> }>();
      for (const row of rows) {
        const project = projects.get(row.conversation_id);
        const key = group === 'model' ? row.model_id : (project?.label ?? '未知项目');
        const id = JSON.stringify([localDay(row.at), group === 'model' ? key : (project?.id ?? row.conversation_id)]);
        let entry = byKey.get(id);
        if (!entry) {
          entry = { costs: new Map(), turns: new Set(), row: { date: localDay(row.at), key, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheHitRate: null, costs: [], unpricedSteps: 0, unpricedTurns: 0, turns: 0 } };
          byKey.set(id, entry);
        }
        const r = entry.row;
        r.input += row.input; r.output += row.output; r.cacheRead += row.cache_read; r.cacheWrite += row.cache_write;
        entry.turns.add(row.turn_id);
        if (row.cost === null || row.currency === null) {
          if (row.historical) r.unpricedTurns += 1;
          else r.unpricedSteps += 1;
        } else {
          const estimated = row.cost_source === 'catalog';
          const key = `${row.currency}:${estimated}`;
          entry.costs.set(key, { currency: row.currency, amount: (entry.costs.get(key)?.amount ?? 0) + row.cost, estimated });
        }
      }
      const result: CostRow[] = [...byKey.values()].map(({ row, costs, turns }) => {
        const billed = row.input + row.cacheRead + row.cacheWrite;
        return { ...row, cacheHitRate: billed > 0 ? row.cacheRead / billed : null, costs: [...costs.values()], turns: turns.size };
      });
      result.sort((a, b) => b.date.localeCompare(a.date) || b.input + b.output - (a.input + a.output));
      const report: CostReport = { group, days, timeZone: 'Asia/Shanghai', generatedAt: new Date().toISOString(), rows: result };
      const currency = query.get('currency');
      const from = currency === 'USD' ? 'CNY' : currency === 'CNY' ? 'USD' : null;
      if (!from) return report;
      if (!result.some(row => row.costs.some(cost => cost.currency === from))) return report;
      return rateFor(localDay(report.generatedAt)).then(exchangeRate => ({ ...report, exchangeRate }));
    },
  };
}
