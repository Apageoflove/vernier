/** 成本日报: day x model / day x project aggregation over the usage ledger, with priced/estimated/unpriced kept apart. */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { createCostSection, type CostReport } from '../../src/chat/insights/cost.ts';
import type { InsightsDeps } from '../../src/chat/insights/index.ts';
import { usageLedger } from '../../src/chat/usage.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { ChatEngine, ChatSettings, Conversation, ModelCatalog, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-insights-cost-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

const DAY = 86_400_000;
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
/** A timestamp that always lands on "today" in Asia/Shanghai, 12:00 local. */
const todayLocal = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10) + 'T04:00:00.000Z';

function conversation(id: string, project: string): Conversation {
  const at = new Date().toISOString();
  return { id, title: id, project, modelId: null, mode: 'chat', permission: 'auto-edit', thinking: 'medium', pinned: false,
    archived: false, origin: 'user', createdAt: at, updatedAt: at, lastStatus: 'idle', unread: false };
}
function turn(id: string, conversationId: string, startedAt: string): Turn {
  return { id, conversationId, userText: '问', attachments: [], modelId: null, status: 'done', blocks: [],
    usage: null, startedAt, endedAt: startedAt, undone: false };
}

let nextCase = 0;
function setup(t: TestContext, fetchRate?: typeof fetch) {
  const runtime = join(root, `case-${++nextCase}`);
  const store = openChatStore(runtime);
  t.after(() => store.db.close());
  store.saveConversation(conversation('c1', 'E:/agent/harness'));
  store.saveConversation(conversation('c2', 'F:/work/other'));
  const ledger = usageLedger(store.db);
  const base = { ttftMs: null, decodeMs: null, llmMs: null, toolMs: 0, currency: null, cost: null, costSource: null };
  // Today: two priced steps on the same model+turn, one unpriced step on another model.
  store.saveTurn(turn('t1', 'c1', todayLocal));
  store.saveTurn(turn('t2', 'c1', todayLocal));
  store.saveTurn(turn('t3', 'c2', todayLocal));
  ledger.record({ ...base, conversationId: 'c1', turnId: 't1', modelId: 'm/a', at: todayLocal, input: 100, cacheRead: 300, cacheWrite: 0, output: 50, cost: 0.5, currency: 'USD', costSource: 'gateway' });
  ledger.record({ ...base, conversationId: 'c1', turnId: 't1', modelId: 'm/a', at: todayLocal, input: 10, cacheRead: 0, cacheWrite: 90, output: 10, cost: 0.25, currency: 'USD', costSource: 'catalog' });
  ledger.record({ ...base, conversationId: 'c2', turnId: 't3', modelId: 'm/b', at: todayLocal, input: 40, cacheRead: 0, cacheWrite: 0, output: 20 });
  // Three days ago: a CNY-priced step and a second turn on the first project.
  store.saveTurn(turn('t4', 'c1', iso(3 * DAY)));
  ledger.record({ ...base, conversationId: 'c1', turnId: 't4', modelId: 'm/c', at: iso(3 * DAY), input: 1000, cacheRead: 1000, cacheWrite: 0, output: 500, cost: 1.5, currency: 'CNY', costSource: 'provider' });
  // 20 days ago: outside the default 14-day window.
  store.saveTurn(turn('t5', 'c2', iso(20 * DAY)));
  ledger.record({ ...base, conversationId: 'c2', turnId: 't5', modelId: 'm/a', at: iso(20 * DAY), input: 5, cacheRead: 0, cacheWrite: 0, output: 5, cost: 0.01, currency: 'USD', costSource: 'provider' });
  const deps: InsightsDeps = { runtime, store, bus: createEventBus(), models: {} as unknown as ModelCatalog,
    settings: () => ({}) as unknown as ChatSettings, engine: {} as unknown as ChatEngine, skills: () => [] };
  return { section: createCostSection(deps, fetchRate), store, ledger, base };
}

const get = (section: ReturnType<typeof createCostSection>, query: string) =>
  section.get!(new URLSearchParams(query)) as CostReport;

test('group=model folds steps per local day and model, keeping priced, estimated and unpriced apart', t => {
  const report = get(setup(t).section, 'days=14&group=model');
  assert.equal(report.days, 14);
  assert.equal(report.timeZone, 'Asia/Shanghai');
  assert.equal(report.rows.length, 3, 'the 20-day-old step is outside the window');

  const day = new Date(Date.parse(todayLocal) + 8 * 3_600_000).toISOString().slice(0, 10);
  const a = report.rows.find(r => r.key === 'm/a')!;
  assert.equal(a.date, day);
  assert.deepEqual([a.input, a.cacheRead, a.cacheWrite, a.output], [110, 300, 90, 60]);
  assert.equal(a.turns, 1);
  assert.deepEqual(a.costs, [{ currency: 'USD', amount: 0.5, estimated: false }, { currency: 'USD', amount: 0.25, estimated: true }], 'confirmed cost stays separate from estimates');
  assert.equal(a.unpricedSteps, 0);
  assert.ok(Math.abs((a.cacheHitRate ?? 0) - 300 / 500) < 1e-9, 'cacheRead over billed input');

  const b = report.rows.find(r => r.key === 'm/b')!;
  assert.equal(b.unpricedSteps, 1);
  assert.deepEqual(b.costs, [], 'unpriced is not silently zero');
  assert.equal(b.cacheHitRate, 0, 'cache hit rate is independent of pricing');

  const c = report.rows.find(r => r.key === 'm/c')!;
  assert.deepEqual(c.costs, [{ currency: 'CNY', amount: 1.5, estimated: false }], 'currencies stay separate');
});

test('group=project labels rows by the project folder basename and counts turns', t => {
  const report = get(setup(t).section, 'days=14&group=project');
  const harness = report.rows.filter(r => r.key === 'harness');
  assert.equal(harness.length, 2, 'today and three days ago');
  assert.deepEqual(harness.map(r => [r.turns, r.unpricedSteps]), [[1, 0], [1, 0]]);
  const other = report.rows.find(r => r.key === 'other')!;
  assert.equal(other.unpricedSteps, 1);
  assert.equal(other.turns, 1);
});

test('days only accepts 7, 14 or 30, and the 30-day window includes older steps', t => {
  const { section } = setup(t);
  assert.equal(get(section, 'days=99').days, 14, 'unknown values fall back to 14');
  const wide = get(section, 'days=30&group=model');
  const a = wide.rows.filter(r => r.key === 'm/a');
  assert.equal(a.length, 2);
  assert.ok(a.some(r => r.input === 5 && r.costs[0]?.amount === 0.01));
});

test('legacy main usage is merged once and projects with identical basenames stay separate', t => {
  const { section, store, ledger, base } = setup(t);
  store.saveConversation(conversation('c3', 'F:/another/harness'));
  const usage = { input: 40, output: 10, cacheRead: 30, cacheWrite: 0, totalTokens: 80, costUSD: 0,
    contextTokens: null, contextWindow: null };
  store.saveTurn({ ...turn('old', 'c3', todayLocal), modelId: 'm/old', usage });
  store.saveTurn({ ...turn('measured', 'c3', todayLocal), modelId: 'm/a', usage });
  ledger.record({ ...base, conversationId: 'c3', turnId: 'measured', modelId: 'm/a', at: todayLocal,
    input: 20, cacheRead: 0, cacheWrite: 0, output: 5, currency: 'USD', cost: 0, costSource: 'gateway' });
  store.saveTurn({ ...turn('combined', 'c3', todayLocal), modelId: 'm/old', usage,
    legacyMainUsage: { ...usage, costUSD: 0.75 } });
  ledger.record({ ...base, conversationId: 'c3', turnId: 'combined', modelId: 'm/child', stage: 'child', at: todayLocal,
    input: 5, cacheRead: 0, cacheWrite: 0, output: 5 });
  const report = get(section, 'days=14&group=project');
  const oldProject = report.rows.find(row => row.key === 'F:/another/harness')!;
  assert.deepEqual([oldProject.input, oldProject.output, oldProject.cacheRead, oldProject.turns], [105, 30, 60, 3]);
  assert.deepEqual([oldProject.unpricedSteps, oldProject.unpricedTurns], [1, 1]);
  assert.deepEqual(oldProject.costs, [{ currency: 'USD', amount: 0.75, estimated: false }]);
  assert.ok(report.rows.some(row => row.key === 'E:/agent/harness' && row.input === 110));
  const byModel = get(section, 'days=14&group=model');
  assert.equal(byModel.rows.find(row => row.key === 'm/old')?.input, 80);
  assert.equal(byModel.rows.find(row => row.key === 'm/a')?.input, 130);
});

const getWithRate = async (section: ReturnType<typeof createCostSection>, currency: 'USD' | 'CNY') =>
  (await section.get!(new URLSearchParams({ currency }))) as CostReport;
const quote = (amount: number, date = '2026-06-05') =>
  Response.json({ base: 'USD', date, rates: { CNY: amount } });

test('daily quote is shared by both currencies and refreshed at Shanghai midnight', async t => {
  const midnight = Date.parse(todayLocal) + DAY / 2;
  t.mock.timers.enable({ apis: ['Date'], now: midnight - 1000 });
  const responses: ((response: Response) => void)[] = [];
  const fetchRate = t.mock.fn<typeof fetch>((url, options) => {
    assert.equal(String(url), 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY');
    assert.equal(options?.redirect, 'error');
    assert.ok(options?.signal);
    return new Promise(resolve => responses.push(resolve));
  });
  const { section } = setup(t, fetchRate);
  assert.equal(get(section, 'days=14').exchangeRate, undefined);
  assert.equal(fetchRate.mock.callCount(), 0);

  const usd = getWithRate(section, 'USD');
  const cny = getWithRate(section, 'CNY');
  assert.equal(fetchRate.mock.callCount(), 1);

  t.mock.timers.setTime(midnight);
  const nextDay = getWithRate(section, 'CNY');
  assert.equal(fetchRate.mock.callCount(), 2, 'a previous day lookup cannot supply the new day');
  responses[1]!(quote(7.15, '2026-06-08'));
  const nextRate = { cnyPerUsd: 7.15, date: '2026-06-08', source: 'frankfurter' };
  assert.deepEqual((await nextDay).exchangeRate, nextRate);

  responses[0]!(quote(7.1));
  const previousRate = { cnyPerUsd: 7.1, date: '2026-06-05', source: 'frankfurter' };
  assert.deepEqual((await usd).exchangeRate, previousRate);
  assert.deepEqual((await cny).exchangeRate, previousRate);
  assert.deepEqual((await getWithRate(section, 'USD')).exchangeRate, nextRate);
  assert.equal(fetchRate.mock.callCount(), 2, 'late completion cannot replace the current cache');
});

test('invalid and unavailable quotes use 7.2 and retry when the fallback cache expires', async t => {
  const start = Date.parse(todayLocal);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const retryMs = 15 * 60_000;
  const fetchRate = t.mock.fn<typeof fetch>();
  fetchRate.mock.mockImplementationOnce(async () => quote(0), 0);
  fetchRate.mock.mockImplementationOnce(async () => { throw new Error('offline fixture'); }, 1);
  fetchRate.mock.mockImplementationOnce(async () => quote(7.15), 2);
  const { section } = setup(t, fetchRate);
  const fallback = { cnyPerUsd: 7.2, date: null, source: 'fallback' };

  assert.deepEqual((await getWithRate(section, 'CNY')).exchangeRate, fallback);
  t.mock.timers.setTime(start + retryMs - 1);
  assert.deepEqual((await getWithRate(section, 'USD')).exchangeRate, fallback);
  assert.equal(fetchRate.mock.callCount(), 1);

  t.mock.timers.setTime(start + retryMs);
  assert.deepEqual((await getWithRate(section, 'USD')).exchangeRate, fallback);
  assert.equal(fetchRate.mock.callCount(), 2);

  t.mock.timers.setTime(start + 2 * retryMs);
  assert.deepEqual((await getWithRate(section, 'CNY')).exchangeRate,
    { cnyPerUsd: 7.15, date: '2026-06-05', source: 'frankfurter' });
  assert.equal(fetchRate.mock.callCount(), 3);
});
