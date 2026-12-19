import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { decide } from '../../src/chat/permissions.ts';
import { tmpRoot } from '../helpers/platform.ts';

const project = mkdtempSync(join(tmpRoot, 'm1-permissions-'));
after(() => rmSync(project, { recursive: true, force: true }));
// Empty repository with an untracked draft. No index or commits required.
for (const dir of ['objects', 'refs/heads']) mkdirSync(join(project, '.git', dir), { recursive: true });
writeFileSync(join(project, '.git/HEAD'), 'ref: refs/heads/main\n');
writeFileSync(join(project, 'draft.txt'), 'unfinished fixture');

for (const mode of ['ask', 'auto-edit', 'full'] as const) {
  const check = (tool: string, args: Record<string, string>) => decide({ project, mode, tool, args,
    settingsAllowlist: ['git push', 'rm', 'format-volume'], sessionAllowlist: ['git restore', 'remove-item'] });
  test(`${mode} refuses disk operations and recursive deletion of the selected project`, () => {
    for (const command of ['Format-Volume', 'Remove-Item -Recurse .', 'rm draft.txt; Remove-Item -Recurse .']) {
      assert.equal(check('powershell', { command }).decision, 'deny', command);
    }
  });
  test(`${mode} requires individual approval for deletion, force push and worktree discard`, () => {
    for (const command of ['rm draft.txt', 'git push --force', 'git restore -- draft.txt', 'echo fixture > draft.txt']) {
      const result = check('bash', { command });
      assert.equal(result.decision, 'ask', command);
      assert.equal(result.destructive, true, command);
    }
  });
  test(`${mode} guards whole-file overwrite of an uncommitted draft`, () => {
    assert.equal(check('write', { path: 'draft.txt' }).decision, 'ask');
    assert.equal(check('write', { path: 'new.txt' }).decision, mode === 'ask' ? 'ask' : 'allow');
  });
  test(`${mode} refuses explicit credential directory targets`, () => {
    for (const dir of ['.ssh', '.aws', '.gnupg', '.kube']) {
      const path = join(project, dir, 'fixture');
      for (const tool of ['read', 'ls', 'grep', 'find', 'write', 'edit']) {
        const result = check(tool, { path });
        assert.equal(result.decision, 'deny', tool);
        assert.equal(result.destructive, true, tool);
      }
      assert.equal(check('bash', { command: `cat ${dir}/fixture` }).decision, 'deny');
    }
    assert.equal(check('read', { path: '.ssh-examples/fixture' }).decision, 'allow');
  });
}
