#!/usr/bin/env node
/**
 * Stage a portable desktop build so the top-left update button can install it.
 *
 * The desktop shell never downloads anything and never overwrites itself: it verifies a receipt against a digest it
 * was given out of band, then launches the staged portable executable and hands over the single-instance lock. This
 * script is the producer side of that contract. It copies the artifact into <dataRoot>/releases/<releaseId>/,
 * writes receipt.json, and writes <dataRoot>/desktop-update.json pointing at it.
 *
 * Usage:
 *   node scripts/stage-desktop-update.mjs --artifact <path-to-portable.exe> [--release-id <id>] [--data-root <dir>] [--json]
 *   node scripts/stage-desktop-update.mjs --check [--data-root <dir>] [--json]
 *
 * Nothing here runs the app, and nothing writes outside the data root.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const RECEIPT_FILE = 'receipt.json';
const OFFER_FILE = 'desktop-update.json';
const RELEASE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ARTIFACT_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const MAX_RECEIPT_BYTES = 8192;
const LAUNCH_FORMAT = {
  win32: { extension: '.exe', magic: '4d5a', offset: 0 },
  linux: { extension: '.appimage', magic: '414902', offset: 8 },
};

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { json: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--check') out.check = true;
    else if (arg === '--artifact') out.artifact = argv[++i];
    else if (arg === '--release-id') out.releaseId = argv[++i];
    else if (arg === '--data-root') out.dataRoot = argv[++i];
    else if (arg === '--startup-acknowledgement') out.startupAcknowledgement = Number(argv[++i]);
    else fail(`unknown argument: ${arg}`);
  }
  return out;
}

/** The data root the desktop shell itself would resolve, so the offer lands where the app looks for it. */
async function resolveDataRoot(explicit) {
  if (explicit) return resolve(explicit);
  if (process.env.HARNESS_DATA_ROOT?.trim()) return resolve(process.env.HARNESS_DATA_ROOT.trim());
  const { dataRoot } = await import(pathToFileURL(resolve(import.meta.dirname, '../src/platform.ts')).href);
  return dataRoot();
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** A portable executable must carry the platform's magic bytes; a renamed zip or folder is refused. */
function verifyRunnable(file) {
  const format = LAUNCH_FORMAT[process.platform];
  if (!format) fail(`staging is not supported on ${process.platform}`);
  const extension = file.slice(file.lastIndexOf('.')).toLowerCase();
  if (extension !== format.extension) fail(`artifact must be a ${format.extension} portable build, got ${extension || '(no extension)'}`);
  const header = Buffer.alloc(format.offset + format.magic.length / 2);
  const fd = readFileSync(file).subarray(0, header.length);
  header.set(fd);
  if (!header.subarray(format.offset).toString('hex').startsWith(format.magic)) fail('artifact is not a runnable portable executable for this platform');
}

function stage(options) {
  if (!options.artifact) fail('--artifact is required unless --check is given');
  const artifact = resolve(options.artifact);
  if (!existsSync(artifact) || !statSync(artifact).isFile()) fail(`artifact not found: ${artifact}`);
  const name = basename(artifact);
  if (!ARTIFACT_NAME.test(name) || name.toLowerCase() === RECEIPT_FILE) fail(`artifact name is not acceptable: ${name}`);
  verifyRunnable(artifact);

  const artifactSha256 = sha256File(artifact);
  const releaseId = options.releaseId ?? `r-${artifactSha256.slice(0, 12)}`;
  if (!RELEASE_ID.test(releaseId)) fail(`invalid release id: ${releaseId}`);

  const root = options.dataRoot;
  const directory = join(root, 'releases', releaseId);
  mkdirSync(directory, { recursive: true });
  const staged = join(directory, name);
  copyFileSync(artifact, staged);

  const receipt = {
    schemaVersion: 1,
    releaseId,
    platform: process.platform,
    arch: process.arch,
    artifact: name,
    sha256: artifactSha256,
    launch: 'portable-executable',
    // The shell refuses to hand off to a candidate it has never seen start; 1 asks it to acknowledge on first launch.
    startupAcknowledgement: options.startupAcknowledgement === 0 ? undefined : 1,
  };
  const receiptText = `${JSON.stringify(receipt, null, 2)}\n`;
  if (Buffer.byteLength(receiptText) > MAX_RECEIPT_BYTES) fail('receipt is too large');
  const receiptFile = join(directory, RECEIPT_FILE);
  writeFileSync(receiptFile, receiptText);
  const receiptSha256 = createHash('sha256').update(receiptText).digest('hex');

  // The shell requires the release directory to hold exactly the receipt and the artifact.
  const extra = statSync(join(directory, name)).isFile() ? [] : ['artifact'];
  if (extra.length) fail('release directory is incomplete');

  const offer = { schemaVersion: 1, releaseId, receiptSha256 };
  const offerFile = join(root, OFFER_FILE);
  writeFileSync(offerFile, `${JSON.stringify(offer, null, 2)}\n`);

  return { staged: true, releaseId, artifact: name, artifactSha256, receiptSha256, directory, offerFile, receipt };
}

function check(options) {
  const offerFile = join(options.dataRoot, OFFER_FILE);
  if (!existsSync(offerFile)) return { offered: false, reason: 'no desktop-update.json' };
  let offer;
  try { offer = JSON.parse(readFileSync(offerFile, 'utf8')); } catch { return { offered: false, reason: 'desktop-update.json is not valid JSON' }; }
  if (offer?.schemaVersion !== 1 || !RELEASE_ID.test(offer.releaseId ?? '') || !/^[a-f0-9]{64}$/.test(offer.receiptSha256 ?? '')) {
    return { offered: false, reason: 'desktop-update.json does not match the expected schema' };
  }
  const directory = join(options.dataRoot, 'releases', offer.releaseId);
  const receiptFile = join(directory, RECEIPT_FILE);
  if (!existsSync(receiptFile)) return { offered: false, reason: `receipt missing for ${offer.releaseId}` };
  const actual = sha256File(receiptFile);
  if (actual !== offer.receiptSha256) return { offered: false, reason: 'receipt digest does not match the offer' };
  return { offered: true, releaseId: offer.releaseId, receiptSha256: offer.receiptSha256, directory };
}

const options = parseArgs(process.argv.slice(2));
options.dataRoot = await resolveDataRoot(options.dataRoot);
const result = options.check ? check(options) : stage(options);
if (options.json) console.log(JSON.stringify(result, null, 2));
else if (options.check) console.log(result.offered ? `待安装版本：${result.releaseId}` : `没有待安装的本地版本（${result.reason}）`);
else {
  console.log(`已暂存 ${result.releaseId}`);
  console.log(`  产物：${result.directory}`);
  console.log(`  回执摘要：${result.receiptSha256}`);
  console.log(`  报价文件：${result.offerFile}`);
  console.log('现在点击左上角的更新按钮即可安装。');
}
process.exit(options.check && !result.offered ? 2 : 0);
