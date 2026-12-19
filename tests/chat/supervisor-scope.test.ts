import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { supervisorPaths, supervisorWriteGuard } from '../../src/chat/supervisor-scope.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('writer scope rejects traversal and checks current leases and physical paths', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpRoot, 'supervisor-scope-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(supervisorPaths(root, ['src\\screen.js', 'src/screen.js']), ['src/screen.js']);
  for (const forbidden of ['.', '../other', '/outside', 'C:\\outside', '.git/config', 'git~1/config', 'file.txt:stream', 'src/../file']) {
    assert.throws(() => supervisorPaths(root, [forbidden]), forbidden);
  }
  let live = true;
  const guard = supervisorWriteGuard(root, ['src'], () => live);
  assert.equal(guard(join(root, 'src', 'nested', 'new.ts')), null);
  assert.ok(guard(join(root, 'src2', 'new.ts')));
  assert.ok(guard(join(root, 'src', '.git', 'config')));
  live = false;
  assert.ok(guard(join(root, 'src', 'new.ts')));
});

test('an admitted path is checked again if it becomes a directory link', t => {
  const base = realpathSync.native(mkdtempSync(join(tmpRoot, 'supervisor-link-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = mkdtempSync(join(base, 'root-'));
  const target = mkdtempSync(join(base, 'external-'));
  const guard = supervisorWriteGuard(root, ['leased'], () => true);
  try { symlinkSync(target, join(root, 'leased'), 'junction'); }
  catch (error) {
    if (['EPERM', 'EISDIR', 'ENOSYS', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      t.skip('scratch volume cannot create directory links'); return;
    }
    throw error;
  }
  assert.ok(guard(join(root, 'leased', 'file')));
});
