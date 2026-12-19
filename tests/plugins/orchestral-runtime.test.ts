// Check the independently installed Orchestral runtime without any provider SDK or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const bundle = process.env.ORCHESTRAL_TEST_BUNDLE ?? 'E:/agent/codex/tmp/trutina-media/inline-0.6.0.mjs';
const pinned = '91399a9f26c4a565076dbb644e58789e3edc6f2297e3540a924ec2e04a5edd1c';

test('offline install pins the actual runtime, pattern and router as one self-contained bundle', async () => {
  assert.ok(existsSync(bundle), 'run scripts/orchestral-prepare.mjs into the private offline test root');
  const manifest = JSON.parse(readFileSync(bundle + '.json', 'utf8'));
  assert.equal(manifest.sha256, pinned);
  assert.equal(manifest.sha256, createHash('sha256').update(readFileSync(bundle)).digest('hex'));
  assert.equal(manifest.zod, '4.4.3');
  assert.equal(manifest.version, '0.6.0');
  const api = await import(pathToFileURL(bundle).href);
  assert.equal(api.createTextToVideoPattern().id, 'text-to-video');
  assert.equal(typeof api.InlineRuntime.prototype.submitJob, 'function');
  assert.equal(api.createDefaultCapabilityRouter({ getModels: () => [] }).checkSatisfiable('text-to-video', [], {}).ok, false);
  assert.equal(api.nextJobState('done', 'running').ok, false);
});

import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir as systemTemp } from 'node:os';
/** Keep native test scratch on E: even when the enclosing suite defaults to another drive. */
const tmpdir = () => /^e:[\\/]/i.test(systemTemp()) ? systemTemp() : 'E:/agent/codex/tmp/trutina-media';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const requestId = '8'.repeat(64);
const first = { v: 1, requestId, seq: 1, kind: 'start', prompt: 'red kite', modelId: 'local/offline', seconds: 1 };
const ack = { v: 1, requestId, seq: 2, kind: 'asset', assetId: 'a'.repeat(64) };

/** Run one isolated dispatch, including invalid protocol inputs, with a strict timeout. */
function dispatch(cwd: string, frames: unknown[]) {
  const worker = resolve('scripts/orchestral-worker.mjs');
  assert.equal(createHash('sha256').update(readFileSync(bundle)).digest('hex'), pinned);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', worker, bundle], {
    env: { TEMP: cwd, TMP: cwd, HOME: cwd, USERPROFILE: cwd, LOCALAPPDATA: cwd, APPDATA: cwd, NODE_DISABLE_COMPILE_CACHE: '1' },
    input: frames.map(f => JSON.stringify(f) + '\n').join(''), cwd, encoding: 'utf8', windowsHide: true, timeout: 2400,
  });
  return { status: result.status, stderr: result.stderr, messages: result.stdout.trim().split('\n').filter(Boolean).map(x => JSON.parse(x)) };
}

test('child subscribes before dispatch and reopens a completed SQLite job without another call', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'inline-ledger-'));
  const firstRun = dispatch(cwd, [first, ack]);
  assert.equal(firstRun.status, 0, firstRun.stderr);
  assert.deepEqual(firstRun.messages.map(m => m.kind), ['dispatch', 'done']);
  assert.equal(firstRun.messages[1].assetId, ack.assetId);
  assert.equal(firstRun.messages[1].handle, 'video_1');
  assert.ok(firstRun.messages[0].runtimeId);
  const replay = dispatch(cwd, [first]);
  assert.equal(replay.status, 0);
  assert.deepEqual(replay.messages.map(m => m.kind), ['done']);
  assert.equal(replay.messages[0].runtimeId, firstRun.messages[0].runtimeId);
  const db = new DatabaseSync(join(cwd, 'inline.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='done'").get()!.n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM assets').get()!.n, 1);
  } finally { db.close(); }
});

test('worker refuses forged, oversized or mismatched frames and records actual cancellation', () => {
  for (const frames of [[{ ...first, v: 2 }], [{ ...first, prompt: 'x'.repeat(18000) }], [first, { ...ack, requestId: '0'.repeat(64) }]]) {
    const out = dispatch(mkdtempSync(join(tmpdir(), 'inline-bad-')), frames);
    assert.notEqual(out.status, 0);
    assert.ok(!out.messages.some(m => m.kind === 'done'));
    assert.ok(!out.stderr.includes(first.prompt));
  }
  const cwd = mkdtempSync(join(tmpdir(), 'inline-cancel-'));
  const out = dispatch(cwd, [first, { v: 1, requestId, seq: 2, kind: 'cancel' }]);
  assert.equal(out.messages.at(-1)?.kind, 'cancelled');
  const db = new DatabaseSync(join(cwd, 'inline.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT status FROM jobs').get()!.status, 'cancelled'); }
  finally { db.close(); }
});
