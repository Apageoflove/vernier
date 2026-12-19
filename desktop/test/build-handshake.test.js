// Prove that a pending build cannot start work or expose its launcher secrets before confirmation.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { BackendManager, confirmLaunch, managedScratch } = require('../backend');
const { verifyDesktopBuild } = require('../backend');
const bin = path.resolve(__dirname, '../../src/cli.ts');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** Keep launcher state and the entire backend fixture under the authorized test root. */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.HARNESS_TEST_TMP || os.tmpdir(), 'launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const nonce = '1'.repeat(32), buildId = '2'.repeat(64), receipt = path.join(root, nonce + '.json');
  return { root, nonce, buildId, receipt };
}

test('managed packages put temporary data on E while keeping the conversation database at its original location', () => {
  const manager = new BackendManager({ platform:'win32',execPath:'F:/app/trutina.exe',cliPath:'F:/app/cli.ts',
    appRoot:'F:/app/resources',dataRoot:'F:/existing',env:{ TEMP:'C:/untrusted',TRUTINA_BUILD_ID:'1'.repeat(64) } });
  assert.equal(manager.runtime,'F:\\existing\\runtime');
  const env = manager.env();
  assert.equal(env.TRUTINA_RUNTIME_SCRATCH,'E:\\agent\\codex\\tmp\\trutina-desktop\\backend');
  for (const key of ['TMP','TEMP','TMPDIR']) assert.equal(env[key],env.TRUTINA_RUNTIME_SCRATCH+'\\temp');
  assert.ok(manager.readyTimeoutMs>120000);
  const regular = new BackendManager({platform:'win32',execPath:'f',cliPath:'x',dataRoot:'F:/existing',
    env:{ TRUTINA_RUNTIME_SCRATCH:'C:/untrusted' }});
  assert.equal(regular.env().TRUTINA_RUNTIME_SCRATCH,undefined);
});

/** Allocate a never-reused test profile using the same fixed Windows namespace as the probe. */
function trialFixture() {
  const root = 'E:\\agent\\codex\\tmp\\trutina-trial-' + require('node:crypto').randomBytes(16).toString('hex');
  fs.mkdirSync(root);
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  const dataRoot = path.join(profile, 'trutina-data');
  const env = { TRUTINA_BUILD_ID: 'b'.repeat(64), PORTABLE_EXECUTABLE_DIR: profile };
  return { root, profile, dataRoot, env, scratch: path.join(root, 'scratch') };
}

test('trial scratch follows only the exact isolated profile and never the normal cache', () => {
  const { root, profile, dataRoot, env, scratch } = trialFixture();
  const options = { platform: 'win32', appRoot: 'F:/app/resources', dataRoot, env };
  assert.equal(managedScratch('win32', env, options.appRoot), scratch);
  const manager = new BackendManager(options);
  assert.equal(manager.env().TRUTINA_RUNTIME_SCRATCH, path.join(scratch, 'backend'));
  assert.equal(manager.env().TMP, path.join(scratch, 'backend', 'temp'));
  assert.equal(manager.readyTimeoutMs, 150000);
  assert.equal(new BackendManager({ ...options, readyTimeoutMs: 321 }).readyTimeoutMs, 321);
  assert.equal(new BackendManager({ dataRoot: 'F:/existing' }).readyTimeoutMs, 90000);
  for (const bad of [profile.toUpperCase(), profile.replaceAll('\\', '/'), profile + '\\', root + 'a\\profile',
    profile.replace('E:', 'F:'), profile + '\\..\\profile', root + '\\other', profile + '\n']) {
    assert.throws(() => managedScratch('win32', { ...env, PORTABLE_EXECUTABLE_DIR: bad }, options.appRoot), /试验/);
  }
  assert.throws(() => managedScratch('win32', { PORTABLE_EXECUTABLE_DIR: profile }, options.appRoot), /试验/);
  assert.throws(() => new BackendManager({ ...options, dataRoot: 'F:/existing' }), /试验/);
  assert.throws(() => new BackendManager({ ...options, env: { TRUTINA_BUILD_ID: env.TRUTINA_BUILD_ID } }), /试验/);
  for (const overrides of [
    { TRUTINA_RUNTIME_SCRATCH: 'E:\\agent\\codex\\tmp\\trutina-desktop\\backend' },
    { PORTABLE_EXECUTABLE_DIR: 'F:\\existing', TRUTINA_RUNTIME_SCRATCH: path.join(scratch, 'backend') },
    { HARNESS_DATA_ROOT: 'F:\\existing' },
  ]) assert.throws(() => managedScratch('win32', { ...env, ...overrides }, options.appRoot), /试验/);
  const linked = trialFixture();
  fs.symlinkSync(profile, linked.dataRoot, 'junction');
  assert.throws(() => managedScratch('win32', linked.env, options.appRoot), /试验/);
  fs.symlinkSync(profile, scratch, 'junction');
  assert.throws(() => managedScratch('win32', env, options.appRoot), /试验/);
});

/** Stop after prepareRuntime, before importing the workbench or starting a server. */
function probeRuntime(f, runtime, scratch, changes = {}) {
  const probe = [
    "import { main } from './src/cli.ts';",
    "let requests = 0; globalThis.fetch = async () => { requests++; throw Error('inert fake transport'); };",
    "try { await main(['--runtime',process.argv[1],'workbench','--invalid-test-option']); }",
    "catch (e) {",
    "  if (e.message === 'workbench accepts --open') await globalThis.fetch('http://127.0.0.1:1/v1/models').catch(() => {});",
    "  console.log(JSON.stringify({ error: e.message, temp: process.env.TEMP, cache: process.env.XDG_CACHE_HOME,",
    "    scratch: process.env.TRUTINA_RUNTIME_SCRATCH, requests }));",
    "}",
  ].join('\n');
  const run = require('node:child_process').spawnSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', probe, runtime], {
      cwd: path.resolve(__dirname, '../..'), windowsHide: true, timeout: 5000, encoding: 'utf8',
      env: { ...process.env, ...f.env, HARNESS_DATA_ROOT: f.dataRoot, HARNESS_DESKTOP: '1',
        TRUTINA_RUNTIME_SCRATCH: scratch, HARNESS_MAGPIE_URL: 'http://127.0.0.1:1', ...changes },
    });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  return JSON.parse(run.stdout);
}

test('trial CLI derives scratch from the canonical runtime and blocks cross-profile cleanup before writes', () => {
  const f = trialFixture(), other = trialFixture();
  const runtime = path.join(f.dataRoot, 'runtime');
  const scratch = path.join(f.scratch, 'backend'), wrong = path.join(other.scratch, 'backend');
  for (const dir of [runtime, scratch, wrong]) fs.mkdirSync(dir, { recursive: true });
  const ok = probeRuntime(f, runtime, scratch);
  assert.equal(ok.error, 'workbench accepts --open');
  assert.equal(ok.temp, path.join(scratch, 'temp'));
  assert.equal(ok.cache, path.join(scratch, 'cache'));
  assert.equal(ok.scratch, undefined);
  assert.equal(ok.requests, 0, 'offline trial must block even the initial catalog request');
  for (const [requested, supplied, env] of [
    [runtime, wrong], [runtime, ''], [runtime, scratch.toUpperCase()],
    [runtime, scratch, { PORTABLE_EXECUTABLE_DIR: other.profile }],
    [runtime, scratch, { TRUTINA_BUILD_ID: 'invalid' }],
    [runtime, scratch, { HARNESS_MAGPIE_URL: undefined }],
    [runtime, scratch, { HARNESS_MAGPIE_URL: 'http://127.0.0.1:2' }],
    [runtime + '\\..\\runtime', scratch], [runtime + '-other', scratch],
  ]) assert.match(probeRuntime(f, requested, supplied, env).error, /试验/);
  assert.deepEqual(fs.readdirSync(wrong), []);
  assert.equal(fs.existsSync(runtime + '-other'), false);
  const linked = trialFixture();
  fs.symlinkSync(f.scratch, linked.scratch, 'junction');
  const target = path.join(linked.dataRoot, 'runtime');
  fs.mkdirSync(target, { recursive: true });
  assert.match(probeRuntime(linked, target, path.join(linked.scratch, 'backend')).error, /试验|symlink/);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('restarts recheck components without replaying a launch or accepting a changed backend', async t => {
  const spec = fixture(t);
  const shell = digest('shell'), renderer = digest('page');
  const probe = { backend: digest('engine'), entry: Buffer.from('page').toString('base64') };
  const verify = verifyDesktopBuild(spec, () => shell, async bytes => digest(bytes));
  const pending = verify(probe);
  await new Promise(resolve => setImmediate(resolve));
  fs.writeFileSync(spec.receipt + '.ready', JSON.stringify({ buildId: spec.buildId, nonce: spec.nonce }));
  const result = await pending;
  assert.deepEqual(result, { buildId: spec.buildId, shell, renderer, backend: probe.backend });
  assert.deepEqual(await verify(probe), result);
  await assert.rejects(verify({ ...probe, backend: digest('other') }), /已变化/);
  await assert.rejects(verify({ ...probe, entry: '!' }), /工作台/);
  const bad = verifyDesktopBuild(fixture(t), () => shell, async () => digest('other'));
  await assert.rejects(bad(probe), /工作台/);
});

test('no receipt path or nonce is inherited by a tool or backend', t => {
  const { root, buildId, nonce, receipt } = fixture(t);
  const backend = new BackendManager({ dataRoot: root, env: {
    TRUTINA_BUILD_ID: buildId, TRUTINA_BOOT_NONCE: nonce, TRUTINA_BOOT_RECEIPT: receipt,
  } });
  assert.equal(backend.env().TRUTINA_BOOT_RECEIPT, undefined);
  assert.equal(backend.env().TRUTINA_BOOT_NONCE, undefined);
});

test('receipt binds the caller, all three components and a fresh confirmation', async t => {
  const spec = fixture(t);
  const hashes = { shell: digest('shell'), backend: digest('server'), renderer: digest('page') };
  await assert.rejects(confirmLaunch({ ...spec, receipt: path.join(spec.root, 'other.json') }, hashes), /回执/);
  await assert.rejects(confirmLaunch(spec, { ...hashes, renderer: '' }), /摘要/);
  const pending = confirmLaunch(spec, hashes, 1500);
  const { buildId, nonce } = spec;
  assert.deepEqual(JSON.parse(fs.readFileSync(spec.receipt)), { buildId, nonce, ...hashes });
  fs.writeFileSync(spec.receipt + '.ready', JSON.stringify({ buildId, nonce }));
  await pending;
  await assert.rejects(confirmLaunch(spec, hashes), /回执|存在|EEXIST/);
  const other = fixture(t);
  const mismatch = confirmLaunch(other, hashes, 1000);
  fs.writeFileSync(other.receipt + '.ready', JSON.stringify({ nonce, buildId: '0'.repeat(64) }));
  await assert.rejects(mismatch, /确认/);
});

test('real CLI emits the frozen renderer bytes and engine hash before initializing the profile', { timeout: 10000 }, async t => {
  const { root, buildId } = fixture(t);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', bin, '--runtime', path.join(root, 'runtime'), 'workbench'], {
    env: { ...process.env, HARNESS_DESKTOP: '1', HARNESS_DATA_ROOT: root, TRUTINA_BUILD_ID: buildId, TRUTINA_PROBE: '1' },
    windowsHide: true, timeout: 6000, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  child.stderr.resume();
  const lines = readline.createInterface({ input: child.stdout });
  const first = await Promise.race([once(lines, 'line').then(([line]) => line), exited.then(() => '')]);
  if (!first.startsWith('TRUTINA_PROBE ')) {
    child.kill(); await exited;
    assert.fail('CLI did not block for build confirmation');
  }
  const report = JSON.parse(first.slice('TRUTINA_PROBE '.length));
  assert.equal(report.backend, digest(fs.readFileSync(path.join(path.dirname(bin), 'chat/engine.ts'))));
  assert.deepEqual(Buffer.from(report.entry, 'base64'), fs.readFileSync(path.join(path.dirname(bin), '../workbench/index.html')));
  assert.equal(fs.existsSync(path.join(root, 'runtime/chat')), false);
  child.stdin.end('invalid\n');
  assert.notEqual((await exited)[0], 0);
  assert.equal(fs.existsSync(path.join(root, 'runtime/chat')), false);
});

test('desktop footer only claims verified identity when the shell returns all digests', async () => {
  const script = fs.readFileSync(path.resolve(__dirname, '../../workbench/desktop-bridge.js'), 'utf8');
  const info = { buildId: digest('build'), shell: digest('shell'), renderer: digest('page'), backend: digest('engine') };
  for (const snapshot of [info, { buildId: info.buildId }, null]) {
    const badge = { hidden: true, dataset: {}, setAttribute() {} };
    const document = { getElementById: key => key === 'build-fingerprint' ? badge : null, addEventListener() {} };
    const window = { H: { state: {} }, addEventListener() {}, harnessDesktop: {
      isDesktop: true, buildInfo: async () => snapshot, onOpenConversation() {}, onNewConversation() {},
    } };
    vm.runInNewContext(script, { window, document, setTimeout, clearTimeout });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge.hidden, false);
    if (snapshot === info) {
      assert.ok(badge.textContent.includes(info.buildId.slice(0, 8)));
      assert.ok(badge.title.includes(info.backend));
    } else assert.match(badge.textContent, /未核验/);
  }
});

test('the isolated loading renderer hashes exact bytes and the workbench cannot attest', async () => {
  const ipc = new EventEmitter();
  const events = [];
  ipc.send = (type, ...args) => events.push([type, ...args]);
  const run = protocol => vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), {
    location: { protocol, pathname: '/pages/loading.html' }, process: { platform: 'win32' },
    crypto: require('node:crypto').webcrypto, require: () => ({
      contextBridge: { exposeInMainWorld() {} }, ipcRenderer: ipc,
    }),
  });
  run('http:');
  assert.equal(ipc.listenerCount('shell:entry'), 0);
  run('file:');
  assert.equal(ipc.listenerCount('shell:entry'), 1);
  const bytes = Buffer.from('工作台\r\n');
  await ipc.listeners('shell:entry')[0]({}, 'one', bytes);
  assert.deepEqual(events, [['shell:entry-digest', 'one', digest(bytes)]]);
});

test('a verified backend serves the attested page and exits without forced termination', {timeout: 18000}, async t => {
  const { root, buildId } = fixture(t);
  const backend = new BackendManager({ dataRoot: root, cliPath: bin, execPath: process.execPath,
    maxStartFailures: 1, env: { ...process.env, TRUTINA_BUILD_ID: buildId, HARNESS_MAGPIE_URL: 'http://127.0.0.1:1' } });
  let entry;
  backend.attest = async report => {
    assert.equal(report.backend, digest(fs.readFileSync(path.join(path.dirname(bin), 'chat/engine.ts'))));
    entry = Buffer.from(report.entry, 'base64');
    assert.equal(fs.existsSync(path.join(root, 'runtime/chat')), false);
  };
  const ready = Promise.race([once(backend, 'ready'), once(backend, 'failed').then(([e]) => { throw Error(e.reason); })]);
  backend.start();
  try {
    const [url] = await ready;
    const res = await fetch(new URL('/', url), { signal: AbortSignal.timeout(2000) });
    assert.ok(res.ok);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), entry);
  } finally { assert.equal((await backend.stop()).forced, false); }
});
