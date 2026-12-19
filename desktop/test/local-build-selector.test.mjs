// Crash, corruption and mutual exclusion checks against a real isolated SQLite database.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const selector = await import('../../scripts/local-build-selector.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/local-build-selector.mjs')) return {};
  throw error;
});

/** Each test owns an independent selector, lock and recovery pair. */
function fixture() {
  assert.equal(typeof selector.withLock, 'function', 'selector must serialize launches');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'local-selector-'));
}
const a = { buildId: 'a'.repeat(64), nonce: '1'.repeat(32) };
const b = { buildId: 'b'.repeat(64), nonce: '2'.repeat(32) };
const database = 'local-build-selector.sqlite';

test('pending and current are different transactions and stale revisions are rejected', async () => {
  const root = fixture();
  await selector.withLock(root, async () => {
    const initial = selector.status(root);
    assert.deepEqual(initial, { revision: 0, current: null, previous: null, pending: null });
    const staged = selector.save(root, initial, { ...initial, pending: a });
    assert.equal(staged.revision, 1);
    assert.equal(staged.current, null);
    assert.deepEqual(selector.status(root).pending, a);
    assert.throws(() => selector.save(root, initial, { ...initial, pending: b }), /stale/i);
    await assert.rejects(selector.withLock(root, () => assert.fail('lock bypassed')), /locked|busy/i);
  });
  await selector.withLock(root, () => {
    assert.deepEqual(selector.status(root).pending, a);
    assert.equal(selector.status(root).current, null);
  });
});

test('missing database requires explicit repair from two matching records; repair never promotes pending', async () => {
  const root = fixture();
  await selector.withLock(root, () => {
    const first = selector.status(root);
    const staged = selector.save(root, first, { ...first, pending: a });
    const db = path.join(root, database);
    fs.renameSync(db, db + '.isolated');
    assert.throws(() => selector.status(root), /missing/i);
    assert.deepEqual(selector.repair(root), staged);
    assert.deepEqual(selector.status(root), staged);
    assert.throws(() => selector.repair(root), /exists/i);
  });
});

test('partial, conflicting, or corrupted recovery evidence stops selection, as does database damage', async () => {
  const root = fixture();
  await selector.withLock(root, () => {
    const first = selector.status(root);
    const staged = selector.save(root, first, { ...first, pending: a });
    selector.save(root, staged, { ...staged, pending: null });
    const dir = path.join(root, 'recovery');
    const copy = path.join(dir, '2.b.json');
    const valid = fs.readFileSync(copy);
    fs.renameSync(copy, copy + '.isolated');
    assert.throws(() => selector.status(root), /recovery/i);
    fs.copyFileSync(path.join(dir, '1.a.json'), copy);
    assert.throws(() => selector.status(root), /recovery/i);
    fs.writeFileSync(copy, 'bad');
    assert.throws(() => selector.status(root), /recovery/i);
    fs.writeFileSync(copy, valid);
    const db = new DatabaseSync(path.join(root, database));
    db.exec("UPDATE selection SET state = '{}' WHERE id = 1");
    db.close();
    assert.throws(() => selector.status(root), /selector|recovery/i);
    fs.writeFileSync(path.join(root, database), 'not a database');
    assert.throws(() => selector.status(root), /database|selector/i);
  });
});
