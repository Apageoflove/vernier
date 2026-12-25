/** Usage ledger formulas, persistence and the per-session stream tracker behind the composer stats row. */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { catalogCost, estimateTokens, knownWindow, providerReasoningTokens, usageLedger, usageTracker } from '../../src/chat/usage.ts';
import { providerCacheUsage } from '../../src/chat/cache-usage.ts';
import { createEventBus, loadSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-usage-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;
const runtimeDir = () => join(root, `case-${++counter}`);

const base = { modelId: 'm', ttftMs: null, decodeMs: null, llmMs: null, toolMs: 0, cost: null, currency: null, costSource: null } as const;
const model = (overrides: Partial<ModelInfo> = {}): ModelInfo => ({ id: 'faux/m', label: 'M', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
  reasoning: false, vision: false, contextWindow: 100000, maxOutputTokens: 4096, pricing: null, ...overrides });

test('estimateTokens counts CJK at 1.5 characters per token and ASCII at 4', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcdefgh'), 2);
  assert.equal(estimateTokens('你好世'), 2);
});

test('knownWindow ignores fallback windows and catalogCost prices every billed input token', () => {
  assert.equal(knownWindow({ contextWindow: 1048576 }), 1048576);
  assert.equal(knownWindow({ contextWindow: 32000, contextWindowKnown: false }), null);
  assert.equal(knownWindow({ contextWindow: 32000, contextWindowSource: 'default' }), null);
  assert.equal(knownWindow(null), null);
  assert.equal(catalogCost({ prompt: 0.001, completion: 0.002 }, { input: 10, cacheRead: 90, cacheWrite: 0, output: 5 }), 0.11);
});

test('the rollup derives conversation, stage and turn views from one read of the persisted steps', () => {
  const runtime = runtimeDir();
  let store = openChatStore(runtime);
  const ledger = usageLedger(store.db);
  ledger.record({ ...base, conversationId: 'c1', turnId: 't1', input: 10, cacheRead: 90, cacheWrite: 0, output: 60, ttftMs: 800, decodeMs: 3000, llmMs: 3800,
    cost: 0.5, currency: 'USD', costSource: 'gateway', context: { usedTokens: 160, contextWindow: 100000, windowKnown: true, systemTokens: 40, toolsTokens: 20 } });
  ledger.record({ ...base, conversationId: 'c1', turnId: 't1', input: 7, cacheRead: 90, cacheWrite: 100, output: 0, ttftMs: 500, toolMs: 1200 });
  ledger.record({ ...base, conversationId: 'c1', turnId: 't2', input: 1, cacheRead: 0, cacheWrite: 0, output: 1, cost: 0.25, currency: 'USD', costSource: 'catalog' });
  ledger.record({ ...base, conversationId: 'other', turnId: 'tx', input: 999, cacheRead: 0, cacheWrite: 0, output: 1 });
  store.db.close();

  store = openChatStore(runtime);
  const s = usageLedger(store.db).summary('c1', model());
  assert.equal(s.turns, 2);
  assert.equal(s.steps, 3);
  assert.deepEqual([s.input, s.cacheRead, s.cacheWrite, s.output], [18, 180, 100, 61]);
  assert.equal(s.ttftSteps, 2);
  assert.equal(s.ttftMs, 1300);
  // The step with no output adds no decode time.
  assert.deepEqual([s.decodeMs, s.decodeTokens], [3000, 60]);
  assert.equal(s.toolMs, 1200);
  assert.deepEqual(s.costs, [{ currency: 'USD', amount: 0.75, estimated: true }]);
  assert.equal(s.unpricedSteps, 1);
  assert.deepEqual(s.context, { usedTokens: 160, contextWindow: 100000, windowKnown: true, systemTokens: 40, toolsTokens: 20, messageTokens: 100 });
  assert.deepEqual(s.byTurn.map((t) => [t.turnId, t.steps]), [['t1', 2], ['t2', 1]]);
  assert.deepEqual(s.byTurn.map((t) => [t.input, t.cacheRead, t.cacheWrite, t.output]), [[17, 180, 100, 60], [1, 0, 0, 1]]);
  // A turn with no step that reported first-token latency has no average, and no decode time to derive a speed from.
  assert.deepEqual(s.byTurn.map((t) => [t.ttftMs, t.ttftSteps, t.toolMs]), [[1300, 2, 1200], [0, 0, 0]]);
  assert.deepEqual(s.byTurn.map((t) => t.costs), [[{ currency: 'USD', amount: 0.5, estimated: false }], [{ currency: 'USD', amount: 0.25, estimated: true }]]);
  assert.deepEqual(s.stages?.map((v) => [v.stage, v.tokens, v.unpriced]), [['main', 359, true]]);
  assert.deepEqual(usageLedger(store.db).steps('c1').map((r) => r.step), [1, 2, 1]);
  store.db.close();
});

test('an unknown window reports usage without a percentage base', () => {
  const store = openChatStore(runtimeDir());
  const ledger = usageLedger(store.db);
  ledger.record({ ...base, conversationId: 'c', turnId: 't', input: 5, cacheRead: 0, cacheWrite: 0, output: 5,
    context: { usedTokens: 10, contextWindow: null, windowKnown: false, systemTokens: 0, toolsTokens: 0 } });
  const s = ledger.summary('c', model({ contextWindow: 32000, contextWindowKnown: false }));
  assert.equal(s.context?.windowKnown, false);
  assert.equal(s.context?.contextWindow, null);
  assert.equal(s.context?.usedTokens, 10);
  store.db.close();
});

test('deleting a conversation removes its usage rows', () => {
  const store = openChatStore(runtimeDir());
  const bus = createEventBus();
  const ledger = usageLedger(store.db, bus);
  ledger.record({ ...base, conversationId: 'gone', turnId: 't', input: 1, cacheRead: 0, cacheWrite: 0, output: 1 });
  bus.emit({ type: 'conversation_deleted', conversationId: 'gone' } as ChatEvent);
  assert.equal(ledger.summary('gone').steps, 0);
  store.db.close();
});

test('tracker times each step, throttles live estimates and resolves gateway cost by response id', async () => {
  const store = openChatStore(runtimeDir());
  const bus = createEventBus();
  const events: ChatEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const ledger = usageLedger(store.db, bus);
  let clock = 0;
  const lookups: string[] = [];
  const tracker = usageTracker({
    ledger, bus, conversationId: 'c', model: model({ source: 'magpie' }), turnId: () => 'turn-1', now: () => clock, liveEveryMs: 1000,
    session: { getContextUsage: () => ({ tokens: 500, contextWindow: 100000 }), systemPrompt: 'abcd'.repeat(10), state: { tools: [] } },
    lookupCost: async (id) => { lookups.push(id); return lookups.length < 2 ? null : 0.0125; },
  });
  const at = (ms: number, event: unknown) => { clock = ms; tracker.handle(event); };
  const delta = (text: string) => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  at(1000, { type: 'turn_start' });
  at(1000, { type: 'message_start', message: { role: 'assistant' } });
  at(1800, delta('a'.repeat(40)));
  at(2500, delta('a'.repeat(40)));
  at(2900, delta('a'.repeat(40)));
  at(4800, delta('a'.repeat(40)));
  at(4800, { type: 'message_end', message: { role: 'assistant', usage: { input: 10, output: 60, cacheRead: 90, cacheWrite: 0, cost: { total: 0 } }, responseId: 'resp-1' } });
  at(5000, { type: 'tool_execution_start', toolCallId: 'x' });
  at(6000, { type: 'tool_execution_end', toolCallId: 'x' });
  at(6000, { type: 'turn_start' });
  at(6400, delta('好'));
  at(6400, { type: 'message_end', message: { role: 'assistant', usage: { input: 5, output: 3, cacheRead: 100, cacheWrite: 0, cost: { total: 0.002 } } } });

  const live = events.filter((e) => e.type === 'usage_live');
  // 1800 emits, 2500 is throttled, 2900 emits, 4800 emits; the second step's first delta emits again.
  assert.deepEqual(live.map((e) => e.type === 'usage_live' && e.ttftMs), [800, 800, 800, 400]);
  const second = live[1];
  assert.ok(second?.type === 'usage_live' && second.tokensPerSecond !== null && Math.round(second.tokensPerSecond) === Math.round(30 / 1.1));
  const steps = events.filter((e) => e.type === 'usage_step');
  assert.equal(steps.length, 2);
  const [one, two] = steps.map((e) => (e.type === 'usage_step' ? e.step : null));
  assert.deepEqual([one?.ttftMs, one?.decodeMs, one?.llmMs, one?.toolMs, one?.cost], [800, 3000, 3800, 0, null]);
  assert.deepEqual([two?.step, two?.toolMs, two?.cost, two?.costSource, two?.decodeMs], [2, 1000, 0.002, 'provider', null]);
  const last = steps.at(-1);
  assert.ok(last?.type === 'usage_step' && last.summary.steps === 2 && last.summary.context?.usedTokens === 500 && last.summary.context.systemTokens === 10);

  await new Promise((r) => setTimeout(r, 3000));
  assert.deepEqual(lookups, ['resp-1', 'resp-1']);
  const priced = events.filter((e) => e.type === 'usage_step').at(-1);
  assert.ok(priced?.type === 'usage_step' && priced.step.cost === 0.0125 && priced.step.costSource === 'gateway');
  assert.deepEqual(ledger.summary('c').costs, [{ currency: 'USD', amount: 0.0145, estimated: false }]);
  tracker.dispose();
  store.db.close();
});

test('legacy totals survive reopening and a turn with step rows contributes only those rows', () => {
  const runtime = runtimeDir();
  let store = openChatStore(runtime);
  const put = store.db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?)');
  for (const [id, costUSD] of [['old', 0.25], ['unknown', 0], ['new', 9]] as const) {
    put.run(id, 'c', '2020-01-01', JSON.stringify({ modelId: 'legacy', usage: { input: 7, cacheRead: 2, cacheWrite: 3, output: 5, costUSD, contextTokens: 17 } }));
  }
  put.run('empty', 'c', '2020-01-01', JSON.stringify({ usage: null }));
  const ledger = usageLedger(store.db);
  assert.equal(ledger.summary('c').steps, null);
  ledger.record({ ...base, conversationId: 'c', turnId: 'new', input: 1, cacheRead: 0, cacheWrite: 0, output: 2, cost: 0.5, currency: 'USD', costSource: 'gateway' });
  store.db.close();
  store = openChatStore(runtime);
  const s = usageLedger(store.db).summary('c');
  assert.deepEqual([s.turns, s.steps, s.llmMs, s.toolMs, s.unpricedTurns], [3, null, null, null, 1]);
  assert.deepEqual([s.input, s.cacheRead, s.cacheWrite, s.output], [15, 4, 6, 12]);
  assert.deepEqual(s.costs, [{ currency: 'USD', amount: 0.75, estimated: false }]);
  assert.deepEqual(s.byTurn.map(t => [t.turnId, t.steps, t.modelIds]), [['old', null, ['legacy']], ['unknown', null, ['legacy']], ['new', 1, ['m']]]);
  store.db.close();
});

test('gateway lookup follows each request model across switches and only updates its own step', async () => {
  const store = openChatStore(runtimeDir());
  const ledger = usageLedger(store.db);
  const primary = model({ id: 'custom/m', contextWindow: 12000, pricing: { prompt: 1, completion: 2 } });
  const backup = model({ id: 'magpie/m', source: 'magpie', contextWindow: 45000, pricing: { prompt: 3, completion: 4 } });
  let active = primary;
  const lookups: string[] = [];
  const tracker = usageTracker({ ledger, conversationId: 'c', bus: createEventBus(), get model() { return active; }, turnId: () => 't',
    session: { getContextUsage: () => undefined }, lookupCost: async id => { lookups.push(id); return 0; } });
  const end = (responseId: string, total?: number) => tracker.handle({ type: 'message_end', message: { role: 'assistant', usage: { input: 2, output: 1, cost: { total } }, responseId } });
  end('first'); active = backup; end('second', 0.125);
  assert.deepEqual(ledger.steps('c').map(s => [s.modelId, s.cost]), [[primary.id, 4], [backup.id, 0.125]]);
  assert.equal(ledger.summary('c', primary).context?.contextWindow, 45000);
  active = primary; end('third');
  await new Promise(r => setTimeout(r, 850));
  assert.deepEqual(lookups, ['second']);
  assert.deepEqual(ledger.steps('c').map(s => [s.costSource, s.cost]), [['catalog', 4], ['gateway', 0], ['catalog', 4]]);
  assert.equal(ledger.summary('c').context?.contextWindow, 12000);
  tracker.dispose(); store.db.close();
});

test('a legacy turn with a new review keeps its original totals and seven-day review usage has a cutoff', () => {
  const store = openChatStore(runtimeDir());
  const ledger = usageLedger(store.db);
  const at = new Date().toISOString();
  const cutoff = new Date(Date.parse(at) - 7 * 86400_000);
  const usage = {input: 9, output: 3, cacheRead: 1, cacheWrite: 2, totalTokens: 15, costUSD: 0.5};
  store.db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?)').run('old', 'c', at, JSON.stringify({modelId:'original', usage}));
  ledger.record({...base, conversationId:'c', turnId:'old', stage:'review', at, input:2, output:1, cacheRead:0, cacheWrite:0});
  ledger.record({...base, conversationId:'earlier', turnId:'outside', stage:'review', at:new Date(+cutoff-1).toISOString(), input:100, output:0, cacheRead:0, cacheWrite:0});
  let s = ledger.summary('c');
  assert.deepEqual([s.turns, s.steps, s.input, s.output, s.todayTokens], [1, null, 11, 4, 18]);
  assert.deepEqual(s.byTurn.map(t => [t.turnId,t.steps,t.input,t.output]), [['old',null,11,4]]);
  assert.deepEqual(s.stages?.map(v => [v.stage,v.tokens,v.unpriced]), [['review',3,true],['main',15,false]]);
  assert.equal(ledger.periodTokens(cutoff, 'review'), 3);
  // A resumed legacy turn snapshots the original usage before adding main requests.
  store.db.prepare('UPDATE turns SET json=? WHERE id=?').run(JSON.stringify({legacyMainUsage:usage, usage:{...usage, totalTokens:25}}), 'old');
  ledger.record({...base, conversationId:'c', turnId:'old', stage:'main', at, input:7, output:3, cacheRead:0, cacheWrite:0});
  s = ledger.summary('c');
  assert.deepEqual([s.turns,s.input,s.output,s.todayTokens], [1,18,7,28]);
  store.db.close();
});

test('the rollup includes standalone legacy snapshots and scopes replacement steps to their conversation', () => {
  const store = openChatStore(runtimeDir());
  const ledger = usageLedger(store.db);
  const at = new Date().toISOString();
  const put = store.db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?)');
  const usage = { input: 3, cacheRead: 0, cacheWrite: 0, output: 2, totalTokens: 5, costUSD: 0.25 };
  put.run('legacy', 'owner', at, JSON.stringify({ legacyMainUsage: usage, usage: null }));
  put.run('collision', 'owner', at, JSON.stringify({ usage }));
  ledger.record({ ...base, conversationId: 'other', turnId: 'collision', at, input: 10, cacheRead: 0, cacheWrite: 0, output: 0 });
  const summary = ledger.summary('owner');
  assert.equal(summary.turns, 2);
  assert.equal(summary.input + summary.output, 10);
  assert.equal(summary.todayTokens, 20);
  assert.deepEqual(summary.costs, [{ amount: 0.5, currency: 'USD', estimated: false }]);
  store.db.close();
});

test('reported response IDs survive reload and a replay leaves the step count and bill unchanged', () => {
  const runtime = runtimeDir();
  let store = openChatStore(runtime);
  const input = { ...base, conversationId:'c', turnId:'t', stage:'child' as const, responseId:'answer', input:40, cacheRead:0, cacheWrite:0, output:10, cost:0.02, currency:'USD', costSource:'provider' as const };
  const first = usageLedger(store.db).record(input);
  store.db.close(); store = openChatStore(runtime);
  const ledger = usageLedger(store.db);
  assert.equal(ledger.record(input).id, first.id);
  assert.equal(ledger.hasResponse('t', base.modelId, 'child', 'answer'), true);
  assert.deepEqual(ledger.summary('c').stages, [{stage:'child',tokens:50,costs:[{currency:'USD',amount:0.02,estimated:false}],unpriced:false}]);
  store.db.close();
});

test('token budget and corrections-only settings default off and persist across reloads', () => {
  const runtime = runtimeDir();
  const settings = loadSettings(runtime, createEventBus());
  assert.equal(settings.get().engine.turnBudgetTokens, 0);
  assert.equal(settings.get().learning.correctionsOnly, false);
  settings.update({engine:{turnBudgetTokens:2345}, learning:{correctionsOnly:true}});
  const restored = loadSettings(runtime, createEventBus()).get();
  assert.equal(restored.engine.turnBudgetTokens, 2345);
  assert.equal(restored.learning.correctionsOnly, true);
});

test('old step tables migrate existing requests to main before recording child usage', () => {
  const runtime = runtimeDir();
  let store = openChatStore(runtime);
  usageLedger(store.db).record({...base, conversationId:'c', turnId:'t', input:3, output:2, cacheRead:1, cacheWrite:0});
  store.db.exec('DROP INDEX usage_step_response; ALTER TABLE usage_steps DROP COLUMN response_id; ALTER TABLE usage_steps DROP COLUMN stage');
  store.db.close();
  store = openChatStore(runtime);
  try {
    const ledger = usageLedger(store.db);
    ledger.record({...base, conversationId:'c', turnId:'t', stage:'child', input:10, output:8, cacheRead:2, cacheWrite:0});
    assert.deepEqual(ledger.steps('c').map(s => [s.step, s.stage]), [[1,'main'],[2,'child']]);
    assert.deepEqual(ledger.summary('c').stages?.map(s => [s.stage,s.tokens]), [['main',6],['child',20]]);
  } finally {store.db.close();}
});

test('request details expose measured zero and keep absent reasoning unknown',()=>{
  const store=openChatStore(runtimeDir());
  try{
    const ledger=usageLedger(store.db);
    const step={...base,conversationId:'c',input:10,output:7,cacheRead:0,cacheWrite:0};
    ledger.record({...step,turnId:'t1',reasoningTokens:0});
    ledger.record({...step,turnId:'t2',tokensReported:false});
    const [first]=ledger.steps('c','t1');
    assert.equal(first.reasoningTokens,0);
    assert.equal(first.cacheReported,false);
    assert.equal(ledger.steps('c','t2')[0].reasoningTokens,undefined);
    assert.equal(ledger.steps('c','t2')[0].tokensReported,false);
    assert.equal(ledger.steps('other','t1').length,0);
  }finally{store.db.close();}
});

test('alternate wire envelopes preserve genuine usage counters and reject inconsistent numbers',()=>{
  assert.equal(providerReasoningTokens({message:{usage:{thinking_tokens:19}}}),19);
  assert.equal(providerReasoningTokens({usage:{completion_tokens_details:{thinking_tokens:0}}}),0);
  assert.equal(providerReasoningTokens({usage:{thinking_tokens:2.5}}),undefined);
  assert.equal(providerReasoningTokens({usage:{thinking:'private text'}}),undefined);
  assert.deepEqual(providerCacheUsage('openai-responses',{usage:{input_tokens:16,input_tokens_details:{cached_tokens:4}}}),{cacheRead:4,billedInput:16});
  assert.deepEqual(providerCacheUsage('openai-completions',{usage:{prompt_cache_hit_tokens:5,prompt_cache_miss_tokens:8}}),{cacheRead:5,billedInput:13});
  assert.equal(providerCacheUsage('openai-completions',{usage:{prompt_cache_hit_tokens:5,prompt_cache_miss_tokens:-1}}),undefined);
});
test('messages stream final usage and Pi counters reconcile with the request view', () => {
  const usage = { input_tokens: 8717, cache_read_input_tokens: 2432, cache_creation_input_tokens: 0,
    output_tokens: 6818, output_tokens_details: { thinking_tokens: 6514 } };
  const event = { type: 'message_delta', usage };
  const counts = providerCacheUsage('anthropic-messages', event);
  assert.deepEqual(counts, { cacheRead: 2432, billedInput: 11149 });
  assert.equal(providerReasoningTokens(event), 6514);
  assert.equal(providerReasoningTokens({ usage: { reasoning: 4994 } }), 4994);
  assert.equal(providerReasoningTokens({ usage: { reasoning: 0 } }), 0);
  assert.equal(providerReasoningTokens({ usage: { reasoning: -1 } }), undefined);
  assert.equal(providerCacheUsage('anthropic-messages', { usage: { input_tokens: 8717 } }), undefined);
  assert.equal(providerCacheUsage('anthropic-messages', { usage: { ...usage, input_tokens: -1 } }), undefined);
  assert.deepEqual(providerCacheUsage('anthropic-messages', { message: { usage: { ...usage, cache_read_input_tokens: 0 } } }),
    { cacheRead: 0, billedInput: 8717 });

  const store = openChatStore(runtimeDir());
  try {
    const ledger = usageLedger(store.db);
    const tracker = usageTracker({
      ledger, bus: createEventBus(), conversationId: 'c', turnId: () => 'turn', model: model(),
      session: { getContextUsage: () => undefined }, lookupCost: null,
      providerCache: () => counts && { ...counts, domain: null },
    });
    tracker.handle({ type: 'message_end', message: { role: 'assistant',
      usage: { input: 8717, cacheRead: 2432, cacheWrite: 0, output: 6818, reasoning: 6514 } } });
    tracker.dispose();
    const [step] = ledger.steps('c');
    assert.equal(step.cacheReported, true);
    assert.equal(step.reasoningTokens, 6514);
    assert.equal(step.output, 6818);
  } finally { store.db.close(); }
});
