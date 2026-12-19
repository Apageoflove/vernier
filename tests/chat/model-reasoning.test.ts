/**
 * Phase B / 动态思考强度: a model's reasoning capability must be described, not guessed.
 *
 * Red before Phase B lands, green after. Nothing here may be weakened or skipped.
 *
 * Today the whole feature is one line (src/chat/engine.ts:721-723):
 *
 *     function thinkingFor(level: ThinkingLevel, model: ModelInfo): PiThinking {
 *       return model.reasoning ? level : 'off';
 *     }
 *
 * and `ModelInfo.reasoning` is a bare boolean (src/chat/types.ts), while `ThinkingLevel` is a fixed
 * four-value union `"off" | "low" | "medium" | "high"` (src/chat/types.ts). That produces five concrete
 * defects, each asserted below:
 *
 *   1. `supported_reasoning_levels` is never read from Magpie (ABSENT across src/), so a model that only
 *      supports `low` is silently asked for `high`.
 *   2. `none` cannot be expressed at all, so the rule "never map off/none to the nearest level" has no
 *      subject — and the tempting implementation (treat `none` as the lowest supported level) is exactly
 *      what must be forbidden.
 *   3. There is no `offWireValue`, so `off` is handed to pi unchanged with no statement of what it means
 *      on the wire for each API.
 *   4. Switching model performs no fallback check: `thinkingFor(conversation.thinking, info)` is called
 *      at engine.ts:1294, 2039 and 2061 with whatever level the conversation holds, and an unsupported
 *      level is passed straight through.
 *   5. A custom provider cannot narrow the level set to a subset.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

type Api = 'openai-completions' | 'openai-responses' | 'anthropic-messages';

type ModelInfo = {
  id: string;
  api: Api;
  reasoning: boolean;
  /** Magpie's `supported_reasoning_levels`; absent on a model that reports nothing. */
  supportedReasoningLevels?: readonly string[];
};

type ModelReasoningSpec = {
  source: 'magpie' | 'custom' | 'absent';
  /** Every level this model can actually be asked for, including `off`. */
  supported: readonly string[];
  /** Whether reasoning can be turned on at all. */
  enabled: boolean;
  /** The level used when the conversation has none, or when its level is unsupported. */
  defaultLevel: string;
  /** How the level is written on the wire for this API. */
  wireFormat: 'reasoning_effort' | 'thinking_budget' | 'none';
  /** What `off` becomes on the wire; must never be a real reasoning level. */
  offWireValue: string | null;
};

async function load(): Promise<Record<string, unknown>> {
  return await import('../../src/chat/model-reasoning.ts') as Record<string, unknown>;
}

const full = (id: string, api: Api = 'openai-completions'): ModelInfo => ({
  id, api, reasoning: true, supportedReasoningLevels: ['off', 'low', 'medium', 'high'],
});

test('B-R01 src/chat/model-reasoning.ts exports describeModelReasoning', async () => {
  const mod = await load();
  const describe = mod.describeModelReasoning as ((model: ModelInfo) => ModelReasoningSpec) | undefined;
  assert.equal(typeof describe, 'function', 'model-reasoning.ts must export describeModelReasoning');
});

test('B-R02 Magpie supported_reasoning_levels becomes the supported set', async () => {
  const { describeModelReasoning } = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec };
  const spec = describeModelReasoning({ id: 'm', api: 'openai-completions', reasoning: true, supportedReasoningLevels: ['low', 'high'] });
  assert.equal(spec.source, 'magpie', 'the levels came from Magpie, so the source must say so');
  // `off` is always reachable: it means "do not reason", which every model can do.
  assert.deepEqual([...spec.supported].sort(), ['high', 'low', 'off'].sort());
  assert.equal(spec.enabled, true);
});

test('B-R03 a model without reasoning reports enabled false and only off', async () => {
  const { describeModelReasoning } = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec };
  const spec = describeModelReasoning({ id: 'm', api: 'openai-completions', reasoning: false });
  assert.equal(spec.enabled, false);
  assert.deepEqual([...spec.supported], ['off'], 'a model that cannot reason supports exactly off');
});

test('B-R04 a model that reports no levels gets the four UI rungs and never an extended one', async () => {
  const { describeModelReasoning } = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec };
  // `reasoning: true` with no `supported_reasoning_levels` is what a custom provider (or a fixture) looks
  // like. Evidence from the runtime (pi-ai compat.getSupportedThinkingLevels): for such a model pi itself
  // offers every non-extended rung, so `low|medium|high` are sent unchanged — there is no silent upgrade to
  // guard against, and forbidding them would just turn reasoning off for every custom model. What must NOT
  // happen is inventing an extended rung the model never advertised.
  const spec = describeModelReasoning({ id: 'm', api: 'openai-completions', reasoning: true });
  assert.equal(spec.source, 'absent', 'nothing reported levels, so the source must say so — the UI can label it');
  for (const rung of ['off', 'low', 'medium', 'high']) assert.ok(spec.supported.includes(rung), `${rung} is a UI rung and passes through`);
  for (const extended of ['xhigh', 'max', 'ultra', 'minimal']) assert.ok(!spec.supported.includes(extended), `${extended} must never be invented for an unreported ladder`);
  // Pass-through means no explanation is emitted: an absent ladder is not a downgrade.
  assert.equal(spec.enabled, true, 'a reasoning model with an unreported ladder can still reason');
});

test('B-R05 offWireValue is never a real reasoning level', async () => {
  const { describeModelReasoning } = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec };
  for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages'] as const) {
    const spec = describeModelReasoning(full('m', api));
    assert.notEqual(spec.offWireValue, 'low', `${api}: off must never be sent as low`);
    assert.notEqual(spec.offWireValue, 'medium', `${api}: off must never be sent as medium`);
    assert.notEqual(spec.offWireValue, 'high', `${api}: off must never be sent as high`);
  }
});

test('B-R06 wireFormat is declared per API rather than left implicit', async () => {
  const { describeModelReasoning } = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec };
  const openai = describeModelReasoning(full('m', 'openai-completions'));
  const anthropic = describeModelReasoning(full('m', 'anthropic-messages'));
  assert.equal(openai.wireFormat, 'reasoning_effort');
  assert.equal(anthropic.wireFormat, 'thinking_budget', 'Anthropic uses a thinking budget, not an effort string');
  assert.notEqual(openai.wireFormat, anthropic.wireFormat);
});

test('B-R07 resolveThinkingLevel never substitutes a neighbouring rung for an unsupported level', async () => {
  const mod = await load();
  const resolve = mod.resolveThinkingLevel as ((requested: string, spec: ModelReasoningSpec) => { level: string; changed: boolean; reason: string }) | undefined;
  assert.equal(typeof resolve, 'function', 'model-reasoning.ts must export resolveThinkingLevel');
  if (!resolve) throw new Error('model-reasoning.ts must export resolveThinkingLevel');
  const { describeModelReasoning } = mod as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec };

  // The forbidden implementation picks the nearest supported rung: `medium` sits between `low` and `high`,
  // so a distance-based choice could legitimately return either. The rule is that the result must be the
  // DECLARED default, whatever rung that happens to be — so the substitution is a stated policy, not a
  // silent guess. A spec whose default is `high` must yield `high` for the same request.
  const lowDefault = describeModelReasoning({ id: 'm', api: 'openai-completions', reasoning: true, supportedReasoningLevels: ['low', 'high'] });
  const r = resolve('medium', lowDefault);
  assert.equal(r.level, lowDefault.defaultLevel, 'the fallback must be the declared default');
  assert.equal(r.changed, true, 'the change must be reported, never silent');
  assert.ok(r.reason.length > 0, 'the reason must be explainable in the UI');
  assert.match(r.reason, /medium/, 'the reason must name what was requested');

  // Same request, same supported set, different declared default: the result must follow the default.
  // A nearest-rung implementation would return the same answer in both cases and fail here.
  const highDefault = { ...lowDefault, defaultLevel: 'high' };
  assert.equal(resolve('medium', highDefault).level, 'high',
    'a nearest-rung implementation ignores defaultLevel and would return the same level in both cases');
});

test('B-R08 an unsupported level falls back to the declared default, not to a neighbour', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec; resolveThinkingLevel: (r: string, s: ModelReasoningSpec) => { level: string; changed: boolean; reason: string } };
  const spec = mod.describeModelReasoning({ id: 'm', api: 'openai-completions', reasoning: true, supportedReasoningLevels: ['low', 'high'] });
  const r = mod.resolveThinkingLevel('medium', spec);
  assert.equal(r.level, spec.defaultLevel, 'the fallback is the declared default, whatever that is');
  assert.ok(spec.supported.includes(r.level), 'the fallback must itself be supported');
});

test('B-R09 a supported level is passed through unchanged and reports no change', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec; resolveThinkingLevel: (r: string, s: ModelReasoningSpec) => { level: string; changed: boolean; reason: string } };
  const spec = mod.describeModelReasoning(full('m'));
  for (const level of ['off', 'low', 'medium', 'high']) {
    const r = mod.resolveThinkingLevel(level, spec);
    assert.equal(r.level, level, level);
    assert.equal(r.changed, false, `${level} is supported, so nothing may change`);
  }
});

test('B-R10 none is a distinct request and is never mapped to the lowest level', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec; resolveThinkingLevel: (r: string, s: ModelReasoningSpec) => { level: string; changed: boolean; reason: string } };
  // The forbidden implementation is `none -> low` ("nearest"). A model that does not list `none` must
  // report the change rather than quietly picking a reasoning level the operator did not ask for.
  const spec = mod.describeModelReasoning(full('m'));
  const r = mod.resolveThinkingLevel('none', spec);
  assert.notEqual(r.level, 'low', 'none must never become low');
  assert.equal(r.changed, true);
  assert.match(r.reason, /none/, 'the reason must name what was requested');
});

test('B-R11 a custom provider can narrow the level set to a subset', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo, custom?: readonly string[]) => ModelReasoningSpec };
  const spec = mod.describeModelReasoning(
    { id: 'custom:p/m', api: 'openai-completions', reasoning: true, supportedReasoningLevels: ['off', 'low', 'medium', 'high'] },
    ['off', 'low'],
  );
  assert.equal(spec.source, 'custom');
  assert.deepEqual([...spec.supported].sort(), ['low', 'off'].sort(), 'the custom subset must win over Magpie');
});

test('B-R12 a narrowed set cannot be widened by the model', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo, custom?: readonly string[]) => ModelReasoningSpec };
  const spec = mod.describeModelReasoning(full('m'), ['off', 'low']);
  assert.ok(!spec.supported.includes('high'), 'a custom subset must never gain a level the operator removed');
  assert.ok(!spec.supported.includes('medium'));
});

test('B-R13 a narrowed set always keeps off, so the operator can still turn reasoning off', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo, custom?: readonly string[]) => ModelReasoningSpec };
  const spec = mod.describeModelReasoning(full('m'), ['low']);
  assert.ok(spec.supported.includes('off'), 'off must survive any narrowing');
});

// The two routes below are copied from the live gateway on 2026-12-08 (F:\harness\tmp\inspect-magpie-levels.mjs).
// Neither is hypothetical: both are silently mis-sent today because pi-agent's own clampThinkingLevel is a
// nearest-neighbour walk (up first, then down), so `low` on flagship becomes the MORE EXPENSIVE `medium`
// and `high` on qwen is sent as a level the model never advertised.
test('B-R14 a route without `low` (group/flagship: medium, high, max) reports the upgrade of a low request instead of hiding it', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec; resolveThinkingLevel: (r: string, s: ModelReasoningSpec) => { level: string; changed: boolean; reason: string } };
  const spec = mod.describeModelReasoning({ id: 'group/flagship', api: 'openai-completions', reasoning: true, supportedReasoningLevels: ['medium', 'high', 'max'] });
  assert.deepEqual([...spec.supported], ['off', 'medium', 'high', 'max'], 'off is first so it is one membership test; the reported ladder follows in order');
  const low = mod.resolveThinkingLevel('low', spec);
  assert.equal(low.changed, true, 'low is not supported, so the change must be reported');
  // The declared default is the CHEAPEST reported rung, not the last entry — `max` is 4x the price of
  // `medium` on this route, and a fallback that lands there is the "silently costs more" defect.
  assert.equal(spec.defaultLevel, 'medium', 'the default is the first reported rung, i.e. the cheapest');
  assert.equal(low.level, 'medium', 'low falls back to medium — the declared default, not a walk to a neighbour, and never max');
  assert.match(low.reason, /low/, 'the reason names the requested level');
  // The levels it DOES support pass through untouched — including the ones outside the UI's four rungs.
  for (const ok of ['medium', 'high', 'off']) assert.equal(mod.resolveThinkingLevel(ok, spec).changed, false, `${ok} is supported and must pass through`);
});

test('B-R15 a route without `high` (auto/qwen3.8-27b: none, low, medium) never sends high', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec; resolveThinkingLevel: (r: string, s: ModelReasoningSpec) => { level: string; changed: boolean; reason: string } };
  const spec = mod.describeModelReasoning({ id: 'auto/qwen3.8-27b', api: 'openai-completions', reasoning: true, supportedReasoningLevels: ['none', 'low', 'medium'] });
  // `none` and `off` are the same instruction; the ladder must expose ONE name for it, and that name is
  // `off`, because `resolveThinkingLevel` keys "do not reason" on `off`.
  assert.ok(spec.supported.includes('off'), 'off must be reachable by name');
  assert.ok(!spec.supported.includes('none'), 'none is folded into off — a ladder offering both makes off unreachable by name while claiming it');
  const high = mod.resolveThinkingLevel('high', spec);
  assert.notEqual(high.level, 'high', 'high must not be sent to a model that does not advertise it');
  assert.equal(high.changed, true);
  assert.equal(high.level, spec.defaultLevel);
  assert.equal(spec.defaultLevel, 'low', 'the cheapest reported rung is the default');
  assert.equal(mod.resolveThinkingLevel('off', spec).changed, false, 'off is always available');
  assert.equal(mod.resolveThinkingLevel('none', spec).level, 'off', 'a none request is honoured as off');
});

test('B-R21 gateway levels are case-folded, so a route reporting "High" and "high" is one rung, not two', async () => {
  const mod = await load() as { describeModelReasoning: (m: ModelInfo) => ModelReasoningSpec; resolveThinkingLevel: (r: string, s: ModelReasoningSpec) => { level: string; changed: boolean } };
  const spec = mod.describeModelReasoning({ id: 'x/mixed', api: 'openai-completions', reasoning: true, supportedReasoningLevels: ['Low', 'HIGH', ' Medium '] });
  assert.deepEqual([...spec.supported], ['off', 'low', 'high', 'medium'], 'trimmed, lower-cased, de-duplicated, order preserved');
  for (const rung of ['low', 'medium', 'high']) assert.equal(mod.resolveThinkingLevel(rung, spec).changed, false, `${rung} must resolve cleanly after case-folding`);
});
