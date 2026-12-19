import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';
import { test } from 'node:test';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import { usageLedger } from '../../src/chat/usage.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import { readWhy } from '../../src/chat/read-why.ts';

const start = '2026-12-04T00:00:00.000Z';
const end = '2026-12-04T00:00:01.250Z';
const secret = 'private-transcript-sentinel';
const modelId = 'auto/deepseek-v4.1-flash';
const fixture = (t: import('node:test').TestContext) => {
  const runtime = mkdtempSync(join(tmpRoot, 'why-fixture-'));
  t.after(() => rmSync(runtime, { recursive: true }));
  const store = openChatStore(runtime);
  return { runtime, store };
};
const conversation = (origin = 'user'): Conversation => ({ id: randomUUID(), title: secret, project: secret, origin, modelId,
  mode: 'chat', permission: 'ask', thinking: 'off', pinned: false, archived: false,
  createdAt: start, updatedAt: end, lastStatus: 'idle', unread: false });
const makeTurn = (conversationId: string, options: Partial<Turn> = {}): Turn => ({ id: randomUUID(), conversationId, userText: secret,
  modelId, attachments: [], blocks: [{ kind: 'text', id: randomUUID(), text: secret }], usage: null,
  startedAt: start, endedAt: end, status: 'done', undone: false, ...options });
const aggregate = { input: 8, cacheRead: 2, cacheWrite: 1, output: 4, totalTokens: 15, costUSD: 0,
  contextTokens: null, contextWindow: null };

const stepInput = { modelId, at: end, input: 8, cacheRead: 2, cacheWrite: 1, output: 4, cost: null, currency: null,
  costSource: null, ttftMs: 40, decodeMs: 20, llmMs: 100, toolMs: 7 };

test('uses the durable journal and exact turn usage, bounds detail and omits private material', t => {
  const { runtime, store } = fixture(t);
  const owner = conversation(`cron:${secret}`), other = conversation();
  store.saveConversation(owner); store.saveConversation(other);
  const turn = makeTurn(owner.id, { usage: aggregate });
  store.saveTurn(turn);
  const bus = createEventBus({ runtime, origin: id => store.getConversation(id)?.origin });
  const emitRoute = (conversationId: string, turnId: string | null, actualModel: string, visibility: 'session' | 'private' = 'session') =>
    bus.emit({ type: 'model_routed', conversationId, visibility, payload: { turnId, actualModel, tier: 'legacy', reason: 'magpie', trigger: 'turn' } });
  emitRoute(owner.id, turn.id, modelId);
  bus.emit({ type:'model_routed',conversationId:owner.id,payload:{turnId:turn.id,actualModel:modelId,selectedModel:modelId,
    tier:'thinking',reason:secret,trigger:'wire-main'} });
  emitRoute(owner.id, null, secret);
  emitRoute(other.id, turn.id, secret);
  emitRoute(owner.id, turn.id, secret, 'private');
  emitRoute(owner.id, turn.id, 'sk-live-AAAAAAAAAAAAAAAAAAAAAAAA');
  const runId = randomUUID();
  bus.emit({ type: 'supervisor_run', conversationId: owner.id, payload: { turnId: turn.id, runId, parentRunId: null,
    rootRunId: randomUUID(), requestId: secret, sessionId: secret, status: 'running', tier: 'T1', operation: 'dispatch' } });
  bus.emit({ type: 'injection', conversationId: owner.id,
    payload: { turnId: turn.id, source: 'rules', entry: 'AGENTS.md', tokens: 8 } });
  for (let i = 0; i < 13; i++) bus.emit({ type: 'injection', conversationId: owner.id,
    payload: { turnId: turn.id, source: 'memory', entry: i === 12 ? secret : 'pinned', tokens: i, entries: 1 } });
  bus.emit({ type: 'turn', turn });
  const events = bus.replay(owner.id);
  appendFileSync(join(runtime, 'chat-events.jsonl'), '{"unterminated-tail"');
  const usage = usageLedger(store.db);
  for (let i = 0; i < 14; i++) usage.record({ ...stepInput, conversationId: owner.id, turnId: turn.id, stage: i ? 'child' : 'main' });
  usage.record({ ...stepInput, conversationId: other.id, turnId: turn.id, input: 999 });
  usage.record({ ...stepInput, conversationId: owner.id, turnId: randomUUID(), input: 999 });
  const priced = usage.steps(owner.id).filter(s => s.turnId === turn.id).at(-1)!;
  usage.setCost(priced.id, 0, 'USD', 'gateway');
  const first = usage.steps(owner.id).find(s => s.turnId === turn.id)!;
  usage.setCost(first.id, 0.5, 'USD', 'catalog');
  const [, exact, negative, invalidCurrency] = usage.steps(owner.id);
  usage.setCost(exact.id, 0.000002, 'EUR', 'provider');
  usage.setCost(negative.id, -1, 'USD', 'provider');
  usage.setCost(invalidCurrency.id, 1, 'unknown', 'provider');
  const metered = usage.summary(owner.id).byTurn.find(entry => entry.turnId === turn.id)!;
  store.db.close();

  const value = readWhy(runtime, turn.id, owner.id)!;
  assert.equal(readWhy(runtime, turn.id, other.id), null);
  assert.equal(readWhy(runtime, randomUUID()), null);
  assert.equal(value.launch.sessionOrigin, 'cron');
  assert.equal(value.launch.trigger, null);
  assert.equal(value.launch.ruleVersion, null);
  assert.deepEqual(value.routes.items.map(r => r.modelId), [modelId, modelId, null]);
  assert.equal(value.routes.items[1].selectedModel,modelId);
  assert.equal(value.routes.items[1].triggerCode,'wire-main');
  assert.equal(value.routes.items[1].reason,null);
  assert.equal(value.routes.items[0].reason, null);
  assert.equal(value.routes.items[0].catalogSource, 'magpie');
  assert.equal(value.dispatches.items[0].runId, runId);
  assert.equal(value.injections.items.length, 12);
  assert.equal(value.injections.omitted, 2);
  assert.equal(value.projectRules?.entry, 'AGENTS.md');
  assert.equal(value.projectRules?.ruleVersion, null);
  assert.equal(value.injections.items.at(-1)?.entry, null);
  assert.equal(value.injections.items[0].bytes, null);
  assert.equal(value.usage.steps.omitted, 2);
  assert.equal(value.usage.totals?.totalTokens, 14 * 15);
  assert.equal(value.usage.totals?.llmMs, 1400);
  assert.equal(value.usage.totals?.toolMs, 98);
  assert.deepEqual(value.usage.totals?.costs, [{ currency: 'EUR', amount: 0.000002, estimated: false }, { currency: 'USD', amount: 0.5, estimated: true }]);
  assert.deepEqual(metered.costs.toSorted((a, b) => a.currency.localeCompare(b.currency)), value.usage.totals?.costs);
  assert.equal(value.usage.totals?.unpricedSteps, 11);
  assert.equal(metered.unpricedSteps, 11);
  assert.deepEqual(value.usage.steps.items.at(-1)?.cost, { amount: 0, currency: 'USD', source: 'gateway' });
  assert.equal(value.result.elapsedMs, 1250);
  assert.equal(value.result.provenance.journal?.eventId, events.at(-1)?.event_id);
  assert.doesNotMatch(JSON.stringify(value), /private-transcript-sentinel|sk-live-|unterminated-tail/);
});

test('old databases return explicit unavailable fields without migration', t => {
  const { runtime, store } = fixture(t);
  const owner = conversation(); store.saveConversation(owner);
  const legacy = makeTurn(owner.id, { usage: aggregate });
  const hidden = makeTurn(owner.id, { hidden: true });
  const running = makeTurn(owner.id, { status: 'running', endedAt: null });
  for (const turn of [legacy, hidden, running]) store.saveTurn(turn);
  store.db.close();
  const database = join(runtime, 'chat', 'chat.sqlite');
  const before = readFileSync(database);
  const value = readWhy(runtime, legacy.id)!;
  assert.equal(value.result.provenance.journal, null);
  assert.equal(value.dispatches.availability, 'unavailable');
  assert.equal(value.usage.steps.availability, 'unavailable');
  assert.equal(value.usage.totals?.totalTokens, 15);
  assert.equal(value.usage.totals?.llmMs, null);
  assert.equal(value.usage.totals?.unpricedLegacyTurns, 1);
  assert.equal(readWhy(runtime, hidden.id), null);
  assert.equal(readWhy(runtime, running.id)?.result.elapsedMs, null);
  assert.equal(readWhy(runtime, running.id)?.usage.totals, null);
  assert.deepEqual(readFileSync(database), before);
});

test('keeps legacy and child usage while accepting scoped M5 launch metadata', t => {
  const { runtime, store } = fixture(t);
  const owner = conversation('automation:fixture'); store.saveConversation(owner);
  const turn = makeTurn(owner.id, { usage: aggregate, legacyMainUsage: { ...aggregate, costUSD: 1 } });
  store.saveTurn(turn);
  const bus = createEventBus({ runtime });
  bus.emit({ type: 'turn', turn });
  const [event] = bus.replay(owner.id);
  const usage = usageLedger(store.db);
  usage.record({ ...stepInput, conversationId: owner.id, turnId: turn.id, stage: 'child', cost: 2, currency: 'EUR', costSource: 'provider' });
  store.db.close();
  const launch = { conversationId: owner.id, turnId: turn.id, runId: randomUUID(), triggerKind: 'automation' as const, ruleVersion: 3, event };
  const value = readWhy(runtime, turn.id, owner.id, launch)!;
  assert.deepEqual(value.launch, { sessionOrigin: 'automation', runId: launch.runId, trigger: 'automation', ruleVersion: 3,
    event: { eventId: event.event_id, seq: event.seq, at: event.ts } });
  assert.equal(value.usage.totals?.totalTokens, 30);
  assert.equal(value.usage.totals?.toolMs, null);
  assert.deepEqual(value.usage.totals?.costs.map(c => c.currency), ['EUR', 'USD']);
  assert.equal(readWhy(runtime, turn.id, owner.id, { ...launch, turnId: randomUUID() })?.launch.trigger, null);
  assert.equal(readWhy(runtime, turn.id, owner.id, { ...launch, ruleVersion: secret })?.launch.ruleVersion, null);
  assert.equal(readWhy(runtime, turn.id, owner.id, { ...launch, event: { ...event, visibility: 'private' } })?.launch.event, null);
  assert.equal(readWhy(runtime, turn.id, owner.id, { ...launch, event: { ...event, event_id: randomUUID() } })?.launch.event, null);
});
