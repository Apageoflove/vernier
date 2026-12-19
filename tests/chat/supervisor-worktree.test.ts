import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openChatStore } from '../../src/chat/store.ts';
import type { ChatEngine, Conversation } from '../../src/chat/types.ts';
import { createWorktrees, type ManagedChildAdmission, type ManagedChildRequest } from '../../src/chat/worktrees.ts';
import { findGit, samePath } from '../../src/platform.ts';

function fixture(t: TestContext) {
  const scratch = mkdtempSync(join(tmpdir(), 'harness-supervisor-worktree-'));
  const data = join(scratch, 'data'), runtime = join(data, 'runtime'), repo = join(scratch, 'repo with spaces');
  mkdirSync(runtime, { recursive: true });
  mkdirSync(repo);
  const configIndex = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const env = { HARNESS_DATA_ROOT: data, GIT_CONFIG_COUNT: String(configIndex + 1),
    [`GIT_CONFIG_KEY_${configIndex}`]: 'safe.directory', [`GIT_CONFIG_VALUE_${configIndex}`]: scratch.replaceAll('\\', '/') + '/*' };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let store = openChatStore(runtime);
  t.after(() => {
    store.db.close();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(scratch, { recursive: true });
  });
  function git(cwd: string, ...args: string[]) {
    return execFileSync(findGit()!, args, { cwd, encoding: 'utf8' }).trim();
  }
  git(repo, 'init', '-q', '-b', 'main');
  execFileSync(findGit()!, ['fast-import', '--quiet'], { cwd: repo,
    input: 'commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1000000000 +0000\ndata 4\nbase\nM 100644 inline src/item.txt\ndata 5\nbase\n\ndone\n' });
  git(repo, 'restore', '--source=HEAD', '--staged', '--worktree', '.');
  let failBinding = false;
  const engine: Pick<ChatEngine, 'createConversation' | 'listConversations'> = {
    createConversation({ project, title }) {
      const conversation = { id: randomUUID(), project, title, updatedAt: new Date().toISOString() } as Conversation;
      store.saveConversation(conversation);
      if (failBinding) throw new Error('simulated interruption during conversation binding');
      return conversation;
    },
    listConversations: () => store.listConversations(),
  };
  const parent = engine.createConversation({ project: repo, title: 'Parent' });
  const request: ManagedChildRequest = {
    id: randomUUID(), parentConversationId: parent.id, title: 'Writer', ownedPaths: ['src/item.txt'], roleLeases: ['src'],
  };
  let service = createWorktrees(store.db, engine, runtime, () => []);
  return { repo, git, request, engine,
    get service() { return service; }, get db() { return store.db; },
    failBinding() { failBinding = true; },
    restart() {
      store.db.close();
      store = openChatStore(runtime);
      service = createWorktrees(store.db, engine, runtime, () => []);
      failBinding = false;
    },
  };
}

function admitted(result: ManagedChildAdmission) {
  assert.equal(result.status, 'admitted', result.status === 'admitted' ? '' : result.reason);
  assert.ok(result.status === 'admitted');
  return result;
}

test('managed writer creates one isolated checkout and replays its existing binding', async t => {
  const f = fixture(t);
  const [first, duplicate] = await Promise.all([
    f.service.createManagedChild(f.request).then(admitted), f.service.createManagedChild(f.request).then(admitted),
  ]);
  const { workspace } = first;
  assert.equal(first.replayed, false);
  assert.equal(duplicate.replayed, true);
  assert.deepEqual(duplicate.workspace, workspace);
  assert.equal(workspace.id, f.request.id);
  assert.equal(workspace.baseRef, 'main');
  assert.equal(workspace.baseCommit, f.git(f.repo, 'rev-parse', 'HEAD'));
  assert.equal(workspace.branch, f.git(workspace.path, 'symbolic-ref', '--short', 'HEAD'));
  assert.ok(samePath(f.engine.listConversations().find(c => c.id === workspace.conversationId)!.project, workspace.path));
  assert.ok(!samePath(workspace.path, f.repo));
  assert.equal(f.git(workspace.path, 'status', '--porcelain'), '');
  first.release(); first.release();
  await assert.rejects(f.service.operate(workspace.id, 'finish', { action: 'discard', confirm: `${workspace.id}:discard` }), /子代理/);
  duplicate.release();
  writeFileSync(join(workspace.path, 'src', 'item.txt'), 'writer changes');
  assert.equal(readFileSync(join(f.repo, 'src', 'item.txt'), 'utf8').trim(), 'base');
  f.restart();
  const replay = admitted(await f.service.createManagedChild(f.request));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.workspace, workspace);
  assert.equal(readFileSync(join(workspace.path, 'src', 'item.txt'), 'utf8'), 'writer changes');
  assert.equal(f.engine.listConversations().length, 2);
  const mismatch = await f.service.createManagedChild({ ...f.request, title: 'Different writer' });
  assert.equal(mismatch.status, 'rejected');
  replay.release();
});

test('managed writer checks inherited leases and refuses unrelated branches', async t => {
  const f = fixture(t);
  for (const changes of [{ ownedPaths: ['outside.txt'] }, { ownedPaths: ['../outside.txt'] },
    { ownedPaths: [] }, { roleLeases: [] }, { id: '../../untrusted' }]) {
    assert.equal((await f.service.createManagedChild({ ...f.request, ...changes })).status, 'rejected');
  }
  writeFileSync(join(f.repo, 'untracked.txt'), 'parent work');
  assert.equal((await f.service.createManagedChild(f.request)).status, 'rejected');
  assert.equal(readFileSync(join(f.repo, 'untracked.txt'), 'utf8'), 'parent work');
  rmSync(join(f.repo, 'untracked.txt'));
  const branch = `harness/managed-${f.request.id}`;
  f.git(f.repo, 'branch', branch);
  const result = await f.service.createManagedChild(f.request);
  assert.equal(result.status, 'rejected');
  assert.equal(f.git(f.repo, 'rev-parse', branch), f.git(f.repo, 'rev-parse', 'HEAD'));
  assert.equal(f.engine.listConversations().length, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM managed_child_worktrees').get()?.n, 0);
});

test('restart reconciles a marked checkout after transactional binding fails', async t => {
  const f = fixture(t);
  f.failBinding();
  assert.equal((await f.service.createManagedChild(f.request)).status, 'ambiguous');
  assert.equal(f.engine.listConversations().length, 1);
  const intent = f.db.prepare('SELECT path, branch, baseCommit FROM managed_child_worktrees WHERE id=?').get(f.request.id);
  assert.ok(intent);
  assert.ok(existsSync(String(intent.path)));
  f.restart();
  const recover = admitted(await f.service.createManagedChild(f.request));
  assert.equal(recover.replayed, true);
  assert.equal(recover.workspace.path, intent.path);
  assert.equal(recover.workspace.branch, intent.branch);
  assert.equal(recover.workspace.baseCommit, intent.baseCommit);
  assert.equal(f.engine.listConversations().length, 2);
  recover.release();
});

test('restart refuses to adopt an unrelated checkout at a reserved path', async t => {
  const f = fixture(t);
  f.failBinding();
  assert.equal((await f.service.createManagedChild(f.request)).status, 'ambiguous');
  const intent = f.db.prepare('SELECT path, branch FROM managed_child_worktrees WHERE id=?').get(f.request.id)!;
  const path = String(intent.path), branch = String(intent.branch);
  f.git(f.repo, 'worktree', 'remove', path);
  f.git(f.repo, 'worktree', 'add', path, branch);
  writeFileSync(join(path, 'src', 'item.txt'), 'user changes');
  f.restart();
  assert.equal((await f.service.createManagedChild(f.request)).status, 'ambiguous');
  assert.equal(f.engine.listConversations().length, 1);
  assert.equal(readFileSync(join(path, 'src', 'item.txt'), 'utf8'), 'user changes');
});

test('managed writer uses the registered parent worktree branch as its base', async t => {
  const f = fixture(t);
  const parent = await f.service.create({ repoRoot: f.repo, title: 'Parent checkout' });
  const request = { ...f.request, parentConversationId: parent.conversation.id };
  const child = admitted(await f.service.createManagedChild(request));
  assert.ok(samePath(child.workspace.parentPath!, parent.workspace.path));
  assert.ok(samePath(child.workspace.repoRoot, f.repo));
  assert.equal(child.workspace.baseRef, parent.workspace.branch);
  assert.equal(child.workspace.baseCommit, f.git(parent.workspace.path, 'rev-parse', 'HEAD'));
  assert.ok(!samePath(child.workspace.path, parent.workspace.path));
  child.release();
});

test('restart leaves changes in a marked checkout awaiting conversation binding', async t => {
  const f = fixture(t);
  f.failBinding();
  assert.equal((await f.service.createManagedChild(f.request)).status, 'ambiguous');
  const intent = f.db.prepare('SELECT path FROM managed_child_worktrees WHERE id=?').get(f.request.id)!;
  const changed = join(String(intent.path), 'src', 'item.txt');
  writeFileSync(changed, 'user changes');
  f.restart();
  assert.equal((await f.service.createManagedChild(f.request)).status, 'ambiguous');
  assert.equal(readFileSync(changed, 'utf8'), 'user changes');
  assert.equal(f.engine.listConversations().length, 1);
});


test('managed dispatch and finish reject an outdated parent HEAD', async t => {
  const f = fixture(t);
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  const stale = await f.service.createManagedChild({ ...f.request, expectedHead: '0'.repeat(head.length) });
  assert.equal(stale.status, 'rejected');
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM managed_child_worktrees').get()?.count, 0);
  const request = { ...f.request, expectedHead: head };
  const child = admitted(await f.service.createManagedChild(request));
  child.release();
  execFileSync(findGit()!, ['fast-import', '--quiet'], { cwd: f.repo,
    input: `commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1000000001 +0000\ndata 4\nnext\nfrom ${head}\ndone\n` });
  const current = f.git(f.repo, 'rev-parse', 'HEAD');
  assert.notEqual(current, head);
  assert.equal((await f.service.createManagedChild(request)).status, 'ambiguous');
  await assert.rejects(f.service.operate(child.workspace.id, 'finish', { action: 'merge', confirm: `${child.workspace.id}:merge` }), /HEAD 已变更/);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), current);
});
