/** Registry and transport regressions for configured and gateway-advertised reasoning capabilities. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { InMemoryCredentialStore } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { describeModelReasoning } from '../../src/chat/model-reasoning.ts';
import { createEventBus } from '../../src/chat/events.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import type { ModelInfo } from '../../src/chat/types.ts';
import { listenLoopback } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

const route: ModelInfo = {
  id: 'fixture/limited', label: 'Limited', source: 'magpie', providerId: 'fixture',
  api: 'openai-completions', reasoning: true, supportedReasoningLevels: ['high'],
  toolCall: true, vision: false, contextWindow: 16384, maxOutputTokens: 1024, pricing: null,
};

test('custom levels cannot add max to a route that only advertises high', () => {
  assert.deepEqual(describeModelReasoning(route, ['high', 'max']).supported, ['off', 'high']);
  assert.deepEqual(describeModelReasoning(route, ['max']).supported, ['off']);
});

test('a gateway which explicitly requires reasoning never offers a disable switch', () => {
  const spec = describeModelReasoning({ ...route, reasoningOffMode: 'unsupported' });
  assert.deepEqual(spec.supported, ['high']);
  assert.equal(spec.defaultLevel, 'high');
  assert.equal(spec.enabled, true);
});

/** Capture the serialized provider request on loopback without contacting a model. */
async function wireFixture(t: TestContext) {
  const received: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(400, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'local wire capture' } }));
  });
  await listenLoopback(server);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  mkdirSync(tmpRoot, { recursive: true });
  return { received, port: (server.address() as AddressInfo).port };
}

test('registered custom providers retain their subset and send the declared native off value', async t => {
  const { received, port } = await wireFixture(t);
  const catalog = createModelCatalog({ bus: createEventBus(), runtime: mkdtempSync(join(tmpRoot, 'reasoning-wire-')),
    fetcher: async () => Response.json({ data: [] }) });
  for (const [api, mode] of [
    ['openai-completions', 'off'], ['openai-completions', 'disabled'], ['openai-completions', 'omit'],
    ['openai-responses', 'none'], ['anthropic-messages', 'disabled'],
  ] as const) {
    await catalog.saveProvider({ id: 'wire', name: 'Wire', template: 'custom', api, enabled: true,
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'local-fixture', headers: {}, models: [
        { id: 'fixture', reasoning: true, reasoningSubset: ['high', 'max'], reasoningOffMode: mode },
      ] });
    const visible = catalog.get('custom:wire/fixture')!;
    assert.deepEqual(describeModelReasoning(visible).supported, ['off', 'high']);
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
    await catalog.register(runtime, visible.id);
    const model = runtime.getModel('custom-wire', 'fixture');
    assert.ok(model, 'registered provider model');
    const before = received.length;
    await runtime.streamSimple(model, { messages: [{ role: 'user', content: 'local', timestamp: 1 }] },
      { maxRetries: 0, signal: AbortSignal.timeout(3000) }).result();
    assert.equal(received.length, before + 1);
    const body = received.at(-1)!;
    if (mode === 'disabled') {
      assert.deepEqual(body.thinking, { type: 'disabled' });
      assert.equal(body.reasoning_effort, undefined);
    } else if (mode === 'omit') {
      assert.equal(body.reasoning_effort, undefined);
      assert.equal(body.thinking, undefined);
    } else if (api === 'openai-responses') {
      assert.equal((body.reasoning as { effort: string }).effort, 'none');
    } else assert.equal(body.reasoning_effort, 'off');
  }
});

test('an unreported custom subset cannot put max on the wire even when explicitly requested', async t => {
  const { received, port } = await wireFixture(t);
  const catalog = createModelCatalog({ bus: createEventBus(), runtime: mkdtempSync(join(tmpRoot, 'reasoning-custom-')),
    fetcher: async () => Response.json({ data: [] }) });
  await catalog.saveProvider({ id: 'wire', name: 'Wire', template: 'custom', api: 'openai-completions', enabled: true,
    baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'local-fixture', headers: {}, models: [
      { id: 'fixture', reasoning: true, reasoningSubset: ['high', 'max'] },
    ] });
  const id = 'custom:wire/fixture';
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  await catalog.register(runtime, id);
  const model = runtime.getModel('custom-wire', 'fixture');
  assert.ok(model);
  await runtime.streamSimple(model, { messages: [{ role: 'user', content: 'local', timestamp: 1 }] },
    { reasoning: 'max', maxRetries: 0, signal: AbortSignal.timeout(3000) }).result();
  assert.equal(received.length, 1);
  assert.equal(received[0]!.reasoning_effort, 'high');
  const visible = catalog.get(id)!;
  const ui = describeModelReasoning(visible);
  assert.deepEqual(Reflect.get(visible, 'reasoningSpec'), ui);
  assert.deepEqual(ui.supported, ['off', 'high']);
  assert.equal(ui.source, 'absent');
  assert.equal(ui.defaultLevel, received[0]!.reasoning_effort);
});

test('an already registered route sends max only while the refreshed catalog advertises it', async t => {
  const { received, port } = await wireFixture(t);
  const id = 'fixture/limited';
  let levels = ['high', 'max'];
  const catalog = createModelCatalog({ bus: createEventBus(), runtime: mkdtempSync(join(tmpRoot, 'reasoning-refresh-')),
    magpieBaseUrl: `http://127.0.0.1:${port}`,
    fetcher: async () => Response.json({ data: [{ id, reasoning: true, supported_reasoning_levels: levels }] }) });
  await catalog.refresh();
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  await catalog.register(runtime, id);
  const model = runtime.getModel('magpie', id);
  assert.ok(model);
  // Retain the original Pi model to catch stale capabilities in the final serialization hook.
  for (const [reported, expected] of [[['high', 'max'], 'max'], [['high'], 'high'], [[], 'medium']] as const) {
    levels = [...reported];
    await catalog.refresh();
    const visible = catalog.get(id)!;
    const ui = describeModelReasoning(visible);
    assert.deepEqual(Reflect.get(visible, 'reasoningSpec'), ui);
    assert.equal(ui.supported.includes('max'), expected === 'max');
    const before = received.length;
    await runtime.streamSimple(model, { messages: [{ role: 'user', content: 'local', timestamp: 1 }] },
      { reasoning: 'max', maxRetries: 0, signal: AbortSignal.timeout(3000) }).result();
    assert.equal(received.length, before + 1);
    assert.equal(received.at(-1)!.reasoning_effort, expected);
  }
});
