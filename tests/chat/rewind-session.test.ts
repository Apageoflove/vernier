/** Exercise compensation and restart with real files, SQLite transactions and an abruptly exited writer. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCheckpoints } from '../../src/chat/checkpoints.ts';
import { checkpointStorage } from '../../src/chat/checkpoint-storage.ts';
import { openChatStore } from '../../src/chat/store.ts';
import type { Conversation, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Seed a parent and child branch plus two verified workspace mutations. */
async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpRoot, 'rewind-session-')), runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  let store = openChatStore(runtime);
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const service = await import('../../src/chat/rewind.ts');
  const open = () => service.createRewind({ runtime, store, checkpoints: createCheckpoints(runtime) });
  const id = 'chat', stamp = '2026-11-01T12:00:00Z';
  const conversation: Conversation = { id, project, title: id, modelId: null, mode: 'chat', permission: 'ask', thinking: 'off',
    origin: 'user', pinned: false, archived: false, unread: false, lastStatus: 'idle', createdAt: stamp, updatedAt: stamp };
  store.saveConversation(conversation);
  const parent: Turn = { id: 'parent', conversationId: id, userText: 'keep', blocks: [], attachments: [], modelId: null,
    status: 'done', access: 'edit', usage: null, undone: false, startedAt: stamp, endedAt: stamp, piLeafBefore: null, piLeafAfter: 'leaf-parent' };
  store.saveTurn(parent);
  const turn: Turn = { ...parent, id: 'child', userText: 'remove', parentTurnId: parent.id, piLeafBefore: 'leaf-parent', piLeafAfter: 'leaf-child' };
  const handle = createCheckpoints(runtime).forTurn(id, turn.id);
  const first = join(project, 'first'), second = join(project, 'second'), missed = join(project, 'not-captured');
  writeFileSync(first, 'base'); handle.record(first); writeFileSync(first, 'tool bytes');
  const change = handle.finalize(first)!;
  handle.recordOriginal(second, null); writeFileSync(second, 'shell bytes'); handle.finalize(second);
  turn.blocks = [{ kind: 'change', id: 'change:' + first, change },
    { kind: 'change', id: 'change:' + missed, change: { ...change, path: missed }, via: 'shell' },
    { kind: 'notice', id: 'notice:shadow-cap', text: '500 个文件的捕获上限' }];
  store.saveTurn(turn);
  store.setState('chat:branch:chat', { leaf: 'leaf-child' });
  const branch = { leaf: 'leaf-parent', visibleIds: ['parent'] };
  return { runtime, project, first, second, missed, id, branch, open,
    get store() { return store; }, reopen() { store.db.close(); store = openChatStore(runtime); return open(); } };
}

test('preview lists uncatalogued shell snapshots and omissions; a conflict preserves every file and the branch', async t => {
  const f = await setup(t), rewind = f.open();
  const preview = rewind.preview(f.id, 'child');
  assert.deepEqual(preview.files.map(file => [file.path, file.via]), [[f.first, 'tool'], [f.second, 'shell']]);
  assert.ok(preview.omissions.some(item => item.path === f.missed && item.reason));
  assert.ok(preview.omissions.some(item => item.reason.includes('500')));
  const turns = f.store.listTurns(f.id, true);
  writeFileSync(f.second, 'my edit');
  assert.deepEqual(rewind.preview(f.id, 'child').conflicts, [f.second]);
  assert.throws(() => rewind.apply(f.id, 'child', { branch: f.branch }), /冲突/);
  assert.deepEqual(f.store.listTurns(f.id, true), turns);
  assert.deepEqual(f.store.getState('chat:branch:chat'), { leaf: 'leaf-child' });
  assert.equal(readFileSync(f.first, 'utf8'), 'tool bytes');
  assert.equal(readFileSync(f.second, 'utf8'), 'my edit');
  assert.equal(rewind.pending(f.id), null);
});

test('successful rewind commits the selected checkpoint, changes, hidden turns and branch leaf together', async t => {
  const f = await setup(t), rewind = f.open();
  assert.throws(() => rewind.apply(f.id, 'child', { branch: { leaf: 'foreign-leaf', visibleIds: [] } }), /分支/);
  const preview = rewind.preview(f.id, 'child');
  const result = rewind.apply(f.id, 'child', { branch: f.branch, revision: preview.revision });
  assert.deepEqual(result.restored, [f.first, f.second]);
  assert.equal(readFileSync(f.first, 'utf8'), 'base');
  assert.equal(existsSync(f.second), false);
  assert.deepEqual(f.store.listTurns(f.id).map(turn => turn.id), ['parent']);
  assert.equal(f.store.getTurn('child')?.undone, true);
  assert.deepEqual(f.store.getState('chat:branch:chat'), { leaf: 'leaf-parent' });
  assert.deepEqual(f.reopen().recover(), []);
});

test('SQLite failure after filesystem changes compensates the file changes and preserves all session data', async t => {
  const f = await setup(t), rewind = f.open(), turns = f.store.listTurns(f.id, true);
  f.store.db.exec(`CREATE TRIGGER stop_branch BEFORE UPDATE OF json ON state WHEN NEW.key = 'chat:branch:chat'
    BEGIN SELECT RAISE(ABORT, 'branch commit fault'); END`);
  assert.throws(() => rewind.apply(f.id, 'child', { branch: f.branch }), /branch commit fault/);
  assert.deepEqual(f.store.listTurns(f.id, true), turns);
  assert.deepEqual(f.store.getState('chat:branch:chat'), { leaf: 'leaf-child' });
  assert.equal(readFileSync(f.first, 'utf8'), 'tool bytes');
  assert.equal(readFileSync(f.second, 'utf8'), 'shell bytes');
  assert.equal(rewind.pending(f.id), null);
});

test('a newer capture in a different conversation protects an overlap even when its bytes match', async t => {
  const f = await setup(t), rewind = f.open();
  f.store.saveConversation({ ...f.store.getConversation(f.id)!, id: 'other' });
  const other = { ...f.store.getTurn('child')!, id: 'other-turn', conversationId: 'other', blocks: [],
    startedAt: '2026-11-02T00:00:00Z', endedAt: '2026-11-02T00:01:00Z' };
  f.store.saveTurn(other);
  const cp = createCheckpoints(f.runtime).forTurn('other', other.id);
  cp.recordOriginal(f.second, Buffer.from('other base')); cp.finalize(f.second);
  assert.deepEqual(rewind.preview(f.id, 'child').conflicts, [f.second]);
  assert.throws(() => rewind.apply(f.id, 'child', { branch: f.branch }), /冲突/);
  assert.equal(readFileSync(f.first, 'utf8'), 'tool bytes');
  assert.equal(f.store.listTurns(f.id).length, 2);
});

test('late or expanded selections invalidate a previously approved preview', async t => {
  const f = await setup(t), rewind = f.open(), prior = rewind.preview(f.id, 'child');
  f.store.saveTurn({ ...f.store.getTurn('child')!, id: 'newer', blocks: [], parentTurnId: 'child' });
  assert.throws(() => rewind.apply(f.id, 'child', { branch: f.branch, revision: prior.revision }), /过期/);
  assert.equal(readFileSync(f.first, 'utf8'), 'tool bytes');
  assert.equal(f.store.listTurns(f.id).length, 3);
});

/** Exit during a workspace rename, without running finally blocks or closing SQLite. */
function interrupt(runtime: string, first: string) {
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { createRewind } from ${JSON.stringify(new URL('../../src/chat/rewind.ts', import.meta.url).href)};
    import { createCheckpoints } from ${JSON.stringify(new URL('../../src/chat/checkpoints.ts', import.meta.url).href)};
    import { openChatStore } from ${JSON.stringify(new URL('../../src/chat/store.ts', import.meta.url).href)};
    const [runtime, first] = process.argv.slice(1), rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      rename(source, destination);
      if (destination === first) process.exit(73);
    };
    syncBuiltinESMExports();
    createRewind({runtime,store:openChatStore(runtime),checkpoints:createCheckpoints(runtime)})
      .apply('chat','child',{branch:{leaf:'leaf-parent',visibleIds:['parent']}});
  `;
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, runtime, first],
    { timeout: 6500, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 73, result.stderr || String(result.error));
}

test('recovery reports an obstructed cleanup and leaves its marker retryable', async t => {
  const f = await setup(t);
  interrupt(f.runtime, f.first);
  const rewind = f.reopen(), intent = rewind.pending(f.id)!;
  const extra = join(f.runtime, 'chat', 'rewinds', intent.operationId, 'not-owned');
  writeFileSync(extra, 'preserve');
  const recovery = rewind.recover();
  assert.equal(recovery[0]?.status, 'pending');
  assert.match(recovery[0]?.reason ?? '', /恢复目录/);
  assert.equal(readFileSync(extra, 'utf8'), 'preserve');
  assert.equal(readFileSync(f.first, 'utf8'), 'tool bytes');
  unlinkSync(extra);
  assert.equal(rewind.recover()[0]?.status, 'rolled-back');
  assert.equal(rewind.pending(f.id), null);
});

test('archive cleanup cannot retire originals needed by an interrupted rewind', async t => {
  const f = await setup(t);
  interrupt(f.runtime, f.first);
  const rewind = f.reopen(), conversation = f.store.getConversation(f.id)!;
  f.store.saveConversation({ ...conversation, archived: true, archivedAt: conversation.updatedAt });
  const storage = checkpointStorage(f.runtime, f.store);
  assert.throws(() => storage.clean(f.id, conversation.updatedAt), /恢复/);
  assert.equal(rewind.recover()[0]?.status, 'rolled-back');
  storage.clean(f.id, conversation.updatedAt);
  assert.equal(createCheckpoints(f.runtime).retired(f.id, 'child'), true);
});

for (const externalEdit of [false, true]) test(`restart compensates only recorded writes and preserves human changes (${externalEdit})`, async t => {
  const f = await setup(t);
  interrupt(f.runtime, f.first);
  assert.equal(readFileSync(f.first, 'utf8'), 'base');
  assert.equal(readFileSync(f.second, 'utf8'), 'shell bytes');
  const rewind = f.reopen(), intent = rewind.pending(f.id);
  assert.ok(intent?.operationId);
  assert.equal(intent.checkpoint, 'child');
  assert.deepEqual(intent.branch, f.branch);
  if (externalEdit) writeFileSync(f.first, 'human edited during restart');
  writeFileSync(f.second, 'human kept editing an untouched file');
  const recovery = rewind.recover();
  assert.equal(recovery[0]?.status, externalEdit ? 'pending' : 'rolled-back');
  assert.deepEqual(f.store.listTurns(f.id).map(turn => turn.id), ['parent', 'child']);
  assert.deepEqual(f.store.getState('chat:branch:chat'), { leaf: 'leaf-child' });
  assert.equal(readFileSync(f.first, 'utf8'), externalEdit ? 'human edited during restart' : 'tool bytes');
  assert.equal(readFileSync(f.second, 'utf8'), 'human kept editing an untouched file');
  if (externalEdit) {
    assert.throws(() => rewind.apply(f.id, 'child', { branch: f.branch }), /恢复/);
    writeFileSync(f.first, 'tool bytes');
    assert.equal(f.reopen().recover()[0]?.status, 'rolled-back');
  }
  assert.equal(f.open().pending(f.id), null);
  assert.deepEqual(f.open().recover(), []);
});
