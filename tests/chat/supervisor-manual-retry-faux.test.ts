import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { wrapToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall, type JsonObject } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { defaultSupervisorPolicy, replaceSupervisorPolicy } from '../../src/chat/supervisor-config.ts';
import { createSupervisor } from '../../src/chat/supervisor.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

const call = (name: string, args: JsonObject) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });

const cases = [
  ['locked', 'stop-hook-feedback'], ['auto', 'stop-hook-feedback'],
  ['locked', 'consecutive-no-progress'], ['auto', 'consecutive-no-progress'],
] as const;
for (const [mode, trigger] of cases) test(`authenticated ${mode} retry preserves ${trigger}`, async t => {
  const area = mkdtempSync(join(tmpRoot, 'manual-retry-faux-'));
  const runtime = join(area, 'runtime');
  const project = join(area, 'project');
  mkdirSync(project);
  mkdirSync(runtime);
  const names = ['root', 'fast', 'next'];
  const provider = fauxProvider({ provider: 'fauxretry', api: 'fauxretry', models: names.map(id => ({ id, input: ['text'] })) });
  const entries = names.map((name): ModelInfo => ({ id: `fauxretry/${name}`, label: name, source: 'custom', providerId: 'fauxretry',
    api: 'openai-completions', toolCall: true, reasoning: false, vision: false, contextWindow: 128000,
    maxOutputTokens: 4096, pricing: { prompt: 0, completion: 0 } }));
  const byId = (id?: string | null) => entries.find(model => model.id === id);
  const models: ModelCatalog = { list: () => entries, get: id => byId(id) ?? null, refresh: async () => entries,
    pick: (...ids) => ids.map(byId).find(Boolean) ?? entries[0]!, async register(runtime, id) {
      assert.ok(runtime instanceof ModelRuntime);
      runtime.registerNativeProvider(provider.provider);
      return runtime.getModel('fauxretry', id.split('/')[1]!);
    }, listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {} };
  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime });
  const supervisor = createSupervisor({ store, bus, busy: id => engine.isBusy?.(id) ?? false,
    retryContext: (id, turnId) => engine.extensionContext?.(id, turnId), workspace: async () => assert.fail('read-only fixture') });
  const settings = defaultSettings();
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: [supervisor.extension] });
  let server: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  t.after(async () => {
    await server?.close();
    await supervisor.close();
    await engine.close();
    store.db.close();
    rmSync(area, { recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  const { id } = engine.createConversation({ project, modelId: entries[0]!.id, permission: 'auto-edit' });
  replaceSupervisorPolicy(store, 0, { ...defaultSupervisorPolicy(), mode, modelAllowlist: entries.map(model => model.id),
    tierModels: { T1: entries[1]!.id, T2: entries[2]!.id, T3: entries[0]!.id } });
  supervisor.mode(id, true);
  const steps = new Map<string, number>();
  const runs = () => supervisor.list(id).runs;
  const script: Extract<Parameters<typeof provider.setResponses>[0][number], Function> = (_, __, ___, model) => {
    const step = (steps.get(model.id) ?? 0) + 1;
    steps.set(model.id, step);
    if (model.id === 'fast') return trigger === 'stop-hook-feedback' ? reply('No evidence available')
      : call('read', { path: step === 1 ? 'missing.txt' : './missing.txt' });
    if (model.id === 'next') return step === 1 ? call('report', { summary: 'Verified', evidence: ['Local fixture verified'] }) : reply('Complete');
    if (step === 1) return call('spawn_bot', { requestId: 'source', role: 'explorer', tier: 'default', task: 'Review fixture.',
      acceptance: 'Provide evidence.', tokenLimit: 8000 });
    if (step === 2) return call('await', { runId: runs()[0]!.runId, timeoutMs: 5000 });
    if (step === 3 && mode === 'auto') return call('await', { runId: runs()[1]!.runId, timeoutMs: 5000 });
    return reply('Reviewed status');
  };
  provider.setResponses(Array.from({ length: 15 }, () => script));
  const { turn } = await engine.runToCompletion(id, { text: 'Run with evidence.' });
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  const original = runs()[0]!;
  assert.equal(original.settlement?.outcome, 'failed');
  assert.equal(steps.get('fast'), 2);
  assert.equal(steps.get('next'), mode === 'locked' ? undefined : 2);
  const chat: Pick<ChatHttpContext, 'engine' | 'supervisor' | 'bus'> = { engine, supervisor, bus };
  server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) },
    { port: 0, chat: chat as ChatHttpContext });
  const entry = new URL(server.url);
  const key = new URLSearchParams(entry.hash.slice(1)).get('key');
  assert.ok(key);
  const url = `${entry.origin}/api/chat/conversations/${id}/supervisor`;
  const list = async () => {
    const response = await fetch(url, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const before = await list();
  assert.equal(before.runs[0].model, entries[1]!.id);
  assert.equal(before.runs[0].settlement.actualCostMicros, undefined); // Faux does not report a charge.
  assert.deepEqual(before.retryActions[original.runId], mode === 'locked' ? { tier: 'T2', modelId: entries[2]!.id, trigger } : undefined);
  const request = async () => {
    const response = await fetch(`${url}/retry`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, origin: entry.origin },
      body: JSON.stringify({ runId: original.runId, tier: 'T2' }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const admitted = await request();
  assert.equal(admitted.replayed, mode === 'auto');
  assert.equal(admitted.sourceRunId, original.runId);
  const ctx = engine.extensionContext!(id, turn.id);
  // A direct wait uses the captured conversation and has no pi session context.
  await wrapToolDefinition(supervisor.extension.tools!(ctx).find(tool => tool.name === 'await')!).execute('wait', { runId: admitted.runId, timeoutMs: 5000 });
  const replay = await request();
  assert.equal(replay.runId, admitted.runId);
  assert.equal(replay.replayed, true);
  assert.equal(steps.get('next'), 2);
  assert.equal(runs().length, 2);
  assert.deepEqual(runs()[0], original);
  assert.equal(runs()[1]?.settlement?.outcome, 'succeeded');
  assert.equal((await list()).retryActions[original.runId], undefined);
  const routed = bus.replay(id).filter(event => event.type === 'model_routed' && event.agent_id === admitted.runId
    && event.payload.reason === (mode === 'locked' ? 'manual-escalate' : 'auto-escalate'));
  assert.equal(routed.length, 1);
  assert.equal(routed[0]!.payload.trigger, trigger);
  assert.equal(routed[0]!.payload.turnId, turn.id);
  assert.equal(routed[0]!.payload.actualModel, entries[2]!.id);
  assert.ok(store.getTurn(turn.id)?.blocks.some(block => block.kind === 'subagent' && block.id === `supervisor:${admitted.runId}` && block.status === 'completed'));
});
