/**
 * Phase F / F3: the engine side of the execution backend.
 *
 * `tests/execution/backend.test.ts` pins the backends themselves and the shell-tool wrapper. This file pins the
 * wiring inside the engine: which backend a command runs on, what the run record says about it, and — the part
 * that matters most — that a backend sits *behind* every safety layer and can never stand in for one.
 *
 * Red before the wiring lands, green after. Nothing here may be weakened or skipped.
 *
 * Invariants (F0 forensics H3/H5; the Phase F / F3 brief):
 *  - F3-E01: the shell tool runs on the backend the engine was given; the record names that backend's id and the
 *    remote job id, so a restart knows what it could ask about.
 *  - F3-E02: a backend is reached only after the permission verdict, the A3 merge gate and the A4 secret scan.
 *    A granted approval does not open A3, and a staged credential never reaches the backend.
 *  - F3-E03: a backend cannot approve anything. A command that needs approval waits for the operator even though
 *    the backend would happily run it, and a refusal never runs.
 *  - F3-E04: after a restart, a record naming a non-local backend with a live remote job is re-attachable; a dead
 *    job is `interrupted_by_restart`. Nothing is ever re-run.
 *  - F3-E05: without a backend the engine still runs commands locally, and the record says `local`.
 *  - F3-E06: the record names the backend that owns the calls. A backend swapped into the option mid-turn never
 *    takes over the running session and is never recorded as the owner of calls it did not run.
 *  - F3-E07: the same holds for the bash branch of the shell tool, not only the PowerShell one.
 *  - F3-E08: on restart, a record naming a backend this engine was not given is never asked — even when the
 *    backend that is here happens to hold that job id — and a backend that cannot answer is never guessed alive.
 *  - F3-E09: a child session runs where its parent session is bound, not where the option points now.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { devNull } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ChatExtension, Conversation, ConversationContext, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import type { ExecutionBackend } from '../../src/execution/backend.ts';
import { gitDirectoryArgs } from '../../src/platform.ts';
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

const shellName = process.platform === 'win32' ? 'powershell' : 'bash';

function seedModels(provider: ReturnType<typeof fauxProvider>['provider'], onRegister?: () => void): ModelCatalog {
  const info: ModelInfo = {id: 'fake/a', label: 'a', providerId: 'fake', api: 'openai-completions', source: 'custom', reasoning: false, toolCall: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null};
  return {list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async (r, id) => { assert.ok(r instanceof ModelRuntime); r.registerNativeProvider(provider); onRegister?.(); return r.getModel('fake', id.split('/')[1]!); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {}, testProvider: async () => ({ok: true, detail: '', models: []}), start() {}, stop() {}};
}

/** A read tool that records nothing and touches nothing. */
const readTool = {name: 'inert-read', tools: () => [{name: 'read', label: 'read', description: 'Record calls only',
  parameters: Type.Object({path: Type.Optional(Type.String())}),
  async execute() { return {content: [{type: 'text' as const, text: 'fixture response'}], details: {}}; }}]};

/** A backend that records every call it is handed and answers from a script. No network, no host. */
type FakeBackend = ExecutionBackend & {
  calls: Array<{command: string; directory: string}>;
  alive: Set<string>;
  attaches: string[];
  kills: string[];
  /** Runs inside `exec`, while the call is in flight. */
  onExec: (() => void) | null;
};

function fakeBackend(id: string): FakeBackend {
  const calls: Array<{command: string; directory: string}> = [];
  const alive = new Set<string>();
  const attaches: string[] = [];
  const kills: string[] = [];
  const backend: FakeBackend = {
    id, calls, alive, attaches, kills, onExec: null,
    async exec(command, directory, options) {
      calls.push({command, directory});
      const jobId = `${id}:job-${calls.length}`;
      alive.add(jobId);
      // The contract a backend that owns remote jobs honours: the id is reported while the call is in flight.
      options.onJobStart?.(jobId);
      options.onData(Buffer.from(`ran on ${id}\n`));
      backend.onExec?.();
      return {exitCode: 0, jobId};
    },
    async kill(jobId: string) { kills.push(jobId); alive.delete(jobId); },
    async attachJob(jobId: string) { attaches.push(jobId); return {alive: alive.has(jobId), jobId}; },
  };
  return backend;
}

type Fixture = {
  dir: string; runtime: string; project: string; id: string;
  store: ReturnType<typeof openChatStore>; settings: ReturnType<typeof defaultSettings>;
  faux: ReturnType<typeof fauxProvider>; engine: ReturnType<typeof createChatEngine>; bus: ReturnType<typeof createEventBus>;
  record: (turnId: string) => Record_ | null;
  waitTurnEnd: (turnId: string, ms?: number) => Promise<Turn>;
  cleanups: Array<() => Promise<void> | void>;
  close: () => Promise<void>;
};

function fixture(t: TestContext, backend: ExecutionBackend | (() => ExecutionBackend | undefined) | undefined, permission: 'full' | 'ask' = 'full', shell: 'powershell' | 'bash' = shellName, extensions: ChatExtension[] = [readTool], onRegister?: () => void): Fixture {
  const dir = mkdtempSync(join(tmpRoot, 'backend-engine-'));
  const project = join(dir, 'project'); mkdirSync(project);
  writeFileSync(join(project, 'README.md'), '# fixture\n');
  const runtime = join(dir, 'runtime');
  const store = openChatStore(runtime), settings = defaultSettings();
  settings.shell = shell;
  const bus = createEventBus({runtime});
  const faux = fauxProvider({provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{id: 'a', contextWindow: 128000}]});
  const resolve = typeof backend === 'function' ? backend : backend ? () => backend : undefined;
  const engine = createChatEngine({runtime, store, settings: () => settings, models: seedModels(faux.provider, onRegister), bus,
    extensions, piRetryBaseMs: 2, ...(resolve ? {executionBackend: resolve} : {})});
  const {id} = engine.createConversation({project, permission, modelId: 'fake/a'});
  const cleanups: Array<() => Promise<void> | void> = [];
  let closed = false;
  const closeFixture = async () => { if (closed) return; closed = true; try { await engine.close(); } catch { /* already closed */ } try { store.db.close(); } catch { /* already closed */ } };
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
  return {dir, runtime, project, id, store, settings, faux, engine, bus, record, waitTurnEnd, cleanups, close: closeFixture};
}

/** Wait until the conversation reports `status`, then return. Throws when it never does. */
async function untilStatus(f: Fixture, status: string, ms = 20000): Promise<void> {
  const deadline = Date.now() + ms;
  while (f.store.getConversation(f.id)?.lastStatus !== status) {
    if (Date.now() > deadline) throw new Error(`conversation never reached ${status} (is ${f.store.getConversation(f.id)?.lastStatus})`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The pending approval card of this conversation, if any. */
function pendingCard(f: Fixture) {
  return f.store.listTurns(f.id).flatMap((turn) => turn.blocks).find((b) => b.kind === 'approval' && b.decision === 'pending');
}

/** Answer every approval card this fixture raises, so a gate that sits *after* the approval is still reached. */
function answerApprovals(f: Fixture, decision: 'allow' | 'deny') {
  const off = f.bus.subscribe((e) => {
    if (e.type !== 'block' || e.block.kind !== 'approval' || e.block.decision !== 'pending') return;
    const {approvalId} = e.block;
    queueMicrotask(() => { try { f.engine.resolveApproval(approvalId, decision); } catch { /* the card was already settled */ } });
  });
  f.cleanups.push(off);
  return off;
}

test('F3-E01 the shell tool runs on the injected backend; the record names its id and the remote job id', {timeout: 60000}, async t => {
  const backend = fakeBackend('ssh:sandbox-a');
  const f = fixture(t, backend);
  let turnId = '';
  const inFlight: Record_[] = [];
  backend.onExec = () => { inFlight.push(f.record(turnId)!); };
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'echo remote'}, {id: 'sh-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  ({turnId} = await f.engine.send(f.id, {text: 'run on the sandbox'}));
  const turn = await f.waitTurnEnd(turnId);
  assert.notEqual(turn.status, 'error', JSON.stringify(turn.blocks));
  assert.equal(backend.calls.length, 1, 'the injected backend ran the command, not the local shell');
  assert.match(backend.calls[0]!.command, /echo remote/);
  const during = inFlight[0];
  assert.ok(during, 'the record was readable while the call was in flight');
  assert.equal(during.phase, 'tool_running');
  assert.equal(during.backendId, 'ssh:sandbox-a', 'the record names the backend that owns the call');
  assert.deepEqual(during.activeToolCalls.map((c) => [c.toolName, c.kind, c.remoteJobId]), [[shellName, 'shell', 'ssh:sandbox-a:job-1']]);
  assert.equal(f.record(turnId), null, 'cleared at turn end');
});

test('F3-E02 the A3 merge gate and the A4 secret scan both sit in front of the backend', {timeout: 60000}, async t => {
  const backend = fakeBackend('ssh:sandbox-a');
  const f = fixture(t, backend, 'full');
  // A3 is absolute: an approval the operator granted does not open it, so the card is answered with `allow`.
  answerApprovals(f, 'allow');
  const git = (args: string[]) => execFileSync('git', [...gitDirectoryArgs(f.project), '-c', 'core.autocrlf=false', ...args], {
    cwd: f.project, encoding: 'utf8', windowsHide: true,
    env: {...process.env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0'},
  });
  git(['init', '--quiet', '--template=']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--allow-empty', '-m', 'fixture']);

  // A3: a guarded push without a human token is refused before the backend is ever asked.
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'git push origin main'}, {id: 'push-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  const push = await f.engine.send(f.id, {text: 'push'});
  const pushTurn = await f.waitTurnEnd(push.turnId);
  assert.notEqual(pushTurn.status, 'error', JSON.stringify(pushTurn.blocks));
  assert.equal(backend.calls.length, 0, 'the backend never saw the guarded push');
  const pushBlock = pushTurn.blocks.find((b) => b.kind === 'tool' && b.id === 'tool:push-1');
  assert.equal(pushBlock?.kind === 'tool' ? pushBlock.status : null, 'denied');
  assert.match(pushBlock?.kind === 'tool' ? String(pushBlock.result) : '', /MERGE_GUARD/);

  // A4: a command that would stage a credential is refused before the backend is ever asked. The credential
  // shape is assembled at run time, so no literal that reads like a live token sits in this repository.
  writeFileSync(join(f.project, 'leak.txt'), `token=${['gh', 'p_', '0123456789abcdefghijklmnopqrstuvwxyz'].join('')}\n`);
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'git add leak.txt'}, {id: 'stage-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  const stage = await f.engine.send(f.id, {text: 'stage a secret'});
  const stageTurn = await f.waitTurnEnd(stage.turnId);
  assert.notEqual(stageTurn.status, 'error', JSON.stringify(stageTurn.blocks));
  assert.equal(backend.calls.length, 0, 'the backend never saw the staging command');
  const stageBlock = stageTurn.blocks.find((b) => b.kind === 'tool' && b.id === 'tool:stage-1');
  assert.equal(stageBlock?.kind === 'tool' ? stageBlock.status : null, 'denied');
  assert.match(stageBlock?.kind === 'tool' ? String(stageBlock.result) : '', /SECRET_SCAN/);
});

test('F3-E03 a backend cannot approve: an ask-mode command waits for the operator, and a refusal never runs', {timeout: 60000}, async t => {
  const backend = fakeBackend('ssh:sandbox-a');
  const f = fixture(t, backend, 'ask');
  f.settings.commandAllowlist = [];

  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'echo needs approval'}, {id: 'ask-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  const first = await f.engine.send(f.id, {text: 'needs approval'});
  await untilStatus(f, 'awaiting-approval');
  assert.equal(backend.calls.length, 0, 'the backend is not called while the approval is open');
  const card = pendingCard(f);
  assert.ok(card?.kind === 'approval', 'an approval card is on the turn');
  f.engine.resolveApproval(card.approvalId, 'allow');
  const turn = await f.waitTurnEnd(first.turnId);
  assert.notEqual(turn.status, 'error', JSON.stringify(turn.blocks));
  assert.equal(backend.calls.length, 1, 'the command ran once, after the operator allowed it');

  // A refusal: the backend is never called at all.
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'echo refused'}, {id: 'ask-2'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  const second = await f.engine.send(f.id, {text: 'refuse me'});
  await untilStatus(f, 'awaiting-approval');
  const refusedCard = pendingCard(f);
  assert.ok(refusedCard?.kind === 'approval');
  f.engine.resolveApproval(refusedCard.approvalId, 'deny');
  const refusedTurn = await f.waitTurnEnd(second.turnId);
  assert.notEqual(refusedTurn.status, 'error', JSON.stringify(refusedTurn.blocks));
  const refusedBlock = refusedTurn.blocks.find((b) => b.kind === 'tool' && b.id === 'tool:ask-2');
  assert.equal(refusedBlock?.kind === 'tool' ? refusedBlock.status : null, 'denied');
  assert.equal(backend.calls.length, 1, 'the refused command never reached the backend');
});

/** Seed the store the way a crash leaves it: a running turn plus a run record under <runtime>/runs. */
function seedCrash(runtime: string, project: string, record: Pick<Record_, 'phase' | 'activeToolCalls' | 'pendingApprovalIds' | 'lastCommittedMessageId' | 'backendId'> & {pid?: number}) {
  const seed = openChatStore(runtime);
  const now = new Date().toISOString();
  const turnId = randomUUID();
  const conv: Conversation = {id: `crashed-${turnId.slice(0, 8)}`, project, title: '崩溃前', modelId: 'fake/a', mode: 'chat', permission: 'full', thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: now, updatedAt: now, lastStatus: 'running', unread: false};
  seed.saveConversation(conv);
  const turn: Turn = {id: turnId, conversationId: conv.id, status: 'running', startedAt: now, endedAt: null, userText: 'work', attachments: [], modelId: 'fake/a', usage: null, undone: false, blocks: []};
  seed.saveTurn(turn);
  seed.db.close();
  mkdirSync(join(runtime, 'runs'), {recursive: true});
  writeFileSync(join(runtime, 'runs', `${turnId}.json`), JSON.stringify({runId: turnId, sessionId: conv.id, turnId, updatedAt: now, ...record}));
  return {conversationId: conv.id, turnId};
}

type Recovered = { outcome: string; toolCalls: Array<{ outcome: string; remoteJobId?: string }> };

function restart(f: Fixture, backend: ExecutionBackend) {
  const store = openChatStore(f.runtime), bus = createEventBus({runtime: f.runtime});
  const engine = createChatEngine({runtime: f.runtime, store, settings: () => defaultSettings(), models: seedModels(f.faux.provider), bus,
    extensions: [readTool], piRetryBaseMs: 2, executionBackend: () => backend});
  f.cleanups.push(async () => { try { await engine.close(); } catch { /* closed by the test */ } try { store.db.close(); } catch { /* closed by the test */ } });
  const recovered = new Promise<Recovered[]>((resolve) => { const off = bus.subscribe((e) => { if (e.type === 'run_recovered') { off(); resolve(e.runs as Recovered[]); } }); });
  return {recovered};
}

test('F3-E04 restart: a non-local record with a live remote job is re-attachable; a dead job is interrupted; nothing is re-run', {timeout: 60000}, async t => {
  const backend = fakeBackend('ssh:sandbox-a');
  const f = fixture(t, backend);
  await f.close();
  const now = new Date().toISOString();

  const live = seedCrash(f.runtime, f.project, {
    phase: 'tool_running', backendId: 'ssh:sandbox-a',
    activeToolCalls: [{toolCallId: 'live-1', toolName: shellName, kind: 'shell', startedAt: now, remoteJobId: 'job-live'}],
    pendingApprovalIds: [], lastCommittedMessageId: null,
  });
  backend.alive.add('job-live');
  const first = restart(f, backend);
  const runs = await first.recovered;
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.outcome, 'reattach', 'a live remote job on a non-local backend can be picked up again');
  assert.equal(runs[0]!.toolCalls[0]!.outcome, 'reattach');
  assert.deepEqual(backend.attaches, ['job-live'], 'the engine asked the backend about exactly that job');
  assert.equal(backend.calls.length, 0, 'nothing was re-run');
  assert.ok(!existsSync(join(f.runtime, 'runs', `${live.turnId}.json`)), 'the record is consumed');

  // The same shape with a job the host no longer has: interrupted, never guessed alive.
  const dead = seedCrash(f.runtime, f.project, {
    phase: 'tool_running', backendId: 'ssh:sandbox-a',
    activeToolCalls: [{toolCallId: 'dead-1', toolName: shellName, kind: 'shell', startedAt: now, remoteJobId: 'job-dead'}],
    pendingApprovalIds: [], lastCommittedMessageId: null,
  });
  const second = restart(f, backend);
  const runs2 = await second.recovered;
  assert.equal(runs2.length, 1);
  assert.equal(runs2[0]!.outcome, 'interrupted_by_restart', 'a dead remote job is interrupted, never guessed alive');
  assert.equal(backend.calls.length, 0, 'still nothing was re-run');
  assert.ok(!existsSync(join(f.runtime, 'runs', `${dead.turnId}.json`)));
});

test('F3-E06 the record names the backend that owns the calls, not the option as it is now', {timeout: 60000}, async t => {
  const first = fakeBackend('ssh:sandbox-a');
  const second = fakeBackend('ssh:sandbox-b');
  let current: ExecutionBackend = first;
  const f = fixture(t, () => current);
  let turnId = '';
  const duringSecondCall: Record_[] = [];
  // The option is replaced while the first call is in flight. A session keeps the backend it was built with,
  // so the second call still runs on `first` and the record must keep naming it.
  first.onExec = () => {
    if (first.calls.length === 1) { current = second; return; }
    duringSecondCall.push(f.record(turnId)!);
  };
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'echo one'}, {id: 'sh-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'echo two'}, {id: 'sh-2'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  ({turnId} = await f.engine.send(f.id, {text: 'two commands'}));
  const turn = await f.waitTurnEnd(turnId);
  assert.notEqual(turn.status, 'error', JSON.stringify(turn.blocks));
  assert.equal(first.calls.length, 2, 'the session keeps the backend it was built with');
  assert.equal(second.calls.length, 0, 'a backend swapped in mid-turn never takes over the running session');
  const during = duringSecondCall[0];
  assert.ok(during, 'the record was readable while the second call was in flight');
  assert.equal(during.backendId, 'ssh:sandbox-a', 'the record names the backend that owns the calls, not the option as it is now');
  assert.deepEqual(during.activeToolCalls.map((c) => [c.toolName, c.kind, c.remoteJobId]), [[shellName, 'shell', 'ssh:sandbox-a:job-2']]);

  // The replacement is not ignored for good: the next session build picks it up, and the record follows.
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'echo three'}, {id: 'sh-3'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  const next = await f.engine.send(f.id, {text: 'one more command'});
  const nextTurn = await f.waitTurnEnd(next.turnId);
  assert.notEqual(nextTurn.status, 'error', JSON.stringify(nextTurn.blocks));
  assert.equal(second.calls.length, 1, 'the next session runs on the backend the option names now');
  assert.equal(first.calls.length, 2, 'the retired backend is not called again');
});

test('F3-E07 the bash branch of the shell tool runs on the injected backend too', {timeout: 60000}, async t => {
  const backend = fakeBackend('ssh:sandbox-a');
  const f = fixture(t, backend, 'full', 'bash');
  let turnId = '';
  const inFlight: Record_[] = [];
  backend.onExec = () => { inFlight.push(f.record(turnId)!); };
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('bash', {command: 'echo remote-bash'}, {id: 'sh-bash-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  ({turnId} = await f.engine.send(f.id, {text: 'run on the sandbox through bash'}));
  const turn = await f.waitTurnEnd(turnId);
  assert.notEqual(turn.status, 'error', JSON.stringify(turn.blocks));
  assert.equal(backend.calls.length, 1, 'the injected backend ran the bash command, not the local shell');
  assert.match(backend.calls[0]!.command, /echo remote-bash/);
  const during = inFlight[0];
  assert.ok(during, 'the record was readable while the call was in flight');
  assert.equal(during.backendId, 'ssh:sandbox-a', 'the record names the backend that owns the bash call');
  assert.deepEqual(during.activeToolCalls.map((c) => [c.toolName, c.kind, c.remoteJobId]), [['bash', 'shell', 'ssh:sandbox-a:job-1']]);
});

test('F3-E05 without a backend the engine still runs commands locally and the record says local', {timeout: 60000}, async t => {
  const f = fixture(t, undefined);
  let turnId = '';
  const inFlight: Record_[] = [];
  // The record is read from inside the tool call, so the probe is the call in flight.
  const probe = {name: 'probe', tools: () => [{name: 'read', label: 'read', description: 'reads the record', parameters: Type.Object({path: Type.Optional(Type.String())}),
    async execute() { inFlight.push(f.record(turnId)!); return {content: [{type: 'text' as const, text: 'probed'}], details: {}}; }}]};
  await f.close();
  const store = openChatStore(f.runtime), bus = createEventBus({runtime: f.runtime});
  const engine = createChatEngine({runtime: f.runtime, store, settings: () => f.settings, models: seedModels(f.faux.provider), bus, extensions: [probe], piRetryBaseMs: 2});
  f.cleanups.push(async () => { try { await engine.close(); } catch { /* closed by the test */ } try { store.db.close(); } catch { /* closed by the test */ } });
  const {id} = engine.createConversation({project: f.project, permission: 'full', modelId: 'fake/a'});
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', {path: 'README.md'}, {id: 'r1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  ({turnId} = await engine.send(id, {text: 'read the record'}));
  const turn = await new Promise<Turn>((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error('timed out')); }, 30000);
    const stop = bus.subscribe((e) => { if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') { clearTimeout(timer); stop(); resolve(e.turn); } });
  });
  assert.notEqual(turn.status, 'error', JSON.stringify(turn.blocks));
  const during = inFlight[0];
  assert.ok(during, 'the record was readable while the call was in flight');
  assert.equal(during.backendId, 'local', 'the default backend is local');
  assert.deepEqual(during.activeToolCalls.map((c) => [c.toolName, c.kind, c.remoteJobId ?? null]), [['read', 'read', null]]);
});

test('F3-E08 a record naming a backend this engine was not given is never asked, and a backend that cannot answer is never guessed alive', {timeout: 60000}, async t => {
  const backend = fakeBackend('ssh:sandbox-a');
  const f = fixture(t, backend);
  await f.close();
  const now = new Date().toISOString();

  // The record names a backend this engine was never given, yet this engine's backend happens to hold the job
  // id. The engine must not ask a backend that did not run the call.
  const foreign = seedCrash(f.runtime, f.project, {
    phase: 'tool_running', backendId: 'ssh:sandbox-gone',
    activeToolCalls: [{toolCallId: 'foreign-1', toolName: shellName, kind: 'shell', startedAt: now, remoteJobId: 'job-foreign'}],
    pendingApprovalIds: [], lastCommittedMessageId: null,
  });
  backend.alive.add('job-foreign');
  const first = restart(f, backend);
  const runs = await first.recovered;
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.outcome, 'interrupted_by_restart', 'a record naming another backend is never re-attached');
  assert.equal(runs[0]!.toolCalls[0]!.outcome, 'interrupted_by_restart');
  assert.deepEqual(backend.attaches, [], 'the backend that is here was never asked about a job it did not run');
  assert.equal(backend.calls.length, 0, 'nothing was re-run');
  assert.ok(!existsSync(join(f.runtime, 'runs', `${foreign.turnId}.json`)), 'the record is consumed');

  // The right backend is asked, and it cannot answer. A backend that cannot answer is not a live job.
  const deaf = fakeBackend('ssh:sandbox-deaf');
  deaf.attachJob = async (jobId: string) => { deaf.attaches.push(jobId); throw new Error('transport gone'); };
  deaf.alive.add('job-deaf');
  const silent = seedCrash(f.runtime, f.project, {
    phase: 'tool_running', backendId: 'ssh:sandbox-deaf',
    activeToolCalls: [{toolCallId: 'deaf-1', toolName: shellName, kind: 'shell', startedAt: now, remoteJobId: 'job-deaf'}],
    pendingApprovalIds: [], lastCommittedMessageId: null,
  });
  const second = restart(f, deaf);
  const runs2 = await second.recovered;
  assert.equal(runs2.length, 1);
  assert.equal(runs2[0]!.outcome, 'interrupted_by_restart', 'a backend that cannot answer is never guessed alive');
  assert.deepEqual(deaf.attaches, ['job-deaf'], 'the backend that owns the record was asked exactly once');
  assert.equal(deaf.calls.length, 0, 'still nothing was re-run');
  assert.ok(!existsSync(join(f.runtime, 'runs', `${silent.turnId}.json`)));
});

test('F3-E09 a child session runs where its parent session is bound, not where the option points now', {timeout: 60000}, async t => {
  const parent = fakeBackend('ssh:sandbox-a');
  const other = fakeBackend('ssh:sandbox-b');
  let current: ExecutionBackend = parent;
  const holder: { ctx?: ConversationContext } = {};
  const probe = {name: 'probe', tools: (ctx: ConversationContext) => { holder.ctx = ctx; return []; }};
  const f = fixture(t, () => current, 'full', shellName, [readTool, probe]);
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', {path: 'README.md'}, {id: 'r1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  const sent = await f.engine.send(f.id, {text: 'warm the parent session'});
  const warm = await f.waitTurnEnd(sent.turnId);
  assert.notEqual(warm.status, 'error', JSON.stringify(warm.blocks));
  assert.ok(holder.ctx, 'the extension context was captured');

  // The option already names the other backend when the child is spawned; the parent session is bound to `parent`.
  // The child's own responses are set here, so nothing the parent turn consumed can shift them.
  current = other;
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'echo child'}, {id: 'child-sh-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('child done'), fauxAssistantMessage('child done'), fauxAssistantMessage('child done'),
  ]);
  const child = await holder.ctx.spawnChild({systemPrompt: 'child', prompt: 'run a command', modelId: null,
    tools: [shellName], permission: 'full', cwd: f.project});
  assert.equal(child.status, 'completed', JSON.stringify(child.blocks));
  assert.equal(parent.calls.length, 1, 'the child ran on the backend its parent session is bound to');
  assert.match(parent.calls[0]!.command, /echo child/);
  assert.equal(other.calls.length, 0, 'a child never follows the option away from its parent session');
});

test('F3-E10 the backend a session is built with is the one its tools use, even when the option changes before the first tool call', {timeout: 60000}, async t => {
  const first = fakeBackend('ssh:sandbox-a');
  const second = fakeBackend('ssh:sandbox-b');
  let current: ExecutionBackend = first;
  let turnId = '';
  let switched = false;
  const inFlight: Record_[] = [];
  // The session build registers its model after the option was read, and its tools are wired after that. The
  // option is replaced inside that window, before any tool call has run: the tools of that session must still
  // use the backend the session was bound to.
  const f = fixture(t, () => current, 'full', shellName, [readTool], () => { if (switched) return; switched = true; current = second; });
  first.onExec = () => { inFlight.push(f.record(turnId)!); };
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shellName, {command: 'echo one'}, {id: 'sh-1'}), {stopReason: 'toolUse'}),
    fauxAssistantMessage('done'), fauxAssistantMessage('done'), fauxAssistantMessage('done'),
  ]);
  ({turnId} = await f.engine.send(f.id, {text: 'one command'}));
  const turn = await f.waitTurnEnd(turnId);
  assert.notEqual(turn.status, 'error', JSON.stringify(turn.blocks));
  assert.ok(switched, 'the option was replaced during the session build');
  assert.equal(first.calls.length, 1, 'the session used the backend it was bound to when it was built');
  assert.equal(second.calls.length, 0, 'an option replaced during the build never takes over that session');
  const during = inFlight[0];
  assert.ok(during, 'the record was readable while the call was in flight');
  assert.equal(during.backendId, 'ssh:sandbox-a', 'the record names the backend that owns the call');
});
