/**
 * Phase C / C5: the 50% handoff nudge.
 *
 * When a finished turn leaves the conversation at or above HANDOFF_AT of its context window, the NEXT turn
 * is told to write a handoff note first (goal / done / not done / key files / next step), so a compaction
 * or a context overflow never strands the work. The nudge fires once per crossing: it is cleared when it is
 * delivered and when a compaction succeeds, so it does not nag on every turn.
 *
 * Pure logic lives in src/chat/handoff.ts; the engine wiring is asserted at the bottom with the faux model.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HANDOFF_AT, HANDOFF_LAST_KEY, HANDOFF_REARM_STEP, HANDOFF_STATE_KEY, decideHandoff, handoffPrompt, type HandoffMark } from '../../src/chat/handoff.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('C5-H01 HANDOFF_AT is 50% and the re-arm step is a quarter window', () => { assert.equal(HANDOFF_AT, 0.5); assert.equal(HANDOFF_REARM_STEP, 0.25); });

test('C5-H02 decideHandoff returns the reading at or above 50% of the window and null below it', () => {
  assert.equal(decideHandoff({contextTokens: 49_999, contextWindow: 100_000}, null), null);
  assert.deepEqual(decideHandoff({contextTokens: 50_000, contextWindow: 100_000}, null), {contextTokens: 50_000, contextWindow: 100_000}, 'exactly half counts');
  assert.deepEqual(decideHandoff({contextTokens: 90_000, contextWindow: 100_000}, null), {contextTokens: 90_000, contextWindow: 100_000});
});

test('C5-H03 decideHandoff is null when the usage is unknown', () => {
  // A missing reading must not produce a nudge: telling the model to write a handoff for no reason costs a turn.
  assert.equal(decideHandoff({contextTokens: null, contextWindow: 100_000}, null), null);
  assert.equal(decideHandoff({contextTokens: 50_000, contextWindow: 0}, null), null);
  assert.equal(decideHandoff({contextTokens: 50_000, contextWindow: null}, null), null);
  assert.equal(decideHandoff(undefined, null), null);
});

test('C5-H03b a nudge already delivered at this level suppresses a repeat until the context grows by a quarter window', () => {
  const delivered: HandoffMark = {contextTokens: 55_000, contextWindow: 100_000};
  assert.equal(decideHandoff({contextTokens: 60_000, contextWindow: 100_000}, delivered), null, 'a little growth is not a new crossing');
  assert.equal(decideHandoff({contextTokens: 79_999, contextWindow: 100_000}, delivered), null, 'still inside the quarter window');
  assert.deepEqual(decideHandoff({contextTokens: 80_000, contextWindow: 100_000}, delivered), {contextTokens: 80_000, contextWindow: 100_000}, 'a quarter window of growth re-arms it');
  assert.deepEqual(decideHandoff({contextTokens: 55_000, contextWindow: 100_000}, {contextTokens: 55_000, contextWindow: 50_000}), {contextTokens: 55_000, contextWindow: 100_000}, 'a different window (model switch) is a fresh situation');
});

test('C5-H04 the handoff state key is per conversation and names its purpose', () => {
  assert.equal(HANDOFF_STATE_KEY('c1'), 'chat:handoff-due:c1');
  assert.notEqual(HANDOFF_STATE_KEY('c1'), HANDOFF_STATE_KEY('c2'));
});

test('C5-H05 the prompt asks for the five handoff fields and says why', () => {
  const text = handoffPrompt(60_000, 100_000);
  for (const field of ['目标', '已完成', '未完成', '关键文件', '下一步']) assert.ok(text.includes(field), `handoff prompt must ask for ${field}`);
  assert.match(text, /60\s*%|60%/u, 'the prompt tells the model how full the context is');
  assert.match(text, /压缩|上下文/u, 'the prompt explains that a compaction is near');
  assert.match(text, /交接/u);
});

// ---------------------------------------------------------------------------
// Engine wiring
// ---------------------------------------------------------------------------
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpRoot, 'handoff-'));
  const project = join(dir, 'project'); mkdirSync(project);
  const runtime = join(dir, 'runtime');
  const store = openChatStore(runtime), settings = defaultSettings();
  settings.compaction.enabled = false; // the nudge is about the approach to the limit, not the limit itself
  const bus = createEventBus({runtime});
  const faux = fauxProvider({provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{id: 'a', contextWindow: 100000}]});
  const info: ModelInfo = {id: 'fake/a', label: 'a', providerId: 'fake', api: 'openai-completions', source: 'custom', reasoning: false, toolCall: false, vision: false, contextWindow: 100000, maxOutputTokens: 4096, pricing: null};
  const models: ModelCatalog = {list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async (r, id) => { assert.ok(r instanceof ModelRuntime); r.registerNativeProvider(faux.provider); return r.getModel('fake', id.split('/')[1]!); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {}, testProvider: async () => ({ok: true, detail: '', models: []}), start() {}, stop() {}};
  const engine = createChatEngine({runtime, store, settings: () => settings, models, bus, extensions: [], piRetryBaseMs: 2});
  const {id} = engine.createConversation({project, permission: 'auto-edit', modelId: 'fake/a'});
  t.after(async () => { await engine.close(); store.db.close(); rmSync(dir, {recursive: true, force: true, maxRetries: 12, retryDelay: 150}); });
  return {id, store, settings, faux, engine, send: async (text: string) => (await engine.runToCompletion(id, {text})).turn};
}

test('C5-H06 wiring: a turn that ends below 50% leaves no handoff due', async t => {
  const f = fixture(t);
  f.faux.setResponses([answer('ok')]);
  const turn = await f.send('small');
  assert.ok(turn.usage && turn.usage.contextTokens !== null && turn.usage.contextTokens > 0, `usage must carry a context reading: ${JSON.stringify(turn.usage)}`);
  assert.ok(!f.store.getState(HANDOFF_STATE_KEY(f.id)));
});

test('C5-H07 wiring: a turn that ends at or above 50% marks a handoff due, and the next turn is told to write it once', async t => {
  const f = fixture(t);
  const seen: string[] = [];
  const responder = (ctx: {messages: unknown}) => { seen.push(JSON.stringify(ctx.messages)); return answer('ok'); };
  f.faux.setResponses([answer('ok'), responder, responder, responder]);
  // faux bills roughly 2.4 tokens per byte of this text, so 25,000 repeats land just above half of 100k.
  const first = await f.send('abcdefgh '.repeat(25000));
  assert.ok(first.usage && first.usage.contextTokens! / first.usage.contextWindow! >= 0.5, `fixture must end the first turn at or above half: ${JSON.stringify(first.usage)}`);
  const mark = f.store.getState<HandoffMark>(HANDOFF_STATE_KEY(f.id));
  assert.ok(mark && mark.contextTokens > 0 && mark.contextWindow > 0, 'the crossing is recorded with its reading');
  await f.send('second');
  assert.ok(seen[0]!.includes('交接'), 'the next turn is told to write a handoff');
  assert.equal(f.store.getState(HANDOFF_STATE_KEY(f.id)), null, 'the flag is cleared once delivered');
  await f.send('third');
  assert.ok(!seen[1]!.includes('【上下文已过半'), 'it does not nag again on the following turn');
});

test('C5-H08 wiring: after a nudge is delivered, the context must grow by a quarter window before the next one', async t => {
  const f = fixture(t);
  const seen: string[] = [];
  const responder = (ctx: {messages: unknown}) => { seen.push(JSON.stringify(ctx.messages)); return answer('ok'); };
  // Turn 1 ends at ~59k (nudge armed). Turn 2 delivers it. Turn 3 adds little (~61k): no re-arm.
  // Turn 4 adds a lot (~90k, more than a quarter window past 59k): re-armed.
  f.faux.setResponses([answer('ok'), responder, responder, responder, responder]);
  await f.send('abcdefgh '.repeat(25000));
  await f.send('second');
  assert.ok(!f.store.getState<HandoffMark>(HANDOFF_STATE_KEY(f.id)), 'delivered and not yet re-armed');
  const third = await f.send('third short');
  assert.ok(!f.store.getState<HandoffMark>(HANDOFF_STATE_KEY(f.id)), `a small growth does not nag again: ${JSON.stringify(third.usage)}`);
  assert.ok(!seen[1]!.includes('【上下文已过半'), 'turn 3 did not receive a nudge');
  await f.send('abcdefgh '.repeat(13000));
  assert.ok(f.store.getState<HandoffMark>(HANDOFF_STATE_KEY(f.id)), 'a quarter window of growth re-arms the nudge');
  await f.send('fifth');
  assert.ok(seen[3]!.includes('【上下文已过半'), 'turn 5 receives the second nudge');
  assert.ok(f.store.getState<HandoffMark>(HANDOFF_LAST_KEY(f.id)), 'the last-delivered reading is recorded');
});

test('C5-H09 wiring: a successful compaction clears the last-delivered reading, so the next crossing nudges afresh', async t => {
  const f = fixture(t);
  f.settings.compaction.enabled = false;
  f.faux.setResponses([answer('ok'), answer('ok'), answer('ok'), answer('summary'), answer('ok')]);
  await f.send('C5-H09 one'); await f.send('abcdefgh '.repeat(25000));   // ends at ~59k: armed
  assert.ok(f.store.getState<HandoffMark>(HANDOFF_STATE_KEY(f.id)), 'armed before the compaction');
  await f.engine.compact(f.id);                        // manual compaction succeeds
  assert.equal(f.store.getState(HANDOFF_LAST_KEY(f.id)), null, 'a compaction forgets the level the last nudge was delivered at');
  assert.equal(f.store.getState(HANDOFF_STATE_KEY(f.id)), null, 'and leaves nothing due: the context is now small');
});
