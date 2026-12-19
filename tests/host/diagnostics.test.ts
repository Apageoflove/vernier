import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { tmpRoot } from '../helpers/platform.ts';

test('doctor preserves capability fields and reports local checks even when tools fail', (t) => {
  const dataRoot = mkdtempSync(join(tmpRoot, 'doctor-'));
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', 'doctor'], {
    cwd: join(import.meta.dirname, '..', '..'), encoding: 'utf8', timeout: 8000,
    env: {
      ...process.env,
      HARNESS_DATA_ROOT: dataRoot,
      HARNESS_PORT: 'invalid', // A doctor probe must choose its own ephemeral port.
      HARNESS_GIT: process.execPath, // This executable runs but does not report a Git version.
      HARNESS_PYTHON: join(dataRoot, 'unavailable-python'),
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const { diagnostics, ...capabilities } = JSON.parse(result.stdout);
  assert.deepEqual(capabilities, {
    runtime: join(dataRoot, 'harness'), node: process.version, directShell: false, approval: 'human-only',
    projectWrites: 'scoped text files outside protected roots', dataRoot,
  });
  assert.deepEqual(diagnostics.node, { status: 'ok', version: process.versions.node, platform: process.platform, arch: process.arch });
  assert.equal(diagnostics.sqlite.status, 'ok');
  assert.match(diagnostics.sqlite.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(diagnostics.git, { status: 'failed', hint: 'Check HARNESS_GIT or Git on PATH.' });
  assert.deepEqual(diagnostics.python, { status: 'missing', hint: 'Check HARNESS_PYTHON or Python 3 on PATH.' });
  assert.equal(diagnostics.shell.name, process.platform === 'win32' ? 'powershell' : 'bash');
  assert.deepEqual(diagnostics.backend, { scope: 'strict-workbench-loopback', status: 'ok' });
  assert.deepEqual(readdirSync(dataRoot), ['harness']);
  assert.deepEqual(readdirSync(capabilities.runtime).sort(), ['cache', 'config', 'data', 'home', 'pi', 'temp']);
});

test('doctor stops a backend that stalls before listening', async (t) => {
  const root = mkdtempSync(join(tmpRoot, 'doctor-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(import.meta.dirname, '..', '..', 'src');
  for (const file of ['diagnostics.ts', 'platform.ts']) copyFileSync(join(source, file), join(root, file));
  // diagnostics.ts builds its probe environments and reports the write roots, so its own modules travel with it.
  for (const [directory, files] of [['chat', ['child-env.ts']], ['security', ['write-roots.ts']]] as const) {
    mkdirSync(join(root, directory));
    for (const file of files) copyFileSync(join(source, directory, file), join(root, directory, file));
  }
  mkdirSync(join(root, 'workbench'));
  writeFileSync(join(root, 'workbench', 'server.ts'), 'setInterval(() => {}, 1000); await new Promise(() => {});');
  const { diagnosePlatform } = await import(pathToFileURL(join(root, 'diagnostics.ts')).href);
  const unavailable = join(root, 'unavailable');
  const report = await diagnosePlatform(root, {
    HARNESS_GIT: unavailable, HARNESS_PYTHON: unavailable, HARNESS_BASH: unavailable,
    HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
  });
  assert.deepEqual(report.backend, {
    scope: 'strict-workbench-loopback', status: 'timeout',
    hint: 'Check that the local workbench files and loopback HTTP are available.',
  });
});
