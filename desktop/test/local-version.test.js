'use strict';

const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');

const run = promisify(execFile);
const command = require.resolve('../local-version');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'local-version-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function release(releaseId, byte, size) {
    const directory = path.join(root, 'releases', releaseId);
    const artifact = 'synthetic.pkg';
    const artifactFile = path.join(directory, artifact);
    const receiptFile = path.join(directory, 'receipt.json');
    const packageBytes = Buffer.alloc(size, byte);
    const artifactSha256 = sha256(packageBytes);
    const receipt = JSON.stringify({ schemaVersion: 1, releaseId, platform: process.platform, arch: process.arch, artifact, sha256: artifactSha256 });
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(artifactFile, packageBytes);
    fs.writeFileSync(receiptFile, receipt);
    return { pin: { releaseId, receiptSha256: sha256(receipt), artifact, artifactSha256 }, artifactFile, receiptFile, packageBytes, receipt };
  }
  return { root, a: release('a', 0x61, 128), b: release('b', 0x62, 512 * 1024 + 1) };
}

function cli(root, ...args) {
  return spawnSync(process.execPath, [command, root, ...args], { encoding: 'utf8' });
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout);
}

function reject(result, error) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, error);
  assert.equal(result.stdout, '');
}

function switchTo(root, revision, { pin }) {
  return cli(root, 'switch', String(revision), pin.releaseId, pin.receiptSha256);
}

test('pins A and B, rolls back deterministically, and rejects a replayed rollback', (t) => {
  const { root, a, b } = fixture(t);
  const empty = { revision: 0, current: null, previous: null };
  assert.deepEqual(ok(cli(root, 'status')), empty);
  assert.deepEqual(fs.readdirSync(root), ['releases']);
  reject(cli(root, 'rollback', '0'), /No previous/);
  const aOnly = { revision: 1, current: a.pin, previous: null };
  assert.deepEqual(ok(switchTo(root, 0, a)), aOnly);
  assert.deepEqual(ok(switchTo(root, 1, a)), aOnly);
  const bOverA = { revision: 2, current: b.pin, previous: a.pin };
  assert.deepEqual(ok(switchTo(root, 1, b)), bOverA);
  const rolledBack = { revision: 3, current: a.pin, previous: b.pin };
  assert.deepEqual(ok(cli(root, 'rollback', '2')), rolledBack);
  reject(cli(root, 'rollback', '2'), /Stale selector revision/);
  assert.deepEqual(ok(cli(root, 'status')), rolledBack);
});

test('refuses changed receipts and altered package bytes before switch or rollback', (t) => {
  const { root, a, b } = fixture(t);
  const original = ok(switchTo(root, 0, a));
  fs.writeFileSync(b.receiptFile, b.receipt + '\n');
  reject(switchTo(root, 1, b), /Stale receipt or receipt SHA-256 mismatch/);
  fs.writeFileSync(b.receiptFile, b.receipt);
  fs.writeFileSync(b.artifactFile, Buffer.alloc(b.packageBytes.length));
  reject(switchTo(root, 1, b), /Artifact SHA-256 mismatch/);
  assert.deepEqual(ok(cli(root, 'status')), original);
  fs.writeFileSync(b.artifactFile, b.packageBytes);
  const updated = ok(switchTo(root, 1, b));
  fs.writeFileSync(a.receiptFile, a.receipt + '\n');
  reject(cli(root, 'rollback', '2'), /Stale receipt or receipt SHA-256 mismatch/);
  reject(cli(root, 'switch', '2', 'a', sha256(a.receipt + '\n')), /Conflicting receipt pin/);
  fs.writeFileSync(a.receiptFile, a.receipt);
  fs.writeFileSync(a.artifactFile, Buffer.alloc(a.packageBytes.length));
  reject(cli(root, 'rollback', '2'), /Artifact SHA-256 mismatch/);
  assert.deepEqual(ok(cli(root, 'status')), updated);
  fs.writeFileSync(a.artifactFile, a.packageBytes);
  assert.deepEqual(ok(cli(root, 'rollback', '2')), { revision: 3, current: a.pin, previous: b.pin });
});

test('rejects an incompatible receipt and path traversal even with their matching digest', (t) => {
  const { root, a, b } = fixture(t);
  const original = ok(switchTo(root, 0, a));
  for (const fields of [{ arch: 'other-arch' }, { artifact: '../a/synthetic.pkg' }, { artifact: 'synthetic.pkg\n' }, { releaseId: 'a' }]) {
    const modified = JSON.stringify({ ...JSON.parse(b.receipt), ...fields });
    fs.writeFileSync(b.receiptFile, modified);
    reject(cli(root, 'switch', '1', 'b', sha256(modified)), /Invalid or incompatible receipt/);
  }
  reject(cli(root, 'switch', '1', '../b', b.pin.receiptSha256), /Invalid release ID/);
  assert.deepEqual(ok(cli(root, 'status')), original);
});

test('process exit after writing but before committing leaves A pinned and B can be retried', (t) => {
  const { root, a, b } = fixture(t);
  const original = ok(switchTo(root, 0, a));
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'COMMIT') {
        const { state } = this.prepare('SELECT state FROM selection WHERE id = 1').get();
        if (JSON.parse(state).current.releaseId !== 'b') process.exit(73);
        process.exit(72);
      }
      return exec.call(this, sql);
    };
    const [command, root, receiptSha256] = process.argv.slice(1);
    require(command).localVersion(root, 'switch', { expectedRevision: 1, releaseId: 'b', receiptSha256 });
  `;
  const interrupted = spawnSync(process.execPath, ['-e', script, command, root, b.pin.receiptSha256], { encoding: 'utf8' });
  assert.equal(interrupted.status, 72, interrupted.stderr || interrupted.error?.message);
  assert.deepEqual(ok(cli(root, 'status')), original);
  assert.deepEqual(ok(switchTo(root, 1, b)), { revision: 2, current: b.pin, previous: a.pin });
});

test('two switch processes with one expected revision yield a single commit', async (t) => {
  const { root, a, b } = fixture(t);
  ok(switchTo(root, 0, a));
  const args = [command, root, 'switch', '1', 'b', b.pin.receiptSha256];
  const results = await Promise.allSettled([run(process.execPath, args), run(process.execPath, args)]);
  const successes = results.filter((result) => result.status === 'fulfilled');
  const failures = results.filter((result) => result.status === 'rejected');
  const next = { revision: 2, current: b.pin, previous: a.pin };
  assert.equal(successes.length, 1);
  assert.deepEqual(JSON.parse(successes[0].value.stdout), next);
  assert.equal(failures.length, 1);
  assert.match(failures[0].reason.stderr, /Stale selector revision/);
  assert.deepEqual(ok(cli(root, 'status')), next);
});


test('update offer rejects an unbootable release and recovery preserves selector revisions', (t) => {
  const { root, a, b } = fixture(t);
  const { desktopUpdateOffer, localVersion, selectDesktopUpdate } = require(command);
  const offerFile = path.join(root, 'desktop-update.json');
  assert.equal(desktopUpdateOffer(root), null);
  const { releaseId, receiptSha256 } = a.pin;
  fs.writeFileSync(offerFile, JSON.stringify({ schemaVersion: 1, releaseId, receiptSha256 }));
  const offer = desktopUpdateOffer(root);
  assert.deepEqual(offer, { releaseId, receiptSha256, expectedRevision: 0 });
  assert.throws(() => selectDesktopUpdate(root, offer), /not a runnable portable/);
  assert.deepEqual(localVersion(root, 'status'), { revision: 0, current: null, previous: null });
  ok(switchTo(root, 0, a));
  assert.equal(desktopUpdateOffer(root), null);
  assert.deepEqual(localVersion(root, 'recover', { expectedRevision: 1 }), { revision: 2, current: null, previous: null });
  assert.deepEqual(localVersion(root, 'status'), { revision: 2, current: null, previous: null });
  reject(switchTo(root, 0, b), /Stale selector revision/);
  ok(switchTo(root, 2, a));
  ok(switchTo(root, 3, b));
  assert.deepEqual(localVersion(root, 'recover', { expectedRevision: 4 }), { revision: 5, current: a.pin, previous: null });
});
