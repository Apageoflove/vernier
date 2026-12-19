/** Exercise the real offline critic against a disposable SQLite database, never a conversation archive. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { compileCase, proposePolicy } from '../../src/chat/training-replay.ts';

const writer = { expected: 2, present: 1, validated: false, pending: false, permission: 'unknown', stop: 'done',
  allWritersCovered: false, prompt: 'do-not-persist', path: 'C:/personal-files' } as const;
const length = { ...writer, stop: 'length' } as const;
const batch = [writer, length, { ...writer, present: 0 }, writer, length];
const key = randomBytes(32);

/** Each test owns a new connection under the isolated E-drive fixture root. */
function temporaryDb(t: TestContext) {
  assert.match(tmpRoot, /^e:[\\/]/iu);
  const path = join(mkdtempSync(join(tmpRoot, 'training-ledger-')), 'test.sqlite');
  const db = new DatabaseSync(path);
  t.after(() => { if (db.isOpen) db.close(); });
  return db;
}

test('a packaged backend with no scripts tree can record a verified training proposal', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (/(^|[\\/])scripts[\\/]/iu.test(specifier)) throw Error('scripts are absent from the package');
      return nextResolve(specifier, context);
    },
  });
  try {
    const { createTrainingLedger } = await import('../../src/chat/training-ledger.ts');
    const ledger = createTrainingLedger(temporaryDb(t), { projectId: 'package', key });
    const receipt = await ledger.train([writer], { version: 'shipped', expiresAt: Date.now() + 60_000 });
    assert.equal(receipt.inserted, 1);
    assert.equal(ledger.list()[0]?.status, 'proposal-only');
  } finally { hooks.deregister(); }
});

test('verified MXC results are bound to one project and revision, with replay protection across reopen and withdrawal', async t => {
  const { createTrainingLedger } = await import('../../src/chat/training-ledger.ts');
  const db = temporaryDb(t);
  let time = Date.now();
  const options = { projectId: 'project-a', key, now: () => time };
  const ledger = createTrainingLedger(db, options);
  const meta = { version: 'build-17', expiresAt: time + 60_000 };
  const first = await ledger.train(batch, meta);
  assert.equal(first.receivedCases, 5);
  assert.equal(first.inserted, 2);
  assert.equal(first.uniqueCases, 3);
  const rows = ledger.list();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.candidate.sources.length), [2, 1]);
  for (const row of rows) {
    assert.equal(row.projectId, options.projectId);
    assert.equal(row.version, meta.version);
    assert.equal(row.expiresAt, meta.expiresAt);
    assert.equal(row.status, 'proposal-only');
    assert.equal(row.candidate.diff.length, 1);
    assert.equal(row.candidate.rollback[0]?.after, false);
    assert.equal(row.rollbackPoint.version, meta.version);
    assert.equal(row.trial.regressions, 0);
    assert.ok(row.trial.counterexamples.every(c => c.passed));
    assert.ok(row.trial.guarded > 0);
    assert.equal(row.canApproveShadow, false);
    assert.equal(row.canActivate, false);
    assert.equal(row.trial.canPromote, false);
    assert.deepEqual(row.bill, { requests: 0, tokens: 0, costUSD: 0 });
    assert.match(row.evaluator, /^[a-f0-9]{64}$/);
    assert.deepEqual(row.sandbox, { canSpawn: false, canWrite: false, canReadProfile: false });
    assert.equal(row.receivedCases, 5);
    assert.equal(row.samples.length, 3);
  }
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM training_events').all()), /do-not-persist|personal-files/);
  const other = createTrainingLedger(db, { ...options, projectId: 'project-b' });
  assert.deepEqual(other.list(), []);
  assert.equal(other.revoke(rows[0]!.id), false);
  assert.equal(ledger.revoke(rows[0]!.id), true);
  assert.equal(ledger.revoke(rows[0]!.id), false);
  const file = db.location()!;
  db.close();
  const second = new DatabaseSync(file);
  t.after(() => second.close());
  const reopened = createTrainingLedger(second, options);
  const repeated = await reopened.train(batch.toReversed(), { ...meta, expiresAt: time + 80_000 });
  assert.equal(repeated.inserted, 0);
  assert.deepEqual(reopened.list().map(row => row.status), ['revoked', 'proposal-only']);
  assert.equal(reopened.list()[1]!.expiresAt, meta.expiresAt);
  time = meta.expiresAt;
  assert.deepEqual(reopened.list().map(row => row.status), ['revoked', 'expired']);
  assert.equal((await reopened.train(batch, { version: 'other', expiresAt: time + 60_000 })).inserted, 0);
  assert.equal(reopened.list().length, 2);
});

test('unverified batches, stale registrations, tampering and cross-project copies are never usable', async t => {
  const { createTrainingLedger } = await import('../../src/chat/training-ledger.ts');
  const db = temporaryDb(t);
  const options = { projectId: 'a', key };
  const ledger = createTrainingLedger(db, options);
  const meta = { version: 'v1', expiresAt: Date.now() + 300_000 };
  await assert.rejects(() => ledger.train([proposePolicy(batch.map(compileCase))] as never, meta));
  await assert.rejects(() => ledger.train(batch, { version: 'v1', expiresAt: 1 }));
  await assert.rejects(() => ledger.train(batch, { ...meta, approval: 'active' } as never));
  assert.deepEqual(ledger.list(), []);
  await ledger.train([writer], meta);
  const id = ledger.list()[0]!.id;
  assert.throws(() => createTrainingLedger(db, { ...options, key: randomBytes(32) }).list(), /完整性/);
  db.exec("UPDATE training_events SET project='b' WHERE project='a'");
  assert.throws(() => createTrainingLedger(db, { projectId: 'b', key }).list(), /完整性/);
  assert.throws(() => ledger.list(), /完整性/);
  db.exec("UPDATE training_events SET project='a', body=replace(body,'proposal-only','active')");
  assert.throws(() => ledger.list(), /完整性/);
  assert.throws(() => ledger.revoke(id), /完整性/);
  await assert.rejects(() => ledger.train(batch, meta), /完整性/);
});

test('concurrent duplicates with safety controls cannot resurrect a withdrawn proposal by replaying its earlier signature', async t => {
  const { createTrainingLedger } = await import('../../src/chat/training-ledger.ts');
  const db = temporaryDb(t);
  const ledger = createTrainingLedger(db, { projectId: 'concurrent', key });
  const meta = { version: 'v2', expiresAt: Date.now() + 60_000 };
  const cases = [writer, { ...writer, permission: 'denied' as const }];
  const results = await Promise.all([ledger.train(cases, meta), ledger.train(cases, meta)]);
  assert.deepEqual(results.map(r => r.inserted).sort(), [0, 1]);
  assert.equal((await ledger.train(cases, meta)).inserted, 0);
  assert.equal(ledger.list().length, 1);
  assert.equal(ledger.list()[0]!.trial.outcomes.length, 2);
  assert.equal(ledger.revoke(ledger.list()[0]!.id), true);
  // Simulate truncation of the test database and using the previous event MAC as a forged head.
  db.exec('DELETE FROM training_events WHERE seq=2');
  db.exec('UPDATE training_heads SET seq=1, signature=(SELECT signature FROM training_events WHERE seq=1)');
  assert.throws(() => ledger.list(), /完整性/);
});

test('failure of the actual isolated runner never inserts a proposal or permits an offline substitute', async t => {
  const { createTrainingLedger } = await import('../../src/chat/training-ledger.ts');
  const ledger = createTrainingLedger(temporaryDb(t), { projectId: 'isolated', key });
  const executor = process.env.HARNESS_WINDOWS_MXC_EXE!;
  try {
    process.env.HARNESS_WINDOWS_MXC_EXE = join(tmpRoot, 'unavailable-executor.exe');
    await assert.rejects(() => ledger.train(batch, { version: 'v1', expiresAt: Date.now() + 60_000 }));
    assert.deepEqual(ledger.list(), []);
  } finally { process.env.HARNESS_WINDOWS_MXC_EXE = executor; }
});
