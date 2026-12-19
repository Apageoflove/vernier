/** Verify the host snapshot against real files, bounded traversal, and observed read races. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import {
  captureWorkItemCheckSnapshot,
  captureWorkItemCheckImage,
  type WorkItemCheckSnapshotInput,
} from '../../src/chat/work-item-check-snapshot.ts';

const fixtureBase = fs.realpathSync.native(tmpRoot);
const environment = { platform: 'win32', arch: 'x64', nodeVersion: '24.16.0' };

/** Own every scratch file and keep the project and its external runtime disjoint. */
function fixture(t: TestContext): WorkItemCheckSnapshotInput {
  const base = fs.mkdtempSync(join(fixtureBase, '.snapshot-fixture-'));
  t.after(() => {
    assert.equal(dirname(base), fixtureBase);
    assert.match(basename(base), /^\.snapshot-fixture-[a-z0-9]+$/i);
    assert.ok(!fs.lstatSync(base).isSymbolicLink());
    fs.rmSync(base, { recursive: true });
  });
  const projectRoot = join(base, 'project');
  const runtimeRoot = join(base, 'runtime');
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(runtimeRoot);
  fs.writeFileSync(join(projectRoot, 'source.ts'), 'alpha');
  fs.writeFileSync(join(projectRoot, 'protected.ts'), 'protected a');
  return { projectRoot, runtimeRoot, environment, protectionFiles: ['protected.ts'], outputDirectories: ['build'] };
}

test('materializes the exact bytes captured by the host into a separate candidate image', t => {
  const input = fixture(t);
  const expected = captureWorkItemCheckSnapshot(input);
  fs.writeFileSync(join(input.projectRoot, '.git'), 'fixture pointer');
  fs.mkdirSync(join(input.projectRoot, 'build'));
  fs.writeFileSync(join(input.projectRoot, 'build', 'ignored.txt'), 'fixture output');
  const image = captureWorkItemCheckImage(input);
  assert.equal(dirname(image.root), input.runtimeRoot);
  assert.deepEqual(image.snapshot, expected);
  fs.writeFileSync(join(input.projectRoot, 'source.ts'), 'changed after capture');
  assert.equal(fs.readFileSync(join(image.root, 'source.ts'), 'utf8'), 'alpha');
  assert.equal(fs.readFileSync(join(image.root, 'protected.ts'), 'utf8'), 'protected a');
  assert.equal(fs.existsSync(join(image.root, '.git')), false);
  assert.equal(fs.existsSync(join(image.root, 'build')), false);
  image.dispose();
  assert.equal(fs.existsSync(image.root), false);
});

test('same-revision, same-length edits change only the source digest', t => {
  const input = fixture(t);
  // A worktree pointer stays constant across both observations. No Git writes are needed.
  fs.writeFileSync(join(input.projectRoot, '.git'), 'gitdir: not-traversed');
  const before = captureWorkItemCheckSnapshot(input);
  for (const digest of Object.values(before)) assert.match(digest, /^[a-f0-9]{64}$/);
  const path = join(input.projectRoot, 'source.ts');
  const { atime, mtime } = fs.statSync(path);
  fs.writeFileSync(path, 'bravo');
  fs.utimesSync(path, atime, mtime);
  const after = captureWorkItemCheckSnapshot(input);
  assert.notEqual(after.sourceDigest, before.sourceDigest);
  assert.equal(after.protectionDigest, before.protectionDigest);
  assert.equal(after.environmentDigest, before.environmentDigest);
});

test('protected-file bytes change only the protection digest', t => {
  const input = fixture(t);
  const before = captureWorkItemCheckSnapshot(input);
  fs.writeFileSync(join(input.projectRoot, 'protected.ts'), 'protected b');
  const after = captureWorkItemCheckSnapshot(input);
  assert.notEqual(after.protectionDigest, before.protectionDigest);
  assert.equal(after.sourceDigest, before.sourceDigest);
  assert.equal(after.environmentDigest, before.environmentDigest);
});

test('fixed facts change only the environment digest and extra credentials are ignored', t => {
  const input = fixture(t);
  const facts = { ...environment, apiKey: 'fixture-value-a' };
  const before = captureWorkItemCheckSnapshot({ ...input, environment: facts });
  assert.deepEqual(before, captureWorkItemCheckSnapshot(input));
  const after = captureWorkItemCheckSnapshot({ ...input, environment: { ...facts, nodeVersion: '24.16.1' } });
  assert.notEqual(after.environmentDigest, before.environmentDigest);
  assert.equal(after.sourceDigest, before.sourceDigest);
  assert.equal(after.protectionDigest, before.protectionDigest);
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, environment: { ...environment, nodeVersion: 'invalid' } }), /environment/i);
});

test('equivalent paths and bytes hash identically across order, host paths, and timestamps', t => {
  const a = fixture(t);
  const b = fixture(t);
  for (const [input, names] of [[a, ['é.ts', 'Z.ts']], [b, ['Z.ts', 'é.ts']]] as const) {
    for (const name of names) fs.writeFileSync(join(input.projectRoot, name), Buffer.from([0, 255, 10]));
  }
  fs.utimesSync(join(b.projectRoot, 'é.ts'), 0, 0);
  const before = captureWorkItemCheckSnapshot({ ...a, protectionFiles: ['é.ts', 'protected.ts'] });
  assert.deepEqual(before, captureWorkItemCheckSnapshot({ ...b, protectionFiles: ['protected.ts', 'é.ts'] }));
  fs.renameSync(join(b.projectRoot, 'Z.ts'), join(b.projectRoot, 'renamed.ts'));
  assert.notEqual(before.sourceDigest, captureWorkItemCheckSnapshot({ ...b, protectionFiles: ['protected.ts', 'é.ts'] }).sourceDigest);
});

test('ignores .git and the exact planned output subtree while tracking similarly named source', t => {
  const input = fixture(t);
  const before = captureWorkItemCheckSnapshot(input);
  for (const target of ['.git', 'build']) {
    const path = join(input.projectRoot, target);
    fs.mkdirSync(path);
    fs.writeFileSync(join(path, 'ignored.txt'), 'fixture data');
  }
  fs.writeFileSync(join(input.runtimeRoot, 'ignored.log'), 'external runtime data');
  assert.deepEqual(captureWorkItemCheckSnapshot(input), before);
  for (const name of ['runtime', 'nested', 'nested/build', 'build-support']) {
    const path = join(input.projectRoot, name);
    fs.mkdirSync(path);
    const empty = captureWorkItemCheckSnapshot(input);
    fs.writeFileSync(join(path, 'tracked.txt'), 'fixture data');
    assert.notEqual(captureWorkItemCheckSnapshot(input).sourceDigest, empty.sourceDigest, name);
  }
});

test('requires explicit files to exist under the project and forbids in-project runtime', t => {
  const input = fixture(t);
  for (const path of ['../runtime/secret', '.git/config', 'missing.ts', 'source.ts:stream', 'source.ts/..']) {
    assert.throws(() => captureWorkItemCheckSnapshot({ ...input, protectionFiles: [path] }), /path|protect/i, path);
  }
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, outputDirectories: ['.'] }), /path/i);
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, runtimeRoot: join(input.projectRoot, 'runtime') }), /runtime/i);
  fs.mkdirSync(join(input.projectRoot, 'build'));
  fs.writeFileSync(join(input.projectRoot, 'build', 'protected.ts'), 'data');
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, protectionFiles: ['build/protected.ts'] }), /protect/i);
});

test('requires fully qualified roots, including for slash-prefixed Windows paths', t => {
  const input = fixture(t);
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, projectRoot: 'relative/project' }), /absolute/i);
  if (process.platform === 'win32') {
    const driveFree = input.projectRoot.slice(2).replaceAll('\\', '/');
    assert.throws(() => captureWorkItemCheckSnapshot({ ...input, projectRoot: driveFree }), /absolute/i);
  }
});

test('fails on entry, byte, or depth exhaustion and accepts exact budgets', t => {
  const input = fixture(t);
  const before = captureWorkItemCheckSnapshot(input);
  assert.deepEqual(captureWorkItemCheckSnapshot({ ...input, limits: { maxEntries: 2, maxBytes: 16 } }), before);
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, limits: { maxEntries: 1 } }), /entries/i);
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, limits: { maxBytes: 15 } }), /bytes/i);
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, limits: { maxEntries: Infinity } }), /budget/i);
  const nested = join(input.projectRoot, 'nested');
  fs.mkdirSync(nested);
  fs.writeFileSync(join(nested, 'child.ts'), 'leaf');
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, limits: { maxDepth: 1 } }), /depth/i);
});

test('rejects a planned output occupied by a regular file', t => {
  const input = fixture(t);
  fs.writeFileSync(join(input.projectRoot, 'build'), 'this file belongs to the project');
  assert.throws(() => captureWorkItemCheckSnapshot(input), /output.*directory/i);
});

test('rejects a junction or directory symlink at the project root, in-tree, or at a planned output', t => {
  const input = fixture(t);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.writeFileSync(join(input.runtimeRoot, 'external.txt'), 'must not be read');
  const rootAlias = join(dirname(input.projectRoot), 'alias');
  fs.symlinkSync(input.projectRoot, rootAlias, linkType);
  assert.throws(() => captureWorkItemCheckSnapshot({ ...input, projectRoot: rootAlias }), /link|junction/i);
  const outputAlias = join(input.projectRoot, 'build');
  fs.symlinkSync(input.runtimeRoot, outputAlias, linkType);
  assert.throws(() => captureWorkItemCheckSnapshot(input), /link|junction/i);
  if (process.platform === 'win32') fs.rmdirSync(outputAlias);
  else fs.unlinkSync(outputAlias);
  fs.symlinkSync(input.runtimeRoot, join(input.projectRoot, 'linked'), linkType);
  assert.throws(() => captureWorkItemCheckSnapshot(input), /link|junction/i);
});

test('rejects hard-linked source and protected files even with the second link outside the project', t => {
  const input = fixture(t);
  const secondSourceLink = join(input.runtimeRoot, 'source-alias');
  fs.linkSync(join(input.projectRoot, 'source.ts'), secondSourceLink);
  assert.throws(() => captureWorkItemCheckSnapshot(input), /hard.link/i);
  fs.unlinkSync(secondSourceLink);
  fs.linkSync(join(input.projectRoot, 'protected.ts'), join(input.runtimeRoot, 'protection-alias'));
  assert.throws(() => captureWorkItemCheckSnapshot(input), /hard.link/i);
});

test('rejects a file changed while its descriptor is being read', t => {
  const input = fixture(t);
  const originalRead = fs.readSync;
  let changed = false;
  t.mock.method(fs, 'readSync', (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    const count = originalRead(fd, buffer, offset, length, position);
    if (!changed) {
      changed = true;
      // Change the file whose bytes were just read, whichever directory enumeration returned first.
      const first = buffer.subarray(offset, offset + count).toString() === 'alpha' ? 'source.ts' : 'protected.ts';
      fs.appendFileSync(join(input.projectRoot, first), 'changed');
    }
    return count;
  });
  assert.throws(() => captureWorkItemCheckSnapshot(input), /changed/i);
  assert.equal(changed, true);
});

test('rejects a file read that returns unexpected EOF', t => {
  const input = fixture(t);
  t.mock.method(fs, 'readSync', () => 0);
  assert.throws(() => captureWorkItemCheckSnapshot(input), /read|eof/i);
});

test('rechecks previously sampled files before returning digests', t => {
  const input = fixture(t);
  const originalRead = fs.readSync;
  let firstPath: string | undefined;
  t.mock.method(fs, 'readSync', (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    const count = originalRead(fd, buffer, offset, length, position);
    const path = buffer.subarray(offset, offset + count).toString() === 'alpha' ? 'source.ts' : 'protected.ts';
    if (firstPath === undefined) firstPath = path;
    else if (path !== firstPath) fs.appendFileSync(join(input.projectRoot, firstPath), 'late edit');
    return count;
  });
  assert.throws(() => captureWorkItemCheckSnapshot(input), /changed/i);
});
