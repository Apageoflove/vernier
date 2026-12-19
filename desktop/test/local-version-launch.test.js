'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { writeLocation, electronPaths } = require('../data-root');
const { localVersion, requestDesktopLock } = require('../local-version');

const main = require.resolve('../main');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const csc = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const extension = process.platform === 'win32' ? '.exe' : '.AppImage';

const desktopEntry = `
  const assert = require('node:assert/strict');
  const Module = require('node:module');
  const [main, executable, expectedUserData, lock, ...args] = process.argv.slice(1);
  let userData;
  let released = false;
  const app = {
    isPackaged: true,
    setName() {}, setAppUserModelId() {}, setAppLogsPath() {}, commandLine: { appendSwitch() {} },
    getPath(name) { assert.equal(name, 'exe'); return executable; },
    setPath(name, value) { if (name === 'userData') userData = value; },
    requestSingleInstanceLock() { assert.equal(userData, expectedUserData); return lock === 'free'; },
    releaseSingleInstanceLock() { released = true; },
    quit() { if (args.includes('--launch-local-version')) assert.ok(released); },
    exit(code) { process.exitCode = code; },
  };
  const load = Module._load;
  Module._load = function (name, ...rest) {
    if (name === 'electron') return { app, dialog: { showErrorBox(title, message) { console.error(message); } } };
    return load.call(this, name, ...rest);
  };
  process.argv = [process.execPath, main, ...args];
  require(main);
`;

const nativeFixture = `
using System;
using System.IO;
static class Fixture {
    static void Main(string[] args) {
#if RELEASE_B
        const string release = "b";
#else
        const string release = "a";
#endif
        string root = Environment.GetEnvironmentVariable("HARNESS_LOCAL_RELEASE_ROOT");
        string dataBase = Environment.GetEnvironmentVariable("HARNESS_LOCAL_RELEASE_BASE");
        string runtime = Path.Combine(root, "runtime");
        int count = int.Parse(File.ReadAllText(Path.Combine(runtime, "session.txt"))) + 1;
        File.WriteAllText(Path.Combine(runtime, "session.txt"), count.ToString());
        File.AppendAllText(Path.Combine(runtime, "launches.txt"), string.Join("|", new string[] {
            release, count.ToString(), args.Length.ToString(), root, dataBase, Path.GetTempPath().TrimEnd('\\\\'),
            Environment.GetEnvironmentVariable("HARNESS_DESKTOP_BACKEND"),
            Environment.GetEnvironmentVariable("ELECTRON_RUN_AS_NODE")
        }) + "\\n");
    }
}
`;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'm4 local release '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'bootstrap', 'trutina' + extension);
  const base = path.join(path.dirname(executable), 'trutina-data');
  const root = path.join(dir, 'shared data');
  const runtime = path.join(root, 'runtime');
  const launches = path.join(runtime, 'launches.txt');
  fs.mkdirSync(runtime, { recursive: true });
  fs.mkdirSync(path.join(root, 'releases'));
  fs.writeFileSync(path.join(runtime, 'session.txt'), '0');
  writeLocation(base, root);

  function stage(releaseId, { native = false } = {}) {
    const release = path.join(root, 'releases', releaseId);
    const artifact = 'fixture' + extension;
    const file = path.join(release, artifact);
    const receiptFile = path.join(release, 'receipt.json');
    fs.mkdirSync(release);
    if (native) {
      const source = path.join(dir, 'fixture.cs');
      fs.writeFileSync(source, nativeFixture);
      const arch = process.arch === 'ia32' ? 'x86' : 'x64';
      const args = ['/nologo', '/target:winexe', '/platform:' + arch, '/out:' + file];
      if (releaseId === 'b') args.push('/define:RELEASE_B');
      execFileSync(csc, [...args, source], { cwd: dir, windowsHide: true });
    } else {
      fs.writeFileSync(file, 'fixture bytes', { mode: 0o755 });
    }
    const bytes = fs.readFileSync(file);
    const receipt = JSON.stringify({ schemaVersion: 1, releaseId, platform: process.platform, arch: process.arch,
      artifact, sha256: sha256(bytes), launch: 'portable-executable' });
    fs.writeFileSync(receiptFile, receipt);
    return { file, bytes, receiptFile, receipt, releaseId, receiptSha256: sha256(receipt) };
  }
  function select(expectedRevision, { releaseId, receiptSha256 }) {
    return localVersion(root, 'switch', { expectedRevision, releaseId, receiptSha256 });
  }
  function entry({ lock = 'free', args = ['--launch-local-version'], env = {}, exe = executable } = {}) {
    return spawnSync(process.execPath, ['-e', desktopEntry, '--', main, exe, electronPaths(root).userData, lock, ...args], {
      encoding: 'utf8', windowsHide: true,
      env: { ...process.env, APPDATA: dir, XDG_CONFIG_HOME: dir, HARNESS_DESKTOP_BACKEND: 'ignored', ELECTRON_RUN_AS_NODE: '1', ...env },
    });
  }
  return { base, root, runtime, launches, stage, select, entry };
}

function expectEntry(result, status, message) {
  assert.equal(result.status, status, result.stderr ?? result.error?.message);
  if (message) assert.match(result.stderr, message);
}

async function expectRun({ root, base, launches }, release, count) {
  const expected = [release, String(count), '0', root, base, electronPaths(root).temp, '', ''].join('|');
  for (let attempt = 0; attempt < 100; attempt++) {
    if (fs.existsSync(launches)) {
      const lines = fs.readFileSync(launches, 'utf8').split('\n');
      if (lines.length > count) {
        assert.equal(lines[count - 1], expected);
        return;
      }
    }
    await delay(50);
  }
  assert.fail(`No launch record for ${release} #${count}`);
}

test('desktop launches verified A, B, then A after rollback using the same runtime', {
  skip: !(process.platform === 'win32' && ['x64', 'ia32'].includes(process.arch) && fs.existsSync(csc)),
}, async (t) => {
  const f = fixture(t);
  const a = f.stage('a', { native: true });
  const b = f.stage('b', { native: true });
  assert.notEqual(sha256(a.bytes), sha256(b.bytes));
  f.select(0, a);
  const extra = path.join(path.dirname(a.file), 'unexpected.txt');
  fs.writeFileSync(extra, 'unverified sidecar');
  expectEntry(f.entry(), 1, /Unexpected files/);
  fs.unlinkSync(extra);
  expectEntry(f.entry(), 0);
  await expectRun(f, 'a', 1);
  f.select(1, b);
  expectEntry(f.entry(), 0);
  await expectRun(f, 'b', 2);
  assert.equal(localVersion(f.root, 'rollback', { expectedRevision: 2 }).current.releaseId, 'a');
  expectEntry(f.entry(), 0);
  await expectRun(f, 'a', 3);
  assert.equal(fs.readFileSync(path.join(f.runtime, 'session.txt'), 'utf8'), '3');
  assert.deepEqual(fs.readFileSync(a.file), a.bytes);
  assert.deepEqual(fs.readFileSync(b.file), b.bytes);
});

test('desktop refuses an empty selector, a busy instance, changed bytes, and non-executable receipts', (t) => {
  const f = fixture(t);
  expectEntry(f.entry(), 1, /No selected local release/);
  const a = f.stage('a');
  const state = f.select(0, a);
  expectEntry(f.entry({ lock: 'busy' }), 1, /Close the running desktop/);
  fs.appendFileSync(a.receiptFile, '\n');
  expectEntry(f.entry(), 1, /receipt SHA-256 mismatch/);
  fs.writeFileSync(a.receiptFile, a.receipt);
  fs.appendFileSync(a.file, 'changed');
  expectEntry(f.entry(), 1, /Artifact SHA-256 mismatch/);
  fs.writeFileSync(a.file, a.bytes);
  expectEntry(f.entry(), 1, /not a runnable portable desktop artifact/);
  assert.deepEqual(localVersion(f.root, 'status'), state);
  assert.equal(fs.existsSync(f.launches), false);
});

test('the child desktop uses the inherited location before requesting its single instance lock', (t) => {
  const f = fixture(t);
  const exe = path.join(f.root, 'releases', 'a', 'fixture' + extension);
  const env = { HARNESS_LOCAL_RELEASE_ROOT: f.root, HARNESS_LOCAL_RELEASE_BASE: f.base };
  fs.mkdirSync(path.dirname(exe));
  expectEntry(f.entry({ lock: 'busy', args: [], exe, env }), 0);
  assert.equal(fs.existsSync(path.join(path.dirname(exe), 'data')), false);
});

test('delayed release owns the single-instance lock before ordinary start and --quit', {
  skip: !['win32', 'linux'].includes(process.platform),
}, (t) => {
  const f = fixture(t);
  const a = f.stage('a');
  const header = process.platform === 'win32' ? '4d5a' : '7f454c4600000000414902';
  const bytes = Buffer.from(header, 'hex');
  fs.writeFileSync(a.file, bytes);
  const receipt = JSON.stringify({ ...JSON.parse(a.receipt), sha256: sha256(bytes), startupAcknowledgement: 1 });
  fs.writeFileSync(a.receiptFile, receipt);
  f.select(0, { releaseId: 'a', receiptSha256: sha256(receipt) });

  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const Module = require('node:module');
    const { EventEmitter } = require('node:events');
    const { setTimeout: delay } = require('node:timers/promises');
    const [main, executable, root] = process.argv.slice(1);
    const events = [];
    let owner;
    let target;
    let electron;
    const load = Module._load;
    Module._load = function (name, ...args) {
      return name === 'electron' ? electron : load.call(this, name, ...args);
    };
    process.resourcesPath = path.dirname(main);
    require('node:child_process').spawn = (file, args, options) => {
      assert.deepEqual(args, []);
      assert.equal(options.env.HARNESS_DESKTOP_BACKEND, undefined);
      assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined);
      const child = Object.assign(new EventEmitter(), { pid: 98, unref() {} });
      queueMicrotask(() => child.emit('spawn'));
      target = () => start('target', [], file, options.env);
      return child;
    };

    function start(role, args, exe = executable, env = process.env) {
      return new Promise((resolve, reject) => {
        const showErrorBox = (_title, message) => reject(new Error(message));
        const app = {
          isPackaged: true,
          setName() {}, setAppUserModelId() {}, setAppLogsPath() {}, setPath() {}, on() {}, commandLine: { appendSwitch() {} },
          getPath() { return exe; },
          requestSingleInstanceLock({ quit }) {
            if (owner) {
              events.push([role, owner, quit]);
              return false;
            }
            owner = role;
            events.push([role]);
            return true;
          },
          releaseSingleInstanceLock() { owner = undefined; },
          quit() { resolve(); },
          exit(code) { reject(new Error(role + ' exited ' + code)); },
          whenReady() {
            resolve();
            return new Promise(() => {});
          },
        };
        electron = { app, ipcMain: { handle() {}, on() {} }, dialog: { showErrorBox } };
        process.argv = [process.execPath, main, ...args];
        const previous = process.env;
        process.env = { ...env };
        delete require.cache[main];
        try { require(main); }
        finally { process.env = previous; }
      });
    }

    async function check() {
      const selector = start('selector', ['--launch-local-version', '--no-sandbox', '--remote-debugging-port=1234']);
      assert.ok(target);
      const ordinary = start('ordinary', []);
      const quit = start('quit', ['--quit']);
      await delay(200);
      // Simulate a Windows portable wrapper that takes more than a minute to extract.
      const now = Date.now;
      if (process.platform === 'win32') Date.now = () => now() + 61_000;
      try {
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(events, [['selector']]);
        await Promise.all([selector, ordinary, quit, target()]);
      } finally {
        Date.now = now;
      }
      assert.deepEqual(events.slice(0, 2), [['selector'], ['target']]);
      assert.ok(events.some(([role, primary, quit]) => role === 'ordinary' && primary === 'target' && !quit));
      assert.ok(events.some(([role, primary, quit]) => role === 'quit' && primary === 'target' && quit));
      assert.match(fs.readFileSync(path.join(root, 'logs', 'desktop.log'), 'utf8'), /local release acknowledged id=a pid=\\d+/);
    }
    check().catch((error) => { console.error(error); process.exit(1); });
  `, '--', main, path.join(path.dirname(f.base), 'trutina' + extension), f.root], {
    encoding: 'utf8', windowsHide: true, timeout: 5000,
    env: { ...process.env, APPDATA: f.root, XDG_CONFIG_HOME: f.root, HARNESS_DESKTOP_BACKEND: 'ignored', ELECTRON_RUN_AS_NODE: '1' },
  });
  expectEntry(result, 0);
});

test('a candidate that exits without acknowledging frees the reservation after a short grace period', {
  skip: !['win32', 'linux'].includes(process.platform),
}, (t) => {
  const f = fixture(t);
  const a = f.stage('a');
  const bytes = Buffer.from(process.platform === 'win32' ? '4d5a' : '7f454c4600000000414902', 'hex');
  fs.writeFileSync(a.file, bytes);
  const receipt = JSON.stringify({ ...JSON.parse(a.receipt), sha256: sha256(bytes), startupAcknowledgement: 1 });
  fs.writeFileSync(a.receiptFile, receipt);
  f.select(0, { releaseId: 'a', receiptSha256: sha256(receipt) });
  for (const dir of Object.values(electronPaths(f.root))) fs.mkdirSync(dir, { recursive: true });
  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { EventEmitter } = require('node:events');
    const [lv, root, base] = process.argv.slice(1);
    let clock = Date.now();
    const now = Date.now;
    require('node:child_process').spawn = () => {
      const child = Object.assign(new EventEmitter(), { pid: 77, unref() {} });
      queueMicrotask(() => { child.emit('spawn'); setTimeout(() => { child.emit('exit', 1); Date.now = () => now() + 16_000; }, 50); });
      return child;
    };
    const { launchLocalVersion, requestDesktopLock } = require(lv);
    launchLocalVersion(root, base).then(() => assert.fail('should not acknowledge'), (error) => {
      assert.match(error.message, /exited before acknowledging/);
      Date.now = now;
      assert.equal(requestDesktopLock(root, undefined, () => true), true, 'ordinary start is no longer blocked');
    }).catch((error) => { console.error(error); process.exit(1); });
  `, '--', require.resolve('../local-version'), f.root, f.base], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  expectEntry(result, 0);
});

test('late legacy candidates can still acquire an available desktop lock', (t) => {
  const f = fixture(t);
  fs.mkdirSync(electronPaths(f.root).userData, { recursive: true });
  assert.equal(requestDesktopLock(f.root, 'legacy-expired', () => true), true);
  assert.throws(() => requestDesktopLock(f.root, 'required-expired', () => assert.fail('expired required handoff')), /missing or expired/);
});

test('heartbeats renew the reservation and it expires 30 seconds after the last beat', (t) => {
  const f = fixture(t);
  fs.mkdirSync(electronPaths(f.root).userData, { recursive: true });
  const { beatDesktopHandoff, startDesktopHandoffHeartbeat, HEARTBEAT_VALIDITY_MS } = require('../local-version');
  const file = path.join(electronPaths(f.root).userData, 'local-release-start.sqlite');
  const readExpiry = () => {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file);
    try { return db.prepare('SELECT expires FROM handoff WHERE token = ?').get('hb').expires; }
    finally { db.close(); }
  };
  const realNow = Date.now();
  {
    // Reserve the token directly: launchLocalVersion would keep polling for the fallback cap (10 minutes).
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE handoff (token TEXT PRIMARY KEY, expires INTEGER NOT NULL, pid INTEGER) STRICT');
      db.prepare('INSERT INTO handoff VALUES (?, ?, NULL)').run('hb', realNow + 600_000);
      db.prepare('INSERT INTO handoff VALUES (?, ?, NULL)').run('hb-acked', realNow + 600_000);
      db.prepare('UPDATE handoff SET pid = 123 WHERE token = ?').run('hb-acked');
    } finally { db.close(); }
  }

  assert.equal(beatDesktopHandoff(f.root, 'legacy-x'), false, 'legacy reservations are never renewed');
  assert.equal(beatDesktopHandoff(f.root, 'unknown'), false, 'unknown tokens are never renewed');
  assert.equal(beatDesktopHandoff(f.root, 'hb-acked'), false, 'an acknowledged reservation is finished');
  assert.equal(beatDesktopHandoff(null, 'hb'), false);

  let fakeNow = realNow;
  const timers = { setInterval: (fn) => ({ tick: fn }), clearInterval: () => {} };
  let timer;
  timers.setInterval = (fn) => (timer = { tick: fn });
  const stop = startDesktopHandoffHeartbeat(f.root, 'hb', { now: () => fakeNow, timers });
  t.after(stop);
  assert.equal(readExpiry(), realNow + HEARTBEAT_VALIDITY_MS, 'the first beat replaces the fallback cap with the heartbeat window');
  assert.equal(requestDesktopLock(f.root, undefined, () => true), null, 'ordinary start stays blocked while heartbeats flow');

  fakeNow += 10_000;
  timer.tick();
  assert.equal(readExpiry(), realNow + 10_000 + HEARTBEAT_VALIDITY_MS, 'each beat pushes the expiry to last beat + 30 s');

  fakeNow = realNow - HEARTBEAT_VALIDITY_MS - 1_000;
  beatDesktopHandoff(f.root, 'hb', fakeNow);
  assert.equal(readExpiry(), realNow - 1_000, 'the expiry is the last heartbeat plus 30 s, nothing more');
  assert.equal(requestDesktopLock(f.root, undefined, () => true), true, 'ordinary start is free once the heartbeat has been silent for 30 s');
});
