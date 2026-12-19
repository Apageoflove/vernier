import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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

const cases = [
  { api: 'openai-completions', path: '/v1/chat/completions', alias: 'upstream/completion-20261204', catalogWindow: undefined, effectiveWindow: 32000 },
  { api: 'anthropic-messages', path: '/v1/messages', alias: 'upstream/messages-20261204', catalogWindow: 48000, effectiveWindow: 48000 },
  { api: 'anthropic-messages', path: '/v1/messages', alias: 'requested', catalogWindow: 48000, effectiveWindow: 48000, noObservation: true },
] as const;

for (const fixture of cases) test(`S09 loopback ${fixture.api} ${fixture.alias}`, async t => {
  const area = mkdtempSync(join(tmpRoot, 'observed-model-'));
  const runtime = join(area, 'runtime');
  const project = join(area, 'project');
  mkdirSync(project);
  mkdirSync(runtime);
  const requests: Array<{ path?: string; model: string }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model } = JSON.parse(Buffer.concat(chunks).toString());
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    requests.push({ path, model });
    if (path !== fixture.path) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const data = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
    const event = (type: string, body: object = {}) => `event: ${type}\n${data({ type, ...body })}`;
    if (fixture.api === 'anthropic-messages') {
      res.end(event('message_start', { message: { id: 'loopback-response', type: 'message', role: 'assistant', model: fixture.alias, content: [], usage: { input_tokens: 100, output_tokens: 0 } } }) +
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OK' } }) +
        event('content_block_stop', { index: 0 }) + event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } }) + event('message_stop'));
      return;
    }
    const base = { id: 'loopback-response', object: 'chat.completion.chunk', model: fixture.alias };
    res.end(data({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }) +
      data({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) + 'data: [DONE]\n\n');
  });
  await listenLoopback(server);
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let store = openChatStore(runtime);
  const bus = createEventBus({ runtime });
  const catalog = createModelCatalog({ runtime, bus, fetcher: async () => assert.fail('unexpected catalog fetch') });
  let engine: ReturnType<typeof createChatEngine> | undefined;
  t.after(async () => {
    await engine?.close();
    store.db.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(area, { recursive: true, force: true });
  });
  await catalog.saveProvider({ id: 'loopback', name: 'Loopback', template: 'custom', api: fixture.api, baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: '', headers: {}, enabled: true, models: [{ id: 'requested', contextWindow: fixture.catalogWindow }] });
  const modelId = 'custom:loopback/requested';
  const selected = { ...catalog.get(modelId)!, pricing: { prompt: 2, completion: 5 } };
  const models: ModelCatalog = { ...catalog, get: id => id === modelId ? selected : null, pick: () => selected };
  const settings = defaultSettings();
  settings.compaction = { ...settings.compaction, enabled: true, thresholdPercent: 80 };
  engine = createChatEngine({ runtime, store, bus, models, settings: () => settings });
  const conversation = engine.createConversation({ project, modelId });
  const { turn } = await engine.runToCompletion(conversation.id, { text: 'Reply OK.' });
  assert.deepEqual(requests, [{ path: fixture.path, model: 'requested' }]);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.equal(turn.modelId, modelId);
  const expectedAlias = 'noObservation' in fixture ? undefined : fixture.alias;
  const [assistant] = engine.getConversation(conversation.id)!.turns;
  assert.equal(assistant.modelId, modelId);
  const child = await engine.extensionContext!(conversation.id, turn.id).spawnChild({
    agentId: 'observed-child', modelId, prompt: 'Reply from child.', systemPrompt: 'Read only.', tools: [], permission: 'ask', cwd: project,
    execution: { modelId, tokenLimit: 4096, tier: 'T2', reason: 'explicit tier', ownerTurnId: turn.id },
  });
  assert.equal(child.status, 'completed');
  assert.equal(child.responseModel, expectedAlias);
  const expectedThreshold = fixture.effectiveWindow * 0.8;
  const window = bus.replay(conversation.id).find(e => e.type === 'context_window_changed')?.payload;
  assert.equal(window?.modelId, modelId);
  assert.equal(window?.windowKnown, fixture.catalogWindow !== undefined);
  assert.equal(window?.effectiveWindow, fixture.effectiveWindow);
  assert.equal(window?.threshold, expectedThreshold);
  assert.equal(store.getConversation(conversation.id)?.compactionPolicy?.thresholdTokens, expectedThreshold);
  assert.equal(store.getConversation(conversation.id)?.compactionPolicy?.effectiveWindow, fixture.effectiveWindow);
  await engine.close();
  engine = undefined;
  const sessionDir = join(runtime, 'chat', 'sessions', conversation.id);
  const sessionFile = readdirSync(sessionDir).find(name => name.endsWith('.jsonl'))!;
  const piMessage = readFileSync(join(sessionDir, sessionFile), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .find(entry => entry.type === 'message' && entry.message.role === 'assistant').message;
  assert.equal(piMessage.model, 'requested');
  assert.equal(piMessage.responseModel, expectedAlias);
  store.db.close();
  store = openChatStore(runtime);
  const ledger = usageLedger(store.db);
  const [step] = ledger.steps(conversation.id);
  assert.equal(step.modelId, modelId);
  assert.equal(step.responseModel, expectedAlias);
  assert.equal(step.costSource, 'catalog');
  assert.equal(step.cost, 250);
  const summary = ledger.summary(conversation.id, selected);
  assert.equal(summary.context?.contextWindow, fixture.catalogWindow ?? null);
  assert.equal(summary.context?.windowKnown, fixture.catalogWindow !== undefined);
  assert.deepEqual(summary.byTurn[0].modelIds, [modelId]);
  assert.deepEqual(summary.byTurn[0].observedModels, expectedAlias ? [{ modelId, responseModel: expectedAlias }] : undefined);
  const journalStep = createEventBus({ runtime }).replay(conversation.id).find(e => e.type === 'usage_step')?.payload;
  assert.equal(journalStep?.turnId, turn.id);
  assert.equal(journalStep?.modelId, modelId);
  assert.equal(journalStep?.responseModel, expectedAlias);
  const observations = createEventBus({ runtime }).replay(conversation.id).filter(event =>
    event.type === 'model_routed' && event.payload.reason === 'provider-reported' && event.payload.trigger === 'turn-response');
  assert.deepEqual(observations.map(event => event.payload), expectedAlias ? [{
    tier: 'legacy', actualModel: expectedAlias, selectedModel: modelId,
    reason: 'provider-reported', trigger: 'turn-response', turnId: turn.id,
  }] : []);
});
