/** Memory entry editing: provenance sidecar, hash-guarded edits, undo history and the HTTP routes. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatHttp, type ChatHttpContext } from '../../src/chat/http.ts';
import type { LearningService } from '../../src/chat/learning-http.ts';
import { changeEntry, entryHash, HISTORY_LIMIT, memoryEntries, readMemory, undoMemory, writeMemory } from '../../src/chat/memory.ts';
import { startWorkbench, type WorkbenchController } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, 'harness-mem-entries-'));
after(() => rmSync(temp, { recursive: true, force: true }));
let n = 0;
const runtimeDir = () => { const dir = join(temp, `r${++n}`); mkdirSync(dir, { recursive: true }); return dir; };

test('add, edit and delete keep provenance in meta.json and never in the markdown', async () => {
  const runtime = runtimeDir();
  assert.equal((await changeEntry(runtime, 'user', { kind: 'add', text: '回复用简体中文' })).ok, true);
  assert.equal((await changeEntry(runtime, 'user', { kind: 'add', text: '代码注释用英文' }, { meta: { source: 'import', importedFrom: 'E:/x/MEMORY.md' } })).ok, true);
  let view = memoryEntries(runtime).user;
  assert.deepEqual(view.entries.map((e) => e.text), ['回复用简体中文', '代码注释用英文']);
  assert.equal(view.entries[0]?.meta?.source, 'user');
  assert.equal(view.entries[1]?.meta?.source, 'import');
  assert.equal(view.entries[1]?.meta?.importedFrom, 'E:/x/MEMORY.md');
  assert.equal(readMemory(runtime).user, '回复用简体中文\n§\n代码注释用英文');

  const edited = await changeEntry(runtime, 'user', { kind: 'edit', index: 0, hash: entryHash('回复用简体中文'), text: '回复一律用简体中文' });
  assert.equal(edited.ok, true);
  const removed = await changeEntry(runtime, 'user', { kind: 'delete', index: 1, hash: entryHash('代码注释用英文') });
  assert.equal(removed.ok, true);
  view = memoryEntries(runtime).user;
  assert.deepEqual(view.entries.map((e) => e.text), ['回复一律用简体中文']);
  const meta = JSON.parse(readFileSync(join(runtime, 'chat', 'memory', 'meta.json'), 'utf8')).entries;
  assert.ok(meta[entryHash('回复一律用简体中文')], 'new text has provenance');
  assert.doesNotMatch(readMemory(runtime).user, /source|review|user/);
});

test('edits and deletes are guarded by index plus content hash', async () => {
  const runtime = runtimeDir();
  await changeEntry(runtime, 'memory', { kind: 'add', text: 'A 项目用 pnpm' });
  await changeEntry(runtime, 'memory', { kind: 'add', text: 'B 测试用 node --test' });
  const stale = entryHash('A 项目用 pnpm');
  await changeEntry(runtime, 'memory', { kind: 'edit', index: 0, hash: stale, text: 'A 项目用 npm' });
  const race = await changeEntry(runtime, 'memory', { kind: 'edit', index: 0, hash: stale, text: 'A 项目用 yarn' });
  assert.deepEqual(race.ok ? null : [race.status, race.code], [409, 'conflict']);
  const wrongIndex = await changeEntry(runtime, 'memory', { kind: 'delete', index: 1, hash: entryHash('A 项目用 npm') });
  assert.equal(wrongIndex.ok, false);
  const outOfRange = await changeEntry(runtime, 'memory', { kind: 'delete', index: 7, hash: stale });
  assert.equal(outOfRange.ok ? 0 : outOfRange.status, 409);
  const dup = await changeEntry(runtime, 'memory', { kind: 'add', text: 'B 测试用 node --test' });
  assert.equal(dup.ok ? '' : dup.code, 'duplicate');
  const secret = await changeEntry(runtime, 'memory', { kind: 'add', text: 'key sk-abcdefghijklmnopqrstuvwxyz0123' });
  assert.equal(secret.ok ? '' : secret.code, 'invalid');
  const split = await changeEntry(runtime, 'memory', { kind: 'add', text: '一\n§\n二' });
  assert.equal(split.ok ? '' : split.code, 'invalid');
  const big = await changeEntry(runtime, 'user', { kind: 'add', text: '长'.repeat(1400) });
  assert.equal(big.ok ? '' : big.code, 'limit');
  assert.deepEqual(memoryEntries(runtime).memory.entries.map((e) => e.text), ['A 项目用 npm', 'B 测试用 node --test']);
});

test('undo restores the previous version, raw edits are undoable, and history keeps the newest 20 per file', async () => {
  const runtime = runtimeDir();
  for (let i = 0; i < 25; i++) assert.equal((await changeEntry(runtime, 'memory', { kind: 'add', text: `条目 ${i}` })).ok, true);
  assert.equal(memoryEntries(runtime).memory.history, HISTORY_LIMIT);
  assert.equal(readdirSync(join(runtime, 'chat', 'memory', '.history', 'memory')).length, HISTORY_LIMIT);
  const undo = await undoMemory(runtime);
  assert.equal(undo.ok, true);
  assert.equal(undo.target, 'memory');
  assert.equal(memoryEntries(runtime).memory.entries.length, 24);

  await writeMemory(runtime, { user: '手写的一条' });
  assert.equal(memoryEntries(runtime).user.entries[0]?.meta?.source, 'user');
  assert.equal((await undoMemory(runtime)).target, 'user', 'the newest change across both files is undone first');
  assert.equal(readMemory(runtime).user, '');
  let undone = 0;
  while ((await undoMemory(runtime, 'memory')).ok) undone++;
  assert.equal(undone, HISTORY_LIMIT - 1);
  assert.equal(memoryEntries(runtime).memory.entries.length, 5, 'only 20 versions back are kept');
  assert.equal((await undoMemory(runtime)).ok, false);
});

const controller: WorkbenchController = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };

function service(runtime: string): LearningService {
  return {
    entries: () => memoryEntries(runtime),
    change: (target, change) => changeEntry(runtime, target, change),
    undo: (target) => undoMemory(runtime, target),
    runs: (limit) => Array.from({ length: Math.min(limit, 3) }, (_, i) => ({ id: `r${i}`, at: '', endedAt: null, conversationId: 'c', turnId: null, reason: 'manual', modelId: null, outcome: 'nothing' as const, error: null, added: [], changed: [], removed: [], skills: [] })),
    reviewNow: async (conversationId) => ({ outcome: 'nothing' as const, notice: null, run: null, changes: { added: [], changed: [], removed: [], skills: [] }, conversationId: conversationId ?? null }),
    importScan: () => [],
    importApply: async () => [],
    reviewEnabled: () => true,
  };
}

test('entry routes: list, add, PATCH and DELETE with hash, 409 on a stale hash, undo, runs?limit=', async () => {
  const runtime = runtimeDir();
  const bus = { emit() {}, subscribe: () => () => {}, since: () => [] };
  const ctx = { bus, learning: service(runtime) } as unknown as ChatHttpContext;
  const handle = await startWorkbench(controller, { port: 0, chat: ctx });
  const url = new URL(handle.url);
  const key = new URLSearchParams(url.hash.slice(1)).get('key') ?? '';
  const headers = { authorization: `Bearer ${key}`, origin: url.origin, 'content-type': 'application/json' };
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(url.origin + path, method === 'GET' ? { headers: { authorization: headers.authorization } } : { method, headers, body: JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() as Record<string, any> };
  };
  try {
    let r = await call('GET', '/api/chat/memory/entries');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.targets.user.entries, []);
    r = await call('POST', '/api/chat/memory/entries', { target: 'user', text: '回复用简体中文' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const entry = r.json.targets.user.entries[0];
    assert.equal(entry.meta.source, 'user');
    r = await call('PATCH', `/api/chat/memory/entries/user/0`, { hash: entry.hash, text: '回复都用简体中文' });
    assert.equal(r.status, 200);
    r = await call('PATCH', `/api/chat/memory/entries/user/0`, { hash: entry.hash, text: '旧哈希' });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /刷新/);
    const fresh = (await call('GET', '/api/chat/memory/entries')).json.targets.user.entries[0];
    r = await call('DELETE', `/api/chat/memory/entries/user/0`, { hash: fresh.hash });
    assert.equal(r.status, 200);
    assert.equal(r.json.targets.user.entries.length, 0);
    r = await call('POST', '/api/chat/memory/undo', {});
    assert.equal(r.status, 200);
    assert.equal(r.json.targets.user.entries[0].text, '回复都用简体中文');
    assert.equal((await call('POST', '/api/chat/memory/entries', { target: 'other', text: 'x' })).status, 400);
    assert.equal((await call('POST', '/api/chat/memory/entries', { target: 'user', text: 'x', extra: 1 })).status, 400);
    assert.equal((await call('PATCH', '/api/chat/memory/entries/user/0', { hash: 'zz', text: 'x' })).status, 400);
    assert.equal((await call('GET', '/api/chat/learning/runs?limit=2')).json.runs.length, 2);
    assert.equal((await call('GET', '/api/chat/learning/runs')).json.runs.length, 3);
    assert.equal((await call('GET', '/api/chat/learning/runs?limit=999')).status, 400);
    assert.equal((await call('GET', '/api/chat/learning/runs?other=1')).status, 404);
    assert.equal((await call('GET', '/api/chat/memory/entries?limit=1')).status, 404, 'only the run list takes a query');
    assert.equal((await call('PATCH', '/api/chat/settings', {})).status, 405);
    assert.equal((await call('POST', '/api/chat/learning/review', { conversationId: 'c9' })).json.conversationId, 'c9');
    const foreign = await fetch(url.origin + '/api/chat/memory/entries/user/0', { method: 'DELETE', headers: { ...headers, origin: 'http://example.invalid' }, body: '{}' });
    assert.equal(foreign.status, 403, 'DELETE needs the exact Origin like POST');
  } finally { await handle.close(); }
});

test('without a learning service the learning routes are unknown', async () => {
  const bus = { emit() {}, subscribe: () => () => {}, since: () => [] };
  const http = createChatHttp({ bus } as unknown as ChatHttpContext);
  const handled = await http.handle('/api/chat/memory/entries', { method: 'GET', url: '/api/chat/memory/entries' } as never, {} as never, {} as never);
  assert.equal(handled, false);
  http.close();
});
