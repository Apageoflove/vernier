/**
 * Phase C / C1 — breaker 精简版（方案 v3 §12.4）。
 *
 * Red before C1 lands, green after. Nothing here may be weakened or skipped.
 *
 * What already exists (F:\harness\tmp\phaseC-forensics.md §C1) and must NOT regress:
 *   - `src/chat/round-progress.ts` fingerprints a round's diagnostics and pauses on "连续两轮出现相同断言或日志"
 *     (same-error signature) and on "连续三轮重新规划" (no new evidence, counted in ROUNDS).
 *   - `engine-tools.ts:156-159` and `:304-305` wire those pauses into the tool loop.
 *   - `stopBlocks` (3, Stop-hook reruns) and `consecutiveToolErrors` (2, prompt only) are DIFFERENT
 *     semantics and are deliberately NOT merged into the breaker.
 *
 * What C1 adds, each asserted below:
 *   1. consecutive timeouts — no counter exists anywhere (ABSENT)
 *   2. wall-clock "no new evidence for N minutes" — the existing check counts ROUNDS, not time (ABSENT)
 *   3. persistence to `<runtime>/chat/breaker.json` so a restart keeps the counts (ABSENT)
 *   4. a steer resets the breaker ("用户引导可复位") — no reset hook exists (ABSENT)
 *   5. the 2nd occurrence prompts, the 3rd is refused ("同错第 2 次提示、第 3 次被禁")
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-chat-breaker-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;

type BreakerCounters = {
  sameError: number;
  consecutiveTimeouts: number;
  lastEvidenceAt: number | null;
};

type BreakerState = {
  counters: BreakerCounters;
  /** What the breaker will do next: nothing, a prompt, or a refusal. */
  verdict: 'allow' | 'prompt' | 'refuse';
  reason: string;
};

type BreakerApi = {
  createBreaker: (options: { runtime: string; now?: () => number }) => {
    record: (input: { signature?: string; timedOut?: boolean; freshEvidence?: boolean }) => BreakerState;
    reset: (reason: string) => void;
    beginUserTurn: () => void;
    snapshot: () => BreakerState;
  };
};

async function load(): Promise<BreakerApi> {
  return await import('../../src/chat/breaker.ts') as unknown as BreakerApi;
}

function runtime() {
  const dir = join(root, `case-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('C1-01 src/chat/breaker.ts exports createBreaker', async () => {
  const mod = await load();
  assert.equal(typeof mod.createBreaker, 'function', 'breaker.ts must export createBreaker');
});

test('C1-02 the first occurrence of an error signature is allowed with no noise', async () => {
  const { createBreaker } = await load();
  const breaker = createBreaker({ runtime: runtime() });
  const state = breaker.record({ signature: 'assert-failed' });
  assert.equal(state.verdict, 'allow', 'one failure is normal; the breaker must stay out of the way');
});

test('C1-03 the second occurrence of the same signature prompts, the third refuses', async () => {
  const { createBreaker } = await load();
  const breaker = createBreaker({ runtime: runtime() });
  assert.equal(breaker.record({ signature: 'assert-failed' }).verdict, 'allow');
  const second = breaker.record({ signature: 'assert-failed' });
  assert.equal(second.verdict, 'prompt', '同错第 2 次提示');
  assert.match(second.reason, /assert-failed|相同|重复/, 'the prompt must say what repeated');
  const third = breaker.record({ signature: 'assert-failed' });
  assert.equal(third.verdict, 'refuse', '同错第 3 次被禁');
  assert.ok(third.reason.length > 0, 'a refusal must explain itself');
});

test('C1-04 a DIFFERENT signature starts its own count', async () => {
  const { createBreaker } = await load();
  const breaker = createBreaker({ runtime: runtime() });
  breaker.record({ signature: 'a' });
  breaker.record({ signature: 'a' });
  assert.equal(breaker.record({ signature: 'a' }).verdict, 'refuse');
  assert.equal(breaker.record({ signature: 'b' }).verdict, 'allow', 'a different error is new information, not a repeat');
});

test('C1-05 new evidence resets the same-error count', async () => {
  const { createBreaker } = await load();
  const dir = runtime();
  const breaker = createBreaker({ runtime: dir });
  breaker.record({ signature: 'a' });
  breaker.record({ signature: 'a' });
  assert.equal(breaker.snapshot().counters.sameError, 2, 'two occurrences are on record');
  breaker.record({ freshEvidence: true });
  assert.equal(breaker.snapshot().counters.sameError, 0, 'the count itself is zero, not merely masked by a forgotten signature');
  // What is on disk is what a restart will see: the reset must be in the persisted counters too.
  const onDisk = JSON.parse(readFileSync(join(dir, 'chat', 'breaker.json'), 'utf8')) as { counters: { sameError: number } };
  assert.equal(onDisk.counters.sameError, 0, 'the reset must be persisted');
  assert.equal(breaker.record({ signature: 'a' }).verdict, 'allow', '新证据复位');
});

test('C1-06 consecutive timeouts are counted separately and refuse on the third', async () => {
  const { createBreaker } = await load();
  const breaker = createBreaker({ runtime: runtime() });
  assert.equal(breaker.record({ timedOut: true }).verdict, 'allow');
  assert.equal(breaker.record({ timedOut: true }).verdict, 'prompt', 'two timeouts in a row is a pattern');
  const third = breaker.record({ timedOut: true });
  assert.equal(third.verdict, 'refuse', 'three timeouts in a row must stop the loop');
  assert.match(third.reason, /超时|timeout/i, 'the reason must name the cause');
});

test('C1-07 a successful round between timeouts resets the timeout count', async () => {
  const { createBreaker } = await load();
  const breaker = createBreaker({ runtime: runtime() });
  breaker.record({ timedOut: true });
  breaker.record({ timedOut: true });
  assert.equal(breaker.snapshot().counters.consecutiveTimeouts, 2);
  breaker.record({ freshEvidence: true });
  assert.equal(breaker.snapshot().counters.consecutiveTimeouts, 0, 'the timeout count itself is zero after progress');
  assert.equal(breaker.record({ timedOut: true }).verdict, 'allow', 'a timeout after real progress is not the same pattern');
});

test('C1-08 wall-clock staleness: no new evidence for N minutes refuses, and it is measured in TIME not rounds', async () => {
  const { createBreaker } = await load();
  const dir = runtime();
  let clock = 1_000_000;
  const breaker = createBreaker({ runtime: dir, now: () => clock });
  breaker.record({ freshEvidence: true });
  clock += 60_000; // 1 minute, still fresh
  assert.equal(breaker.record({}).verdict, 'allow', 'a quiet minute is not staleness');
  clock += 15 * 60_000; // 16 minutes total without new evidence
  const stale = breaker.record({});
  assert.equal(stale.verdict, 'refuse', 'N 分钟无新证据 must refuse');
  assert.match(stale.reason, /证据|evidence|分钟|minute/i, 'the reason must say the evidence went stale');
  // The existing round-based check would NOT have fired here: there was only one empty round.
  assert.equal(breaker.snapshot().counters.sameError, 0, 'staleness is its own counter, not a same-error repeat');
});

test('C1-09 a steer resets every counter', async () => {
  const { createBreaker } = await load();
  const dir = runtime();
  let clock = 1_000_000;
  const breaker = createBreaker({ runtime: dir, now: () => clock });
  breaker.record({ signature: 'a' });
  breaker.record({ signature: 'a' });
  breaker.record({ timedOut: true });
  breaker.record({ timedOut: true });
  assert.equal(breaker.record({ signature: 'a' }).verdict, 'refuse');
  breaker.reset('user_steer');
  const after = breaker.snapshot();
  assert.equal(after.counters.sameError, 0, '用户引导可复位');
  assert.equal(after.counters.consecutiveTimeouts, 0);
  assert.equal(breaker.record({ signature: 'a' }).verdict, 'allow', 'the breaker is genuinely reset, not just reported reset');
});

test('C1-10 state survives a restart through <runtime>/chat/breaker.json', async () => {
  const { createBreaker } = await load();
  const dir = runtime();
  const first = createBreaker({ runtime: dir });
  first.record({ signature: 'a' });
  first.record({ signature: 'a' });
  // A NEW breaker instance over the same runtime, as a restarted backend would create.
  const second = createBreaker({ runtime: dir });
  assert.equal(second.snapshot().counters.sameError, 2, '重启保留');
  assert.equal(second.record({ signature: 'a' }).verdict, 'refuse', 'the refusal survives the restart too');
  const file = join(dir, 'chat', 'breaker.json');
  assert.ok(readFileSync(file, 'utf8').length > 0, 'the state must be a readable file, not just memory');
});

test('C1-11 a corrupt or foreign breaker.json is ignored rather than crashing the backend', async () => {
  const { createBreaker } = await load();
  const dir = runtime();
  mkdirSync(join(dir, 'chat'), { recursive: true });
  writeFileSync(join(dir, 'chat', 'breaker.json'), '{ this is not json');
  const breaker = createBreaker({ runtime: dir });
  assert.equal(breaker.record({ signature: 'a' }).verdict, 'allow', 'a broken state file must not break the turn');
  // A well-formed file with impossible values must be clamped, not trusted.
  writeFileSync(join(dir, 'chat', 'breaker.json'), JSON.stringify({ counters: { sameError: -5, consecutiveTimeouts: 'x', lastEvidenceAt: 'soon' } }));
  const clamped = createBreaker({ runtime: dir });
  assert.equal(clamped.snapshot().counters.sameError, 0, 'negative counts are clamped to zero');
  assert.equal(clamped.snapshot().counters.consecutiveTimeouts, 0, 'non-numeric counts are clamped to zero');
});

test('C1-12 reset persists too, so a restart after a steer does not resurrect the old counts', async () => {
  const { createBreaker } = await load();
  const dir = runtime();
  const first = createBreaker({ runtime: dir });
  first.record({ signature: 'a' });
  first.record({ signature: 'a' });
  first.reset('user_steer');
  const second = createBreaker({ runtime: dir });
  assert.equal(second.snapshot().counters.sameError, 0, 'a reset that is not persisted is not a reset');
});

test('C1-13 the existing round-progress pauses still work and are not absorbed', async () => {
  // The breaker's own counters must not be what produces round-progress's pauses: those live in
  // round-progress.ts and keep their own wording. This test pins that both modules still exist.
  const roundProgress = await import('../../src/chat/round-progress.ts') as { RoundProgress?: unknown };
  assert.equal(typeof roundProgress.RoundProgress, 'function', 'round-progress.ts must keep RoundProgress');
  const progress = new (roundProgress.RoundProgress as new () => { finish: (r: unknown[]) => string | undefined })();
  const repeat = [{ toolName: 'powershell', isError: true, content: [{ type: 'text', text: 'same failure' }] }];
  assert.equal(progress.finish(repeat), undefined, 'one failure is not yet a stall');
  const stall = progress.finish(repeat);
  assert.match(String(stall), /连续两轮出现相同断言或日志/, 'the existing wording must survive C1');
});

// ---------------------------------------------------------------------------
// Engine wiring. round-progress.ts is rebuilt on every before_agent_start, so it cannot see a pattern that
// spans several user turns. That span is exactly what the breaker adds, so the wiring tests drive three
// separate turns with the same failing command and expect the third to be refused by the breaker.
// ---------------------------------------------------------------------------
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { isWindows } from '../helpers/platform.ts';

const shell = isWindows ? 'powershell' : 'bash';
const engineRoot = `${tmpRoot}/harness-chat-breaker-engine-` + process.pid;
mkdirSync(engineRoot, {recursive: true});
after(() => rmSync(engineRoot, {recursive: true, force: true}));
let engineCounter = 0;

type Faux = {faux: FauxProviderHandle; info: ModelInfo};
function fauxModel(): Faux {
  const faux = fauxProvider({provider: 'faux', api: 'faux', tokensPerSecond: 20000, models: [{id: 'm', input: ['text'], contextWindow: 128000}]});
  const info: ModelInfo = {id: 'faux/m', label: 'faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null};
  return {faux, info};
}
function catalog(model: Faux): ModelCatalog {
  return {
    list: () => [model.info], get: (id) => (id === model.info.id ? model.info : null), refresh: async () => [model.info],
    pick: () => model.info,
    register: async (runtime, id) => {
      if (id !== model.info.id) return undefined;
      (runtime as ModelRuntime).registerNativeProvider(model.faux.provider);
      return (runtime as ModelRuntime).getModel(model.info.providerId, 'm');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ok: true, detail: '', models: []}), start() {}, stop() {},
  };
}
function engineSetup() {
  const dir = join(engineRoot, `case-${++engineCounter}`);
  const project = join(dir, 'project');
  mkdirSync(project, {recursive: true});
  const runtime = join(dir, 'runtime');
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const model = fauxModel();
  const chat = createChatEngine({runtime, store, bus, models: catalog(model), settings: () => defaultSettings(), extensions: [], piRetryBaseMs: 5});
  const conversation = chat.createConversation({project, permission: 'full'});
  const events: ChatEvent[] = [];
  bus.subscribe((e) => {events.push(e);});
  return {dir, project, runtime, bus, store, engine: chat, conversation, faux: model.faux, events};
}
function waitTurnEnd(bus: ReturnType<typeof engineSetup>['bus'], turnId: string, ms = 30000): Promise<Turn> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {off(); reject(new Error('timed out waiting for turn end'));}, ms);
    const off = bus.subscribe((e) => {if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') {clearTimeout(timer); off(); resolve(e.turn);}});
  });
}

test('C1-14 wiring: the same failure across THREE user turns is refused on the third; round-progress alone would allow every one', async () => {
  const env = engineSetup();
  // Each user turn gets one tool call that fails identically, then the turn ends.
  const failing = () => fauxAssistantMessage(fauxToolCall(shell, {command: isWindows ? "throw 'same boom'" : 'echo same boom >&2; exit 1'}), {stopReason: 'toolUse'});
  const done = () => fauxAssistantMessage('本轮结束');
  env.faux.setResponses([failing(), done(), failing(), done(), failing(), done(), failing(), done()]);
  const first = await env.engine.send(env.conversation.id, {text: '第一次'});
  const t1 = await waitTurnEnd(env.bus, first.turnId);
  assert.equal(t1.status, 'done', JSON.stringify(t1.blocks));
  const second = await env.engine.send(env.conversation.id, {text: '第二次'});
  const t2 = await waitTurnEnd(env.bus, second.turnId);
  assert.equal(t2.status, 'done', 'the second occurrence is a prompt, not a stop: ' + JSON.stringify(t2.blocks));
  const third = await env.engine.send(env.conversation.id, {text: '第三次'});
  const t3 = await waitTurnEnd(env.bus, third.turnId);
  assert.equal(t3.status, 'aborted', 'the third occurrence must be refused by the breaker: ' + JSON.stringify(t3.blocks));
  const breakerPause = env.events.find((e) => e.type === 'hook_fired' && (e as {payload?: {hook?: string; outcome?: string}}).payload?.hook === 'Breaker');
  assert.ok(breakerPause, 'a Breaker pause must be visible as a hook_fired event');
  const persisted = JSON.parse(readFileSync(join(env.runtime, 'chat', 'breakers', env.conversation.id + '.json'), 'utf8')) as {counters: {sameError: number}};
  assert.equal(persisted.counters.sameError, 3, 'the refused count is what is on disk');
  await env.engine.close();
  env.store.db.close();
});

test('C1-15 wiring: a user steer delivered MID-TURN resets the breaker, so the next identical failure is allowed again', async () => {
  const env = engineSetup();
  const failing = () => fauxAssistantMessage(fauxToolCall(shell, {command: isWindows ? "throw 'same boom'" : 'echo same boom >&2; exit 1'}), {stopReason: 'toolUse'});
  const done = () => fauxAssistantMessage('本轮结束');
  // Turn 3 starts a slow command so the operator has a live run to steer into.
  const slow = isWindows ? 'Start-Sleep -Milliseconds 2500' : 'sleep 2.5';
  env.faux.setResponses([failing(), done(), failing(), done(), fauxAssistantMessage(fauxToolCall(shell, {command: slow}), {stopReason: 'toolUse'}), done()]);
  const first = await env.engine.send(env.conversation.id, {text: '第一次'});
  await waitTurnEnd(env.bus, first.turnId);
  const second = await env.engine.send(env.conversation.id, {text: '第二次'});
  await waitTurnEnd(env.bus, second.turnId);
  const third = await env.engine.send(env.conversation.id, {text: '第三次'});
  // Wait for the slow command to be running, then steer into it.
  await new Promise<void>((resolve) => {
    const off = env.bus.subscribe((e) => { if (e.type === 'block' && e.block.kind === 'tool' && e.block.status === 'running') { off(); resolve(); } });
  });
  await env.engine.send(env.conversation.id, {text: '换个思路：请先检查路径'});
  const file = join(env.runtime, 'chat', 'breakers', env.conversation.id + '.json');
  const deadline = Date.now() + 10000;
  while (!existsSync(file) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(file), 'the breaker state file exists');
  let afterSteer: {counters: {sameError: number}; lastResetReason?: string} | undefined;
  while (Date.now() < deadline) {
    afterSteer = JSON.parse(readFileSync(file, 'utf8')) as typeof afterSteer;
    if (afterSteer?.counters.sameError === 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(afterSteer?.counters.sameError, 0, 'a steer must zero the same-error count on disk');
  assert.equal(afterSteer?.lastResetReason, 'user_steer');
  await waitTurnEnd(env.bus, third.turnId);
  await env.engine.close();
  env.store.db.close();
});

/** Check the actual shell reply and the on-disk state before another turn can change either. */
function shellTimeoutEvidence(env: ReturnType<typeof engineSetup>, turn: Turn, seconds: number) {
  const tools = turn.blocks.filter(block => block.kind === 'tool');
  assert.equal(tools.length, 1, JSON.stringify(turn.blocks));
  const [tool] = tools;
  assert.ok(tool);
  assert.equal(tool.name, shell);
  assert.equal(tool.status, 'error', tool.result);
  assert.ok(tool.result.includes(`Command timed out after ${seconds} seconds`), tool.result);
  assert.ok(tool.endedAt);
  const elapsedMs = Date.parse(tool.endedAt) - Date.parse(tool.startedAt);
  const persisted: {counters: BreakerCounters} = JSON.parse(readFileSync(join(env.runtime, 'chat', 'breakers', env.conversation.id + '.json'), 'utf8'));
  assert.equal(persisted.counters.sameError, 0, 'a shell timeout must not count as a repeated error');
  return {persisted, elapsedMs};
}

/** Run a real command long enough that only the requested tool deadline should end it. */
function timingOut(timeout: number) {
  const command = isWindows ? 'Start-Sleep -Seconds 30' : 'sleep 30';
  return fauxAssistantMessage(fauxToolCall(shell, {command, timeout}), {stopReason: 'toolUse'});
}

test('C1-16 wiring: three shell timeouts across user turns are refused on the third by the TIMEOUT counter, not the signature', async () => {
  const env = engineSetup();
  try {
    const done = () => fauxAssistantMessage('本轮结束');
    // Leave headroom for Windows process-tree teardown within the unchanged test deadline.
    env.faux.setResponses([timingOut(0.125), done(), timingOut(0.25), done(), timingOut(0.375), done(), timingOut(1), done()]);
    const first = await env.engine.send(env.conversation.id, {text: '第一次'});
    const t1 = await waitTurnEnd(env.bus, first.turnId, 60000);
    assert.equal(t1.status, 'done', JSON.stringify(t1.blocks));
    assert.equal(shellTimeoutEvidence(env, t1, 0.125).persisted.counters.consecutiveTimeouts, 1);
    const second = await env.engine.send(env.conversation.id, {text: '第二次'});
    const t2 = await waitTurnEnd(env.bus, second.turnId, 60000);
    assert.equal(t2.status, 'done', 'the second timeout is a prompt, not a stop: ' + JSON.stringify(t2.blocks));
    assert.equal(shellTimeoutEvidence(env, t2, 0.25).persisted.counters.consecutiveTimeouts, 2);
    const third = await env.engine.send(env.conversation.id, {text: '第三次'});
    const t3 = await waitTurnEnd(env.bus, third.turnId, 60000);
    assert.equal(t3.status, 'aborted', 'the third consecutive timeout must be refused: ' + JSON.stringify(t3.blocks));
    const {persisted} = shellTimeoutEvidence(env, t3, 0.375);
    assert.equal(persisted.counters.consecutiveTimeouts, 3, 'the timeout counter, not the signature counter, is what refused');
    const pause = env.events.find((e) => e.type === 'hook_fired' && (e as {payload?: {hook?: string}}).payload?.hook === 'Breaker');
    assert.ok(pause, 'a Breaker pause must be visible');
    assert.ok(env.faux.getPendingResponseCount() >= 2, 'the spare fourth shell call must remain unused');
  } finally {
    try { await env.engine.close(); } finally { env.store.db.close(); }
  }
});

test('C1-16 real one-second shell timeout waits the full second and records one timeout', async () => {
  const env = engineSetup();
  try {
    env.faux.setResponses([timingOut(1), fauxAssistantMessage('本轮结束')]);
    const sent = await env.engine.send(env.conversation.id, {text: '等待一秒超时'});
    const turn = await waitTurnEnd(env.bus, sent.turnId);
    assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
    assert.equal(turn.blocks.some(block => block.kind === 'error'), false, JSON.stringify(turn.blocks));
    const {persisted, elapsedMs} = shellTimeoutEvidence(env, turn, 1);
    assert.ok(elapsedMs >= 1000, `shell timed out early after ${elapsedMs} ms`);
    assert.equal(persisted.counters.consecutiveTimeouts, 1);
  } finally {
    try { await env.engine.close(); } finally { env.store.db.close(); }
  }
});

test('manual continuation after 1619 minutes starts a fresh active interval without forgiving failed attempts',async()=>{
  const {createBreaker}=await load();
  let now=10_000;
  const b=createBreaker({runtime:runtime(),now:()=>now});
  b.record({freshEvidence:true});
  b.record({signature:'one'});
  now+=1619*60_000;
  assert.equal(b.snapshot().verdict,'refuse');
  b.beginUserTurn();
  assert.equal(b.snapshot().verdict,'allow');
  assert.equal(b.snapshot().counters.sameError,1);
  assert.equal(b.snapshot().counters.lastEvidenceAt,10_000);
  now+=15*60_000;
  assert.equal(b.record({}).verdict,'refuse');
});
