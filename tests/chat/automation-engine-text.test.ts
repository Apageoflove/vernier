import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { readWhy } from '../../src/chat/read-why.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { AutomationTextInput, ChatEvent, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { usageLedger } from '../../src/chat/usage.ts';
import { tmpRoot } from '../helpers/platform.ts';

function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpRoot, 'automation-engine-'));
  const runtime = join(root, 'runtime');
  const project = join(root, 'project');
  mkdirSync(project);
  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime, db: store.db, origin: id => store.getConversation(id)?.origin });
  const events: ChatEvent[] = [];
  bus.subscribe(event => events.push(event));
  const settings = defaultSettings();
  settings.compaction.enabled = true;
  settings.engine.fallbackModelId = 'custom:fixture/fallback';
  const info: ModelInfo = { id: 'custom:fixture/configured', source: 'custom', providerId: 'fixture', label: 'Configured',
    api: 'openai-completions', toolCall: false, reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const faux = fauxProvider({ provider: 'custom-fixture', api: info.api, models: [{ id: 'configured' }, { id: 'fallback' }] });
  const registered: string[] = [];
  const catalog: ModelCatalog = {
    list: () => [info], get: id => id === info.id ? info : null, refresh: async () => [info],
    pick: () => assert.fail('Automation must not pick a fallback'),
    async register(runtime, id) {
      registered.push(id);
      assert.equal(id, info.id);
      const modelRuntime = runtime as ModelRuntime;
      modelRuntime.registerNativeProvider(faux.provider);
      return modelRuntime.getModel('custom-fixture', 'configured');
    },
    listProviders: () => [], async saveProvider() {}, async deleteProvider() {},
    testProvider: async () => ({ ok: false, detail: '', models: [] }), start() {}, stop() {},
  };
  const extensionCalls: string[] = [];
  const engine = createChatEngine({ runtime, store, bus, models: catalog, settings: () => settings, extensions: [{
    name: 'fixture', tools() { extensionCalls.push('tools'); return []; },
    async promptSections() { extensionCalls.push('promptSections'); return ['unrelated prompt']; },
    async afterTurn() { extensionCalls.push('afterTurn'); },
  }] });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected network request'));
  t.after(async () => { await engine.close(); store.db.close(); rmSync(root, { recursive: true }); });

  const ordinary = engine.createConversation({ project });
  function automation() {
    const runId = 'a'.repeat(64);
    const conversation = { ...ordinary, id: randomUUID(), project: runtime, origin: `automation:${runId}`, modelId: settings.engine.fallbackModelId, permission: 'full' as const };
    store.saveConversation(conversation);
    const input: AutomationTextInput = { turnId: randomUUID(), modelId: info.id, text: 'Untrusted event text', systemPrompt: 'Host prompt', tier: 'T2',
      launch: { triggerKind: 'automation', runId, ruleVersion: 3 } };
    return { conversation, input };
  }
  return { runtime, store, engine, faux, events, extensionCalls, registered, automation, ordinary };
}

test('automation dispatches the exact configured model once, with zero tools and durable Why and usage', async t => {
  const h = fixture(t);
  const { conversation, input } = h.automation();
  h.faux.setResponses([(context, options, _state, model) => {
    assert.equal(model.id, 'configured');
    assert.deepEqual(context.messages.map(message => [message.role, 'content' in message ? message.content : null]),
      [['system', input.systemPrompt], ['user', input.text]]);
    assert.deepEqual(getCurrentTools(context.messages), []);
    assert.equal(options?.maxRetries, 0);
    assert.equal(options?.disableContinuation, true);
    return fauxAssistantMessage('Recorded analysis');
  }]);
  const result = await h.engine.runAutomationText(conversation.id, input);
  assert.equal(h.faux.state.callCount, 1);
  assert.deepEqual(h.registered, [input.modelId]);
  assert.deepEqual(h.extensionCalls, []);
  assert.equal(result.turn.status, 'done', JSON.stringify(result.turn.blocks));
  assert.equal(result.text, 'Recorded analysis');
  assert.equal(result.turn.id, input.turnId);
  assert.equal(result.turn.access, 'read');
  assert.equal(result.turn.modelId, input.modelId);
  assert.deepEqual(result.turn.blocks.map(block => block.kind), ['text']);
  assert.equal(existsSync(join(h.runtime, 'chat', 'sessions', conversation.id)), false);
  assert.deepEqual(h.events.filter(event => event.type === 'tool_registry_changed').map(event => event.payload.tools), [[]]);

  const steps = usageLedger(h.store.db).steps(conversation.id);
  assert.equal(steps.length, 1);
  assert.equal(steps[0]?.toolMs, 0);
  assert.ok(result.turn.usage!.totalTokens > 0);
  assert.equal(result.turn.usage!.contextTokens, result.turn.usage!.totalTokens);
  const why = readWhy(h.runtime, input.turnId, conversation.id)!;
  assert.equal(why.launch.sessionOrigin, 'automation');
  assert.equal(why.launch.trigger, 'automation');
  assert.equal(why.launch.runId, input.launch.runId);
  assert.equal(why.launch.ruleVersion, 3);
  assert.deepEqual(why.routes.items.map(route => [route.modelId, route.tier, route.reason]), [[input.modelId, 'T2', 'approved automation rule']]);
  assert.deepEqual(why.injections.items.map(item => [item.source, item.entry]), [['automation', 'approved-profile']]);
  assert.deepEqual(why.usage.steps.items.map(step => [step.modelId, step.stage]), [[input.modelId, 'main']]);
  assert.equal(why.usage.totals?.totalTokens, result.turn.usage!.totalTokens);
  await assert.rejects(h.engine.runAutomationText(conversation.id, input), /already exists/);
  assert.equal(h.faux.state.callCount, 1);
});

test('automation does not complete a model response without text', async t => {
  const h = fixture(t);
  const { conversation, input } = h.automation();
  h.faux.setResponses([fauxAssistantMessage('   ')]);
  const result = await h.engine.runAutomationText(conversation.id, input);
  assert.equal(result.turn.status, 'error');
  assert.match(JSON.stringify(result.turn.blocks), /no response text/);
  assert.equal(h.faux.state.callCount, 1);
});

test('rejects invalid launches before model registration or turn creation', async t => {
  const h = fixture(t);
  const { conversation, input } = h.automation();
  await assert.rejects(h.engine.runAutomationText(h.ordinary.id, input), /do not match/);
  await assert.rejects(h.engine.runAutomationText(conversation.id, { ...input, modelId: 'missing' }), /unavailable/);
  await assert.rejects(h.engine.runAutomationText(conversation.id, { ...input, launch: { ...input.launch, runId: 'b'.repeat(64) } }), /do not match/);
  await assert.rejects(h.engine.runAutomationText(conversation.id, { ...input, signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(h.engine.send(conversation.id, { text: 'use tools' }), /automation entry point/);
  await assert.rejects(h.engine.runToCompletion(conversation.id, { text: 'use tools' }), /automation entry point/);
  assert.equal(h.store.getTurn(input.turnId), null);
  assert.deepEqual(h.registered, []);
  assert.equal(h.faux.state.callCount, 0);
});

test('an unsolicited tool call ends the automation without executing a tool or requesting another response', async t => {
  const h = fixture(t);
  const { conversation, input } = h.automation();
  h.faux.setResponses([fauxAssistantMessage(fauxToolCall('write', { path: 'sentinel.txt', content: 'no' }), { stopReason: 'toolUse' })]);
  const result = await h.engine.runAutomationText(conversation.id, input);
  assert.equal(result.turn.status, 'error');
  assert.equal(result.text, '');
  assert.deepEqual(result.turn.blocks.map(block => block.kind), ['error']);
  assert.equal(h.faux.state.callCount, 1);
  assert.deepEqual(h.extensionCalls, []);
  assert.equal(existsSync(join(h.runtime, 'sentinel.txt')), false);
  await assert.rejects(h.engine.continue(conversation.id, input.turnId), /automation entry point/);
});

test('provider failure completes the turn without retries or fallback', async t => {
  const h = fixture(t);
  const { conversation, input } = h.automation();
  h.faux.setResponses([() => { throw new Error('429 rate limit'); }, fauxAssistantMessage('unexpected second request')]);
  const result = await h.engine.runAutomationText(conversation.id, input);
  assert.equal(result.turn.status, 'error');
  assert.equal(h.faux.state.callCount, 1);
  assert.equal(h.faux.getPendingResponseCount(), 1);
});

test('aborting an in-flight automation persists the fixed turn as aborted', async t => {
  const h = fixture(t);
  const { conversation, input } = h.automation();
  const controller = new AbortController();
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.faux.setResponses([async (_context, options) => {
    requested.resolve();
    await release.promise;
    assert.equal(options?.signal?.aborted, true);
    return fauxAssistantMessage('late reply');
  }]);
  const pending = h.engine.runAutomationText(conversation.id, { ...input, signal: controller.signal });
  try {
    await requested.promise;
    controller.abort();
    const result = await pending;
    assert.equal(result.turn.id, input.turnId);
    assert.equal(result.turn.status, 'aborted');
    assert.equal(result.text, '');
    assert.equal(h.store.getTurn(input.turnId)?.status, 'aborted');
    assert.equal(h.engine.isBusy?.(conversation.id), false);
    assert.equal(h.faux.state.callCount, 1);
  } finally {
    release.resolve();
  }
});
