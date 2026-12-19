/** Exercise local browser discovery with isolated paths and no live browser. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserRuntime } from '../helpers/browser-runtime.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Keep discovery independent of installed tools and restore the caller's environment. */
function fixture(t: TestContext) {
  const data = mkdtempSync(join(tmpRoot, 'browser tools #%-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  for (const key of ['HARNESS_DATA_ROOT', 'HARNESS_PLAYWRIGHT_ROOT', 'HARNESS_LOCAL_UI_CHROMIUM']) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  process.env.HARNESS_DATA_ROOT = data;
  return data;
}

/** Expose the loaded module URL so a wrong root or a broken file URL fails the test. */
function install(root: string) {
  const modules = join(root, 'playwright', 'node_modules');
  mkdirSync(join(modules, '@playwright', 'test'), { recursive: true });
  const entry = join(modules, 'playwright', 'index.mjs');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, 'export const chromium = { source: import.meta.url };');
  return entry;
}

/** Create the platform-specific shell marker consumed by localChromium(). */
function shell(root: string, revision: number) {
  const leaf = process.platform === 'win32'
    ? 'chrome-headless-shell-win64/chrome-headless-shell.exe'
    : 'chrome-headless-shell-linux64/chrome-headless-shell';
  const path = join(root, 'browsers', 'chromium_headless_shell-' + revision, leaf);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  return path;
}

test('explicit Playwright and Chromium paths win even with spaces and URL delimiters', async t => {
  const data = fixture(t);
  install(join(data, 'harness', 'tools'));
  const root = join(data, 'custom tools');
  const entry = install(root);
  shell(root, 12);
  const custom = join(data, 'custom Chromium.exe');
  writeFileSync(custom, '');
  process.env.HARNESS_PLAYWRIGHT_ROOT = root;
  process.env.HARNESS_LOCAL_UI_CHROMIUM = custom;
  const { chromium, executablePath } = await browserRuntime();
  assert.equal(fileURLToPath(chromium.source), entry);
  assert.equal(executablePath, custom);
});

test('default discovery uses the data root and the newest installed shell by numeric revision', async t => {
  const root = join(fixture(t), 'harness', 'tools');
  const entry = install(root);
  shell(root, 9);
  const latest = shell(root, 10);
  mkdirSync(join(root, 'browsers', 'chromium_headless_shell-11'));
  const { chromium, executablePath } = await browserRuntime();
  assert.equal(fileURLToPath(chromium.source), entry);
  assert.equal(executablePath, latest);
});

test('invalid explicit tools root fails even when the default installation exists', async t => {
  const data = fixture(t);
  const root = join(data, 'harness', 'tools');
  install(root);
  shell(root, 10);
  process.env.HARNESS_PLAYWRIGHT_ROOT = join(data, 'missing tools');
  await assert.rejects(browserRuntime(), /HARNESS_PLAYWRIGHT_ROOT/);
});

test('missing Chromium and broken overrides fail instead of selecting another browser', async t => {
  const root = join(fixture(t), 'custom tools');
  install(root);
  process.env.HARNESS_PLAYWRIGHT_ROOT = root;
  await assert.rejects(browserRuntime(), /HARNESS_LOCAL_UI_CHROMIUM/);
  shell(root, 10);
  process.env.HARNESS_LOCAL_UI_CHROMIUM = join(root, 'missing browser');
  await assert.rejects(browserRuntime(), /HARNESS_LOCAL_UI_CHROMIUM/);
});
