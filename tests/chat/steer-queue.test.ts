/**
 * S1 unit tests for the durable steer queue. These exercise the pure module directly: no engine, no session.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  drainBatch, editSteer, findEntry, isMutable, markAcknowledged, markDelivered, parseSteerQueue, pendingEntries,
  reconcile, reorderSteer, requeueUnacknowledged, serializeSteerQueue, sessionHeld, steerQueueKey, SteerQueueError,
  submitSteer, withdrawSteer, type SteerEntry,
} from '../../src/chat/steer-queue.ts';

let n = 0;
function submit(entries: SteerEntry[], text: string, mode: 'steer' | 'followUp' = 'steer'): SteerEntry[] {
  const id = `m${++n}`;
  return submitSteer(entries, { id, conversationId: 'c1', turnId: 't1', text, mode, while: 'model_stream', at: '2026-12-08T00:00:00.000Z' }).entries;
}

test('S1-unit-1 the same client message id never creates a second entry', () => {
  const first = submitSteer([], { id: 'dup', conversationId: 'c1', turnId: 't1', text: '改成新要求', mode: 'steer', while: 'model_stream', at: '2026-12-08T00:00:00.000Z' });
  assert.equal(first.duplicate, false);
  // A resend after a lost response, and a resend after the first one was already delivered, both dedupe.
  const delivered = markDelivered(first.entries, 'dup', '改成新要求', '2026-12-08T00:00:01.000Z');
  const again = submitSteer(delivered, { id: 'dup', conversationId: 'c1', turnId: 't1', text: '改成新要求', mode: 'steer', while: 'model_stream', at: '2026-12-08T00:00:02.000Z' });
  assert.equal(again.duplicate, true);
  assert.equal(again.entry.status, 'delivered');
  assert.equal(again.entries.length, 1);
});

test('S1-unit-2 an entry can be withdrawn until the session acknowledges it, and not after', () => {
  let entries = submit([], '这句要撤回');
  const id = entries[0]!.id;
  entries = markDelivered(entries, id, '这句要撤回', '2026-12-08T00:00:01.000Z');
  assert.equal(withdrawSteer(entries, id, '2026-12-08T00:00:02.000Z').entry.status, 'withdrawn');

  const acknowledged = markAcknowledged(entries, id, '2026-12-08T00:00:03.000Z');
  assert.throws(() => withdrawSteer(acknowledged, id, '2026-12-08T00:00:04.000Z'), (error: unknown) =>
    error instanceof SteerQueueError && error.code === 'already_delivered');
  assert.throws(() => withdrawSteer([], 'missing', '2026-12-08T00:00:04.000Z'), (error: unknown) =>
    error instanceof SteerQueueError && error.code === 'not_found');
});

test('S1-unit-3 editing rewrites text and mode, and makes the session copy re-deliverable', () => {
  let entries = submit([], '原来这句');
  const id = entries[0]!.id;
  entries = markDelivered(entries, id, '原来这句', '2026-12-08T00:00:01.000Z');
  const edited = editSteer(entries, id, { text: '改过的这句', mode: 'followUp' });
  assert.equal(edited.entry.text, '改过的这句');
  assert.equal(edited.entry.mode, 'followUp');
  // The old expanded text no longer identifies the entry in the session, so it must be handed over again.
  assert.equal(edited.entry.expanded, undefined);
  assert.equal(edited.entry.status, 'queued');
  assert.throws(() => editSteer(edited.entries, id, { text: '   ' }), (error: unknown) =>
    error instanceof SteerQueueError && error.code === 'empty');
});

test('S1-unit-4 reordering keeps every pending entry and never drops an unnamed one', () => {
  let entries: SteerEntry[] = [];
  entries = submit(entries, '第一条');
  entries = submit(entries, '第二条');
  entries = submit(entries, '第三条');
  const [a, b, c] = entries.map((entry) => entry.id);
  const done = markAcknowledged(entries, a!, '2026-12-08T00:00:01.000Z');
  const { entries: next, moved } = reorderSteer(done, [c!, b!]);
  assert.deepEqual(next.map((entry) => entry.id), [a, c, b]);
  assert.equal(moved.length, 2);
  // An acknowledged entry is immutable, so naming it cannot move it.
  assert.equal(next[0]!.status, 'acknowledged');
  // A partial order leaves the unnamed entry at the end rather than losing it.
  const partial = reorderSteer(done, [c!]);
  assert.deepEqual(partial.entries.map((entry) => entry.id), [a, c, b]);
  assert.equal(partial.entries.length, 3);
});

test('S1-unit-5 reconcile marks a delivered entry acknowledged once the session stops listing it', () => {
  let entries = submit([], '引导一句', 'steer');
  entries = submit(entries, '排队一句', 'followUp');
  const [steer, followUp] = entries.map((entry) => entry.id);
  entries = markDelivered(entries, steer!, '引导一句', '2026-12-08T00:00:01.000Z');
  entries = markDelivered(entries, followUp!, '排队一句', '2026-12-08T00:00:01.000Z');

  // The session drained the steering message but still holds the follow-up.
  const first = reconcile(entries, [], ['排队一句']);
  assert.deepEqual(first.acknowledged.map((entry) => entry.id), [steer]);
  assert.equal(findEntry(first.entries, followUp!)?.status, 'delivered');

  const second = reconcile(first.entries, [], []);
  assert.deepEqual(second.acknowledged.map((entry) => entry.id), [followUp]);
  assert.equal(pendingEntries(second.entries).length, 0);
});

test('S1-unit-6 a restart requeues only what the session never acknowledged', () => {
  let entries: SteerEntry[] = [];
  entries = submit(entries, '已送达');
  entries = submit(entries, '未送达');
  const [delivered, queued] = entries.map((entry) => entry.id);
  entries = markDelivered(entries, delivered!, '已送达', '2026-12-08T00:00:01.000Z');
  entries = markAcknowledged(entries, delivered!, '2026-12-08T00:00:02.000Z');
  const { entries: next, requeued } = requeueUnacknowledged(entries);
  assert.deepEqual(requeued.map((entry) => entry.id), [queued]);
  assert.equal(findEntry(next, delivered!)?.status, 'acknowledged');
  assert.equal(findEntry(next, queued!)?.status, 'requeued');
  // A requeued entry is still mutable and still deliverable.
  assert.ok(isMutable(findEntry(next, queued!)!));
});

test('S1-unit-7 coalesce=all hands over everything, coalesce=one keeps the rest withdrawable', () => {
  let entries: SteerEntry[] = [];
  entries = submit(entries, '一');
  entries = submit(entries, '二');
  entries = submit(entries, '三');
  const turnId = entries[0]!.turnId;
  assert.deepEqual(drainBatch(entries, turnId, 'all').map((entry) => entry.text), ['一', '二', '三']);
  assert.deepEqual(drainBatch(entries, turnId, 'one').map((entry) => entry.text), ['一']);
  // A delivered entry is no longer a candidate for the next boundary.
  const delivered = markDelivered(entries, entries[0]!.id, '一', '2026-12-08T00:00:01.000Z');
  assert.deepEqual(drainBatch(delivered, turnId, 'all').map((entry) => entry.text), ['二', '三']);
  assert.deepEqual(sessionHeld(delivered, turnId).map((entry) => entry.text), ['一']);
});

test('S1-unit-8 a persisted queue round-trips, and a damaged row is dropped rather than thrown', () => {
  let entries: SteerEntry[] = [];
  entries = submit(entries, '好的一条');
  entries = submit(entries, '另一条', 'followUp');
  const restored = parseSteerQueue(JSON.parse(JSON.stringify(serializeSteerQueue(entries))));
  assert.deepEqual(restored, entries);
  assert.equal(steerQueueKey('c1'), 'chat:steer-queue:c1');

  const damaged = { version: 1, entries: [entries[0], { id: 7 }, null, { ...entries[1], status: 'nonsense' }, entries[1]] };
  const survivors = parseSteerQueue(damaged);
  assert.equal(survivors.length, 2);
  assert.deepEqual(survivors.map((entry) => entry.text), ['好的一条', '另一条']);
  assert.deepEqual(parseSteerQueue(null), []);
  assert.deepEqual(parseSteerQueue({ entries: 'not-an-array' }), []);
});
