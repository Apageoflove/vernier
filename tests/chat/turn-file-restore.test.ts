/** Exercise operator file restore through the real checkpoint store, chat engine and HTTP server. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createCheckpoints, type CheckpointManifest } from '../../src/chat/checkpoints.ts';
import { createChatEngine, type ChatEngineOptions } from '../../src/chat/engine.ts';
import { reviewExtension } from '../../src/chat/review.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import { SYSTEM_DRIVE_ROOT } from '../../src/security/write-roots.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

type Change = Extract<TurnBlock, { kind: 'change' }>;
type Edit = { path: string; before: string | null; after: string | null };
type Direction = 'restore' | 'reapply';
const originalTime = '2026-01-02T12:00:00.000Z';
const laterTime = '2026-01-02T12:01:00.000Z';

/** Start a local engine with no model by default and allow an in-process test provider. */
function fixture(t: TestContext, options: Partial<Pick<ChatEngineOptions, 'models' | 'extensions'>> = {}) {
  const root = mkdtempSync(join(tmpRoot, 'file-restore-'));
  const project = join(root, 'project'), runtime = join(root, 'runtime');
  mkdirSync(project);
  const settings = defaultSettings();
  const pick = (): never => { throw new Error('no model configured in this fixture'); };
  const models: ModelCatalog = options.models ?? {
    list: () => [], get: () => null, refresh: async () => [], pick, register: async () => pick(),
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: false, detail: '', models: [] }), start() {}, stop() {},
  };
  const checkpoints = createCheckpoints(runtime);
  const open = () => {
    const store = openChatStore(runtime), bus = createEventBus();
    const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: options.extensions });
    const events: ChatEvent[] = [];
    bus.subscribe(event => events.push(event));
    return { engine, store, bus, events, close: async () => { await engine.close(); store.db.close(); } };
  };
  let session = open();
  t.after(async () => {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { id } = session.engine.createConversation({ project });

  /** Persist a closed turn and take the same original/final snapshots as the real file tools. */
  function record(edits: Edit[], conversationId = id, at = originalTime, patch: Partial<Turn> = {}) {
    const turnId = randomUUID(), checkpoint = checkpoints.forTurn(conversationId, turnId);
    const blocks = edits.map(({ path, before, after }): Change => {
      checkpoint.recordOriginal(path, before === null ? null : Buffer.from(before));
      if (after === null) rmSync(path, { force: true }); else writeFileSync(path, after);
      const change = checkpoint.finalize(path);
      assert.ok(change);
      return { kind: 'change', id: `change:${change.path}`, change };
    });
    const turn: Turn = {
      id: turnId, conversationId, userText: 'fixture', attachments: [], modelId: null, access: 'edit',
      status: 'done', startedAt: at, endedAt: at, blocks, usage: null, undone: false, ...patch,
    };
    session.store.saveTurn(turn);
    return { turn, blocks, privateDir: join(runtime, 'chat', 'checkpoints', conversationId, turnId) };
  }

  /** Invoke the same engine method as the operator route. */
  function restore(turn: Turn, block: TurnBlock, direction: Direction = 'restore', conversationId = turn.conversationId) {
    return session.engine.restoreFile!(conversationId, { turnId: turn.id, blockId: block.id, direction });
  }

  /** Bind the real workbench server with an isolated, inert model catalog. */
  async function http() {
    const server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) }, {
      port: 0,
      chat: {
        engine: session.engine, bus: session.bus, models,
        settings: { get: () => settings, update: () => settings },
        memory: { read: () => ({ memory: '', user: '', revision: '' }), write: () => ({ memory: '', user: '', revision: '' }) },
        skills: { list: () => [] },
      },
    });
    t.after(() => server.close());
    const url = new URL(server.url);
    const token = new URLSearchParams(url.hash.slice(1)).get('key');
    assert.ok(token);
    const headers = { authorization: `Bearer ${token}`, origin: url.origin, 'content-type': 'application/json' };
    const conversations = `${url.origin}/api/chat/conversations`;
    const path = `${conversations}/${id}/restore-file`;
    return { path, headers, post: (body: unknown, requestHeaders: Record<string, string> = headers) =>
      fetch(path, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) }),
    async detail(): Promise<{ turns: Turn[] }> {
      const response = await fetch(`${conversations}/${id}`, { headers });
      assert.equal(response.status, 200);
      return response.json();
    } };
  }

  return { project, runtime, root, id, checkpoints, settings, models, record, restore, http,
    get session() { return session; },
    async reopen() { await session.close(); session = open(); } };
}

test('restores only the selected file and publishes one exact card update', t => {
  const f = fixture(t);
  const selected = join(f.project, 'selected.txt'), other = join(f.project, 'other.txt');
  const { turn, blocks } = f.record([
    { path: selected, before: 'old', after: 'new' }, { path: other, before: 'untouched old', after: 'untouched new' },
  ]);
  const result = f.restore(turn, blocks[0]!);
  assert.equal(readFileSync(selected, 'utf8'), 'old');
  assert.equal(readFileSync(other, 'utf8'), 'untouched new');
  assert.equal(result.changed, true);
  assert.equal(result.canReapply, true);
  assert.equal(result.block.fileRestore, 'restored');
  assert.equal(result.block.change.reverted, true);
  assert.deepEqual(f.session.events.filter(e => e.type === 'block').map(({ conversationId, turnId, block }) =>
    ({ conversationId, turnId, block })), [{ conversationId: f.id, turnId: turn.id, block: result.block }]);
  const saved = f.session.engine.getConversation(f.id).turns.find(item => item.id === turn.id);
  assert.equal(saved?.undone, false);
  assert.deepEqual(saved?.blocks, [result.block, { ...blocks[1], fileRestoreEligible: true }]);
});

test('restores and explicitly reapplies a creation and a deletion, including an empty file', async t => {
  const f = fixture(t);
  const added = join(f.project, 'added.txt'), removed = join(f.project, 'removed.txt');
  const { turn, blocks } = f.record([
    { path: added, before: null, after: '' }, { path: removed, before: 'deleted content', after: null },
  ]);
  for (const block of blocks) assert.equal(f.restore(turn, block).canReapply, true);
  assert.equal(existsSync(added), false);
  assert.equal(readFileSync(removed, 'utf8'), 'deleted content');
  assert.equal(f.restore(turn, blocks[0]!).changed, false);
  await f.reopen();
  for (const block of blocks) {
    const result = f.restore(turn, block, 'reapply');
    assert.equal(result.changed, true);
    assert.equal(result.canReapply, false);
    assert.equal(result.block.fileRestore, 'reapplied');
    assert.equal(result.block.change.reverted, false);
  }
  assert.equal(readFileSync(added, 'utf8'), '');
  assert.equal(existsSync(removed), false);
  assert.equal(f.restore(turn, blocks[1]!, 'reapply').changed, false);
});

test('each direction is idempotent and a retry does not touch the file, backup or card', async t => {
  const f = fixture(t);
  const path = join(f.project, 'repeat.txt');
  const after = '逐文件\n'.repeat(19_000);
  const { turn, blocks, privateDir } = f.record([{ path, before: 'one', after }]);
  const block = blocks[0]!;
  const stamp = new Date('2026-02-01T00:00:00.000Z');
  assert.equal(f.restore(turn, block).changed, true);
  const backup = join(privateDir, '0.after');
  assert.equal(readFileSync(backup, 'utf8'), after);
  utimesSync(backup, stamp, stamp);
  await f.reopen();
  for (const direction of ['restore', 'reapply'] as const) {
    if (direction === 'reapply') assert.equal(f.restore(turn, block, direction).changed, true);
    utimesSync(path, stamp, stamp);
    const fileStamp = statSync(path).mtimeMs, backupStamp = statSync(backup).mtimeMs, events = f.session.events.length;
    assert.equal(f.restore(turn, block, direction).changed, false);
    assert.equal(statSync(path).mtimeMs, fileStamp);
    assert.equal(statSync(backup).mtimeMs, backupStamp);
    assert.equal(f.session.events.length, events);
    assert.equal(readFileSync(path, 'utf8'), direction === 'restore' ? 'one' : after);
  }
});

test('rejects external edits in both directions and grants no redo for an externally restored file', t => {
  const f = fixture(t);
  const path = join(f.project, 'edited.txt');
  const { turn, blocks, privateDir } = f.record([{ path, before: 'old', after: 'new' }]);
  const block = blocks[0]!;
  writeFileSync(path, 'outside');
  assert.throws(() => f.restore(turn, block), /内容.*冲突/);
  assert.equal(readFileSync(path, 'utf8'), 'outside');
  assert.equal(existsSync(join(privateDir, '0.after')), false);
  writeFileSync(path, 'old');
  assert.equal(f.restore(turn, block).canReapply, false);
  assert.throws(() => f.restore(turn, block, 'reapply'), /重做副本/);
  assert.equal(readFileSync(path, 'utf8'), 'old');
  writeFileSync(path, 'new');
  f.restore(turn, block);
  unlinkSync(path);
  assert.throws(() => f.restore(turn, block, 'reapply'), /内容.*冲突/);
  assert.equal(existsSync(path), false);
});

test('a later same-byte write is a conflict even from another conversation with a hidden turn', t => {
  const f = fixture(t);
  const path = join(f.project, 'overlap.txt');
  const { turn, blocks, privateDir } = f.record([{ path, before: 'before', after: 'after' }]);
  const other = f.session.engine.createConversation({ project: f.project });
  f.record([{ path, before: 'after', after: 'after' }], other.id, laterTime, { hidden: true });
  assert.throws(() => f.restore(turn, blocks[0]!), /后续轮次.*同一文件/);
  assert.equal(readFileSync(path, 'utf8'), 'after');
  assert.equal(existsSync(join(privateDir, '0.after')), false);
});

test('a later checkpoint without a visible change block still blocks the older file', t => {
  const f = fixture(t);
  const path = join(f.project, 'later-checkpoint.txt');
  const { turn, blocks } = f.record([{ path, before: 'before', after: 'after' }]);
  const later = f.record([{ path, before: 'after', after: 'after' }], f.id, laterTime, { blocks: [], status: 'error' });
  f.checkpoints.retire(f.id, [later.turn.id]);
  assert.throws(() => f.restore(turn, blocks[0]!), /后续轮次.*同一文件/);
  assert.equal(readFileSync(path, 'utf8'), 'after');
});

test('an overlapping turn can write the path after the selected turn starts but before it closes', t => {
  const f = fixture(t);
  const path = join(f.project, 'overlapping-write.txt');
  const { turn, blocks } = f.record([{ path, before: 'before', after: 'after' }], f.id, originalTime, {
    endedAt: '2026-01-02T12:02:00.000Z',
  });
  const other = f.session.engine.createConversation({ project: f.project });
  f.record([{ path, before: 'after', after: 'after' }], other.id, laterTime);
  assert.throws(() => f.restore(turn, blocks[0]!), /后续轮次.*同一文件/);
  assert.equal(readFileSync(path, 'utf8'), 'after');
});

test('rejects active conversations in the same project or with ancestor or descendant roots', async t => {
  const f = fixture(t);
  const path = join(f.project, 'busy.txt'), subproject = join(f.project, 'subproject');
  mkdirSync(subproject);
  const { turn, blocks } = f.record([{ path, before: 'old', after: 'new' }]);
  for (const project of [f.project, f.root, subproject]) {
    const other = f.session.engine.createConversation({ project });
    const gate = Promise.withResolvers<void>();
    f.models.waitForInitialModel = () => gate.promise;
    try {
      await f.session.engine.send(other.id, { text: 'fixture paused before model registration' });
      assert.throws(() => f.restore(turn, blocks[0]!), /项目.*运行/);
      assert.equal(readFileSync(path, 'utf8'), 'new');
    } finally {
      const abort = f.session.engine.abort(other.id);
      gate.resolve();
      await abort;
      await f.session.engine.deleteConversation(other.id);
    }
  }
  assert.equal(f.restore(turn, blocks[0]!).changed, true);
});

test('rejects a tracked write by an active conversation rooted outside the selected project', async t => {
  const f = fixture(t);
  const project = join(f.root, 'separate-project'), path = join(f.project, 'active-outside-root.txt');
  mkdirSync(project);
  const { turn, blocks } = f.record([{ path, before: 'old', after: 'new' }]);
  const other = f.session.engine.createConversation({ project });
  const gate = Promise.withResolvers<void>();
  f.models.waitForInitialModel = () => gate.promise;
  try {
    const { turnId } = await f.session.engine.send(other.id, { text: 'fixture paused before model registration' });
    // File tools register the original before touching an explicitly approved path.
    const active = f.session.store.getTurn(turnId);
    assert.equal(active?.status, 'running');
    f.session.store.saveTurn({ ...active!, startedAt: '2026-01-02T11:59:00.000Z' });
    f.checkpoints.forTurn(other.id, turnId).record(path);
    assert.throws(() => f.restore(turn, blocks[0]!), /项目.*运行/);
    assert.equal(readFileSync(path, 'utf8'), 'new');
  } finally {
    const abort = f.session.engine.abort(other.id);
    gate.resolve();
    await abort;
    await f.session.engine.deleteConversation(other.id);
  }
});

test('binds the selected change to its user conversation, turn status and exact checkpoint', t => {
  const f = fixture(t);
  const path = join(f.project, 'identity.txt');
  const { turn, blocks } = f.record([{ path, before: 'old', after: 'new' }]);
  const block = blocks[0]!;
  const other = f.session.engine.createConversation({ project: f.project });
  assert.throws(() => f.restore(turn, block, 'restore', other.id), /轮次.*会话/);
  assert.throws(() => f.restore(turn, { ...block, id: 'wrong-block' }), /变更块/);
  const unbound = { ...block, id: `change:${join(f.project, 'unbound.txt')}`, change: { ...block.change, path: join(f.project, 'unbound.txt') } };
  f.session.store.saveTurn({ ...turn, blocks: [unbound] });
  assert.throws(() => f.restore(turn, unbound), /检查点/);
  for (const patch of [
    { status: 'running', endedAt: null }, { outcome: 'unconfirmed' }, { undone: true }, { hidden: true }, { access: 'read' },
  ] as const) {
    f.session.store.saveTurn({ ...turn, ...patch });
    assert.throws(() => f.restore(turn, block));
  }
  f.session.store.saveTurn(turn);
  const conversation = f.session.store.getConversation(f.id);
  assert.ok(conversation);
  f.session.store.saveConversation({ ...conversation, origin: 'cron:fixture' });
  assert.throws(() => f.restore(turn, block), /用户会话/);
  f.session.store.saveConversation(conversation);
  f.checkpoints.retire(f.id, [turn.id]);
  assert.throws(() => f.restore(turn, block), /检查点已清理/);
  assert.equal(readFileSync(path, 'utf8'), 'new');
});

test('rejects protected roots, runtime data, Git metadata, system paths and workspace escapes', t => {
  const f = fixture(t);
  const protectedDir = join(f.project, 'protected'), gitDir = join(f.project, '.git');
  mkdirSync(protectedDir); mkdirSync(gitDir);
  f.settings.protectedRoots = [protectedDir];
  const cases = [
    { path: join(protectedDir, 'file'), reason: /受保护/ },
    { path: join(f.runtime, 'private-fixture'), reason: /自身/ },
    { path: join(gitDir, 'config'), reason: /Git/ },
    { path: join(f.root, 'outside'), reason: /工作区/ },
  ];
  for (const { path, reason } of cases) {
    const { turn, blocks } = f.record([{ path, before: 'old', after: 'new' }]);
    assert.throws(() => f.restore(turn, blocks[0]!), reason);
    assert.equal(readFileSync(path, 'utf8'), 'new');
  }
  const systemPath = process.platform === 'win32' ? join(SYSTEM_DRIVE_ROOT, 'synthetic-readonly-target') : '/etc/synthetic-readonly-target';
  const { turn, blocks } = f.record([{ path: join(f.project, 'anchor'), before: 'old', after: 'new' }]);
  const block = { ...blocks[0]!, id: `change:${systemPath}`, change: { ...blocks[0]!.change, path: systemPath } };
  f.session.store.saveTurn({ ...turn, blocks: [block] });
  assert.throws(() => f.restore(turn, block), /系统盘|受保护/);
});

test('refuses separately located Git metadata inside the workspace', t => {
  const f = fixture(t);
  const metadata = join(f.project, 'separate-metadata');
  mkdirSync(join(metadata, 'objects'), { recursive: true });
  mkdirSync(join(metadata, 'refs'));
  writeFileSync(join(f.project, '.git'), 'gitdir: separate-metadata\n');
  writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/main\n');
  const path = join(metadata, 'config');
  const { turn, blocks } = f.record([{ path, before: 'old config', after: 'new config' }]);
  assert.throws(() => f.restore(turn, blocks[0]!), /Git 元数据/);
  assert.equal(readFileSync(path, 'utf8'), 'new config');
});

test('rejects a redirected project, junction or symlink ancestor and directory at the file path', t => {
  const f = fixture(t);
  const inner = join(f.project, 'nested'), moved = join(f.root, 'moved');
  mkdirSync(inner);
  const path = join(inner, 'file');
  const { turn, blocks } = f.record([{ path, before: 'old', after: 'new' }]);
  const block = blocks[0]!;
  unlinkSync(path);
  mkdirSync(path);
  assert.throws(() => f.restore(turn, block), /普通文件/);
  rmSync(path, { recursive: true });
  writeFileSync(path, 'new');
  renameSync(inner, moved);
  symlinkSync(moved, inner, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.restore(turn, block), /symlink|链接|重定向/i);
  assert.equal(readFileSync(join(moved, 'file'), 'utf8'), 'new');
  const otherProject = join(f.root, 'saved-project');
  renameSync(f.project, otherProject);
  symlinkSync(otherProject, f.project, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.restore(turn, block), /工作区.*重定向/);
  assert.equal(readFileSync(join(moved, 'file'), 'utf8'), 'new');
});

test('rejects damaged original and redo bytes without changing the workspace file', t => {
  const f = fixture(t);
  const path = join(f.project, 'damage.txt');
  const { turn, blocks, privateDir } = f.record([{ path, before: 'old', after: 'new' }]);
  writeFileSync(join(privateDir, '0.orig'), 'corrupt');
  assert.throws(() => f.restore(turn, blocks[0]!), /原件校验失败/);
  assert.equal(readFileSync(path, 'utf8'), 'new');
  writeFileSync(join(privateDir, '0.orig'), 'old');
  f.restore(turn, blocks[0]!);
  writeFileSync(join(privateDir, '0.after'), 'corrupt');
  assert.throws(() => f.restore(turn, blocks[0]!, 'reapply'), /重做副本校验失败/);
  assert.equal(readFileSync(path, 'utf8'), 'old');
});

test('recovering a failed card save after reopening leaves restored bytes untouched and still permits redo', async t => {
  const f = fixture(t);
  const path = join(f.project, 'save-failure.txt');
  const { turn, blocks } = f.record([{ path, before: 'old', after: 'new' }]);
  const block = blocks[0]!, save = f.session.store.saveTurn;
  f.session.store.saveTurn = () => { throw new Error('injected card save failure'); };
  try {
    assert.throws(() => f.restore(turn, block), /injected card save failure/);
  } finally {
    f.session.store.saveTurn = save;
  }
  assert.equal(readFileSync(path, 'utf8'), 'old');
  assert.deepEqual(f.session.store.getTurn(turn.id)?.blocks[0], block);
  const stamp = new Date('2026-02-01T00:00:00.000Z');
  utimesSync(path, stamp, stamp);
  const before = statSync(path).mtimeMs;
  await f.reopen();
  const retried = f.restore(turn, block);
  assert.deepEqual([retried.changed, retried.canReapply, retried.block.fileRestore], [false, true, 'restored']);
  assert.equal(statSync(path).mtimeMs, before);
  assert.equal(f.restore(turn, block, 'reapply').changed, true);
  assert.equal(readFileSync(path, 'utf8'), 'new');
});

test('retiring the checkpoint also retires the redo bytes', t => {
  const f = fixture(t);
  const path = join(f.project, 'retired.txt');
  const { turn, blocks, privateDir } = f.record([{ path, before: 'old', after: 'new' }]);
  f.restore(turn, blocks[0]!);
  assert.deepEqual(f.checkpoints.retire(f.id, [turn.id]), [turn.id]);
  assert.equal(existsSync(join(privateDir, '0.after')), false);
  assert.throws(() => f.restore(turn, blocks[0]!, 'reapply'), /检查点已清理/);
  assert.equal(readFileSync(path, 'utf8'), 'old');
});

test('whole-turn undo remains independent and blocks subsequent file redo', async t => {
  const f = fixture(t);
  const a = join(f.project, 'a'), b = join(f.project, 'b');
  const { turn, blocks } = f.record([{ path: a, before: 'old a', after: 'new a' }, { path: b, before: 'old b', after: 'new b' }]);
  f.restore(turn, blocks[0]!);
  assert.deepEqual(await f.session.engine.undo(f.id, turn.id), { restored: [b], conflicts: [] });
  assert.throws(() => f.restore(turn, blocks[0]!, 'reapply'), /整轮.*撤销/);
  assert.equal(readFileSync(a, 'utf8'), 'old a');
  assert.equal(readFileSync(b, 'utf8'), 'old b');
});

test('operator HTTP route requires bearer and Origin, accepts only explicit block identity and direction', async t => {
  const f = fixture(t), http = await f.http();
  const path = join(f.project, 'http.txt');
  const { turn, blocks } = f.record([{ path, before: 'before', after: 'after' }]);
  const body = { turnId: turn.id, blockId: blocks[0]!.id, direction: 'restore' };
  assert.equal((await http.post(body, { origin: http.headers.origin, 'content-type': 'application/json' })).status, 401);
  assert.equal((await http.post(body, { ...http.headers, origin: 'http://127.0.0.1:1' })).status, 403);
  assert.equal((await fetch(http.path, { headers: http.headers })).status, 405);
  for (const wrong of [{ ...body, path }, { ...body, force: true }, { ...body, direction: 'toggle' }, { ...body, direction: undefined }]) {
    assert.equal((await http.post(wrong)).status, 400);
  }
  assert.equal(readFileSync(path, 'utf8'), 'after');
  const response = await http.post(body);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    changed: true, canReapply: true, block: {
      ...blocks[0], fileRestoreEligible: true, fileRestore: 'restored', change: { ...blocks[0]!.change, reverted: true },
    },
  });
  assert.equal(readFileSync(path, 'utf8'), 'before');
  const redo = await http.post({ ...body, direction: 'reapply' });
  assert.equal(redo.status, 200);
  const redoResult = await redo.json();
  assert.equal(redoResult.canReapply, false);
  assert.equal(redoResult.block.fileRestoreEligible, true);
  assert.equal(readFileSync(path, 'utf8'), 'after');
});

test('operator HTTP returns a readable conflict and leaves the changed file untouched', async t => {
  const f = fixture(t), http = await f.http();
  const path = join(f.project, 'conflict.txt');
  const { turn, blocks } = f.record([{ path, before: 'before', after: 'after' }]);
  writeFileSync(path, 'external edit');
  const response = await http.post({ turnId: turn.id, blockId: blocks[0]!.id, direction: 'restore' });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /内容.*冲突/);
  assert.equal(readFileSync(path, 'utf8'), 'external edit');
});

test('operator HTTP restores a file while the automatic learning review is still active', async t => {
  const review = reviewExtension();
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'review-restore', contextWindow: 128000, input: ['text'] }] });
  const info: ModelInfo = {
    id: 'fake/review-restore', label: 'Offline review and restore', source: 'custom', providerId: 'fake',
    api: 'openai-completions', toolCall: true, reasoning: false, vision: false, contextWindow: 128000,
    maxOutputTokens: 4096, pricing: null,
  };
  const f = fixture(t, { extensions: [review], models: {
    list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async rt => {
      assert.ok(rt instanceof ModelRuntime);
      rt.registerNativeProvider(faux.provider);
      return rt.getModel('fake', 'review-restore');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  } });
  const http = await f.http();
  const path = join(f.project, 'review-restore.txt');
  writeFileSync(path, 'before');
  const reviewStarted = Promise.withResolvers<boolean>();
  const releaseReview = Promise.withResolvers<void>();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('write', { path, content: 'after' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('已更新文件。'),
    async context => {
      reviewStarted.resolve(context.messages.some(message =>
        message.role === 'user' && JSON.stringify(message.content).includes('<对话摘录>')));
      await releaseReview.promise;
      return fauxAssistantMessage('无需保存。');
    },
  ]);
  try {
    const { turnId } = await f.session.engine.send(f.id, { text: '请更新文件，并记住这个偏好。' });
    const sawReviewTranscript = await Promise.race([
      reviewStarted.promise,
      delay(8_000, undefined, { ref: false }).then(() => assert.fail('the automatic review did not reach the model')),
    ]);
    assert.ok(sawReviewTranscript, 'the paused model call is the automatic review');
    const turn = f.session.store.getTurn(turnId);
    assert.equal(turn?.status, 'done');
    assert.equal(readFileSync(path, 'utf8'), 'after', JSON.stringify(turn?.blocks));
    const block = turn?.blocks.find(item => item.kind === 'change');
    assert.ok(block, 'the real file tool should produce a change card');

    const response = await http.post({ turnId, blockId: block.id, direction: 'restore' });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.equal(JSON.parse(body).canReapply, true);
    assert.equal(readFileSync(path, 'utf8'), 'before');
  } finally {
    releaseReview.resolve();
    await review.idle();
  }
});

test('conversation detail projects eligibility only for unique, finalized checkpoint differences', async t => {
  const f = fixture(t), http = await f.http();
  const real = join(f.project, 'real.txt'), same = join(f.project, 'same.txt'), duplicate = join(f.project, 'duplicate.txt');
  const { turn, blocks, privateDir } = f.record([
    { path: real, before: 'before', after: 'after' },
    { path: same, before: 'same', after: 'same' },
    { path: duplicate, before: 'before', after: 'after' },
  ]);
  const unfinished = join(f.project, 'unfinished.txt'), historical = join(f.project, 'historical.txt');
  const diffBlock = (path: string): Change => ({
    ...blocks[0]!, id: `change:${path}`, change: { ...blocks[0]!.change, path },
  });
  f.checkpoints.forTurn(f.id, turn.id).recordOriginal(unfinished, Buffer.from('before'));
  f.session.store.saveTurn({ ...turn, blocks: [...blocks, diffBlock(unfinished)] });
  const historyOnly = { ...turn, id: randomUUID(), blocks: [diffBlock(historical)] };
  f.session.store.saveTurn(historyOnly);
  const manifestFile = join(privateDir, 'manifest.json');
  const manifest: CheckpointManifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  manifest.files.push({ ...manifest.files[2]! });
  writeFileSync(manifestFile, JSON.stringify(manifest));

  // Reading the card is a metadata projection even when the file or snapshot bytes have drifted.
  writeFileSync(real, 'external edit');
  writeFileSync(join(privateDir, '0.orig'), 'damaged original');
  const { turns } = await http.detail();
  const allChanges = turns.flatMap(item => item.blocks).filter(block => block.kind === 'change');
  assert.equal(allChanges.length, 5);
  assert.deepEqual(allChanges.filter(block => 'fileRestoreEligible' in block).map(block => [block.id, block.fileRestoreEligible]),
    [[blocks[0]!.id, true]]);
  assert.equal(allChanges.find(block => block.id === blocks[0]!.id)?.fileRestore, undefined);
  assert.ok(f.session.store.getTurn(turn.id)?.blocks.every(block => !('fileRestoreEligible' in block)));
  assert.equal(readFileSync(real, 'utf8'), 'external edit');
  assert.equal(existsSync(join(privateDir, '0.after')), false);
});

test('conversation detail withdraws eligibility for non-user, unclosed, read-only, and retired changes', async t => {
  const f = fixture(t), http = await f.http();
  const path = join(f.project, 'frozen.txt');
  const { turn, blocks } = f.record([{ path, before: 'before', after: 'after' }]);
  for (const patch of [
    { status: 'running' }, { endedAt: null }, { outcome: 'unconfirmed' }, { access: 'read' }, { undone: true }, { hidden: true },
  ] satisfies Partial<Turn>[]) {
    f.session.store.saveTurn({ ...turn, ...patch });
    const { turns } = await http.detail();
    if ('hidden' in patch) assert.deepEqual(turns, []);
    else assert.deepEqual(turns[0]?.blocks, blocks, JSON.stringify(patch));
  }
  const conversation = f.session.store.getConversation(f.id);
  assert.ok(conversation);
  f.session.store.saveTurn(turn);
  f.session.store.saveConversation({ ...conversation, origin: 'cron:fixture' });
  assert.deepEqual((await http.detail()).turns[0]?.blocks, blocks);
  f.session.store.saveConversation(conversation);

  f.restore(turn, blocks[0]!);
  const saved = f.session.store.getTurn(turn.id);
  assert.ok(saved);
  assert.ok(!('fileRestoreEligible' in saved.blocks[0]!));
  assert.equal((await http.detail()).turns[0]?.blocks[0]?.kind, 'change');
  assert.deepEqual((await http.detail()).turns[0]?.blocks[0], { ...saved.blocks[0], fileRestoreEligible: true });
  f.checkpoints.retire(f.id, [turn.id]);
  const retired = (await http.detail()).turns[0];
  assert.equal(retired?.checkpointRetired, true);
  assert.deepEqual(retired?.blocks, saved.blocks);
  assert.equal(readFileSync(path, 'utf8'), 'before');
});
