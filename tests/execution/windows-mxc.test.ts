/** Tests for the pinned Windows ProcessContainer request and launchability boundary. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createMxcRequest, runWindowsMxc, verifyMxcProbe } from '../../src/execution/windows-mxc.ts';
import { tmpRoot } from '../helpers/platform.ts';

const input = {
  executable: 'E:\\tools\\node.exe',
  argv: ['E:\\scratch\\fixture tree\\check.mjs', '', 'with"quote', 'tail space\\'],
  cwd: 'E:\\scratch\\fixture tree',
  scratch: 'E:\\scratch\\isolated-run',
  readRoots: ['E:\\scratch\\fixture tree'],
  systemRoot: 'C:\\Windows',
  timeoutMs: 1300,
};

const probe = {
  tier: 'base-container', needsDaclAugmentation: false, warnings: [],
  probes: {
    baseContainerApiPresent: true,
    baseContainerSupportsDenyPaths: true,
    baseContainerSupportsEnumeratePaths: true,
    uiCapabilities: {
      canBlockClipboardRead: true, canBlockClipboardWrite: true, canBlockInputInjection: true,
      canBlockExternalUiObjects: true, canBlockGlobalUiNamespace: true,
      canBlockDesktopSwitching: true, canBlockSystemParameterChanges: true,
      canBlockInputMethodChanges: true, canBlockLogoffOrShutdown: true, canBlockDisplaySettingsChanges: true,
    },
  },
};

test('sealed configuration limits writes, environment, UI, telemetry and network at the process boundary', () => {
  const request = createMxcRequest(input);
  assert.equal(request.version, '1.0.0');
  assert.equal(request.containment, 'processcontainer');
  assert.equal(request.process.timeout, 1300);
  assert.deepEqual(request.filesystem.readwritePaths, [input.scratch]);
  assert.ok(request.filesystem.readonlyPaths.includes(input.systemRoot));
  assert.ok(request.filesystem.deniedPaths.includes('C:\\Users'));
  assert.ok(request.processContainer.filesystem.enumeratePaths.includes('E:\\tools'));
  assert.equal(request.process.inheritDefaultEnv, false);
  for (const name of ['HOME', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE']) {
    assert.ok(request.process.env.includes(`${name}=${input.scratch}`), name);
  }
  assert.deepEqual(request.network, {
    egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' },
  });
  assert.deepEqual(request.telemetry, { enabled: false });
  assert.deepEqual(request.ui, { disable: false, clipboard: 'none', injection: false });
  assert.equal(request.processContainer.ui.isolation, 'container');
});

test('command line preserves Windows argument boundaries including empty and trailing characters', () => {
  assert.equal(createMxcRequest(input).process.commandLine,
    String.raw`"E:\tools\node.exe" "E:\scratch\fixture tree\check.mjs" "" "with\"quote" "tail space\\"`);
});

test('accepts configured Windows disk paths with forward slashes and applies the same grants', () => {
  const request = createMxcRequest({ ...input, executable: 'E:/tools/node.exe', cwd: 'E:/scratch/fixture tree',
    scratch: 'E:/scratch/isolated-run', readRoots: ['E:/scratch/fixture tree'], systemRoot: 'C:/Windows' });
  assert.deepEqual(request, createMxcRequest(input));
  assert.throws(() => createMxcRequest({ ...input, scratch: '//server/share/scratch' }), /absolute/i);
  assert.throws(() => createMxcRequest({ ...input, executable: 'E:/tools/node.exe:alternate' }), /absolute/i);
});

test('reject a system-drive write boundary, drive-relative path, and missing read scope', () => {
  assert.throws(() => createMxcRequest({ ...input, scratch: 'C:\\Windows\\Temp' }), /system drive/i);
  assert.throws(() => createMxcRequest({ ...input, scratch: 'E:relative' }), /absolute/i);
  assert.throws(() => createMxcRequest({ ...input, readRoots: [] }), /working directory/i);
  assert.throws(() => createMxcRequest({ ...input, timeoutMs: 0 }), /timeout/i);
});

test('only the native capability probe can admit this configuration', () => {
  assert.doesNotThrow(() => verifyMxcProbe(probe));
  for (const value of [null, { ...probe, tier: 'app-container' }, { ...probe, needsDaclAugmentation: true },
    { ...probe, warnings: ['fallback'] }, { ...probe, probes: { ...probe.probes, baseContainerSupportsDenyPaths: false } },
    { ...probe, probes: { ...probe.probes, uiCapabilities: { ...probe.probes.uiCapabilities, canBlockInputInjection: false } } }]) {
    assert.throws(() => verifyMxcProbe(value), /unsupported/i);
  }
});

test('a substituted executor cannot run even with otherwise valid physical workspace paths', async t => {
  const root = mkdtempSync(join(tmpRoot, 'mxc-executor-test-'));
  t.after(() => {
    const physical = realpathSync(root);
    assert.equal(dirname(physical), realpathSync(tmpRoot));
    rmSync(physical, { recursive: true, force: true });
  });
  const scratch = join(root, 'scratch');
  const cwd = join(root, 'project');
  const executor = join(root, 'fake-executor.exe');
  mkdirSync(scratch);
  mkdirSync(cwd);
  writeFileSync(executor, 'not the pinned executor');
  const invocation = { executor, runtimeRoot: root, scratch, cwd, executable: process.execPath,
    argv: ['unused'], readRoots: [cwd], timeoutMs: 1000 };
  await assert.rejects(runWindowsMxc(invocation), process.platform === 'win32' ? /executor integrity/i : /Windows/);
});
