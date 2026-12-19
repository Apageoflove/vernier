/** Desktop startup protocol: HARNESS_READY on stdout, random port, data root override and stdin-close shutdown. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

function start(dataRoot: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_DESKTOP: '1', HARNESS_PORT: '0', HARNESS_DATA_ROOT: dataRoot };
  delete env.HARNESS_WORKBENCH_PORT;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', '--runtime', join(dataRoot, 'runtime'), 'workbench', '--open'],
    { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, exited, out: () => stdout, err: () => stderr };
}

async function until(check: () => boolean, ms: number, what: () => string): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('desktop mode prints one HARNESS_READY line, serves on a random port and exits when stdin closes', { timeout: 60_000 }, async () => {
  const dataRoot = mkdtempSync(join(tmpRoot, 'harness-desktop-'));
  const run = start(dataRoot);
  try {
    await until(() => run.out().includes('\n') || run.child.exitCode !== null, 45_000, () => run.err());
    const lines = run.out().split('\n').filter(Boolean);
    assert.equal(lines.length, 1, run.out());
    const match = /^HARNESS_READY (http:\/\/127\.0\.0\.1:(\d+)\/\S*)$/.exec(lines[0]!);
    assert.ok(match, lines[0]);
    assert.notEqual(Number(match[2]), 17321);
    const page = await fetch(match[1]!);
    assert.equal(page.status, 200);
    await page.arrayBuffer();
    run.child.stdin.end();
    const code = await Promise.race([run.exited, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 15_000))]);
    assert.equal(code, 0, run.err());
    assert.equal(run.out().split('\n').filter(Boolean).length, 1, 'no further stdout after the ready line');
  } finally {
    if (run.child.exitCode === null) run.child.kill();
    await run.exited;
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('desktop startup fails with a non-zero exit and a stderr reason when the data root is protected', { timeout: 60_000 }, async () => {
  const run = start(isWindows ? 'C:\\Windows\\ZhihengHarnessTest' : '/etc/zhiheng-harness-test');
  run.child.stdin.end();
  const code = await run.exited;
  assert.notEqual(code, 0);
  assert.match(run.err(), /protected root/);
  assert.equal(run.out(), '');
});
