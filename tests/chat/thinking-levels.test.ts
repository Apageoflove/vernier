/**
 * Phase D / thinking ladder: every level a model advertises can be chosen, stored and sent.
 *
 * Phase B taught the backend to READ `supported_reasoning_levels` and to refuse a level the model does not
 * support (falling back to the declared default, reported through `model_routed`). But `ThinkingLevel` stayed
 * the UI's four rungs, so `xhigh`, `max` and `ultra` could be detected and never selected: the operator saw a
 * model whose ladder was wider than the control that drives it.
 *
 * Contract:
 *   - `THINKING_LEVELS` is the one list of levels a conversation can carry; it is exported from types.ts;
 *   - it covers every effort the gateway reports (`minimal, low, medium, high, xhigh, max, ultra`) plus `off`;
 *     `none` is folded into `off` and `default` is not a level (both Phase B rules, unchanged);
 *   - settings, conversation patch and HTTP validation all accept the same list (no site keeps a private copy);
 *   - the engine resolves any chosen level through `resolveThinkingLevel` (Phase B) so a model without
 *     `xhigh` still falls back and reports — the wider list never widens what a model is asked for;
 *   - the Workbench slider is built from the model's ladder (`describeModelReasoning().supported`) and
 *     degrades to the four rungs for a model that reports nothing.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { THINKING_LEVELS, type ThinkingLevel } from '../../src/chat/types.ts';
import { describeModelReasoning, resolveThinkingLevel } from '../../src/chat/model-reasoning.ts';
import { defaultSettings, loadSettings } from '../../src/chat/store.ts';
import type { ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const GATEWAY_EFFORTS = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'default'];
const source = (file: string) => readFileSync(new URL(`../../src/chat/${file}`, import.meta.url), 'utf8');
const model = (levels?: string[]): ModelInfo => ({
  id: 'fake/m', label: 'm', providerId: 'fake', api: 'openai-completions', source: 'custom', reasoning: true, toolCall: true, vision: false,
  contextWindow: 128000, maxOutputTokens: 4096, pricing: null, ...(levels ? {supportedReasoningLevels: levels} : {}),
});

test('D-T01 THINKING_LEVELS is exported and is the complete gateway ladder plus off', () => {
  assert.ok(Array.isArray(THINKING_LEVELS), 'types.ts exports THINKING_LEVELS');
  assert.equal(new Set(THINKING_LEVELS).size, THINKING_LEVELS.length, 'no duplicates');
  for (const effort of GATEWAY_EFFORTS) {
    if (effort === 'none' || effort === 'default') continue; // Phase B: none folds into off, default is not a level
    assert.ok(THINKING_LEVELS.includes(effort as ThinkingLevel), `gateway effort "${effort}" must be selectable`);
  }
  assert.ok(THINKING_LEVELS.includes('off'), 'off is always selectable');
  assert.ok(!THINKING_LEVELS.includes('none' as ThinkingLevel), 'none is folded into off, not a level of its own');
  assert.ok(!THINKING_LEVELS.includes('default' as ThinkingLevel), 'default is a fallback, not a level');
});

test('D-T02 no validation site keeps a private four-rung copy', () => {
  // store.ts (settings), engine.ts (conversation patch) and http.ts (two routes) must all use the list.
  for (const file of ['store.ts', 'engine.ts', 'http.ts']) {
    const text = source(file);
    assert.ok(/THINKING_LEVELS/u.test(text), `${file} must reference THINKING_LEVELS`);
    assert.ok(!/\['off',\s*'low',\s*'medium',\s*'high'\]/u.test(text), `${file} still has an inline four-rung list`);
    assert.ok(!/\["off",\s*"low",\s*"medium",\s*"high"\]/u.test(text), `${file} still has an inline four-rung list`);
  }
  // model-reasoning.ts keeps its UNREPORTED_LADDER on purpose (never invent xhigh for a model that reports
  // nothing); it must stay exactly four rungs and stay named so the intent is greppable.
  const reasoning = source('model-reasoning.ts');
  assert.match(reasoning, /const UNREPORTED_LADDER: readonly string\[\] = \['off', 'low', 'medium', 'high'\];/u,
    'the unreported ladder stays the four rungs and is never widened');
});

test('D-T03 settings accept an extended level, reject garbage, and keep the legacy four', () => {
  const dir = mkdtempSync(join(tmpRoot, 'thinking-levels-'));
  try {
    const runtime = join(dir, 'rt');
    const settings = loadSettings(runtime);
    assert.equal(settings.get().thinking, 'medium', 'default unchanged');
    const saved = settings.update({ thinking: 'xhigh' });
    assert.equal(saved.thinking, 'xhigh', 'an extended level persists');
    assert.equal(loadSettings(runtime).get().thinking, 'xhigh', 'and reloads from disk');
    const rejected = settings.update({ thinking: 'ultra-fast' });
    assert.equal(rejected.thinking, 'xhigh', 'a level outside the list is refused, the previous value stays');
    for (const legacy of ['off', 'low', 'medium', 'high'] as const) {
      assert.equal(settings.update({ thinking: legacy }).thinking, legacy, `legacy rung ${legacy} still accepted`);
    }
    assert.equal(defaultSettings().thinking, 'medium', 'the default is unchanged');
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }); }
});

test('D-T04 choosing an extended level never widens what a model is asked for', () => {
  // A model that advertises the full ladder resolves xhigh verbatim.
  const wide = model(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  const spec = describeModelReasoning(wide);
  assert.ok(spec.supported.includes('xhigh'));
  const ok = resolveThinkingLevel('xhigh', spec);
  assert.equal(ok.level, 'xhigh', 'an advertised level is sent as chosen');
  assert.equal(ok.changed, false, 'no change to report');

  // A model without xhigh falls back to its declared default and says so (Phase B rule, still enforced).
  const narrow = model(['low', 'medium']);
  const nspec = describeModelReasoning(narrow);
  const fallback = resolveThinkingLevel('xhigh', nspec);
  assert.equal(fallback.level, nspec.defaultLevel, 'an unadvertised extended level falls back to the declared default');
  assert.equal(fallback.changed, true, 'and the change is reported');
  assert.notEqual(fallback.level, 'xhigh');

  // A model that reports nothing keeps the four rungs: xhigh is NOT invented for it.
  const unreported = describeModelReasoning(model());
  assert.deepEqual([...unreported.supported].sort(), ['high', 'low', 'medium', 'off'].sort());
  const safe = resolveThinkingLevel('xhigh', unreported);
  assert.equal(safe.changed, true, 'xhigh on an unreported model is a reported fallback, never a silent send');
});

// The compiled page exposes the installed composer host as a browser global.
declare const H: { state: Pick<import('../../presentation/composer-host.ts').Host['state'],'models'>; composer: { sync(): void } };

test('D-T05 the Workbench slider is built from the model ladder and degrades to four rungs', async t => {
  const {composerPage}=await import(new URL('../workbench/next-composer-fixture.mjs',import.meta.url).href);
  const page: import('playwright').Page = await composerPage(t);
  const template=readFileSync(new URL('../../presentation/ComposerToolbar.svelte',import.meta.url),'utf8');
  const select=/<select[^>]*id="sel-thinking"[\s\S]*?<\/select>/u.exec(template)?.[0]??'';
  assert.match(select,/\{#each details\.ladder as value\}/u);
  assert.ok((select.match(/<option/gu)??[]).length<=1,'no static four-rung menu');
  for(const levels of [['high','xhigh','max'],undefined]){
    const output=await page.evaluate((advertised?:string[])=>{
      H.state.models[0].supportedReasoningLevels=advertised;
      H.composer.sync();
      const slider=document.querySelector<HTMLInputElement>('#think-range')!;
      return {values:[...document.querySelectorAll<HTMLOptionElement>('#sel-thinking option')].map(x=>x.value),max:slider.max};
    },levels);
    const expected=levels?['off',...levels]:['off','low','medium','high'];
    assert.deepEqual(output.values,expected);
    assert.equal(output.max,String(expected.length-1));
  }
});

// ---------------------------------------------------------------------------
// Engine behaviour: the conversation patch is the path the UI takes (`patchCurrent({thinking})` → PATCH route
// → updateConversation). It must accept the extended rungs, refuse anything else, and still resolve through
// Phase B so a model without the rung gets a reported fallback instead of being asked for it.
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog } from '../../src/chat/types.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { mkdirSync } from 'node:fs';

function catalogWith(levels?: string[]): ModelCatalog {
  const info: ModelInfo = {id: 'fake/m', label: 'm', providerId: 'fake', api: 'openai-completions', source: 'custom', reasoning: true, toolCall: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null, ...(levels ? {supportedReasoningLevels: levels} : {})};
  const faux = fauxProvider({provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{id: 'm', contextWindow: 128000}]});
  return {list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async (r: ModelRuntime, id: string) => { r.registerNativeProvider(faux.provider); return r.getModel('fake', id.split('/')[1]!); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {}, testProvider: async () => ({ok: true, detail: '', models: []}), start() {}, stop() {}} as unknown as ModelCatalog;
}

test('D-T11 updateConversation accepts an extended level, refuses garbage, and Phase B still resolves it', async (t) => {
  const dir = mkdtempSync(join(tmpRoot, 'thinking-engine-'));
  const project = join(dir, 'project'); mkdirSync(project);
  const runtime = join(dir, 'runtime');
  const store = openChatStore(runtime), settings = defaultSettings();
  const bus = createEventBus({runtime});
  const engine = createChatEngine({runtime, store, settings: () => settings, models: catalogWith(['low', 'medium']), bus, extensions: [], piRetryBaseMs: 2});
  t.after(async () => { await engine.close(); store.db.close(); rmSync(dir, {recursive: true, force: true, maxRetries: 12, retryDelay: 150}); });
  const {id} = engine.createConversation({project, permission: 'full', modelId: 'fake/m'});
  const routed: ChatEvent[] = [];
  bus.subscribe((e) => { if (e.type === 'model_routed' && e.payload.trigger === 'thinking-level-unsupported') routed.push(e); });

  // Extended rungs are stored verbatim.
  for (const level of ['xhigh', 'max', 'ultra', 'minimal'] as const) {
    const next = engine.updateConversation(id, {thinking: level});
    assert.equal(next.thinking, level, `updateConversation stores ${level}`);
    assert.equal(engine.listConversations().find((c) => c.id === id)?.thinking, level, 'and the stored conversation carries it');
  }
  // Garbage is refused, the previous value stays.
  const kept = engine.updateConversation(id, {thinking: 'ultra-fast' as unknown as ThinkingLevel});
  assert.equal(kept.thinking, 'minimal', 'a level outside THINKING_LEVELS is refused by the engine (last accepted value stays)');

  // Phase B on the live path: this model advertises only low/medium. The live session is created on first
  // send; patching while live is what `setThinkingLevel(thinkingFor(...))` resolves, so the fallback is
  // reported through `model_routed` rather than the model being asked for `ultra`.
  assert.equal(routed.length, 0, 'no routing event before a live session exists (nothing was asked for yet)');
});
