/** Exercise the settings report against SQLite rows emitted by the actual tracker and ledger. */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createEventBus } from '../../src/chat/store.ts';
import { usageLedger, usageTracker } from '../../src/chat/usage.ts';

/** Only the two host tables read by the ledger need scaffolding. */
function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE turns(id TEXT, conversation_id TEXT, started_at TEXT, json TEXT); CREATE TABLE conversations(id TEXT, json TEXT)');
  return { db, ledger: usageLedger(db) };
}

test('tracker persists the actual agent, channel and reported zero, without adding reasoning twice or replaying a response', t => {
  const { db, ledger } = fixture(t);
  const tracker = usageTracker({
    ledger, bus: createEventBus(), conversationId: 'c', turnId: () => 'turn', stage: 'child',
    route: { tier: 'legacy', trigger: 'child-response', agentId: 'reviewer' },
    model: { id: 'local/m', label: 'm', providerId: 'local', source: 'custom', reasoning: true, api: 'openai-completions',
      vision: false, toolCall: true, pricing: {prompt: 1, completion: 2}, contextWindow: 4096, maxOutputTokens: 256 },
    session: { getContextUsage: () => undefined }, lookupCost: null,
  });
  const end = (responseId: string, usage?: object) => tracker.handle({ type: 'message_end', message: { role: 'assistant', responseId, usage } });
  end('included', { input: 3, output: 7, completion_tokens_details: { reasoning_tokens: 4 } });
  end('included', { input: 32, output: 47 });
  end('excluded', { input: 3, output: 3, reasoningTokens: 4, reasoningIncludedInOutput: false });
  end('zero', { input: 0, output: 0, reasoningTokens: 0 });
  end('absent');
  end('invalid', { input: 0, output: 1, reasoningTokens: -3 });
  tracker.dispose();
  assert.deepEqual(ledger.steps('c').map(s => [s.output, s.cost]), [[7,17],[7,17],[0,0],[0,null],[1,2]]);
  assert.deepEqual(db.prepare('SELECT agent_id, channel, reasoning_tokens, tokens_reported FROM usage_steps ORDER BY rowid').all().map(Object.values),
    [['reviewer','local',4,1],['reviewer','local',4,1],['reviewer','local',0,1],['reviewer','local',null,0],['reviewer','local',null,1]]);
});

const now = () => new Date('2026-12-11T16:05:00Z');
const base = { conversationId: 'c', turnId: 'one', at: '2026-12-11T16:00:00.000Z', modelId: 'demo/a', channel: 'demo',
  agentId: 'writer', input: 5, cacheRead: 2, cacheWrite: 1, output: 7, reasoningTokens: 4,
  ttftMs: null, decodeMs: null, llmMs: null, toolMs: 0, cost: 1.25, currency: 'USD', costSource: 'gateway' } as const;

test('wire counters distinguish absent, invalid and zero even when Pi drops the field', async () => {
  const { providerReasoningTokens } = await import('../../src/chat/usage.ts');
  assert.equal(providerReasoningTokens({response:{usage:{output_tokens_details:{reasoning_tokens:0}}}}), 0);
  assert.equal(providerReasoningTokens({usage:{completion_tokens_details:{reasoning_tokens:13}}}), 13);
  assert.equal(providerReasoningTokens({usage:{reasoning_tokens:1.5}}), undefined);
  assert.equal(providerReasoningTokens({usage:{}}), undefined);
});

test('five metrics, trend, all 53 weeks, channel and nested agents reconcile to the same filtered rows', async t => {
  const { db, ledger } = fixture(t);
  const { createUsageCenterSection } = await import('../../src/chat/usage-center.ts');
  const section = createUsageCenterSection({store:{db}}, now);
  const first = ledger.record({ ...base, responseId: 'private-request-id', responseModel: 'demo/b' });
  ledger.record({ ...base, modelId: 'demo/c', cacheRead: 0, providerCache: { cacheRead: 0, billedInput: 6, domain: null },
    reasoningTokens: 0, currency: 'CNY', cost: 0, costSource: 'provider' });
  ledger.record({ ...base, agentId: 'reader', channel: 'local', at: '2026-12-11T15:59:59.999Z', cacheRead: 0,
    reasoningTokens: undefined, cost: null, currency: null, costSource: null });
  ledger.record({ ...base, at: '2026-12-05T15:59:59.999Z', modelId: 'older', costSource: 'catalog' });
  ledger.record({ ...base, at: '2026-12-12T16:00:00.000Z', modelId: 'tomorrow' });
  const all = section.get(new URLSearchParams('days=7'));
  assert.equal(all.timeZone, 'Asia/Shanghai');
  assert.deepEqual([all.from, all.to], ['2026-12-06','2026-12-12']);
  assert.deepEqual([all.summary.requests, all.summary.tokens, all.summary.cacheRead, all.summary.reasoningTokens], [3,41,2,4]);
  assert.deepEqual([all.summary.missingCacheRead, all.summary.missingReasoningTokens, all.summary.unpriced, all.summary.zeroCost], [1,1,1,1]);
  assert.deepEqual(all.summary.costs, [{ currency:'CNY', amount:0, estimated:false }, { currency:'USD', amount:1.25, estimated:false }]);
  assert.equal(all.trend.length, 7);
  assert.deepEqual(all.trend.map(d => d.requests), [0,0,0,0,0,1,2]);
  assert.equal(all.weeks.length, 53);
  assert.ok(all.weeks.every(week => week.length === 7));
  assert.equal(all.weeks.flat().reduce((n,d) => n + d.requests, 0), 3);
  assert.equal(all.weeks[52]?.[6]?.date, '2026-12-12');
  assert.deepEqual(all.channels.map(c => [c.key,c.requests,c.tokens]), [['demo',2,28],['local',1,13]]);
  assert.deepEqual(all.agents.map(a => [a.key,a.models.map(m => [m.key,m.tokens])]),
    [['writer',[['demo/a',15],['demo/c',13]]],['reader',[['demo/a',13]]]]);
  const filtered = section.get(new URLSearchParams('days=7&agent=writer&model=demo%2Fa&channel=demo'));
  assert.deepEqual(filtered.rows.map(r => [r.requestId,r.responseModel,r.tokens,r.reasoningTokens]), [[first.id,'demo/b',15,4]]);
  assert.deepEqual(filtered.channels.map(c => c.tokens), [15]);
  assert.equal(filtered.agents.length, 1);
  assert.equal(filtered.summary.requests, 1);
  assert.equal(filtered.weeks.flat().reduce((n,d) => n + (d.tokens ?? 0), 0), 15);
  assert.deepEqual(filtered.options.channel, ['demo','local']);
  assert.ok(!JSON.stringify(filtered).includes('private-request-id'));
  assert.equal(section.get(new URLSearchParams('agent=reader&channel=demo')).rows.length, 0);
  assert.equal(section.get(new URLSearchParams()).summary.costs.find(c => c.currency === 'USD')?.estimated, true);
});

test('bounds include exactly 371 Shanghai days and legacy aggregate turns never fabricate requests or zero evidence', async t => {
  const { db, ledger } = fixture(t);
  const { createUsageCenterSection } = await import('../../src/chat/usage-center.ts');
  const section = createUsageCenterSection({store:{db}}, now);
  const old = db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?)');
  for (const id of ['legacy','one']) old.run(id, 'c', base.at, JSON.stringify({modelId:'legacy', usage:{input:9,output:1,costUSD:0}}));
  ledger.record({ ...base, input:0, output:0, cacheRead:0, cacheWrite:0, reasoningTokens:undefined, tokensReported:false, cost:null });
  ledger.record({ ...base, turnId:'two', at:'2025-12-06T16:00:00.000Z', input:0, output:0, cacheRead:0, cacheWrite:0, reasoningTokens:0 });
  ledger.record({ ...base, at:'2025-12-06T15:59:59.999Z' });
  const report = section.get(new URLSearchParams());
  assert.equal(report.weeks[0]?.[0]?.date, '2025-12-07');
  assert.equal(report.weeks[0]?.[0]?.requests, 1);
  assert.equal(report.rows.length, 3);
  assert.deepEqual(report.rows.map(r => [r.tokens,r.cacheRead,r.reasoningTokens]), [[0,null,0],[null,null,null],[10,null,null]]);
  assert.deepEqual([report.summary.requests,report.summary.legacyTurns,report.summary.missingTokens,report.summary.unpriced], [2,1,1,2]);
  assert.equal(report.summary.tokens,10);
  assert.equal(report.summary.cacheRead,null);
  assert.equal(report.summary.reasoningTokens,0);
  assert.equal(report.rows[2]?.requestId, null);
  assert.equal(section.get(new URLSearchParams('model=legacy')).summary.requests,0);
});

test('the existing insights GET dispatcher forwards the exact filter and rejects writes', async t => {
  const { db, ledger } = fixture(t);
  const { createUsageCenterSection } = await import('../../src/chat/usage-center.ts');
  const { handleInsightsRequest } = await import('../../src/chat/insights-http.ts');
  const section = createUsageCenterSection({store:{db}}, now);
  const service = {sections:{'usage-center':section}};
  ledger.record(base);
  const step = ledger.record({...base, agentId:'__proto__', channel:'A+B', cost:null, currency:null, costSource:null});
  ledger.setCost(step.id, 0, 'USD', 'gateway');
  const path = '/api/chat/insights/usage-center';
  const request = {url:path + '?channel=A%2BB&agent=__proto__&days=7'} as import('node:http').IncomingMessage;
  let response: unknown;
  const helpers: import('../../src/chat/http.ts').ChatHttpHelpers = {
    async readJson() { throw Error('unexpected body'); }, async send(data) { response = data; },
    async call(operation) { return operation(); }, fail(status) { throw Error(String(status)); }, securityHeaders() {},
  };
  assert.equal(await handleInsightsRequest(service,path,'GET',request,helpers),true);
  const report = response as ReturnType<typeof section.get>;
  assert.deepEqual(report.rows.map(row => row.requestId),[step.id]);
  assert.deepEqual([report.summary.zeroCost,report.summary.unpriced,report.rows[0]?.costSource],[1,0,'gateway']);
  await assert.rejects(handleInsightsRequest(service,path,'POST',request,helpers),/405/);
});
