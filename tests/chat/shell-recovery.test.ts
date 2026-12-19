import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { projectBashTool, projectPowerShellTool } from '../../src/chat/project-shell.ts';
import { createBackgroundShells } from '../../src/chat/background.ts';
import { requireBash } from '../../src/platform.ts';

async function withExecutableLock(locker: string, target: string, signal: AbortSignal, check: () => Promise<void>) {
  const child = spawn(locker, ['lock', target], {stdio: ['pipe', 'pipe', 'pipe']});
  const output = createInterface({input: child.stdout});
  let stderr = '';
  let spawnError: Error | undefined;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.on('error', error => { spawnError = error; });
  // The child can exit before it reads the release signal.
  child.stdin.on('error', () => {});
  let closed = false;
  const exited = new Promise<string>(resolve => {
    child.once('close', (code, killedBy) => {
      closed = true;
      resolve(spawnError?.message ?? (killedBy ? `signal ${killedBy}` : `exit code ${code}`));
    });
  });
  const ready = new AbortController();
  let failed = false;
  try {
    const [line] = await Promise.race([
      once(output, 'line', {signal: AbortSignal.any([signal, ready.signal, AbortSignal.timeout(10_000)])}),
      exited.then(status => { throw new Error(`locker closed before reporting ready (${status})`); }),
    ]).catch((error: Error) => {
      const detail = stderr.trim();
      throw new Error(`${target}: waiting for locker readiness: ${error.message}${detail ? `\n${detail}` : ''}`, {cause: error});
    });
    assert.equal(line, 'locked', `${target}: unexpected locker output`);
    await check();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    ready.abort();
    output.close();
    if (!closed) {
      child.stdin.end();
      try {
        await once(child, 'close', {signal: AbortSignal.timeout(3_000)});
      } catch (error) {
        child.kill('SIGKILL');
        await once(child, 'close', {signal: AbortSignal.timeout(3_000)});
        if (!failed) throw new Error(`${target}: locker did not release after stdin closed`, {cause: error});
      }
    }
  }
}

test('Windows Bash lookup and exclusive executable lock recover on the same tools', { skip: process.platform !== 'win32' }, async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'shell-recovery-'));
  const dir = join(scratch, 'project');
  const runtime = join(scratch, 'runtime');
  const background = createBackgroundShells({runtime});
  const oldPath = process.env.PATH!;
  const oldBash = process.env.HARNESS_BASH;
  t.after(async () => {
    process.env.PATH = oldPath;
    if (oldBash === undefined) delete process.env.HARNESS_BASH; else process.env.HARNESS_BASH = oldBash;
    background.killAll();
    await rm(scratch, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
  });
  mkdirSync(dir);
  const shell = join(dir, 'bash.exe');
  const locker = join(dir, 'locker.exe');
  const source = join(dir, 'Fixture.cs');
  writeFileSync(source, `using System;
    using System.Diagnostics;
    using System.IO;
    using System.Threading;
    class Fixture {
      static FileStream OpenExclusive(string target) {
        var elapsed = Stopwatch.StartNew();
        while (true) {
          try { return File.Open(target, FileMode.Open, FileAccess.ReadWrite, FileShare.None); }
          catch (IOException error) {
            // A sharing violation can be transient while another Windows process still has the image open.
            if (error.HResult != unchecked((int)0x80070020) || elapsed.ElapsedMilliseconds >= 4000) throw;
            Thread.Sleep(50);
          }
        }
      }
      static int Main(string[] args) {
        if (args[0] != "lock") { Console.WriteLine("fixture ran: " + args[1]); return 0; }
        try {
          using (OpenExclusive(args[1])) { Console.WriteLine("locked"); Console.ReadLine(); }
          return 0;
        } catch (Exception error) {
          Console.Error.WriteLine("{0} (0x{1:X8}): {2}", error.GetType().Name, error.HResult, error.Message);
          return 1;
        }
      }
    }`);
  const csc = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(csc, ['/nologo', `/out:${locker}`, source], {cwd: dir, timeout: 15_000});
  copyFileSync(locker, shell);
  const bash = projectBashTool(dir);
  const bg = background.tool('same-conversation', () => dir, () => 'bash');
  const foreground = () => bash.execute('fg', {command: 'marker', timeout: 10}, t.signal, undefined, undefined!);
  const start = () => bg.execute('bg', {action: 'start', command: 'marker'}, undefined, undefined, undefined!);
  const missing = process.env.HARNESS_BASH = join(dir, 'stale.exe');
  await assert.rejects(foreground, error => String(error).includes(missing) && String(error).includes('ENOENT'));
  assert.equal(requireBash({PATH: dir}), shell);
  delete process.env.HARNESS_BASH;
  process.env.PATH = dir;
  assert.match(JSON.stringify(await foreground()), /fixture ran: marker/);
  await withExecutableLock(locker, shell, t.signal, async () => {
    for (const run of [foreground, start]) await assert.rejects(run, error => {
      t.diagnostic(String(error));
      assert.ok(String(error).includes(shell));
      assert.match(String(error), /EBUSY|EACCES|EPERM|UNKNOWN/);
      return true;
    });
  });
  assert.match(JSON.stringify(await foreground()), /fixture ran: marker/);
  assert.match(JSON.stringify(await start()), /fixture ran:.*marker/s);

  const pwsh = join(dir, 'pwsh.exe');
  copyFileSync(locker, pwsh);
  process.env.PATH = `${dir};${oldPath}`;
  const ps = projectPowerShellTool(dir);
  const runPs = () => ps.execute('ps', {command: 'marker', timeout: 10}, t.signal, undefined, undefined!);
  await withExecutableLock(locker, pwsh, t.signal, async () => {
    await assert.rejects(runPs, error => {
      t.diagnostic(String(error));
      return String(error).includes(pwsh) && /EBUSY/.test(String(error));
    });
  });
  assert.match(JSON.stringify(await runPs()), /fixture ran/);
});
