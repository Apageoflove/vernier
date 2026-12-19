import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {createCheckpoints} from '../../src/chat/checkpoints.ts';
import {tmpRoot} from '../helpers/platform.ts';

for (const variant of ['flipped', 'stable', 'empty']) test(`undo scope: ${variant}`, t => {
  const root = fs.mkdtempSync(join(tmpRoot, 'checkpoint-scope-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const project = join(root, 'project'), runtime = join(root, 'runtime');
  fs.mkdirSync(join(project, 'textures'), {recursive: true});
  const protectedFile = join(project, 'textures', 'texture.bin');
  const ignore = join(project, '.gitignore');
  const original = Buffer.from([0, 1, 252, 253, 254, 255]);
  const hash = () => createHash('sha256').update(fs.readFileSync(protectedFile)).digest('hex');
  fs.writeFileSync(protectedFile, original);
  fs.writeFileSync(ignore, 'textures/\n');
  const digest = hash();
  const preserved = () => { assert.ok(fs.existsSync(protectedFile)); assert.equal(hash(), digest); };
  const cp = createCheckpoints(runtime), turn = cp.forTurn('conversation', 'A');
  const files = ['first', 'second'].map(name => join(project, name));
  const manifestDir = join(runtime, 'chat', 'checkpoints', 'conversation', 'A');
  if (variant === 'empty') {
    fs.mkdirSync(manifestDir, {recursive: true});
    fs.writeFileSync(join(manifestDir, 'manifest.json'), '{"files":[]}');
  } else for (const path of files) {
    fs.writeFileSync(path, 'before'); turn.record(path); fs.writeFileSync(path, 'after'); turn.finalize(path);
  }
  if (variant === 'flipped') fs.writeFileSync(ignore, '');
  // Negative control: a cleanup using current ignore rules (or a recursive root walk).
  if (variant !== 'flipped' || !fs.readFileSync(ignore, 'utf8').includes('textures/')) fs.unlinkSync(protectedFile);
  assert.throws(preserved, assert.AssertionError); fs.writeFileSync(protectedFile, original);
  if (variant === 'flipped') {
    const snapshot = join(manifestDir, '1.orig');
    fs.renameSync(snapshot, snapshot + '.held');
    assert.throws(() => cp.undo('conversation', ['A']));
    preserved();
    assert.deepEqual(files.map(p => fs.readFileSync(p, 'utf8')), ['after', 'after'], 'failed restore must roll back applied entries');
    fs.renameSync(snapshot + '.held', snapshot);
  }
  const restored = createCheckpoints(runtime).undo('conversation', ['A']);
  assert.deepEqual(restored.restored, variant === 'empty' ? [] : files);
  preserved();
  assert.deepEqual(createCheckpoints(runtime).undo('conversation', ['A']).restored, []);
  preserved(); t.diagnostic(`sentinel sha256 ${digest}`);
});
