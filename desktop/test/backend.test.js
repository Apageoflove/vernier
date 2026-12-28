'use strict';
/* Test the backend process contract with a local stand-in for the CLI. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { BackendManager, parseReadyLine, redact, backoffDelay } = require('../backend');

const fake = path.join(__dirname, '..', 'dev', 'fake-backend.js');

test('Windows native profile checks every packaged file before launch and allows explicit fallback', (t) => {
  const pkg = require('../package.json');
  const saved = process.argv;
  const original = pkg.vernierNative;
  t.after(() => {
    process.argv = saved;
    if (original === undefined) delete pkg.vernierNative;
    else pkg.vernierNative = original;
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-args-'));
  const manager = new BackendManager({ execPath: 'x', cliPath: path.join(root, 'src', 'cli.ts'), dataRoot: root, platform: 'win32' });
  const standard = manager.args();
  const files = ['rust/target/vernier_node.node', 'rust/target/release/vernier-engine.exe', 'rust/boot.mjs'];
  const pins = {};
  for (const file of files) {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file);
    pins[file] = require('node:crypto').createHash('sha256').update(file).digest('hex');
  }
  pkg.vernierNative = pins;
  assert.deepEqual(manager.args().slice(1, 4), ['--conditions=vernier-rust-fast', '--import',
    require('node:url').pathToFileURL(path.join(root, 'rust/boot.mjs')).href]);
  for (const file of files) {
    pkg.vernierNative = { ...pins, [file]: undefined };
    assert.throws(() => manager.args(), /Native build mismatch/);
    pkg.vernierNative = pins;
    fs.writeFileSync(path.join(root, file), 'different');
    assert.throws(() => manager.args(), /Native build mismatch/);
    fs.writeFileSync(path.join(root, file), file);
  }
  pkg.vernierNative = {};
  process.argv = [...saved, '--vernier-typescript'];
  assert.deepEqual(manager.args(), standard);
});

test('parseReadyLine accepts loopback http only', () => {
  assert.equal(parseReadyLine('HARNESS_READY http://127.0.0.1:5000/#key=abc'), 'http://127.0.0.1:5000/#key=abc');
  assert.equal(parseReadyLine('HARNESS_READY http://localhost:1/'), 'http://localhost:1/');
  assert.equal(parseReadyLine('HARNESS_READY https://127.0.0.1:1/'), null);
  assert.equal(parseReadyLine('HARNESS_READY http://example.com/'), null);
  assert.equal(parseReadyLine('noise HARNESS_READY http://127.0.0.1:1/'), null);
});

test('redact hides tokens and the ready URL', () => {
  assert.equal(redact('open http://127.0.0.1:1/#key=SECRET now'), 'open http://127.0.0.1:1/#key=*** now');
  assert.equal(redact('HARNESS_READY http://127.0.0.1:1/#key=x'), 'HARNESS_READY <url>');
});

test('backoff doubles up to 30s', () => {
  assert.deepEqual([1, 2, 3, 6, 10].map(backoffDelay), [1000, 2000, 4000, 30000, 30000]);
});

test('backend env asks for the stable port, names the app root and protects the system drive off C:', () => {
  const env = (o) => new BackendManager({ execPath: 'x', cliPath: 'y', env: { HARNESS_APP_ROOT: 'inherited' }, ...o }).env();
  const win = env({ dataRoot: 'E:\\Apps\\执衡\\data', platform: 'win32', appRoot: 'E:\\Apps\\执衡\\resources' });
  assert.equal(win.HARNESS_PORT, '17321');
  assert.equal(win.HARNESS_DESKTOP, '1');
  assert.equal(win.HARNESS_APP_ROOT, 'E:\\Apps\\执衡\\resources');
  assert.equal(win.HARNESS_PROTECT_SYSTEM_DRIVE, '1');
  assert.equal(env({ dataRoot: 'D:\\x', platform: 'win32', locationFile: 'E:\\Apps\\执衡\\data\\location.json' }).HARNESS_LOCATION_FILE, 'E:\\Apps\\执衡\\data\\location.json');
  assert.equal(env({ dataRoot: 'D:\\x', platform: 'win32', env: { HARNESS_LOCATION_FILE: 'inherited' } }).HARNESS_LOCATION_FILE, undefined);
  const onC = env({ dataRoot: 'C:\\Users\\u\\AppData\\Roaming\\ZhihengHarness', platform: 'win32' });
  assert.equal(onC.HARNESS_PROTECT_SYSTEM_DRIVE, undefined);
  assert.equal(onC.HARNESS_APP_ROOT, undefined, 'unpackaged runs do not pass an inherited app root on');
  assert.equal(env({ dataRoot: '/home/u/.local/share/zhiheng-harness', platform: 'linux', appRoot: '/opt/x/resources' }).HARNESS_PROTECT_SYSTEM_DRIVE, undefined);
});

test('backend env overrides inherited temp paths using the target platform', () => {
  const env = { TEMP: 'parent-temp', TMP: 'parent-tmp', TMPDIR: 'parent-tmpdir' };
  for (const [platform, dataRoot, expected] of [
    ['win32', 'F:/Trutina data', 'F:\\Trutina data\\runtime\\temp'],
    ['linux', '/var/lib/Trutina data', '/var/lib/Trutina data/runtime/temp'],
  ]) {
    const m = new BackendManager({ execPath: 'x', cliPath: 'y', dataRoot, platform, env });
    const { TEMP, TMP, TMPDIR } = m.env();
    assert.deepEqual({ TEMP, TMP, TMPDIR }, { TEMP: expected, TMP: expected, TMPDIR: expected }, platform);
  }
});

test('the backend log stays bounded within one run and rotates on the next start', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-be-log-'));
  try {
    const m = new BackendManager({ execPath: 'x', cliPath: 'y', dataRoot, logLimit: 1000 });
    for (let run = 0; run < 3; run++) {
      const log = m.openLog();
      for (let i = 0; i < 50; i++) log.write('x'.repeat(99) + '\n');
      log.end('done\n');
      await m.logClosed;
      const size = fs.statSync(m.logFile).size;
      assert.ok(size < 1000 + 200, `run ${run} wrote ${size} bytes`);
    }
    assert.match(fs.readFileSync(m.logFile, 'utf8'), /log limit reached/);
    assert.ok(fs.statSync(m.logFile + '.1').size < 1200);
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }); }
});

function manager(dataRoot, mode, extra = {}) {
  return new BackendManager({
    execPath: process.execPath, cliPath: fake, dataRoot,
    env: { ...process.env, FAKE_BACKEND_MODE: mode }, ...extra,
  });
}

test('starts, reports the ready URL, logs without the token, and exits when stdin closes', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-be-'));
  try {
    const runtimeTemp = path.join(dataRoot, 'runtime', 'temp');
    let tempExistedAtSpawn;
    const m = manager(dataRoot, 'ok', {
      // Check the directory at the spawn boundary, before the child can create anything.
      spawn(execPath, args, options) {
        tempExistedAtSpawn = fs.statSync(runtimeTemp, { throwIfNoEntry: false })?.isDirectory();
        return spawn(execPath, args, options);
      },
    });
    m.start();
    const [url] = await once(m, 'ready');
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/#key=fake-secret-token$/);
    const res = await fetch(url);
    assert.match(await res.text(), /HARNESS_DATA_ROOT=/);
    const pid = m.child.pid;
    const { forced } = await m.stop();
    assert.equal(forced, false);
    assert.throws(() => process.kill(pid, 0));
    const log = fs.readFileSync(path.join(dataRoot, 'logs', 'backend.log'), 'utf8');
    assert.doesNotMatch(log, /fake-secret-token/);
    assert.match(log, /starting fake backend/);
    assert.ok(fs.existsSync(path.join(dataRoot, 'runtime')));
    assert.equal(tempExistedAtSpawn, true, 'runtime temp must exist before the backend is spawned');
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('force-kills a backend that ignores stdin close', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-be-'));
  try {
    const m = manager(dataRoot, 'ignore-stdin', { stopTimeoutMs: 500 });
    m.start();
    await once(m, 'ready');
    const { forced } = await m.stop();
    assert.equal(forced, true);
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('gives up after repeated startup failures with the stderr reason', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-be-'));
  try {
    const m = manager(dataRoot, 'fail', { maxStartFailures: 2 });
    m.start();
    const [info] = await once(m, 'failed');
    assert.match(info.reason, /deliberate startup failure/);
    assert.equal(m.failures, 2);
    await m.stop();
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('restarts a backend that crashes after becoming ready', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-be-'));
  try {
    const m = manager(dataRoot, 'crash');
    m.start();
    await once(m, 'ready');
    const [r] = await once(m, 'restarting');
    assert.equal(r.delay, 1000);
    await once(m, 'ready');
    await m.stop();
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
