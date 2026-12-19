/** Verify file-level capture and tree-only private indexes in isolated workspaces. */
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { findGit } from '../../src/platform.ts';
import { createCheckpoints } from '../../src/chat/checkpoints.ts';
import * as shadowModule from '../../src/chat/shadow.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('two private-index snapshots contain only trees and blobs and never publish a ref', async t => {
  const root = mkdtempSync(join(tmpRoot, 'rewind-tree-')), project = join(root, 'project');
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = findGit();
  assert.ok(git);
  const original = childProcess.execFile;
  const guard = t.mock.method(childProcess, 'execFile', (...args: Parameters<typeof original>) => {
    const argv = args[1];
    if (Array.isArray(argv) && argv.some(arg => /^(commit|commit-tree|update-ref|merge|rebase|push|reset)$/.test(arg))) {
      throw new Error(`blocked prohibited git command before launch: ${argv.find(arg => /^(commit|commit-tree|update-ref|merge|rebase|push|reset)$/.test(arg))}`);
    }
    return Reflect.apply(original, childProcess, args);
  });
  syncBuiltinESMExports();
  t.after(() => { guard.mock.restore(); syncBuiltinESMExports(); });
  const shadow = shadowModule.createShadow({ runtime: join(root, 'runtime'), git });
  const path = join(project, 'one');
  writeFileSync(path, 'before');
  const first = await shadow.snapshot(project);
  assert.ok('commit' in first);
  writeFileSync(path, 'after');
  const second = await shadow.snapshot(project);
  assert.ok('commit' in second);
  assert.deepEqual(await shadow.changes(first), [{ path: 'one', status: 'M' }]);
  assert.equal((await shadow.original(first, 'one'))?.toString(), 'before');
  assert.equal((await shadow.original(second, 'one'))?.toString(), 'after');
  const inspect = (...args: string[]) => execFileSync(git, [`--git-dir=${first.gitDir}`, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(inspect('cat-file', '-t', first.commit), 'tree');
  assert.equal(inspect('for-each-ref'), '');
  assert.deepEqual(new Set(inspect('cat-file', '--batch-all-objects', '--batch-check=%(objecttype)').split(/\s+/)), new Set(['tree', 'blob']));
});

test('a failed shell original is reported by path and later reliable shell files still reach the real checkpoint', async t => {
  const root = mkdtempSync(join(tmpRoot, 'rewind-shell-')), project = join(root, 'project');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(project);
  const snapshot = { project, gitDir: join(root, 'unused'), commit: 'fixture', files: 5 };
  const shadow: shadowModule.Shadow = { snapshot: async () => snapshot, changes: async () => [
    { path: 'broken', status: 'M' }, { path: 'missing', status: 'D' }, { path: 'good', status: 'M' },
    { path: 'new', status: 'A' }, { path: 'past-cap', status: 'A' } ],
    original: async (_snapshot, path) => {
      if (path === 'broken') throw new Error('fixture read fault');
      return path === 'good' ? Buffer.from('old contents') : null;
    } };
  for (const name of ['broken', 'good', 'new', 'past-cap']) writeFileSync(join(project, name), name);
  const cp = createCheckpoints(join(root, 'runtime'));
  const files: string[] = [], omissions: [string, string][] = [];
  const capped = await shadowModule.captureShadowFiles({ shadow, snapshot, checkpoint: cp.forTurn('session', 'turn'),
    include: () => true, limit: 2, changed: item => files.push(item.path), omitted: (path, reason) => omissions.push([path, reason]) });
  assert.deepEqual(files, [join(project, 'good'), join(project, 'new')]);
  assert.deepEqual(omissions.map(row => row[0]), [join(project, 'broken'), join(project, 'missing')]);
  assert.match(omissions[0]![1], /fixture read fault/);
  assert.match(omissions[1]![1], /原件/);
  assert.equal(capped, 1);
  assert.deepEqual(cp.plan('session', [{ id: 'turn' }], () => project).files.map(file => file.via), ['shell', 'shell']);
});
