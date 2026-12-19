import test from 'node:test';
import { startWorkbench, type WorkbenchController } from '../../src/workbench/server.ts';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import { withShellPrelude } from '../../src/chat/shell-env.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChatStore } from '../../src/chat/store.ts';
import { randomUUID } from 'node:crypto';
import { decide } from '../../src/chat/permissions.ts';
import { createWorktrees } from '../../src/chat/worktrees.ts';
import { findGit, samePath } from '../../src/platform.ts';
import type { Conversation } from '../../src/chat/types.ts';

test('isolated checkouts persist, require confirmation and preserve discarded branches', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'harness-tree-'));
  const data = join(scratch, 'data'); mkdirSync(data);
  const runtime = join(data, 'runtime'); mkdirSync(runtime);
  const configIndex = Number(process.env.GIT_CONFIG_COUNT || 0);
  const oldCount = process.env.GIT_CONFIG_COUNT;
  process.env.GIT_CONFIG_COUNT = String(configIndex + 1);
  process.env['GIT_CONFIG_KEY_' + configIndex] = 'safe.directory';
  process.env['GIT_CONFIG_VALUE_' + configIndex] = scratch.replaceAll('\\', '/') + '/*';
  t.after(() => {
    delete process.env['GIT_CONFIG_KEY_' + configIndex]; delete process.env['GIT_CONFIG_VALUE_' + configIndex];
    if (oldCount) process.env.GIT_CONFIG_COUNT = oldCount; else delete process.env.GIT_CONFIG_COUNT;
  });
  const oldRoot = process.env.HARNESS_DATA_ROOT; process.env.HARNESS_DATA_ROOT = data;
  t.after(() => { if (oldRoot) process.env.HARNESS_DATA_ROOT = oldRoot; else delete process.env.HARNESS_DATA_ROOT; });
  const repo = join(scratch, '项目 with spaces'); mkdirSync(repo);
  function git(cwd: string, ...args: string[]) { return execFileSync(findGit()!, args, { cwd, encoding: 'utf8' }).trim(); }
  git(repo, 'init', '-q', '-b', 'main');
  // Import a historical test commit without configuring a local or global author identity.
  execFileSync(findGit()!, ['fast-import', '--quiet'], { cwd: repo, input: 'commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1000000000 +0000\ndata 4\nbase\nM 100644 inline item.txt\ndata 5\nbase\n\ndone\n' });
  git(repo, 'restore', '--source=HEAD', '--staged', '--worktree', '.');
  const store = openChatStore(runtime), db = store.db; t.after(() => db.close());
  const engine = { createConversation: ({project}: {project: string}) => {
    const c = {project, id:randomUUID(), title:'test', updatedAt:new Date().toISOString()} as Conversation;
    store.saveConversation(c); return c;
  } };
  const service = createWorktrees(db, engine, runtime, () => []);
  const server = await startWorkbench({} as WorkbenchController, {port:0, chat:{worktrees:service, bus:{since:()=>[]}} as unknown as ChatHttpContext});
  t.after(server.close);
  const url = new URL(server.url);
  const post = (op: string, body: unknown) => fetch(url.origin + '/api/chat/worktrees/' + op, {method:'POST',headers:{origin:url.origin,authorization:'Bearer '+url.hash.slice(5),'content-type':'application/json'},body:JSON.stringify(body)});
  const planned = await (await post('preview',{repoRoot:repo,title:'隔离'})).json();
  assert.equal(existsSync(planned.path),false);
  const created = await post('create',{repoRoot:repo,title:'隔离',id:planned.id});
  assert.equal(created.status,200);
  const {workspace:w,conversation} = await created.json();
  assert.equal(planned.path,w.path); assert.equal(planned.branch,w.branch);
  assert.match(withShellPrelude('bash','pwd',w.path), /HARNESS_WORKTREE_INDEX=1/);
  assert.ok(samePath(conversation.project, w.path)); assert.match(w.branch, /^harness\/task-[a-f0-9]{6}$/);
  assert.equal((await createWorktrees(db, engine, runtime, () => []).list()).workspaces[0]?.state, 'active');
  writeFileSync(join(w.path, 'item.txt'), 'changed');
  assert.equal(readFileSync(join(repo, 'item.txt'), 'utf8').trim(), 'base');
  assert.match(String((await service.operate(w.id, 'diff', {}) as {patch:string}).patch), /\+changed/);
  writeFileSync(join(w.path, 'item.txt'), 'x'.repeat(1_100_000));
  const big = await service.operate(w.id, 'diff', {}) as {patch:string;truncated:boolean};
  assert.equal(big.truncated, true); assert.ok(Buffer.byteLength(big.patch) <= 1000000);
  for (const action of ['merge','squash','discard','push']) await assert.rejects(service.operate(w.id, 'finish', {action}), /确认/);
  const discard = () => service.operate(w.id, 'finish', {action:'discard', confirm:`${w.id}:discard`});
  await assert.rejects(discard(), /未提交/);
  git(w.path, 'restore', 'item.txt'); git(repo, 'worktree', 'remove', w.path);
  assert.equal((await service.list()).workspaces[0]?.state, 'missing');
  await service.operate(w.id, 'restore', {}); assert.ok(existsSync(w.path));
  assert.equal(store.getConversation(w.conversationId)?.project, w.path);
  const sub = await service.createChild(w.path, 'agent_abcdef', 'writer');
  assert.equal(sub.parentPath, w.path); assert.equal(sub.baseRef, w.branch);
  assert.equal(decide({tool:'write',mode:'full',project:w.path,args:{path:join(sub.path,'item.txt')}}).decision,'deny');
  assert.equal(decide({tool:'edit',mode:'auto-edit',project:w.path,args:{path:'item.txt'}}).decision,'allow');
  assert.equal(decide({tool:'write',mode:'auto-edit',project:w.path,args:{path:'new-item.txt'}}).decision,'allow');
  assert.equal(decide({tool:'write',mode:'auto-edit',project:w.path,args:{path:'item.txt'}}).decision,'ask');
  await assert.rejects(service.operate(sub.id, 'finish', {action:'discard', confirm:sub.id+':discard'}), /子代理/);
  sub.release();
  await service.operate(sub.id, 'finish', {action:'discard',confirm:sub.id+':discard'});
  writeFileSync(join(repo,'main-only.txt'),'main');
  await assert.rejects(service.operate(w.id, 'finish', {action:'merge', confirm:w.id+':merge'}), /必须干净/);
  git(repo, 'clean', '-f', '--', 'main-only.txt');
  // Two fixture commits give the two checkouts conflicting changes without changing Git identity.
  function fixtureCommit(branch: string, value: string) {
    const input = 'commit refs/heads/' + branch + '\ncommitter Fixture <fixture@example.invalid> 1000000010 +0000\ndata 4\ntest\nfrom ' + w.baseCommit + '\nM 100644 inline item.txt\ndata ' + (value.length + 1) + '\n' + value + '\n\ndone\n';
    execFileSync(findGit()!, ['fast-import','--quiet'], {cwd:repo,input});
  }
  fixtureCommit('main','main'); fixtureCommit(w.branch,'worker');
  for (const p of [repo,w.path]) git(p, 'restore','--source=HEAD','--staged','--worktree','.');
  await assert.rejects(service.operate(w.id,'finish',{action:'squash',confirm:w.id+':squash'}), /冲突/);
  assert.equal(git(repo,'status','--porcelain'),''); assert.equal(readFileSync(join(repo,'item.txt'),'utf8').trim(),'main');
  const retained = git(repo,'rev-parse',w.branch);
  await discard(); assert.equal(existsSync(w.path), false);
  assert.equal(git(repo, 'rev-parse', w.branch), retained);
  assert.equal((await service.list()).workspaces.find(row => row.id === w.id)?.state, 'discarded');
});

test('worktree preview reports a dirty main checkout and commit refuses an empty worktree', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'harness-tree-dirty-'));
  const data = join(scratch, 'data'); mkdirSync(data);
  const runtime = join(data, 'runtime'); mkdirSync(runtime);
  const configIndex = Number(process.env.GIT_CONFIG_COUNT || 0);
  const oldCount = process.env.GIT_CONFIG_COUNT;
  process.env.GIT_CONFIG_COUNT = String(configIndex + 1);
  process.env['GIT_CONFIG_KEY_' + configIndex] = 'safe.directory';
  process.env['GIT_CONFIG_VALUE_' + configIndex] = scratch.replaceAll('\\', '/') + '/*';
  const oldRoot = process.env.HARNESS_DATA_ROOT; process.env.HARNESS_DATA_ROOT = data;
  t.after(() => {
    delete process.env['GIT_CONFIG_KEY_' + configIndex]; delete process.env['GIT_CONFIG_VALUE_' + configIndex];
    if (oldCount) process.env.GIT_CONFIG_COUNT = oldCount; else delete process.env.GIT_CONFIG_COUNT;
    if (oldRoot) process.env.HARNESS_DATA_ROOT = oldRoot; else delete process.env.HARNESS_DATA_ROOT;
  });
  const repo = join(scratch, 'repo'); mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync(findGit()!, args, { cwd, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  execFileSync(findGit()!, ['fast-import', '--quiet'], { cwd: repo, input: 'commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1000000000 +0000\ndata 4\nbase\nM 100644 inline item.txt\ndata 5\nbase\n\ndone\n' });
  git(repo, 'restore', '--source=HEAD', '--staged', '--worktree', '.');
  const store = openChatStore(runtime); t.after(() => store.db.close());
  const engine = { createConversation: ({project}: {project: string}) => { const c = {project, id:randomUUID(), title:'t', updatedAt:new Date().toISOString()} as Conversation; store.saveConversation(c); return c; } };
  const service = createWorktrees(store.db, engine, runtime, () => []);
  assert.equal((await service.preview({ repoRoot: repo, title: 'clean' }) as { dirty: boolean }).dirty, false);
  writeFileSync(join(repo, 'item.txt'), 'local edit');
  assert.equal((await service.preview({ repoRoot: repo, title: 'dirty' }) as { dirty: boolean }).dirty, true);
  git(repo, 'restore', 'item.txt');
  const { workspace } = await service.create({ repoRoot: repo, title: 'commit' });
  await assert.rejects(service.operate(workspace.id, 'commit', {}), /没有可提交的改动/);
  assert.equal(readFileSync(join(repo, 'item.txt'), 'utf8').trim(), 'base');
});
