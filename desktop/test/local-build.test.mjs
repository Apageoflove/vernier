// Build and launch only miniature data fixtures. Never execute Electron or package scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const build = await import('../../scripts/local-build-package.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/local-build-package.mjs')) return {};
  throw error;
});
const backend = 'resources/backend/harness/';
const pi = 'resources/backend/pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/';
const vector = backend + 'knowledge-vector-runtime/';

/** Write to a unique test folder, leaving all repository inputs untouched. */
function put(root, name, value) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
}

/** Independent digest of a concrete fixture or generated file. */
function hash(root, name) {
  return createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex');
}

/** A minimal analogue of the unpacked Electron distribution with intentionally stale app code. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-build-'));
  const source = path.join(root, 'source');
  const base = path.join(root, 'base');
  const store = path.join(root, 'launcher');
  const node = put(root, 'node.exe', 'tool');
  put(source, 'desktop/electron-builder.config.cjs',
    fs.readFileSync(new URL('../electron-builder.config.cjs', import.meta.url)));
  put(source, 'desktop/package-lock.json', '{}');
  put(source, 'desktop/package.json', '{"main":"main.js","scripts":{"postinstall":"exit 99"}}');
  for (const name of ['main.js', 'local-version.js', 'preload.js', 'backend.js', 'data-root.js',
    'cache-policy.js', 'disk-space.js', 'window-policy.js', 'context-menu.js', 'open-folder.js',
    'ssh-host.js', 'tray-icon.js', 'pages/loading.html', 'assets/icon.png', 'assets/icon.ico',
    'assets/tray/tray-dark-16.png']) put(source, 'desktop/' + name, 'source-' + name);
  put(source, 'desktop/dev/build.js', 'do not pack');
  put(source, 'package.json', '{"type":"module"}');
  put(source, 'src/chat/engine.ts', 'backend-v1');
  put(source, 'src/cli.ts', 'entry');
  put(source, 'src/private.log', 'must not ship');
  put(source, 'src/tests/sample.ts', 'must not ship');
  put(source, 'workbench/index.html', '界面');
  put(base, 'trutina.exe', 'MZ test only');
  put(base, 'resources/app.asar', 'stale');
  put(base, backend + 'src/obsolete.js', 'stale');
  put(base, backend + 'workbench/obsolete.js', 'stale');
  put(base, pi + 'package.json', '{}');
  put(base, pi + 'node_modules/nested/index.js', 'library');
  put(base, vector + 'model/model_int8.onnx', 'model');
  put(base, vector + 'node_modules/onnxruntime-node/package.json', '{}');
  return { source, base, store, node };
}

/** Obtain the builder identity separately from any generation. */
function authorized() {
  assert.equal(typeof build.inspect, 'function', 'fixed recipe must be available');
  const layout = fixture();
  const { trustId } = build.inspect(layout);
  return { layout, trustId };
}

test('immutable build has current source and fresh ASAR, excludes stale and private inputs, reuses verified bytes', () => {
  const { layout, trustId } = authorized();
  const a = build.prepare(layout, trustId);
  assert.match(a.buildId, /^[a-f0-9]{64}$/);
  assert.equal(a.reused, false);
  assert.equal(hash(a.root, backend + 'src/chat/engine.ts'), hash(layout.source, 'src/chat/engine.ts'));
  assert.equal(hash(a.root, backend + 'workbench/index.html'), hash(layout.source, 'workbench/index.html'));
  assert.equal(hash(a.root, backend + 'package.json'), hash(layout.source, 'package.json'));
  assert.equal(hash(a.root, vector + 'model/model_int8.onnx'), hash(layout.base, vector + 'model/model_int8.onnx'));
  assert.equal(hash(a.root, pi + 'package.json'), hash(layout.base, pi + 'package.json'));
  for (const name of ['src/private.log', 'src/tests/sample.ts', 'src/obsolete.js', 'workbench/obsolete.js']) {
    assert.equal(fs.existsSync(path.join(a.root, backend, name)), false);
  }
  const asar = fs.readFileSync(path.join(a.root, 'resources/app.asar'));
  assert.ok(asar.includes('source-main.js') && asar.includes('source-assets/tray/tray-dark-16.png'));
  assert.ok(!asar.includes('do not pack'));
  assert.deepEqual(a.components, { shell: hash(a.root, 'resources/app.asar'),
    backend: hash(a.root, backend + 'src/chat/engine.ts'), renderer: hash(a.root, backend + 'workbench/index.html') });
  const same = build.prepare(layout, trustId);
  assert.equal(same.reused, true);
  assert.equal(same.root, a.root);
  put(layout.source, 'workbench/new-resource.svg', 'untracked');
  const b = build.prepare(layout, trustId);
  assert.notEqual(b.buildId, a.buildId);
  assert.equal(fs.existsSync(path.join(a.root, backend, 'workbench/new-resource.svg')), false);
  put(layout.source, 'desktop/preload.js', 'new shell');
  const c = build.prepare(layout, trustId);
  assert.notEqual(c.components.shell, b.components.shell);
  assert.notEqual(c.buildId, b.buildId);
});

test('tool, dependency lock, actual dependency and recipe edits require new trust', () => {
  const { layout, trustId } = authorized();
  let previous = trustId;
  for (const [root, name] of [[layout.base, pi + 'node_modules/nested/index.js'],
    [layout.source, 'desktop/package-lock.json'], [path.dirname(layout.node), 'node.exe']]) {
    put(root, name, 'changed');
    assert.throws(() => build.prepare(layout, previous), /trust/i);
    const next = build.inspect(layout).trustId;
    assert.notEqual(previous, next);
    previous = next;
  }
  put(layout.source, 'desktop/electron-builder.config.cjs', 'throw new Error("executed")');
  assert.throws(() => build.inspect(layout), /recipe/i);
  assert.equal(fs.existsSync(layout.store), false);
});

test('no generation may authenticate its own corruption, additions, or partial build', () => {
  const { layout, trustId } = authorized();
  const a = build.prepare(layout, trustId);
  put(a.root, 'resources/app.asar', 'stale');
  assert.throws(() => build.prepare(layout, trustId), /damaged/i);
  put(layout.source, 'src/cli.ts', 'second');
  const b = build.prepare(layout, trustId);
  put(b.root, 'resources/app/index.js', 'another entry');
  assert.throws(() => build.prepare(layout, trustId), /damaged/i);
  put(layout.source, 'src/cli.ts', 'third');
  const c = build.inspect(layout);
  put(c.root, 'trutina.exe', 'partial');
  assert.throws(() => build.prepare(layout, trustId), /incomplete/i);
});

test('source change during copy is rejected before sealing', t => {
  const { layout, trustId } = authorized();
  const candidate = build.inspect(layout);
  const original = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', fd => {
    original(fd);
    put(layout.source, 'src/new-during-copy.ts', 'late');
  }, { times: 1 });
  assert.throws(() => build.prepare(layout, trustId), /changed/i);
  assert.throws(() => build.verify(layout, candidate), /incomplete/i);
});

const boot = await import('../../scripts/local-build.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/local-build.mjs')) return {};
  throw error;
});
const { status, save, withLock } = await import('../../scripts/local-build-selector.mjs');

/** Simulate the process boundary only. Readback is always from real files in the isolated package. */
function desktop(layout, reply = data => data) {
  assert.equal(typeof boot.boot, 'function', 'boot protocol must be available');
  const calls = [];
  const live = [];
  return {
    calls, live, timeoutMs: 500, instances: () => live,
    launch(exe, env) {
      assert.deepEqual(Object.keys(env).sort(), ['TRUTINA_BOOT_NONCE', 'TRUTINA_BOOT_RECEIPT', 'TRUTINA_BUILD_ID']);
      const { TRUTINA_BOOT_NONCE: nonce, TRUTINA_BOOT_RECEIPT: file, TRUTINA_BUILD_ID: buildId } = env;
      assert.match(nonce, /^[a-f0-9]{32}$/);
      assert.match(buildId, /^[a-f0-9]{64}$/);
      assert.equal(file, path.join(layout.store, 'receipts', nonce + '.json'));
      assert.equal(exe, path.join(layout.store, 'generations', buildId, 'trutina.exe'));
      assert.equal(fs.existsSync(file + '.ready'), false);
      const root = path.dirname(exe);
      const child = { pid: 400 + calls.length, exitCode: null, signalCode: null,
        kill() { this.killed = true; }, unref() { this.released = true; } };
      calls.push({ exe, env, file, child, atLaunch: status(layout.store) });
      if (live.length) child.exitCode = 0;
      else {
        live.push({ pid: child.pid, path: exe, visible: true });
        const data = reply({ nonce, buildId, shell: hash(root, 'resources/app.asar'),
          backend: hash(root, backend + 'src/chat/engine.ts'), renderer: hash(root, backend + 'workbench/index.html') }, child);
        if (data) fs.writeFileSync(file, JSON.stringify(data), { flag: 'wx' });
      }
      return child;
    },
  };
}

test('driver writes use fresh E drive directories without trusting inherited paths or changing the seal', async () => {
  const { layout, trustId } = authorized();
  const runtime = desktop(layout);
  const launch = runtime.launch;
  const root = path.normalize('E:/agent/codex/tmp/trutina-desktop/temp');
  const starts = new Set();
  runtime.launch = (exe, challenge) => {
    const inherited = Object.freeze({
      SystemRoot: process.env.SystemRoot, NODE_DISABLE_COMPILE_CACHE: '1', HARNESS_PROTECT_SYSTEM_DRIVE: '1',
      TEMP: layout.base, TMP: layout.base, TMPDIR: layout.base, ProgramData: layout.base, PROGRAMDATA: layout.source,
      aLlUsErSpRoFiLe: layout.source, ALLUSERSPROFILE: layout.base, HTTP_PROXY: 'http://127.0.0.1:1',
      node_options: '--inspect', NODE_PATH: layout.source, Electron_Run_As_Node: '1', HARNESS_DESKTOP_BACKEND: layout.base,
      HARNESS_LOCAL_RELEASE_ROOT: layout.base, trutina_boot_nonce: 'forged', TRUTINA_RELAY_POLICY: 'forged',
    });
    assert.equal(typeof boot.desktopSpawnOptions, 'function', 'both launches need isolated driver paths');
    const { cwd, env, windowsHide } = boot.desktopSpawnOptions(inherited, challenge);
    assert.equal(windowsHide, false);
    for (const dir of [cwd, env.ProgramData]) {
      assert.equal(path.dirname(dir), root);
      assert.equal(dir.includes(challenge.TRUTINA_BOOT_NONCE), false);
      assert.deepEqual(fs.readdirSync(dir), []);
      starts.add(dir);
    }
    assert.equal(env.ALLUSERSPROFILE, env.ProgramData);
    assert.deepEqual(Object.keys(env).filter(k => /^(programdata|allusersprofile)$/i.test(k)).sort(),
      ['ALLUSERSPROFILE', 'ProgramData']);
    assert.equal(env.HARNESS_PROTECT_SYSTEM_DRIVE, '1');
    assert.equal(env.HTTP_PROXY, inherited.HTTP_PROXY);
    assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([key]) => /^TRUTINA_/i.test(key))), challenge);
    for (const key of ['node_options', 'NODE_PATH', 'Electron_Run_As_Node', 'HARNESS_DESKTOP_BACKEND',
      'HARNESS_LOCAL_RELEASE_ROOT']) assert.equal(env[key], undefined, key);
    // An inert Node child reproduces the driver's relative mkdir without starting Electron.
    const probe = spawnSync(process.execPath, ['-e', "require('node:fs').mkdirSync('NVIDIA Corporation/umdlogs', {recursive:true})"],
      { cwd, env, windowsHide: true, timeout: 4000, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(fs.readdirSync(path.join(cwd, 'NVIDIA Corporation/umdlogs')), []);
    assert.equal(fs.existsSync(path.join(path.dirname(exe), 'NVIDIA Corporation')), false);
    return launch(exe, challenge);
  };
  const first = await boot.boot(layout, trustId, runtime);
  assert.equal(first.action, 'ready');
  assert.equal((await boot.boot(layout, trustId, runtime)).action, 'activation-requested');
  assert.equal(starts.size, 4);
  assert.equal(build.verify(layout, first).buildId, first.buildId);
});

test('driver directories reject relative roots and junction ancestors before creating children', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-link-'));
  const target = path.join(root, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(root, 'linked'), 'junction');
  assert.throws(() => boot.desktopSpawnOptions({}, {}, 'relative'), /unsafe directory/);
  assert.throws(() => boot.desktopSpawnOptions({}, {}, path.join(root, 'linked', 'trial')), /unsafe directory link/);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('driver-created empty directories inside a sealed generation still reject the receipt and reuse', async () => {
  const { layout, trustId } = authorized();
  const runtime = desktop(layout, data => {
    fs.mkdirSync(path.join(layout.store, 'generations', data.buildId, 'NVIDIA Corporation', 'umdlogs'), { recursive: true });
    return data;
  });
  await assert.rejects(boot.boot(layout, trustId, runtime), /damaged generation/);
  assert.equal(status(layout.store).current, null);
  assert.equal(status(layout.store).pending, null);
  assert.equal(runtime.calls[0].child.killed, true);
  assert.equal(fs.existsSync(runtime.calls[0].file + '.ready'), false);
  assert.throws(() => build.prepareBoot(layout, trustId), /damaged generation/);
});

test('trial registers pending first, checks every component and writes ready only for the selected nonce', async () => {
  const { layout, trustId } = authorized();
  const runtime = desktop(layout);
  const first = await boot.boot(layout, trustId, runtime);
  const call = runtime.calls[0];
  assert.equal(call.atLaunch.current, null);
  assert.equal(call.atLaunch.pending.nonce, call.env.TRUTINA_BOOT_NONCE);
  assert.equal(call.atLaunch.pending.buildId, first.buildId);
  const state = status(layout.store);
  assert.equal(state.pending, null);
  assert.equal(state.current.buildId, first.buildId);
  assert.deepEqual(JSON.parse(fs.readFileSync(call.file + '.ready')), { buildId: first.buildId, nonce: state.current.nonce });
  assert.ok(call.child.released);
  const second = await boot.boot(layout, trustId, runtime);
  assert.equal(second.action, 'activation-requested');
  assert.notEqual(runtime.calls[1].file, call.file);
  assert.deepEqual(status(layout.store), state);
  assert.equal(fs.existsSync(runtime.calls[1].file + '.ready'), false);
  put(layout.source, 'src/chat/engine.ts', 'backend-v2');
  await assert.rejects(boot.boot(layout, trustId, runtime), /running/i);
  assert.equal(runtime.calls.length, 2);
  runtime.live.length = 0;
  const upgraded = await boot.boot(layout, trustId, runtime);
  assert.notEqual(upgraded.buildId, first.buildId);
  assert.deepEqual(status(layout.store).previous, state.current);
  runtime.live.length = 0;
  await boot.boot(layout, trustId, runtime);
  assert.deepEqual(status(layout.store).previous, state.current);
});

test('cold boot refuses a hidden main window even when another same-package process has a window', async () => {
  const { layout, trustId } = authorized();
  await boot.boot(layout, trustId, desktop(layout));
  put(layout.source, 'desktop/main.js', 'second selected build');
  await boot.boot(layout, trustId, desktop(layout));
  put(layout.source, 'desktop/main.js', 'unconfirmed candidate');
  for (const visible of [false, undefined, 1, 'true']) {
    const before = status(layout.store);
    const runtime = desktop(layout, data => {
      const main = runtime.live[0];
      main.visible = visible;
      runtime.live.unshift({ pid: main.pid + 1, path: main.path, visible: true });
      return data;
    });
    await assert.rejects(boot.boot(layout, trustId, runtime), /visible main window/);
    const { file, child } = runtime.calls[0];
    assert.equal(child.killed, true);
    assert.equal(child.released, undefined);
    assert.equal(fs.existsSync(file + '.ready'), false);
    // The pending transaction and its rollback advance the revision without changing either selection.
    assert.deepEqual(status(layout.store), { ...before, revision: before.revision + 2 });
  }
});

test('a selected main process hidden in the tray can request activation without a new selection', async () => {
  const { layout, trustId } = authorized();
  const runtime = desktop(layout, data => {
    const main = runtime.live[0];
    runtime.live.push({ pid: main.pid + 10, path: main.path, visible: false });
    return data;
  });
  const first = await boot.boot(layout, trustId, runtime);
  const before = status(layout.store);
  runtime.live[0].visible = false;
  const result = await boot.boot(layout, trustId, runtime);
  assert.deepEqual(result, { action: 'activation-requested', buildId: first.buildId, pid: first.pid });
  assert.deepEqual(status(layout.store), before);
  assert.equal(fs.existsSync(runtime.calls[1].file + '.ready'), false);
});

test('exit zero, timeout, stale nonce, wrong identity or any mismatched component never promote', async () => {
  const { layout, trustId } = authorized();
  await boot.boot(layout, trustId, desktop(layout));
  const before = status(layout.store);
  put(layout.source, 'desktop/backend.js', 'candidate');
  for (const key of ['exit', 'timeout', 'nonce', 'buildId', 'shell', 'backend', 'renderer']) {
    const runtime = desktop(layout, (data, child) => {
      if (key === 'exit') { child.exitCode = 0; return null; }
      if (key === 'timeout') return null;
      return { ...data, [key]: '0'.repeat(data[key].length) };
    });
    if (key === 'timeout') runtime.timeoutMs = 20;
    await assert.rejects(boot.boot(layout, trustId, runtime), /exit|timeout|receipt/i);
    const after = status(layout.store);
    assert.deepEqual(after.current, before.current);
    assert.equal(after.pending, null);
    assert.equal(after.previous, null);
    assert.equal(fs.existsSync(runtime.calls[0].file + '.ready'), false);
    if (key !== 'exit') assert.ok(runtime.calls[0].child.killed);
  }
});

test('old process, crash-pending and late package changes fail closed without fallback', async () => {
  const { layout, trustId } = authorized();
  const runtime = desktop(layout);
  runtime.live.push({ pid: 222, path: path.join(layout.base, 'trutina.exe') });
  await assert.rejects(boot.boot(layout, trustId, runtime), /running/i);
  runtime.live.length = 0;
  const pending = { buildId: build.inspect(layout).buildId, nonce: '4'.repeat(32) };
  await withLock(layout.store, () => {
    const state = status(layout.store);
    save(layout.store, state, { ...state, pending });
  });
  await assert.rejects(boot.boot(layout, trustId, runtime), /pending/i);
  assert.equal(runtime.calls.length, 0);
  await assert.rejects(boot.discard(layout, '1'.repeat(32), runtime), /nonce/i);
  await boot.discard(layout, pending.nonce, runtime);
  assert.equal(status(layout.store).current, null);
  const corrupted = desktop(layout, data => {
    put(path.join(layout.store, 'generations', data.buildId), 'trutina.exe', 'late corruption');
    return data;
  });
  await assert.rejects(boot.boot(layout, trustId, corrupted), /damaged/i);
  assert.equal(status(layout.store).current, null);
  assert.ok(corrupted.calls[0].child.killed);
});

test('runtime allowlist omits private side files but pins actual Electron assets and locales', () => {
  const layout = fixture();
  put(layout.base, 'ffmpeg.dll', 'decoder');
  put(layout.base, 'locales/zh-CN.pak', 'locale');
  const { trustId, buildId } = build.inspect(layout);
  put(layout.base, '.env', 'not-for-packaging');
  put(layout.base, 'logs/session.log', 'private');
  put(layout.base, 'locales/notes.txt', 'not a resource');
  const candidate = build.prepare(layout, trustId);
  assert.equal(candidate.buildId, buildId);
  assert.equal(hash(candidate.root, 'locales/zh-CN.pak'), hash(layout.base, 'locales/zh-CN.pak'));
  assert.equal(hash(candidate.root, 'ffmpeg.dll'), hash(layout.base, 'ffmpeg.dll'));
  for (const name of ['.env', 'logs/session.log', 'locales/notes.txt']) {
    assert.equal(fs.existsSync(path.join(candidate.root, name)), false);
  }
  put(layout.base, 'ffmpeg.dll', 'replaced');
  assert.throws(() => build.prepare(layout, trustId), /trust/i);
});

test('resume requires the exact interrupted generation, preserves valid bytes and never repairs a sealed build', t => {
  assert.equal(typeof build.resume, 'function', 'explicit interrupted generation recovery');
  const { layout, trustId } = authorized();
  const { root, buildId } = build.inspect(layout);
  const file = put(root, 'trutina.exe', fs.readFileSync(path.join(layout.base, 'trutina.exe')));
  assert.throws(() => build.prepare(layout, trustId), /incomplete/i);
  assert.throws(() => build.resume(layout, trustId, '0'.repeat(64)), /changed|mismatch/i);
  assert.throws(() => build.resume(layout, '0'.repeat(64), buildId), /trust/i);
  assert.deepEqual(fs.readdirSync(root), ['trutina.exe']);
  const original = fs.openSync;
  t.mock.method(fs, 'openSync', (name, flags, ...args) => {
    if (name === file) assert.equal(typeof flags, 'number', 'existing file must never be reopened for writing');
    return original(name, flags, ...args);
  });
  const result = build.resume(layout, trustId, buildId);
  assert.equal(result.resumed, true);
  assert.equal(result.buildId, buildId);
  assert.equal(build.prepare(layout, trustId).reused, true);
  assert.throws(() => build.resume(layout, trustId, buildId), /sealed/i);
  put(root, 'resources/app.asar', 'broken after sealing');
  assert.throws(() => build.resume(layout, trustId, buildId), /sealed/i);
  assert.equal(fs.readFileSync(path.join(root, 'resources/app.asar'), 'utf8'), 'broken after sealing');
});

test('resume preflights the whole tree before writing a single missing file', () => {
  assert.equal(typeof build.resume, 'function', 'safe partial package recovery');
  const { layout, trustId } = authorized();
  const { root, buildId } = build.inspect(layout);
  assert.throws(() => build.resume(layout, trustId, buildId), /missing/i);
  assert.equal(fs.existsSync(root), false);
  const leaf = backend + 'src/cli.ts';
  put(root, leaf, 'corrupt');
  assert.throws(() => build.resume(layout, trustId, buildId), /damaged/i);
  assert.equal(fs.existsSync(path.join(root, 'trutina.exe')), false);
  put(root, leaf, 'entry');
  put(root, 'resources/app/index.js', 'unexpected override');
  assert.throws(() => build.resume(layout, trustId, buildId), /damaged/i);
  assert.equal(fs.existsSync(path.join(root, 'trutina.exe')), false);
  assert.equal(fs.existsSync(path.join(layout.store, 'manifests')), false);
});

test('a second interruption remains explicitly resumable, and a later source change invalidates its old ID', t => {
  assert.equal(typeof build.resume, 'function', 'resumable exclusive writes');
  const { layout, trustId } = authorized();
  const { root, buildId } = build.inspect(layout);
  fs.mkdirSync(root, { recursive: true });
  const original = fs.openSync;
  const hook = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (flags === 'wx' && file.endsWith('app.asar')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return original(file, flags, ...args);
  });
  assert.throws(() => build.resume(layout, trustId, buildId), /disk full/i);
  hook.mock.restore();
  assert.throws(() => build.prepare(layout, trustId), /incomplete/i);
  put(layout.source, 'src/cli.ts', 'changed');
  assert.throws(() => build.resume(layout, trustId, buildId), /changed|mismatch/i);
  assert.equal(fs.existsSync(path.join(root, 'resources/app.asar')), false);
  put(layout.source, 'src/cli.ts', 'entry');
  assert.equal(build.resume(layout, trustId, buildId).buildId, buildId);
});

test('only validated local routing reaches both trial and same-generation activation', async () => {
  const { layout, trustId } = authorized();
  const policy = { version: 1, order: ['auto/deepseek-v4.1-flash', 'minimax-code/MiniMax-M3.1-Flash'] };
  const pretty = JSON.stringify(policy, null, 2);
  put(layout.store, 'routing.json', pretty.padEnd(4096, ' '));
  const runtime = desktop(layout);
  const launch = runtime.launch;
  let forwarded = 0;
  runtime.launch = (exe, env) => {
    const { TRUTINA_RELAY_POLICY, ...challenge } = env;
    assert.equal(TRUTINA_RELAY_POLICY, JSON.stringify(policy));
    forwarded++;
    return launch(exe, challenge);
  };
  await boot.boot(layout, trustId, runtime);
  await boot.boot(layout, trustId, runtime);
  assert.equal(forwarded, 2);
});

test('bad routing, invalid UTF-8, excess keys, size and links fail before preparation or process launch', async () => {
  const { layout, trustId } = authorized();
  const valid = { version: 1, order: ['fixture/model-a', 'fixture/model-b'] };
  const runtime = desktop(layout);
  const bytes = JSON.stringify(valid);
  for (const data of [
    '{}', 'null', bytes.padEnd(4097), JSON.stringify({ ...valid, permit: true }), JSON.stringify({ ...valid, version: '1' }),
    ...[[], ['a/b'], ['fixture/a', 'fixture/a'], ['abc', 'fixture/b'], ['a/b/c', 'fixture/b'],
      ['a/b', 1], ['a/b', 'x/y\n'], Array.from({ length: 13 }, (_, i) => 'x/' + i)]
      .map(order => JSON.stringify({ version: 1, order })),
    Buffer.concat([Buffer.from(bytes), Buffer.from([0xff])]),
  ]) {
    put(layout.store, 'routing.json', data);
    assert.throws(() => build.prepare(layout, trustId), /routing/i);
    await assert.rejects(boot.boot(layout, trustId, runtime), /routing/i);
  }
  assert.equal(runtime.calls.length, 0);
  assert.equal(fs.existsSync(path.join(layout.store, 'generations')), false);
  const linked = authorized();
  fs.mkdirSync(linked.layout.store);
  fs.linkSync(put(linked.layout.base, 'outside.json', bytes), path.join(linked.layout.store, 'routing.json'));
  assert.throws(() => build.prepare(linked.layout, linked.trustId), /routing/i);
  const folder = authorized();
  fs.mkdirSync(path.join(folder.layout.store, 'routing.json'), { recursive: true });
  assert.throws(() => build.prepare(folder.layout, folder.trustId), /routing/i);
});

test('a routing edit between prepare and spawn cannot reuse a stale policy', async () => {
  const { layout, trustId } = authorized();
  const runtime = desktop(layout);
  runtime.instances = () => {
    put(layout.store, 'routing.json', '{"version":1,"order":["x/y","z/w"]}');
    return [];
  };
  await assert.rejects(boot.boot(layout, trustId, runtime), /routing/i);
  assert.equal(runtime.calls.length, 0);
  assert.equal(status(layout.store).pending, null);
});

test('preparation reports verified stages and rejects edits made while the packaged bytes are being checked', t => {
  const { layout, trustId } = authorized();
  const phases = [];
  layout.progress = (stage, bytes) => phases.push([stage, bytes]);
  const candidate = build.prepare(layout, trustId);
  for (const phase of ['source', 'base', 'copy', 'package', 'seal']) {
    assert.ok(phases.some(([name]) => name === phase), phase);
  }
  assert.ok(phases.some(([name, bytes]) => name === 'copy' && bytes > 0));
  phases.length = 0;
  build.prepareBoot(layout, trustId).checkTrial();
  assert.ok(phases.some(([name]) => name === 'package'));
  assert.ok(!phases.some(([name]) => name === 'base' || name === 'copy'));
  const open = fs.openSync;
  let changed = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (!changed && file === path.join(candidate.root, 'trutina.exe')) {
      changed = true;
      put(layout.source, 'src/cli.ts', 'late source change');
    }
    return open(file, ...args);
  });
  assert.throws(() => build.prepare(layout, trustId), /changed/i);
  assert.equal(changed, true);
});

/** Exercise the CLI contract with the same offline fixture; never invoke an installed application. */
async function cli(layout, args, runtime = desktop(layout)) {
  assert.equal(typeof boot.runCli, 'function', 'CLI must be callable with an isolated fixture');
  const out = [], events = [];
  let time = 0;
  const exit = await boot.runCli(args, { layout, runtime,
    stdout: line => out.push(JSON.parse(line)), stderr: line => events.push(JSON.parse(line)),
    now: () => (time += 5500) });
  return { exit, events, out };
}

test('CLI streams structured progress on stderr, resumes explicitly, then reuses and acknowledges under lock', async () => {
  const { layout, trustId } = authorized();
  const { buildId, root } = build.inspect(layout);
  fs.mkdirSync(root, { recursive: true });
  const incomplete = await cli(layout, ['prepare', trustId]);
  assert.equal(incomplete.exit, 1);
  assert.equal(incomplete.events.at(-1).code, 'INCOMPLETE');
  assert.deepEqual(incomplete.out, []);
  const recovered = await cli(layout, ['resume', trustId, buildId]);
  assert.equal(recovered.exit, 0);
  assert.equal(recovered.out.length, 1);
  assert.equal(recovered.out[0].resumed, true);
  assert.equal(recovered.out[0].buildId, buildId);
  assert.ok(recovered.events.every(e => e.type === 'progress' && Number.isFinite(e.elapsedMs)));
  assert.ok(recovered.events.some(e => e.phase === 'preflight'));
  assert.ok(recovered.events.filter(e => e.phase === 'copy' && e.bytes > 0).length > 1);
  const ready = await cli(layout, ['boot', trustId]);
  assert.equal(ready.exit, 0);
  assert.equal(ready.out[0].action, 'ready');
  assert.equal(ready.out[0].reused, true);
  assert.ok(!ready.events.some(e => e.phase === 'base'));
  assert.ok(ready.events.some(e => e.phase === 'receipt'));
  assert.ok(ready.events.some(e => e.phase === 'commit'));
  assert.equal(ready.events.at(-1).phase, 'done');
});

test('CLI classifies argument, lock, trust, routing, disk and timeout failures with no success JSON', async t => {
  const { layout, trustId } = authorized();
  /** Every failure has exactly one terminal machine-readable error and a stage. */
  function failure(result, code) {
    assert.equal(result.exit, 1);
    assert.deepEqual(result.out, []);
    const terminal = result.events.at(-1);
    assert.equal(terminal.type, 'error');
    assert.equal(terminal.code, code, terminal.error);
    assert.ok(terminal.phase && terminal.error);
  }
  failure(await cli(layout, ['resume', trustId]), 'USAGE');
  failure(await cli(layout, ['boot', trustId, '--arbitrary']), 'USAGE');
  await withLock(layout.store, async () => failure(await cli(layout, ['prepare', trustId]), 'LOCKED'));
  failure(await cli(layout, ['prepare', 'a'.repeat(64)]), 'TRUST');
  const timeout = desktop(layout, () => null);
  timeout.timeoutMs = 10;
  failure(await cli(layout, ['boot', trustId], timeout), 'TIMEOUT');
  const original = fs.openSync;
  const hook = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (flags === 'wx') throw Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    return original(file, flags, ...args);
  });
  put(layout.source, 'src/cli.ts', 'next build');
  failure(await cli(layout, ['prepare', trustId]), 'DISK_FULL');
  hook.mock.restore();
  put(layout.store, 'routing.json', '{"version":1,"order":["bad"]}');
  failure(await cli(layout, ['prepare', trustId]), 'ROUTING');
});

test('ready write failure restores both original selections and cannot leave the new trial alive', async t => {
  const { layout, trustId } = authorized();
  await boot.boot(layout, trustId, desktop(layout));
  const state = status(layout.store);
  put(layout.source, 'desktop/main.js', 'candidate after failure');
  const runtime = desktop(layout);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file.endsWith('.ready') && flags === 'wx') throw new Error('simulated disk full');
    return open(file, flags, ...args);
  });
  await assert.rejects(boot.boot(layout, trustId, runtime), /disk full/);
  const after = status(layout.store);
  assert.deepEqual(after.current, state.current);
  assert.deepEqual(after.previous, state.previous);
  assert.equal(after.pending, null);
  assert.equal(fs.existsSync(runtime.calls[0].file + '.ready'), false);
  assert.ok(runtime.calls[0].child.killed);
});

test('a change between verification and process creation is blocked before executing the file', async () => {
  const { layout, trustId } = authorized();
  const runtime = desktop(layout);
  const { root } = build.inspect(layout);
  runtime.instances = () => {
    put(root, 'trutina.exe', 'replaced after build');
    return [];
  };
  await assert.rejects(boot.boot(layout, trustId, runtime), /damaged/i);
  assert.equal(runtime.calls.length, 0);
  assert.equal(status(layout.store).current, null);
});

test('reuse and ACK each read every package byte but open zero files in the unused base', t => {
  const { layout, trustId } = authorized();
  const candidate = build.prepare(layout, trustId);
  const manifest = JSON.parse(fs.readFileSync(path.join(layout.store, 'manifests', candidate.buildId + '.json')));
  const original = fs.openSync;
  const seen = new Map();
  t.mock.method(fs, 'openSync', (file, ...args) => {
    seen.set(file, (seen.get(file) ?? 0) + 1);
    return original(file, ...args);
  });
  const reused = build.prepareBoot(layout, trustId);
  assert.equal(reused.reused, true);
  assert.equal(reused.buildId, candidate.buildId);
  for (const count of [1, 2]) {
    if (count === 2) reused.checkTrial();
    assert.equal([...seen.keys()].filter(p => p.startsWith(layout.base + path.sep)).length, 0);
    for (const { name } of manifest.files) assert.equal(seen.get(path.join(candidate.root, name)), count, name);
    for (const name of ['desktop/main.js', 'desktop/package-lock.json', 'src/cli.ts', 'workbench/index.html']) {
      assert.ok(seen.get(path.join(layout.source, name)) >= count, name);
    }
    assert.ok(seen.get(layout.node) >= count);
  }
});

test('tampering with both runtime bytes and the external seal cannot forge caller-pinned trust', () => {
  const { layout, trustId } = authorized();
  const candidate = build.prepare(layout, trustId);
  const seal = path.join(layout.store, 'manifests', candidate.buildId + '.json');
  const receipt = JSON.parse(fs.readFileSync(seal));
  const name = pi + 'node_modules/nested/index.js';
  put(candidate.root, name, 'forged!');
  receipt.files.find(f => f.name === name).hash = hash(candidate.root, name);
  fs.writeFileSync(seal, JSON.stringify(receipt));
  assert.throws(() => build.prepare(layout, trustId), /trust|damaged/i);
  assert.throws(() => build.prepareBoot(layout, trustId), /trust|damaged/i);
  assert.throws(() => candidate.checkTrial(), /damaged/i);
});

test('an existing package needs no base, but a changed source requires the real trusted base', () => {
  const { layout, trustId } = authorized();
  const candidate = build.prepare(layout, trustId);
  put(layout.base, 'trutina.exe', 'different base');
  assert.equal(build.prepareBoot(layout, trustId).buildId, candidate.buildId);
  assert.throws(() => build.prepare(layout, trustId), /trust/i);
  put(layout.source, 'workbench/another.svg', 'new bytes');
  assert.throws(() => build.prepareBoot(layout, trustId), /trust/i);
  assert.throws(() => build.prepare(layout, trustId), /trust/i);
  put(layout.source, 'workbench/index.html', 'no fallback');
  assert.throws(() => build.prepare(layout, trustId), /trust/i);
});

test('strict prepare and verify reject baseline drift while boot alone can reuse the intact sealed generation', async () => {
  const { layout, trustId } = authorized();
  const candidate = build.prepare(layout, trustId);
  put(layout.base, pi + 'node_modules/nested/index.js', 'changed only on base');
  const strict = await cli(layout, ['prepare', trustId]);
  assert.equal(strict.exit, 1);
  assert.equal(strict.events.at(-1).code, 'TRUST');
  assert.ok(strict.events.some(e => e.phase === 'base'));
  assert.throws(() => build.verify(layout, candidate), /changed|trust/i);
  const ready = await cli(layout, ['boot', trustId]);
  assert.equal(ready.exit, 0);
  assert.equal(ready.out[0].buildId, candidate.buildId);
  assert.equal(ready.out[0].reused, true);
  assert.equal(ready.events.filter(e => e.phase === 'package' && e.bytes === 0).length, 2);
  assert.ok(!ready.events.some(e => e.phase === 'base'));
  put(layout.source, 'src/new.ts', 'new generation');
  const runtime = desktop(layout);
  const miss = await cli(layout, ['boot', trustId], runtime);
  assert.equal(miss.exit, 1);
  assert.equal(miss.events.at(-1).code, 'TRUST');
  assert.ok(miss.events.some(e => e.phase === 'base'));
  assert.equal(runtime.calls.length, 0);
});

test('fast boot refuses a broken seal, replaced tool, altered lock, extra file or corrupted dependency before spawn', async () => {
  for (const kind of ['seal', 'tool', 'lock', 'extra', 'dependency']) {
    const { layout, trustId } = authorized();
    const { root, buildId } = build.prepare(layout, trustId);
    if (kind === 'seal') put(layout.store, 'manifests/' + buildId + '.json', 'malformed');
    if (kind === 'tool') fs.writeFileSync(layout.node, 'different node');
    if (kind === 'lock') put(layout.source, 'desktop/package-lock.json', '{"changed":true}');
    if (kind === 'extra') put(root, 'resources/override.js', 'added');
    if (kind === 'dependency') put(root, pi + 'node_modules/nested/index.js', 'tainted');
    const runtime = desktop(layout);
    await assert.rejects(boot.boot(layout, trustId, runtime), /damaged|trust/i);
    assert.equal(runtime.calls.length, 0, kind);
    assert.equal(status(layout.store).current, null, kind);
  }
});

test('receipt verification still checks packaged dependencies and late source edits without reopening the full base', async t => {
  const { layout, trustId } = authorized();
  const name = pi + 'node_modules/nested/index.js';
  const open = fs.openSync;
  let reopened = 0;
  let checking = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (checking && file === path.join(layout.base, name)) reopened++;
    return open(file, ...args);
  });
  const runtime = desktop(layout, data => {
    checking = true;
    put(path.join(layout.store, 'generations', data.buildId), name, 'tampered');
    return data;
  });
  await assert.rejects(boot.boot(layout, trustId, runtime), /damaged/i);
  assert.equal(reopened, 0, 'post-receipt checks must use the pinned pre-launch runtime hashes');
  assert.equal(status(layout.store).current, null);
  put(layout.source, 'src/cli.ts', 'retry');
  const sourceChange = desktop(layout, data => {
    put(layout.source, 'workbench/new.html', 'late');
    return data;
  });
  await assert.rejects(boot.boot(layout, trustId, sourceChange), /changed/i);
  assert.equal(status(layout.store).current, null);
});
