/** Check the catalog, Pi registration and final request against the same evidence for reasoning levels. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEventBus } from '../../src/chat/events.ts';
import { describeModelReasoning, nativeReasoningPayload, piThinkingLevels, resolveThinkingLevel } from '../../src/chat/model-reasoning.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import type { ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const route: ModelInfo = {
  id: 'fixture/route', label: 'Fixture', source: 'magpie', providerId: 'fixture',
  api: 'openai-completions', reasoning: true, reasoningSubset: ['high', 'max'],
  toolCall: true, vision: false, contextWindow: 16384, maxOutputTokens: 1024, pricing: null,
};

for (const [reported, source, supported, expected] of [
  [undefined, 'absent', ['off', 'high'], 'high'],
  [[], 'absent', ['off', 'high'], 'high'],
  [['low', 'high'], 'custom', ['off', 'high'], 'high'],
  [['high', 'max'], 'custom', ['off', 'high', 'max'], 'max'],
] as const) {
  test(`requesting max with a high/max subset and catalog ${JSON.stringify(reported) ?? 'missing'}`, () => {
    const model = { ...route, ...(reported ? { supportedReasoningLevels: reported } : {}) };
    const spec = describeModelReasoning(model);
    assert.equal(spec.source, source);
    assert.deepEqual(spec.supported, supported);
    assert.equal(spec.defaultLevel, 'high');
    const resolved = resolveThinkingLevel('max', spec);
    assert.equal(resolved.level, expected);
    assert.equal(resolved.changed, expected !== 'max');
    if (resolved.changed) assert.match(resolved.reason, /max/);
    const map = piThinkingLevels(model)!;
    assert.equal(map.high, 'high');
    assert.equal(map.max, expected === 'max' ? 'max' : null);
    assert.deepEqual(nativeReasoningPayload(model, 'max', { reasoning_effort: 'max' }), { reasoning_effort: expected });
    assert.deepEqual(nativeReasoningPayload({ ...model, api: 'openai-responses' }, 'max',
      { reasoning: { effort: 'max', summary: 'auto' } }), { reasoning: { effort: expected, summary: 'auto' } });
  });
}

test('mandatory reasoning keeps off unavailable and rejects an empty intersection', () => {
  const model = { ...route, reasoningOffMode: 'unsupported' } as const;
  const spec = describeModelReasoning(model);
  assert.deepEqual(spec.supported, ['high']);
  assert.equal(spec.offWireValue, null);
  assert.equal(piThinkingLevels(model)!.off, null);
  assert.equal(resolveThinkingLevel('off', spec).changed, true);
  assert.deepEqual(nativeReasoningPayload(model, 'off', {}), { reasoning_effort: 'high' });
  assert.throws(() => describeModelReasoning(model, ['max']), /没有交集/);
  assert.throws(() => nativeReasoningPayload({ ...model, supportedReasoningLevels: ['low'] }, 'max', {}), /没有交集/);
});

test('an off-only intersection removes stale serialized efforts without inventing an off protocol', () => {
  const model = { ...route, reasoningSubset: ['max'] };
  const spec = describeModelReasoning(model);
  assert.deepEqual(spec.supported, ['off']);
  assert.equal(spec.enabled, false);
  assert.equal(spec.defaultLevel, 'off');
  assert.deepEqual(nativeReasoningPayload(model, 'max', { reasoning_effort: 'max', stream: true }), { stream: true });
  assert.deepEqual(nativeReasoningPayload({ ...model, api: 'openai-responses' }, 'max',
    { reasoning: { effort: 'max', summary: 'auto' } }), { reasoning: { summary: 'auto' } });
});

test('the advertised ladder survives intact without a subset and none still disables reasoning', () => {
  const { reasoningSubset, ...model } = route;
  const reported = { ...model, supportedReasoningLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] };
  assert.deepEqual(describeModelReasoning(reported).supported, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(nativeReasoningPayload(reported, 'off', { reasoning_effort: 'max' }), { reasoning_effort: 'none' });
  assert.deepEqual(nativeReasoningPayload(reported, 'ultra', {}), { reasoning_effort: 'ultra' });
});

test('a required but unreported max cannot replace the last valid provider on disk or in memory', async () => {
  const runtime = mkdtempSync(join(tmpRoot, 'reasoning-required-'));
  const catalog = createModelCatalog({ bus: createEventBus(), runtime, fetcher: async () => Response.json({ data: [] }) });
  const provider = {
    id: 'wire', name: 'Wire', template: 'custom', api: 'openai-completions', enabled: true,
    baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'local-fixture', headers: {},
  } as const;
  const model = { id: 'fixture', reasoning: true, reasoningOffMode: 'unsupported' } as const;
  await catalog.saveProvider({ ...provider, models: [{ ...model, reasoningSubset: ['high', 'max'] }] });
  const path = join(runtime, 'chat', 'providers.json');
  const previous = readFileSync(path, 'utf8');
  const saved = catalog.listProviders();
  await assert.rejects(catalog.saveProvider({ ...provider, models: [{ ...model, reasoningSubset: ['max'] }] }), /要求开启思考/);
  assert.equal(readFileSync(path, 'utf8'), previous);
  assert.deepEqual(catalog.listProviders(), saved);
  assert.deepEqual(describeModelReasoning(catalog.get('custom:wire/fixture')!).supported, ['high']);
});
