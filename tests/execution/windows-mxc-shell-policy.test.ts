/** Keep workspace credential exclusions within the MXC read grant. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMxcRequest } from '../../src/execution/windows-mxc.ts';

test('a nested deny narrows a workspace read grant without creating a write grant', () => {
  const input = { executable: 'E:\\node\\node.exe', argv: [], cwd: 'F:\\workspace', scratch: 'E:\\tmp\\scratch',
    readRoots: ['F:\\workspace'], systemRoot: 'C:\\Windows', timeoutMs: 1000 };
  const request = createMxcRequest({ ...input, deniedReadRoots: ['F:\\workspace\\.git'] });
  assert.ok(request.filesystem.deniedPaths.includes('F:\\workspace\\.git'));
  assert.deepEqual(request.filesystem.readwritePaths, ['E:\\tmp\\scratch']);
  for (const bad of ['E:\\tmp\\scratch', 'F:\\workspace', 'C:\\Windows']) {
    assert.throws(() => createMxcRequest({ ...input, deniedReadRoots: [bad] }), /denied read path/i);
  }
});
