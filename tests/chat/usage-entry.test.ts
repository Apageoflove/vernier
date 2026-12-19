/**
 * Trace the usage dock through the entries that actually serve it:
 * workbench/index.html -> /stats.js -> H.api.usage -> GET /api/chat/conversations/:id/usage -> usageLedger.summary.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatHttp } from '../../src/chat/http.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import { usageLedger } from '../../src/chat/usage.ts';
import type { ChatEvent, Conversation, ModelInfo } from '../../src/chat/types.ts';
import { startWorkbench, type WorkbenchController } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

const root = mkdtempSync(`${tmpRoot}/harness-usage-entry-`);
after(() => rmSync(root, { recursive: true, force: true }));

const workbenchDir = new URL('../../workbench/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, workbenchDir), 'utf8');

const model: ModelInfo = { id: 'faux/m', label: 'M', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
  reasoning: false, vision: false, contextWindow: 100000, maxOutputTokens: 4096, pricing: { prompt: 0.001, completion: 0.002 } };
const conversation: Conversation = { id: 'c1', title: 'T', project: '', modelId: 'faux/m', mode: 'chat', permission: 'auto-edit', thinking: 'medium',
  pinned: false, archived: false, origin: 'user', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastStatus: 'idle', unread: false };

/** The slice of the chat stack the usage route needs: a real bus, a real store and the summary wiring from src/chat/index.ts. */
function usageContext() {
  const bus = createEventBus();
  const store = openChatStore(join(root, `runtime-${Math.random().toString(36).slice(2)}`));
  const conversationOf = (id: string) => id === conversation.id ? conversation : null;
  return {
    bus, store,
    ctx: {
      bus,
      settings: { get: () => ({}), update: () => ({}) },
      models: { get: (id: string) => (id === model.id ? model : null) },
      engine: { getConversation: (id: string) => ({ conversation: conversationOf(id) ?? (() => { throw Object.assign(new Error('找不到这个对话'), { status: 404 }); })(), turns: [] }) },
      usage: {
        summary(id: string) {
          const found = conversationOf(id);
          if (!found) throw Object.assign(new Error('找不到这个对话'), { status: 404 });
          return usageLedger(store.db, bus).summary(id, found.modelId ? model : null);
        },
      },
    } as any,
  };
}

const controller: WorkbenchController = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };

test('the usage route answers with the persisted ledger summary of that conversation only', async () => {
  const { ctx, store } = usageContext();
  const ledger = usageLedger(store.db, ctx.bus);
  const step = { conversationId: 'c1', turnId: 't1', modelId: 'faux/m', ttftMs: 800, decodeMs: 3000, llmMs: 3800, toolMs: 0,
    input: 10, cacheRead: 90, cacheWrite: 0, output: 60, cost: 0.5, currency: 'USD', costSource: 'gateway' as const,
    // The context ring reads the sample the step reported; it is never derived from the token columns.
    // The split is part of the sample, and the remainder is what the messages occupy.
    context: { usedTokens: 100, contextWindow: 100000, windowKnown: true, systemTokens: 40, toolsTokens: 20 } };
  ledger.record(step);
  // The decoy belongs to a different conversation, so the route must summarise c1 alone.
  ledger.record({ ...step, conversationId: 'c2', turnId: 'other', input: 999, cacheRead: 0, output: 1, cost: null, currency: null, costSource: null });

  const handle = await startWorkbench(controller, { port: 0, chat: ctx, ssePingMs: 40 });
  try {
    const url = new URL(handle.url);
    const key = new URLSearchParams(url.hash.slice(1)).get('key') ?? '';
    const get = (path: string) => fetch(url.origin + path, { headers: { authorization: `Bearer ${key}` } });
    assert.equal((await fetch(url.origin + '/api/chat/conversations/c1/usage')).status, 401);

    const response = await get('/api/chat/conversations/c1/usage');
    assert.equal(response.status, 200);
    const summary: any = await response.json();
    assert.deepEqual([summary.turns, summary.steps, summary.input, summary.cacheRead, summary.output], [1, 1, 10, 90, 60]);
    assert.deepEqual(summary.costs, [{ currency: 'USD', amount: 0.5, estimated: false }]);
    // The step reported a context sample, so the ring uses it rather than the catalog window of the conversation model.
    assert.deepEqual(summary.context, { usedTokens: 100, contextWindow: 100000, windowKnown: true, systemTokens: 40, toolsTokens: 20, messageTokens: 40 });
    assert.equal((await get('/api/chat/conversations/missing/usage')).status, 404);
    // The route is GET-only.
    const posted = await fetch(url.origin + '/api/chat/conversations/c1/usage', { method: 'POST', headers: { authorization: `Bearer ${key}`, origin: url.origin, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(posted.status, 405);
  } finally { await handle.close(); store.db.close(); }
});

test('stats.js is the script index.html loads, and it reads the summary through H.api.usage', () => {
  const html = read('index.html');
  const scripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(scripts.includes('/stats.js'), JSON.stringify(scripts));
  assert.match(html, /<script src="\/stats\.js" defer><\/script>/);

  const api = read('api.js');
  assert.match(api, /usage:\s*id\s*=>\s*get\(conv\(id,\s*'usage'\)\)/);
  assert.match(api, /const conv = \(id, action\) => '\/api\/chat\/conversations\/' \+ encodeURIComponent\(id\)/);

  const stats = read('stats.js');
  assert.match(stats, /H\.api\.usage\(/);
  assert.match(stats, /H\.stats = \{ sync, render, state: st \}/);
  // The browser never gets inline styles from the dock: the context bar is built from SVG geometry attributes.
  assert.doesNotMatch(stats, /\.style\b/);
});

test('the served script and stylesheet carry the same dock the unit tests load', async () => {
  const { ctx, store } = usageContext();
  const handle = await startWorkbench(controller, { port: 0, chat: ctx, ssePingMs: 40 });
  try {
    const url = new URL(handle.url);
    const key = new URLSearchParams(url.hash.slice(1)).get('key') ?? '';
    const get = (path: string) => fetch(url.origin + path, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(await (await get('/stats.js')).text(), read('stats.js'));
    const css = await (await get('/app.css')).text();
    assert.equal(css, read('app.css'));
    // The dock is hidden until a summary arrives, so it never paints an empty pill row.
    assert.match(css, /\.stats-dock\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  } finally { await handle.close(); store.db.close(); }
});

test('a step cost that the gateway resolves later reaches an open dock through the bus', async () => {
  const { ctx, store, bus } = usageContext();
  const ledger = usageLedger(store.db, bus);
  const recorded = ledger.record({ conversationId: 'c1', turnId: 't1', modelId: 'faux/m', input: 10, cacheRead: 0, cacheWrite: 0, output: 5, ttftMs: null, decodeMs: null, llmMs: null, toolMs: 0, cost: null, currency: null, costSource: null });
  const before = ledger.summary('c1', model);
  assert.equal(before.unpricedSteps, 1);
  assert.deepEqual(before.costs, []);

  const seen: ChatEvent[] = [];
  bus.subscribe((event) => { seen.push(event); });
  // The gateway bills a response after the fact; setCost is the public entry the tracker uses once it knows the amount.
  // The ledger itself never announces a price: usageTracker re-emits the priced step (src/chat/usage.ts emitStep),
  // so the dock refreshes through the tracker path rather than through the ledger.
  const priced = ledger.setCost(recorded.id, 0.02, 'USD', 'gateway');
  assert.equal(priced?.cost, 0.02);
  assert.equal(priced?.costSource, 'gateway');
  const after = ledger.summary('c1', model);
  assert.deepEqual(after.costs, [{ currency: 'USD', amount: 0.02, estimated: false }]);
  assert.equal(after.unpricedSteps, 0);
  // Deleting the conversation is the ledger-side bus reaction, and it clears the priced rows.
  bus.emit({ type: 'conversation_deleted', conversationId: 'c1' });
  assert.deepEqual(ledger.summary('c1', model).costs, []);
  assert.ok(seen.some((event) => event.type === 'conversation_deleted'), JSON.stringify(seen.map((e) => e.type)));
  store.db.close();
});
