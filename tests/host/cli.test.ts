/** Verify the command-line, JSON-RPC, and terminal clients against one runtime. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';

/** Invoke the same entry point shipped in harness.cmd. */
function invoke(runtime: string, command: string, input?: string) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', '--runtime', runtime, command], {
    input, encoding: 'utf8', timeout: 15_000,
  });
}

test('reports runtime capabilities through the normal CLI', () => {
  const root = mkdtempSync(`${tmpRoot}/harness-cli-`);
  const result = invoke(root, 'doctor');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.runtime.startsWith(report.dataRoot), report.runtime);
  assert.equal(report.directShell, false);
});

test('RPC preserves request IDs, rejects remote approval, and continues after malformed input', () => {
  const root = mkdtempSync(`${tmpRoot}/harness-cli-`);
  const result = invoke(root, 'rpc', [
    JSON.stringify({ id: 1, action: 'approve', args: {} }),
    '{bad',
    JSON.stringify({ id: 2, action: 'doctor', args: {} }),
  ].join('\n') + '\n');
  assert.equal(result.status, 0, result.stderr);
  const [approval, malformed, doctor] = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(approval.id, 1);
  assert.match(approval.error, /human|operator/i);
  assert.equal(malformed.ok, false);
  assert.equal(doctor.id, 2);
  assert.equal(doctor.ok, true);
});

test('terminal client accepts a command and exits cleanly', () => {
  const root = mkdtempSync(`${tmpRoot}/harness-cli-`);
  const result = invoke(root, 'interactive', 'doctor\nquit\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /directShell/);
});
