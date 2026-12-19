/** Exercise the authenticated desktop library over loopback with a fresh offline Sculta instance. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatStack } from '../../src/chat/index.ts';
import type { Conversation } from '../../src/chat/types.ts';
import type { PublicJob } from '../../src/plugins/job-coordinator.ts';
import type { createLibrary } from '../../src/plugins/library.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

const controller = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };
const library = '/api/chat/library';
const isolated = '/api/chat/isolated';
type State = { offline: boolean; jobs: PublicJob[]; artifacts: ReturnType<ReturnType<typeof createLibrary>['list']> };

test('offline Sculta library serves verified bytes only to the approving Coding conversation', { timeout: 60_000 }, async t => {
  assert.match(tmpRoot, /^e:[\\/]/i);
  for (const name of ['HARNESS_TRUTINA_OFFLINE', 'TRUTINA_OFFLINE']) {
    const previous = process.env[name];
    process.env[name] = '1';
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const scratch = mkdtempSync(join(tmpRoot, 'library-http-'));
  const project = mkdtempSync(join(scratch, 'project-'));
  // Keep the real HTTP client private to this fixture. The app itself needs no outbound fetch.
  const client = globalThis.fetch;
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw Error('network disabled'); });
  const stack = await createChatStack(join(scratch, 'runtime'));
  let server: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally {
      try { await stack.close(); }
      finally { stack.store.db.close(); }
    }
    assert.equal(outbound.mock.callCount(), 0);
  });
  server = await startWorkbench(controller, { port: 0, chat: stack });
  const entry = new URL(server.url);
  assert.equal(entry.protocol, 'http:');
  assert.equal(entry.hostname, '127.0.0.1');
  const key = new URLSearchParams(entry.hash.slice(1)).get('key');
  assert.ok(key);

  /** Send only to this ephemeral origin, including when testing a rejected Origin header. */
  async function http(path: string, body: unknown, status: number, variant?: 'anonymous' | 'foreign' | 'get') {
    const url = new URL(path, entry);
    assert.equal(url.origin, entry.origin);
    const headers = new Headers({ 'content-type': 'application/json', origin: variant === 'foreign' ? 'http://127.0.0.1:1' : entry.origin });
    if (variant !== 'anonymous') headers.set('authorization', `Bearer ${key}`);
    const res = await client(url, { method: variant === 'get' ? 'GET' : 'POST', headers, redirect: 'error',
      body: variant === 'get' ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5_000) });
    assert.equal(res.status, status, `${path} (${variant ?? 'authenticated'}) returned ${res.status}`);
    if (status !== 200) {
      assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
      await res.json();
    }
    return res;
  }

  /** Parse successful JSON replies separately from binary library responses. */
  async function post<T>(path: string, body: unknown): Promise<T> {
    return (await http(path, body, 200)).json() as Promise<T>;
  }

  const owner = await post<Conversation>('/api/chat/conversations', { project });
  const other = await post<Conversation>('/api/chat/conversations', { project });
  assert.equal(owner.origin, 'user');
  assert.equal(other.origin, 'user');
  assert.equal(other.project, owner.project);
  assert.notEqual(other.id, owner.id);
  const conversationId = owner.id;
  const invalid = { conversationId, id: '../outside' };
  await http(library, invalid, 401, 'anonymous');
  await http(library, invalid, 403, 'foreign');
  await http(library, invalid, 405, 'get');
  await http(library, { ...invalid, conversationId: 'unknown' }, 403);
  assert.equal(stack.isolated.loaded(), false);
  await http(library, invalid, 404);

  const initial = await post<State>(`${isolated}/state`, { conversationId });
  assert.equal(initial.offline, true);
  assert.deepEqual(initial.jobs, []);
  assert.deepEqual(initial.artifacts, []);
  const config = { plugin: 'sculta', id: 'cad', enabled: true, rate: 0, limit: 0 };
  await post(`${isolated}/configure`, { conversationId, config, revision: 0 });
  const input = { code: 'flange=box(40,20,4)|cut(cyl(5,10))', scene: 'fixture' };
  const proposal = { profile: config.id, requestId: 'flange', input };
  const pending = await post<PublicJob>(`${isolated}/propose`, { conversationId, proposal });
  assert.equal(pending.state, 'awaiting_approval');
  assert.equal(pending.plugin, 'sculta');
  assert.equal(pending.cost, 0);
  const approved = await post<PublicJob>(`${isolated}/approve`, {
    conversationId, id: pending.id, revision: pending.revision, amount: 0,
  });
  assert.equal(approved.state, 'running');
  assert.equal(approved.id, pending.id);

  // Poll the same public snapshot used by the desktop, without draining the host directly.
  const deadline = Date.now() + 45_000;
  let state = await post<State>(`${isolated}/state`, { conversationId });
  while (state.jobs[0]?.state === 'running' && Date.now() < deadline) {
    await delay(100);
    state = await post<State>(`${isolated}/state`, { conversationId });
  }
  assert.equal(state.offline, true);
  assert.equal(state.jobs.length, 1);
  const [job] = state.jobs;
  assert.equal(job.id, pending.id);
  assert.equal(job.conversationId, conversationId);
  assert.equal(job.state, 'succeeded', `Sculta stopped at ${job.phase} (${job.state})`);
  assert.equal(job.spent, 0);
  assert.deepEqual(state.artifacts.map(a => a.format).sort(), ['glb', 'png']);
  assert.deepEqual([...job.artifacts].sort(), state.artifacts.map(a => a.id).sort());
  const sibling = await post<State>(`${isolated}/state`, { conversationId: other.id });
  assert.deepEqual(sibling.artifacts, []);
  assert.deepEqual(sibling.jobs, []);

  for (const item of state.artifacts) {
    assert.equal(item.jobId, job.id);
    assert.equal(item.plugin, 'sculta');
    const res = await http(library, { conversationId, id: item.id }, 200);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('content-type'), item.format === 'png' ? 'image/png' : 'model/gltf-binary');
    assert.equal(res.headers.get('content-length'), String(item.bytes));
    assert.equal(bytes.length, item.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256);
    if (item.format === 'png') {
      assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
      assert.equal(bytes.readUInt32BE(16), 512);
    } else {
      assert.equal(bytes.toString('ascii', 0, 4), 'glTF');
      assert.equal(bytes.readUInt32LE(4), 2);
      assert.equal(bytes.readUInt32LE(8), bytes.length);
    }
    await http(library, { conversationId: other.id, id: item.id }, 404);
    t.diagnostic(`${item.format}: ${bytes.length} bytes, SHA-256 ${item.sha256}`);
  }
});
