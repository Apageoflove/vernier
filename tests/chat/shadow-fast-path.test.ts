/** Exercise the small-tree shortcut using real private Git indexes and counted child processes. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createShadow, type ShadowSnapshot } from '../../src/chat/shadow.ts';
import { findGit } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Count only real Git processes in this test and restore the built-in binding afterwards. */
function fixture(t: TestContext, onTree?: (project: string) => void) {
  const root = mkdtempSync(join(tmpRoot, 'shadow-fast-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const git = findGit();
  assert.ok(git);
  const commands: string[] = [];
  const original = childProcess.execFile;
  const live = new Set<number>();
  const guard = t.mock.method(childProcess, 'execFile', (...args: Parameters<typeof original>) => {
    const argv = args[1];
    if (args[0] === git && Array.isArray(argv) && argv.includes('write-tree')) onTree?.(project);
    const child = Reflect.apply(original, childProcess, args);
    if (args[0] === git && Array.isArray(argv)) {
      commands.push(argv.find(a => ['init','ls-files','add','write-tree','diff','cat-file'].includes(a)) ?? 'other');
      const pid = child.pid;
      if (pid) {
        live.add(pid);
        child.once('close', () => live.delete(pid));
      }
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    guard.mock.restore();
    syncBuiltinESMExports();
    assert.equal(live.size, 0);
  });
  const shadow = createShadow({ runtime, git, exclude: [join(project, 'private')] });
  /** Keep the snapshot shape public and clear only our process counter. */
  async function capture(): Promise<ShadowSnapshot> {
    const snapshot = await shadow.snapshot(project);
    assert.ok('commit' in snapshot);
    assert.deepEqual(Object.keys(snapshot).sort(), ['commit','files','gitDir','project']);
    assert.ok(commands.includes('write-tree'));
    commands.length = 0;
    return snapshot;
  }
  return { root, project, commands, capture, shadow };
}

test('empty and nested clean trees skip repeated Git pairs, including concurrent reads and exact restoration', async t => {
  const { project, commands, capture, shadow } = fixture(t);
  const empty = await capture();
  assert.deepEqual(await shadow.changes(empty), []);
  assert.deepEqual(commands, []);
  mkdirSync(join(project, 'src'));
  const path = join(project, 'src', '文本.txt');
  writeFileSync(path, 'one\r\n');
  const first = await capture();
  assert.deepEqual(await Promise.all([shadow.changes(first), shadow.changes(first), shadow.original(first,'src/文本.txt')]),
    [[], [], Buffer.from('one\r\n')]);
  assert.deepEqual(commands, ['cat-file']);
  writeFileSync(path, 'second');
  const second = await capture();
  const changed = [{status:'M', path:'src/文本.txt'}];
  assert.deepEqual(await Promise.all([shadow.changes(first), shadow.changes(second)]), [changed, []]);
  assert.deepEqual(commands, ['add','diff']);
  writeFileSync(path, 'one\r\n');
  commands.length = 0;
  assert.deepEqual(await shadow.changes(first), []);
  assert.deepEqual(commands, []);
  assert.deepEqual(await shadow.changes(second), changed);
  assert.deepEqual(await shadow.original(second,'src/文本.txt'), Buffer.from('second'));
  assert.equal(readFileSync(path,'utf8'), 'one\r\n');
});

test('three empty rounds share only a verified private tree and invalidate on replacement or the first entry', async t => {
  const { project, commands, capture, shadow } = fixture(t);
  const first = await capture();
  for (let round = 0; round < 2; round++) {
    const next = await shadow.snapshot(project);
    assert.ok('commit' in next);
    assert.notEqual(next, first);
    assert.deepEqual(next,first);
    assert.deepEqual(await shadow.changes(next),[]);
  }
  assert.equal(commands.length,0);
  renameSync(first.gitDir, first.gitDir + '-old');
  const replaced = await capture();
  assert.deepEqual(replaced, first);
  writeFileSync(join(replaced.gitDir,'info','attributes'),'*.txt text\n');
  await capture();
  writeFileSync(join(project,'new.txt'),'file');
  assert.deepEqual(await shadow.changes(first),[{status:'A',path:'new.txt'}]);
  assert.ok(commands.includes('diff'));
});

test('a changed directory or substituted snapshot cannot inherit another turn’s fast result', async t => {
  const { project, commands, capture, shadow } = fixture(t);
  const first = await capture();
  mkdirSync(join(project,'unexpected'));
  await capture();
  const copy = {...first};
  assert.deepEqual(await shadow.changes(copy), []);
  assert.deepEqual(commands,['add','diff']);
});

test('a transient edit between staging and capture prevents certification even after restoring the original', async t => {
  const { project, commands, capture, shadow } = fixture(t, dir => writeFileSync(join(dir,'item'),'other'));
  const path = join(project,'item');
  writeFileSync(path,'start');
  const snapshot = await capture();
  writeFileSync(path,'start');
  assert.deepEqual(await shadow.changes(snapshot),[]);
  assert.deepEqual(commands,['add','diff']);
});

test('the shortcut refuses an unreadable private index even when project bytes still match', async t => {
  const { project, commands, capture, shadow } = fixture(t);
  writeFileSync(join(project,'item'),'unchanged');
  const snapshot = await capture();
  const index = join(snapshot.gitDir,'index');
  renameSync(index, index + '-old');
  assert.deepEqual(await shadow.changes(snapshot),[]);
  assert.deepEqual(commands,['add','diff']);
});

test('same length and timestamp never hide new bytes, including the next private baseline', async t => {
  const { project, commands, capture, shadow } = fixture(t);
  const path = join(project,'same');
  const stamp = new Date('2020-01-01T00:00:00Z');
  writeFileSync(path,'abcd');
  utimesSync(path, stamp, stamp);
  const first = await capture();
  writeFileSync(path,'dbca');
  utimesSync(path, stamp, stamp);
  assert.equal(statSync(path).mtimeMs,stamp.getTime());
  assert.deepEqual(await shadow.changes(first), [{status:'M',path:'same'}]);
  assert.ok(commands.includes('add') && commands.includes('diff'));
  assert.equal((await shadow.original(first,'same'))?.toString(),'abcd');
  writeFileSync(path,'wxyz');
  utimesSync(path, stamp, stamp);
  const next = await capture();
  assert.equal((await shadow.original(next,'same'))?.toString(),'wxyz');
  assert.deepEqual(await shadow.changes(next), []);
});

test('ignored directories, attributes, project excludes, hard links and junctions always take the Git path', async t => {
  for (const kind of ['ignore','attributes','private','implicit','hardlink','junction','git'] as const) {
    await t.test(kind, async sub => {
      const { project, root, capture, commands, shadow } = fixture(sub);
      const path = join(project, 'tracked');
      writeFileSync(path,'a');
      if (kind === 'ignore') writeFileSync(join(project,'.gitignore'),'missing\n');
      if (kind === 'attributes') writeFileSync(join(project,'.gitattributes'),'* text=auto\n');
      if (kind === 'private' || kind === 'implicit') {
        const dir = join(project, kind === 'private' ? 'private' : 'node_modules');
        mkdirSync(dir);
        writeFileSync(join(dir,'hidden'),'not tracked');
      }
      if (kind === 'hardlink') linkSync(path,join(root,'alias'));
      if (kind === 'junction') {
        mkdirSync(join(root,'outside'));
        symlinkSync(join(root,'outside'),join(project,'link'),'junction');
      }
      if (kind === 'git') mkdirSync(join(project,'.git'));
      const snapshot = await capture();
      assert.deepEqual(await shadow.changes(snapshot), [], kind);
      assert.deepEqual(commands,['add','diff'],kind);
    });
  }
});
