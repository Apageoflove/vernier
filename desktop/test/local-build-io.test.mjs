// Exercise the launcher's raw byte boundary with isolated, disposable input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const io = await import('../../scripts/local-build-io.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/local-build-io.mjs')) return {};
  throw error;
});

/** Make an independent tree in the caller's test sandbox. */
function fixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'local-io-'));
}

test('read snapshots require ordinary files and never follow a linked ancestor', () => {
  assert.equal(typeof io.scan, 'function', 'safe snapshot must exist');
  const root = fixture();
  fs.mkdirSync(path.join(root, 'tree'));
  fs.writeFileSync(path.join(root, 'tree', 'a'), 'one');
  assert.deepEqual(io.scan(root), [{ name: 'tree/a', size: 3, hash: createHash('sha256').update('one').digest('hex') }]);
  const outside = fixture();
  fs.symlinkSync(outside, path.join(root, 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => io.scan(root), /link|unsafe/i);
  assert.throws(() => io.makeDirectory(path.join(root, 'junction', 'child')), /link|unsafe/i);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.linkSync(path.join(root, 'tree', 'a'), path.join(outside, 'hard'));
  assert.throws(() => io.digestFile(path.join(root, 'tree', 'a')), /link|unsafe/i);
});

test('copy checks the original digest, refuses traversal and never overwrites a destination', () => {
  assert.equal(typeof io.copyEntry, 'function', 'verified copy must exist');
  const source = fixture();
  const target = fixture();
  fs.writeFileSync(path.join(source, 'a'), 'one');
  const [entry] = io.scan(source);
  io.copyEntry(source, target, entry);
  assert.throws(() => io.copyEntry(source, target, entry), /EEXIST/);
  assert.throws(() => io.copyEntry(source, target, { ...entry, name: '../escape' }), /unsafe/i);
  fs.writeFileSync(path.join(source, 'a'), 'two');
  assert.throws(() => io.copyEntry(source, fixture(), entry), /changed/i);
  assert.equal(fs.readFileSync(path.join(target, 'a'), 'utf8'), 'one');
});

test('ASAR uses two Pickles, byte offsets and integrity over the actual bytes', () => {
  assert.equal(typeof io.packAsar, 'function', 'ASAR writer must exist');
  const data = Buffer.from('你好');
  const file = io.packAsar([['pages/hello.html', data], ['main.js', Buffer.from('main')]]);
  assert.equal(file.readUInt32LE(0), 4);
  const base = 8 + file.readUInt32LE(4);
  assert.equal(base % 4, 0);
  assert.equal(file.readUInt32LE(8), base - 12);
  const { files } = JSON.parse(file.subarray(16, 16 + file.readUInt32LE(12)));
  assert.equal(files.pages.files['hello.html'].integrity.hash, createHash('sha256').update(data).digest('hex'));
  assert.equal(files['main.js'].offset, '6');
  assert.equal(file.subarray(base).toString(), '你好main');
  assert.throws(() => io.packAsar([['../evil', data]]), /unsafe/i);
});

test('hash and copy expose byte progress within a single large file without leaking input bytes', () => {
  const source = fixture();
  const target = fixture();
  const data = Buffer.alloc(2500000, 13);
  fs.writeFileSync(path.join(source, 'large.bin'), data);
  const scan = [], copy = [];
  const [entry] = io.scan(source, undefined, bytes => scan.push(bytes));
  io.copyEntry(source, target, entry, bytes => copy.push(bytes));
  for (const progress of [scan, copy]) {
    assert.ok(progress.length > 1);
    assert.ok(progress.every(bytes => Number.isSafeInteger(bytes) && bytes > 0));
    assert.equal(progress.reduce((total, bytes) => total + bytes, 0), data.length);
  }
  assert.deepEqual(fs.readFileSync(path.join(target, 'large.bin')), data);
});
