/** Check the production main-stream receipts using a loopback-only scripted provider. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import { readWhy } from '../../src/chat/read-why.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { defaultFeatureFlags, type StepUsage, type Turn } from '../../src/chat/types.ts';
import { usageLedger, wirePrefixTracker } from '../../src/chat/usage.ts';
import { listenLoopback } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Measure the actual serialized request independently of the engine's prefix observer. */
async function fixture(t: TestContext, readFirst = false) {
  const area = mkdtempSync(join(tmpRoot, 'wire-receipt-'));
  const runtime = join(area, 'runtime'), project = join(area, 'project');
  mkdirSync(runtime);
  mkdirSync(project);
  if (readFirst) writeFileSync(join(project, 'example.txt'), 'local evidence', { flag: 'wx' });
  const sizes: Array<{ toolBytes: number; systemBytes: number; messageBytes: number }> = [];
  const prefixSizes: number[] = [];
  let messageCount = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const offset = body.messages.findIndex((row: { role: string }) => !['system', 'developer'].includes(row.role));
    const bytes = (field: unknown) => Buffer.byteLength(JSON.stringify(field));
    prefixSizes.push(bytes(body.messages.slice(offset, offset + messageCount)));
    messageCount = body.messages.length - offset;
    sizes.push({ toolBytes: bytes(body.tools ?? null), systemBytes: bytes(body.messages.slice(0, offset)),
      messageBytes: bytes(body.messages.slice(offset)) });
    const cached = [undefined, 17, 0][sizes.length - 1];
    const base = { id: 'response-' + sizes.length, object: 'chat.completion.chunk', model: 'fixture/offline' };
    const frame = (value: object) => 'data: ' + JSON.stringify({ ...base, ...value }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const tool = readFirst && sizes.length <= 2;
    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'read_example_' + sizes.length, type: 'function',
      function: { name: 'read', arguments: '{"path":"example.txt"}' } }] } : { role: 'assistant', content: '收到' };
    res.end(frame({ choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] }) +
      frame({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110,
        ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }) } }) + 'data: [DONE]\n\n');
  });
  await listenLoopback(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let store = openChatStore(runtime);
  const bus = createEventBus({ runtime });
  const models = createModelCatalog({ runtime, bus, fetcher: async () => assert.fail('unexpected catalog fetch') });
  await models.saveProvider({ id: 'wirelocal', name: 'Local', template: 'custom', api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1', apiKey: '', headers: {}, enabled: true,
    models: [{ id: 'requested', contextWindow: 200000 }] });
  const settings = { ...defaultSettings(), features: { ...defaultFeatureFlags(), promptCacheLayers: true } };
  settings.compaction.enabled = false;
  const open = () => createChatEngine({ runtime, store, bus, models, settings: () => settings });
  let engine = open();
  t.after(async () => {
    await engine.close();
    store.db.close();
  });
  const create = () => engine.createConversation({ project, modelId: 'custom:wirelocal/requested' }).id;
  return {
    runtime, sizes, prefixSizes, settings, create, get store() { return store; },
    async send(id: string, access: 'edit' | 'read' = 'edit') {
      const { turn } = await engine.runToCompletion(id, { text: '测量 private-prompt', access });
      assert.equal(turn.status, 'done');
      return turn;
    },
    async reopen() {
      await engine.close();
      store.db.close();
      store = openChatStore(runtime);
      engine = open();
    },
  };
}

test('main payload bytes follow committed steps, rewritten message prefixes and tool changes without crossing live sessions', async t => {
  const f = await fixture(t, true);
  const id = f.create();
  const turns = [await f.send(id), await f.send(id, 'read'), await f.send(f.create())];
  assert.equal(f.sizes.length, 5);
  assert.notEqual(f.prefixSizes[1], f.sizes[0].messageBytes);
  assert.notEqual(f.prefixSizes[2], f.sizes[1].messageBytes);
  let i = 0;
  for (const turn of turns) {
    const steps = f.store.db.prepare("SELECT id FROM usage_steps WHERE turn_id=? AND stage='main' ORDER BY step").all(turn.id);
    assert.equal(steps.length, turn === turns[0] ? 3 : 1);
    assert.deepEqual(turn.wirePrefixes, steps.map(step => {
      const cause = ['first_request', 'prefix_messages_changed', 'prefix_messages_changed', 'tools_changed', 'first_request'][i];
      return { stepId: step.id, cause, ...f.sizes[i++] };
    }));
  }
  await f.reopen();
  assert.deepEqual(f.store.getTurn(turns[0].id)?.wirePrefixes, turns[0].wirePrefixes);
  assert.equal((await f.send(id)).wirePrefixes?.[0].cause, 'first_request');
  f.settings.features.promptCacheLayers = false;
  assert.equal((await f.send(id)).wirePrefixes, undefined);
  f.settings.features.promptCacheLayers = true;
  assert.equal((await f.send(id)).wirePrefixes?.[0].cause, 'first_request');
});

test('only one successful, matched message advances the prefix, with bounded scalar receipts', () => {
  const turn: Turn = { id: randomUUID(), conversationId: randomUUID(), modelId: 'private-model',
    status: 'running', userText: '', attachments: [], blocks: [], usage: null, startedAt: '', endedAt: null, undone: false };
  let active: Turn | undefined = turn;
  const tracker = wirePrefixTracker(() => active);
  const step = (): StepUsage => ({ id: randomUUID(), conversationId: turn.conversationId, turnId: turn.id, stage: 'main',
    modelId: turn.modelId!, step: 1, at: '', input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
    ttftMs: null, decodeMs: null, llmMs: null, toolMs: 0, cost: null, currency: null, costSource: null });
  const first = { messages: [{ role: 'user', content: 'private-prompt' }], prompt_cache_key: 'private-key' };
  const append = { ...first, messages: [...first.messages, { role: 'assistant', content: '追加' }] };
  const start = (body: unknown) => {
    const request = tracker.begin()!;
    request.payload('openai-completions', body);
    return request;
  };
  const commit = (request: ReturnType<typeof start>, row = step()) => {
    const message = {};
    request.complete(message);
    tracker.recorded({}, row);
    tracker.recorded(message, row);
    tracker.recorded(message, row);
    return row.id;
  };
  start({ messages: [] }); // Failed call, no successful message.
  const retry = start(first);
  retry.payload('openai-completions', append);
  commit(retry);
  commit(start({ messages: [1n] }));
  commit(start(first), { ...step(), stage: 'review' });
  commit(start(first), { ...step(), stage: 'child' });
  commit(start(first), { ...step(), conversationId: randomUUID() });
  commit(start(first), { ...step(), modelId: 'other' });
  const detached = start(first);
  active = undefined;
  commit(detached);
  assert.equal(tracker.begin(), undefined);
  active = turn;
  const late = start({ messages: [] }), next = start(first);
  commit(late);
  commit(next);
  commit(start(append));
  turn.modelId = 'private-relay';
  commit(start(first));
  assert.deepEqual(turn.wirePrefixes?.map(item => item.cause), ['first_request', 'unchanged', 'model_changed']);
  const ids = Array.from({ length: 34 }, () => commit(start(first)));
  assert.deepEqual(turn.wirePrefixes?.map(item => item.stepId), ids.slice(-32));
  assert.doesNotMatch(JSON.stringify(turn.wirePrefixes), /private|hash|cache_key|modelId|content/i);
  assert.doesNotThrow(() => wirePrefixTracker(() => { throw new Error('retired'); }).begin());
});

test('readWhy ties each main prefix to its own provider receipt after reopening, including an explicit zero', async t => {
  const f = await fixture(t, true);
  const id = f.create(), other = f.create();
  const turn = await f.send(id);
  const read = () => readWhy(f.runtime, turn.id, id)!.usage.steps.items;
  const rows = read();
  assert.deepEqual(rows.map(row => row.reportedCacheRead), [null, 17, 0]);
  assert.equal(rows.length, 3);
  for (const [index, step] of rows.entries()) {
    const receipt = turn.wirePrefixes?.[index];
    assert.equal(step.usageId, receipt?.stepId);
    assert.deepEqual(step.wirePrefix, { cause: receipt?.cause, ...f.sizes[index] });
    assert.doesNotMatch(JSON.stringify(step.wirePrefix), /private|requested|wirelocal|hash|headers|key|response|path/i);
  }
  assert.equal(readWhy(f.runtime, turn.id, other), null);
  await f.reopen();
  assert.deepEqual(read(), rows);
  f.settings.features.promptCacheLayers = false;
  const disabled = await f.send(id);
  assert.equal(readWhy(f.runtime, disabled.id, id)?.usage.steps.items[0].wirePrefix, undefined);
});

test('untrusted, duplicate or unmatched receipts and non-main rows never supply wire evidence', async t => {
  const f = await fixture(t);
  const id = f.create(), turn = await f.send(id);
  const original = turn.wirePrefixes![0];
  const ledger = usageLedger(f.store.db);
  const row = { turnId: turn.id, conversationId: id, modelId: 'local', input: 80, output: 1, cacheRead: 20, cacheWrite: 0,
    cost: null, costSource: null, currency: null, toolMs: 0, llmMs: null, decodeMs: null, ttftMs: null };
  const child = ledger.record({ ...row, stage: 'child', providerCache: { cacheRead: 20, billedInput: 100, domain: null } });
  const mismatch = ledger.record({ ...row, stage: 'main', providerCache: { cacheRead: 35, billedInput: 100, domain: null } });
  const read = () => readWhy(f.runtime, turn.id, id)!.usage.steps.items;
  for (const patch of [undefined, [null], ['private-secret'], [original, original],
    [{ ...original, cause: 'private-secret' }], [{ ...original, toolBytes: -1 }], [{ ...original, messageBytes: true }],
    [{ ...original, stepId: randomUUID() }], [{ ...original, stepId: child.id }]]) {
    f.store.db.prepare("UPDATE turns SET json=json_set(json,'$.wirePrefixes',json(?)) WHERE id=?")
      .run(JSON.stringify(patch ?? null), turn.id);
    const items = read();
    assert.equal(items.length, 3);
    assert.ok(items.every(item => !item.wirePrefix && item.reportedCacheRead == null));
    assert.doesNotMatch(JSON.stringify(items), /private-secret/);
  }
  f.store.saveTurn({ ...turn, wirePrefixes: [{ ...original, stepId: mismatch.id }] });
  assert.equal(read().at(-1)?.reportedCacheRead, null);
});
