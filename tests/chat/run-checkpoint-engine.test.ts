/**
 * Phase F / F2: the engine side of the run-level checkpoint.
 *
 * `run-checkpoint.test.ts` pins the pure module (records, recovery decisions). This file pins the wiring:
 * the engine writes the record at every phase transition, clears it when the turn ends, and on a restart
 * reads what the previous process left and tells the session what it found, without re-running anything.
 *
 * Red before the wiring lands, green after. Nothing here may be weakened or skipped.
 *
 * Invariants (v3-plan-doc-1.md §F2):
 *  - F2-E01: a running turn has a record on disk whose phase follows the turn (streaming → tool_running → streaming),
 *    and the record is gone once the turn ends.
 *  - F2-E02: an open approval puts the record in `awaiting_approval` with the approval id; the decision moves it back.
 *  - F2-E03: an open question puts the record in `awaiting_answer`.
 *  - F2-E04: on restart, a `tool_running` record with a write call and no live owner becomes a run-level notice on the
 *    recovered turn that says the call was interrupted by the restart; nothing is re-run; the record is cleared.
 *  - F2-E05: on restart, `awaiting_approval` is reported with the token marked invalid: a token never survives the
 *    process that issued it, and it is never upgraded.
 *  - F2-E06: a record whose owner is still alive is left alone.
 *  - F2-E07: on restart, `streaming` is reported as interrupted while producing output; nothing is sent.
 *  - F2-E08: a record that cannot be written never takes the turn down with it.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, Conversation, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import { RESTART_NOTICE } from '../../src/chat/run-checkpoint.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

type Phase = 'streaming' | 'tool_running' | 'awaiting_approval' | 'awaiting_answer';
type Record_ = {
  runId: string; sessionId: string; turnId: string; phase: Phase; backendId: string;
  activeToolCalls: Array<{ toolCallId: string; toolName: string; kind: 'read' | 'write' | 'shell'; startedAt: string; remoteJobId?: string }>;
  pendingApprovalIds: string[]; lastCommittedMessageId: string | null; updatedAt: string; pid?: number;
};

function seedModels(provider: ReturnType<typeof fauxProvider>['provider']): ModelCatalog {
  const info: ModelInfo = {id: 'fake/a', label: 'a', providerId: 'fake', api: 'openai-completions', source: 'custom', reasoning: false, toolCall: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null};
  return {list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async (r, id) => { assert.ok(r instanceof ModelRuntime); r.registerNativeProvider(provider); return r.getModel('fake', id.split('/')[1]!); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {}, testProvider: async () => ({ok: true, detail: '', models: []}), start() {}, stop() {}};
}

/** Tools that record their calls without touching anything: the record must follow the tool lifecycle, not the filesystem.
 * `ask_user` is deliberately NOT shadowed: the question path under test is the engine's own. */
function inertTools(executed: string[]) {
  return {name: 'inert-tools', tools: () => (['read', 'write', 'powershell'] as const).map((name) => ({
    name, label: name, description: 'Record calls only', parameters: Type.Object({path: Type.Optional(Type.String()), content: Type.Optional(Type.String()), command: Type.Optional(Type.String()), question: Type.Optional(Type.String())}),
    async execute(id: string) { executed.push(`${name}:${id}`); return {content: [{type: 'text' as const, text: 'fixture response'}], details: {}}; },
  }))};
}

type Fixture = {
  dir: string; runtime: string; project: string; id: string; store: ReturnType<typeof openChatStore>; settings: ReturnType<typeof defaultSettings>; faux: ReturnType<typeof fauxProvider>; engine: ReturnType<typeof createChatEngine>;
  events: ChatEvent[]; executed: string[]; record: (turnId: string) => Record_ | null; waitTurnEnd: (turnId: string, ms?: number) => Promise<Turn>;
  close: () => Promise<void>; cleanups: Array<() => Promise<void> | void>;
};

function fixture(t: TestContext, permission: 'full' | 'ask' = 'full'): Fixture {
  const dir = mkdtempSync(join(tmpRoot, 'run-checkpoint-engine-'));
  const project = join(dir, 'project'); mkdirSync(project);
  writeFileSync(join(project, 'README.md'), '# fixture\n');
  const runtime = join(dir, 'runtime');
  const store = openChatStore(runtime), settings = defaultSettings();
  const bus = createEventBus({runtime});
  const faux = fauxProvider({provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{id: 'a', contextWindow: 128000}]});
  const executed: string[] = [];
  const engine = createChatEngine({runtime, store, settings: () => settings, models: seedModels(faux.provider), bus, extensions: [inertTools(executed)], piRetryBaseMs: 2});
  const {id} = engine.createConversation({project, permission, modelId: 'fake/a'});
  const events: ChatEvent[] = [];
  bus.subscribe((e) => { events.push(e); });
  // A test that opens a second engine on the same runtime closes this one itself. Cleanups run in reverse
  // registration order and the directory is removed last, so no handle outlives the removal.
  const cleanups: Array<() => Promise<void> | void> = [];
  let closed = false;
  const closeFixture = async () => { if (closed) return; closed = true; try { await engine.close(); } catch { /* already closed by the test */ } try { store.db.close(); } catch { /* already closed by the test */ } };
  t.after(async () => {
    await closeFixture();
    for (const step of cleanups.reverse()) await step();
    rmSync(dir, {recursive: true, force: true, maxRetries: 12, retryDelay: 150});
  });
  const record = (turnId: string): Record_ | null => {
    const file = join(runtime, 'runs', `${turnId}.json`);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8')) as Record_;
  };
  const waitTurnEnd = (turnId: string, ms = 30000) => new Promise<Turn>((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for turn end')); }, ms);
    const off = bus.subscribe((e) => { if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') { clearTimeout(timer); off(); resolve(e.turn); } });
  });
  return {dir, runtime, project, id, store, settings, faux, engine, events, executed, record, waitTurnEnd, close: closeFixture, cleanups};
}

test('F2-E01 the record follows the turn: streaming while the model talks, tool_running while a call runs, gone when the turn ends', {timeout: 60000}, async t => {
  const f = fixture(t);
  // The record is read from inside the tool, while the call is in flight: that is the only moment it must say tool_running.
  // Exactly one turn runs in this fixture, so the one record on disk is this turn's.
  const probe = {name: 'probe', tools: () => [{name: 'probe', label: 'probe', description: 'reads the record', parameters: Type.Object({}),
    async execute() {
      const [name] = readdirSync(join(f.runtime, 'runs')).filter((n) => n.endsWith('.json'));
      probeResult.record = name ? (JSON.parse(readFileSync(join(f.runtime, 'runs', name), 'utf8')) as Record_) : null;
      return {content: [{type: 'text' as const, text: 'probed'}], details: {}};
    }}]};
  const probeResult: {record: Record_ | null} = {record: null};
  // A second engine on the same runtime is what a restart looks like; the fixture's engine is closed first.
  await f.close();
  const store = openChatStore(f.runtime), bus = createEventBus({runtime: f.runtime});
  const engine = createChatEngine({runtime: f.runtime, store, settings: () => defaultSettings(), models: seedModels(f.faux.provider), bus, extensions: [probe], piRetryBaseMs: 2});
  f.cleanups.push(async () => { try { await engine.close(); } catch { /* closed by the test */ } try { store.db.close(); } catch { /* closed by the test */ } });
  const {id} = engine.createConversation({project: f.project, permission: 'full', modelId: 'fake/a'});
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('probe', {}, {id: 'probe-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  const {turnId} = await engine.send(id, {text: 'run the probe'});
  assert.equal(f.record(turnId)?.phase, 'streaming', 'a running turn has a record in streaming before any tool runs');
  const turn = await new Promise<Turn>((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error('timed out')); }, 30000);
    const stop = bus.subscribe((e) => { if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') { clearTimeout(timer); stop(); resolve(e.turn); } });
  });
  assert.notEqual(turn.status, 'error', JSON.stringify(turn.blocks));
  assert.ok(probeResult.record, 'the probe ran and found the record');
  const toolRunningSeen = probeResult.record!;
  assert.equal(toolRunningSeen.phase, 'tool_running');
  assert.deepEqual(toolRunningSeen.activeToolCalls.map((c) => [c.toolCallId, c.toolName, c.kind]), [['probe-1', 'probe', 'read']]);
  assert.equal(toolRunningSeen.pid, process.pid, 'the record names the process that wrote it');
  assert.equal(toolRunningSeen.backendId, 'local');
  assert.equal(f.record(turnId), null, 'the record is cleared when the turn ends');
  assert.ok(!existsSync(join(f.runtime, 'runs', `${turnId}.json`)));
});

test('F2-E02 an open approval is on the record with its id; the decision moves the record back', {timeout: 60000}, async t => {
  const f = fixture(t, 'ask');
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  // With no allowlist every shell command asks, so `echo` is a real approval.
  f.settings.commandAllowlist = [];
  // The approval block is persisted before the workbench can act on it, so poll the record file once the
  // conversation says awaiting-approval.
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shell, {command: 'echo not-allowlisted'}, {id: 'needs-approval'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'),
    fauxAssistantMessage('done'),
    fauxAssistantMessage('done'),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: 'needs approval'});
  const deadline = Date.now() + 20000;
  let seen: Record_ | null | undefined;
  while (Date.now() < deadline) {
    if (f.store.getConversation(f.id)?.lastStatus === 'awaiting-approval') { seen = f.record(turnId); break; }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(seen, 'the record exists while the approval is open');
  assert.equal(seen!.phase, 'awaiting_approval');
  assert.equal(seen!.pendingApprovalIds.length, 1, 'exactly one pending approval');
  const approval = f.store.getTurn(turnId)!.blocks.find((b) => b.kind === 'approval' && b.decision === 'pending');
  assert.ok(approval?.kind === 'approval');
  assert.deepEqual(seen!.pendingApprovalIds, [approval.approvalId], 'the record names the pending approval');
  f.engine.resolveApproval(approval.approvalId, 'allow');
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.equal(f.record(turnId), null, 'cleared at turn end');
  assert.deepEqual(f.executed.filter((x) => x.endsWith(':needs-approval')), [`${shell}:needs-approval`], 'the approved call ran exactly once');
});

test('F2-E03 an open question puts the record in awaiting_answer; the answer moves it back', {timeout: 60000}, async t => {
  const f = fixture(t);
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('ask_user', {question: 'continue?'}, {id: 'q1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage(fauxToolCall('read', {path: 'README.md'}, {id: 'r1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'),
    fauxAssistantMessage('done'),
    fauxAssistantMessage('done'),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: 'ask me'});
  const deadline = Date.now() + 20000;
  let seen: Record_ | null | undefined;
  while (Date.now() < deadline) {
    if (f.store.getConversation(f.id)?.lastStatus === 'awaiting-answer') { seen = f.record(turnId); break; }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(seen, 'the record exists while the question is open');
  assert.equal(seen!.phase, 'awaiting_answer');
  assert.deepEqual(seen!.activeToolCalls.map((c) => [c.toolName, c.kind]), [['ask_user', 'read']], 'the ask_user call is on the record as the one in flight; no other tool is');
  const reply = await f.engine.send(f.id, {text: 'yes'});
  assert.equal(reply.turnId, turnId, 'the answer continues the same turn');
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.equal(f.record(turnId), null);
});

/** Seed the store the way a crash leaves it: a running turn, plus a run record under <runtime>/runs. */
type CrashRecord = Pick<Record_, 'phase' | 'activeToolCalls' | 'pendingApprovalIds' | 'lastCommittedMessageId'> & {pid?: number};
function seedCrash(runtime: string, project: string, record: CrashRecord, blocks: TurnBlock[] = []) {
  const seed = openChatStore(runtime);
  const now = new Date().toISOString();
  const turnId = randomUUID();
  const conv: Conversation = {id: 'crashed', project, title: '崩溃前', modelId: 'fake/a', mode: 'chat', permission: 'full', thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: now, updatedAt: now, lastStatus: 'running', unread: false};
  seed.saveConversation(conv);
  const turn: Turn = {id: turnId, conversationId: conv.id, status: 'running', startedAt: now, endedAt: null, userText: 'work', attachments: [], modelId: 'fake/a', usage: null, undone: false, blocks};
  seed.saveTurn(turn);
  seed.db.close();
  mkdirSync(join(runtime, 'runs'), {recursive: true});
  writeFileSync(join(runtime, 'runs', `${turnId}.json`), JSON.stringify({runId: turnId, sessionId: conv.id, turnId, backendId: 'local', updatedAt: now, ...record}));
  return {conversationId: conv.id, turnId};
}

function restart(f: Fixture) {
  const store = openChatStore(f.runtime), bus = createEventBus({runtime: f.runtime});
  const engine = createChatEngine({runtime: f.runtime, store, settings: () => defaultSettings(), models: seedModels(f.faux.provider), bus, extensions: [inertTools([])], piRetryBaseMs: 2});
  const close = async () => { try { await engine.close(); } catch { /* closed by the test */ } try { store.db.close(); } catch { /* closed by the test */ } };
  const recovered = new Promise<unknown[]>((resolve) => { const off = bus.subscribe((e) => { if (e.type === 'run_recovered') { off(); resolve(e.runs); } }); });
  // The run records are decided in the constructor's first microtasks; `settled` is awaited before the store is read.
  const settled = new Promise<void>((resolve) => setImmediate(resolve));
  return {store, bus, engine, close, recovered, settled};
}

test('F2-E04 restart: a tool_running record with a write call and no live owner becomes a run-level notice; nothing is re-run; the record is cleared', {timeout: 60000}, async t => {
  const f = fixture(t);
  await f.close();
  const now = new Date().toISOString();
  const writeId = randomUUID();
  const {conversationId, turnId} = seedCrash(f.runtime, f.project, {
    phase: 'tool_running',
    activeToolCalls: [{toolCallId: writeId, toolName: 'write', kind: 'write', startedAt: now}],
    pendingApprovalIds: [], lastCommittedMessageId: null,
    // No pid: the owner is gone.
  }, [{kind: 'tool', id: `tool:${writeId}`, name: 'write', args: {path: 'README.md'}, status: 'running', result: '', startedAt: now, endedAt: null}]);
  const {store, engine, close, settled} = restart(f);
  f.cleanups.push(close);
  await settled;
  const turn = store.getTurn(turnId);
  assert.ok(turn);
  assert.equal(turn.status, 'aborted', 'engine-recovery still aborts the turn');
  assert.equal(turn.outcome, 'unconfirmed', 'engine-recovery still marks the write as unconfirmed');
  const notice = turn.blocks.find((b) => b.kind === 'notice' && b.id === 'notice:run-recovered');
  assert.ok(notice?.kind === 'notice', 'the run-level recovery is reported on the turn');
  assert.match(notice.text, new RegExp(RESTART_NOTICE));
  assert.match(notice.text, /interrupted_by_restart/);
  assert.match(notice.text, /write/);
  assert.match(notice.text, new RegExp(writeId));
  assert.ok(!turn.blocks.some((b) => b.kind === 'notice' && b.id === 'notice:recovered' && !/中断/.test(b.text)), 'the turn-level recovery notice is intact');
  assert.ok(!existsSync(join(f.runtime, 'runs', `${turnId}.json`)), 'the record is cleared once recovered');
  assert.equal(store.getConversation(conversationId)?.lastStatus, 'idle');
});

test('F2-E05 restart: awaiting_approval is reported with the token marked invalid, never upgraded', {timeout: 60000}, async t => {
  const f = fixture(t);
  await f.close();
  const now = new Date().toISOString();
  const approvalId = randomUUID();
  const {turnId} = seedCrash(f.runtime, f.project, {
    phase: 'awaiting_approval', activeToolCalls: [], pendingApprovalIds: [approvalId], lastCommittedMessageId: null,
  }, [{kind: 'approval', id: `approval:${approvalId}`, approvalId, toolName: 'powershell', summary: 'git push', decision: 'pending'}]);
  const {store, engine, close, settled} = restart(f);
  f.cleanups.push(close);
  await settled;
  const turn = store.getTurn(turnId);
  assert.equal(turn?.status, 'aborted');
  const approval = turn!.blocks.find((b) => b.kind === 'approval');
  assert.equal(approval?.decision, 'interrupted', 'engine-recovery still marks the card interrupted');
  const notice = turn!.blocks.find((b) => b.kind === 'notice' && b.id === 'notice:run-recovered');
  assert.ok(notice?.kind === 'notice');
  assert.match(notice.text, /awaiting_approval/);
  assert.match(notice.text, new RegExp(approvalId));
  assert.match(notice.text, /令牌无效|token.*invalid/i);
  assert.doesNotMatch(notice.text, /令牌有效|token valid/i);
  assert.ok(!existsSync(join(f.runtime, 'runs', `${turnId}.json`)));
});

test('F2-E06 restart: a record whose owner is still alive is left alone', {timeout: 60000}, async t => {
  const f = fixture(t);
  await f.close();
  const now = new Date().toISOString();
  const {turnId} = seedCrash(f.runtime, f.project, {
    phase: 'streaming', activeToolCalls: [], pendingApprovalIds: [], lastCommittedMessageId: null, pid: process.pid,
  });
  const {store, engine, close, recovered} = restart(f);
  f.cleanups.push(close);
  // The recovery ran (the event is emitted for the records it looked at) and decided nothing about this one.
  const runs = await recovered;
  assert.deepEqual(runs, [], 'the live owner\'s record produced no recovery decision');
  const turn = store.getTurn(turnId);
  assert.ok(turn);
  assert.ok(!turn.blocks.some((b) => b.kind === 'notice' && b.id === 'notice:run-recovered'), 'no run-level notice for a live owner');
  assert.ok(existsSync(join(f.runtime, 'runs', `${turnId}.json`)), 'the record is kept for its owner');
});

test('F2-E07 restart: streaming is reported as interrupted while producing output, and nothing is sent', {timeout: 60000}, async t => {
  const f = fixture(t);
  await f.close();
  const {conversationId, turnId} = seedCrash(f.runtime, f.project, {
    phase: 'streaming', activeToolCalls: [], pendingApprovalIds: [], lastCommittedMessageId: null,
  });
  const {store, engine, close, settled} = restart(f);
  f.cleanups.push(close);
  await settled;
  const turn = store.getTurn(turnId);
  assert.equal(turn?.status, 'aborted');
  const notice = turn!.blocks.find((b) => b.kind === 'notice' && b.id === 'notice:run-recovered');
  assert.ok(notice?.kind === 'notice');
  assert.match(notice.text, /streaming/);
  assert.match(notice.text, /生成回答/);
  assert.equal(store.getConversation(conversationId)?.lastStatus, 'idle');
  assert.ok(!f.executed.some((x) => x.startsWith('read:')), 'no tool ran on the operator\'s behalf');
  assert.equal(engine.isBusy?.(conversationId), false, 'nothing was started');
});

test('F2-E08 a record that cannot be written never takes the turn down', {timeout: 60000}, async t => {
  const f = fixture(t);
  await f.close();
  // Make <runtime>/runs a FILE, so creating the directory for the record fails on every write.
  writeFileSync(join(f.runtime, 'runs'), 'not a directory');
  const store = openChatStore(f.runtime), bus = createEventBus({runtime: f.runtime});
  const executed: string[] = [];
  const engine = createChatEngine({runtime: f.runtime, store, settings: () => defaultSettings(), models: seedModels(f.faux.provider), bus, extensions: [inertTools(executed)], piRetryBaseMs: 2});
  f.cleanups.push(async () => { try { await engine.close(); } catch { /* closed by the test */ } try { store.db.close(); } catch { /* closed by the test */ } });
  const {id} = engine.createConversation({project: f.project, permission: 'full', modelId: 'fake/a'});
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', {path: 'README.md'}, {id: 'r1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  const {turnId} = await engine.send(id, {text: 'still runs'});
  const turn = await new Promise<Turn>((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error('timed out')); }, 30000);
    const stop = bus.subscribe((e) => { if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') { clearTimeout(timer); stop(); resolve(e.turn); } });
  });
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.deepEqual(executed, ['read:r1'], 'the tool ran once');
  assert.ok(!turn.blocks.some((b) => b.kind === 'error'), 'the failure to checkpoint is not the turn\'s failure');
});
