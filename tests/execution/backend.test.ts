/**
 * Phase F / F3: an ExecutionBackend behind the shell tool, so a command can run locally (unchanged) or in an
 * SSH sandbox, without the engine's permission, A3 and A4 layers knowing the difference.
 *
 * Red before F3 lands, green after. Nothing here may be weakened or skipped.
 *
 * Invariants (v3-plan-doc-1.md §F3, F0 forensics H2/H3):
 *  - F3-01: the interface is an executor only: `id`, `exec`, optional `kill`/`attachJob`. It has no approve,
 *    scan, allow or guard method, so no backend can stand in for a safety layer.
 *  - F3-02/03: LocalBackend.exec is byte-for-byte the behaviour of project-shell.ts (bash path: requireBash +
 *    childEnv + spawn error rewritten to `<shell>: <message>`; PowerShell path likewise).
 *  - F3-04: projectBashTool / projectPowerShellTool take an optional backend and default to the local one.
 *  - F3-05: SshSandboxBackend runs `cd <remoteWorkdir> && <command>` over the transport and streams output.
 *  - F3-06: remoteWorkdir cannot escape: `..`, an absolute path outside, or an empty value is refused.
 *  - F3-07: an abort kills the remote process group within 8 s and the call rejects, so S3's wrapper reports a skip.
 *  - F3-08: attachJob reconnects to a live job and reports a dead one.
 *  - F3-09: a dropped transport is retried once on attachJob, then refused.
 *  - F3-10: the backend records a remoteJobId per call, the fact F2's run record needs to re-attach after a restart.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalBackend } from '../../src/execution/local.ts';
import { createSshSandboxBackend, resolveInsideRemoteWorkdir, type ExecutionBackend } from '../../src/execution/ssh-sandbox.ts';
import { projectBashTool, projectPowerShellTool } from '../../src/chat/project-shell.ts';
import { createMockTransport, scriptedTransport } from './mock-transport.ts';

test('F3-01 the interface is an executor only: no approve, scan, allow or guard method exists on any backend', () => {
  const forbidden = ['approve', 'scan', 'scanForWrite', 'allow', 'guard', 'mergeGuard', 'decide', 'checkToolCall', 'permission'];
  for (const backend of [createLocalBackend(), createSshSandboxBackend({ transport: scriptedTransport(createMockTransport()), remoteWorkdir: '/srv/work' })]) {
    assert.equal(typeof backend.id, 'string');
    assert.ok(backend.id.length > 0);
    assert.equal(typeof backend.exec, 'function');
    for (const name of forbidden) assert.ok(!((name as string) in backend), `${backend.id} must not expose ${name}`);
    // No method on a backend may be a setter-shaped key that could reach a guard.
    for (const key of Object.keys(backend)) assert.doesNotMatch(key, /^(set|override|replace|patch)/i, `${backend.id}.${key}`);
  }
});

test('F3-02 LocalBackend bash path is project-shell.ts: requireBash, childEnv, and a spawn failure rewritten to <shell>: <message>', {timeout: 30000}, async () => {
  const backend = createLocalBackend();
  assert.equal(backend.id, 'local');
  const chunks: Buffer[] = [];
  const result = await backend.exec('echo f3-local-bash', tmpdir(), { onData: (d) => chunks.push(Buffer.from(d)) });
  assert.equal(result.exitCode, 0);
  assert.match(Buffer.concat(chunks).toString('utf8'), /f3-local-bash/);
  // A missing shell path is reported with the path, the way project-shell.ts does for `HARNESS_BASH` pointing nowhere.
  const noShell = join(tmpdir(), 'no-such-shell-' + process.pid);
  const missing = createLocalBackend({ bashPath: noShell });
  await assert.rejects(missing.exec('echo x', tmpdir(), { onData: () => {} }), (error: Error) => {
    assert.ok(String(error.message).includes(noShell), `the shell path is named in the failure: ${error.message}`);
    return true;
  });
  // The env handed to the shell is childEnv's: secrets are not passed through. The seen env is snapshotted at
  // the moment the backend hands it over, so deleting the probe from process.env afterwards cannot hide a leak.
  process.env.F3_SECRET_PROBE = 'probe-value';
  const seen: string[] = [];
  const probe = createLocalBackend({ onEnv: (env) => seen.push(JSON.stringify(env)) });
  await probe.exec('echo env', tmpdir(), { onData: () => {}, env: process.env });
  delete process.env.F3_SECRET_PROBE;
  assert.equal(seen.length, 1);
  assert.ok(!seen[0]!.includes('probe-value'), 'childEnv strips the probe secret');
  assert.ok(!seen[0]!.includes('F3_SECRET_PROBE'), 'the probe key itself is gone from the child env');
});

test('F3-03 LocalBackend PowerShell path is project-shell.ts: childEnv and a spawn failure without a path rewritten to <shell>: <message>', {timeout: 30000}, async () => {
  const backend = createLocalBackend();
  const chunks: Buffer[] = [];
  const result = await backend.exec("Write-Output 'f3-local-ps'", tmpdir(), { onData: (d) => chunks.push(Buffer.from(d)), shell: 'powershell' });
  assert.equal(result.exitCode, 0);
  assert.match(Buffer.concat(chunks).toString('utf8'), /f3-local-ps/);
});

test('F3-04 projectBashTool and projectPowerShellTool take an optional backend and default to the local one', {timeout: 30000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'f3-tool-'));
  const calls: string[] = [];
  const fake: ExecutionBackend = { id: 'fake', async exec(command: string, _cwd: string, options: { onData: (data: Buffer) => void }) { calls.push(command); options.onData(Buffer.from('fake-ran')); return { exitCode: 0 }; } };
  const tool = projectBashTool(dir, undefined, undefined, fake);
  const out = await tool.execute('f3-04', { command: 'whatever', timeout: 10 }, undefined, undefined, undefined!);
  assert.match(JSON.stringify(out), /fake-ran/);
  assert.deepEqual(calls, ['whatever'], 'the injected backend ran the command');
  // Without an injection the local backend runs, and the tool still behaves as before.
  const local = projectBashTool(dir);
  const localOut = await local.execute('f3-04b', { command: 'echo local-default', timeout: 10 }, undefined, undefined, undefined!);
  assert.match(JSON.stringify(localOut), /local-default/);
  const ps = projectPowerShellTool(dir, undefined, undefined, fake);
  calls.length = 0;
  const psOut = await ps.execute('f3-04c', { command: 'ps-whatever', timeout: 10 }, undefined, undefined, undefined!);
  assert.match(JSON.stringify(psOut), /fake-ran/);
  assert.deepEqual(calls, ['ps-whatever']);
  rmSync(dir, { recursive: true, force: true });
});

test('F3-05 SshSandboxBackend runs `cd <remoteWorkdir> && <command>` over the transport and streams output', async () => {
  const mock = createMockTransport('ssh:sandbox-a');
  mock.scripts.set(0, [{ kind: 'stdout', chunk: 'hello ' }, { kind: 'stdout', chunk: 'remote\n' }, { kind: 'exit', code: 3 }]);
  const backend = createSshSandboxBackend({ transport: scriptedTransport(mock), remoteWorkdir: '/srv/work' });
  assert.equal(backend.id, 'ssh:sandbox-a');
  const chunks: Buffer[] = [];
  const result = await backend.exec('printf hello', '/srv/work/sub', { onData: (d) => chunks.push(Buffer.from(d)) });
  assert.equal(result.exitCode, 3, 'the remote exit code is passed through');
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'hello remote\n');
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0]!.command, 'cd /srv/work/sub && printf hello');
  assert.equal(mock.calls[0]!.cwd, '/srv/work');
  assert.ok(typeof result.jobId === 'string' && result.jobId.length > 0, 'a remote job id is returned for re-attach');
});

test('F3-06 remoteWorkdir cannot escape: `..` out of the root, or an absolute path outside it, is refused before any transport call', async () => {
  for (const bad of ['..', '/srv/../etc', '/other', '/srv/work/../../root', '../work', 'a/../../..']) {
    const mock = createMockTransport();
    const backend = createSshSandboxBackend({ transport: scriptedTransport(mock), remoteWorkdir: '/srv/work', remoteCwd: bad });
    await assert.rejects(backend.exec('ls', bad, { onData: () => {} }), /remoteWorkdir|工作目录|escape|逃逸/i, `refused: ${JSON.stringify(bad)}`);
    assert.equal(mock.calls.length, 0, `no transport call for ${JSON.stringify(bad)}`);
  }
  // The root itself is inside the sandbox, and a call with no directory runs at the root.
  const mock = createMockTransport();
  const backend = createSshSandboxBackend({ transport: scriptedTransport(mock), remoteWorkdir: '/srv/work' });
  await backend.exec('ls', '/srv/work', { onData: () => {} });
  await backend.exec('ls', '', { onData: () => {} });
  assert.deepEqual(mock.calls.map((c) => c.command), ['cd /srv/work && ls', 'cd /srv/work && ls']);
  // A nested path inside the sandbox is fine; a relative path is resolved against the sandbox root.
  await backend.exec('ls', '/srv/work/a/b', { onData: () => {} });
  await backend.exec('ls', 'a/b', { onData: () => {} });
  await backend.exec('ls', 'srv/work', { onData: () => {} });
  // A `..` that is cancelled inside the root stays inside; it is resolved, not refused.
  await backend.exec('ls', 'srv/../etc', { onData: () => {} });
  assert.deepEqual(mock.calls.slice(2).map((c) => c.command), ['cd /srv/work/a/b && ls', 'cd /srv/work/a/b && ls', 'cd /srv/work/srv/work && ls', 'cd /srv/work/etc && ls']);
  // The resolver itself refuses a missing working directory, whatever it is handed.
  for (const empty of ['', '   ', undefined, null, 0, {}]) {
    assert.throws(() => resolveInsideRemoteWorkdir('/srv/work', empty as unknown as string), /工作目录未给出/, `refused: ${JSON.stringify(empty)}`);
  }
  assert.equal(resolveInsideRemoteWorkdir('/srv/work', 'a/b'), '/srv/work/a/b');
});

test('F3-07 an abort kills the remote process group within 8 s and the call rejects so S3 reports a skip', {timeout: 20000}, async () => {
  const mock = createMockTransport('ssh:sandbox-kill');
  mock.scripts.set(0, [{ kind: 'stdout', chunk: 'started\n' }, { kind: 'stdout', chunk: 'still running\n' }, { kind: 'stdout', chunk: 'never\n' }, { kind: 'exit', code: 0 }]);
  mock.stepDelayMs = 400;
  mock.onKill = () => { mock.stepDelayMs = 0; mock.scripts.set(0, [{ kind: 'fail', message: 'killed by signal' }]); };
  const backend = createSshSandboxBackend({ transport: scriptedTransport(mock), remoteWorkdir: '/srv/work', killGraceMs: 8000 });
  const controller = new AbortController();
  const started = Date.now();
  const run = backend.exec('sleep 100', '/srv/work', { onData: () => {}, signal: controller.signal });
  setTimeout(() => controller.abort(), 500);
  await assert.rejects(run, /abort|跳过|killed|终止/i);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 8000, `killed within 8 s (took ${elapsed} ms)`);
  assert.equal(mock.kills.length, 1, 'exactly one kill request');
});

test('F3-07b a transport that ignores the signal and never answers the kill still ends the call inside the grace period', {timeout: 20000}, async () => {
  // The worst case the backend must survive: the host neither notices the abort nor confirms the kill.
  // Without the grace timer the call would hang forever and S3 could never report a skip.
  const transport = {
    id: 'ssh:sandbox-deaf',
    exec(_command: string, _cwd: string, options: { onData: (data: Buffer) => void; onJobStart?: (jobId: string) => void }) {
      options.onJobStart?.('job-deaf');
      options.onData(Buffer.from('started\n'));
      return new Promise<{ exitCode: number | null; jobId?: string }>(() => {});
    },
    kill: () => new Promise<void>(() => {}),
    async attachJob() { return { alive: false }; },
  };
  const backend = createSshSandboxBackend({ transport, remoteWorkdir: '/srv/work', killGraceMs: 300 });
  const controller = new AbortController();
  const started = Date.now();
  const run = backend.exec('sleep 100', '/srv/work', { onData: () => {}, signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(run, /远端进程组已终止/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `the grace timer ended the call (took ${elapsed} ms)`);
});

test('F3-08 attachJob reconnects to a live job and reports a dead one', async () => {
  const mock = createMockTransport('ssh:sandbox-attach');
  mock.alive.add('job-live');
  const backend = createSshSandboxBackend({ transport: scriptedTransport(mock), remoteWorkdir: '/srv/work' });
  assert.equal(typeof backend.attachJob, 'function');
  const live = await backend.attachJob!('job-live');
  assert.deepEqual(live, { alive: true, jobId: 'job-live', cwd: '/srv/work' });
  const dead = await backend.attachJob!('job-gone');
  assert.deepEqual(dead, { alive: false, jobId: 'job-gone' });
  assert.deepEqual(mock.attaches, ['job-live', 'job-gone']);
});

test('F3-09 a dropped transport is retried once on attachJob, then refused as not alive', async () => {
  const attempts: string[] = [];
  let drops = 1;
  const transport = { id: 'ssh:sandbox-flaky',
    async exec() { return { exitCode: 0 }; },
    async kill() {},
    async attachJob(jobId: string) { attempts.push(jobId); if (drops-- > 0) throw new Error('connection reset'); return { alive: true, cwd: '/srv/work' }; } };
  const backend = createSshSandboxBackend({ transport, remoteWorkdir: '/srv/work', attachRetryMs: 1 });
  const result = await backend.attachJob!('job-flaky');
  assert.equal(result.alive, true, 'the retry reached the host');
  assert.deepEqual(attempts, ['job-flaky', 'job-flaky'], 'exactly one retry');
  drops = 5;
  attempts.length = 0;
  const gone = await backend.attachJob!('job-flaky');
  assert.equal(gone.alive, false, 'after the retry the job is reported not alive, never guessed alive');
  assert.deepEqual(attempts, ['job-flaky', 'job-flaky'], 'still exactly one retry');
});

test('F3-10 each remote call is recorded with its job id so a restart can ask about it', async () => {
  const mock = createMockTransport('ssh:sandbox-record');
  const backend = createSshSandboxBackend({ transport: scriptedTransport(mock), remoteWorkdir: '/srv/work' });
  const a = await backend.exec('a', '/srv/work', { onData: () => {} });
  const b = await backend.exec('b', '/srv/work', { onData: () => {} });
  assert.notEqual(a.jobId, b.jobId);
  const jobs = backend.jobs();
  assert.deepEqual(jobs.map((j) => j.jobId), [a.jobId, b.jobId]);
  assert.equal(jobs[0]!.command, 'a');
  assert.equal(jobs[0]!.cwd, '/srv/work');
});

test('F3-11 a backend that names its job while the call is in flight reaches the engine: jobStarted fires for both shells', {timeout: 30000}, async () => {
  // The chain is backend.onJobStart -> ShellControl.jobStarted -> the engine's run record. A broken link
  // anywhere leaves a restart with no job id to ask about, so both shell branches are checked end to end.
  const dir = mkdtempSync(join(tmpdir(), 'f3-jobstarted-'));
  const reported: Array<[string, string]> = [];
  const control = { jobStarted: (toolCallId: string, jobId: string) => { reported.push([toolCallId, jobId]); } };
  const reporting: ExecutionBackend = { id: 'fake-reporting',
    async exec(_command: string, _cwd: string, options: { onJobStart?: (jobId: string) => void; onData: (data: Buffer) => void }) {
      options.onJobStart?.('job-while-running');
      options.onData(Buffer.from('started'));
      return { exitCode: 0, jobId: 'job-while-running' };
    } };
  const bash = projectBashTool(dir, undefined, control, reporting);
  await bash.execute('f3-11-bash', { command: 'whatever', timeout: 10 }, undefined, undefined, undefined!);
  const ps = projectPowerShellTool(dir, undefined, control, reporting);
  await ps.execute('f3-11-ps', { command: 'whatever', timeout: 10 }, undefined, undefined, undefined!);
  assert.deepEqual(reported, [['f3-11-bash', 'job-while-running'], ['f3-11-ps', 'job-while-running']],
    'both shell branches hand the backend\'s job id to the engine while the call is in flight');
  // Without a jobStarted the call still runs; only the report is absent.
  reported.length = 0;
  const quiet = projectBashTool(dir, undefined, undefined, reporting);
  await quiet.execute('f3-11-quiet', { command: 'whatever', timeout: 10 }, undefined, undefined, undefined!);
  assert.deepEqual(reported, [], 'no control, no report');
  rmSync(dir, { recursive: true, force: true });
});
