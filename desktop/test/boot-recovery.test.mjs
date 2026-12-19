// Inject failures into isolated, inert generations. No installed process or selector is queried.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as launch from '../../scripts/local-build.mjs';
import * as io from '../../scripts/local-build-io.mjs';
import * as build from '../../scripts/local-build-package.mjs';
import { save, status } from '../../scripts/local-build-selector.mjs';

/** Build only the minimal inert data layout expected by the existing offline recipe. */
function miniature() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-trial-'));
  const source = path.join(root, 'source'), store = path.join(root, 'store'), base = path.join(root, 'base');
  /** Each fixture path is written exactly once. */
  function put(dir, name, body = name) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { flag: 'wx' });
    return file;
  }
  const config = fs.readFileSync(new URL('../electron-builder.config.cjs', import.meta.url), 'utf8');
  put(source, 'desktop/electron-builder.config.cjs', config);
  put(source, 'desktop/package-lock.json', '{}');
  for (const token of config.match(/^  files: \[(.*)\],\r?$/m)[1].split(', ')) {
    const name = token.slice(1, -1);
    if (!name.includes('*') && !name.startsWith('!')) put(source, 'desktop/' + name, name === 'package.json' ? '{"main":"main.js"}' : name);
  }
  for (const name of ['desktop/pages/loading.html', 'desktop/assets/tray/dark.png', 'workbench/index.html',
    'package.json', 'src/cli.ts', 'src/chat/engine.ts']) put(source, name);
  const vector = 'resources/backend/harness/knowledge-vector-runtime/';
  for (const name of ['trutina.exe', vector + 'node_modules/onnxruntime-node/package.json', vector + 'model/model_int8.onnx',
    'resources/backend/pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/package.json']) put(base, name);
  return { base, source, store, node: put(root, 'node.exe') };
}

/** Model the verified helper with real file reads and a fake child that signs nothing on its own. */
function sandbox() {
  const layout = miniature();
  const { store } = layout;
  const { trustId } = build.inspect(layout);
  const original = build.prepare(layout, trustId);
  const { buildId, root, components } = original;
  const seal = path.join(store, 'manifests', buildId + '.json');
  const dep = 'resources/backend/harness/knowledge-vector-runtime/model/model_int8.onnx';
  const calls = [], scans = [], live = [];
  const runtime = {
    timeoutMs: 500, instances: () => live,
    launch(exe, challenge) {
      const nonce = challenge.TRUTINA_BOOT_NONCE, file = challenge.TRUTINA_BOOT_RECEIPT;
      assert.equal(challenge.TRUTINA_BUILD_ID, buildId);
      assert.deepEqual(status(store).pending, { buildId, nonce });
      const app = { pid: 421, exitCode: null, signalCode: null, kill() { this.killed = true; }, unref() {} };
      calls.push({ exe, nonce, file, app });
      fs.writeFileSync(file, JSON.stringify({ buildId, nonce, ...components }), { flag: 'wx' });
      live.push({ pid: app.pid, path: exe, visible: true });
      return app;
    },
  };
  /** Missing or changed regular bytes are distinct from helper errors and unexpected entries. */
  function invoke([dir], input) {
    scans.push(dir);
    const real = io.scan(dir);
    const expected = JSON.parse(fs.readFileSync(seal)).files;
    assert.equal(input, expected.map(f => [f.hash, f.size, f.name].join('\t') + '\n').join(''));
    const names = new Set(expected.map(e => e.name));
    if (real.some(e => !names.has(e.name))) throw Error('unknown member');
    if (real.length !== expected.length || real.some(f => !input.includes([f.hash, f.size, f.name].join('\t') + '\n')))
      throw Object.assign(Error('damaged generation'), { code: 'PACKAGE_CONTENT' });
    const dirs = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isDirectory());
    return 'OK ' + real.length + ' ' + dirs.length + ' ' + real.reduce((sum, f) => sum + f.size, 0) + '\r\n';
  }
  const run = (check = invoke) => launch.bootVerified(layout, trustId, runtime, check);
  const pending = () => save(store, status(store), { ...status(store), pending: { buildId, nonce: 'a'.repeat(32) } });
  return { layout, store, original, buildId, root, trustId, seal, dep, runtime, calls, scans, live, run, pending, invoke };
}

test('only verified boot clears a consistent pending and challenges the exact same build with a fresh nonce', async () => {
  const f = sandbox();
  const before = f.pending();
  await assert.rejects(launch.boot(f.layout, f.trustId, f.runtime), /pending/);
  assert.deepEqual(status(f.store), before);
  const result = await f.run();
  assert.equal(result.buildId, f.buildId);
  assert.equal(result.recovery, 'interrupted-pending');
  assert.equal(result.action, 'ready');
  assert.equal(f.calls.length, 1);
  assert.notEqual(f.calls[0].nonce, before.pending.nonce);
  assert.equal(status(f.store).current.nonce, f.calls[0].nonce);
  assert.equal(status(f.store).pending, null);
  assert.equal(status(f.store).revision, before.revision + 3);
  assert.equal(fs.existsSync(f.calls[0].file + '.ready'), true);
  assert.deepEqual(f.scans, [f.root, f.root]);
});

test('a running instance, inconsistent records, stale pending or changed base prevents clearing pending', async () => {
  for (const fault of ['live', 'state', 'identity', 'base', 'ready', 'routing', 'helper', 'enumeration']) {
    const f = sandbox(), before = f.pending();
    if (fault === 'live') f.live.push({ pid: 5, path: 'elsewhere' });
    if (fault === 'state') fs.appendFileSync(path.join(f.store, 'recovery', '1.b.json'), '!');
    if (fault === 'identity') save(f.store, before, { ...before, pending: { ...before.pending, buildId: '0'.repeat(64) } });
    if (fault === 'base') fs.appendFileSync(path.join(f.layout.base, 'trutina.exe'), 'extra');
    if (fault === 'routing') fs.writeFileSync(path.join(f.store, 'routing.json'), '{}');
    if (fault === 'enumeration') f.runtime.instances = () => { throw Error('process read failed'); };
    if (fault === 'ready') {
      fs.mkdirSync(path.join(f.store, 'receipts'));
      fs.writeFileSync(path.join(f.store, 'receipts', before.pending.nonce + '.json.ready'), '{}');
    }
    await assert.rejects(f.run(fault === 'helper' ? () => { throw Error('verifier timeout'); } : f.invoke));
    assert.equal(f.calls.length, 0, fault);
    if (fault === 'state') assert.throws(() => status(f.store), /recovery/);
    else assert.equal(status(f.store).pending.nonce, before.pending.nonce, fault);
  }
});

test('same-build standby preserves damaged originals and the external seal, with independent startup and ACK scans', async () => {
  for (const fault of ['changed', 'missing', 'absent']) {
    const f = sandbox(), file = path.join(f.root, f.dep);
    const seal = fs.readFileSync(f.seal);
    if (fault === 'changed') fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size));
    else if (fault === 'missing') fs.renameSync(file, path.join(f.store, 'saved-file'));
    else fs.renameSync(f.root, path.join(f.store, 'saved-tree'));
    const standby = path.join(f.store, 'standby', f.buildId);
    const answer = await f.run();
    assert.equal(answer.recovery, 'same-build-standby');
    assert.equal(answer.root, standby);
    assert.equal(answer.buildId, f.buildId);
    assert.equal(f.calls[0].exe, path.join(standby, 'trutina.exe'));
    assert.deepEqual(f.scans.slice(-2), [standby, standby]);
    assert.deepEqual(fs.readFileSync(f.seal), seal);
    assert.equal(status(f.store).current.buildId, f.buildId);
    assert.deepEqual(io.scan(standby).map(e => e.hash).sort(), JSON.parse(seal).files.map(e => e.hash).sort());
    if (fault === 'changed') assert.ok(fs.readFileSync(file).every(b => b === 0));
    else assert.equal(fs.existsSync(file), false);
    f.live.length = 0;
    const second = await f.run();
    assert.equal(second.root, standby);
    assert.equal(second.buildId, f.buildId);
    assert.notEqual(f.calls[0].nonce, f.calls[1].nonce);
  }
});

test('unknown errors, links, extra directories, stale authority and changed inputs never authorize a copy', async () => {
  for (const fault of ['extra', 'link', 'hardlink', 'seal', 'base', 'live', 'helper', 'protocol', 'state', 'process']) {
    const f = sandbox();
    const file = path.join(f.root, f.dep);
    fs.appendFileSync(file, '!');
    if (fault === 'extra') fs.mkdirSync(path.join(f.root, 'empty'));
    if (fault === 'link') fs.symlinkSync(f.layout.source, path.join(f.root, 'alias'), 'junction');
    if (fault === 'hardlink') fs.linkSync(file, path.join(f.store, 'alias'));
    if (fault === 'seal') fs.appendFileSync(f.seal, ' ');
    if (fault === 'base') fs.appendFileSync(path.join(f.layout.base, 'trutina.exe'), '!');
    if (fault === 'live') f.live.push({ pid: 3, path: 'other' });
    if (fault === 'process') f.runtime.instances = () => { throw Error('enumeration error'); };
    if (fault === 'state') {
      f.pending();
      fs.appendFileSync(path.join(f.store, 'recovery', '1.a.json'), '!');
    }
    const check = fault === 'helper' ? () => { throw Error('verifier failed'); } : fault === 'protocol' ? () => 'MISMATCH' : f.invoke;
    await assert.rejects(f.run(check));
    assert.equal(f.calls.length, 0, fault);
    assert.equal(fs.existsSync(path.join(f.store, 'standby', f.buildId)), false, fault);
    assert.equal(fs.readFileSync(file, 'utf8').endsWith('!'), true);
  }
});

test('a failed copy is never published and can be retried without deleting interrupted work', async () => {
  const f = sandbox();
  fs.appendFileSync(path.join(f.root, f.dep), '!');
  const standby = path.join(f.store, 'standby', f.buildId);
  await assert.rejects(f.run((args, input) => {
    if (args[0] !== f.root) throw Error('interrupted verification');
    return f.invoke(args, input);
  }), /interrupted verification/);
  assert.equal(fs.existsSync(standby), false);
  const staging = fs.readdirSync(path.dirname(standby));
  assert.equal(staging.length, 1);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.run()).root, standby);
  assert.ok(fs.existsSync(path.join(path.dirname(standby), staging[0])));
});

test('standby cannot launch after a concurrent edit, and ACK failure never issues ready', async () => {
  for (const fault of ['original', 'source', 'seal', 'process', 'ack']) {
    const f = sandbox(), file = path.join(f.root, f.dep);
    fs.appendFileSync(file, '!');
    const before = status(f.store);
    await assert.rejects(f.run((args, input) => {
      const result = f.invoke(args, input);
      if (args[0] !== f.root) {
        if (fault === 'original') fs.appendFileSync(file, '!');
        if (fault === 'source') fs.appendFileSync(path.join(f.layout.source, 'src/cli.ts'), '!');
        if (fault === 'seal') fs.appendFileSync(f.seal, '!');
        if (fault === 'process') f.live.push({ pid: 1, path: 'other' });
        if (fault === 'ack' && f.calls.length) throw Error('lost ACK');
      }
      return result;
    }));
    assert.equal(f.calls.length, fault === 'ack' ? 1 : 0);
    if (fault === 'ack') {
      assert.ok(f.calls[0].app.killed);
      assert.equal(fs.existsSync(f.calls[0].file + '.ready'), false);
    }
    assert.deepEqual(status(f.store).current, before.current);
    assert.equal(status(f.store).pending, null);
  }
});

test('only the native mismatch frame can request recovery, never an execution error or malformed output', () => {
  const result = { status: 2, signal: null, stdout: '', stderr: 'MISMATCH\r\n' };
  assert.throws(() => io.verifierReply(result), { code: 'PACKAGE_CONTENT' });
  for (const change of [{ status: 1 }, { error: Error('timeout') }, { stdout: 'OK' }, { signal: 'SIGTERM' }, { stderr: 'REJECT' }])
    assert.throws(() => io.verifierReply({ ...result, ...change }), e => e.code !== 'PACKAGE_CONTENT');
  assert.throws(() => io.verifierReply(result, true), /process/);
});

test('an unsealed upgrade resumes only a verified subset and never reconstructs a previously selected or pending seal', async () => {
  for (const fault of ['subset', 'extra', 'changed', 'pending', 'selected', 'changed-base', 'busy']) {
    const f = sandbox();
    const original = fs.readFileSync(f.seal);
    fs.renameSync(f.seal, f.seal + '.held');
    if (fault === 'selected') {
      const current = { buildId: f.buildId, nonce: 'b'.repeat(32), pid: 1, ...f.original.components };
      save(f.store, status(f.store), { ...status(f.store), current });
    }
    if (fault === 'pending') f.pending();
    if (fault === 'busy') f.live.push({ pid: 99 });
    if (fault === 'extra') fs.mkdirSync(path.join(f.root, 'surprise'));
    if (fault === 'changed') fs.appendFileSync(path.join(f.root, 'trutina.exe'), '!');
    if (fault === 'changed-base') fs.appendFileSync(path.join(f.layout.base, 'trutina.exe'), '!');
    const dep = path.join(f.root, f.dep);
    fs.renameSync(dep, path.join(f.store, 'missing'));
    const run = f.run((args, input) => {
      if (fs.existsSync(f.seal)) return f.invoke(args, input);
      const entries = JSON.parse(original).files;
      assert.equal(input, entries.map(x => [x.hash, x.size, x.name].join('\t') + '\n').join(''));
      const actual = io.scan(args[0]);
      if (actual.length < entries.length) {
        assert.equal(actual.length, entries.length - 1);
        assert.ok(actual.every(a => entries.some(b => a.name === b.name && a.hash === b.hash)));
        throw Object.assign(Error('missing file'), { code: 'PACKAGE_CONTENT' });
      }
      assert.deepEqual(actual.map(x => x.hash).sort(), entries.map(x => x.hash).sort());
      const count = fs.readdirSync(args[0], { recursive: true, withFileTypes: true }).filter(e => e.isDirectory()).length;
      return 'OK ' + actual.length + ' ' + count + ' ' + actual.reduce((sum, x) => sum + x.size, 0) + '\r\n';
    });
    if (fault === 'subset') {
      const result = await run;
      assert.equal(result.recovery, 'resumed-upgrade');
      assert.deepEqual(fs.readFileSync(f.seal), original);
      assert.equal(result.buildId, f.buildId);
    } else {
      await assert.rejects(run);
      assert.equal(f.calls.length, 0, fault);
      assert.equal(fs.existsSync(dep), false, fault);
      assert.equal(fs.existsSync(f.seal), false, fault);
    }
  }
});

test('missing generation and seal for an interrupted challenge cannot be treated as a new build', async () => {
  const f = sandbox();
  const state = f.pending();
  fs.renameSync(f.seal, f.seal + '.held');
  fs.renameSync(f.root, f.root + '-held');
  await assert.rejects(f.run(), /seal/);
  assert.equal(fs.existsSync(f.root), false);
  assert.equal(fs.existsSync(f.seal), false);
  assert.deepEqual(status(f.store), state);
});

test('pending clearance refuses late base drift and a nonce that merely coerces to valid text', async () => {
  for (const fault of ['late-base', 'nonce']) {
    const f = sandbox();
    const state = f.pending();
    if (fault === 'nonce') save(f.store, state, { ...state, pending: { ...state.pending, nonce: [state.pending.nonce] } });
    const before = status(f.store);
    await assert.rejects(f.run((args, input) => {
      const result = f.invoke(args, input);
      if (fault === 'late-base') fs.appendFileSync(path.join(f.layout.base, 'trutina.exe'), '!');
      return result;
    }));
    assert.deepEqual(status(f.store), before);
    assert.equal(f.calls.length, 0);
  }
});
