/** Loopback HTTP admission and host argument binding for the operator routes. */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createEventBus } from '../../src/chat/events.ts';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import { createChatHttp } from '../../src/chat/http.ts';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { startWorkbench } from '../../src/workbench/server.ts';

/** Start the ordinary authorized HTTP dispatcher with just the selected offline host dependencies. */
async function httpFixture(t: TestContext, context: Partial<ChatHttpContext>) {
  const server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) },
    { port: 0, chat: { bus: createEventBus(), ...context } as ChatHttpContext });
  t.after(() => server.close());
  const url = new URL(server.url);
  const key = new URLSearchParams(url.hash.slice(1)).get('key');
  return (path: string, body?: unknown, authorized = true) => fetch(url.origin + '/api/chat/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(authorized ? { Authorization: `Bearer ${key}` } : {}), Origin: url.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('rewind preview and undo bind the URL session and forward only an optional preview revision', async t => {
  const calls: unknown[][] = [];
  const revision = 'ab'.repeat(32);
  const request = await httpFixture(t, { engine: {
    previewRewind: (...args: unknown[]) => { calls.push(['preview', ...args]); return { revision }; },
    undo: async (...args: unknown[]) => { calls.push(['undo', ...args]); return {}; },
    messageAction: async (...args: unknown[]) => { calls.push(['rewind', ...args]); return {}; },
  } as unknown as ChatHttpContext['engine'] });
  const base = 'conversations/selected/';
  assert.equal((await request(base + 'rewind/preview', { turnId: 't' }, false)).status, 401);
  assert.equal((await request(base + 'rewind/preview', { turnId: 't', conversationId: 'other' })).status, 400);
  assert.equal((await request(base + 'rewind/preview', { turnId: 't' })).status, 200);
  assert.equal((await request(base + 'undo', { turnId: 't', revision })).status, 200);
  assert.equal((await request(base + 'undo', { turnId: 't' })).status, 200);
  assert.equal((await request(base + 'rewind', { turnId: 't', revision: 42 })).status, 400);
  const input = { mode: 'retract', turnId: 't', revertFiles: true, revision };
  assert.equal((await request(base + 'rewind', input)).status, 200);
  assert.deepEqual(calls, [['preview', 'selected', 't'], ['undo', 'selected', 't', revision],
    ['undo', 'selected', 't', undefined], ['rewind', 'selected', input]]);
});

test('mission HTTP enforces operator authentication and scope, rejects client authority, and reports stale and conflicting actions', async t => {
  const calls: unknown[][] = [];
  const missionControl = {
    project(_access: unknown, scope: unknown) { calls.push(['read', scope]); return { kind: 'snapshot', rows: [] }; },
    scopedAccess(access: unknown, scope: unknown) { calls.push(['scope', scope]); return access; },
    async act(_access: unknown, input: { idempotencyKey: string }) { return { status: input.idempotencyKey }; },
  } as unknown as NonNullable<ChatHttpContext['missionControl']>;
  const request = await httpFixture(t, { missionControl });
  assert.equal((await request('mission-control', { scope: 'all' }, false)).status, 401);
  assert.equal((await request('mission-control', { scope: 'all', actor: 'owner' })).status, 400);
  assert.equal((await request('mission-control', { scope: 'session', conversationId: 'a' })).status, 200);
  const path = 'mission-control/actions';
  for (const [key, status] of [['applied', 200], ['duplicate', 200], ['forbidden', 403], ['conflict', 409], ['stale', 409], ['invalid', 400]] as const) {
    const response = await request(path, { scope: { scope: 'project', projectId: 'a' }, command: { idempotencyKey: key } });
    assert.equal(response.status, status);
  }
  assert.deepEqual(calls[0], ['read', { scope: 'session', conversationId: 'a' }]);
  assert.deepEqual(calls[1], ['scope', { scope: 'project', projectId: 'a' }]);
});

test('mission SSE subscribes before reading, coalesces public events, excludes private wakeups and closes a backed-up stream', async () => {
  const bus = createEventBus();
  const frames: string[] = [];
  let reads = 0;
  let clogged = false;
  const response = Object.assign(new EventEmitter(), {
    setHeader() {}, writeHead() {}, flushHeaders() {}, writableEnded: false, destroyed: false, writableLength: 0,
    write(text: string) { frames.push(text); return !clogged; },
    end() { this.writableEnded = true; response.emit('close'); },
    destroy() { this.destroyed = true; },
  });
  const missionControl = { project() {
    ++reads;
    const cursor = { generation: bus.generation, watermark: bus.lastSeq, scope: 'a' };
    if (reads === 1) bus.emit({ type: 'automation_changed' });
    return { kind: reads === 1 ? 'snapshot' : 'delta', cursor, rows: [reads] };
  } };
  const router = createChatHttp({ bus, missionControl } as unknown as ChatHttpContext);
  try {
    const path = '/api/chat/events';
    const handled = router.handle(path, { method: 'POST', url: path } as IncomingMessage, response as unknown as ServerResponse,
      { readJson: async () => ({ since: { mission: { scope: 'all' } } }), securityHeaders() {}, fail(status, error) { throw Error(`${status} ${error}`); },
        // SSE must write frames directly instead of sending a single JSON response.
        send: async () => assert.fail('unexpected JSON response'), call: async operation => operation() });
    void handled.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    assert.equal(JSON.parse(frames[0]!.slice(6)).kind, 'snapshot');
    bus.emit({ type: 'automation_changed', visibility: 'private' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    clogged = true;
    response.writableLength = 8 * 1024 * 1024 + 1;
    bus.emit({ type: 'automation_changed' });
    bus.emit({ type: 'automation_changed' });
    assert.equal(await handled, true);
    assert.equal(response.destroyed, true);
    assert.equal(reads, 3);
    bus.emit({ type: 'automation_changed' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 3);
  } finally { router.close(); }
});
