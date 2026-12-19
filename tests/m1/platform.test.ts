/** Platform helpers: data root, protected-root defaults and validation, tool lookup, settings defaults. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { applySettingsPatch, defaultSettings } from '../../src/chat/store.ts';
import { dataPointerCandidates, dataRoot, defaultProtectedRoots, findPlaywrightRoot, findRtk, findTool, isInsidePath, isPlatformAbsolute, legacyDataRoot, normalizeProtectedRoots, platformDataRoot, readDataPointer, samePath, whichSync, withProtectedFloor } from '../../src/platform.ts';
import { isWindows, tmpRoot, windowsOnly } from '../helpers/platform.ts';

test('HARNESS_DATA_ROOT overrides the platform default data root', t => {
  const scratch = mkdtempSync(join(tmpRoot, 'trutina-default-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const custom = join(scratch, 'custom-data');
  assert.ok(samePath(dataRoot({ HARNESS_DATA_ROOT: custom }), custom));
  const base = join(scratch, isWindows ? 'appdata' : 'xdg-data');
  const env = isWindows ? { APPDATA: base } : { XDG_DATA_HOME: base };
  const current = join(base, isWindows ? 'Trutina' : 'trutina');
  const legacy = join(base, isWindows ? 'ZhihengHarness' : 'zhiheng-harness');
  assert.equal(dataRoot(env), current, 'the OS application-data directory, never a development-machine path');
  mkdirSync(legacy, { recursive: true });
  assert.equal(dataRoot(env), legacy, 'the prior Trutina name is used only while the current one is missing');
  mkdirSync(current, { recursive: true });
  assert.equal(dataRoot(env), current);
});

test('desktop pointers prefer explicit then Trutina then legacy and skip invalid targets', t => {
  const tmp = mkdtempSync(join(tmpRoot, 'trutina-pointers-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const env = { APPDATA: tmp, XDG_CONFIG_HOME: tmp, HARNESS_DATA_POINTER: join(tmp, 'explicit.json') };
  const [explicit, current, legacy] = dataPointerCandidates(env);
  assert.equal(current, join(tmp, isWindows ? 'Trutina' : 'trutina', 'current-data-root.json'));
  assert.equal(legacy, join(tmp, isWindows ? 'ZhihengHarness' : 'zhiheng-harness', 'current-data-root.json'));
  const explicitRoot = join(tmp, 'explicit-data');
  const oldRoot = join(tmp, 'old-data');
  const newRoot = join(tmp, 'new-data');
  for (const dir of [explicitRoot, oldRoot, newRoot, join(tmp, isWindows ? 'Trutina' : 'trutina'), join(tmp, isWindows ? 'ZhihengHarness' : 'zhiheng-harness')]) mkdirSync(dir);
  writeFileSync(legacy!, JSON.stringify({ dataRoot: oldRoot, runtime: join(oldRoot, 'runtime') }));
  writeFileSync(current!, JSON.stringify({ dataRoot: join(tmp, 'missing') }));
  assert.equal(dataRoot(env), oldRoot);
  writeFileSync(current!, JSON.stringify({ dataRoot: newRoot, runtime: join(oldRoot, 'runtime') }));
  assert.deepEqual(readDataPointer(env), { file: current, dataRoot: newRoot, runtime: null });
  writeFileSync(explicit!, JSON.stringify({ dataRoot: explicitRoot, runtime: join(explicitRoot, 'run') }));
  assert.deepEqual(readDataPointer(env), { file: explicit, dataRoot: explicitRoot, runtime: join(explicitRoot, 'run') });
  assert.equal(dataRoot({ ...env, HARNESS_DATA_ROOT: newRoot }), newRoot);
});

test('dataRoot() without configuration is never the former Windows default and never inside a protected root', t => {
  const scratch = mkdtempSync(join(tmpRoot, 'trutina-startup-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const base = join(scratch, isWindows ? 'appdata' : 'xdg-data');
  const expected = join(base, isWindows ? 'Trutina' : 'trutina');
  assert.equal(platformDataRoot(isWindows ? { APPDATA: base } : { XDG_DATA_HOME: base }), expected);
  assert.equal(existsSync(expected), false, 'resolving the default creates nothing');
  assert.ok(!samePath(dataRoot(), legacyDataRoot), 'the former Windows default is never the data root');
  assert.ok(isPlatformAbsolute(dataRoot()), dataRoot());
  for (const root of defaultProtectedRoots()) assert.equal(isInsidePath(root, dataRoot()), false, root);
});

test('a clean default CLI run stays in its own data root and writes nothing into the personal Codex root', t => {
  const scratch = mkdtempSync(join(tmpRoot, 'trutina-clean-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const appData = join(scratch, isWindows ? 'appdata' : 'xdg-data');
  const expected = join(appData, isWindows ? 'Trutina' : 'trutina');
  const runtime = join(expected, 'harness');
  const env: NodeJS.ProcessEnv = {
    ...process.env, HARNESS_DATA_ROOT: '', HARNESS_DATA_POINTER: join(scratch, 'absent.json'),
    HOME: scratch, USERPROFILE: scratch, APPDATA: appData, XDG_DATA_HOME: appData, XDG_CONFIG_HOME: join(scratch, 'config'),
    TEMP: join(scratch, 'temp'), TMP: join(scratch, 'temp'), TMPDIR: join(scratch, 'temp'),
  };
  delete env.HARNESS_PROTECT_SYSTEM_DRIVE;
  // The directories the removed launcher and tool fallbacks used to write into; read-only snapshots.
  const codexBefore = [legacyDataRoot, join(legacyDataRoot, 'harness'), join(legacyDataRoot, 'tmp')]
    .filter((dir) => existsSync(dir)).map((dir) => [dir, readdirSync(dir).sort()] as const);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
    "const cli = await import('./src/cli.ts'); await cli.main(['doctor']);"
    + " const { dataRoot } = await import('./src/platform.ts');"
    + " process.stdout.write('\\n' + JSON.stringify({ after: dataRoot(), home: process.env.HOME, appdata: process.env.APPDATA }));"],
  { cwd: join(import.meta.dirname, '..', '..'), encoding: 'utf8', timeout: 30_000, env });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [reportLine, probeLine] = result.stdout.split('\n').filter((line) => line.trim());
  const report = JSON.parse(reportLine!);
  assert.ok(samePath(report.dataRoot, expected), `${report.dataRoot} is not ${expected}`);
  assert.ok(samePath(report.runtime, runtime), report.runtime);
  assert.ok(existsSync(runtime), 'the default data root is created on demand');
  assert.equal(existsSync(join(appData, isWindows ? 'ZhihengHarness' : 'zhiheng-harness')), false);
  // The prepared runtime rewrote HOME and APPDATA for its child tools; the data root must not follow the new values.
  const probe = JSON.parse(probeLine!) as { after: string; home: string; appdata: string };
  assert.ok(samePath(probe.home, join(runtime, 'home')), probe.home);
  assert.ok(samePath(probe.appdata, join(runtime, 'home', 'roaming')), probe.appdata);
  assert.ok(samePath(probe.after, expected), `${probe.after} is not ${expected}`);
  for (const [dir, before] of codexBefore) assert.deepEqual(readdirSync(dir).sort(), before, `${dir} gained entries`);
});

test('the installed launcher only discovers the desktop pointer and rewrites no environment of its own', () => {
  const cmd = readFileSync(join(import.meta.dirname, '..', '..', 'harness.cmd'), 'utf8');
  assert.equal(/codex/i.test(cmd), false, 'no personal Codex path is shipped');
  const installed = cmd.slice(cmd.indexOf('\n:installed_env'), cmd.indexOf('\n:common_env'));
  assert.match(installed, /call :desktop_pointer/);
  assert.deepEqual([...installed.matchAll(/^set "([A-Za-z_]+)=/gm)].map((match) => match[1]), [],
    'the installed branch sets no variable of its own');
  const development = cmd.slice(0, cmd.indexOf('\n:installed_env'));
  assert.match(development, /set "HARNESS_DATA_ROOT=F:\\harness\\data"/, 'the development workspace keeps its own data root');
});

test('the launcher keeps an explicit HARNESS_NODE, otherwise runs node.exe from PATH, and passes the exit code through', { skip: windowsOnly }, t => {
  const repo = join(import.meta.dirname, '..', '..');
  const scratch = mkdtempSync(join(tmpRoot, 'trutina-launcher-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const fixture = join(scratch, 'checkout');
  mkdirSync(join(fixture, 'src'), { recursive: true });
  copyFileSync(join(repo, 'harness.cmd'), join(fixture, 'harness.cmd'));
  writeFileSync(join(fixture, 'src', 'cli.ts'),
    "process.stdout.write(JSON.stringify({ execPath: process.execPath, argv: process.argv.slice(2), xdg: process.env.XDG_DATA_HOME, pointer: process.env.HARNESS_DATA_POINTER ?? null }));\n"
    + "const code = process.argv.slice(2).map((arg) => /^exit=(\\d+)$/.exec(arg)).find(Boolean);\nif (code) process.exitCode = Number(code[1]);\n");
  const empty = join(scratch, 'empty');
  mkdirSync(empty, { recursive: true });
  const nodeExe = process.execPath;
  const pointer = join(scratch, 'pointer.json');
  writeFileSync(pointer, '{}');
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'system32');
  const launcher = join(fixture, 'harness.cmd');
  // windowsVerbatimArguments keeps cmd.exe's own quoting: the launcher path stays quoted and the rest is passed as typed.
  const run = (env: NodeJS.ProcessEnv, args = '') => spawnSync(join(system32, 'cmd.exe'),
    ['/d', '/s', '/c', `"${launcher}" ${args}`.trim()],
    { cwd: scratch, encoding: 'utf8', timeout: 30_000, windowsVerbatimArguments: true,
      env: { ...process.env, HARNESS_DATA_ROOT: '', HARNESS_DATA_POINTER: pointer, ...env } });
  const report = (result: ReturnType<typeof run>) => JSON.parse(result.stdout) as { execPath: string; argv: string[]; xdg: string; pointer: string };
  const install = join(scratch, 'desktop install');
  const registeredPointer = join(install, 'trutina-data', 'current-data-root.json');
  mkdirSync(dirname(registeredPointer), { recursive: true });
  writeFileSync(registeredPointer, '{}');
  writeFileSync(join(scratch, 'reg.cmd'), '@echo off\r\necho     DisplayIcon    REG_SZ    ' + join(install, 'trutina.exe') + ',0\r\n');
  const registered = run({ HARNESS_NODE: nodeExe, PATH: `${scratch};${system32}`, PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HARNESS_DATA_POINTER: '', XDG_DATA_HOME: join(scratch, 'explicit-data'), XDG_STATE_HOME: join(scratch, 'state') });
  assert.equal(registered.status, 0, registered.stderr);
  assert.ok(samePath(report(registered).pointer, registeredPointer));
  assert.equal(report(registered).xdg, join(scratch, 'explicit-data'));

  const developmentFallback = 'E:\\agent\\opencode\\bin\\node.exe';

  // An explicit HARNESS_NODE is the launcher's first choice, even when PATH offers no node at all.
  const explicit = run({ HARNESS_NODE: nodeExe, PATH: `${empty};${system32}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, 'arg1 exit=3');
  assert.ifError(explicit.error);
  assert.equal(explicit.status, 3, explicit.stderr);
  assert.ok(samePath(report(explicit).execPath, nodeExe), explicit.stdout);
  assert.deepEqual(report(explicit).argv, ['arg1', 'exit=3'], 'arguments reach the CLI unchanged');
  assert.ok(samePath(report(explicit).pointer, pointer), 'the installed branch still passes the desktop pointer through');

  // Without HARNESS_NODE the launcher asks PATH for node.exe and never substitutes the OpenCode install, even though
  // that install exists on this machine: with an empty PATH the shell reports its own "command not found" status.
  const missing = run({ HARNESS_NODE: '', PATH: `${empty};${system32}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' });
  assert.ifError(missing.error);
  assert.equal(missing.status, 9009, missing.stderr);
  assert.match(missing.stderr, /node\.exe/i);
  assert.match(readFileSync(launcher, 'utf8'), /if not defined HARNESS_NODE set "HARNESS_NODE=node\.exe"/);

  // The OpenCode path stays a fallback of the one development workspace only, behind the caller's value.
  const cmd = readFileSync(launcher, 'utf8');
  const development = cmd.slice(0, cmd.indexOf('\n:installed_env'));
  const installed = cmd.slice(cmd.indexOf('\n:installed_env'), cmd.indexOf('\n:common_env'));
  const fallback = /if not defined HARNESS_NODE_FROM_CALLER if exist "([^"]+)" set "HARNESS_NODE=\1"/.exec(development);
  assert.ok(fallback, 'the development workspace keeps a guarded fallback');
  assert.equal(fallback[1], developmentFallback);
  assert.ok(development.indexOf('if /i not "%~dp0"=="F:\\harness\\harness\\" goto :installed_env') < development.indexOf(fallback[0]),
    'the fallback is only reachable behind the exact development-workspace guard');
  assert.equal(installed.includes('opencode'), false, 'a normal checkout never names the OpenCode install');
});

test('the desktop pointer keeps a clean CLI run on the installed data root', t => {
  const scratch = mkdtempSync(join(tmpRoot, 'trutina-pointer-cli-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const appData = join(scratch, isWindows ? 'appdata' : 'xdg-data');
  const install = join(scratch, 'install-data');
  const runtime = join(install, 'runtime');
  mkdirSync(runtime, { recursive: true });
  const pointer = join(scratch, 'current-data-root.json');
  writeFileSync(pointer, JSON.stringify({ dataRoot: install, runtime }));
  const env: NodeJS.ProcessEnv = {
    ...process.env, HARNESS_DATA_ROOT: '', HARNESS_DATA_POINTER: pointer,
    HOME: scratch, USERPROFILE: scratch, APPDATA: appData, XDG_DATA_HOME: appData, XDG_CONFIG_HOME: join(scratch, 'config'),
  };
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', 'doctor'], {
    cwd: join(import.meta.dirname, '..', '..'), encoding: 'utf8', timeout: 30_000, env,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(samePath(report.dataRoot, install), report.dataRoot);
  assert.ok(samePath(report.runtime, runtime), report.runtime);
  assert.equal(existsSync(join(appData, isWindows ? 'Trutina' : 'trutina')), false, 'the platform default is not created when a pointer applies');
});

test('default protected roots follow the platform; a data root inside one stays protected', () => {
  if (isWindows) {
    const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', ProgramData: 'C:\\ProgramData' };
    const offC = defaultProtectedRoots({ ...env, HARNESS_DATA_ROOT: 'E:\\harness\\data' });
    assert.ok(!offC.includes('C:\\'), 'C:\\ is not protected by default when the data root is on another drive');
    assert.ok(offC.some((r) => samePath(r, 'C:\\Windows')));
    const protectedC = defaultProtectedRoots({ ...env, HARNESS_DATA_ROOT: 'E:\\harness\\data', HARNESS_PROTECT_SYSTEM_DRIVE: '1' });
    assert.ok(protectedC.includes('C:\\'), 'HARNESS_PROTECT_SYSTEM_DRIVE=1 protects C:\\ when the data root is on another drive');
    const onC = defaultProtectedRoots({ ...env, HARNESS_DATA_ROOT: 'C:\\Users\\me\\AppData\\Roaming\\Trutina', HARNESS_PROTECT_SYSTEM_DRIVE: '1' });
    assert.ok(!onC.includes('C:\\'), 'C:\\ is not protected when the data root lives on C:');
    assert.ok(onC.some((r) => samePath(r, 'C:\\Windows')));
    const inSystem = defaultProtectedRoots({ ...env, HARNESS_DATA_ROOT: 'C:\\Windows\\Harness' });
    assert.ok(inSystem.some((r) => samePath(r, 'C:\\Windows')));
  } else {
    const roots = defaultProtectedRoots({ HARNESS_DATA_ROOT: '/opt/zhiheng/data' });
    assert.ok(roots.includes('/etc') && roots.includes('/usr'));
    assert.ok(roots.includes('/opt'), 'a data root under /opt does not unprotect /opt');
    assert.ok(!roots.some((r) => isInsidePath(r, homedir())), 'the home directory is never protected');
  }
  for (const root of defaultProtectedRoots()) assert.equal(isInsidePath(root, dataRoot()), false, root);
});

test('protectedRoots settings accept only absolute paths and are normalized', () => {
  const [a, b] = isWindows ? ['D:\\data', 'D:/data/'] : ['/srv/data', '/srv/data/'];
  assert.deepEqual(normalizeProtectedRoots([a, b, '  ']), [isWindows ? 'D:\\data' : '/srv/data']);
  assert.equal(normalizeProtectedRoots(['relative/dir']), null);
  assert.equal(normalizeProtectedRoots('C:\\'), null);
  assert.deepEqual(normalizeProtectedRoots([]), []);
  const defaults = defaultSettings();
  assert.deepEqual(defaults.protectedRoots, defaultProtectedRoots());
  assert.equal(defaults.shell, isWindows ? 'powershell' : 'bash');
  assert.deepEqual(applySettingsPatch(defaults, { protectedRoots: ['relative'] }).protectedRoots, defaults.protectedRoots);
  assert.deepEqual(applySettingsPatch(defaults, { protectedRoots: [a] }).protectedRoots, [...defaultProtectedRoots(), isWindows ? 'D:\\data' : '/srv/data']);
});

test('the platform defaults are a floor that protectedRoots settings cannot remove', () => {
  const floor = defaultProtectedRoots();
  assert.ok(floor.length > 0);
  const defaults = defaultSettings();
  assert.deepEqual(applySettingsPatch(defaults, { protectedRoots: [] }).protectedRoots, floor);
  const kept = applySettingsPatch(defaults, { protectedRoots: [floor[0]!.toUpperCase()] }).protectedRoots;
  assert.deepEqual(kept, isWindows ? floor : [...floor, floor[0]!.toUpperCase()]);
  assert.deepEqual(withProtectedFloor([]), floor);
  assert.deepEqual(withProtectedFloor(null), floor);
});

test('C:\\ is protected without an explicit data root or with HARNESS_PROTECT_SYSTEM_DRIVE=1', { skip: !isWindows }, () => {
  const env = { SystemRoot: 'C:\\Windows', APPDATA: 'D:\\Profiles\\u\\AppData\\Roaming' };
  assert.ok(defaultProtectedRoots(env).includes('C:\\'), 'HARNESS_DATA_ROOT unset: the pointer or the platform default decides the root');
  assert.ok(!defaultProtectedRoots({ ...env, HARNESS_DATA_ROOT: 'D:\\Harness\\data' }).includes('C:\\'));
  assert.ok(defaultProtectedRoots({ ...env, HARNESS_DATA_ROOT: 'D:\\Harness\\data', HARNESS_PROTECT_SYSTEM_DRIVE: '1' }).includes('C:\\'));
  assert.ok(!defaultProtectedRoots({ ...env, HARNESS_DATA_ROOT: 'C:\\Users\\u\\h', HARNESS_PROTECT_SYSTEM_DRIVE: '1' }).includes('C:\\'));
});

test('rtk is unavailable without a HARNESS_RTK_SHA256 pin, and no Codex path is a fallback', () => {
  const dir = mkdtempSync(join(tmpRoot, 'harness-rtk-pin-'));
  try {
    const file = join(dir, isWindows ? 'rtk.exe' : 'rtk');
    writeFileSync(file, '');
    assert.equal(findRtk({ HARNESS_RTK: file, PATH: '' }), null);
    assert.equal(findRtk({ HARNESS_RTK: file, HARNESS_RTK_SHA256: 'not-a-hash', PATH: '' }), null);
    assert.equal(findRtk({ PATH: dir, PATHEXT: '.EXE' }), null, 'a PATH rtk without a pin is unavailable');
    assert.equal(findRtk({ PATH: '', HARNESS_RTK_SHA256: 'a'.repeat(64) }), null, 'the pin alone finds nothing');
    assert.ok(samePath(findRtk({ PATH: dir, PATHEXT: '.EXE', HARNESS_RTK_SHA256: 'a'.repeat(64) })!, file));
    assert.ok(samePath(findRtk({ HARNESS_RTK: file, HARNESS_RTK_SHA256: 'A'.repeat(64), PATH: '' })!, file));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Playwright comes from HARNESS_PLAYWRIGHT_ROOT or the data root only', t => {
  const data = mkdtempSync(join(tmpRoot, 'trutina-playwright-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const marker = (root: string) => mkdirSync(join(root, 'playwright', 'node_modules', '@playwright', 'test'), { recursive: true });
  const product = join(data, 'harness', 'tools');
  assert.equal(findPlaywrightRoot({ HARNESS_DATA_ROOT: data }), null, 'nothing is assumed before the product owns it');
  marker(product);
  assert.ok(samePath(findPlaywrightRoot({ HARNESS_DATA_ROOT: data })!, product));
  const configured = join(data, 'elsewhere');
  assert.equal(findPlaywrightRoot({ HARNESS_DATA_ROOT: data, HARNESS_PLAYWRIGHT_ROOT: configured }), null, 'a wrong override is not silently replaced');
  marker(configured);
  assert.ok(samePath(findPlaywrightRoot({ HARNESS_DATA_ROOT: data, HARNESS_PLAYWRIGHT_ROOT: configured })!, configured));
});

test('tool lookup prefers the environment variable, then PATH, and reports a missing tool as null', () => {
  const dir = mkdtempSync(join(tmpRoot, 'harness-tools-'));
  try {
    const name = isWindows ? 'faketool.exe' : 'faketool';
    const file = join(dir, name);
    writeFileSync(file, '');
    mkdirSync(join(dir, 'other'));
    assert.ok(samePath(findTool('HARNESS_FAKE', ['faketool'], null, { HARNESS_FAKE: file, PATH: '' })!, file));
    assert.equal(findTool('HARNESS_FAKE', ['faketool'], null, { HARNESS_FAKE: join(dir, 'missing'), PATH: dir }), null, 'a wrong override is not silently replaced');
    assert.ok(samePath(whichSync(['faketool'], { PATH: dir, PATHEXT: '.EXE' })!, file));
    assert.ok(samePath(findTool('HARNESS_FAKE', ['faketool'], null, { PATH: join(dir, 'other') + (isWindows ? ';' : ':') + dir, PATHEXT: '.EXE' })!, file));
    assert.equal(findTool('HARNESS_FAKE', ['faketool'], join(dir, 'nope'), { PATH: '' }), null);
    assert.ok(samePath(findTool('HARNESS_FAKE', ['faketool'], file, { PATH: '' })!, file), 'the legacy path is the last candidate');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
