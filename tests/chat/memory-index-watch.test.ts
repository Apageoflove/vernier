// Verify the memory index monitor's read bounds, shutdown and marker reclamation on Windows.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { commitMemoryFiles, readActiveMemoryEntry, type MemoryEntry } from '../../src/chat/memory-files.ts';
import { searchMemory } from '../../src/chat/memory-index.ts';
import { closeMemoryIndexMonitor } from '../../src/chat/memory-index-watch.ts';
import { tmpRoot } from '../helpers/platform.ts';

const scope = 'project:watch-test';
const windows = { skip: process.platform !== 'win32' };
type Fence = { cold: boolean; received: boolean; elapsedMs: number };
function quantiles(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  return [0.5, 0.95, 1].map(q => Number(sorted[Math.ceil(sorted.length * q) - 1]?.toFixed(2)));
}
async function fixture(t: TestContext) {
  const runtime = fs.mkdtempSync(join(tmpRoot, 'watch-fence-'));
  t.after(async () => { await closeMemoryIndexMonitor(runtime); fs.rmSync(runtime, { recursive: true, force: true }); });
  const rows: MemoryEntry[] = Array.from({ length: 4 }, (_, i) => ({ id: `record-${i}`, scope: i === 3 ? 'bot:private' : scope,
    text: `alpha${i}`, source_kind: 'stated', type: 'fact', status: 'active', mode: 'coding', agent_id: 'test',
    created: '2026', updated: '2026', supersedes: [], source_events: [] }));
  await commitMemoryFiles(runtime, { expectedRevision: '0000000000000000', upserts: rows });
  const privateBody = readActiveMemoryEntry(runtime, rows[3]!.scope, rows[3]!.id, new Set([rows[3]!.scope]))!.path;
  const topic = readActiveMemoryEntry(runtime, scope, rows[0]!.id, new Set([scope]))!.path;
  fs.unlinkSync(privateBody);
  const spawn = t.mock.method(childProcess, 'spawn');
  const read = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); read.mock.restore(); syncBuiltinESMExports(); });
  const notify = channel('harness.memory-index.fence');
  const fences: Fence[] = [];
  const collect = (value: unknown) => fences.push(value as Fence);
  notify.subscribe(collect);
  t.after(() => { notify.unsubscribe(collect); });
  const search = (word: string) => searchMemory(runtime, [scope], word).map(row => row.id);
  const reads = () => read.mock.calls.filter(call => /[\\/]topic[\\/]/.test(String(call.arguments[0]))).length;
  return { runtime, search, reads, fences, spawn, topic };
}

async function verifyMisses(t: TestContext, load: number) {
  const workers = Array.from({ length: load }, () => new Worker(`
    const { parentPort } = require('node:worker_threads'); const { pbkdf2Sync } = require('node:crypto');
    parentPort.postMessage('ready'); while(true) pbkdf2Sync('fixture','fixture',10000,16,'sha256');`, { eval: true }));
  t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())); });
  await Promise.all(workers.map(worker => once(worker, 'message')));
  const { search, reads, fences } = await fixture(t);
  assert.deepEqual(search('missing'), []);
  assert.equal(reads(), 3);
  const durations: number[] = [];
  for (let i = 0; i < 48; i++) {
    const start = performance.now();
    assert.deepEqual(search('missing'), []);
    durations.push(performance.now() - start);
  }
  const hot = fences.filter(row => !row.cold);
  t.diagnostic(JSON.stringify({ load, hotQueries: durations.length, hotBodyReads: reads() - 3,
    coldFenceMs: fences[0]?.elapsedMs, missedFences: fences.filter(row => !row.received).length,
    hotFenceMs: quantiles(hot.map(row => row.elapsedMs)), queryMs: quantiles(durations) }));
  assert.equal(reads() - 3, 0);
  assert.equal(hot.length, durations.length);
  assert.ok(fences.every(row => row.received));
}

test('normal hot misses certify unchanged files without body reads', windows, t => verifyMisses(t, 0));
test('hot misses under two busy CPU workers keep the same read bound', windows, t => verifyMisses(t, 2));
test('killing the owned notifier revalidates only the current grant', windows, async t => {
  const { search, reads, spawn, topic } = await fixture(t);
  assert.deepEqual(search('absent'), []);
  const helper = spawn.mock.calls[0]!.result!;
  const exited = once(helper, 'exit');
  assert.equal(helper.kill(), true);
  await exited;
  const before = reads();
  const start = performance.now();
  assert.deepEqual(search('absent'), []);
  const elapsedMs = performance.now() - start;
  assert.equal(reads() - before, 3);
  fs.writeFileSync(topic, 'delta0');
  assert.deepEqual(search('alpha0'), []);
  assert.deepEqual(search('delta0'), ['record-0']);
  assert.equal(spawn.mock.calls.length, 1);
  t.diagnostic(JSON.stringify({ killedHelper: true, firstFallbackBodyReads: 3, elapsedMs, staleHits: 0, newHits: 1 }));
});

// Read an ASCII line so marker paths survive the Windows console's active code page.
const lockerScript = `
  $ErrorActionPreference = 'Stop'
  [Console]::WriteLine('ready')
  $encoded = [Console]::ReadLine()
  if ($null -eq $encoded) { exit 0 }
  $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
  $f = [IO.File]::Open($path,'Open','Read','ReadWrite')
  try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $f.Dispose() }
`;

/** Start the locker outside the fixture's spawn mock and keep its shutdown observable from birth. */
function startLocker(t: TestContext, script = lockerScript) {
  const locker = childProcess.spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, stdio: 'pipe' });
  const lines = createInterface({ input: locker.stdout });
  let stderr = '';
  const collect = (chunk: string) => { stderr += chunk; };
  locker.stderr.setEncoding('utf8').on('data', collect);
  // Keep errors between handshake phases, even while no line listener is attached.
  let fail!: (error: Error) => void;
  const failure = new Promise<Error>(report => { fail = report; });
  const sources = [locker, locker.stdin, lines, locker.stderr] as const;
  for (const source of sources) source.on('error', fail);
  const closed = new Promise<void>(done => locker.once('close', () => done()));
  const kill = () => { locker.kill(); };
  t.signal.addEventListener('abort', kill, { once: true });

  /** Wait for a full reply line, or explain why the child could not send it. */
  async function waitFor(expected: 'ready' | 'locked') {
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, t.signal, AbortSignal.timeout(4000)]);
    try {
      const result = await Promise.race([once(lines, 'line', { signal }), failure, closed]);
      if (result instanceof Error) throw result;
      if (!result) {
        throw new Error(`locker exited before ${expected} (code=${locker.exitCode}, signal=${locker.signalCode}): ${stderr.trim()}`);
      }
      assert.equal(result[0], expected);
    } finally {
      cancel.abort();
    }
  }

  /** Send the absolute path only after the monitor has published its marker. */
  function lock(marker: string) {
    locker.stdin.write(Buffer.from(resolve(marker), 'utf8').toString('base64') + '\n');
    return waitFor('locked');
  }

  /** Release by EOF even if fixture setup failed, then join the process and its pipes. */
  async function release() {
    const fallback = setTimeout(kill, 500);
    try {
      locker.stdin.end();
      await closed;
    } finally {
      clearTimeout(fallback);
      t.signal.removeEventListener('abort', kill);
      lines.close();
      locker.stderr.off('data', collect);
      for (const source of sources) source.off('error', fail);
    }
  }
  return { waitFor, lock, release };
}

test('Windows marker locker reports an early exit before locked with its exit code', windows, async t => {
  const locker = startLocker(t, `
    [Console]::WriteLine('ready')
    [void][Console]::ReadLine()
    [Console]::Error.WriteLine('locker probe')
    exit 23
  `);
  try {
    await locker.waitFor('ready');
    await assert.rejects(locker.lock(join(tmpRoot, 'probe')), /locker exited before locked.*code=23.*locker probe/);
  } finally {
    await locker.release();
  }
});

for (const mode of ['idle', 'close'] as const) {
  test(`Windows deny-delete marker survives ${mode} shutdown and is reclaimed after unlock`, windows, async t => {
    const stopWaiting = new AbortController();
    const locker = startLocker(t);
    let runtime: string, root: string, marker: string;
    try {
      // Cold PowerShell startup must finish before the monitor's 3000 ms idle clock starts.
      await locker.waitFor('ready');
      const setup = await fixture(t);
      runtime = setup.runtime;
      const { search, spawn } = setup;
      assert.deepEqual(search('alpha0'), ['record-0']);
      const helper = spawn.mock.calls[0]!.result!;
      // Observe failures immediately, including when lock acquisition fails before we can await close.
      const signal = AbortSignal.any([stopWaiting.signal, t.signal, AbortSignal.timeout(6500)]);
      const exited = once(helper, 'close', { signal }).then(() => undefined, (error: Error) => error);
      root = join(runtime, 'chat', 'memory');
      marker = join(root, fs.readdirSync(root).find(name => name.startsWith('.fence-'))!);
      await locker.lock(marker);
      assert.throws(() => fs.unlinkSync(marker), { code: /^(EPERM|EACCES|EBUSY)$/ });
      const start = performance.now();
      if (mode === 'close') await closeMemoryIndexMonitor(runtime);
      const exitError = await exited;
      if (exitError) throw exitError;
      await closeMemoryIndexMonitor(runtime);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < (mode === 'close' ? 1500 : 5000), `shutdown took ${elapsed} ms`);
      assert.ok(fs.existsSync(marker));
      assert.deepEqual(search('alpha1'), ['record-1']);
      if (mode === 'close') {
        // Outlast the full retry schedule. Final close must still reclaim the exact path.
        await new Promise(resolve => setTimeout(resolve, 2700));
        assert.ok(fs.existsSync(marker));
      }
      t.diagnostic(`${mode}: ${Math.round(elapsed)} ms through helper exit and close with marker locked`);
    } finally {
      stopWaiting.abort();
      await locker.release();
    }
    if (mode === 'idle') {
      const deadline = performance.now() + 3000;
      while (fs.existsSync(marker) && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(fs.existsSync(marker), false, 'idle cleanup reclaims the unlocked marker without another shutdown');
    }
    await closeMemoryIndexMonitor(runtime);
    assert.deepEqual(fs.readdirSync(root).filter(name => /^\.(ack|fence)-/.test(name)), []);
  });
}
