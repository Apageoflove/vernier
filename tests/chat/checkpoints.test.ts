import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createCheckpoints } from '../../src/chat/checkpoints.ts';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-chat-checkpoints-` + process.pid;
const runtime = join(root, 'runtime');
const project = join(root, 'project');
mkdirSync(project, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

test('record, finalize and undo restore originals and delete created files', () => {
  const cp = createCheckpoints(runtime);
  const a = join(project, 'a.txt');
  const b = join(project, 'sub', 'b.txt');
  writeFileSync(a, 'one\ntwo\nthree\n');
  const turn = cp.forTurn('conv1', 'turn1');
  turn.record(a);
  writeFileSync(a, 'one\nTWO\nthree\n');
  const change = turn.finalize(a)!;
  assert.equal(change.created, false);
  assert.match(change.patch ?? '', /-two/);
  assert.match(change.patch ?? '', /\+TWO/);
  turn.record(a);
  writeFileSync(a, 'one\nTWO\nthree\nfour\n');
  const merged = turn.finalize(a)!;
  assert.match(merged.patch ?? '', /\+four/);
  assert.match(merged.patch ?? '', /-two/);
  turn.record(b);
  mkdirSync(join(project, 'sub'), { recursive: true });
  writeFileSync(b, 'new');
  assert.equal(turn.finalize(b)!.created, true);
  assert.equal(turn.paths().length, 2);
  const manifest = JSON.parse(readFileSync(join(runtime, 'chat', 'checkpoints', 'conv1', 'turn1', 'manifest.json'), 'utf8'));
  assert.equal(manifest.files.length, 2);
  assert.equal(manifest.files[1].existed, false);

  const result = cp.undo('conv1', ['turn1']);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.restored.length, 2);
  assert.equal(readFileSync(a, 'utf8'), 'one\ntwo\nthree\n');
  assert.equal(existsSync(b), false);
  assert.deepEqual(cp.undo('conv1', ['turn1']), { restored: [], conflicts: [], turns: { turn1: { restored: [], conflicts: [] } } });
});

test('undo skips files changed after the turn and keeps created files that were edited later', () => {
  const cp = createCheckpoints(runtime);
  const a = join(project, 'c.txt');
  const created = join(project, 'created.txt');
  writeFileSync(a, 'base');
  const t = cp.forTurn('conv2', 'turn1');
  t.record(a); writeFileSync(a, 'by engine'); t.finalize(a);
  t.record(created); writeFileSync(created, 'engine made'); t.finalize(created);
  writeFileSync(a, 'by user');
  writeFileSync(created, 'user edited');
  const result = cp.undo('conv2', ['turn1']);
  assert.deepEqual(result.restored, []);
  assert.equal(result.conflicts.length, 2);
  assert.equal(readFileSync(a, 'utf8'), 'by user');
  assert.equal(readFileSync(created, 'utf8'), 'user edited');
});

test('multi-turn undo walks newest first', () => {
  const cp = createCheckpoints(runtime);
  const a = join(project, 'd.txt');
  writeFileSync(a, 'v0');
  const t1 = cp.forTurn('conv3', 't1'); t1.record(a); writeFileSync(a, 'v1'); t1.finalize(a);
  const t2 = cp.forTurn('conv3', 't2'); t2.record(a); writeFileSync(a, 'v2'); t2.finalize(a);
  const result = cp.undo('conv3', ['t2', 't1']);
  assert.deepEqual(result.conflicts, []);
  assert.equal(readFileSync(a, 'utf8'), 'v0');
  assert.deepEqual(result.turns.t2!.restored, result.turns.t1!.restored);
  cp.remove('conv3');
  assert.equal(existsSync(join(runtime, 'chat', 'checkpoints', 'conv3')), false);
  assert.throws(() => cp.forTurn('../x', 't'));
});
