import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkpointStorage } from '../../src/chat/checkpoint-storage.ts';
import { createCheckpoints } from '../../src/chat/checkpoints.ts';
import { createChatEngine } from '../../src/chat/engine.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { createChatHttp, type ChatHttpContext } from '../../src/chat/http.ts';
import { createEventBus } from '../../src/chat/events.ts';
import type { Conversation, Turn, ModelCatalog } from '../../src/chat/types.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpRoot } from '../helpers/platform.ts';

const old = new Date(Date.now() - 31 * 86400_000).toISOString();
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpRoot, 'checkpoint-retention-')), runtime = join(root, 'runtime');
  let store = openChatStore(runtime);
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const cp = createCheckpoints(runtime);
  function conversation(id: string, archived: boolean, archivedAt?: string) {
    store.saveConversation({ id, title: id, archived, archivedAt, updatedAt: old, lastStatus: 'idle' } as Conversation);
    const turn: Turn = { id: id + '1', conversationId: id, startedAt: old, endedAt: old, status: 'done', userText: 'keep', blocks: [], undone: false, usage: null, attachments: [], modelId: null };
    store.saveTurn(turn);
    const file = join(root, id + '.txt'); writeFileSync(file, 'original');
    const handle = cp.forTurn(id, turn.id); handle.record(file); writeFileSync(file, 'changed'); handle.finalize(file);
    return { turn, file, dir: join(runtime, 'chat', 'checkpoints', id, turn.id) };
  }
  return { runtime, cp, conversation, get store() { return store; }, reopen() { store.db.close(); store = openChatStore(runtime); return checkpointStorage(runtime, store); } };
}

test('opt-in expiration protects active, busy, recent, and legacy archives; explicit cleanup survives reopen', async t => {
  const f = fixture(t), active = f.conversation('active', false), expired = f.conversation('expired', true, old);
  const recent = f.conversation('recent', true, new Date().toISOString()), busy = f.conversation('busy', true, old), legacy = f.conversation('legacy', true);
  f.store.saveTurn({ ...busy.turn, status: 'running' });
  const storage = checkpointStorage(f.runtime, f.store);
  for (const group of ['sessions', 'shadow']) { const dir = join(f.runtime, 'chat', group); mkdirSync(dir); writeFileSync(join(dir, 'keep'), 'keep'); }
  const before = await storage.view(); assert.equal(before.enabled, false); assert.equal(before.bytes.sessions, 4); assert.equal(before.bytes.shadow, 4); assert.ok(before.bytes.sqlite > 0);
  storage.sweep(); assert.equal(f.cp.retired('expired', expired.turn.id), false);
  storage.policy(true); storage.sweep();
  assert.equal(f.cp.retired('expired', expired.turn.id), true);
  assert.equal(existsSync(join(expired.dir, '0.orig')), false);
  for (const item of [recent, busy, legacy, active]) assert.equal(existsSync(join(item.dir, '0.orig')), true);
  assert.throws(() => storage.clean('active', old)); assert.throws(() => storage.clean('recent', 'stale'));
  const reopened = f.reopen(); assert.equal((await reopened.view()).enabled, true);
  reopened.clean('recent', old); reopened.clean('recent', old);
  assert.throws(() => f.cp.undo('recent', [recent.turn.id]), /已清理/);
  assert.equal(readFileSync(recent.file, 'utf8'), 'changed'); assert.equal(f.store.getTurn(recent.turn.id)?.userText, 'keep');
  assert.deepEqual(f.cp.undo('active', [active.turn.id]).restored, [active.file]); assert.equal(readFileSync(active.file, 'utf8'), 'original');
  const after = await reopened.view(); assert.ok(after.bytes.checkpoints < before.bytes.checkpoints); assert.equal(after.bytes.sessions, 4); assert.equal(after.bytes.shadow, 4);
});

test('invalid metadata and interrupted retirement cannot delete unrelated files or partially undo a range', t => {
  const f = fixture(t), item = f.conversation('archive', true, old), storage = checkpointStorage(f.runtime, f.store);
  const manifest = join(item.dir, 'manifest.json'), marker = join(item.dir, 'retiring.json');
  const valid = readFileSync(manifest, 'utf8'); const bad = JSON.parse(valid); bad.files[0].originalFile = '../keep';
  writeFileSync(manifest, JSON.stringify(bad)); assert.throws(() => storage.clean('archive', old), /异常/); assert.ok(existsSync(join(item.dir, '0.orig')));
  writeFileSync(manifest, valid); writeFileSync(join(item.dir, 'notes'), 'retain');
  const newer = f.cp.forTurn('archive', 'newer'); newer.record(item.file); writeFileSync(item.file, 'new'); newer.finalize(item.file);
  renameSync(manifest, marker); assert.throws(() => f.cp.undo('archive', ['newer', item.turn.id]), /已清理/); assert.equal(readFileSync(item.file, 'utf8'), 'new');
  f.reopen().clean('archive', old); assert.ok(!existsSync(join(item.dir, '0.orig'))); assert.ok(existsSync(join(item.dir, 'notes')));
  writeFileSync(join(item.dir, '0.orig'), 'original'); f.reopen().clean('archive', old);
  assert.ok(existsSync(join(item.dir, '0.orig')), 'completed cleanup never revisits later files');
});

test('two overlapping HTTP clean requests are idempotent and recheck archive state after reading the request', async t => {
  const f = fixture(t), item = f.conversation('selected', true, old);
  const context: Pick<ChatHttpContext, 'storage' | 'bus'> = { storage: checkpointStorage(f.runtime, f.store), bus: createEventBus() };
  const router = createChatHttp(context as ChatHttpContext);
  t.after(() => router.close());
  const post = async (readJson: () => Promise<Record<string,unknown>>) => {
    let result: unknown;
    await router.handle('/api/chat/storage', {method:'POST'} as IncomingMessage, {} as ServerResponse, {
      readJson, send: async value => { result = value; }, call: async fn => fn(), fail: (_code, message) => { throw new Error(message); }, securityHeaders() {},
    });
    return result;
  };
  const body = { action: 'clean', id: 'selected', updatedAt: old };
  await assert.rejects(post(async () => { f.store.saveConversation({ ...f.store.getConversation('selected')!, archived:false }); return body; }), /刷新/);
  assert.ok(existsSync(join(item.dir, '0.orig')));
  f.store.saveConversation({ ...f.store.getConversation('selected')!, archived:true });
  await Promise.all([post(async () => body), post(async () => body)]);
  assert.ok(f.cp.retired('selected', item.turn.id)); assert.equal(readFileSync(item.file,'utf8'),'changed');
});

test('engine archive timestamp, reopened conversation, and undo agree with retirement; busy engine blocks cleanup', async t => {
  const f = fixture(t), item = f.conversation('engine', false);
  const bus = createEventBus(), engine = createChatEngine({ runtime: f.runtime, store: f.store, bus, models: {} as ModelCatalog, settings: defaultSettings });
  const archive = engine.updateConversation('engine', { archived: true });
  assert.ok(archive.archivedAt);
  const blocked = checkpointStorage(f.runtime, f.store, bus, () => true);
  assert.throws(() => blocked.clean('engine', archive.updatedAt), /刷新/);
  assert.ok(existsSync(join(item.dir, '0.orig')));
  const storage = checkpointStorage(f.runtime, f.store, bus, engine.isBusy);
  storage.clean('engine', archive.updatedAt); engine.updateConversation('engine', { archived: false });
  assert.equal(engine.getConversation('engine').turns[0]?.checkpointRetired, true);
  await assert.rejects(engine.undo('engine', item.turn.id), /已清理/);
  assert.equal(f.store.getTurn(item.turn.id)?.undone, false);
  await engine.close();
});

test('corruption in a later selected turn preserves earlier undo history', t => {
  const f = fixture(t), item = f.conversation('selected', true, old);
  const later = { ...item.turn, id: 'later', startedAt: new Date().toISOString() };
  f.store.saveTurn(later); f.cp.forTurn('selected', later.id).record(item.file);
  writeFileSync(join(item.dir, '..', later.id, '0.orig'), 'unexpected bytes');
  assert.throws(() => checkpointStorage(f.runtime, f.store).clean('selected', old), /校验失败/);
  assert.equal(f.cp.retired('selected', item.turn.id), false);
  assert.equal(readFileSync(join(item.dir, '0.orig'), 'utf8'), 'original');
});
