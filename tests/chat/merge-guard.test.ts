/** A3: merging into a protected branch and rewriting published history need a one-time human token bound to the command and HEAD. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { findGit } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';
import {
  approveMerge, guardedMergeAction, issueMergeToken, MERGE_TOKEN_TTL_MS, mergeGuardVerdict, protectedBranchNames,
  setApprovalSecretForTests, type MergeGuardInput,
} from '../../src/chat/merge-guard.ts';

setApprovalSecretForTests('test-approval-secret');

/** A real repository whose HEAD is on a protected branch, so the gate can read the branch it would land on. */
const project = mkdtempSync(join(tmpRoot, 'merge-guard-'));
/** A second repository parked on a feature branch: the same merge there is ordinary work and must not be gated. */
const featureProject = mkdtempSync(join(tmpRoot, 'merge-guard-feature-'));
const git = findGit()!;
/** exFAT volumes carry no owner, so a freshly initialized repository trips git's dubious-ownership guard; pass the safety valve per invocation rather than writing global git config. */
const gitRun = (...args: string[]) => execFileSync(git, ['-C', project, '-c', 'safe.directory=*', '-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore', windowsHide: true });
const gitRunIn = (dir: string, ...args: string[]) => execFileSync(git, ['-C', dir, '-c', 'safe.directory=*', '-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore', windowsHide: true });
mkdirSync(join(project, 'src'), { recursive: true });
gitRun('init', '--quiet');
gitRun('commit', '--quiet', '--allow-empty', '-m', 'seed');
gitRunIn(featureProject, 'init', '--quiet');
gitRunIn(featureProject, 'commit', '--quiet', '--allow-empty', '-m', 'seed');
gitRunIn(featureProject, 'checkout', '--quiet', '-b', 'feature/login');
const head = execFileSync(git, ['-C', project, '-c', 'safe.directory=*', 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
after(() => {
  rmSync(project, { recursive: true, force: true });
  rmSync(featureProject, { recursive: true, force: true });
});

const base: MergeGuardInput = { command: 'git merge feature', project, head, now: 1_000_000 };

/** A token a human issued for exactly this command and HEAD. */
function tokenFor(command: string, at = 1_000_000, forHead = head) {
  return issueMergeToken({ command, head: forHead, project, now: at });
}

test('the default protected branches are the ones a merge would most likely target', () => {
  const names = protectedBranchNames();
  for (const branch of ['main', 'master']) assert.ok(names.has(branch), branch);
  assert.equal(names.has('feature/x'), false);
});

test('without a token, merging into a protected branch is denied in every permission mode', () => {
  for (const mode of ['ask', 'auto-edit', 'full', 'all'] as const) {
    const verdict = mergeGuardVerdict({ ...base, mode });
    assert.equal(verdict?.decision, 'deny', mode);
    assert.match(verdict!.reason, /受保护分支/);
    assert.match(verdict!.reason, /批准令牌/);
  }
});

test('every guarded action is denied without a token', () => {
  const commands = [
    'git merge feature',
    'git merge --no-ff origin/main',
    'git rebase main',
    'git cherry-pick abc123',
    'git pull origin main',
    'git pull',
    'git push',
    'git push origin main',
    'git push --force',
    'git branch -D feature',
    'git tag -f v1.0.0',
  ];
  for (const command of commands) {
    const action = guardedMergeAction(command, project);
    assert.ok(action, `${command} must be guarded`);
    const verdict = mergeGuardVerdict({ ...base, command, mode: 'all' });
    assert.equal(verdict?.decision, 'deny', command);
  }
});

test('an explicit protected branch in the command is recognized, and a merge on a feature branch is not guarded', () => {
  assert.ok(guardedMergeAction('git merge main', project));
  assert.ok(guardedMergeAction('git merge origin/master', project));
  assert.equal(guardedMergeAction('git merge feature/login', featureProject), null);
  assert.equal(guardedMergeAction('git rebase topic', featureProject), null);
  assert.equal(guardedMergeAction('git status', project), null);
  assert.equal(guardedMergeAction('git log --oneline', project), null);
});

test('push, forced tag and forced branch deletion are guarded whatever the branch', () => {
  assert.ok(guardedMergeAction('git push origin feature/x', project));
  assert.ok(guardedMergeAction('git branch -D feature/x', project));
  assert.ok(guardedMergeAction('git tag -f v2', project));
  assert.equal(guardedMergeAction('git tag v2', project), null, 'creating a tag is not a rewrite');
  assert.equal(guardedMergeAction('git branch -d feature/x', project), null, 'a safe delete is not a rewrite');
  assert.equal(guardedMergeAction('git push --dry-run', project), null, 'a dry run changes nothing');
  assert.equal(guardedMergeAction('git push -n origin main', project), null, 'the short dry-run flag changes nothing');
});

test('a token bound to this command and HEAD lets exactly that command through', () => {
  const token = tokenFor('git merge feature');
  const verdict = mergeGuardVerdict({ ...base, mode: 'all', token });
  assert.equal(verdict, null, 'a valid token lifts the gate');
});

test('a token cannot be reused', () => {
  const token = tokenFor('git merge feature');
  assert.equal(mergeGuardVerdict({ ...base, mode: 'all', token }), null);
  const second = mergeGuardVerdict({ ...base, mode: 'all', token });
  assert.equal(second?.decision, 'deny');
  assert.match(second!.reason, /已使用|一次性/);
});

test('a token for another command is refused', () => {
  const token = tokenFor('git merge feature');
  const verdict = mergeGuardVerdict({ ...base, command: 'git push --force', mode: 'all', token });
  assert.equal(verdict?.decision, 'deny');
  assert.match(verdict!.reason, /令牌与本次命令、HEAD 或项目不匹配/);
});

test('a token issued for another HEAD is refused', () => {
  const token = tokenFor('git merge feature', 1_000_000, 'b'.repeat(40));
  const verdict = mergeGuardVerdict({ ...base, mode: 'all', token });
  assert.equal(verdict?.decision, 'deny');
  assert.match(verdict!.reason, /HEAD/);
});

test('an expired token is refused', () => {
  const token = tokenFor('git merge feature', 1_000_000);
  const verdict = mergeGuardVerdict({ ...base, mode: 'all', token, now: 1_000_000 + 10 * 60 * 1000 });
  assert.equal(verdict?.decision, 'deny');
  assert.match(verdict!.reason, /过期/);
});

test('a forged or malformed token is refused', () => {
  for (const token of ['', 'not-a-token', `${'f'.repeat(64)}.${'0'.repeat(64)}`, 'x'.repeat(200)]) {
    const verdict = mergeGuardVerdict({ ...base, mode: 'all', token });
    assert.equal(verdict?.decision, 'deny', JSON.stringify(token));
  }
});

test('a token issued for another project is refused', () => {
  const token = issueMergeToken({ command: 'git merge feature', head, project: join(project, 'elsewhere'), now: 1_000_000 });
  const verdict = mergeGuardVerdict({ ...base, mode: 'all', token });
  assert.equal(verdict?.decision, 'deny');
});

test('the binding hashes the command text and the HEAD, so neither can be swapped after approval', () => {
  const expected = createHash('sha256').update(JSON.stringify(['git merge feature', head, project])).digest('hex');
  assert.equal(tokenFor('git merge feature').split('.')[0], expected);
  assert.notEqual(tokenFor('git merge feature ').split('.')[0], expected);
  assert.notEqual(tokenFor('git merge feature', 1_000_000, 'c'.repeat(40)).split('.')[0], expected);
});

test('approveMerge reports what the human would be asked to approve', () => {
  const request = approveMerge({ command: 'git merge feature', head, project, now: 1_000_000 });
  assert.equal(request.action.kind, 'merge');
  assert.match(request.summary, /merge/);
  assert.ok(request.token.split('.').length === 4, 'the token carries its own nonce');
  assert.equal(request.expiresAt, 1_000_000 + MERGE_TOKEN_TTL_MS);
  assert.equal(mergeGuardVerdict({ ...base, mode: 'all', token: request.token }), null, 'the issued token is accepted');
});

test('a guarded command inside a compound command is still caught', () => {
  for (const command of ['git status && git merge main', 'cd sub; git push', 'echo ok | git push']) {
    assert.ok(guardedMergeAction(command, project), command);
    assert.equal(mergeGuardVerdict({ ...base, command, mode: 'all' })?.decision, 'deny', command);
  }
});

test('a non-git command is never guarded', () => {
  assert.equal(guardedMergeAction('npm run build', project), null);
  assert.equal(mergeGuardVerdict({ ...base, command: 'npm run build', mode: 'all' }), null);
});

test('the token helper round-trips the exact binding it was issued for', () => {
  const issued = tokenFor('git push --force');
  assert.equal(issued.split('.')[0], tokenFor('git push --force').split('.')[0], 'the same inputs produce the same binding');
  assert.notEqual(tokenFor('git push').split('.')[0], issued.split('.')[0]);
  assert.notEqual(issued, tokenFor('git push --force'), 'each approval is its own token, so single use means single use');
  assert.equal(mergeGuardVerdict({ ...base, command: 'git push --force', mode: 'all', token: issued }), null);
});
