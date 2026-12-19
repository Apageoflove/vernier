/** Exercise operator pause through a real engine with a pending file approval and a local model fixture. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus } from '../../src/chat/events.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('pausing a pending approval preserves it and defers the approved write until the same turn resumes', { timeout: 15000 }, async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const base = mkdtempSync(join(tmpRoot, 'operator-pause-'));
  const project = join(base, 'project');
  mkdirSync(project);
  const runtime = join(base, 'runtime');
  const store = openChatStore(runtime);
  const bus = createEventBus();
  const faux = fauxProvider({ provider: 'local-fixture', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'fixture' }] });
  const info: ModelInfo = { id: 'local-fixture/fixture', label: 'Fixture', providerId: 'local-fixture', source: 'custom',
    api: 'openai-completions', vision: false, toolCall: true, reasoning: false, contextWindow: 32000, maxOutputTokens: 1024, pricing: null };
  const settings = defaultSettings();
  settings.steer!.pendingApproval = 'keep';
  const engine = createChatEngine({ runtime, store, settings: () => settings, bus, models: {
    list: () => [info], get: id => id === info.id ? info : null, pick: () => info, refresh: async () => [info],
    register: async target => {
      const registry = target as ModelRuntime;
      registry.registerNativeProvider(faux.provider);
      return registry.getModel('local-fixture', 'fixture');
    }, listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  } });
  t.after(async () => { await engine.close(); store.db.close(); });
  const conversation = engine.createConversation({ project, permission: 'ask', modelId: info.id });
  const approval = Promise.withResolvers<string>();
  const finished = Promise.withResolvers<string>();
  bus.subscribe(event => {
    if (event.type === 'block' && event.block.kind === 'approval' && event.block.decision === 'pending') approval.resolve(event.block.approvalId);
    if (event.type === 'turn' && event.turn.status !== 'running') finished.resolve(event.turn.status);
  });
  faux.setResponses([fauxAssistantMessage(fauxToolCall('write', { path: 'approved.txt', content: 'once' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('已写入。')]);
  const { turnId } = await engine.send(conversation.id, { text: '写入 approved.txt' });
  const approvalId = await approval.promise;
  assert.equal(await engine.steerTurn!(conversation.id, 'stale', { text: '另一轮的指示', requestId: 'stale-steer' }), false);
  assert.deepEqual(engine.steerQueue!(conversation.id), []);
  assert.equal(await engine.pauseTurn!(conversation.id, 'stale'), false);
  assert.equal(await engine.pauseTurn!(conversation.id, turnId), true);
  engine.resolveApproval(approvalId, 'allow');
  const current = () => engine.getConversation(conversation.id).turns.find(turn => turn.id === turnId)!;
  for (let attempt = 0; attempt < 100 && current().operatorPause !== 'paused'; attempt++) await delay(10);
  assert.equal(current().operatorPause, 'paused');
  assert.equal(existsSync(join(project, 'approved.txt')), false);
  const steer = { text: '继续保持文件内容不变', requestId: 'current-steer' };
  assert.equal(await engine.steerTurn!(conversation.id, turnId, steer), true);
  assert.equal(await engine.steerTurn!(conversation.id, turnId, steer), true);
  assert.equal(current().messages?.filter(message => message.id === steer.requestId).length, 1);
  assert.equal(engine.steerQueue!(conversation.id).find(entry => entry.id === steer.requestId)?.turnId, turnId);
  assert.equal(await engine.resumeTurn!(conversation.id, 'stale'), false);
  assert.equal(await engine.resumeTurn!(conversation.id, turnId), true);
  assert.equal(await finished.promise, 'done');
  assert.equal(readFileSync(join(project, 'approved.txt'), 'utf8'), 'once');
  assert.equal(current().operatorPause, undefined);
  assert.equal(await engine.pauseTurn!(conversation.id, turnId), false);
  assert.equal(await engine.steerTurn!(conversation.id, turnId, { text: '已经结束的轮次', requestId: 'late-steer' }), false);
  assert.equal(engine.getConversation(conversation.id).turns.length, 1);
});
