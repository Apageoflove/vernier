/**
 * Phase C / C2: `ask_user` — a structured question the model can ask the operator mid-turn.
 *
 * Contract (方案 v3 C2):
 *   - the model calls `ask_user` with a question and optional choices; the turn does NOT end;
 *   - the session is `awaiting_answer`; a `question` block is shown;
 *   - the operator's next message is the ANSWER (not a new turn); the tool returns it and the turn goes on;
 *   - while awaiting, writing tools are locked;
 *   - abort cancels the question: the tool reports cancellation, the turn ends aborted, nothing is written after;
 *   - `answerStateProducers()` names `ask_user`, so InputRouter's `awaiting_answer` is no longer unreachable.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { answerStateProducers } from '../../src/chat/input-router.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('C2-01 answerStateProducers names ask_user, so awaiting_answer is reachable', () => {
  assert.deepEqual(answerStateProducers(), ['ask_user']);
});

// ---------------------------------------------------------------------------
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, Conversation, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

function seedModels(provider: ReturnType<typeof fauxProvider>['provider']): ModelCatalog {
  const info: ModelInfo = {id: 'fake/a', label: 'a', providerId: 'fake', api: 'openai-completions', source: 'custom', reasoning: false, toolCall: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null};
  return {list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async (r, id) => { assert.ok(r instanceof ModelRuntime); r.registerNativeProvider(provider); return r.getModel('fake', id.split('/')[1]!); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {}, testProvider: async () => ({ok: true, detail: '', models: []}), start() {}, stop() {}};
}

/** Run the real engine and authenticated send route against an in-process model. */
function fixture(t: TestContext, engineOptions: {idleMs?: number} = {}) {
  const dir = mkdtempSync(join(tmpRoot, 'ask-user-'));
  const project = join(dir, 'project'); mkdirSync(project);
  // The completion gate only counts successful tools as evidence, so the model's post-answer read must find a file.
  writeFileSync(join(project, 'README.md'), '# fixture\n');
  const runtime = join(dir, 'runtime');
  const store = openChatStore(runtime), settings = defaultSettings();
  const bus = createEventBus({runtime});
  const faux = fauxProvider({provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{id: 'a', contextWindow: 128000}]});
  const models = seedModels(faux.provider);
  const engine = createChatEngine({runtime, store, settings: () => settings, models, bus, extensions: [], piRetryBaseMs: 2, ...engineOptions});
  const {id} = engine.createConversation({project, permission: 'full', modelId: 'fake/a'});
  const events: ChatEvent[] = [];
  bus.subscribe((e) => { events.push(e); });
  let host: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  t.after(async () => {
    await host?.close();
    await engine.close();
    store.db.close();
    rmSync(dir, {recursive: true, force: true, maxRetries: 12, retryDelay: 150});
  });
  const questionBlock = () => store.getTurn(store.listTurns(id).at(-1)?.id ?? '')?.blocks.find((b): b is Extract<TurnBlock, {kind: 'question'}> => b.kind === 'question');
  const waitTurnEnd = (turnId: string, ms = 30000) => new Promise<Turn>((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for turn end')); }, ms);
    const off = bus.subscribe((e) => { if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') { clearTimeout(timer); off(); resolve(e.turn); } });
  });
  const waitQuestion = (ms = 30000) => new Promise<Extract<TurnBlock, {kind: 'question'}>>((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for the question block')); }, ms);
    const off = bus.subscribe((e) => {
      if (e.type !== 'block') return;
      const b = (e as {block?: TurnBlock}).block;
      if (b?.kind === 'question' && b.answer === undefined && !b.cancelled) { clearTimeout(timer); off(); resolve(b); }
    });
  });
  /** Send through the same operator endpoint used by the Workbench. */
  async function httpSend() {
    host = await startWorkbench({list: () => ({tasks: []}), inspect: () => null, create: () => ({}), act: () => ({})}, {
      port: 0, chat: {engine, bus, models, settings: {get: () => settings, update: () => settings},
        memory: {read: () => ({memory: '', user: '', revision: ''}), write: () => ({memory: '', user: '', revision: ''})},
        skills: {list: () => []}},
    });
    const hostUrl = new URL(host.url);
    const token = new URLSearchParams(hostUrl.hash.slice(1)).get('key');
    assert.ok(token);
    return (body: unknown, conversationId = id) => fetch(`${hostUrl.origin}/api/chat/conversations/${conversationId}/send`, {
      method: 'POST', headers: {authorization: `Bearer ${token}`, origin: hostUrl.origin, 'content-type': 'application/json'},
      body: JSON.stringify(body),
    });
  }
  return {id, project, store, settings, faux, engine, events, questionBlock, waitTurnEnd, waitQuestion, httpSend};
}

/**
 * Responses for "the model finishes after the answer". `ask_user` is not execution evidence, so a turn that
 * only asked would be held by the completion gate; the real shape is read-a-file then answer, and two spare
 * final messages cover the gate's reruns.
 */
type FauxResponse = Parameters<FauxProviderHandle['setResponses']>[0][number];
function finishAfterAnswer(seen?: string[]): FauxResponse[] {
  return [
    (ctx: Parameters<Extract<FauxResponse, Function>>[0]) => { if (seen) seen.push(JSON.stringify(ctx.messages)); return answer(fauxToolCall('read', {path: 'README.md'}), {stopReason: 'toolUse'}); },
    () => answer('done'),
    () => answer('done'),
    () => answer('done'),
  ];
}

test('C2-02 ask_user is a known tool: a model that calls it by name gets a real answer, not "unknown tool"', async t => {
  const f = fixture(t);
  const seen: string[] = [];
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: 'Q'}), {stopReason: 'toolUse'}),
    ...finishAfterAnswer(seen),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: 'hi'});
  await f.waitQuestion();
  await f.engine.send(f.id, {text: 'A'});
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.equal(seen.length, 1, 'the model was asked for its next step exactly once after the answer');
  assert.ok(!/unknown tool/iu.test(seen[0]!), 'ask_user is a known tool');
  assert.ok(seen[0]!.includes('【用户回答】A'), `the tool result carries the answer; messages were: ${seen[0]!.slice(-1500)}`);
});

test('C2-03 a question suspends the turn, shows a question block, and the operator answer resumes it with the answer as the tool result', async t => {
  const f = fixture(t);
  const seen: string[] = [];
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: '用哪个分支？', choices: ['main', 'dev']}), {stopReason: 'toolUse'}),
    ...finishAfterAnswer(seen),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: '开始'});
  const block = await f.waitQuestion();
  assert.equal(block.question, '用哪个分支？');
  assert.deepEqual(block.choices, ['main', 'dev']);
  assert.equal(block.answer, undefined);
  const conv = f.store.getConversation(f.id);
  assert.equal(conv?.lastStatus, 'awaiting-answer');
  const reply = await f.engine.send(f.id, {text: 'dev'});
  assert.equal(reply.turnId, turnId, 'the answer does not open a new turn');
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.ok(seen[0]!.includes('dev'), 'the model sees the operator answer as the tool result');
  const after = f.questionBlock();
  assert.equal(after?.answer, 'dev');
  assert.equal(after?.cancelled, undefined, 'an answered question is not cancelled');
  // The reply was consumed as the answer, not also injected as a steer or queued as a follow-up.
  assert.ok(!turn.blocks.some((b) => b.kind === 'notice' && /补充说明|排队消息/u.test(b.text)), JSON.stringify(turn.blocks));
  const tool = turn.blocks.find((b): b is Extract<TurnBlock, {kind: 'tool'}> => b.kind === 'tool' && b.name === 'ask_user');
  assert.equal(tool?.result, '【用户回答】dev', 'the tool result is exactly the answer');
  assert.equal(f.store.getConversation(f.id)?.lastStatus, 'idle', 'the conversation is back to idle after the turn');
});

test('C2-04 a write queued by the model runs only after the answer, never while the question is open', async t => {
  const f = fixture(t);
  const seen: string[] = [];
  const order: string[] = [];
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: '可以写文件吗？'}), {stopReason: 'toolUse'}),
    ctx => { seen.push(JSON.stringify(ctx.messages)); order.push('write-issued'); return answer(fauxToolCall('write', {path: 'after-answer.txt', content: 'landed'}), {stopReason: 'toolUse'}); },
    () => answer('done'),
    () => answer('done'),
    () => answer('done'),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: '开始'});
  await f.waitQuestion();
  // While the question is open the model is NOT asked for a next step: the turn is suspended inside the tool.
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(order, [], 'no model request happened while the question was pending');
  assert.equal(f.questionBlock()?.answer, undefined);
  await f.engine.send(f.id, {text: 'yes'});
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.deepEqual(order, ['write-issued'], 'the write was issued only after the answer');
  assert.ok(seen[0]!.includes('yes'), 'and the model saw the answer first');
});

test('C2-05 the write lock is a pure predicate: it refuses writers while awaiting, and nothing else', async () => {
  const mod = await import('../../src/chat/ask-user.ts') as {writeLockReason?: (awaiting: boolean, tool: string) => string | null};
  assert.equal(typeof mod.writeLockReason, 'function', 'ask-user.ts must export writeLockReason');
  for (const writer of ['edit', 'write', 'powershell', 'bash']) {
    const reason = mod.writeLockReason!(true, writer);
    assert.equal(typeof reason, 'string', `${writer} must be locked while awaiting`);
    assert.match(reason!, /提问|ask_user/u, 'the refusal says why');
    assert.equal(mod.writeLockReason!(false, writer), null, `${writer} is not locked when no question is pending`);
  }
  for (const reader of ['read', 'grep', 'find', 'ls', 'todo_write', 'ask_user']) {
    assert.equal(mod.writeLockReason!(true, reader), null, `${reader} must stay available while awaiting`);
  }
});

test('C2-05b validateAnswer is a pure function: empty is refused, choices are enforced, near-misses resolve', async () => {
  const mod = await import('../../src/chat/ask-user.ts') as {validateAnswer?: (reply: string, choices?: readonly string[]) => string};
  assert.equal(typeof mod.validateAnswer, 'function', 'ask-user.ts must export validateAnswer');
  const v = mod.validateAnswer!;
  assert.throws(() => v('', undefined), /回答不能为空/u, 'empty reply');
  assert.throws(() => v('   \n ', undefined), /回答不能为空/u, 'whitespace-only reply');
  assert.equal(v('  F:\\harness\\data  ', undefined), 'F:\\harness\\data', 'free text is trimmed and kept');
  assert.equal(v('dev', ['main', 'dev']), 'dev', 'exact match');
  assert.equal(v('DEV', ['main', 'dev']), 'dev', 'case-insensitive match resolves to the offered spelling');
  assert.equal(v('ma', ['main', 'dev']), 'main', 'a unique substring resolves');
  assert.throws(() => v('feature', ['main', 'dev']), /main.*dev|dev.*main/su, 'outside the choices lists them');
  assert.throws(() => v('d', ['dev', 'demo']), /dev.*demo|demo.*dev/su, 'an ambiguous substring is refused, not guessed');
});

test('C2-06 abort cancels the question: the tool reports the cancellation, the turn ends aborted, and no write lands after it', async t => {
  const f = fixture(t);
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: '继续吗？'}), {stopReason: 'toolUse'}),
    answer(fauxToolCall('write', {path: 'after-cancel.txt', content: 'no'}), {stopReason: 'toolUse'}),
    answer('unreachable'),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: '开始'});
  await f.waitQuestion();
  await f.engine.abort(f.id);
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'aborted', JSON.stringify(turn.blocks));
  const q = f.questionBlock();
  assert.equal(q?.answer, null, 'a cancelled question records null, not a fabricated answer');
  assert.equal(q?.cancelled, true);
  const tool = turn.blocks.find((b): b is Extract<TurnBlock, {kind: 'tool'}> => b.kind === 'tool' && b.name === 'ask_user');
  assert.match(tool?.result ?? '', /【用户取消了这次提问】/u, 'the tool tells the model the question was cancelled');
  assert.ok(!/【用户回答】/u.test(tool?.result ?? ''), 'a cancellation is never reported as an answer');
  assert.equal(existsSync(join(f.project, 'after-cancel.txt')), false, 'the write queued behind the question never ran');
  assert.equal(f.store.getConversation(f.id)?.lastStatus, 'idle', 'abort returns the conversation to idle');
});

test('C2-07 a free-text question (no choices) accepts any non-empty answer; an empty answer is refused as "not an answer"', async t => {
  const f = fixture(t);
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: '目标目录是？'}), {stopReason: 'toolUse'}),
    ...finishAfterAnswer(),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: '开始'});
  await f.waitQuestion();
  await assert.rejects(f.engine.send(f.id, {text: '   '}), /回答不能为空|不能为空/u, 'whitespace is not an answer');
  const q = f.questionBlock();
  assert.equal(q?.answer, undefined, 'the question is still open after a rejected empty answer');
  await f.engine.send(f.id, {text: 'F:\\harness\\data'});
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'done');
});

test('C2-08 an answer outside the offered choices is refused with the choices listed', async t => {
  const f = fixture(t);
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: '选一个', choices: ['a', 'b']}), {stopReason: 'toolUse'}),
    ...finishAfterAnswer(),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: '开始'});
  await f.waitQuestion();
  await assert.rejects(f.engine.send(f.id, {text: 'c'}), /a|b/u, 'the refusal lists the choices');
  assert.equal(f.questionBlock()?.answer, undefined, 'still open');
  await f.engine.send(f.id, {text: 'b'});
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'done');
  assert.equal(f.questionBlock()?.answer, 'b');
});

test('C2-09 an open question is an operator wait, not model silence: the watchdog does not fire while awaiting', async t => {
  const f = fixture(t, {idleMs: 400});
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: '等用户'}), {stopReason: 'toolUse'}),
    ...finishAfterAnswer(),
  ]);
  const {turnId} = await f.engine.send(f.id, {text: '开始'});
  await f.waitQuestion();
  // More than twice the idle budget: an unanswered question is not a stalled model.
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(f.store.getTurn(turnId)?.status, 'running', 'the turn is still running, not timed out');
  assert.ok(!f.events.some((e) => e.type === 'turn' && e.turn.status === 'error'), 'no error was emitted while waiting');
  await f.engine.send(f.id, {text: '继续'});
  const turn = await f.waitTurnEnd(turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.ok(!turn.blocks.some((b) => b.kind === 'error'), 'no watchdog error block');
});

test('C2-10 a hard restart while a question is open marks it cancelled and returns the session to idle', async t => {
  // Simulate the crash the way recovery sees it: a running turn with an open question persisted in the store.
  // Opening a new engine on the same runtime runs recoverChatSessions before anything else.
  const dir = mkdtempSync(join(tmpRoot, 'ask-user-restart-'));
  const cleanup: Array<() => Promise<void> | void> = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); rmSync(dir, {recursive: true, force: true, maxRetries: 12, retryDelay: 150}); });
  const runtime = join(dir, 'runtime');
  const project = join(dir, 'p'); mkdirSync(project);
  // The conversation row the way the store persists it (see m1-background.test.ts), plus the running turn
  // with an open question that a crash would leave behind.
  const seed = openChatStore(runtime);
  const now = new Date().toISOString();
  const conv: Conversation = {id: 'c2-restart', project, title: '重启前', modelId: 'fake/a', mode: 'chat', permission: 'full', thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: now, updatedAt: now, lastStatus: 'awaiting-answer', unread: false};
  seed.saveConversation(conv);
  const questionId = randomUUID();
  const turn: Turn = {id: randomUUID(), conversationId: conv.id, status: 'running', startedAt: new Date().toISOString(), endedAt: null,
    userText: '继续吗？', attachments: [], modelId: 'fake/a', usage: null, undone: false,
    blocks: [{kind: 'tool', id: `tool:${questionId}`, name: 'ask_user', args: {question: '继续吗？'}, status: 'running', result: '', startedAt: new Date().toISOString(), endedAt: null},
      {kind: 'question', id: `question:${questionId}`, questionId, question: '继续吗？', choices: ['yes', 'no']}]};
  seed.saveTurn(turn);
  seed.db.close();

  const store = openChatStore(runtime), bus = createEventBus({runtime});
  const faux = fauxProvider({provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{id: 'a', contextWindow: 128000}]});
  const settings = defaultSettings();
  const engine = createChatEngine({runtime, store, settings: () => settings, models: seedModels(faux.provider), bus, extensions: [], piRetryBaseMs: 2});
  cleanup.push(async () => { await engine.close(); }, () => { store.db.close(); });
  assert.equal(store.getConversation(conv.id)?.lastStatus, 'idle', 'an unanswered question does not pin the session to awaiting-answer after a restart');
  const saved = store.getTurn(turn.id);
  assert.ok(saved, 'the turn is still there');
  assert.equal(saved.status, 'aborted', 'the interrupted turn is aborted');
  const q = saved.blocks.find((b): b is Extract<TurnBlock, {kind: 'question'}> => b.kind === 'question');
  assert.equal(q?.answer, null, 'the question is marked cancelled');
  assert.equal(q?.cancelled, true);
  const tool = saved.blocks.find((b) => b.kind === 'tool' && b.name === 'ask_user');
  assert.equal(tool?.kind === 'tool' ? tool.status : null, 'error', 'the suspended tool is closed as errored');
  // A fresh message after the restart starts a new turn instead of trying to answer the dead question. The
  // conversation is re-opened the way the UI does (createConversation with a model), so the model resolves.
  faux.setResponses([() => answer('ok')]);
  const fresh = await engine.send(conv.id, {text: '重来'});
  assert.notEqual(fresh.turnId, turn.id, 'a new turn, not a reply to the dead question');
  const ended = await new Promise<Turn>((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out')); }, 30000);
    const off = bus.subscribe((e) => { if (e.type === 'turn' && e.turn.id === fresh.turnId && e.turn.status !== 'running') { clearTimeout(timer); off(); resolve(e.turn); } });
  });
  assert.equal(ended.status, 'done', JSON.stringify(ended.blocks));
});

test('C2-11 a session waiting for an answer still holds its worktree: commit is refused like any other live turn', async () => {
  const { turnActive } = await import('../../src/chat/worktrees.ts') as {turnActive?: (c: {lastStatus: string} | undefined) => boolean};
  assert.equal(typeof turnActive, 'function', 'worktrees.ts must export turnActive');
  for (const status of ['running', 'awaiting-approval', 'awaiting-answer']) {
    assert.equal(turnActive!({lastStatus: status}), true, `${status} must hold the worktree`);
  }
  for (const status of ['idle', 'error']) {
    assert.equal(turnActive!({lastStatus: status}), false, `${status} must release the worktree`);
  }
  assert.equal(turnActive!(undefined), false, 'no conversation, nothing to hold');
});

/** Assert the status and readable reason from an operator's send. */
async function rejectsSend(result: Promise<Response>, status: number, reason: RegExp) {
  const response = await result;
  const body = await response.text();
  assert.equal(response.status, status, body);
  assert.match(JSON.parse(body).error, reason);
}

test('direct answers bind to the active question and reject stale, cross-conversation and duplicate decisions', async t => {
  const f = fixture(t);
  f.settings.features = {...f.settings.features!, clarifyButtons: true};
  const send = await f.httpSend();
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: '哪个分支？', choices: ['main', 'dev']}), {stopReason: 'toolUse'}),
    answer(fauxToolCall('ask_user', {question: '如何处理？', choices: ['keep', 'drop']}), {stopReason: 'toolUse'}),
    ...finishAfterAnswer(),
  ]);
  const requestId = randomUUID();
  const asking = f.waitQuestion();
  const {turnId} = await f.engine.send(f.id, {text: '开始', requestId});
  const first = await asking;
  const direct = {text: 'DEV', questionId: first.questionId, requestId, mode: 'queue'};
  const other = f.engine.createConversation({project: f.project});
  await rejectsSend(send({...direct, questionId: randomUUID()}), 409, /问题|提问/u);
  await rejectsSend(send(direct, other.id), 409, /问题|提问/u);
  await rejectsSend(send({...direct, text: 'no such option'}), 409, /main.*dev/su);
  assert.equal(f.questionBlock()?.answer, undefined);
  assert.deepEqual(f.store.listTurns(other.id), []);

  const askingAgain = f.waitQuestion();
  const accepted = await send(direct);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.deepEqual(await accepted.json(), {turnId}, 'a dispatch request id must not suppress a directed answer');
  const second = await askingAgain;
  assert.notEqual(first.questionId, second.questionId);
  await rejectsSend(send({text: 'drop', questionId: first.questionId}), 409, /问题|提问/u);
  const ending = f.waitTurnEnd(turnId);
  const responses = await Promise.all([
    send({text: 'keep', questionId: second.questionId}),
    send({text: 'drop', questionId: second.questionId}),
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const turn = await ending;
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  const questions = turn.blocks.filter(block => block.kind === 'question');
  const acceptedText = responses[0]!.ok ? 'keep' : 'drop';
  assert.deepEqual(questions.map(block => block.answer), ['dev', acceptedText]);
  assert.deepEqual(turn.blocks.filter((block): block is Extract<TurnBlock, {kind: 'tool'}> => block.kind === 'tool' && block.name === 'ask_user').map(block => block.result),
    ['【用户回答】dev', `【用户回答】${acceptedText}`]);
  assert.equal(turn.messages?.length, 1);
  assert.deepEqual(f.engine.steerQueue!(f.id), []);
  assert.deepEqual(f.store.listTurns(f.id).map(item => item.id), [turnId]);
});

test('direct answers reject mixed payloads and disabled flags while preserving the ordinary text answer', async t => {
  const f = fixture(t);
  const send = await f.httpSend();
  f.faux.setResponses([answer(fauxToolCall('ask_user', {question: '继续？'}), {stopReason: 'toolUse'}), ...finishAfterAnswer()]);
  const asking = f.waitQuestion();
  const {turnId} = await f.engine.send(f.id, {text: '开始'});
  const {questionId} = await asking;
  await rejectsSend(send({text: '继续', questionId}), 409, /澄清|未启用/u);
  f.settings.features = {...f.settings.features!, clarifyButtons: true};
  await rejectsSend(send({text: '继续', questionId, attachments: [{kind: 'file', path: 'README.md'}]}), 400, /附件/u);
  await rejectsSend(send({text: '', questionId, planAction: {kind: 'dismiss', turnId}}), 400, /计划.*回答|回答.*计划/u);
  await rejectsSend(send({text: '继续', questionId: 12}), 400, /questionId/u);
  await rejectsSend(send({text: '   ', questionId}), 400, /不能为空|empty/u);
  assert.equal(f.questionBlock()?.answer, undefined);

  f.settings.features.clarifyButtons = false;
  const ending = f.waitTurnEnd(turnId);
  const response = await send({text: '继续'});
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), {turnId});
  assert.equal((await ending).status, 'done');
  assert.equal(f.questionBlock()?.answer, '继续');
});

test('a late directed answer after cancellation remains a rejection with no follow-up or write', async t => {
  const f = fixture(t);
  f.settings.features = {...f.settings.features!, clarifyButtons: true};
  const send = await f.httpSend();
  const target = join(f.project, 'late-answer.txt');
  f.faux.setResponses([
    answer(fauxToolCall('ask_user', {question: '还要继续吗？'}), {stopReason: 'toolUse'}),
    answer(fauxToolCall('write', {path: 'late-answer.txt', content: 'no'}), {stopReason: 'toolUse'}),
  ]);
  const asking = f.waitQuestion();
  const {turnId} = await f.engine.send(f.id, {text: '询问再操作'});
  const {questionId} = await asking;
  const ending = f.waitTurnEnd(turnId);
  const aborting = f.engine.abort(f.id);
  await Promise.all([aborting, rejectsSend(send({text: '继续', questionId, delivery: 'followUp'}), 409, /问题|提问/u)]);
  assert.equal((await ending).status, 'aborted');
  assert.equal(f.questionBlock()?.answer, null);
  assert.equal(f.questionBlock()?.cancelled, true);
  assert.equal(existsSync(target), false);
  assert.deepEqual(f.engine.steerQueue!(f.id), []);
  assert.deepEqual(f.store.listTurns(f.id).map(item => item.id), [turnId]);
});
