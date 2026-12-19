// Durable host receipts stay outside MCP roots and survive incomplete revisions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ScultaStore } from '../../src/plugins/sculta-store.ts';

test('host rejects unbound or ambiguous scene identifiers', () => {
  for (const sceneId of ['', '../other', 'x/y', 'z:foo']) {
    assert.throws(() => new ScultaStore({ root:'', projectId:'local', sceneId, unit:'mm' }), /invalid_scene/);
  }
});

if (process.env.TRUTINA_SCULTA_TEST_PACKAGE) test('empty scene reset is durable, exclusive and checksum protected', () => {
  const opts = {root:mkdtempSync(join(tmpdir(), 'sculta-ledger-')), projectId:'test', sceneId:'a', unit:'mm' as const};
  const store = new ScultaStore(opts);
  assert.equal(store.latest(), 0);
  const first = store.commit(0, 'job1', 'reset', [], 128);
  assert.equal(first.revision, 1);
  mkdirSync(join(store.scene, 'staging-orphan'));
  const next = new ScultaStore(opts);
  assert.equal(next.latest(), 1);
  assert.equal(next.read(1).jobId, 'job1');
  assert.equal(new ScultaStore({...opts,projectId:'test2'}).latest(), 0);
  assert.throws(() => next.commit(0, 'other', 'reset', [], 128), /stale_revision/);
  assert.throws(() => next.read(2), /unknown_revision/);
  assert.throws(() => new ScultaStore({...opts,unit:'m'}).read(1), /unit_mismatch/);
  writeFileSync(first.manifest.path, '{}');
  assert.throws(() => next.read(1), /damaged_revision/);
});
