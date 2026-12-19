/** Read-only publication metadata for an already sealed local snapshot. No selector writes. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha } from './local-build-io.mjs';

const digest = /^[a-f0-9]{64}$/;
const parse = bytes => JSON.parse(bytes.toString('utf8'));

/** Report the installed pair, not just the current checkout or the dependency recipe. */
export function describeRelease(buildId, manifestHash, manifestBytes, shell, backend, lockBytes) {
  assert.match(buildId, digest);
  assert.match(manifestHash, digest);
  assert.equal(sha(manifestBytes), manifestHash, 'manifest changed');
  const manifest = parse(manifestBytes);
  assert.equal(manifest.buildId, buildId, 'wrong generation');
  assert.match(manifest.trustId, digest);
  const member = (name, bytes) => {
    const entries = manifest.files.filter(file => file.name === name);
    assert.equal(entries.length, 1, name);
    assert.equal(entries[0].size, bytes.length, name);
    assert.equal(entries[0].hash, sha(bytes), name);
  };
  member('resources/app.asar', shell);
  member('resources/backend/harness/package.json', backend);
  // The canonical local builder writes Chromium pickles. Never execute a packaged module.
  const header = parse(shell.subarray(16, 16 + shell.readUInt32LE(12)));
  const entry = header.files['package.json'];
  const start = 8 + shell.readUInt32LE(4) + Number(entry.offset);
  assert.ok(Number.isSafeInteger(start) && start >= 16 && entry.size > 0 && start + entry.size <= shell.length);
  const source = shell.subarray(start, start + entry.size);
  assert.equal(sha(source), entry.integrity.hash);
  const desktop = parse(source), app = parse(backend), lock = parse(lockBytes);
  const version = app.version;
  assert.equal(app.name, 'trutina');
  assert.equal(desktop.name, 'trutina-desktop');
  assert.equal(desktop.productName, 'Trutina');
  assert.match(version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/);
  assert.equal(desktop.version, version, 'desktop version mismatch');
  for (const root of [lock, lock.packages['']]) {
    assert.equal(root.name, desktop.name);
    assert.equal(root.version, version, 'recipe version mismatch');
  }
  assert.deepEqual(lock.packages[''].devDependencies, desktop.devDependencies);
  return {product:desktop.productName, version, displayVersion:version+'+'+buildId.slice(0,12),
    buildId, manifestHash, trustId:manifest.trustId, recipeLockHash:sha(lockBytes),
    desktopHash:sha(source), backendHash:sha(backend)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [root,id,seal] = process.argv.slice(2);
  assert.equal(process.argv.length, 5, 'expected store, pinned build ID and manifest hash');
  assert.match(id,digest);
  const resource = join(root, 'generations', id, 'resources');
  const result = describeRelease(id,seal,readFileSync(join(root,'manifests',id+'.json')),
    readFileSync(join(resource,'app.asar')),readFileSync(join(resource,'backend','harness','package.json')),
    readFileSync(new URL('../desktop/package-lock.json',import.meta.url)));
  console.log(JSON.stringify(result));
}
