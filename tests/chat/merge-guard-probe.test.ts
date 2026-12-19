/** Count branch and HEAD reads in a temporary project without executing any command under test. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { guardedMergeAction, issueMergeToken, mergeGuardForToolCall, setApprovalSecretForTests } from '../../src/chat/merge-guard.ts';

/** Return controllable Git replies and count the probes even when the query fails. */
function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpRoot, 'guard-probes-'));
  const state = { project, branch: 'main', head: 'a'.repeat(40), branches: 0, heads: 0 };
  const mock = t.mock.method(childProcess, 'execFileSync', (_file: string, args: readonly string[]) => {
    if (args.includes('symbolic-ref')) {
      state.branches++;
      if (!state.branch) throw Error('detached');
      return state.branch + '\n';
    }
    if (args.includes('rev-parse')) {
      state.heads++;
      if (!state.head) throw Error('no HEAD');
      return state.head + '\n';
    }
    throw Error('unexpected probe');
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return state;
}

test('ordinary shell commands, git as text, and missing subcommands never probe Git', t => {
  const f = fixture(t);
  for (const command of ['npm run build', 'echo git merge main', 'printf "git push"', 'cd git; echo ok',
    'git', 'git -C here', 'env X=git command git --version', 'Get-Content notes.txt | Select-String git']) {
    assert.equal(mergeGuardForToolCall({ command, project: f.project }), null);
    assert.equal(f.branches, 0, command);
    assert.equal(f.heads, 0, command);
  }
});

test('global flags, wrappers and mixed segments retain the same gate with one branch probe', t => {
  const f = fixture(t);
  const segment = 'env X=1 command "C:/tools/git.exe" -c color.ui=false merge feature';
  assert.deepEqual(guardedMergeAction('echo git; git status && git diff | ' + segment, f.project),
    { kind: 'merge', segment, why: '合并到受保护分支' });
  assert.equal(f.branches, 1);
  assert.equal(guardedMergeAction('git log; git status', f.project), null);
  assert.equal(f.branches, 2);
  assert.equal(f.heads, 0);
});

test('a failed branch lookup is final for one scan and a new command sees a changed branch', t => {
  const f = fixture(t);
  f.branch = '';
  assert.equal(guardedMergeAction('git log; git status; git merge origin/main', f.project)?.kind, 'merge');
  assert.equal(f.branches, 1);
  f.branch = 'feature';
  assert.equal(guardedMergeAction('git merge topic', f.project), null);
  f.branch = 'main';
  assert.equal(guardedMergeAction('git merge topic', f.project)?.kind, 'merge');
  assert.equal(f.branches, 3);
});

test('a changed or unreadable HEAD still denies an otherwise valid approval', t => {
  const f = fixture(t);
  const command = 'git status && git push origin main';
  setApprovalSecretForTests('isolated-probe-secret');
  t.after(() => setApprovalSecretForTests(''));
  const token = issueMergeToken({ command, project: f.project, head: f.head });
  const input = { command, project: f.project, token, mode: 'all' };
  f.head = 'b'.repeat(40);
  assert.match(mergeGuardForToolCall(input)?.reason ?? '', /HEAD.*不匹配/);
  f.head = '';
  assert.match(mergeGuardForToolCall(input)?.reason ?? '', /无法确认当前 HEAD/);
  assert.equal(f.heads, 2);
  f.head = 'a'.repeat(40);
  assert.equal(mergeGuardForToolCall(input), null);
  assert.equal(f.heads, 3);
});
