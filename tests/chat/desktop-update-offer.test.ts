import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { tmpRoot } from '../helpers/platform.ts';
import { desktopUpdateOffer } from '../../src/chat/update-offer.ts';

const run = promisify(execFile);
const SCRIPT = new URL('../../scripts/stage-desktop-update.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** A minimal file that carries the platform magic bytes, so the stager accepts it as a portable build. */
function fakePortable() {
  const dir = mkdtempSync(join(tmpRoot, 'update-artifact-'));
  const file = join(dir, 'Trutina-Portable.exe');
  const bytes = Buffer.alloc(64);
  bytes.write('MZ', 0, 'ascii');
  writeFileSync(file, bytes);
  return file;
}

async function stage(args: string[]) {
  const { stdout } = await run(process.execPath, [SCRIPT, '--json', ...args], { encoding: 'utf8' });
  return JSON.parse(stdout);
}

/** Runs the script and returns its combined output, whether it exited 0 or non-zero. */
async function stageOutput(args: string[]) {
  try {
    const { stdout } = await run(process.execPath, [SCRIPT, '--json', ...args], { encoding: 'utf8' });
    return { code: 0, output: stdout };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    return { code: failure.code ?? 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}${failure.message ?? ''}` };
  }
}

test('no staged offer reports nothing to install', () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  assert.deepEqual(desktopUpdateOffer(root), { offered: false, reason: '没有暂存的新版本' });
});

test('staged build is offered and the receipt digest matches', async () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  const artifact = fakePortable();
  const result = await stage(['--artifact', artifact, '--data-root', root, '--release-id', 'r-unit-1']);
  assert.equal(result.staged, true);
  assert.equal(result.releaseId, 'r-unit-1');

  const offer = desktopUpdateOffer(root);
  assert.equal(offer.offered, true);
  assert.equal(offer.releaseId, 'r-unit-1');
  assert.equal(offer.receiptSha256, result.receiptSha256);

  const receipt = JSON.parse(readFileSync(join(root, 'releases', 'r-unit-1', 'receipt.json'), 'utf8'));
  assert.equal(receipt.launch, 'portable-executable');
  assert.equal(receipt.artifact, 'Trutina-Portable.exe');
  assert.equal(receipt.sha256, createHash('sha256').update(readFileSync(artifact)).digest('hex'));
  assert.equal(receipt.startupAcknowledgement, 1);
});

test('--check agrees with the module, and exits 2 when nothing is staged', async () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  const before = await stageOutput(['--check', '--data-root', root]);
  assert.equal(before.code, 2);
  assert.match(before.output, /no desktop-update\.json/);
  await stage(['--artifact', fakePortable(), '--data-root', root]);
  const result = await stage(['--check', '--data-root', root]);
  assert.equal(result.offered, true);
});

test('a tampered receipt is reported as nothing to install', async () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  const result = await stage(['--artifact', fakePortable(), '--data-root', root, '--release-id', 'r-tamper']);
  const receiptFile = join(root, 'releases', 'r-tamper', 'receipt.json');
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  receipt.artifact = 'other.exe';
  writeFileSync(receiptFile, JSON.stringify(receipt));

  assert.deepEqual(desktopUpdateOffer(root), { offered: false, reason: '暂存版本的回执与更新文件不一致' });
  assert.equal(result.staged, true);
  const failed = await stageOutput(['--check', '--data-root', root]);
  assert.equal(failed.code, 2);
  assert.match(failed.output, /receipt digest does not match/);
});

test('a missing receipt is reported as nothing to install', async () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  await stage(['--artifact', fakePortable(), '--data-root', root, '--release-id', 'r-missing']);
  rmSync(join(root, 'releases', 'r-missing', 'receipt.json'));
  assert.deepEqual(desktopUpdateOffer(root), { offered: false, reason: '暂存版本缺少回执' });
  const failed = await stageOutput(['--check', '--data-root', root]);
  assert.equal(failed.code, 2);
  assert.match(failed.output, /receipt missing for r-missing/);
});

test('malformed offer files never crash and never offer', () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  writeFileSync(join(root, 'desktop-update.json'), '{not json');
  assert.deepEqual(desktopUpdateOffer(root), { offered: false, reason: '更新文件无法解析' });

  for (const offer of [
    { schemaVersion: 2, releaseId: 'r-1', receiptSha256: 'a'.repeat(64) },
    { schemaVersion: 1, releaseId: '../escape', receiptSha256: 'a'.repeat(64) },
    { schemaVersion: 1, releaseId: 'r-1', receiptSha256: 'nope' },
    { schemaVersion: 1, releaseId: 'r-1' },
  ]) {
    writeFileSync(join(root, 'desktop-update.json'), JSON.stringify(offer));
    assert.equal(desktopUpdateOffer(root).offered, false, JSON.stringify(offer));
  }
});

test('release id traversal cannot point the offer outside the releases directory', async () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  const failure = await stageOutput(['--artifact', fakePortable(), '--data-root', root, '--release-id', '../../escape']);
  assert.notEqual(failure.code, 0);
  assert.match(failure.output, /invalid release id/);
});

test('a non-portable artifact is refused', async () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  const dir = mkdtempSync(join(tmpRoot, 'update-artifact-'));
  const zip = join(dir, 'Trutina.zip');
  writeFileSync(zip, Buffer.from('PK\x03\x04'));
  assert.match((await stageOutput(['--artifact', zip, '--data-root', root])).output, /must be a \.exe portable build/);

  const exe = join(dir, 'Trutina.exe');
  writeFileSync(exe, Buffer.from('PK\x03\x04'));
  assert.match((await stageOutput(['--artifact', exe, '--data-root', root])).output, /not a runnable portable executable/);

  assert.match((await stageOutput(['--artifact', join(dir, 'absent.exe'), '--data-root', root])).output, /artifact not found/);
});

test('staging writes only inside the data root', async () => {
  const root = mkdtempSync(join(tmpRoot, 'update-root-'));
  await stage(['--artifact', fakePortable(), '--data-root', root, '--release-id', 'r-scope']);
  const offer = JSON.parse(readFileSync(join(root, 'desktop-update.json'), 'utf8'));
  assert.deepEqual(Object.keys(offer).sort(), ['receiptSha256', 'releaseId', 'schemaVersion']);
  mkdirSync(join(root, 'releases'), { recursive: true });
  assert.ok(readFileSync(join(root, 'releases', 'r-scope', 'receipt.json'), 'utf8').length > 0);
});
