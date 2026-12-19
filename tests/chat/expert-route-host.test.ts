/** Run the automatic expert hook through the production engine and read its durable explanation. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus } from '../../src/chat/events.ts';
import { readWhy } from '../../src/chat/read-why.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ExpertAutoDispatchInput, ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('manual coding dispatch records one host-bound decision for why and background turns bypass it', async context => {
  const base = mkdtempSync(join(tmpRoot, 'expert-route-host-'));
  const project = join(base, 'project');
  const runtime = join(base, 'runtime');
  mkdirSync(project);
  const store = openChatStore(runtime);
  store.setState('chat:expert-token-limit', 8192);
  const bus = createEventBus({ runtime, db: store.db });
  const faux = fauxProvider({ provider: 'local-fixture', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'fixture' }] });
  faux.setResponses([fauxAssistantMessage('First fixture response.'), fauxAssistantMessage('Second fixture response.')]);
  const info: ModelInfo = { id: 'local-fixture/fixture', label: 'Fixture', providerId: 'local-fixture', source: 'custom',
    api: 'openai-completions', vision: false, toolCall: true, reasoning: false, contextWindow: 32000, maxOutputTokens: 1024, pricing: null };
  const inputs: ExpertAutoDispatchInput[] = [];
  const engine = createChatEngine({ runtime, store, settings: defaultSettings, bus, models: {
    list: () => [info], get: id => id === info.id ? info : null, pick: () => info, refresh: async () => [info],
    register: async target => {
      const registry = target as ModelRuntime;
      registry.registerNativeProvider(faux.provider);
      return registry.getModel('local-fixture', 'fixture');
    }, listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  }, extensions: [{
    name: 'routing-fixture',
    async autoDispatch(_conversation, input) {
      inputs.push(input);
      return {
        dispatched: false, context: '', reason: 'mode-shadow', mode: 'shadow', complexity: 'complex',
        expert: 'reviewer', fingerprint: '1'.repeat(64), rejected: [{ name: 'writer', reason: 'no isolated lease' }], calls: 0,
      };
    },
  }] });
  context.after(async () => { await engine.close(); store.db.close(); });
  const owner = engine.createConversation({ project, modelId: info.id });
  const manual = await engine.runToCompletion(owner.id, { text: '审查 src/chat/engine.ts 的并发边界', launch: { triggerKind: 'manual' } });
  assert.equal(manual.turn.status, 'done');
  assert.deepEqual(inputs.map(input => input.execution), [{ ownerTurnId: manual.turn.id, tokenLimit: 8192 }]);
  const why = readWhy(runtime, manual.turn.id, owner.id);
  assert.equal(why?.expertRoutes.items.length, 1);
  assert.equal(why?.expertRoutes.items[0]?.reason, 'mode-shadow');
  assert.deepEqual(why?.expertRoutes.items[0]?.rejected, [{ name: 'writer', reason: 'no isolated lease' }]);
  const automatic = await engine.runToCompletion(owner.id, { text: '审查 src/chat/engine.ts 的并发边界', launch: { triggerKind: 'cron', runId: 'offline' } });
  assert.equal(automatic.turn.status, 'done');
  assert.equal(inputs.length, 1);
  assert.deepEqual(readWhy(runtime, automatic.turn.id, owner.id)?.expertRoutes.items, []);
});
