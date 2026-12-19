import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog } from '../../src/chat/types.ts';
import { usageLedger } from '../../src/chat/usage.ts';
import { listenLoopback } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('compaction attribution follows row insertion order and preserves unknowns and distinct pairs', t => {
  const runtime = mkdtempSync(join(tmpRoot, 'cache-receipts-'));
  const store = openChatStore(runtime);
  t.after(() => { store.db.close(); rmSync(runtime, { recursive: true, force: true }); });
  const bus = createEventBus({ runtime });
  const ledger = usageLedger(store.db, bus);
  const c = 'conversation';
  let responseNo = 0;
  const sample = (cacheRead: number, { responseModel = 'provider/model', domain = 'cache-domain',
    billedInput = 100, stage = 'main', reported = true }: {
    responseModel?: string; domain?: string | null; billedInput?: number; stage?: 'main' | 'child'; reported?: boolean;
  } = {}) => ledger.record({ conversationId: c, turnId: 'turn', modelId: 'requested', stage,
    at: '2026-12-04T00:00:00.000Z', responseId: `response-${++responseNo}`, responseModel,
    input: billedInput - cacheRead, cacheRead, cacheWrite: 0, output: 2, ttftMs: null, decodeMs: null,
    llmMs: null, toolMs: 0, cost: null, currency: null, costSource: null,
    providerCache: reported ? { cacheRead, billedInput, domain } : undefined });
  const boundary = (compactionId: string, before?: string, status: 'success' | 'failed' = 'success') => {
    bus.emit({ type: 'compaction_end', conversationId: c, payload: { compactionId, status, beforeTokens: 100, afterTokens: 70,
      ...(before ? { cacheBeforeStepId: before, cacheBoundaryStepId: before } : {}) } });
  };

  boundary('legacy');
  const warm = sample(80);
  boundary('failed', warm.id, 'failed');
  boundary('first-drop', warm.id);
  sample(100, { stage: 'child' });
  const cold = sample(0);
  boundary('first-drop', warm.id);
  const warmAgain = sample(90);
  boundary('second-drop', warmAgain.id);
  const reduced = sample(50);
  boundary('moved-model', reduced.id);
  const differentModel = sample(10, { responseModel: 'other-model' });
  boundary('moved-domain', differentModel.id);
  const differentDomain = sample(25, { responseModel: 'other-model', domain: 'other-domain' });
  boundary('missing-counter', differentDomain.id);
  sample(0, { reported: false });
  const hot = sample(100);
  boundary('shorter-and-cached', hot.id);
  const short = sample(20, { billedInput: 20 });
  boundary('back-to-back-a', short.id);
  boundary('back-to-back-b', short.id);
  const afterBoth = sample(0);
  boundary('pending', afterBoth.id);

  const stats = ledger.summary(c).prefixCache!;
  assert.equal(stats.observedSteps, 9);
  assert.equal(stats.hitRate, 375 / 820);
  assert.equal(stats.observedDrops, 2);
  assert.equal(stats.unknownCompactions, 7);
  assert.deepEqual(stats.compactions.map(r => [r.compactionId, r.outcome]), [
    ['legacy', 'unknown'], ['first-drop', 'observed-drop'], ['second-drop', 'observed-drop'],
    ['moved-model', 'unknown'], ['moved-domain', 'unknown'], ['missing-counter', 'unknown'],
    ['shorter-and-cached', 'no-observed-drop'], ['back-to-back-a', 'unknown'],
    ['back-to-back-b', 'unknown'], ['pending', 'unknown'],
  ]);
  assert.equal(stats.compactions[1].after?.stepId, cold.id);
  assert.equal(stats.compactions[5].after, null);
  assert.equal(stats.compactions[8].after?.stepId, afterBoth.id);
  assert.equal(stats.compactions[9].after, null);
  ledger.recoverCacheBoundaries(c);
  assert.deepEqual(ledger.summary(c).prefixCache, stats);
  store.db.prepare('INSERT INTO conversations (id, updated_at, json) VALUES (?, ?, ?)')
    .run(c, warm.at, JSON.stringify({ compaction: { successes: 11 } }));
  assert.equal(ledger.summary(c).prefixCache?.unknownCompactions, 8);
});

test('loopback provider counters survive manual compaction and replay from JSONL', async t => {
  const area = mkdtempSync(join(tmpRoot, 'cache-receipts-engine-'));
  const runtime = join(area, 'runtime');
  const project = join(area, 'project');
  mkdirSync(runtime);
  mkdirSync(project);
  const keys: Array<string | undefined> = [];
  const reportedReads = [undefined, 80, 1, 0];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const index = keys.length;
    keys.push(body.prompt_cache_key);
    const cached = reportedReads[index];
    const base = { id: `cached-response-${index}`, object: 'chat.completion.chunk', model: 'provider/model' };
    const data = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(data({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'The retained task context and constraints.' }, finish_reason: 'stop' }] }) +
      data({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110,
        ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }) } }) + 'data: [DONE]\n\n');
  });
  await listenLoopback(server);
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let store = openChatStore(runtime);
  let bus = createEventBus({ runtime });
  const catalog = createModelCatalog({ runtime, bus, fetcher: async () => assert.fail('unexpected catalog fetch') });
  let engine: ReturnType<typeof createChatEngine> | undefined;
  t.after(async () => {
    await engine?.close();
    store.db.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(area, { recursive: true, force: true });
  });
  await catalog.saveProvider({ id: 'loopback', name: 'Loopback', template: 'custom', api: 'openai-completions',
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: '', headers: {}, enabled: true, models: [{ id: 'requested', contextWindow: 200000 }] });
  const modelId = 'custom:loopback/requested';
  const models: ModelCatalog = { ...catalog, async register(runtime, id) {
    const model = await catalog.register(runtime, id) as { compat?: Record<string, unknown> };
    model.compat = { ...model.compat, promptCacheKeyMode: 'enabled' };
    return model;
  } };
  const settings = defaultSettings();
  settings.compaction.enabled = false;
  const open = () => createChatEngine({ runtime, store, bus, models, settings: () => settings });
  engine = open();
  const { id } = engine.createConversation({ project, modelId });
  assert.equal((await engine.runToCompletion(id, { text: 'Retain this task.' })).turn.status, 'done');
  assert.equal((await engine.runToCompletion(id, { text: 'abcdefgh '.repeat(12000) })).turn.status, 'done');
  await engine.compact(id);
  const pending = usageLedger(store.db).summary(id).prefixCache!;
  assert.equal(pending.compactions[0].outcome, 'unknown');
  assert.equal(pending.compactions[0].before?.cacheRead, 80);
  assert.equal(pending.compactions[0].after, null);
  assert.equal((await engine.runToCompletion(id, { text: 'Continue.' })).turn.status, 'done');
  assert.ok(keys[0]);
  assert.deepEqual(keys, [keys[0], keys[0], undefined, keys[0]]);
  const stats = usageLedger(store.db).summary(id).prefixCache!;
  assert.equal(stats.compactions[0].outcome, 'observed-drop');
  assert.equal(stats.hitRate, 0.4);
  assert.equal(stats.observedSteps, 2);
  const end = bus.replay(id).find(e => e.type === 'compaction_end');
  assert.equal(end?.payload.compactionId, stats.compactions[0].compactionId);
  assert.equal(end?.payload.cacheBeforeStepId, stats.compactions[0].before?.stepId);
  assert.equal(end?.payload.cacheBoundaryStepId, stats.compactions[0].before?.stepId);
  await engine.close();
  engine = undefined;
  // Emulate a committed journal boundary whose SQLite projection did not survive.
  store.db.exec('DELETE FROM compaction_cache_receipts');
  store.db.close();
  store = openChatStore(runtime);
  bus = createEventBus({ runtime });
  engine = open();
  assert.deepEqual(usageLedger(store.db).summary(id).prefixCache, stats);
  assert.equal(keys.length, 4);
});
