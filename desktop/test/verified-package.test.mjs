// Verify the native launch protocol in an isolated fixture without running any candidate executable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as io from '../../scripts/local-build-io.mjs';

const generation = path.join(os.tmpdir(), 'fixture');
const files = [{ name: '资源/app.asar', hash: io.sha('a'), size: 1 }, { name: 'empty', hash: io.sha(''), size: 0 }];

test('only a complete, matching native receipt accepts the full external manifest', () => {
  assert.equal(typeof io.checkVerifiedPackage, 'function');
  const ok = 'OK 2 1 1\r\n';
  let calls = 0;
  io.checkVerifiedPackage(generation, files, (args, input) => {
    calls++;
    assert.equal(args[0], generation);
    assert.equal(input, files.map(f => [f.hash, f.size, f.name].join('\t') + '\n').join(''));
    return ok;
  });
  assert.equal(calls, 1);
  for (const output of ['', 'OK 1 1 1\r\n', 'OK 2 0 1\r\n', 'OK 2 1 0\r\n', ok + ok, ok + 'extra'])
    assert.throws(() => io.checkVerifiedPackage(generation, files, () => output), /damaged generation/);
  assert.throws(() => io.checkVerifiedPackage(generation, files, () => { throw Error('timeout'); }), /timeout/);
  for (const change of [{ name: 'bad\tfile' }, { name: '../test' }, { name: 'aux' }, { name: 'empty' },
    { name: 'EMPTY' }, { size: -1 }, { hash: 'bad' }, { name: 'x\n' }]) {
    assert.throws(() => io.checkVerifiedPackage(generation, [...files, { ...files[0], ...change }], () => assert.fail('bad input reached verifier')), /unsafe/);
  }
});

test('native process rows require a complete frame, exact PID, path and explicit window bit', () => {
  assert.equal(typeof io.verifiedInstances, 'function');
  const exe = 'F:\\示例\\trutina.exe';
  const b64 = Buffer.from(exe).toString('base64');
  const rows = 'INSTANCES 2\n2\t1\t' + b64 + '\n3\t0\t' + b64 + '\nEND\n';
  assert.deepEqual(io.verifiedInstances(args => {
    assert.deepEqual(args, ['instances']);
    return rows;
  }), [{ pid: 2, path: exe, visible: true }, { pid: 3, path: exe, visible: false }]);
  assert.deepEqual(io.verifiedInstances(() => 'INSTANCES 0\nEND\n'), []);
  for (const bad of ['', 'INSTANCES 0\n', rows + '\n', rows.replace('2\n', '1\n'), rows.replace('3\t', '2\t'),
    rows.replace('2\t', '0\t'), rows.replace('\t1\t', '\ttrue\t'), rows.replace(b64, 'YQ=='), rows.replace(b64, '$')])
    assert.throws(() => io.verifiedInstances(() => bad), /process/);
});

test('the native source is present as independently verifiable, non-executable input', () => {
  const source = path.resolve('scripts/verified-package.cs');
  assert.ok(fs.lstatSync(source).isFile());
  assert.equal(io.digestFile(source).hash, io.verifierPins.source);
});

test('verifier directory rejects .config, links and either modified input before execution', () => {
  assert.equal(typeof io.checkVerifierFiles, 'function');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-'));
  const pins = { source: io.sha('fixture source'), executable: io.sha('never executed') };
  const source = path.join(root, 'verified-package.cs'), bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const exe = path.join(bin, 'VerifiedPackage.exe');
  fs.writeFileSync(source, 'fixture source', { flag: 'wx' });
  fs.writeFileSync(exe, 'never executed', { flag: 'wx' });
  assert.equal(io.checkVerifierFiles(source, bin, pins), exe);
  for (const key of ['source', 'executable']) {
    assert.throws(() => io.checkVerifierFiles(source, bin, { ...pins, [key]: io.sha('changed') }), /trust/);
  }
  fs.symlinkSync(bin, bin + '-alias', 'junction');
  assert.throws(() => io.checkVerifierFiles(source, bin + '-alias', pins), /unsafe/);
  fs.writeFileSync(exe + '.config', '', { flag: 'wx' });
  assert.throws(() => io.checkVerifierFiles(source, bin, pins), /unexpected/);
});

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

test('verified preflight and ACK both require every byte, even after a successful first scan', async () => {
  const build = await import('../../scripts/local-build-package.mjs');
  assert.equal(typeof build.prepareVerifiedBoot, 'function');
  const layout = miniature();
  const { trustId } = build.inspect(layout);
  const generation = build.prepare(layout, trustId);
  const scans = [];
  /** Recalculate the fixture hashes independently when asked for a native receipt. */
  function invoke([root], input) {
    assert.equal(root, generation.root);
    const entries = io.scan(root);
    const actual = entries.map(e => [e.hash, e.size, e.name].join('\t')).sort();
    scans.push(actual);
    if (actual.join('\n') !== input.trimEnd().split('\n').sort().join('\n')) return 'REJECT';
    const all = fs.readdirSync(root, { recursive: true, withFileTypes: true });
    return 'OK ' + entries.length + ' ' + all.filter(e => e.isDirectory()).length + ' ' +
      entries.reduce((sum, entry) => sum + entry.size, 0) + '\r\n';
  }
  const ready = build.prepareVerifiedBoot(layout, trustId, invoke);
  assert.equal(scans.length, 1);
  ready.checkTrial();
  assert.equal(scans.length, 2);
  assert.deepEqual(scans[0], scans[1]);
  const dep = path.join(generation.root, 'resources/backend/harness/knowledge-vector-runtime/model/model_int8.onnx');
  fs.writeFileSync(dep, Buffer.alloc(fs.statSync(dep).size));
  assert.throws(() => ready.checkTrial(), /damaged generation/);
  assert.throws(() => build.prepareVerifiedBoot(layout, trustId, invoke), /damaged generation/);
  assert.equal(scans.length, 4);
});

test('independent boot refuses a fixture, extra arguments and live verifier path overrides', async () => {
  const { runCli } = await import('../../scripts/local-build.mjs');
  const pins = 'a'.repeat(64);
  const layout = miniature();
  const runtime = { launch: () => assert.fail('untrusted launch'), instances: () => assert.fail('unexpected query') };
  for (const args of [['verified-boot', pins], ['verified-boot', pins, layout.node], ['verified-boot', pins.toUpperCase()]]) {
    const output = [];
    const code = await runCli(args, { layout, runtime, stdout: () => assert.fail('success'), stderr: line => output.push(JSON.parse(line)) });
    assert.equal(code, 1);
    assert.equal(output.at(-1).code, args.length === 2 && args[1] === pins ? 'TRUST' : 'USAGE');
    assert.ok(!fs.existsSync(layout.store));
  }
});

test('the fixed entry binds both tool hashes and holds the verifier while starting the verified builder', () => {
  const source = fs.readFileSync(new URL('../../scripts/desktop-entry.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes(String.raw`F:\\harness\\tmp\\trutina-sprint-1213\\desktop-entry`));
  for (const hash of Object.values(io.verifierPins)) assert.ok(source.includes(hash), hash);
  assert.ok(source.includes('verified-boot'));
  assert.match(source, /GetFileSystemEntries\(\$vdir\)\.Length -ne 1/);
  assert.match(source, /checks\.push\(\[verifierSource, verifier\.source\], \[verifierExe, verifier\.executable\]\)/);
  assert.ok(source.includes('line.length >= 8191'));
});
