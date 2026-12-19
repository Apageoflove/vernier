// Offline candidate checks. Only an isolated fake builder can run in this suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const entry = await import('../../scripts/desktop-entry.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/desktop-entry.mjs')) return {};
  throw error;
});
const trust = 'e'.repeat(64);
const scripts = ['local-build-io.mjs', 'local-build-package.mjs', 'local-build-selector.mjs', 'local-build.mjs'];
const config = 'desktop/electron-builder.config.cjs';
const lock = 'desktop/package-lock.json';
const trustedPath = [
  'C:\\Windows\\System32', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0', 'E:\\LLMLocal\\mcp\\runtime\\node',
  'E:\\Must_System\\Git\\Git\\cmd', 'E:\\Must_System\\Anaconda',
];

/** Create only generated fixture files under the isolated user profile. */
function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}

/** Compute independent expectations from the fixture's actual bytes. */
function hash(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** A dummy Node image and inert builder bytes are sufficient for the injected inspector. */
function fixture(main = 'fake-cli') {
  assert.match(os.tmpdir(), /^E:[\\/]/i);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-entry-'));
  const source = path.join(root, 'worktree');
  const node = write(path.join(root, 'node.exe'), 'dummy node');
  const pins = { node: hash(node) };
  for (const name of [...scripts.map(file => 'scripts/' + file), config, lock]) {
    pins[name] = hash(write(path.join(source, name), name === 'scripts/local-build.mjs' ? main : 'fixture: ' + name));
  }
  const calls = [];
  const inspect = (exe, args, options) => {
    calls.push({ exe, args, options });
    return { status: 0, stdout: JSON.stringify({ trustId: trust, buildId: 'd'.repeat(64) }) };
  };
  return { root, source, node, pins, inspect, calls };
}

test('a pinned independent builder is verified before inspection and reused without overwrites', () => {
  assert.equal(typeof entry.stageCandidate, 'function', 'candidate staging API required');
  const f = fixture();
  const result = entry.stageCandidate(trust, f);
  assert.deepEqual(fs.readdirSync(result.builder).sort(), scripts);
  for (const name of scripts) assert.equal(hash(path.join(result.builder, name)), f.pins['scripts/' + name]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].exe, f.node);
  assert.deepEqual(f.calls[0].args, ['--disable-warning=ExperimentalWarning', path.join(result.builder, 'local-build.mjs'), 'inspect']);
  assert.equal(f.calls[0].options.shell, false);
  assert.equal(f.calls[0].options.env.NODE_OPTIONS, undefined);
  assert.equal(f.calls[0].options.env.NODE_PATH, undefined);
  assert.equal(f.calls[0].options.env.ELECTRON_RUN_AS_NODE, undefined);
  const before = fs.statSync(result.command, { bigint: true });
  assert.equal(hash(result.command), result.commandSha256);
  const again = entry.stageCandidate(trust, f);
  assert.equal(again.command, result.command);
  assert.equal(fs.statSync(result.command, { bigint: true }).mtimeNs, before.mtimeNs);
  write(path.join(result.builder, scripts[1]), 'replacement');
  assert.throws(() => entry.stageCandidate(trust, f), /digest|integrity/i);
  assert.equal(fs.readFileSync(path.join(result.builder, scripts[1]), 'utf8'), 'replacement');
});

test('invalid identities, injected path, extra builder, node and worktree drift fail before inspection', () => {
  assert.equal(typeof entry.stageCandidate, 'function', 'pinned staging must exist');
  const f = fixture();
  for (const bad of ['', trust.toUpperCase(), trust + '\n', trust + ' & calc', trust.slice(1), '%PATH%', null]) {
    assert.throws(() => entry.stageCandidate(bad, f), /trust/i);
  }
  assert.throws(() => entry.stageCandidate(trust, { ...f, root: f.root + '&bad' }), /path|sandbox/i);
  assert.equal(f.calls.length, 0);
  for (const name of ['node', config, lock, ...scripts.map(file => 'scripts/' + file), 'scripts/local-build-extra.mjs']) {
    const item = fixture();
    write(name === 'node' ? item.node : path.join(item.source, name), 'tampered');
    assert.throws(() => entry.stageCandidate(trust, item), /digest|integrity|recipe/i);
    assert.equal(item.calls.length, 0, name);
  }
});

test('inspect failures, forged identities, links and modified candidate commands cannot be silently accepted', () => {
  assert.equal(typeof entry.stageCandidate, 'function', 'staging must fail closed');
  const f = fixture();
  for (const inspect of [
    () => ({ status: 0, stdout: '{}' }),
    () => ({ status: 0, stdout: JSON.stringify({ trustId: '0'.repeat(64), buildId: 'a'.repeat(64) }) }),
    () => ({ status: 1, stdout: JSON.stringify({ trustId: trust }) }),
    () => { throw new Error('fake startup exception'); },
  ]) assert.throws(() => entry.stageCandidate(trust, { ...f, inspect }), /inspect|trust|startup/i);
  const result = entry.stageCandidate(trust, f);
  write(result.command, 'downgrade to legacy');
  assert.throws(() => entry.stageCandidate(trust, f), /digest|integrity/i);
  assert.equal(fs.readFileSync(result.command, 'utf8'), 'downgrade to legacy');
  const other = fixture();
  fs.linkSync(other.node, path.join(other.root, 'alias.exe'));
  assert.throws(() => entry.stageCandidate(trust, other), /link|unsafe/i);
  assert.equal(other.calls.length, 0);
});

test('the template fixes its runtime, command and data roots without forwarding caller input', () => {
  assert.equal(typeof entry.stageCandidate, 'function');
  const f = fixture();
  const candidate = entry.stageCandidate(trust, f);
  const cmd = fs.readFileSync(candidate.command, 'utf8');
  assert.match(cmd, /C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoLogo -NoProfile -NonInteractive -Command/);
  assert.match(cmd, /Get-FileHash/);
  for (const pin of Object.values(f.pins)) assert.ok(cmd.toLowerCase().includes(pin));
  for (const arg of ['%*', '%1', '-EncodedCommand', 'ExecutionPolicy', '--prefer-local-version', 'win-unpacked', 'launch-local-version']) {
    assert.ok(!cmd.includes(arg), arg);
  }
  assert.ok(cmd.includes('boot ' + trust));
  assert.ok(cmd.split('\r\n').every(line => line.length < 8191));
  assert.ok(cmd.includes('choice.exe'));
  assert.match(cmd, /set "NODE_OPTIONS="/i);
  assert.match(cmd, /set "NODE_PATH="/i);
  assert.match(cmd, /set "ELECTRON_RUN_AS_NODE="/i);
  assert.deepEqual(f.calls[0].options.env.PATH.split(';'), trustedPath);
  assert.equal(f.calls[0].options.env.PORTABLE_EXECUTABLE_DIR, 'F:\\harness\\trutina-permission-review-a1\\profile');
  for (const name of ['HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'APPDATA', 'LOCALAPPDATA', 'npm_config_cache',
    'PI_CODING_AGENT_DIR', 'XDG_CACHE_HOME', 'PSModuleAnalysisCachePath']) assert.match(f.calls[0].options.env[name], /^E:\\/i);
});

test('production CLI exposes only stage with one lowercase pin and rejects every launch or downgrade switch', () => {
  const file = path.resolve('scripts/desktop-entry.mjs');
  for (const args of [[], ['boot', trust], ['stage', trust, '--force'], ['stage', trust + '&whoami'],
    ['stage', 'auto'], ['stage', trust.toUpperCase()], ['--prefer-local-version']]) {
    const r = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.equal(r.stdout, '');
    assert.equal(JSON.parse(r.stderr).code, 'USAGE');
  }
});

test('published pin set matches the exact installed offline tools without executing the builder', () => {
  assert.equal(typeof entry.checkRecipe, 'function');
  const checked = entry.checkRecipe();
  assert.equal(checked.node, hash(process.execPath));
  for (const name of [...scripts.map(n => 'scripts/' + n), config, lock]) assert.equal(checked[name], hash(name), name);
});

/** Launch only the fixture command file. Its fake main never imports the application's builder. */
function command(candidate, answer = 'X') {
  assert.ok(candidate.command.startsWith(os.tmpdir() + path.sep + 'desktop-entry-'));
  const run = spawnSync('C:\\Windows\\System32\\cmd.exe',
    ['/d', '/q', '/v:off', '/c', candidate.command, '--arbitrary', 'downgrade'], {
      cwd: path.dirname(candidate.command), input: answer + '\r\n', timeout: 7000, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, PATH: path.join(os.tmpdir(), 'untrusted'), NODE_OPTIONS: '--bad-option', NODE_PATH: 'malicious', TRUTINA_BUILD_ID: 'spoof',
        ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1', HARNESS_DESKTOP_BACKEND: 'other', npm_config_script_shell: 'other',
        PSModulePath: os.tmpdir(), DOTNET_STARTUP_HOOKS: 'other', COR_ENABLE_PROFILING: '0' },
    });
  if (run.error) throw run.error;
  return { status: run.status, output: run.stdout + '\n' + run.stderr };
}

/** Real cmd and PowerShell verify a test-only executable running a dummy script. */
function fakeRuntime() {
  const f = fixture([
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const home = process.env.HOME;",
    "fs.appendFileSync(path.join(home, 'args.jsonl'), JSON.stringify({ args: process.argv.slice(2), env: process.env }) + '\\n');",
    "const mode = fs.readFileSync(path.join(home, 'mode'), 'utf8');",
    "if (mode === 'retry') { fs.writeFileSync(path.join(home, 'mode'), 'ready'); throw Error('try again'); }",
    "if (mode === 'malformed') { console.log(JSON.stringify({action:'ready',pid:'invalid',trustId:process.argv[3],buildId:'b'.repeat(64)+'\\n'})); process.exit(0); }",
    "if (mode === 'zero') process.exit(0);",
    "if (mode === 'throw') throw Error('test-only startup failure');",
    "console.log(JSON.stringify({ action:mode, pid:process.pid, trustId:process.argv[3], buildId:'b'.repeat(64) }));",
  ].join('\n'));
  fs.copyFileSync(process.execPath, f.node);
  f.pins.node = hash(f.node);
  const candidate = entry.stageCandidate(trust, f);
  const home = path.join(f.root, 'profile');
  const calls = path.join(home, 'args.jsonl');
  const mode = write(path.join(home, 'mode'), 'ready');
  return { f, candidate, home, mode, calls };
}

test('Windows command accepts only verified success and strips caller flags, profiles and environment hooks', () => {
  const { candidate, home, calls, mode } = fakeRuntime();
  const run = command(candidate);
  assert.equal(run.status, 0, run.output);
  assert.doesNotMatch(run.output, /Retry/);
  const { args, env } = JSON.parse(fs.readFileSync(calls, 'utf8'));
  assert.deepEqual(args, ['boot', trust]);
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'HARNESS_DESKTOP_BACKEND', 'ELECTRON_RUN_AS_NODE', 'TRUTINA_BUILD_ID',
    'ELECTRON_NO_ASAR', 'npm_config_script_shell', 'DOTNET_STARTUP_HOOKS']) assert.equal(env[key], undefined, key);
  assert.equal(env.HOME, home);
  assert.deepEqual(env.PATH.split(';'), trustedPath);
  for (const dir of trustedPath.slice(-2)) assert.ok(fs.statSync(dir).isDirectory(), dir);
  assert.equal(env.USERPROFILE, home);
  assert.equal(env.PORTABLE_EXECUTABLE_DIR, 'F:\\harness\\trutina-permission-review-a1\\profile');
  write(mode, 'downgrade');
  const old = command(candidate);
  assert.equal(old.status, 1, old.output);
  assert.match(old.output, /missing verified launch result/);
  write(mode, 'throw');
  const failed = command(candidate);
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /test-only startup failure/);
  assert.match(failed.output, /Retry.*Exit/);
});

test('Windows command retries explicitly and rejects an empty or malformed successful reply', () => {
  const { candidate, mode, calls } = fakeRuntime();
  write(mode, 'retry');
  const retried = command(candidate, 'R');
  assert.equal(retried.status, 0, retried.output);
  assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 2);
  for (const value of ['zero', 'malformed']) {
    write(mode, value);
    const rejected = command(candidate);
    assert.equal(rejected.status, 1, value + ' ' + rejected.output);
    assert.match(rejected.output, /Retry.*Exit/);
  }
});

test('Windows preflight blocks changed Node, copied scripts, source scripts and packaging config before spawn', () => {
  const { candidate, f, calls } = fakeRuntime();
  for (const file of [path.join(f.source, config), path.join(f.source, 'scripts', scripts[0]),
    ...scripts.map(name => path.join(candidate.builder, name)), f.node]) {
    const before = fs.readFileSync(file);
    write(file, 'replaced');
    const result = command(candidate);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /HASH:/);
    assert.equal(fs.existsSync(calls), false);
    write(file, before);
  }
});
