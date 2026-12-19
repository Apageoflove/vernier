/** Host actions and their durable operator receipts, exercised with an offline engine. */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createEventBus } from '../../src/chat/events.ts';
import { createMissionControl, missionOperator } from '../../src/chat/mission-control.ts';
import { openChatStore } from '../../src/chat/store.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Reopen the real chat database while keeping the observed host calls available to assertions. */
function fixture(t: TestContext) {
  const path = mkdtempSync(join(tmpRoot, 'mission-'));
  let store = openChatStore(path);
  t.after(() => store.db.close());
  const bus = createEventBus({ capacity: 3 });
  const calls: unknown[][] = [];
  const at = '2026-12-11T01:00:00Z';
  const conversation: Conversation = { id: 'session-a', title: 'Alpha', project: 'project-a', origin: 'user',
    pinned: false, archived: false, createdAt: at, updatedAt: at, lastStatus: 'running', unread: false,
    modelId: null, mode: 'chat', permission: 'ask', thinking: 'off' };
  const turn: Turn = { id: 'turn-a', conversationId: conversation.id, startedAt: at, endedAt: null, status: 'running',
    blocks: [{ kind: 'approval', id: 'block', approvalId: 'approval-a', toolName: 'bash', summary: 'Review', decision: 'pending' }],
    attachments: [], modelId: null, usage: null, userText: 'private input', undone: false };
  store.saveConversation(conversation);
  store.saveTurn(turn);
  const engine = {
    getConversation(id: string) { return { conversation: store.getConversation(id)!, turns: store.listTurns(id) }; },
    resolveApproval(...args: [string, 'allow' | 'deny' | 'allow_always']) {
      calls.push(args);
      const saved = store.getTurn(turn.id)!;
      for (const block of saved.blocks) if (block.kind === 'approval') block.decision = args[1];
      store.saveTurn(saved);
    },
    async abort(id: string) { calls.push(['abort', id]); },
    async skipTool(id: string, tool: string) { calls.push(['skip', id, tool]); return true; },
    async pauseTurn(id: string, expected: string) { calls.push(['pause', id, expected]); return true; },
    async resumeTurn(id: string, expected: string) { calls.push(['resume', id, expected]); return true; },
    async steerTurn(id: string, expected: string, input: { text: string; requestId: string }) {
      calls.push(['steer', id, expected, input]); return true;
    },
  };
  const open = () => createMissionControl({ store, engine, bus, projectIdFor: item => item.project });
  return { service: open(), engine, calls, turn, conversation, bus, get store() { return store; },
    reopen() { store.db.close(); store = openChatStore(path); return open(); } };
}

test('the same approval from two surfaces and after restart has one durable receipt and one two-argument host call', async t => {
  const f = fixture(t);
  const card = f.service.controls(missionOperator, f.conversation.id).find(item => item.action === 'approve')!;
  assert.equal(card.resourceId, 'approval-a');
  const input = { ...card, idempotencyKey: 'key-a' };
  const sameSession = (conversation: Conversation) => conversation.id === f.conversation.id;
  const [first, second] = await Promise.all([f.service.act(missionOperator, input), f.service.act(sameSession, input)]);
  assert.equal(first.status, 'applied');
  assert.equal(second.status, 'duplicate');
  assert.equal(first.receiptId, second.receiptId);
  assert.deepEqual(f.calls, [['approval-a', 'allow']]);
  const reopened = f.reopen();
  assert.deepEqual(await reopened.act(sameSession, input), second);
  assert.equal((await reopened.act(sameSession, { ...input, action: 'deny' })).status, 'conflict');
  assert.equal((await reopened.act(() => false, input)).status, 'forbidden');
  assert.equal((await reopened.act(sameSession, { ...input, idempotencyKey: 'old-card' })).status, 'stale');
  assert.equal(f.calls.length, 1);
});

test('pause/resume retain the current turn and pending items, a stale pause cannot act after resume, only cancel aborts', async t => {
  const f = fixture(t);
  const pending = [...f.turn.blocks, { kind: 'question' as const, id: 'q', questionId: 'q', question: 'Continue?' }];
  f.store.saveTurn({ ...f.turn, blocks: pending });
  const cards = () => f.service.controls(missionOperator, f.conversation.id);
  const pause = cards().find(card => card.action === 'pause')!;
  assert.ok(!cards().some(card => card.action === 'steer'));
  f.engine.pauseTurn = async (id, expected) => {
    f.calls.push(['pause', id, expected]);
    f.store.saveTurn({ ...f.store.getTurn(expected)!, operatorPause: 'requested' });
    return true;
  };
  f.engine.resumeTurn = async (id, expected) => {
    f.calls.push(['resume', id, expected]);
    f.store.saveTurn({ ...f.turn, blocks: pending });
    return true;
  };
  assert.equal((await f.service.act(missionOperator, { ...pause, idempotencyKey: 'pause' })).status, 'applied');
  assert.deepEqual(f.store.getTurn(f.turn.id)?.blocks, pending);
  assert.equal((await f.service.act(missionOperator, { ...cards().find(card => card.action === 'resume'), idempotencyKey: 'resume' })).status, 'applied');
  assert.equal((await f.service.act(missionOperator, { ...pause, idempotencyKey: 'stale-pause' })).status, 'stale');
  assert.equal((await f.service.act(missionOperator, { ...cards().find(card => card.action === 'cancel'), idempotencyKey: 'stop' })).status, 'applied');
  assert.deepEqual(f.calls, [['pause', 'session-a', 'turn-a'], ['resume', 'session-a', 'turn-a'], ['abort', 'session-a']]);
});

test('a skip is offered only for the exact public host-announced skippable tool; steer, cancel and approvals reject obsolete resources', async t => {
  const f = fixture(t);
  const cards = () => f.service.controls(missionOperator, f.conversation.id);
  f.store.saveTurn({ ...f.turn, blocks: [...f.turn.blocks,
    { kind: 'tool', id: 'tool-a', name: 'build', args: {}, startedAt: f.turn.startedAt, endedAt: null, status: 'running', result: '' }] });
  const slow = { type: 'tool_slow' as const, conversationId: f.conversation.id,
    payload: { turnId: f.turn.id, toolCallId: 'tool-a', toolName: 'build', skippable: true, at: f.turn.startedAt } };
  f.bus.emit({ ...slow, visibility: 'private' });
  assert.equal(cards().some(card => card.action === 'skip'), false);
  f.bus.emit(slow);
  const skip = cards().find(card => card.action === 'skip')!;
  assert.equal(skip.resourceId, 'tool-a');
  assert.equal((await f.service.act(missionOperator, { ...skip, idempotencyKey: 'skip' })).status, 'applied');
  const steer = cards().find(card => card.action === 'steer')!;
  const result = await f.service.act(missionOperator, { ...steer, text: 'Change scope', idempotencyKey: 'steer' });
  assert.equal(result.status, 'applied');
  assert.deepEqual(f.calls, [['skip', 'session-a', 'tool-a'], ['steer', 'session-a', 'turn-a', { text: 'Change scope', requestId: result.receiptId }]]);
  const old = cards();
  f.store.saveTurn({ ...f.turn, id: 'turn-b' });
  for (const card of old) assert.equal((await f.service.act(missionOperator,
    { ...card, idempotencyKey: `old-${card.action}`, ...(card.action === 'steer' ? { text: 'late' } : {}) })).status, 'stale');
  assert.equal((await f.service.act(missionOperator, { ...old[0], token: 'forged', idempotencyKey: 'forged' })).status, 'invalid');
  assert.equal(f.calls.length, 2);
});

test('an ambiguous host failure survives reopen and cannot be dispatched under a fresh key', async t => {
  const f = fixture(t);
  f.engine.pauseTurn = async () => { f.calls.push(['entered']); throw Error('host ended after dispatch'); };
  const card = f.service.controls(missionOperator, f.conversation.id).find(item => item.action === 'pause')!;
  const first = await f.service.act(missionOperator, { ...card, idempotencyKey: 'interrupted' });
  assert.equal(first.status, 'unconfirmed');
  const reopened = f.reopen();
  assert.deepEqual(await reopened.act(missionOperator, { ...card, idempotencyKey: 'interrupted' }), first);
  assert.equal((await reopened.act(missionOperator, { ...card, idempotencyKey: 'another-key' })).status, 'conflict');
  assert.deepEqual(f.calls, [['entered']]);
});

test('projection reads both projects from the host, patches one visible turn and rebuilds after rollover or restart', t => {
  const f = fixture(t);
  f.store.saveConversation({ ...f.conversation, id: 'session-b', project: 'project-b', title: 'Beta' });
  f.store.saveTurn({ ...f.turn, id: 'turn-b', conversationId: 'session-b' });
  f.store.saveTurn({ ...f.turn, id: 'hidden', conversationId: 'session-b', hidden: true });
  const all = { scope: 'all' as const };
  const initial = f.service.project(missionOperator, all);
  assert.equal(initial.kind, 'snapshot');
  assert.deepEqual(initial.rows.map(row => [row.projectId, row.turnId, row.waiting]).sort(),
    [['project-a', 'turn-a', true], ['project-b', 'turn-b', true]]);
  assert.equal(JSON.stringify(initial).includes('private input'), false);
  const alpha = { scope: 'project' as const, projectId: 'project-a' };
  const onlyA = (conversation: Conversation) => conversation.id === 'session-a';
  const cursor = f.service.project(onlyA, alpha).cursor;
  f.bus.emit({ type: 'turn', turn: f.store.getTurn('turn-b')! });
  f.bus.emit({ type: 'turn', turn: f.turn, visibility: 'private' });
  const silent = f.service.project(onlyA, alpha, cursor);
  assert.deepEqual([silent.kind, silent.rows.length, silent.cursor.watermark], ['delta', 0, 2]);
  f.store.saveTurn({ ...f.turn, operatorPause: 'requested', blocks: [...f.turn.blocks,
    { kind: 'tool', id: 'busy', name: 'inflight', args: {}, result: '', startedAt: f.turn.startedAt, endedAt: null, status: 'running' }] });
  f.bus.emit({ type: 'turn', turn: { ...f.turn, status: 'done' } });
  const change = f.service.project(onlyA, alpha, silent.cursor);
  assert.deepEqual(change.rows.map(row => [row.turnId, row.operatorPause, row.inFlightTools]), [['turn-a', 'requested', 1]]);
  assert.equal(change.kind, 'delta');
  for (let count = 0; count < 4; count++) f.bus.emit({ type: 'automation_changed', visibility: 'private' });
  assert.equal(f.service.project(onlyA, alpha, change.cursor).kind, 'snapshot');
  assert.equal(f.service.project(onlyA, { scope: 'session', conversationId: 'session-b' }).rows.length, 0);
  const freshBus = createEventBus();
  const restart = createMissionControl({ store: f.store, bus: freshBus, engine: f.engine, projectIdFor: item => item.project });
  const full = restart.project(onlyA, alpha, change.cursor);
  assert.equal(full.kind, 'snapshot');
  assert.notEqual(full.cursor.generation, change.cursor.generation);
  assert.equal(restart.project(onlyA, alpha, { ...full.cursor, watermark: 100 }).kind, 'snapshot');
  assert.deepEqual(restart.project(onlyA, { scope: 'session', conversationId: 'other' }, full.cursor).rows, []);
});
