/** Linux permission rules: protected roots, case-sensitive paths and bash-aware allowlist parsing. */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { decide, destructiveReason, matchesAllowlist, type PermissionInput } from '../../src/chat/permissions.ts';
import { defaultCommandAllowlist } from '../../src/chat/store.ts';
import type { PermissionMode } from '../../src/chat/types.ts';
import { defaultProtectedRoots, isProtectedPath } from '../../src/platform.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { skip: isWindows ? 'Linux 专用（posix 路径和 bash 语法）' : false }, fn);

const base = join(tmpRoot, 'harness-perm-linux-' + process.pid);
const project = join(base, 'proj');
if (!isWindows) mkdirSync(project, { recursive: true });
after(() => { if (!isWindows) rmSync(base, { recursive: true, force: true }); });
const modes: PermissionMode[] = ['ask', 'auto-edit', 'full'];
const row = (tool: string, args: unknown, extra: Partial<PermissionInput> = {}) =>
  modes.map((mode) => decide({ tool, args, mode, project, settingsAllowlist: defaultCommandAllowlist, ...extra }).decision);

test('default protected roots cover system directories but never the home or data directory', () => {
  const roots = defaultProtectedRoots();
  for (const root of ['/etc', '/usr', '/boot', '/proc', '/var', '/opt']) assert.ok(roots.includes(root), root);
  assert.equal(isProtectedPath(homedir(), roots), false);
  assert.equal(isProtectedPath(tmpRoot, roots), false);
  assert.ok(isProtectedPath('/usr/local/bin/x', roots));
  assert.equal(isProtectedPath('/usrx', roots), false);
});

test('reads inside protected roots need approval; other local paths are allowed', () => {
  for (const tool of ['read', 'grep', 'find', 'ls']) {
    assert.deepEqual(row(tool, { path: 'src/a.ts' }), ['allow', 'allow', 'allow'], tool);
    assert.deepEqual(row(tool, { path: '/tmp/x' }), ['allow', 'allow', 'allow'], tool);
    assert.deepEqual(row(tool, { path: '/etc/passwd' }), ['ask', 'ask', 'allow'], tool);
  }
  assert.deepEqual(row('read', { path: '/etc/passwd' }, { access: 'read' }), ['deny', 'deny', 'deny']);
});

test('writes: project by mode, protected roots denied, outside home and project always asked', () => {
  for (const tool of ['edit', 'write']) {
    assert.deepEqual(row(tool, { path: 'src/a.ts' }), ['ask', 'allow', 'allow'], tool);
    assert.deepEqual(row(tool, { path: join(project, 'deep/x.md') }), ['ask', 'allow', 'allow'], tool);
    // Paths are case-sensitive: PROJ is a different directory outside the project.
    assert.deepEqual(row(tool, { path: join(base, 'PROJ', 'x.md') }), ['ask', 'ask', 'allow'], tool);
    assert.deepEqual(row(tool, { path: '/etc/hosts' }), ['deny', 'deny', 'deny'], tool);
    assert.deepEqual(row(tool, { path: '/usr/local/bin/evil' }), ['deny', 'deny', 'deny'], tool);
    assert.deepEqual(row(tool, { path: '/mnt/data/x.txt' }), ['ask', 'ask', 'ask'], tool);
    assert.deepEqual(row(tool, { path: 'src/a.ts' }, { protectedRoots: [project] }), ['deny', 'deny', 'deny'], tool);
    assert.deepEqual(row(tool, { path: '.git/config' }), ['ask', 'ask', 'ask'], tool);
  }
});

test('bash read-only commands run without approval', () => {
  for (const command of ['ls', 'ls -la src', 'cat a.txt', 'head -n 5 a.txt', 'tail a.txt', 'wc -l a.txt', 'grep -rn TODO src', 'rg TODO', 'pwd',
    'echo hi', 'find . -name a.txt', 'git status', 'git log -5 --oneline', 'node --test', 'ls 2>/dev/null', 'git diff 2>&1', 'cat src/*.ts', 'ls | wc -l', 'cd src && ls']) {
    assert.deepEqual(row('bash', { command }), ['allow', 'allow', 'allow'], command);
  }
});

test('bash commands with redirects, substitution, background jobs or other segments need approval', () => {
  for (const command of ['ls > out.txt', 'ls >> out.txt', 'ls > nul', 'ls >$null', 'cat < /etc/passwd', 'cat $(whoami)', 'cat `whoami`', 'echo $HOME',
    'sleep 1 &', 'ls & rm x', 'ls; touch x', 'ls && touch x', 'ls || touch x', 'ls |& tee x', 'echo hi | tee x', 'ls \\; touch x', 'LS', 'Ls src',
    'find . -delete', 'find . -name x -exec rm {} ;', 'find . -execdir rm x', 'find . -name *.ts', 'cat /etc/passwd', 'ls /proc',
    'npm run build', 'npm install x', 'FOO=1 ls', 'ls !(x)', 'echo {a,b}', 'cat <<EOF', 'touch x', 'Get-ChildItem']) {
    assert.deepEqual(row('bash', { command }).slice(0, 2), ['ask', 'ask'], command);
  }
});

test('destructive bash commands need approval in every mode', () => {
  for (const command of ['rm -rf /', 'rm -rf ~', 'mkfs /dev/sda']) {
    assert.deepEqual(row('bash', { command }), ['deny', 'deny', 'deny'], command);
  }
  for (const command of ['sudo rm -rf /tmp/x', 'rm -r ../other', 'rm -rf build', 'bash -c "ls"', 'sh -c x', 'git push --force', 'git reset --hard']) {
    assert.deepEqual(row('bash', { command }), ['ask', 'ask', 'ask'], command);
    assert.ok(destructiveReason(command, project), command);
  }
  assert.equal(destructiveReason('ls -la build', project), null);
  assert.equal(matchesAllowlist('ls', ['LS']), false);
});
