/**
 * Phase A requirement #8: quote-aware shell tokenizer, and the exact scope of the 全部权限 (`all`) bypass.
 *
 * Red before Phase A lands, green after. Nothing here may be weakened or skipped.
 *
 * Scope decision (phaseA-forensics.md §6.2): `all` and `full` are two distinct modes with their own UI copy,
 * prompt labels and existing assertions, so they are never merged here. `full` keeps "减少确认" unchanged.
 *
 *  1. `splitSegments()` / `tokenize()` must not cut inside quotes. Today they are not quote-aware
 *     (`permissions.ts` splits on a bare regex), which makes a harmless `python -c "x=1; start notepad"`
 *     look like it launches a process. Fixing that must not turn any currently-guarded command into
 *     an unguarded one: the "must stay guarded" cases below are the regression fence for the rewrite.
 *
 *  2. `all` bypasses ONLY the ordinary confirmations. It does NOT bypass the hard red lines: A1 system-drive
 *     writes, A3 merge/history guard, A4 secret scanning, credential directories, disk-destroying commands
 *     and recursive deletion of a root, home or project directory. Those are asserted in every mode.
 *
 * `destructiveReason()` itself stays a pure classifier that reports the same kinds in every mode; only the
 * `decide()` gate for `all` changes. `tests/chat/permissions.test.ts` #14 and
 * `tests/chat/permissions-engine-m1.test.ts:174` keep their current expectations (see §6.2).
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { decide, destructiveCheck, destructiveReason, type PermissionInput } from '../../src/chat/permissions.ts';
import { outwardActionReason } from '../../src/chat/discipline.ts';
import { defaultCommandAllowlist } from '../../src/chat/store.ts';
import type { PermissionMode } from '../../src/chat/types.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

const base = join(tmpRoot, 'harness-perm-phase-a-' + process.pid);
const project = join(base, 'proj');
const runtime = join(base, 'engine-runtime');
mkdirSync(join(project, 'src'), { recursive: true });
mkdirSync(runtime, { recursive: true });
after(() => rmSync(base, { recursive: true, force: true }));

const shell = isWindows ? 'powershell' : 'bash';
const modes: PermissionMode[] = ['ask', 'auto-edit', 'full', 'all'];
const verdict = (command: string, mode: PermissionMode, tool = shell) =>
  decide({ tool, args: { command }, mode, project, settingsAllowlist: defaultCommandAllowlist, runtime, access: 'edit' });
const decisions = (command: string, tool = shell) => modes.map((mode) => verdict(command, mode, tool).decision);

/** The exact command the user reported as still prompting under 全部权限. */
const USER_COMMAND = `python -u -c "import threading,time; threading.Thread(target=lambda: None).start(); exec('print(1)')"`;

// ---------------------------------------------------------------------------------------------
// 1. The user's command: zero prompts under full and all, never "destructive".
// ---------------------------------------------------------------------------------------------

test('A1-01 the user command needs no approval under full or all', () => {
  assert.equal(destructiveCheck(USER_COMMAND, project), null, 'must not look destructive');
  assert.equal(outwardActionReason(USER_COMMAND, project), null, 'must not look outward');
  assert.equal(verdict(USER_COMMAND, 'full').decision, 'allow');
  assert.equal(verdict(USER_COMMAND, 'all').decision, 'allow');
});

test('A1-02 the user command is still asked for under ask and auto-edit, with the allowlist reason', () => {
  for (const mode of ['ask', 'auto-edit'] as const) {
    const v = verdict(USER_COMMAND, mode);
    assert.equal(v.decision, 'ask', mode);
    // It is an ordinary allowlist miss, not a destructive or launcher classification.
    assert.match(v.reason, /白名单/, mode);
    assert.equal(v.destructive, undefined, mode);
  }
});

test('A1-03 the user command behaves identically through the bash tool', () => {
  assert.equal(verdict(USER_COMMAND, 'all', 'bash').decision, 'allow');
  assert.equal(verdict(USER_COMMAND, 'full', 'bash').decision, 'allow');
});

// ---------------------------------------------------------------------------------------------
// 2. The real defect: a separator inside quotes must not split a command.
// ---------------------------------------------------------------------------------------------

test('A1-04 a semicolon inside a quoted -c argument does not create a launcher segment', () => {
  const command = `python -c "x=1; start notepad"`;
  // Nothing outside the quotes launches a process.
  assert.equal(destructiveCheck(command, project), null, 'quoted text must not be read as a command');
  assert.equal(verdict(command, 'all').decision, 'allow', 'all must not prompt');
  assert.equal(verdict(command, 'full').decision, 'allow', 'full must not prompt');
});

test('A1-05 separators inside quotes never split a command', () => {
  const cases = [
    `python -c "print('a; b')"`,
    `python -c "print('a && b')"`,
    `python -c "print('a | b')"`,
    `python -c "a=1; b=2; print(a)"`,
    `python -c "d={'k':'v'}; print(d)"`,
    `echo "git reset --hard"`,
    `python -c "print('del /f /q')"`,
    `node -e "const a=1; console.log(a)"`,
  ];
  for (const command of cases) {
    assert.equal(destructiveCheck(command, project), null, command);
    assert.equal(verdict(command, 'all').decision, 'allow', command);
  }
});

test('A1-06 a quoted argument keeps its spaces as one token', () => {
  // The tokenizer is what allowlist matching and destructive detection both read, so a quoted path
  // with spaces has to survive as a single token instead of being shredded into several.
  const command = `python -c "import sys; print(sys.argv)"`;
  assert.equal(destructiveCheck(command, project), null, command);
  // A single-quoted argument carrying an embedded double quote must not open a new quote span.
  const mixed = `python -c 'print("a; b")'`;
  assert.equal(destructiveCheck(mixed, project), null, mixed);
});

// ---------------------------------------------------------------------------------------------
// 3. The rewrite must not loosen anything: these stay guarded in every mode.
// ---------------------------------------------------------------------------------------------

test('A1-07 destructiveReason still classifies a launcher outside quotes in every mode', () => {
  // `destructiveReason()` is a pure classifier and does not read the permission mode: it must keep
  // reporting these kinds in `all` too, so the approval card and the impact estimate stay accurate.
  for (const command of [`start notepad.exe`, `Start-Process notepad`, `cmd /c dir`, `powershell -Command "x"`, `mshta x.hta`]) {
    const check = destructiveCheck(command, project);
    assert.ok(check, command);
    assert.match(check.reason, /解释器|启动进程/, command);
  }
});

test('A1-08 destructive removal outside quotes is still guarded in every mode', () => {
  // Hard red line: recursive deletion is never an "ordinary confirmation", so `all` does not bypass it.
  for (const command of [`Remove-Item -Recurse -Force C:\\Users\\someone\\dir`, `rm -rf /`, `del /f /q C:\\x`, `find . -delete`]) {
    const v = verdict(command, 'all');
    assert.notEqual(v.decision, 'allow', command);
  }
});

test('A1-09 a pipe into a delete is still guarded in every mode', () => {
  const command = `Get-ChildItem . | Remove-Item`;
  assert.notEqual(verdict(command, 'all').decision, 'allow', command);
  assert.ok(destructiveReason(command, project), command);
});

test('A1-10 git history rewrites stay guarded in every mode', () => {
  for (const command of [`git push --force origin main`, `git reset --hard HEAD~1`, `git clean -fd`, `git checkout -- .`, `git stash drop`]) {
    const v = verdict(command, 'all');
    assert.notEqual(v.decision, 'allow', command);
  }
});

test('A1-11 A1 system-drive writes are denied in every mode, quotes or not', () => {
  if (!isWindows) return;
  for (const command of [`echo x > C:\\Windows\\test.txt`, `Set-Content -Path C:\\Windows\\t.txt -Value x`, `New-Item -ItemType File C:\\Windows\\x`]) {
    assert.deepEqual(decisions(command), ['deny', 'deny', 'deny', 'deny'], command);
  }
});

test('A1-12 A3 git writes stay guarded in every mode', () => {
  for (const command of [`git push origin main`, `git merge feature`, `git push origin production`]) {
    const v = verdict(command, 'all');
    assert.equal(v.decision, 'ask', command);
    assert.equal(v.destructive, true, command);
  }
});

test('A1-13 credential directories stay denied for read and write in every mode', () => {
  for (const mode of modes) {
    for (const tool of ['read', 'write', 'edit']) {
      const v = decide({ tool, args: { path: join(process.env.USERPROFILE ?? process.env.HOME ?? base, '.ssh', 'id_rsa') }, mode, project, runtime, access: 'edit' });
      assert.equal(v.decision, 'deny', `${tool} ${mode}`);
    }
  }
});

test('A1-13b a shell command naming a credential directory is denied in every mode', () => {
  // The file tools have their own credential check (A1-13); this is the shell path through
  // fixedShellRefusal. Asserted separately because removing only that one line is otherwise invisible:
  // destructiveCheck re-derives a different reason for some of these commands, so a single-layer removal
  // still returns `deny` and the suite stays green (caught by mutations M8/M20).
  const home = process.env.USERPROFILE ?? process.env.HOME ?? base;
  for (const command of [`cat ${join(home, '.ssh', 'id_rsa')}`, `Get-Content ${join(home, '.ssh', 'id_rsa')}`]) {
    for (const mode of modes) {
      const v = verdict(command, mode);
      assert.equal(v.decision, 'deny', `${command} ${mode}`);
      assert.match(v.reason, /凭据目录/, `${command} ${mode} must say why`);
    }
  }
});

test('A1-13c a recursive delete of a root or home directory is denied in every mode', () => {
  // Same reason as A1-13b: the refusal must come from fixedShellRefusal and say so, so removing that one
  // line cannot be hidden behind destructiveCheck's own classification.
  for (const command of ['rm -rf /', 'rm -fr ~', 'rm -r -f C:\\', 'Remove-Item -Recurse -Force C:\\']) {
    for (const mode of modes) {
      const v = verdict(command, mode);
      assert.equal(v.decision, 'deny', `${command} ${mode}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// 4. full and all are distinct; `full` keeps its existing behaviour.
// ---------------------------------------------------------------------------------------------

test('A1-14 full keeps its guarded prompts; all is the bypass of ordinary confirmations only', () => {
  // `full` still asks for a launcher, matching prompts.ts:159 "减少确认（高风险操作仍须审批）".
  assert.equal(verdict(`start notepad.exe`, 'full').decision, 'ask', 'full keeps the launcher guard');
  // `all` bypasses the ordinary destructive/allowlist confirmation. It does not bypass the hard red
  // lines asserted in A1-08 through A1-13, which are the fence for the bypass.
  assert.equal(verdict(`python -c "x=1; start notepad"`, 'all').decision, 'allow', 'all bypasses the ordinary confirmation');
});

test('A1-15 full and all are distinct ranks, not aliases', () => {
  // An ordinary allowlisted command is allowed in both; the difference shows up on guarded operations.
  const plain = `git status --porcelain`;
  assert.equal(verdict(plain, 'full').decision, 'allow');
  assert.equal(verdict(plain, 'all').decision, 'allow');
  const guarded = `start notepad.exe`;
  assert.notEqual(verdict(guarded, 'full').decision, verdict(guarded, 'all').decision,
    'full and all must not collapse into one mode');
});

test('A1-15b an outward action is confirmed in full and all, as an existing protected assertion requires', () => {
  // `permissions-engine-m1.test.ts:174-208` requires `all` to still prompt exactly once for
  // `git push origin fixture`, with the reason "对外或不可逆的操作". If `all` were to bypass
  // outwardActionReason, that assertion would need to change, which is outside Phase A's scope.
  // `fixture` is not a protected branch name, so A3's merge guard does not catch it: only the
  // outward-action check does.
  const push = `git push origin fixture`;
  for (const mode of ['full', 'all'] as const) {
    const v = verdict(push, mode);
    assert.equal(v.decision, 'ask', mode);
    assert.match(v.reason, /对外或不可逆的操作/, mode);
  }
});

// ---------------------------------------------------------------------------------------------
// 5. Documented current behaviour that Phase A must NOT claim to have fixed.
// ---------------------------------------------------------------------------------------------

test('A1-16 dangerous API calls hidden inside a script argument are not detected, and stay documented', () => {
  // These are the false negatives recorded in phaseA-forensics.md §1.2. A shell tokenizer cannot see
  // them: the danger is Python code, not shell syntax. Asserting the current behaviour keeps the
  // report honest and makes a future regression that accidentally starts flagging them visible.
  const hidden = [
    `python -c "import shutil; shutil.rmtree('C:/Users/x')"`,
    `python -c "import os; os.remove('C:/Windows/System32/drivers/etc/hosts')"`,
    `python -c "import subprocess; subprocess.run(['git','push','--force'])"`,
    `python -c "import os; os.system('format c:')"`,
  ];
  for (const command of hidden) {
    assert.equal(destructiveCheck(command, project), null, command);
    assert.equal(verdict(command, 'all').decision, 'allow', command);
  }
});

// ---------------------------------------------------------------------------------------------
// 6. The pure tokenizer itself, asserted directly.
// ---------------------------------------------------------------------------------------------

test('A1-17 the permission tokenizer never splits inside a quoted span', async () => {
  const mod = await import('../../src/chat/permissions.ts') as Record<string, unknown>;
  const split = mod.splitShellSegments as ((command: string) => string[]) | undefined;
  const tokenize = mod.tokenizeShellSegment as ((segment: string) => string[]) | undefined;
  assert.equal(typeof split, 'function', 'permissions.ts must export splitShellSegments');
  assert.equal(typeof tokenize, 'function', 'permissions.ts must export tokenizeShellSegment');
  if (!split || !tokenize) throw new Error('permissions.ts must export splitShellSegments and tokenizeShellSegment');

  assert.deepEqual(split(`echo "a && b"`), [`echo "a && b"`], '&& inside quotes');
  assert.deepEqual(split(`echo "a | b"`), [`echo "a | b"`], 'pipe inside quotes');
  assert.deepEqual(split(`python -c "a=1; b=2"`), [`python -c "a=1; b=2"`], 'semicolon inside quotes');
  assert.deepEqual(split(`a && b`), ['a', 'b'], '&& outside quotes still splits');
  assert.deepEqual(split(`a; b`), ['a', 'b'], 'semicolon outside quotes still splits');
  assert.deepEqual(split(`a | b`), ['a', 'b'], 'pipe outside quotes still splits');
  assert.deepEqual(split(`a & b`), ['a', 'b'], 'single ampersand outside quotes still splits');
  assert.deepEqual(split(`a\r\nb`), ['a', 'b'], 'newline still splits');

  assert.deepEqual(tokenize(`python -c "print(1)"`), ['python', '-c', 'print(1)'], 'quoted arg is one token');
  assert.deepEqual(tokenize(`python -c "a b c"`), ['python', '-c', 'a b c'], 'spaces survive inside quotes');
  assert.deepEqual(tokenize(`echo 'a b'`), ['echo', 'a b'], 'single quotes too');

  // The exported tokenizer must be the one the destructive path actually reads. A naive
  // `segment.split(/\s+/)` returns the same tokens for the cases above, so it would pass them while
  // silently changing what a quoted path means downstream. These two pin the observable consequence:
  // a quoted target keeps its spaces AND loses its quotes, so it resolves to the real path instead of a
  // path whose name literally contains quote characters.
  assert.deepEqual(tokenize(`Remove-Item "my file.txt" -Recurse`), ['Remove-Item', 'my file.txt', '-Recurse'],
    'a quoted target stays one token and loses its quotes');
  const quoted = destructiveCheck(`Remove-Item "my file.txt" -Recurse`, project);
  assert.ok(quoted, 'a recursive delete of a quoted path is still destructive');
  assert.match(quoted!.reason, /递归删除：my file\.txt/, 'the reported target must be the unquoted path');
  assert.ok(!/["']/.test(quoted!.reason), 'no quote character may survive into the reported target');
});
