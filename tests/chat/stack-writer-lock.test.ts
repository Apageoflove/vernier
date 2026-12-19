import assert from 'node:assert/strict';
import { existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatStack } from '../../src/chat/index.ts';
import { acquireRuntimeLock, lockFile } from '../../src/chat/runtime-lock.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('concurrent stack starts elect one writer and reopening continues its session', async (t) => {
  const runtime = mkdtempSync(join(tmpRoot, 'stack-writer-'));
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const starts = await Promise.allSettled([createChatStack(runtime), createChatStack(runtime)]);
  const owners = starts.filter(result => result.status === 'fulfilled').map(result => result.value);
  const event = { type: 'notification', level: 'info', title: '', body: '', conversationId: 'session' } as const;
  try {
    assert.equal(owners.length, 1);
    const rejected = starts.find(result => result.status === 'rejected');
    assert.match(String(rejected?.reason), /当前进程.*数据目录/);
    owners[0]!.bus.emit(event);
    assert.equal(existsSync(lockFile(runtime)), true);
  } finally {
    for (const stack of owners) { await stack.close(); stack.store.db.close(); }
  }
  assert.equal(existsSync(lockFile(runtime)), false);
  const next = await createChatStack(runtime);
  try {
    next.bus.emit(event);
    const rows = next.bus.replay('session');
    assert.equal(rows.length, 2);
    assert.equal(rows[1]!.parent_id, rows[0]!.event_id);
    assert.ok(rows[1]!.seq > rows[0]!.seq);
  } finally { await next.close(); next.store.db.close(); }
});

test('failed initialization releases ownership and an old handle cannot release its successor', async (t) => {
  const runtime = mkdtempSync(join(tmpRoot, 'stack-failure-'));
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  writeFileSync(join(runtime, 'chat-events.jsonl'), '{}\n');
  await assert.rejects(createChatStack(runtime), /Invalid event journal sequence/);
  assert.equal(existsSync(lockFile(runtime)), false);
  const first = acquireRuntimeLock(runtime);
  first.release();
  const next = acquireRuntimeLock(runtime);
  try {
    first.release();
    assert.equal(existsSync(lockFile(runtime)), true);
  } finally { next.release(); }
});

test('shutdown ends the engine and releases its writer after a service reports failure', async (t) => {
  const runtime = mkdtempSync(join(tmpRoot, 'stack-close-'));
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const stack = await createChatStack(runtime);
  const stop = stack.models.stop.bind(stack.models);
  const engineClose = t.mock.method(stack.engine, 'close');
  t.mock.method(stack.models, 'stop', async () => { await stop(); throw new Error('shutdown failure'); });
  try {
    await assert.rejects(stack.close(), /shutdown failure/);
    assert.equal(engineClose.mock.callCount(), 1);
    assert.equal(existsSync(lockFile(runtime)), false);
  } finally { stack.store.db.close(); }
});
