/** Exercise the live workbench projection against the real store and bus, without a provider or desktop. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createEventBus } from '../../src/chat/events.ts';
import { createChatHttp, type ChatHttpContext, type ChatHttpHelpers } from '../../src/chat/http.ts';
import { createMissionControl, missionOperator } from '../../src/chat/mission-control.ts';
import type { LiveFrame } from '../../src/chat/mission-live.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import {usageLedger} from '../../src/chat/usage.ts';
import { openChatStore } from '../../src/chat/store.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Use two projects and a hidden branch to detect unauthorized and historical reads. */
function fixture(t: TestContext, capacity = 20) {
  const store = openChatStore(mkdtempSync(join(tmpRoot, 'mission-live-')));
  const bus = createEventBus({ capacity });
  const stamp = '2026-12-12T00:00:00Z';
  const owner: Conversation = { id: 'a', project: 'alpha', title: 'A', mode: 'chat', origin: 'user',
    modelId: null, permission: 'ask', thinking: 'off', pinned: false, archived: false, unread: false,
    createdAt: stamp, updatedAt: stamp, lastStatus: 'running' };
  const turn: Turn = { id: 'current', conversationId: 'a', status: 'running', userText: 'SECRET-user',
    attachments: [], modelId: 'fixture/model', startedAt: stamp, endedAt: null, undone: false,
    usage: { input: 60, output: 7, cacheRead: 30, cacheWrite: 10, totalTokens: 107, contextTokens: 40, contextWindow: 200, costUSD: null },
    blocks: [
      { kind: 'text', id: 'out', text: 'visible' },
      { kind: 'thinking', id: 'hidden', text: 'SECRET-thinking', startedAt: stamp, endedAt: null },
      { kind: 'tool', id: 'tool:call', name: 'bash', args: 'SECRET-args', result: 'SECRET-result', startedAt: stamp, endedAt: null, status: 'running' },
      { kind: 'subagent', id: 'b1', agentId: 'child', agentType: 'explore', status: 'running', modelId: null,
        description: 'SECRET-description', summary: 'SECRET-summary', childTurns: [{ kind: 'text', id: 'sub', text: 'SECRET-child' }] },
    ] };
  store.saveConversation(owner);
  store.saveConversation({ ...owner, id: 'b', project: 'beta', title: 'SECRET-other' });
  store.saveTurn({ ...turn, id: 'old', blocks: [{ kind: 'text', id: 'o', text: 'SECRET-old' }] });
  store.saveTurn(turn);
  store.saveTurn({ ...turn, id: 'branch', hidden: true, blocks: [{ kind: 'text', id: 'o', text: 'SECRET-branch' }] });
  store.saveTurn({ ...turn, id: 'other', conversationId: 'b' });
  const reads: string[] = [];
  const answers: unknown[] = [];
  const live = new Map<string, Turn['blocks']>();
  const engine = {
    async send(id:string, input:unknown) { answers.push([id,input]); return { turnId:'current' }; },
    extensionContext(id: string) { return { currentBlocks: () => live.get(id) ?? [] }; },
    getConversation(id: string) {
      reads.push(id);
      return { conversation: store.getConversation(id)!, turns: [store.getTurn(id === 'a' ? 'current' : 'other')!] };
    },
    async abort() {}, resolveApproval() {},
  };
  usageLedger(store.db);
  const service = createMissionControl({ store, engine, bus, projectIdFor: c => c.project });
  t.after(() => { service.close(); store.db.close(); });
  return { store, owner, turn, service, bus, reads, live, answers };
}

const scope = { scope: 'project', projectId: 'alpha' } as const;

test('only ordinary questions accept addressed, versioned local answers and duplicate clicks are harmless',async t => {
  const f = fixture(t);
  const q = { kind:'question' as const, id:'block-q', questionId:'q1', question:'输出什么格式？', choices:['CSV','JSON'] };
  const publish = (question: typeof q) => {
    f.turn.blocks = [question];
    f.store.saveTurn(f.turn);
    f.bus.emit({ type:'turn',turn:f.turn });
  };
  const rows: LiveFrame[] = [];
  t.after(f.service.subscribeLive(missionOperator,scope,undefined,row => rows.push(row),() => assert.fail('stopped')));
  publish(q);
  const row = rows.at(-1)!.rows[0]!;
  assert.deepEqual(row.questions[0]!.choices,q.choices);
  const card = row.controls.find(c => c.action === 'answer');
  assert.ok(card);
  const command = { ...card,idempotencyKey:'answer-once',text:'CSV' };
  const act = (data:unknown) => f.service.act(f.service.scopedAccess(missionOperator,scope),data);
  assert.equal((await act({ ...command,text:'bad' })).status,'invalid');
  publish({ ...q,question:'新格式？' });
  assert.equal((await act(command)).status,'stale');
  publish(q);
  assert.equal((await act(command)).status,'applied');
  assert.equal((await act(command)).status,'duplicate');
  assert.deepEqual(f.answers,[['a',{ questionId:'q1',text:'CSV' }]]);
  publish({ ...q, questionId:'private',question:'请输入密码' });
  assert.ok(!rows.at(-1)!.rows[0]!.controls.some(c => c.action === 'answer'));
  assert.doesNotMatch(JSON.stringify(rows.at(-1)),/请输入密码/);
});

test('live snapshots select one visible turn, retain controls and omit hidden reasoning, child content and tool data', t => {
  const f = fixture(t);
  f.store.listTurns = () => assert.fail('live snapshot scanned a transcript');
  const frames: unknown[] = [];
  const close = f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('unexpected stop'));
  t.after(close);
  assert.deepEqual(f.reads, []);
  assert.equal(frames.length, 1);
  const first = JSON.parse(JSON.stringify(frames[0]));
  assert.equal(first.kind, 'snapshot');
  assert.equal(first.rows.length, 1);
  const row = first.rows[0];
  assert.equal(row.turnId, 'current');
  assert.equal(row.phase, 'tool_running');
  assert.equal(row.excerpt, 'visible');
  assert.deepEqual(row.children, [{ agentId: 'child', agentType: 'explore', role: 'explore', phase: 'running', status: 'running', modelId: null }]);
  assert.equal(row.contextPercent, 20);
  assert.equal(row.cachePercent, 30);
  assert.equal(row.lease, null);
  assert.ok(row.controls.some((card: { action: string }) => card.action === 'cancel'));
  assert.doesNotMatch(JSON.stringify(frames), /SECRET/);
});

/** Simulate a single connection's write/drain behavior without starting an application. */
function connect(t: TestContext, f: ReturnType<typeof fixture>, since: unknown, blocked = false) {
  const frames: LiveFrame[] = [];
  const events = new EventEmitter();
  const response = Object.assign(events, {
    setHeader() {}, writeHead() {}, flushHeaders() {}, writableEnded: false, destroyed: false, writableLength: 0, blocked,
    write(text: string) {
      if (text.startsWith('data: ')) frames.push(JSON.parse(text.slice(6)));
      return !this.blocked;
    },
    end() { this.writableEnded = true; events.emit('close'); },
    destroy() { this.destroyed = true; events.emit('close'); },
  });
  const router = createChatHttp({ missionControl: f.service, bus: f.bus } as unknown as ChatHttpContext);
  const url = '/api/chat/events';
  const done = router.handle(url, { method: 'POST', url } as IncomingMessage, response as unknown as ServerResponse, {
    readJson: async () => ({ since }), securityHeaders() {}, fail(status, message) { throw Error(`${status} ${message}`); },
    async send() { assert.fail('SSE must write frames directly'); },
    call: async operation => operation(),
  } satisfies ChatHttpHelpers);
  void done.catch(() => {});
  t.after(() => { router.close(); response.end(); });
  return { frames, response, done };
}

test('live SSE is opt-in, validates cursor authority, isolates slow readers and waits for drain before another write', async t => {
  const f = fixture(t);
  const since = { mission: scope, live: true };
  for (const bad of [{ ...since, actor: 'operator' }, { ...since, live: 'true' }, { ...since, cursor: {
    generation: 'test', scope: 'all', watermark: 0, aclVersion: 22 } }]) {
    await assert.rejects(connect(t, f, bad).done, /400/);
  }
  const old = connect(t, f, { mission: scope });
  const slow = connect(t, f, since, true);
  const fast = connect(t, f, since);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slow.frames.length, 1);
  assert.equal(fast.frames[0]!.rows[0]!.excerpt, 'visible');
  assert.equal('excerpt' in old.frames[0]!.rows[0]!, false);
  assert.ok(slow.frames[0]!.cursor.aclVersion);
  f.bus.emit({ type: 'turn', turn: f.turn });
  assert.equal(fast.frames.length, 2);
  assert.equal(slow.frames.length, 1);
  assert.equal(slow.response.listenerCount('drain'), 1);
  slow.response.blocked = false;
  slow.response.emit('drain');
  assert.equal(slow.frames.length, 2);
  assert.equal(slow.response.listenerCount('drain'), 0);
  const replay = connect(t, f, { ...since, cursor: slow.frames[0]!.cursor });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(replay.frames[0]!.kind, 'delta');
  assert.equal(replay.frames[0]!.cursor.watermark, f.bus.lastSeq);
  slow.response.end();
  assert.equal(await slow.done, true);
  f.bus.emit({ type: 'turn', turn: f.turn });
  assert.equal(slow.frames.length, 2);
});

test('a blocked SSE socket drops stale ACL frames before drain and disconnects after five seconds', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = connect(t, f, { mission: scope, live: true }, true);
  await new Promise(resolve => setImmediate(resolve));
  f.bus.emit({ type: 'turn', turn: f.turn });
  const moved = { ...f.owner, project: 'beta' };
  f.store.saveConversation(moved);
  f.bus.emit({ type: 'conversation', conversation: moved });
  slow.response.emit('drain');
  assert.equal(slow.frames.length, 2);
  assert.deepEqual(slow.frames[1]!.rows, []);
  t.mock.timers.tick(4999);
  assert.equal(slow.response.destroyed, false);
  t.mock.timers.tick(1);
  assert.equal(slow.response.destroyed, true);
  assert.equal(slow.response.listenerCount('drain'), 0);
  assert.equal(await slow.done, true);
});

test('a stalled reader cannot accumulate more than 256 KiB and an expired ring recovers the current host snapshot', async t => {
  const f = fixture(t, 2000);
  const slow = connect(t, f, { mission: scope, live: true }, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slow.frames.length, 1);
  for (let i = 0; i < 257 && !slow.response.destroyed; i++) f.bus.emit({ type: 'turn', turn: f.turn });
  assert.equal(slow.response.destroyed, true);
  assert.equal(slow.frames.length, 1);
  for (let i = 0; i < 2001; i++) f.bus.emit({ type: 'automation_changed', visibility: 'private' });
  const done = { ...f.turn, status: 'error' as const, blocks: [{ kind: 'error' as const, id: 'e', message: 'SECRET-error' }] };
  f.store.saveTurn(done);
  f.bus.emit({ type: 'turn', turn: done });
  const back = connect(t, f, { mission: scope, cursor: slow.frames[0]!.cursor, live: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(back.frames[0]!.kind, 'snapshot');
  assert.equal(back.frames[0]!.rows[0]!.state, 'failed');
  assert.doesNotMatch(JSON.stringify(back.frames), /SECRET/);
});

test('live deltas coalesce host text without scanning owners or crossing approval, question or terminal boundaries', async t => {
  const f = fixture(t);
  const frames: LiveFrame[] = [];
  const blocks: Turn['blocks'] = [{ kind: 'text', id: 'out', text: 'A' }];
  f.live.set('a', blocks);
  t.after(f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('unexpected stop')));
  let scans = 0;
  const list = f.store.listConversations;
  f.store.listConversations = () => { scans++; return list(); };
  const target = { conversationId: 'a', turnId: 'current' };
  const delta = { ...target, type: 'delta', blockId: 'out', field: 'text', delta: 'SECRET-event' } as const;
  f.bus.emit({ ...delta, visibility: 'private' });
  f.bus.emit({ ...delta, conversationId: 'b', turnId: 'other' });
  f.bus.emit({ ...delta, blockId: 'hidden' });
  for (const text of ['AB', 'ABC']) {
    blocks[0] = { kind: 'text', id: 'out', text };
    f.bus.emit(delta);
  }
  assert.equal(frames.length, 1);
  const approval = { kind: 'approval', id: 'p', approvalId: 'p', toolName: 'bash',
    summary: 'rm -rf SECRET-command --token=SECRET-token', decision: 'pending' } as const;
  blocks.push(approval);
  f.bus.emit({ ...target, type: 'block', block: approval });
  assert.equal(frames.length, 3);
  assert.equal(frames[1]!.rows[0]!.excerpt, 'ABC');
  assert.equal(frames[1]!.rows[0]!.phase, 'streaming');
  assert.equal(frames[1]!.cursor.watermark, 5);
  assert.equal(frames[2]!.fromSeq, 6);
  const waiting = frames[2]!.rows[0]!;
  assert.equal(waiting.phase, 'awaiting_approval');
  assert.match(waiting.approvals[0]!.summary, /主窗/);
  assert.ok(!waiting.controls.some(card => card.action === 'approve'));
  blocks[1] = { ...approval, decision: 'deny' };
  f.bus.emit({ ...target, type: 'block', block: blocks[1] });
  blocks[0] = { kind: 'text', id: 'out', text: 'ABCD' };
  f.bus.emit(delta);
  await new Promise(resolve => setTimeout(resolve, 125));
  assert.equal(frames.at(-1)!.rows[0]!.excerpt, 'ABCD');
  assert.deepEqual(frames.at(-1)!.rows[0]!.text, { blockId: 'out', offset: 0, text: 'ABCD' });
  const question = { kind: 'question', id: 'q', questionId: 'q', question: '是否继续测试？' } as const;
  blocks.push(question);
  f.bus.emit({ ...target, type: 'block', block: question });
  assert.equal(frames.at(-1)!.rows[0]!.phase, 'awaiting_answer');
  assert.equal(frames.at(-1)!.rows[0]!.questions[0]!.question, '是否继续测试？');
  const done = { ...f.turn, status: 'done' as const, blocks: [blocks[0]!] };
  f.store.saveTurn(done);
  f.bus.emit({ type: 'turn', turn: done });
  assert.equal(frames.at(-1)!.rows[0]!.state, 'completed');
  assert.equal(scans, 0);
  assert.equal(f.reads.length, 0);
  assert.doesNotMatch(JSON.stringify(frames), /SECRET/);
});

test('routing metadata is bound to a public main turn and survives reconnect without exposing raw reasons', async t => {
  const f = fixture(t);
  const frames: LiveFrame[] = [];
  const close = f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('unexpected stop'));
  const initial = frames[0]!.cursor;
  const route = { type: 'expert_routed', conversationId: 'a', payload: { turnId: 'current', mode: 'chat', complexity: 'simple',
    expert: 'explore', fingerprint: 'a'.repeat(64), reason: '本地裁决', rejected: 'SECRET-rejected', calls: 0, dispatched: true } } as const;
  f.bus.emit(route);
  f.bus.emit({ ...route, visibility: 'private', payload: { ...route.payload, expert: 'SECRET-private' } });
  f.bus.emit({ ...route, agent_id: 'another', payload: { ...route.payload, expert: 'SECRET-agent' } });
  f.bus.emit({ type: 'model_routed', conversationId: 'a', payload: { turnId: 'current', tier: 'legacy',
    selectedModel: 'fixture/old', actualModel: 'fixture/new', reason: 'SECRET-reason', trigger: 'fallback' } });
  close();
  t.after(f.service.subscribeLive(missionOperator, scope, initial, frame => frames.push(frame), () => assert.fail('unexpected stop')));
  assert.equal(frames.at(-1)!.kind, 'delta');
  const row = frames.at(-1)!.rows[0]!;
  assert.equal(row.expert, 'explore');
  assert.equal(row.fingerprint, 'a'.repeat(64));
  assert.equal(row.why, '本地裁决');
  assert.match(row.fallback!, /fixture\/new/);
  assert.doesNotMatch(JSON.stringify(frames), /SECRET/);
});

test('moving or deleting an owner invalidates pending text and a revoked cursor cannot replay it', async t => {
  const f = fixture(t, 3);
  const frames: LiveFrame[] = [];
  const onFrame = (frame: LiveFrame) => { frames.push(frame); };
  const stop = () => assert.fail('unexpected disconnect');
  const close = f.service.subscribeLive(missionOperator, scope, undefined, onFrame, stop);
  const cursor = frames[0]!.cursor;
  f.live.set('a', [{ kind: 'text', id: 'out', text: 'REVOKED' }]);
  f.bus.emit({ type: 'delta', conversationId: 'a', turnId: 'current', blockId: 'out', field: 'text', delta: 'REVOKED' });
  const moved = { ...f.owner, project: 'beta' };
  f.store.saveConversation(moved);
  f.bus.emit({ type: 'conversation', conversation: moved });
  await new Promise(resolve => setTimeout(resolve, 110));
  close();
  assert.equal(frames.length, 2);
  assert.equal(frames[1]!.kind, 'snapshot');
  assert.deepEqual(frames[1]!.rows, []);
  assert.notEqual(frames[1]!.cursor.aclVersion, cursor.aclVersion);
  f.service.subscribeLive(missionOperator, scope, cursor, onFrame, stop)();
  assert.equal(frames.at(-1)!.kind, 'snapshot');
  assert.deepEqual(frames.at(-1)!.rows, []);
  assert.doesNotMatch(JSON.stringify(frames), /REVOKED/);
  f.store.saveConversation(f.owner);
  f.live.clear();
  for (let i = 0; i < 5; i++) f.bus.emit({ type: 'automation_changed', visibility: 'private' });
  for (const previous of [cursor, { ...cursor, generation: 'other', watermark: f.bus.lastSeq },
    { ...cursor, watermark: f.bus.lastSeq + 1 }, { ...cursor, scope: 'other', watermark: f.bus.lastSeq }]) {
    f.service.subscribeLive(missionOperator, scope, previous, onFrame, stop)();
    assert.equal(frames.at(-1)!.kind, 'snapshot');
    assert.equal(frames.at(-1)!.rows.length, 1);
  }
  t.after(f.service.subscribeLive(missionOperator, scope, undefined, onFrame, stop));
  f.store.deleteConversation('a');
  f.bus.emit({ type: 'conversation_deleted', conversationId: 'a' });
  assert.deepEqual(frames.at(-1)!.rows, []);
});

test('a chunked snapshot has one watermark, stops on revocation, and never exceeds the byte budget', t => {
  const f = fixture(t);
  for (let i = 0; i < 130; i++) {
    const id = 'owner-' + i;
    f.store.saveConversation({ ...f.owner, id, title: '甲'.repeat(240) });
    f.store.saveTurn({ ...f.turn, id: 'turn-' + i, conversationId: id, blocks: [{ kind: 'text', id: 't', text: '乙'.repeat(240) }] });
  }
  const frames: LiveFrame[] = [];
  const stop = () => assert.fail('unexpected stop');
  f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), stop)();
  assert.ok(frames.length > 1);
  assert.equal(frames.flatMap(frame => frame.rows).length, 131);
  for (const [index, frame] of frames.entries()) {
    assert.deepEqual(frame.chunk, { index, total: frames.length });
    assert.deepEqual(frame.cursor, frames[0]!.cursor);
    assert.equal(frame.eventId, frames[0]!.eventId);
    assert.ok(Buffer.byteLength('data: ' + JSON.stringify(frame) + '\n\n') <= 256 * 1024);
  }
  let authorized = true;
  const second: LiveFrame[] = [];
  t.after(f.service.subscribeLive(() => authorized, scope, undefined, frame => {
    second.push(frame);
    if (second.length === 1) {
      authorized = false;
      f.bus.emit({ type: 'conversation', conversation: f.owner });
    }
  }, stop));
  assert.equal(second.length, 2);
  assert.equal(second[1]!.kind, 'snapshot');
  assert.deepEqual(second[1]!.rows, []);
  assert.notEqual(second[0]!.cursor.aclVersion, second[1]!.cursor.aclVersion);
});

test('a safe budget approval preserves the host version and a completed command exposes only its durable receipt', async t => {
  const f = fixture(t);
  const summary = '本轮已用 300 tokens，预算间隔 250。继续本轮吗？';
  f.store.saveTurn({ ...f.turn, blocks: [{ kind: 'approval', id: 'ask', approvalId: 'budget', toolName: 'turn_budget', summary, decision: 'pending' }] });
  const frames: LiveFrame[] = [];
  t.after(f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('unexpected stop')));
  const row = frames[0]!.rows[0]!;
  assert.equal(row.approvals[0]!.summary, summary);
  const approve = row.controls.find(card => card.action === 'approve')!;
  const receipt = await f.service.act(missionOperator, { ...approve, idempotencyKey: 'SECRET-request' });
  assert.equal(receipt.status, 'applied');
  assert.deepEqual(frames.at(-1)!.rows[0]!.receipt, { receiptId: receipt.receiptId, resourceId: 'budget',
    resourceVersion: approve.expectedVersion, action: 'approve', status: 'applied' });
  assert.doesNotMatch(JSON.stringify(frames), /SECRET/);
});

test('a multi-page SSE snapshot is pulled one page per drain without overflowing the connection queue', async t => {
  const f = fixture(t);
  for (let i = 0; i < 290; i++) {
    const id = 'session-' + i;
    f.store.saveConversation({ ...f.owner, id, title: '甲'.repeat(240) });
    f.store.saveTurn({ ...f.turn, id: 'turn-' + i, conversationId: id, blocks: [{ kind: 'text', id: 't', text: '乙'.repeat(240) }] });
  }
  const slow = connect(t, f, { mission: scope, live: true }, true);
  await new Promise(resolve => setImmediate(resolve));
  const total = slow.frames[0]!.chunk!.total;
  assert.ok(total > 2);
  for (let index = 1; index < total; index++) {
    assert.equal(slow.response.destroyed, false);
    assert.equal(slow.frames.length, index);
    slow.response.emit('drain');
    assert.equal(slow.frames[index]!.chunk!.index, index);
    assert.equal(slow.frames[index]!.eventId, slow.frames[0]!.eventId);
  }
  assert.equal(slow.frames.flatMap(frame => frame.rows).length, 291);
});

test('subscription before the snapshot and an incomplete replay both force a continuous, authorized result', t => {
  const f = fixture(t);
  const frames: LiveFrame[] = [];
  const stop = () => assert.fail('unexpected disconnect');
  const close = f.service.subscribeLive(missionOperator, scope, undefined, frame => {
    frames.push(frame);
    if (frames.length === 1) f.bus.emit({ type: 'turn', turn: f.turn });
  }, stop);
  assert.deepEqual(frames.map(frame => [frame.kind, frame.fromSeq, frame.toSeq]), [['snapshot', 0, 0], ['delta', 1, 1]]);
  close();
  const since = f.bus.since;
  f.bus.since = after => since(after).filter(event => event.seq !== 1);
  f.service.subscribeLive(missionOperator, scope, frames[0]!.cursor, frame => frames.push(frame), stop)();
  assert.equal(frames.at(-1)!.kind, 'snapshot');
  assert.equal(frames.at(-1)!.cursor.watermark, 1);
});

test('only a live admitted writer reports its scope count, and only safe local prompts keep inline actions', t => {
  const f = fixture(t);
  const writer = { kind: 'subagent', id: 'agent:1', agentId: 'worker', status: 'running', agentType: 'write',
    summary: 'SECRET-work', modelId: null, description: 'SECRET-description', childTurns: [],
    delegation: { writer: true, parallel: 1, reason: 'SECRET-notes', files: ['SECRET-file'] } } satisfies Turn['blocks'][number];
  const safe = { kind: 'approval', id: 'safe', toolName: 'bash', approvalId: 'safe',
    summary: '审批原因：本次需要确认\n运行命令：git status', decision: 'pending' } as const;
  const blocks: Turn['blocks'] = [
    writer, safe, { ...safe, id: 'danger', approvalId: 'danger', summary: safe.summary + ' && echo SECRET' },
    { kind: 'question', id: 'q', questionId: 'q', question: '请输入密码 SECRET' },
  ];
  f.live.set('a', blocks);
  const frames: LiveFrame[] = [];
  t.after(f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('disconnect')));
  const row = frames[0]!.rows[0]!;
  assert.match(row.lease!, /worker.*1/);
  assert.equal(row.children[0]!.role, 'write');
  assert.match(row.approvals[0]!.summary, /Git/);
  assert.equal(row.approvals[0]!.requiresMain, false);
  assert.equal(row.approvals[1]!.requiresMain, true);
  assert.deepEqual(row.controls.filter(c => c.action === 'approve').map(c => c.resourceId), ['safe']);
  assert.match(row.questions[0]!.question, /主窗/);
  blocks[0] = { ...writer, status: 'failed', delegation: { ...writer.delegation, rejected: 'SECRET-conflict' } };
  f.bus.emit({ type: 'turn', turn: f.turn });
  assert.equal(frames.at(-1)!.rows[0]!.lease, null);
  assert.doesNotMatch(JSON.stringify(frames), /SECRET/);
});

test('private IM text and prompts stay out of live frames, including credential-shaped titles', t => {
  const f = fixture(t);
  f.store.saveConversation({ ...f.owner, origin: 'bot:chat:v2:private:SECRET-id', title: 'SECRET-private-title' });
  f.store.saveTurn({ ...f.turn, blocks: [
    { kind: 'text', id: 't', text: 'SECRET-IM' }, { kind: 'question', id: 'q', questionId: 'q', question: '仅私聊' },
  ] });
  const frames: LiveFrame[] = [];
  t.after(f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('disconnect')));
  const row = frames[0]!.rows[0]!;
  assert.equal(row.mode, 'bot');
  assert.equal(row.excerpt, null);
  assert.equal(row.text, null);
  assert.doesNotMatch(JSON.stringify(frames), /SECRET|仅私聊/);
});

test('an idle conversation has no invented turn and route phases recover when the next public block arrives', async t => {
  const f = fixture(t);
  f.store.saveConversation({ ...f.owner, id: 'empty', lastStatus: 'idle' });
  f.live.set('a', [{ kind: 'text', id: 'out', text: 'safe' }]);
  const frames: LiveFrame[] = [];
  t.after(f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('disconnect')));
  const empty = frames[0]!.rows.find(row => row.conversationId === 'empty')!;
  assert.equal(empty.phase, 'idle');
  assert.equal(empty.turnId, null);
  assert.deepEqual(empty.controls, []);
  f.bus.emit({ type: 'model_routed', conversationId: 'a', payload: {
    turnId: 'current', actualModel: 'fixture/alternate', trigger: 'fallback', reason: 'SECRET', tier: 'legacy' } });
  assert.equal(frames.at(-1)!.rows[0]!.phase, 'fallback');
  f.bus.emit({ type: 'delta', conversationId: 'a', turnId: 'current', field: 'text', blockId: 'out', delta: 'SECRET' });
  await new Promise(resolve => setTimeout(resolve, 110));
  assert.equal(frames.at(-1)!.rows[0]!.phase, 'streaming');
  assert.doesNotMatch(JSON.stringify(frames), /SECRET/);
});

test('a caught-up cursor never advertises a reversed interval or advances on a heartbeat', t => {
  const f = fixture(t);
  const frames: LiveFrame[] = [];
  const open = (cursor?: LiveFrame['cursor']) => f.service.subscribeLive(missionOperator, scope, cursor,
    frame => frames.push(frame), () => assert.fail('disconnect'));
  open()();
  open(frames[0]!.cursor)();
  const ack = frames[1]!;
  assert.equal(ack.kind, 'delta');
  assert.deepEqual(ack.rows, []);
  assert.equal(ack.fromSeq, ack.toSeq);
  assert.deepEqual(ack.cursor, frames[0]!.cursor);
});

test('20 simultaneous sessions at 10 updates per second do not rescan conversations, lose controls or cross projects', t => {
  const f = fixture(t, 2000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let n = 0; n < 20; n++) {
    f.store.saveConversation({ ...f.owner, id: 'session-' + n });
    f.store.saveTurn({ ...f.turn, id: 'turn-' + n, conversationId: 'session-' + n, blocks: [] });
  }
  const frames: LiveFrame[] = [];
  t.after(f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('disconnect')));
  let scans = 0;
  const list = f.store.listConversations;
  f.store.listConversations = () => { scans++; return list(); };
  for (let tick = 1; tick <= 10; tick++) {
    for (let n = 0; n < 20; n++) {
      const conversationId = 'session-' + n;
      const turnId = 'turn-' + n;
      f.live.set(conversationId, [{ kind: 'text', id: 'out', text: conversationId + '-' + tick }]);
      f.bus.emit({ type: 'delta', conversationId, turnId, blockId: 'out', field: 'text', delta: 'SECRET-event' });
    }
    f.bus.emit({ type: 'turn', turn: { ...f.turn, id: 'other', conversationId: 'b' } });
    t.mock.timers.tick(100);
    const frame = frames[tick]!;
    assert.equal(frame.fromSeq, frames[tick - 1]!.toSeq + 1);
    assert.equal(frame.rows.length, 20);
    for (const row of frame.rows) {
      assert.equal(row.projectId, 'alpha');
      assert.equal(row.excerpt, row.conversationId + '-' + tick);
      assert.ok(row.controls.some(card => card.action === 'cancel'));
    }
  }
  assert.equal(scans, 0);
  assert.equal(frames.length, 11);
  assert.doesNotMatch(JSON.stringify(frames), /SECRET/);
});

test('a burst of distinct sessions flushes bounded batches before the coalescing timer elapses', t => {
  const f = fixture(t, 2000);
  for (let n = 0; n < 257; n++) {
    f.store.saveConversation({ ...f.owner, id: 'burst-' + n });
    f.store.saveTurn({ ...f.turn, id: 'turn-' + n, conversationId: 'burst-' + n, blocks: [] });
  }
  const frames: LiveFrame[] = [];
  t.after(f.service.subscribeLive(missionOperator, scope, undefined, frame => frames.push(frame), () => assert.fail('disconnect')));
  for (let n = 0; n < 257; n++) {
    const conversationId = 'burst-' + n;
    f.live.set(conversationId, [{ kind: 'text', id: 'out', text: '甲'.repeat(240) }]);
    f.bus.emit({ type: 'delta', conversationId, turnId: 'turn-' + n, blockId: 'out', field: 'text', delta: 'SECRET' });
  }
  const updates = frames.filter(frame => frame.kind === 'delta');
  assert.ok(updates.length > 0);
  for (const frame of updates) {
    assert.ok(frame.rows.length <= 256);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) + 8 <= 256 * 1024);
    assert.equal(frame.rows.at(-1)!.rowVersion, frame.toSeq);
  }
});

test('reopening Console restores public routing and ledger charges, never raw tool text',t=>{
  const f=fixture(t,2);
  f.turn.blocks=[{kind:'text',id:'out',text:'<tool_call_123> <function=foo>SECRET</function>'}];
  f.turn.usage!.costUSD=.129914;
  f.store.saveTurn(f.turn);
  f.bus.emit({type:'model_routed',conversationId:'a',payload:{turnId:'current',actualModel:'fixture/a',selectedModel:'fixture/b',tier:'legacy',reason:'magpie',trigger:'fallback'}});
  for(let i=0;i<4;i++)f.bus.emit({type:'turn',turn:f.turn});
  const frames:LiveFrame[]=[];
  t.after(f.service.subscribeLive(missionOperator,scope,undefined,r=>frames.push(r),()=>assert.fail('stop')));
  const row=frames.at(-1)!.rows[0]!;
  assert.equal(row.modelId,'fixture/a');
  assert.equal(row.originalModelId,'fixture/b');
  assert.equal(row.billing?.costs[0]?.amount,.129914);
  assert.equal(row.excerpt,null);
  assert.equal(row.protocol,true);
  assert.doesNotMatch(JSON.stringify(row),/SECRET/);
});

test('Console totals match last-turn ledger and never double charge a legacy summary',t=>{
 const f=fixture(t);
 f.turn.usage!.costUSD=100;
 f.store.saveTurn(f.turn);
 const ledger=usageLedger(f.store.db);
 const base={conversationId:'a',turnId:'current',modelId:'fixture/a',ttftMs:null,decodeMs:null,llmMs:null,toolMs:0,input:4,output:1,cacheRead:1,cacheWrite:0};
 ledger.record({...base,cost:.5,currency:'USD',costSource:'gateway'});
 ledger.record({...base,cost:.2,currency:'USD',costSource:'catalog'});
 ledger.record({...base,cost:null,currency:null,costSource:null});
 const frames:LiveFrame[]=[];
 t.after(f.service.subscribeLive(missionOperator,scope,undefined,r=>frames.push(r),()=>assert.fail('stop')));
 assert.equal(frames.at(-1)!.rows[0]!.observedTokens,18);
 assert.deepEqual(frames.at(-1)!.rows[0]!.billing,{costs:[{currency:'USD',amount:.7,estimated:true}],missing:1});
});

test('review cost and gateway correction survive reopening without promoting a suggested expert',t=>{
 const f=fixture(t);
 const ledger=usageLedger(f.store.db);
 const base={conversationId:'a',turnId:'current',modelId:'fixture/a',ttftMs:null,decodeMs:null,llmMs:null,toolMs:0,input:4,output:1,cacheRead:1,cacheWrite:0};
 const main=ledger.record({...base,cost:9,currency:'USD',costSource:'catalog'});
 f.bus.emit({type:'expert_routed',conversationId:'a',payload:{turnId:'current',mode:'chat',complexity:'simple',expert:'explore',
    fingerprint:'a'.repeat(64),reason:'建议',rejected:'',calls:0,dispatched:false}});
 ledger.record({...base,stage:'review',cost:.2,currency:'USD',costSource:'catalog'});
 ledger.setCost(main.id,.5,'USD','gateway');
 const frames:LiveFrame[]=[];
 t.after(f.service.subscribeLive(missionOperator,scope,undefined,r=>frames.push(r),()=>assert.fail('stop')));
 const row=frames.at(-1)!.rows[0]!;
 assert.equal(row.observedTokens,12);
 assert.equal(row.dispatched,false);
 assert.deepEqual(row.billing,{costs:[{currency:'USD',amount:.7,estimated:true}],missing:0});
});
