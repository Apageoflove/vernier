/** Exercise batch preflight against real workspace files and historical manifests. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCheckpoints } from '../../src/chat/checkpoints.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Capture one tool write followed by a shell write with no rendered change card. */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpRoot, 'rewind-checkpoints-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  const tool = join(project, 'tool.txt'), shell = join(project, 'shell.txt');
  const checkpoints = createCheckpoints(runtime), turn = checkpoints.forTurn('conv', 'turn');
  writeFileSync(tool, 'base'); turn.record(tool); writeFileSync(tool, 'tool output'); turn.finalize(tool);
  turn.recordOriginal(shell, null); writeFileSync(shell, 'shell output'); turn.finalize(shell);
  return { checkpoints, project, runtime, tool, shell, turn };
}

test('one later human edit aborts the whole batch before changing a different file', t => {
  const { checkpoints, tool, shell } = setup(t);
  writeFileSync(shell, 'human edit');
  const result = checkpoints.undo('conv', ['turn']);
  assert.deepEqual(result.conflicts, [shell]);
  assert.deepEqual(result.restored, []);
  assert.equal(readFileSync(tool, 'utf8'), 'tool output');
  assert.equal(readFileSync(shell, 'utf8'), 'human edit');
});

test('preview verifies original bytes, distinguishes a shell capture and explains incomplete entries', t => {
  const { checkpoints, project, runtime, tool, shell, turn } = setup(t);
  const incomplete = join(project, 'unfinished');
  turn.record(incomplete);
  const dir = join(runtime, 'chat', 'checkpoints', 'conv', 'turn');
  const file = join(dir, 'manifest.json'), oldManifest = JSON.parse(readFileSync(file, 'utf8'));
  delete oldManifest.files[0].removed;
  writeFileSync(file, JSON.stringify(oldManifest));
  const preview = () => checkpoints.plan('conv', [{ id: 'turn' }], () => project);
  assert.deepEqual(preview().files.map(entry => [entry.path, entry.via]), [[tool, 'tool'], [shell, 'shell']]);
  assert.ok(preview().omissions.some(entry => entry.path === incomplete && entry.reason.includes('收尾')));
  writeFileSync(join(dir, '0.orig'), 'damaged snapshot');
  const damaged = preview();
  assert.deepEqual(damaged.files.map(entry => entry.path), [shell]);
  assert.ok(damaged.omissions.some(entry => entry.path === tool && entry.blocking && entry.reason.includes('校验')));
  assert.throws(() => checkpoints.undo('conv', ['turn']), /校验/);
  assert.equal(readFileSync(shell, 'utf8'), 'shell output');
});

test('a human edit between two captured turns is a discontinuity even with a matching latest endpoint', t => {
  const { checkpoints, project, tool } = setup(t);
  writeFileSync(tool, 'intervening human edit');
  const next = checkpoints.forTurn('conv', 'later');
  next.record(tool); writeFileSync(tool, 'latest tool output'); next.finalize(tool);
  const plan = checkpoints.plan('conv', [{ id: 'later' }, { id: 'turn' }], () => project);
  assert.deepEqual(plan.conflicts, [tool]);
  assert.deepEqual(checkpoints.undo('conv', ['later', 'turn']).restored, []);
  assert.equal(readFileSync(tool, 'utf8'), 'latest tool output');
});

test('one unreadable manifest row does not hide independently verified files in the preview', t => {
  const { checkpoints, runtime, project, tool, shell } = setup(t);
  const file = join(runtime, 'chat', 'checkpoints', 'conv', 'turn', 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.files.push({ path: 123 });
  writeFileSync(file, JSON.stringify(manifest));
  const preview = checkpoints.plan('conv', [{ id: 'turn' }], () => project);
  assert.deepEqual(preview.files.map(entry => entry.path), [tool, shell]);
  assert.ok(preview.omissions.some(entry => entry.blocking && entry.reason.includes('路径')));
  assert.deepEqual(preview.changes, []);
});

test('one manually reset file cannot count as an idempotent retry for a partially matching selection', t => {
  const { checkpoints, tool, shell } = setup(t);
  writeFileSync(tool, 'base');
  assert.deepEqual(checkpoints.undo('conv', ['turn']).conflicts, [tool]);
  assert.equal(readFileSync(shell, 'utf8'), 'shell output');
});

test('an error on the second file cannot roll a new human edit on the first file back over it', t => {
  const { checkpoints, tool, shell } = setup(t);
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
    if (path !== shell) return unlink(path);
    writeFileSync(tool, 'my newer edit');
    throw new Error('second file fault');
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => checkpoints.undo('conv', ['turn']));
    assert.equal(readFileSync(tool, 'utf8'), 'my newer edit');
    assert.equal(readFileSync(shell, 'utf8'), 'shell output');
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
});
