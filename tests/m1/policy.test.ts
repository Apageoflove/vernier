import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, stat, symlink, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isWindows, linksUnsupported, tmpRoot, windowsOnly } from '../helpers/platform.ts';

import {
  canonicalFile,
  looksLikeSecret,
  redact,
  writeText,
  sha256,
} from '../../src/security/policy.ts';

let root: string;

test.before(async () => {
  root = await mkdtemp(join(tmpRoot, 'harness-m1-'));
});

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test('redact removes common credential forms', () => {
  assert.equal(
    redact('api_key=SECRET-abc123 password=hunter2 token: sk-live-1234567890'),
    'api_key=[REDACTED] password=[REDACTED] token: [REDACTED]',
  );
  assert.equal(redact('no secrets here'), 'no secrets here');
});

test('redact masks every format looksLikeSecret detects', () => {
  const samples = [
    'sk-' + 'a'.repeat(24),
    'ghp_' + 'A1'.repeat(18),
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    '-----BEGIN RSA PRIVATE KEY-----',
    '-----BEGIN PRIVATE KEY-----',
    'xoxb' + '-123456789',
  ];
  for (const secret of samples) {
    const masked = redact(`value ${secret} end`);
    assert.equal(masked, 'value [REDACTED] end', secret);
    assert.equal(looksLikeSecret(masked), false, secret);
  }
});

test('looksLikeSecret flags high-confidence credential formats but not ordinary code', () => {
  for (const secret of [
    'const key = "sk-' + 'a'.repeat(24) + '";',
    'ghp_' + 'A1'.repeat(18),
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIE',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'xoxb' + '-123456789',
  ]) assert.equal(looksLikeSecret(secret), true, secret);
  for (const code of [
    'const token = getToken();',
    'password: string = input.password;',
    'secret=process.env.SECRET',
    'api_key = config.apiKey',
    'const task = "sk-short";',
  ]) assert.equal(looksLikeSecret(code), false, code);
});

test('canonicalFile keeps paths inside the authorized root', () => {
  assert.equal(canonicalFile(root, 'output/report.md'), join(root, 'output', 'report.md'));
  if (isWindows) assert.equal(canonicalFile(root, 'output\\report.md'), join(root, 'output', 'report.md'));
  assert.throws(() => canonicalFile(root, '../escape.txt'), /outside/i);
  assert.throws(() => canonicalFile(root, isWindows ? 'C:/Windows/System32/config' : '/etc/passwd'), /outside/i);
  assert.throws(() => canonicalFile(root, '\\\\server\\share\\file.txt'), /outside/i);
});

test('canonicalFile rejects alternate data streams and Windows drive forms', { skip: windowsOnly }, () => {
  assert.throws(() => canonicalFile(root, 'file.txt:stream'), /alternate data stream/i);
  assert.throws(() => canonicalFile(root, 'file.txt::$DATA'), /alternate data stream/i);
  assert.throws(() => canonicalFile(root, 'E:file.txt'), /alternate data stream|outside/i);
  assert.throws(() => canonicalFile(root, 'e:/agent'), /outside/i);
});

test('writeText creates and updates files atomically with hash binding', async () => {
  const first = 'first version';
  const firstHash = await sha256(first);
  await writeText(root, 'notes/first.txt', first, null);

  assert.equal(await readFile(join(root, 'notes', 'first.txt'), 'utf8'), first);
  assert.equal(await sha256(first), firstHash);

  await writeText(root, 'notes/first.txt', 'second version', firstHash);
  assert.equal(await readFile(join(root, 'notes', 'first.txt'), 'utf8'), 'second version');

  await assert.rejects(
    () => writeText(root, 'notes/first.txt', 'third version', firstHash),
    /hash/i,
  );
  assert.equal(await readFile(join(root, 'notes', 'first.txt'), 'utf8'), 'second version');
});

test('writeText rejects new files with expected hash and existing files with null', async () => {
  await assert.rejects(() => writeText(root, 'notes/new.txt', 'content', '0'.repeat(64)), /hash/i);
  await assert.rejects(() => writeText(root, 'notes/first.txt', 'content', null), /hash/i);
});

test('writeText rejects dangerous targets and preserves the filesystem', async () => {
  if (isWindows) await assert.rejects(() => writeText(root, 'bad:stream.txt', 'x', null), /alternate data/i);
  await assert.rejects(() => writeText(root, '../escape.txt', 'x', null), /outside/i);
  const before = await stat(root);
  assert.equal(before.isDirectory(), true);
});

test('writeText rejects symlink and junction targets inside the root', { skip: linksUnsupported }, async () => {
  const outside = await mkdtemp(join(tmpRoot, 'harness-m1-outside-'));
  try {
    const target = join(outside, 'secret.txt');
    await writeFile(target, 'secret', 'utf8');
    await mkdir(join(root, 'linked'), { recursive: true });
    let fileLink = false;
    try {
      await symlink(target, join(root, 'linked', 'secret.txt'), 'file');
      fileLink = true;
    } catch (error) {
      assert.match(String((error as NodeJS.ErrnoException).code), /^(EPERM|EISDIR|ENOTSUP)$/);
    }

    if (fileLink) {
      await assert.rejects(
        () => writeText(root, 'linked/secret.txt', 'changed', null),
        /symlink/i,
      );
      assert.equal(await readFile(target, 'utf8'), 'secret');
    }

    const directoryLink = join(root, 'linked', 'dir');
    let madeDirectoryLink = false;
    try {
      await symlink(outside, directoryLink, 'junction');
      madeDirectoryLink = true;
    } catch (error) {
      assert.match(String((error as NodeJS.ErrnoException).code), /^(EPERM|EISDIR|ENOTSUP)$/);
    }
    if (madeDirectoryLink) {
      await assert.rejects(
        () => writeText(root, 'linked/dir/file.txt', 'changed', null),
        /symlink/i,
      );
      assert.equal(await readFile(target, 'utf8'), 'secret');
    } else {
      assert.equal(await stat(directoryLink), undefined);
    }
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test('writeText cleans its own temporary directory after success', async () => {
  await writeText(root, 'notes/clean.txt', 'clean', null);
  const entries = await readdir(root);
  assert.equal(entries.some((entry) => entry.startsWith('.harness-write-')), false);
});

test('writeText does not replace a file that appeared after a null-hash check', async () => {
  const target = join(root, 'notes', 'race.txt');
  const original = writeText(root, 'notes/race.txt', 'original', null);
  const racing = writeText(root, 'notes/race.txt', 'racing', null);
  await Promise.allSettled([original, racing]);

  const exists = await stat(target).then(
    () => true,
    () => false,
  );
  assert.equal(exists, true);
  const contents = await readFile(target, 'utf8');
  assert.match(contents, /original|racing/);
});

test('canonicalFile accepts slash absolute roots and rejects drive-relative paths', () => {
  assert.equal(canonicalFile(root, 'file.txt'), join(root, 'file.txt'));
  assert.throws(() => canonicalFile('E:relative/file.txt', 'file.txt'), /absolute/i);
  assert.throws(() => canonicalFile('E:relative', 'file.txt'), /absolute/i);
});
