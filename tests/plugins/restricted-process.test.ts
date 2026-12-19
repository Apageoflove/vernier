// Offline acceptance of the Windows AppContainer, task capability and job boundary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import type { OrchestralProcess } from '../../src/plugins/orchestral-media.ts';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import test from 'node:test';

const root = 'E:\\agent\\codex\\tmp\\trutina-plugins';
const program = join(root, 'program'), work = join(root, 'work');
const node = join(program, 'node.exe');

/** Hash installed binaries independently of the preparation script. */
function hash(file: string) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

test('explicit preparation pins the current local Node and compiled host', () => {
  const host = join(program, '.host');
  const pins = JSON.parse(readFileSync(join(host, 'pins.json'), 'utf8'));
  assert.equal(pins.profile, 'Trutina.Plugins.Local.v1');
  assert.match(pins.packageSid, /^S-1-15-2(?:-\d+){7}$/);
  assert.equal(hash(node), hash(process.execPath));
  assert.equal(pins.tools['node.exe'], hash(node));
  assert.equal(pins.tools['ffmpeg.exe'], '3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec');
  assert.equal(pins.tools['ffprobe.exe'], 'f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52');
  for (const name of ['ffmpeg.exe', 'ffprobe.exe']) assert.equal(hash(join(program, name)), pins.tools[name]);
  assert.equal(pins.bridge, hash(join(host, 'plugin-sandbox.exe')));
  assert.equal(pins.source, hash(fileURLToPath(new URL('../../scripts/plugin-sandbox.cs', import.meta.url))));
});

test('release launcher pins the reviewed source hash without needing a scripts folder at runtime', () => {
  const launcher = readFileSync(new URL('../../src/plugins/restricted-process.ts', import.meta.url), 'utf8');
  const source = hash(fileURLToPath(new URL('../../scripts/plugin-sandbox.cs', import.meta.url)));
  assert.ok(launcher.includes(source));
  assert.doesNotMatch(launcher, /scripts\/plugin-sandbox\.cs/);
});

test('only explicit preparation provisions the one dedicated profile and runtime checks its single task capability', () => {
  const source = readFileSync(new URL('../../scripts/plugin-sandbox.cs', import.meta.url), 'utf8');
  const prepare = readFileSync(new URL('../../scripts/prepare-sandbox.ps1', import.meta.url), 'utf8');
  assert.equal(prepare.match(/Trutina\.Plugins\.Local\.v1/g)?.length, 1);
  assert.ok(prepare.includes('CreateAppContainerProfile(') && prepare.includes('DeriveAppContainerSidFromAppContainerName('));
  assert.ok(source.includes('Trutina.Plugins.Local.v1') && source.includes('DeriveCapabilitySidsFromName('));
  assert.ok(source.includes('S-1-16-4096') && source.includes('CreateDesktopW(name,'));
  assert.doesNotMatch(source, /SwitchDesktop\(|SetUserObjectSecurity\(|CreateAppContainerProfile\(|CreateProcessAsUserW\(/);
  assert.doesNotMatch(prepare, /CheckNetIsolation|New-NetFirewallRule|DeleteAppContainerProfile/i);
});

test('restricted binaries require a task-writable directory, hidden desktop and usable Windows loader', async t => {
  const { restrictedLaunch } = await import('../../src/plugins/restricted-process.ts');
  for (const name of ['node.exe', 'ffmpeg.exe', 'ffprobe.exe']) {
    await t.test(name, async () => {
      const cwd = mkdtempSync(join(mkdtempSync(join(work, 'loader-')), 'task-'));
      const launch = spec(cwd, "process.stdout.write('ready')");
      launch.executable = join(program, name);
      if (name !== 'node.exe') launch.args = ['-version'];
      const result = await collect(restrictedLaunch(launch));
      assert.equal(result.code, 0, result.stderr || String(result.signal));
      assert.ok(result.stdout.length > 0);
    });
  }
});

test('native bridge requires three redirected pipes and rejects untrusted paths', () => {
  const cwd = mkdtempSync(join(work, 'no-pipes-'));
  const bridge = join(program, '.host', 'plugin-sandbox.exe');
  for (const [exe, stdio] of [[node, 'ignore'], [process.execPath, 'pipe']] as const) {
    const result = spawnSync(bridge, [exe, cwd, hash(node), '-e', 'process.exit(0)'],
      { stdio, windowsHide: true, timeout: 2500 });
    assert.ifError(result.error);
    assert.equal(result.status, 125);
  }
});

/** Build the same trusted spec shape as the media adapter, without accepting ambient variables. */
function spec(cwd: string, script: string, ...args: string[]): OrchestralProcess {
  return { executable: node, cwd, args: ['-e', script, '--', ...args], env: {}, signal: AbortSignal.timeout(4800) };
}

/** Drain redirected output concurrently so a full stderr pipe cannot hide a failed launch. */
async function collect(child: ChildProcessWithoutNullStreams, input: Buffer = Buffer.alloc(0)) {
  const out: Buffer[] = [], err: Buffer[] = [];
  child.stdout.on('data', data => out.push(data));
  child.stderr.on('data', data => err.push(data));
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');
  child.stdin.end(input);
  const [code, signal] = await closed;
  return { code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() };
}

test('AppContainer loads installed MCP and inline worker modules and handles their first offline request', async t => {
  const { restrictedLaunch } = await import('../../src/plugins/restricted-process.ts');
  for (const adapter of ['sculta', 'inline']) await t.test(adapter, async () => {
    const cwd = mkdtempSync(join(mkdtempSync(join(work, 'module-')), 'task-'));
    const launch = spec(cwd, '');
    const pkg = join(program, 'sculta-3d');
    const requestId = 'a'.repeat(64);
    const mcp = adapter === 'sculta';
    launch.args = mcp ? ['--permission', '--allow-fs-read=' + pkg, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      join(pkg, 'bin', 'sculta-mcp.mjs'), '--root', cwd] :
      ['--disable-warning=ExperimentalWarning', join(program, 'orchestral-worker.mjs'), join(program, 'inline-0.6.0.mjs')];
    const input = mcp ? [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'trutina', version: '1' } } }] :
      [{ v: 1, requestId, seq: 1, kind: 'start', modelId: 'local/offline', prompt: 'offline', seconds: 1 },
        { v: 1, requestId, seq: 2, kind: 'asset', assetId: 'b'.repeat(64) }];
    const result = await collect(restrictedLaunch(launch), Buffer.from(input.map(x => JSON.stringify(x)).join('\n') + '\n'));
    assert.equal(result.code, 0, result.stderr || String(result.signal));
    const messages = result.stdout.toString().trim().split('\n').map(s => JSON.parse(s));
    if (mcp) assert.equal(messages[0].result.serverInfo.name, 'sculta-mcp');
    else assert.deepEqual(messages.map(m => m.kind), ['dispatch', 'done']);
  });
});

test('the restricted token reads stdin and its own files, preserving binary stdio and quoted arguments', async () => {
  const { restrictedLaunch, workRoot, programRoot } = await import('../../src/plugins/restricted-process.ts');
  assert.equal(programRoot, program);
  assert.equal(workRoot, work);
  const cwd = mkdtempSync(join(mkdtempSync(join(work, 'scene-')), 'mcp-'));
  const data = Buffer.alloc(170000, 0xff);
  data[0] = 0;
  const args = ['', 'two words', 'a\\b"c', '末尾\\', '%PATH% & more'];
  const result = await collect(restrictedLaunch(spec(cwd, [
    "const fs = require('node:fs')",
    "const input=[]",
    "process.stdin.on('data',b=>input.push(b)).on('end',()=>{fs.writeFileSync('inside.bin',Buffer.concat(input));process.stdout.write(fs.readFileSync('inside.bin'))})",
    "fs.writeFileSync(require('node:path').join(process.env.TEMP,'proof'),'local',{flag:'wx'})",
    "process.stderr.write(JSON.stringify([process.cwd(),process.env.TEMP,process.env.TMP,process.env.TMPDIR,process.env.HOME,process.env.PATH,process.argv.slice(1),!!process.permission]))",
  ].join(';'), ...args)), data);
  assert.equal(result.code, 0, result.stderr || String(result.signal));
  assert.deepEqual(result.stdout, data);
  // Windows redirects TEMP/TMP beneath the supplied LOCALAPPDATA when it builds the AppContainer environment.
  const temp = join(cwd, 'Packages', 'trutina.plugins.local.v1', 'AC', 'Temp');
  assert.deepEqual(JSON.parse(result.stderr), [cwd, temp, temp, cwd, cwd, null, args, true]);
  assert.equal(readFileSync(join(temp, 'proof'), 'utf8'), 'local');
  assert.deepEqual(readFileSync(join(cwd, 'inside.bin')), data);
});

test('reject aliases, unknown executables, invalid cwd, environment injection and pre-aborted launches synchronously', async () => {
  const { restrictedLaunch } = await import('../../src/plugins/restricted-process.ts');
  const valid = spec(mkdtempSync(join(work, 'invalid-')), 'process.exit(0)');
  const invalidSpecs: Partial<OrchestralProcess>[] = [
    { cwd: work }, { cwd: program }, { cwd: work + '\\..\\work' }, { cwd: valid.cwd + ':stream' },
    { executable: process.execPath }, { executable: node + ':data' }, { executable: join(program,'.host','plugin-sandbox.exe') },
    { args: ['a\0b'] }, { env: { NODE_OPTIONS: '--version' } }, { env: { HOME: work } },
  ];
  for (const invalid of invalidSpecs) assert.throws(() => restrictedLaunch({ ...valid, ...invalid }), /isolation_required/);
  assert.throws(() => restrictedLaunch({ ...valid, signal: AbortSignal.abort() }), /cancelled/);
});

test('Windows denies cross-task and hidden-host access even with the fixture paths granted by Node', async () => {
  const { restrictedLaunch } = await import('../../src/plugins/restricted-process.ts');
  const parent = mkdtempSync(join(work, 'acl-'));
  const a = mkdtempSync(join(parent, 'a-')), b = mkdtempSync(join(parent, 'b-'));
  const seed = await collect(restrictedLaunch(spec(b, "require('node:fs').writeFileSync('private.txt','sentinel')")));
  assert.equal(seed.code, 0, seed.stderr);
  const denied = spec(a, [
    "const fs=require('node:fs'), [file,out,host]=process.argv.slice(1)",
    "const attempt=fn=>{try {fn();return 'allowed'} catch(e){return e.code}}",
    "fs.writeFileSync('own.txt','own')",
    "process.stdout.write(JSON.stringify([fs.readFileSync('own.txt','utf8'),process.permission.has('fs.read',file),process.permission.has('fs.write',out),attempt(()=>fs.readFileSync(file)),attempt(()=>fs.writeFileSync(out,'bad',{flag:'wx'})),attempt(()=>fs.readFileSync(host))]))",
  ].join(';'), join(b, 'private.txt'), join(b, 'forbidden.txt'), join(program, '.host', 'pins.json'));
  // Isolate the kernel ACL decision from Node's ERR_ACCESS_DENIED. Only these two temporary test directories are involved.
  // Use exact file names because Node cannot stat a foreign directory to expand it into a subtree grant.
  denied.args.unshift('--allow-fs-read=' + join(b, 'private.txt'), '--allow-fs-write=' + join(b, 'forbidden.txt'));
  const result = await collect(restrictedLaunch(denied));
  assert.equal(result.code, 0, result.stderr);
  const [own, canRead, canWrite, ...errors] = JSON.parse(result.stdout.toString());
  assert.deepEqual([own, canRead, canWrite], ['own', true, true], result.stdout.toString());
  for (const error of errors) assert.match(error, /^(EACCES|EPERM)$/);
  assert.equal(readFileSync(join(b, 'private.txt'), 'utf8'), 'sentinel');
  assert.equal(existsSync(join(b, 'forbidden.txt')), false);
  const alias = join(parent, 'alias');
  symlinkSync(a, alias, 'junction');
  assert.throws(() => restrictedLaunch(spec(alias, 'process.exit(0)')), /isolation_required/);
});

test('the AppContainer cannot connect to a known live loopback socket, without external traffic', async t => {
  const { restrictedLaunch } = await import('../../src/plugins/restricted-process.ts');
  let hits = 0;
  const listener = createServer(socket => { hits++; socket.end(); });
  t.after(() => { listener.close(); });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  const control = connect(port, '127.0.0.1');
  control.resume();
  await once(control, 'close');
  assert.equal(hits, 1);
  const cwd = mkdtempSync(join(work, 'network-'));
  const result = await collect(restrictedLaunch(spec(cwd, [
    "const socket=require('node:net').connect(+process.argv[1],'127.0.0.1')",
    "socket.once('connect',()=>{socket.destroy();process.exitCode=42})",
    "socket.once('error',e=>process.stdout.write(e.code))",
  ].join(';'), String(port))));
  assert.equal(result.code, 0, result.stderr || String(result.signal));
  // A dropped loopback SYN produces an OS ETIMEDOUT. Only an actual socket error counts, never a killed child.
  assert.match(result.stdout.toString(), /^(EACCES|EPERM|ETIMEDOUT)$/);
  assert.equal(hits, 1);
  const after = connect(port, '127.0.0.1');
  after.resume();
  await once(after, 'close');
  assert.equal(hits, 2);
});

test('abort closes the sole job handle and kills the live Node member before its delayed write', async () => {
  const { restrictedLaunch } = await import('../../src/plugins/restricted-process.ts');
  const controller = new AbortController();
  const cwd = mkdtempSync(join(work, 'abort-'));
  const launch = spec(cwd, "process.stdout.write(String(process.pid));setTimeout(()=>require('node:fs').writeFileSync('late','x'),2000)");
  launch.signal = AbortSignal.any([controller.signal, launch.signal]);
  const child = restrictedLaunch(launch);
  const closed = collect(child);
  const [first] = await Promise.race([once(child.stdout, 'data'), closed.then(result => { throw Error(result.stderr || 'early_exit'); })]);
  const pid = Number(first.toString());
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== child.pid);
  process.kill(pid, 0);
  controller.abort();
  const result = await closed;
  assert.equal(result.signal, 'SIGKILL');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(existsSync(join(cwd, 'late')), false);
});

test('a live task cannot share its writable cwd with a second launch, and sequential reuse still works', async () => {
  const { restrictedLaunch } = await import('../../src/plugins/restricted-process.ts');
  const cwd = mkdtempSync(join(work, 'exclusive-'));
  const first = restrictedLaunch(spec(cwd, "process.stdout.write('ready');process.stdin.resume()"));
  const ready = once(first.stdout, 'data');
  const done = once(first, 'close');
  first.stderr.resume();
  try {
    await Promise.race([ready, done.then(() => { throw Error('first process exited prematurely'); })]);
    const second = await collect(restrictedLaunch(spec(cwd, "require('node:fs').writeFileSync('overlap','bad')")));
    assert.equal(second.code, 125);
    assert.equal(existsSync(join(cwd, 'overlap')), false);
  } finally { first.stdin.end(); await done; }
  const next = await collect(restrictedLaunch(spec(cwd, "require('node:fs').writeFileSync('next','good')")));
  assert.equal(next.code, 0, next.stderr);
  assert.equal(readFileSync(join(cwd, 'next'), 'utf8'), 'good');
});
