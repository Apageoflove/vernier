// Verify the fixed rtk read integration without exposing host state.
import { createHash } from 'node:crypto';
import { existsSync, symlinkSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rtkRead } from '../../src/phase2/rtk.ts';
import { isWindows, linksUnsupported, tmpRoot } from '../helpers/platform.ts';
import { findRtk } from '../../src/platform.ts';

const noRtk = findRtk() ? false : '未找到 rtk（设置 HARNESS_RTK 或加入 PATH，并提供 HARNESS_RTK_SHA256）';
/** The name PATH lookup builds: `rtk` plus the first PATHEXT entry that exists. */
const rtkName = isWindows ? 'rtk.EXE' : 'rtk';
/** Keys that decide which rtk candidate is used; every test that touches them restores the caller's values. */
const rtkEnvKeys = ['HARNESS_RTK', 'HARNESS_RTK_SHA256', 'PATH'] as const;
type RtkEnvKey = typeof rtkEnvKeys[number];

const fixtureRoot = `${tmpRoot}/harness-rtk-tests`;
const runtime = join(fixtureRoot, 'runtime');

test.before(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
  await mkdir(join(runtime, 'home', 'local'), { recursive: true });
});

test.after(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

/** Point rtk discovery at a fixture for one test; the named keys stay free to change until the test ends. */
function useRtkEnv(t: TestContext, values: Partial<Record<RtkEnvKey, string | undefined>>): void {
  const keys = rtkEnvKeys.filter((key) => key in values);
  const saved = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** sha256 of a fixture file, as HARNESS_RTK_SHA256 spells it. */
async function pinOf(file: string): Promise<string> {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

/** The pin gate passed: the failure came later, from running a fixture that is not a real rtk. */
function verificationPassed(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  assert.ok(
    !/sha256|未找到 rtk|must be a regular file/.test(message),
    `the pinned candidate should have passed verification, got: ${message}`,
  );
  return true;
}

test('rtkRead filters many lines while preserving source bytes', { skip: noRtk }, async () => {
  const file = join(runtime, 'source.txt');
  const lines = [
    'api_key=SECRET-abc123',
    'password=hunter2',
    'stable line alpha',
    'token: sk-live-1234567890',
    ...Array.from({ length: 20_000 }, (_, index) => `repetitive line ${index}`),
  ];
  const original = lines.join('\n');
  await writeFile(file, original, 'utf8');

  const result = await rtkRead(runtime, file);

  assert.equal(result.originalBytes, Buffer.byteLength(original, 'utf8'));
  assert.equal(result.renderedBytes, Buffer.byteLength(result.text, 'utf8'));
  assert.ok(result.text.includes('stable line alpha'));
  assert.ok(!result.text.includes('SECRET-abc123'));
  assert.ok(!result.text.includes('hunter2'));
  assert.ok(!result.text.includes('sk-live-1234567890'));
  assert.ok(result.text.length < original.length);
  const reread = await readFile(file, 'utf8');
  assert.equal(reread, original);
});

test('rtkRead rejects a file inside a protected root', async () => {
  await assert.rejects(
    () => rtkRead(runtime, isWindows ? 'C:/Windows/win.ini' : '/etc/passwd'),
    /outside the authorized root|protected root/i,
  );
});

test('an explicit rtk candidate runs only with an exactly matching HARNESS_RTK_SHA256', async (t) => {
  const fake = join(fixtureRoot, isWindows ? 'fake-rtk.exe' : 'fake-rtk');
  const source = join(runtime, 'pin-source.txt');
  await writeFile(fake, 'not really rtk');
  await writeFile(source, 'hello');
  useRtkEnv(t, { HARNESS_RTK: fake, HARNESS_RTK_SHA256: undefined });

  await assert.rejects(() => rtkRead(runtime, source), /未找到 rtk.*HARNESS_RTK_SHA256/);
  process.env.HARNESS_RTK_SHA256 = '0'.repeat(64);
  await assert.rejects(() => rtkRead(runtime, source), /sha256 does not match HARNESS_RTK_SHA256/);
  process.env.HARNESS_RTK_SHA256 = (await pinOf(fake)).toUpperCase();
  await assert.rejects(() => rtkRead(runtime, source), verificationPassed);
  // Verification passed, so the runtime-scoped directories and the untouched source are still part of the flow.
  assert.ok(existsSync(join(runtime, 'rtk', 'cache')), 'the scoped rtk cache directory is created inside the runtime');
  assert.equal(await readFile(source, 'utf8'), 'hello');
});

test('a PATH rtk candidate runs only with an exactly matching HARNESS_RTK_SHA256', async (t) => {
  const binDirectory = join(fixtureRoot, 'bin');
  const candidate = join(binDirectory, rtkName);
  const source = join(runtime, 'path-source.txt');
  await mkdir(binDirectory, { recursive: true });
  await writeFile(candidate, 'not really rtk on PATH');
  await writeFile(source, 'hello');
  useRtkEnv(t, { HARNESS_RTK: undefined, PATH: binDirectory, HARNESS_RTK_SHA256: undefined });

  await assert.rejects(() => rtkRead(runtime, source), /未找到 rtk.*HARNESS_RTK_SHA256/);
  process.env.HARNESS_RTK_SHA256 = '0'.repeat(64);
  await assert.rejects(() => rtkRead(runtime, source), /sha256 does not match HARNESS_RTK_SHA256/);
  process.env.HARNESS_RTK_SHA256 = await pinOf(candidate);
  await assert.rejects(() => rtkRead(runtime, source), verificationPassed);
});

test('a PATH rtk candidate behind a symlink is pinned by its target', { skip: linksUnsupported }, async (t) => {
  const binDirectory = join(fixtureRoot, 'link-bin');
  const targetDirectory = join(fixtureRoot, 'link-target');
  const target = join(targetDirectory, rtkName);
  const link = join(binDirectory, rtkName);
  const source = join(runtime, 'link-source.txt');
  await mkdir(binDirectory, { recursive: true });
  await mkdir(targetDirectory, { recursive: true });
  await writeFile(target, 'not really rtk behind a symlink');
  await writeFile(source, 'hello');
  try {
    symlinkSync(target, link, 'file');
  } catch {
    t.skip('creating a file symlink is not permitted here');
    return;
  }
  useRtkEnv(t, { HARNESS_RTK: undefined, PATH: binDirectory, HARNESS_RTK_SHA256: await pinOf(target) });

  await assert.rejects(() => rtkRead(runtime, source), verificationPassed);
});

test('rtkRead rejects a junction in the rtk runtime directory', { skip: noRtk || linksUnsupported }, async () => {
  const target = join(fixtureRoot, 'junction-target');
  const link = join(runtime, 'rtk');
  await mkdir(target, { recursive: true });
  await rm(link, { force: true, recursive: true });
  symlinkSync(target, link, 'junction');

  await assert.rejects(
    () => rtkRead(runtime, join(runtime, 'source.txt')),
    /symlink|reparse/i,
  );
});
