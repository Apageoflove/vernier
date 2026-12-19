/** Check the project chooser against real directories and rejected protected roots. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { listProjectFolders } from '../../src/workbench/folders.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

test('the chooser lists directories and navigates upward without exposing file contents', async () => {
  const base = mkdtempSync(`${tmpRoot}/harness-choose-`);
  mkdirSync(join(base, '示例项目'));
  writeFileSync(join(base, 'private.txt'), 'fixture');
  const parent = await listProjectFolders(base);
  assert.deepEqual(parent.folders.map((item) => item.name), ['示例项目']);
  const child = await listProjectFolders(parent.folders[0].path);
  assert.equal(child.parent, parent.path);
  assert.equal((await listProjectFolders(isWindows ? 'E:/' : '/')).parent, null);
  await assert.rejects(() => listProjectFolders(isWindows ? 'C:/' : '/etc'));
  await assert.rejects(() => listProjectFolders(isWindows ? 'E:/agent/../' : '/tmp/../'));
});
