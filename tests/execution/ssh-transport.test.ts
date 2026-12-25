/** Isolated stdio loopback for the system SSH contract. No SSH binary or network is used. */
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { duplexPair, PassThrough } from 'node:stream';
import { Script } from 'node:vm';
import { createRequire } from 'node:module';
import { createSshSandboxBackend } from '../../src/execution/ssh-sandbox.ts';
import { test } from 'node:test';
import { createSystemSshTransport, type SshLaunch } from '../../src/execution/ssh-transport.ts';

const config = { host: 'local-test', knownHostsFile: 'E:/test dir/known_hosts', remoteWorkdir: '/srv/work' };

/** Emulate only the external process boundary and record both its arguments and stdin. */
function loopback(reply: (request: any, send: (value: object) => void, close: (code: number) => void) => void) {
  const calls: Array<{ file: string; args: string[]; settings: Parameters<SshLaunch>[2] }> = [];
  const requests: any[] = [];
  const launch: SshLaunch = (file, args, settings) => {
    calls.push({ file, args, settings });
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    // Populate the pipe contract without spawning an SSH process.
    const stdio: ReturnType<SshLaunch>['stdio'] = [stdin, stdout, stderr, undefined, undefined];
    const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio, kill: () => { close(255); return true; } });
    /** End both pipes before reporting the SSH client exit. */
    function close(code: number) {
      stdout.end();
      stderr.end();
      queueMicrotask(() => child.emit('close', code, null));
    }
    stdin.on('data', (bytes) => {
      const request = JSON.parse(bytes.toString());
      requests.push(request);
      queueMicrotask(() => reply(request, value => { stdout.write(JSON.stringify(value) + '\n'); }, close));
    });
    return child;
  };
  return { launch, calls, requests };
}

test('system SSH uses a fixed loopback alias, a single explicit trust store and noninteractive pipes', async () => {
  const wire = loopback((q, send, close) => { send({ op: 'status', jobId: q.jobId, alive: false }); close(0); });
  const options = { ...config, sshPath: 'E:/test/ssh.exe', configFile: 'E:/test dir/ssh_config' };
  const ssh = createSystemSshTransport(options, wire);
  options.host = 'replacement';
  assert.equal(ssh.id, 'ssh:local-test');
  assert.deepEqual(await ssh.attachJob('a'.repeat(32)), { alive: false });
  const { file, args, settings } = wire.calls[0]!;
  assert.equal(file, options.sshPath);
  assert.equal(settings.shell, false);
  assert.equal(settings.windowsHide, true);
  assert.equal(args[args.indexOf('--') + 1], 'local-test');
  assert.equal(args[args.indexOf('-F') + 1], options.configFile);
  for (const option of ['-T', '-a', '-x', 'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no',
    'UserKnownHostsFile="E:/test dir/known_hosts"', 'GlobalKnownHostsFile=none', 'KnownHostsCommand=none',
    'PermitLocalCommand=no', 'ControlPath=none', 'ClearAllForwardings=yes', 'ProxyCommand=none',
    'HostName=127.0.0.1', 'HostKeyAlias=local-test', 'ConnectionAttempts=1', 'VerifyHostKeyDNS=no']) {
    assert.ok(args.includes(option), option);
  }
  assert.equal(wire.requests.length, 1);
  assert.equal(wire.requests[0].op, 'attach');
});

test('unsafe hosts, trust-store expansions and noncanonical roots are rejected before spawn', () => {
  const wire = loopback(() => assert.fail('must not launch'));
  for (const host of ['', '-oProxyCommand=x', 'user@host', 'x y', 'x\ny', 'host;true', '*', 'a'.repeat(256)]) {
    assert.throws(() => createSystemSshTransport({ ...config, host }, wire));
  }
  for (const knownHostsFile of ['', 'none', 'relative', 'E:/x\nfoo', 'E:/a" "x', 'E:/x/%h', 'E:/${HOME}/x', '//host/dir']) {
    assert.throws(() => createSystemSshTransport({ ...config, knownHostsFile }, wire));
  }
  for (const remoteWorkdir of ['/', '.', 'a', '/srv/../etc', '/srv/./work', '/srv/\0']) {
    assert.throws(() => createSystemSshTransport({ ...config, remoteWorkdir }, wire));
  }
  assert.equal(wire.calls.length, 0);
});

test('job selectors are opaque IDs, never arbitrary process IDs, shell text or paths', async () => {
  const wire = loopback(() => assert.fail('must not launch'));
  const ssh = createSystemSshTransport(config, wire);
  for (const id of ['', '1', '-1', '../a', 'x;id', 'a'.repeat(32) + '\n', 'z'.repeat(32)]) {
    await assert.rejects(ssh.attachJob(id), /job/i);
    await assert.rejects(ssh.kill(id), /job/i);
  }
  assert.equal(wire.calls.length, 0);
});

test('handshake records the job before start, streams output and keeps data out of SSH arguments', async () => {
  const starts: string[] = [], chunks: Buffer[] = [];
  const wire = loopback((q, send, close) => {
    if (q.op === 'exec') return send({ op: 'ready', jobId: q.jobId });
    assert.deepEqual(starts, [q.jobId]);
    send({ op: 'data', jobId: q.jobId, data: 'YQ==' });
    send({ op: 'data', jobId: q.jobId, data: 'Yg==' });
    send({ op: 'exit', jobId: q.jobId, exitCode: 255 });
    close(0);
  });
  const ssh = createSystemSshTransport(config, wire);
  const result = await ssh.exec("printf 'secret command'", "Ben's dir", {
    onJobStart: id => starts.push(id), onData: data => chunks.push(data), env: { SECRET: 'credential' },
  });
  assert.match(starts[0]!, /^[a-f0-9]{32}$/);
  assert.deepEqual(result, { jobId: starts[0], exitCode: 255 });
  assert.equal(Buffer.concat(chunks).toString(), 'ab');
  assert.deepEqual(wire.requests.map(q => q.op), ['exec', 'start']);
  assert.equal(wire.requests[0].cwd, "/srv/work/Ben's dir");
  assert.equal(wire.requests[0].command, "printf 'secret command'");
  assert.doesNotMatch(JSON.stringify(wire.calls), /secret command|Ben's dir|credential/);
  assert.doesNotMatch(JSON.stringify(wire.requests), /credential/);
});

test('a disconnect after start probes only that job, never replays a possibly completed operation', async () => {
  for (const alive of [true, false, undefined]) {
    const wire = loopback((q, send, close) => {
      if (q.op === 'exec') return send({ op: 'ready', jobId: q.jobId });
      if (q.op === 'start' || alive === undefined) return close(255);
      send({ op: 'status', jobId: q.jobId, alive, cwd: '/srv/work/sub' });
      close(0);
    });
    const ssh = createSystemSshTransport(config, wire);
    let recorded = '';
    await assert.rejects(ssh.exec('side effect', '.', { onData() {}, onJobStart(id) { recorded = id; } }),
      (error: any) => error.jobId === recorded && error.alive === alive && /禁止重放/.test(error.message));
    assert.deepEqual(wire.requests.map(q => [q.op, q.jobId]), [['exec', recorded], ['start', recorded], ['attach', recorded]]);
  }
});

test('bad responses and out-of-root paths fail closed, with no start on a forged handshake', async () => {
  const wire = loopback((q, send, close) => {
    if (q.op === 'attach') send({ op: 'status', alive: true, jobId: q.jobId, cwd: '/other' });
    else send({ op: 'ready', jobId: 'not-this-job' });
    close(0);
  });
  const ssh = createSystemSshTransport(config, wire);
  await assert.rejects(ssh.exec('pwd', '../work', { onData() {} }));
  await assert.rejects(ssh.exec('pwd', '/srv/work', { onData() {} }), /job/);
  await assert.rejects(ssh.attachJob('a'.repeat(32)), /工作目录/);
  assert.deepEqual(wire.requests.map(q => q.op), ['exec', 'attach']);
});

test('abort and timeout each terminate the same single accepted job, with no retries', async () => {
  for (const kind of ['abort', 'timeout']) {
    const controller = new AbortController();
    const wire = loopback((q, send, close) => {
      if (q.op === 'exec') return send({ op: 'ready', jobId: q.jobId });
      if (q.op === 'start') {
        if (kind === 'abort') controller.abort();
        return;
      }
      send({ op: 'killed', jobId: q.jobId, alive: false });
      close(0);
    });
    const ssh = createSystemSshTransport(config, wire);
    await assert.rejects(ssh.exec('wait', '.', { onData() {}, signal: controller.signal, timeout: 0.05 }), /abort|超时/i);
    const id = wire.requests[0].jobId;
    assert.deepEqual(wire.requests.map(q => [q.op, q.jobId]), [['exec', id], ['start', id], ['kill', id]]);
  }
});

test('a pre-abort never starts SSH and abort during acceptance never commits the command', async () => {
  const wire = loopback((q, send) => { send({ op: 'ready', jobId: q.jobId }); });
  const ssh = createSystemSshTransport(config, wire);
  const controller = new AbortController();
  await assert.rejects(ssh.exec('pwd', '.', { onData() {}, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(wire.calls.length, 0);
  await assert.rejects(ssh.exec('pwd', '.', {
    onData() {}, signal: controller.signal, onJobStart() { controller.abort(); },
  }), { name: 'AbortError' });
  assert.deepEqual(wire.requests.map(q => q.op), ['exec']);
});

test('sandbox passes the resolved directory to the native transport and cancels only once', async () => {
  const controller = new AbortController();
  const wire = loopback((q, send, close) => {
    if (q.op === 'exec') return send({ op: 'ready', jobId: q.jobId });
    if (q.op === 'start') return controller.abort();
    send({ op: 'killed', jobId: q.jobId, alive: false });
    close(0);
  });
  const transport = createSystemSshTransport(config, wire);
  const backend = createSshSandboxBackend({ transport, remoteWorkdir: config.remoteWorkdir });
  await assert.rejects(backend.exec('pwd', 'sub', { signal: controller.signal, onData() {} }), /abort|终止/i);
  assert.deepEqual(wire.requests.map(q => q.op), ['exec', 'start', 'kill']);
  assert.equal(wire.requests[0].command, 'pwd');
  assert.equal(wire.requests[0].cwd, '/srv/work/sub');
  assert.equal(backend.jobs()[0]!.jobId, wire.requests[2].jobId);
});

test('legacy transports retain quoting and a later abort cannot kill a completed job', async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  const backend = createSshSandboxBackend({
    remoteWorkdir: '/srv/test work',
    transport: {
      id: 'ssh:legacy',
      async exec(command, cwd, options) {
        options.onJobStart?.('job-1');
        calls.push(command, cwd);
        return { exitCode: 0, jobId: 'job-1' };
      },
      async kill(id) { calls.push(id); },
      async attachJob() { return { alive: false }; },
    },
  });
  await backend.exec('pwd', "Ben's dir", { signal: controller.signal, onData() {} });
  controller.abort();
  assert.deepEqual(calls, ["cd '/srv/test work/Ben'\"'\"'s dir' && pwd", '/srv/test work']);
});

test('file I/O is binary-safe, rooted, bounded and transported as data rather than shell arguments', async () => {
  const wire = loopback((q, send, close) => {
    send(q.op === 'read' ? { op: 'file', data: 'AP9h' } : { op: 'written' });
    close(0);
  });
  const ssh = createSystemSshTransport(config, wire);
  for (const path of ['.', ' ', '..', '../out', '/srv/work2/x', '/etc/passwd', 'a/../../x', 'a\0b', '..\\x', 'C:/file']) {
    await assert.rejects(ssh.readFile(path));
    await assert.rejects(ssh.writeFile(path, 'forbidden'));
  }
  await assert.rejects(ssh.writeFile('large', Buffer.alloc(8 * 1024 * 1024 + 1)), /大小|上限/);
  assert.equal(wire.calls.length, 0);
  const bytes = Buffer.from([0, 255, 97]);
  await ssh.writeFile("sub/a'$(id)", bytes);
  assert.deepEqual(await ssh.readFile("/srv/work/sub/a'$(id)"), bytes);
  assert.deepEqual(wire.requests.map(q => [q.op, q.path]), [['write', "/srv/work/sub/a'$(id)"], ['read', "/srv/work/sub/a'$(id)"]]);
  assert.equal(wire.requests[0].data, 'AP9h');
  assert.doesNotMatch(JSON.stringify(wire.calls), /AP9h|sub\/a/);
});

test('SSH approval binds a validated version, stale targets never trigger a retry',async()=>{
  const wire=loopback((q,send,close)=>{
    send(q.op==='version'?{op:'version',version:'absent'}:{op:'conflict'});
    close(0);
  });
  const ssh=createSystemSshTransport(config,wire);
  const version=await ssh.version!('report.md');
  assert.equal(version,'absent');
  await assert.rejects(ssh.writeFile('report.md','test',version),/版本已变化/);
  assert.deepEqual(wire.requests.map(q=>q.op),['version','write']);
  assert.equal(wire.requests[1].expectedVersion,version);
  await assert.rejects(ssh.version!('../other'));
  assert.equal(wire.requests.length,2);
});

test('an interrupted write is never retried, and truncated file frames are not returned as bytes', async () => {
  const wire = loopback((q, send, close) => {
    if (q.op === 'read') send({ op: 'file', data: 'not base64' });
    close(q.op === 'write' ? 255 : 0);
  });
  const ssh = createSystemSshTransport(config, wire);
  await assert.rejects(ssh.writeFile('result', 'text'), /禁止重放/);
  await assert.rejects(ssh.readFile('result'), /数据/);
  assert.deepEqual(wire.requests.map(q => q.op), ['write', 'read']);
});

test('the shipped helper authenticates controls and signals its own group in an isolated loopback', async () => {
  const require = createRequire(import.meta.url);
  const kills: number[] = [], launches: string[] = [];
  const jobId = '9'.repeat(32);
  const wire = loopback((q, send, close) => { send({ op: 'status', jobId: q.jobId, alive: false }); close(0); });
  await createSystemSshTransport(config, wire).attachJob(jobId);
  const command = wire.calls[0]!.args.at(-1)!;
  const program = new Script(command.slice(command.indexOf("'") + 1, -1).replaceAll("'\"'\"'", "'"));
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), pid: 512, exitCode: null, signalCode: null,
  });
  let address = '', accept: (peer: any) => void;
  /** Use an in-memory pair instead of listening on a real socket. */
  function connect(opts: { path: string }, ready: () => void) {
    assert.equal(opts.path, address);
    const [client, peer] = duplexPair();
    accept(Object.assign(peer, { setTimeout() {} }));
    queueMicrotask(ready);
    return client;
  }
  const net = {
    connect,
    createServer(handler: typeof accept) {
      accept = handler;
      return Object.assign(new EventEmitter(), {
        listen(opts: { path: string }, done: () => void) { address = opts.path; done(); },
        close() { address = ''; },
      });
    },
  };
  const published: string[] = [];
  const fs = {
    constants: { O_NOFOLLOW: 8, O_RDONLY: 1, O_DIRECTORY: 2, O_NONBLOCK: 16, O_WRONLY: 32, O_CREAT: 64, O_EXCL: 128 },
    openSync(path: string, flags: number) {
      assert.equal(flags & 8, 8);
      if (path.endsWith('/link')) throw Error('symlink');
      return 12;
    },
    closeSync() {},
    fstatSync() { return { size: 2, nlink: 1, isFile: () => true }; },
    readSync(_fd: number, bytes: Buffer) { return bytes.write('ok'); },
    lstatSync(path: string) { return path.endsWith('/link') ? { nlink: 1, isFile: () => false } : undefined; },
    writeFileSync(_fd: number, bytes: Buffer) { assert.equal(bytes.toString(), 'ok'); },
    fsyncSync() {},
    renameSync(from: string, to: string) {
      assert.match(from, /^\/proc\/self\/fd\/12\/\.trutina-[0-9a-f]{32}$/);
      published.push(to);
    },
  };
  /** Run the static remote program with no actual filesystem, shell or network access. */
  async function run(op: string, cwd = config.remoteWorkdir,expectedVersion?:string) {
    const stdin = new PassThrough(), stdout = new PassThrough();
    const frames: any[] = [];
    let failure = false;
    const modules: Record<string, unknown> = {
      'node:fs': fs, 'node:net': net, 'node:crypto': require('node:crypto'), 'node:readline': require('node:readline'),
      'node:path': require('node:path'),
      'node:child_process': { spawn(_file: string, args: string[], settings: any) {
        assert.equal(settings.detached, true);
        launches.push(args[1]!);
        return child;
      } },
    };
    stdout.on('data', chunk => {
      const frame = JSON.parse(chunk.toString());
      frames.push(frame);
      if (frame.op === 'ready') stdin.end(JSON.stringify({ op: 'start', jobId }) + '\n');
    });
    const done = program.runInNewContext({
      Buffer, clearTimeout, setTimeout, require: (key: string) => modules[key],
      process: {
        platform: 'linux', stdin, stdout, on() {}, getuid: () => 42, chdir() {},
        kill(pid: number, signal: string) { assert.equal(signal, 'SIGKILL'); kills.push(pid); },
        exit() { failure = true; },
      },
    }, { timeout: 1000 });
    stdin.write(JSON.stringify({ op, host: config.host, root: config.remoteWorkdir, cwd, command: 'only-once',
      ...(['read','write','version'].includes(op) ? { path: cwd, data: 'b2s=', expectedVersion } : { jobId }) }) + '\n');
    if (op !== 'exec') stdin.end();
    await done;
    await new Promise(resolve => setImmediate(resolve));
    return { frames, failure };
  }
  for (const operation of ['read', 'write']) {
    for (const path of ['/etc/out', '/srv/work/../out', '/srv/work/link', '/srv/work/link/data']) {
      assert.equal((await run(operation, path)).failure, true, operation + ' ' + path);
    }
  }
  assert.deepEqual(published, []);
  assert.equal((await run('version','/srv/work/data')).frames[0].version,'absent');
  assert.equal((await run('write','/srv/work/data','stale')).frames[0].op,'conflict');
  assert.deepEqual(published, []);
  assert.equal((await run('read', '/srv/work/data')).frames[0].data, 'b2s=');
  assert.equal((await run('write', '/srv/work/data')).frames[0].op, 'written');
  assert.deepEqual(published, ['/proc/self/fd/12/data']);
  assert.equal((await run('exec', '/srv/work/link')).failure, true);
  const job = await run('exec');
  assert.deepEqual(launches, ['only-once']);
  assert.equal(job.frames[0].jobId, jobId);
  child.stdout.write(Buffer.from('ok'));
  assert.equal(job.frames[1].data, 'b2s=');
  const forged = connect({ path: address }, () => forged.write('kill\n'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(kills, [], 'knowing a socket address alone must not grant control');
  assert.equal((await run('attach')).frames[0].alive, true);
  assert.equal((await run('kill')).frames[0].op, 'killed');
  assert.deepEqual(kills, [-512]);
  child.emit('close', null);
  assert.equal(job.frames.at(-1).op, 'exit');
  assert.equal(address, '');
  assert.deepEqual(launches, ['only-once']);
});

test('a deaf legacy transport remains bounded and attach retries just once for the same job', async () => {
  const attempts: string[] = [];
  const controller = new AbortController();
  const backend = createSshSandboxBackend({ remoteWorkdir: config.remoteWorkdir, killGraceMs: 30, attachRetryMs: 0,
    transport: {
      id: 'ssh:legacy',
      async exec(_command, _cwd, options) {
        options.onJobStart?.('job-deaf');
        return new Promise<never>(() => {});
      },
      async kill() { return new Promise<never>(() => {}); },
      async attachJob(id) { attempts.push(id); throw Error('lost'); },
    },
  });
  const run = backend.exec('pwd', '.', { signal: controller.signal, onData() {} });
  controller.abort();
  await assert.rejects(run, /远端进程组已终止/);
  assert.deepEqual(await backend.attachJob('job-deaf'), { alive: false, jobId: 'job-deaf' });
  assert.deepEqual(attempts, ['job-deaf', 'job-deaf']);
});

test('cancellation while recovering a lost result still targets the original job', async () => {
  const controller = new AbortController();
  const wire = loopback((q, send, close) => {
    if (q.op === 'exec') return send({ op: 'ready', jobId: q.jobId });
    if (q.op === 'start') return close(255);
    if (q.op === 'attach') {
      controller.abort();
      send({ op: 'status', jobId: q.jobId, alive: true, cwd: config.remoteWorkdir });
    } else send({ op: 'killed', jobId: q.jobId, alive: false });
    close(0);
  });
  const ssh = createSystemSshTransport(config, wire);
  await assert.rejects(ssh.exec('wait', '.', { onData() {}, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(wire.requests.map(q => q.op), ['exec', 'start', 'attach', 'kill']);
  assert.equal(new Set(wire.requests.map(q => q.jobId)).size, 1);
});

test('lost acknowledgement of a cancellation is never reported as confirmed', async () => {
  const controller = new AbortController();
  const wire = loopback((q, send, close) => {
    if (q.op === 'exec') return send({ op: 'ready', jobId: q.jobId });
    if (q.op === 'start') return controller.abort();
    if (q.op === 'kill') return close(255);
    send({ op: 'status', jobId: q.jobId, alive: true, cwd: config.remoteWorkdir });
    close(0);
  });
  const ssh = createSystemSshTransport(config, wire);
  await assert.rejects(ssh.exec('wait', '.', { onData() {}, signal: controller.signal }),
    (error: any) => error.jobId === wire.requests[0].jobId && error.alive === true && /终止未确认/.test(error.message));
  assert.deepEqual(wire.requests.map(q => q.op), ['exec', 'start', 'kill', 'attach']);
  assert.equal(new Set(wire.requests.map(q => q.jobId)).size, 1);
});
