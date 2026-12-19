/** Rules shared by both platforms: harness-owned paths, options that launch programs, cd tracking and git limits. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { decide, destructiveReason, matchesAllowlist, withIsolatedGitConfig, type PermissionInput } from '../../src/chat/permissions.ts';
import { defaultCommandAllowlist, linuxCommandAllowlist, windowsCommandAllowlist } from '../../src/chat/store.ts';
import type { PermissionMode } from '../../src/chat/types.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

const base = join(tmpRoot, 'harness-perm-guard-' + process.pid);
const project = join(base, 'proj');
const data = join(project, 'data');
const appRoot = join(base, 'app');
const engineRuntime = join(base, 'engine-runtime');
for (const dir of [join(data, 'runtime', 'chat'), join(data, 'electron'), join(data, 'logs'), appRoot, engineRuntime, join(project, 'src')]) mkdirSync(dir, { recursive: true });
after(() => rmSync(base, { recursive: true, force: true }));
const shellLocation = join(base, 'install', 'data', 'location.json');
const saved = { data: process.env.HARNESS_DATA_ROOT, app: process.env.HARNESS_APP_ROOT, location: process.env.HARNESS_LOCATION_FILE };
process.env.HARNESS_DATA_ROOT = data;
process.env.HARNESS_APP_ROOT = appRoot;
process.env.HARNESS_LOCATION_FILE = shellLocation;
after(() => {
  if (saved.location === undefined) delete process.env.HARNESS_LOCATION_FILE; else process.env.HARNESS_LOCATION_FILE = saved.location;
  if (saved.data === undefined) delete process.env.HARNESS_DATA_ROOT; else process.env.HARNESS_DATA_ROOT = saved.data;
  if (saved.app === undefined) delete process.env.HARNESS_APP_ROOT; else process.env.HARNESS_APP_ROOT = saved.app;
});

const shell = isWindows ? 'powershell' : 'bash';
const modes: PermissionMode[] = ['ask', 'auto-edit', 'full'];
const row = (tool: string, args: unknown, extra: Partial<PermissionInput> = {}) =>
  modes.map((mode) => decide({ tool, args, mode, project, settingsAllowlist: defaultCommandAllowlist, runtime: engineRuntime, ...extra }).decision);
const deny3 = ['deny', 'deny', 'deny'];

test('the agent can neither read nor write the harness runtime or Electron profile, even from a project that contains the data root', () => {
  for (const path of [join(data, 'runtime', 'chat', 'settings.json'), 'data/runtime/chat.db', 'data/electron/userData/Session Storage/000003.log', join(engineRuntime, 'chat', 'settings.json')]) {
    for (const tool of ['read', 'grep', 'find', 'ls', 'write', 'edit']) assert.deepEqual(row(tool, { path }), deny3, `${tool} ${path}`);
  }
  for (const tool of ['read', 'write', 'edit']) assert.deepEqual(row(tool, { path: 'data/runtime' }), deny3, tool);
});

test('location.json and the installed app directory are read-only to the agent', () => {
  for (const path of [join(data, 'location.json'), shellLocation, join(appRoot, 'backend', 'harness', 'src', 'cli.ts')]) {
    assert.deepEqual(row('write', { path }), deny3, path);
    assert.deepEqual(row('edit', { path }), deny3, path);
    assert.deepEqual(row('read', { path }), ['allow', 'allow', 'allow'], path);
  }
  assert.deepEqual(row('write', { path: 'data/logs/x.txt' }), ['ask', 'allow', 'allow']);
  assert.deepEqual(row('write', { path: 'src/a.ts' }), ['ask', 'allow', 'allow']);
});

test('grep over a directory that contains the runtime is not auto-allowed', () => {
  assert.deepEqual(row('grep', { path: '.' }), ['ask', 'ask', 'allow']);
  assert.deepEqual(row('grep', { path: 'data' }), ['ask', 'ask', 'allow']);
  assert.deepEqual(row('grep', { path: '.' }, { access: 'read' }), deny3);
  assert.deepEqual(row('grep', { path: 'src' }), ['allow', 'allow', 'allow']);
  assert.deepEqual(row('ls', { path: 'data' }), ['allow', 'allow', 'allow']);
});

test('shell commands that name harness-owned paths are refused in every mode', () => {
  for (const command of ['cat data/runtime/chat/settings.json', 'cat ./data/runtime', `cat ${join(data, 'electron', 'x')}`, 'echo x > data/runtime/chat/settings.json',
    'echo x >data/location.json', 'cd data; cat runtime/chat/settings.json', 'cd data && cd runtime && ls', `cp evil.js ${join(appRoot, 'backend', 'x.js')}`,
    `ls ${engineRuntime}`, 'git diff --no-index a data/runtime/chat.db']) {
    assert.deepEqual(row(shell, { command }), deny3, command);
  }
  assert.deepEqual(row(shell, { command: 'cat data/logs/backend.log' }), ['allow', 'allow', 'allow']);
});

test('recursive searches whose scope contains the runtime need approval', () => {
  for (const command of ['rg secret', 'rg secret .', 'rg secret data', 'grep -rn secret .', 'rg -e secret src data']) {
    assert.deepEqual(row(shell, { command }).slice(0, 2), ['ask', 'ask'], command);
  }
  for (const command of ['rg secret src', 'cat src/a.ts', 'cd src && rg secret']) {
    assert.deepEqual(row(shell, { command }), ['allow', 'allow', 'allow'], command);
  }
});

test('options that launch programs or write files keep allowlisted commands from auto-running', () => {
  const list = ['rg', 'sort', 'git diff', 'git log', 'git show'];
  for (const command of ['rg --pre=evil foo', 'rg --pre evil foo', 'rg --pre-glob *.x --pre evil foo', 'rg -z foo', 'rg -iz foo', 'rg --search-zip foo',
    'rg --hostname-bin=evil foo', 'sort --compress-program=evil a.txt', 'sort --compress-program evil a.txt', 'sort --compress=evil a.txt',
    'sort -ro out.txt a.txt', 'sort --output=out.txt a.txt', 'sort --out out.txt a.txt', 'git diff --ext-diff', 'git diff --ext', 'git log -p --textconv',
    'git show --output=x HEAD', 'git log --output x']) {
    assert.equal(matchesAllowlist(command, list, { project }), false, command);
  }
  for (const command of ['rg --pretty foo src', 'rg -i foo src', 'sort -r src/a.txt', 'sort -n -k 2 src/a.txt', 'git diff --stat', 'git log -p -5', 'git show HEAD']) {
    assert.equal(matchesAllowlist(command, list, { project }), true, command);
  }
});

test('uniq is not auto-allowed on Linux because uniq IN OUT writes OUT', () => {
  assert.ok(!linuxCommandAllowlist.includes('uniq'));
  assert.ok(!windowsCommandAllowlist.includes('uniq'));
  assert.equal(matchesAllowlist('uniq a.txt b.txt', defaultCommandAllowlist, { project }), false);
});

test('git branch is auto-allowed only for listing', () => {
  for (const command of ['git branch', 'git branch -a', 'git branch -r', 'git branch -v', 'git branch -vv', 'git branch -av', 'git branch --show-current', 'git branch --list feat*']) {
    assert.equal(matchesAllowlist(command, ['git branch'], { project }), true, command);
  }
  for (const command of ['git branch topic', 'git branch -d topic', 'git branch -D topic', 'git branch --delete topic', 'git branch -m a b', 'git branch -M a',
    'git branch -c a b', 'git branch -f main HEAD~1', 'git branch --set-upstream-to=origin/x', 'git branch -u origin/x', 'git branch --unset-upstream', 'git branch --edit-description']) {
    assert.equal(matchesAllowlist(command, ['git branch'], { project }), false, command);
  }
});

test('relative paths after cd resolve from the new directory', () => {
  const secret = join(base, 'secret');
  mkdirSync(secret, { recursive: true });
  const roots = [secret];
  const list = ['cat', 'cd', 'pushd', 'popd', 'ls', 'git status'];
  const allowed = (command: string) => matchesAllowlist(command, list, { project, protectedRoots: roots });
  assert.equal(allowed('cat secret/x'), true, 'relative to the project this is proj/secret');
  assert.equal(allowed('cd ..; cat secret/x'), false);
  assert.equal(allowed('cd .. && cd proj && cat secret/x'), true);
  assert.equal(allowed('pushd ..; popd; cat secret/x'), true);
  assert.equal(allowed('pushd ..; cat secret/x'), false);
  assert.equal(allowed('popd; ls'), false, 'an empty stack leaves the directory unknown');
  assert.equal(allowed('cd; ls'), false);
  assert.equal(allowed('cd -; ls'), false);
  assert.equal(allowed('cd ../secret'), false);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.git', 'config'), '[core]\n\tfsmonitor = evil\n');
  assert.equal(allowed('git status'), true);
  assert.equal(allowed('cd ../repo; git status'), false, 'git runs with the config of the repository it was moved into');
  assert.ok(destructiveReason('cd ..; rm -rf proj', project), 'removing the project after cd .. is the project root');
  assert.ok(destructiveReason('cd ../..; rm -rf other', project));
  assert.ok(destructiveReason('cd $X; rm -rf build', project));
  assert.equal(destructiveReason('cd src; rm -rf build', project), '递归删除：build', 'inside the project it still asks, as a plain recursive delete');
});

test('allowlisted git runs without global or system git config', () => {
  const verdict = decide({ tool: shell, args: { command: 'git status' }, mode: 'auto-edit', project, settingsAllowlist: defaultCommandAllowlist });
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.isolateGitConfig, true);
  assert.equal(decide({ tool: shell, args: { command: 'ls' }, mode: 'auto-edit', project, settingsAllowlist: defaultCommandAllowlist }).isolateGitConfig, undefined);
  assert.equal(decide({ tool: shell, args: { command: 'git push' }, mode: 'full', project, settingsAllowlist: defaultCommandAllowlist }).isolateGitConfig, undefined);
  assert.match(withIsolatedGitConfig('powershell', 'git status'), /GIT_CONFIG_GLOBAL='NUL'.*GIT_CONFIG_NOSYSTEM='1'\ngit status$/s);
  assert.match(withIsolatedGitConfig('bash', 'git status'), /GIT_CONFIG_GLOBAL=\/dev\/null GIT_CONFIG_NOSYSTEM=1\ngit status$/);
});

const gitOnPath = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
test('the isolation prefix hides a global gitconfig from git', { skip: gitOnPath ? false : 'PATH 里没有 git' }, () => {
  const globalConfig = join(base, 'global.gitconfig');
  writeFileSync(globalConfig, '[core]\n\tpager = evil-pager\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig };
  const run = (command: string) => isWindows
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env, encoding: 'utf8', windowsHide: true, cwd: project })
    : spawnSync('/bin/bash', ['-c', command], { env, encoding: 'utf8', cwd: project });
  const plain = run('git config --get core.pager');
  assert.equal(plain.stdout.trim(), 'evil-pager', plain.stderr);
  const isolated = run(withIsolatedGitConfig(shell, 'git config --get core.pager'));
  assert.equal(isolated.stdout.trim(), '', isolated.stderr);
});
