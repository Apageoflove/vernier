/**
 * Phase D / D3 (part): "why" traceability for the operator's own decisions.
 *
 * `projectWhy` already answered "why this model / why these rules / why this launch". It did not answer
 * "why did the turn change course": a steer, and the approvals a steer voided, were in the journal but had no
 * projection. The plan's D3 asks for steer and voided-approval traceability alongside model routing.
 *
 * Contract:
 *   - `steers` lists the steers that belong to this turn, in journal order, bounded like the other views:
 *     steer id, mode (steer / followUp), the state it landed in, and the journal ref;
 *   - `voidedApprovals` lists the approvals a steer voided, with the steer id that voided them;
 *   - both are scoped to the turn: another turn's or another session's events never appear, and private
 *     visibility is never read;
 *   - nothing leaks transcript text: the operator's steer text is not projected (only ids, modes and refs);
 *   - an old journal without these events still projects, with both views `unavailable` (no migration).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import { readWhy } from '../../src/chat/read-why.ts';

const start = '2026-12-09T00:00:00.000Z';
const end = '2026-12-09T00:00:01.250Z';
const secret = 'private-transcript-sentinel';
const modelId = 'auto/deepseek-v4.1-flash';

const conversation = (origin = 'user'): Conversation => ({ id: randomUUID(), title: secret, project: secret, origin, modelId,
  mode: 'chat', permission: 'ask', thinking: 'off', pinned: false, archived: false,
  createdAt: start, updatedAt: end, lastStatus: 'idle', unread: false });
const makeTurn = (conversationId: string, options: Partial<Turn> = {}): Turn => ({ id: randomUUID(), conversationId, userText: secret,
  modelId, attachments: [], blocks: [{ kind: 'text', id: randomUUID(), text: secret }], usage: null,
  startedAt: start, endedAt: end, status: 'done', undone: false, ...options });

function fixture(t: import('node:test').TestContext) {
  const runtime = mkdtempSync(join(tmpRoot, 'why-decisions-'));
  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime, origin: id => store.getConversation(id)?.origin });
  // After hooks run in registration order, so the database is closed before the directory is removed.
  t.after(() => { try { store.db.close(); } catch { /* already closed */ } });
  t.after(() => { try { rmSync(runtime, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }); } catch { /* a handle may linger briefly */ } });
  return { runtime, store, bus };
}

test('D3-01 a steer and the approvals it voided are projected for the turn that owns them', t => {
  const { runtime, store, bus } = fixture(t);
  const owner = conversation(); store.saveConversation(owner);
  const turn = makeTurn(owner.id); store.saveTurn(turn);
  const steerId = 'a3a3a3a3-0000-4000-8000-000000000001';

  bus.emit({ type: 'steer_submitted', conversationId: owner.id,
    payload: { steerId, turnId: turn.id, mode: 'steer', status: 'queued', while: 'model_stream', text: secret } });
  bus.emit({ type: 'steer_preempt_started', conversationId: owner.id,
    payload: { steerId, turnId: turn.id, while: 'model_stream', wastedTokensEstimate: 120, preservedToolResults: 1, at: start } });
  bus.emit({ type: 'steer_approval_voided', conversationId: owner.id,
    payload: { steerId, turnId: turn.id, approvalIds: ['approval-1', 'approval-2'], at: start } });
  bus.emit({ type: 'steer_delivered', conversationId: owner.id,
    payload: { steerId, turnId: turn.id, mode: 'steer', while: 'turn_end' } });
  bus.emit({ type: 'turn', turn });

  const value = readWhy(runtime, turn.id, owner.id)!;
  assert.ok(value, 'the projection exists');
  assert.equal(value.steers.availability, 'recorded', 'the steer is in the projection');
  assert.equal(value.steers.items.length, 1, 'one steer for this turn');
  const steer = value.steers.items[0]!;
  assert.equal(steer.steerId, steerId);
  assert.equal(steer.mode, 'steer');
  assert.equal(steer.while, 'turn_end', 'the delivered state is the latest recorded one');
  assert.equal(steer.wastedTokensEstimate, 120, 'the preemption cost is visible');
  assert.equal(steer.preservedToolResults, 1);
  assert.ok(steer.event.eventId, 'each steer carries its journal ref');

  assert.equal(value.voidedApprovals.availability, 'recorded');
  assert.equal(value.voidedApprovals.items.length, 1);
  assert.deepEqual(value.voidedApprovals.items[0]!.approvalIds, ['approval-1', 'approval-2']);
  assert.equal(value.voidedApprovals.items[0]!.steerId, steerId);

  // The operator's own words are never projected: this view explains the decision, it is not a transcript.
  assert.doesNotMatch(JSON.stringify(value), new RegExp(secret, 'u'));
});

test('D3-02 steers of another turn, another session and private events are not projected', t => {
  const { runtime, store, bus } = fixture(t);
  const owner = conversation(), other = conversation();
  store.saveConversation(owner); store.saveConversation(other);
  const turn = makeTurn(owner.id), sibling = makeTurn(owner.id), foreign = makeTurn(other.id);
  store.saveTurn(turn); store.saveTurn(sibling); store.saveTurn(foreign);
  const mine = 'a3a3a3a3-0000-4000-8000-000000000002';

  bus.emit({ type: 'steer_submitted', conversationId: owner.id, payload: { steerId: mine, turnId: turn.id, mode: 'steer', status: 'queued', while: 'model_stream', text: secret } });
  bus.emit({ type: 'steer_submitted', conversationId: owner.id, payload: { steerId: randomUUID(), turnId: sibling.id, mode: 'steer', status: 'queued', while: 'model_stream', text: secret } });
  bus.emit({ type: 'steer_submitted', conversationId: other.id, payload: { steerId: randomUUID(), turnId: foreign.id, mode: 'steer', status: 'queued', while: 'model_stream', text: secret } });
  bus.emit({ type: 'steer_submitted', conversationId: owner.id, visibility: 'private', payload: { steerId: randomUUID(), turnId: turn.id, mode: 'steer', status: 'queued', while: 'model_stream', text: secret } });
  // A journal row whose turnId is missing or null (an old writer, or a damaged line) must not be attributed
  // to this turn. The event type says string, so the malformed row is cast explicitly.
  bus.emit({ type: 'steer_submitted', conversationId: owner.id,
    payload: { steerId: randomUUID(), turnId: null, mode: 'followUp', status: 'queued', while: 'idle', text: secret } as unknown as { steerId: string; turnId: string; mode: 'followUp'; status: 'queued'; while: 'idle'; text: string } });
  bus.emit({ type: 'turn', turn });

  const value = readWhy(runtime, turn.id, owner.id)!;
  assert.deepEqual(value.steers.items.map(s => s.steerId), [mine], 'only this turn\'s own visible steer');
  assert.equal(value.voidedApprovals.availability, 'unavailable', 'nothing was voided');
});

test('D3-03 an old journal without steer events still projects, with both views unavailable', t => {
  const { runtime, store, bus } = fixture(t);
  const owner = conversation(); store.saveConversation(owner);
  const turn = makeTurn(owner.id); store.saveTurn(turn);
  bus.emit({ type: 'model_routed', conversationId: owner.id, payload: { turnId: turn.id, actualModel: modelId, tier: 'legacy', reason: 'magpie', trigger: 'turn' } });
  bus.emit({ type: 'turn', turn });

  const value = readWhy(runtime, turn.id, owner.id)!;
  assert.equal(value.steers.availability, 'unavailable');
  assert.deepEqual(value.steers.items, []);
  assert.equal(value.steers.omitted, 0);
  assert.equal(value.voidedApprovals.availability, 'unavailable');
  assert.equal(value.routes.items.length, 1, 'the existing views are untouched');
});

test('D3-04 the steers view is bounded like the others', t => {
  const { runtime, store, bus } = fixture(t);
  const owner = conversation(); store.saveConversation(owner);
  const turn = makeTurn(owner.id); store.saveTurn(turn);
  for (let i = 0; i < 15; i++) {
    bus.emit({ type: 'steer_submitted', conversationId: owner.id,
      payload: { steerId: `a3a3a3a3-0000-4000-8000-${String(i).padStart(12, '0')}`, turnId: turn.id, mode: 'steer', status: 'queued', while: 'model_stream', text: secret } });
  }
  bus.emit({ type: 'turn', turn });

  const value = readWhy(runtime, turn.id, owner.id)!;
  assert.equal(value.steers.items.length, 12, 'the view keeps the most recent twelve');
  assert.equal(value.steers.omitted, 3, 'and says how many it dropped');
  assert.equal(value.steers.items.at(-1)!.steerId, 'a3a3a3a3-0000-4000-8000-000000000014', 'the newest is last');
});

test('D3-05 a follow-up (queued) message is projected as its own mode, not as a steer', t => {
  const { runtime, store, bus } = fixture(t);
  const owner = conversation(); store.saveConversation(owner);
  const turn = makeTurn(owner.id); store.saveTurn(turn);
  bus.emit({ type: 'steer_submitted', conversationId: owner.id,
    payload: { steerId: 'a3a3a3a3-0000-4000-8000-000000000015', turnId: turn.id, mode: 'followUp', status: 'queued', while: 'tool_gap', text: secret } });
  bus.emit({ type: 'turn', turn });

  const value = readWhy(runtime, turn.id, owner.id)!;
  assert.equal(value.steers.items.length, 1);
  assert.equal(value.steers.items[0]!.mode, 'followUp');
  assert.equal(value.steers.items[0]!.while, 'tool_gap');
});

test('D3-06 a hostile journal row cannot inflate the view: ids are bounded and unnamed steers are dropped', t => {
  const { runtime, store, bus } = fixture(t);
  const owner = conversation(); store.saveConversation(owner);
  const turn = makeTurn(owner.id); store.saveTurn(turn);
  const steerId = 'a3a3a3a3-0000-4000-8000-000000000016';
  // A steer whose id is not a client message id (a damaged row) is not projected at all.
  bus.emit({ type: 'steer_submitted', conversationId: owner.id,
    payload: { steerId: 'not-a-uuid', turnId: turn.id, mode: 'steer', status: 'queued', while: 'model_stream', text: secret } as unknown as { steerId: string; turnId: string; mode: 'steer'; status: 'queued'; while: 'model_stream'; text: string } });
  // One steer voiding 80 approvals, with over-long ids: the list is capped and each id is bounded.
  bus.emit({ type: 'steer_approval_voided', conversationId: owner.id,
    payload: { steerId, turnId: turn.id, approvalIds: Array.from({ length: 80 }, (_, i) => i === 0 ? 'x'.repeat(400) : `approval-${i}`), at: start } });
  bus.emit({ type: 'steer_submitted', conversationId: owner.id,
    payload: { steerId, turnId: turn.id, mode: 'steer', status: 'queued', while: 'model_stream', text: secret } });
  bus.emit({ type: 'turn', turn });

  const value = readWhy(runtime, turn.id, owner.id)!;
  assert.deepEqual(value.steers.items.map(s => s.steerId), [steerId], 'the unnamed steer is not projected');
  const voided = value.voidedApprovals.items[0]!;
  assert.equal(voided.approvalIds.length, 50, 'the voided-approval list is capped');
  assert.ok(voided.approvalIds.every(id => id.length <= 120), 'each id is bounded');
});

test('D3-07 a later event for the same steer never erases what an earlier one recorded', t => {
  const { runtime, store, bus } = fixture(t);
  const owner = conversation(); store.saveConversation(owner);
  const turn = makeTurn(owner.id); store.saveTurn(turn);
  const steerId = 'a3a3a3a3-0000-4000-8000-000000000017';
  bus.emit({ type: 'steer_submitted', conversationId: owner.id,
    payload: { steerId, turnId: turn.id, mode: 'followUp', status: 'queued', while: 'model_stream', text: secret } });
  // `steer_preempt_started` carries no mode (only while and the preemption cost); it must not blank the
  // recorded mode, and `steer_acknowledged` must apply the newest `while`. The preempt event is last, so
  // nothing after it can restore a blanked mode.
  bus.emit({ type: 'steer_acknowledged', conversationId: owner.id, payload: { steerId, turnId: turn.id, mode: 'followUp', while: 'turn_end' } });
  bus.emit({ type: 'steer_preempt_started', conversationId: owner.id,
    payload: { steerId, turnId: turn.id, while: 'turn_end', wastedTokensEstimate: 40, preservedToolResults: 2, at: start } });
  bus.emit({ type: 'turn', turn });

  const value = readWhy(runtime, turn.id, owner.id)!;
  assert.equal(value.steers.items.length, 1);
  assert.equal(value.steers.items[0]!.mode, 'followUp', 'the mode survived an event that carries none');
  assert.equal(value.steers.items[0]!.while, 'turn_end', 'the latest while was applied');
  assert.equal(value.steers.items[0]!.wastedTokensEstimate, 40, 'the preemption cost was recorded');
});
