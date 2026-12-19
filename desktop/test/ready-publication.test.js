// Exercise the gap between exclusive creation and publication of a launch confirmation.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { confirmLaunch } = require('../backend');

const hashes = { shell: 'a'.repeat(64), backend: 'b'.repeat(64), renderer: 'c'.repeat(64) };

/** Observe both outcomes immediately so an early rejection never escapes during a delayed write. */
function launch(timeoutMs = 1500) {
  const base = process.env.HARNESS_TEST_TMP || require('node:os').tmpdir();
  const root = fs.mkdtempSync(path.join(base, 'ready-publication-'));
  const nonce = '1'.repeat(32), buildId = '2'.repeat(64);
  const receipt = path.join(root, nonce + '.json');
  const spec = { root, buildId, nonce, receipt };
  const result = confirmLaunch(spec, hashes, timeoutMs).then(() => 'accepted', () => 'rejected');
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), { buildId, nonce, ...hashes });
  return { spec, ready: receipt + '.ready', bytes: JSON.stringify({ buildId, nonce }), result };
}

test('an exclusively opened empty ready file stays pending across polls until one flushed write', async () => {
  const { ready, bytes, result } = launch();
  const fd = fs.openSync(ready, 'wx', 0o600);
  try {
    await delay(160);
    assert.equal(fs.fstatSync(fd).size, 0);
    assert.equal(await Promise.race([result, Promise.resolve('pending')]), 'pending');
    const buffer = Buffer.from(bytes);
    assert.equal(fs.writeSync(fd, buffer), buffer.length);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(await result, 'accepted');
});

test('a permanently empty ready file waits for the bounded timeout and fails closed', { timeout: 2000 }, async () => {
  const { ready, result } = launch(300);
  fs.closeSync(fs.openSync(ready, 'wx', 0o600));
  await delay(130);
  assert.equal(await Promise.race([result, Promise.resolve('pending')]), 'pending');
  assert.equal(await result, 'rejected');
});

for (const [name, content] of [
  ['wrong nonce', ({ buildId }) => JSON.stringify({ buildId, nonce: '3'.repeat(32) })],
  ['malformed JSON', (_, bytes) => bytes.slice(0, -1)],
  ['unexpected field', ({ buildId, nonce }) => JSON.stringify({ buildId, nonce, extra: true })],
  // A last-key-wins parser would silently accept the second, correct nonce.
  ['duplicate nonce', (_, bytes) => '{"nonce":"' + '4'.repeat(32) + '",' + bytes.slice(1)],
]) {
  test('ready publication rejects ' + name, async () => {
    const { spec, ready, bytes, result } = launch();
    fs.writeFileSync(ready, content(spec, bytes), { flag: 'wx', flush: true });
    assert.equal(await result, 'rejected');
  });
}

test('a directory cannot serve as a ready file', async () => {
  const { ready, result } = launch();
  fs.mkdirSync(ready);
  assert.equal(await result, 'rejected');
});

test('a confirmation published after the deadline but before the next poll is too late', async t => {
  // Advance a controlled clock so a slow machine cannot move the write into another poll.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { ready, bytes, result } = launch(30);
  t.mock.timers.tick(31);
  fs.writeFileSync(ready, bytes, { flag: 'wx', flush: true });
  t.mock.timers.tick(50);
  assert.equal(await result, 'rejected');
});

test('a late confirmation cannot be replayed after its launch expires', async () => {
  const { spec, ready, bytes, result } = launch(120);
  assert.equal(await result, 'rejected');
  fs.writeFileSync(ready, bytes, { flag: 'wx', flush: true });
  await assert.rejects(confirmLaunch(spec, hashes, 500));
});

test('a valid confirmation cannot authorize a receipt changed during polling', async () => {
  const { spec, ready, bytes, result } = launch();
  await delay(75);
  const { buildId, nonce, receipt } = spec;
  fs.writeFileSync(receipt, JSON.stringify({ buildId, nonce, ...hashes, backend: 'd'.repeat(64) }), { flush: true });
  fs.writeFileSync(ready, bytes, { flag: 'wx', flush: true });
  assert.equal(await result, 'rejected');
});
