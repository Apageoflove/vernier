'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaultDataDir, fallbackDataDir, dataDirCandidates, defaultProtectedRoots, isProtectedDir, canWriteWithoutCreating, readLocation, writeLocation, resolveDataRoot, isWritable, electronPaths, WORKSPACE_DATA_DIR } = require('../data-root');

test('default data dir sits next to the executable, or next to the AppImage file', () => {
  assert.equal(defaultDataDir({ platform: 'win32', execPath: 'E:\\Apps\\执衡\\zhiheng-harness.exe', env: {} }), 'E:\\Apps\\执衡\\trutina-data');
  assert.equal(defaultDataDir({ platform: 'linux', execPath: '/opt/执衡/zhiheng-harness', env: {} }), '/opt/执衡/trutina-data');
  assert.equal(defaultDataDir({ platform: 'linux', execPath: '/tmp/.mount_x/zhiheng-harness', env: { APPIMAGE: '/home/u/Apps/zh.AppImage' } }), '/home/u/Apps/trutina-data');
});

test('a Windows portable EXE keeps its data next to the EXE, not in the extraction directory', () => {
  const extracted = 'C:\\Users\\u\\AppData\\Local\\Temp\\2abc\\zhiheng-harness.exe';
  assert.equal(defaultDataDir({ platform: 'win32', execPath: extracted, env: { PORTABLE_EXECUTABLE_DIR: 'F:\\Apps\\执衡' } }), 'F:\\Apps\\执衡\\trutina-data');
  assert.equal(defaultDataDir({ platform: 'win32', execPath: extracted, env: { PORTABLE_EXECUTABLE_DIR: 'relative' } }), 'C:\\Users\\u\\AppData\\Local\\Temp\\2abc\\trutina-data');
  assert.equal(defaultDataDir({ platform: 'linux', execPath: '/opt/zh/zh', env: { PORTABLE_EXECUTABLE_DIR: '/x' } }), '/opt/zh/trutina-data', 'only Windows portable builds set it');
});

test('fallback dir follows APPDATA on Windows and XDG_DATA_HOME on Linux', () => {
  assert.equal(fallbackDataDir({ platform: 'win32', env: { APPDATA: 'D:\\Roaming' }, homedir: 'C:\\Users\\u' }), 'D:\\Roaming\\Trutina');
  assert.equal(fallbackDataDir({ platform: 'win32', env: {}, homedir: 'C:\\Users\\u' }), 'C:\\Users\\u\\AppData\\Roaming\\Trutina');
  assert.equal(fallbackDataDir({ platform: 'linux', env: { XDG_DATA_HOME: '/data/x' }, homedir: '/home/u' }), '/data/x/trutina');
  assert.equal(fallbackDataDir({ platform: 'linux', env: { XDG_DATA_HOME: 'relative' }, homedir: '/home/u' }), '/home/u/.local/share/trutina');
});

test('fresh bases are adjacent and per-user', () => {
  const win = dataDirCandidates({ platform: 'win32', env: { APPDATA: 'C:\\Roaming' }, execPath: 'E:\\Apps\\Trutina\\trutina.exe', homedir: 'C:\\Users\\u' });
  assert.deepEqual(win, [
    { dir: 'E:\\Apps\\Trutina\\trutina-data', source: 'default' },
    { dir: 'C:\\Roaming\\Trutina', source: 'fallback' },
  ]);
});

test('legacy Windows workspace and drive roots require profile evidence and use a new control base', () => {
  const workspace = WORKSPACE_DATA_DIR;
  const drive = 'D:\\ZhihengHarness\\data';
  const excluded = 'E:\\ZhihengHarness\\data';
  const roots = new Set([workspace, drive, excluded]);
  const profiles = new Set([drive, excluded]);
  const fs = {
    readdirSync: () => [],
    statSync: (file) => ({ isDirectory: () => profiles.has(path.win32.dirname(file)) }),
  };
  const options = { platform: 'win32', env: { APPDATA: 'E:\\Roaming', SystemDrive: 'E:' }, execPath: 'C:\\Apps\\trutina.exe', homedir: 'E:\\Users\\u', fs,
    exists: (file) => roots.has(file), writable: (file) => file !== 'C:\\Apps\\trutina-data' };
  assert.equal(resolveDataRoot(options).dataRoot, drive);
  profiles.add(workspace);
  const result = resolveDataRoot(options);
  assert.equal(result.dataRoot, workspace);
  assert.equal(result.base, 'E:\\Roaming\\Trutina');
  profiles.delete(workspace);
  profiles.delete(drive);
  assert.equal(resolveDataRoot(options).dataRoot, 'E:\\Roaming\\Trutina');
});

test('resolveDataRoot prefers the install dir, falls back when it is not writable, and honours location.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-dr-'));
  try {
    const install = path.join(tmp, 'install', 'trutina-data');
    const fallback = path.join(tmp, 'roaming');
    const env = { APPDATA: fallback, SystemDrive: process.env.SystemDrive || 'C:' };
    const exe = path.join(tmp, 'install', 'zh.exe');
    const nothing = () => false;
    const base = { platform: process.platform, env, execPath: exe, homedir: tmp, exists: nothing };
    if (process.platform !== 'win32') env.XDG_DATA_HOME = fallback;
    const expectFallback = process.platform === 'win32' ? path.join(fallback, 'Trutina') : path.join(fallback, 'trutina');

    let r = resolveDataRoot(base);
    assert.equal(r.dataRoot, install);
    assert.equal(r.source, 'default');
    assert.equal(fs.existsSync(install), false, 'probing the install dir creates nothing');

    r = resolveDataRoot({ ...base, writable: (d) => d !== install && canWriteWithoutCreating(d) });
    assert.equal(r.dataRoot, expectFallback);
    assert.equal(r.source, 'fallback');

    const custom = path.join(tmp, 'custom');
    writeLocation(install, custom);
    assert.equal(readLocation(install), custom);
    r = resolveDataRoot(base);
    assert.equal(r.dataRoot, custom);
    assert.equal(r.source, 'custom');
    assert.equal(r.base, install);

    r = resolveDataRoot({ ...base, writable: (d) => d !== custom && canWriteWithoutCreating(d) });
    assert.equal(r.dataRoot, install);
    assert.equal(r.ignoredCustom, custom);

    r = resolveDataRoot({ ...base, writable: () => false });
    assert.equal(r.dataRoot, null);
    assert.match(r.error, /不可写/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('adopts the old sibling profile and publishes the new pointer without transferring profile files', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trutina-legacy-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { APPDATA: path.join(tmp, 'roaming'), XDG_DATA_HOME: path.join(tmp, 'share'), XDG_CONFIG_HOME: path.join(tmp, 'config') };
  const install = path.join(tmp, 'install');
  const execPath = path.join(install, 'trutina');
  const options = { env, execPath, homedir: tmp };
  const { writeDataPointer } = require('../data-root');
  const legacy = path.join(install, 'data');
  const base = path.join(install, 'trutina-data');
  fs.mkdirSync(path.join(legacy, 'runtime'), { recursive: true });
  const fixture = path.join(legacy, 'runtime', 'session.txt');
  fs.writeFileSync(fixture, 'fixture session');
  fs.writeFileSync(path.join(legacy, 'current-data-root.json'), 'old pointer');

  const adopted = resolveDataRoot(options);
  assert.equal(adopted.dataRoot, legacy);
  assert.equal(adopted.base, base);
  assert.equal(adopted.source, 'legacy');
  assert.equal(fs.existsSync(base), false);
  const pointer = writeDataPointer({ ...options, base, dataRoot: adopted.dataRoot });
  assert.equal(JSON.parse(fs.readFileSync(pointer, 'utf8')).dataRoot, legacy);
  assert.equal(fs.readFileSync(path.join(legacy, 'current-data-root.json'), 'utf8'), 'old pointer');
  assert.equal(resolveDataRoot(options).dataRoot, legacy);
  assert.equal(fs.existsSync(path.join(base, 'runtime')), false);
  assert.equal(fs.readFileSync(fixture, 'utf8'), 'fixture session');

  fs.mkdirSync(path.join(base, 'runtime'), { recursive: true });
  assert.equal(resolveDataRoot(options).dataRoot, base);
  const explicit = path.join(tmp, 'explicit');
  assert.equal(resolveDataRoot({ ...options, defaultDir: explicit }).dataRoot, explicit);
});

test('adopts a legacy per-user override only if its destination exists and the new base is clean', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trutina-legacy-fallback-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { APPDATA: path.join(tmp, 'roaming'), XDG_DATA_HOME: path.join(tmp, 'share') };
  const execPath = path.join(tmp, 'install', 'trutina');
  const options = { env, execPath, homedir: tmp };
  const base = defaultDataDir({ ...options, platform: process.platform });
  const fallback = fallbackDataDir({ ...options, platform: process.platform });
  const oldFallback = fallbackDataDir({ ...options, platform: process.platform }, true);
  const custom = path.join(tmp, 'custom legacy data');
  writeLocation(oldFallback, custom);
  assert.equal(resolveDataRoot(options).dataRoot, base);
  assert.equal(fs.existsSync(custom), false);
  fs.mkdirSync(custom);
  assert.equal(resolveDataRoot(options).dataRoot, custom);
  // Ignore workstation-specific legacy paths on Windows when testing the per-user fallback.
  const perUser = resolveDataRoot({ ...options, exists: (dir) => dir === oldFallback, writable: (dir) => dir !== base });
  assert.equal(perUser.base, fallback);
  assert.equal(perUser.dataRoot, custom);
  const newCustom = path.join(tmp, 'new custom');
  writeLocation(base, newCustom);
  assert.equal(resolveDataRoot(options).dataRoot, newCustom);
});

test('a data dir inside a default protected root is unusable and the chain moves on', () => {
  const always = () => true;
  const nothing = () => false;
  const linux = resolveDataRoot({ platform: 'linux', env: {}, execPath: '/opt/执衡/zhiheng-harness', homedir: '/home/u', exists: nothing, writable: always });
  assert.equal(linux.dataRoot, '/home/u/.local/share/trutina');
  assert.equal(linux.source, 'fallback');
  const winEnv = { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows', APPDATA: 'D:\\Roaming', SystemDrive: 'C:' };
  const win = resolveDataRoot({ platform: 'win32', env: winEnv, execPath: 'C:\\Program Files\\执衡\\zh.exe', homedir: 'C:\\Users\\u', exists: nothing, writable: always });
  assert.equal(win.dataRoot, 'D:\\Roaming\\Trutina');
  assert.match(win.reason, /位于系统目录/);
  const fakeFs = { readFileSync: () => JSON.stringify({ dataRoot: 'C:\\Windows\\Temp\\zh' }) };
  const custom = resolveDataRoot({ platform: 'win32', env: winEnv, execPath: 'E:\\Apps\\zh.exe', homedir: 'C:\\Users\\u', exists: nothing, writable: always, fs: fakeFs });
  assert.equal(custom.dataRoot, 'E:\\Apps\\trutina-data');
  assert.equal(custom.ignoredCustom, 'C:\\Windows\\Temp\\zh');
  const none = resolveDataRoot({ platform: 'linux', env: { XDG_DATA_HOME: '/var/lib/x' }, execPath: '/usr/lib/zh/zh', homedir: '/home/u', exists: nothing, writable: always });
  assert.equal(none.dataRoot, null);
});

test('canWriteWithoutCreating probes ancestors and never leaves a file or directory behind', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-cw-'));
  try {
    const nested = path.join(tmp, 'a', 'b', 'c');
    assert.equal(canWriteWithoutCreating(nested), true);
    assert.equal(fs.existsSync(path.join(tmp, 'a')), false, 'the probe did not create the candidate directory');
    assert.equal(canWriteWithoutCreating(path.join(tmp, 'x')), true);
    assert.equal(fs.existsSync(path.join(tmp, 'x')), false);
    const file = path.join(tmp, 'file');
    fs.writeFileSync(file, 'x');
    assert.equal(canWriteWithoutCreating(file), false, 'a file is not a writable directory');
    assert.deepEqual(fs.readdirSync(tmp), ['file'], 'no write-test probe is left behind');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  assert.equal(canWriteWithoutCreating('relative/dir'), false);
});

test('protected-root mirror matches the backend lists', () => {
  assert.deepEqual(defaultProtectedRoots({ platform: 'win32', env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'relative', ProgramData: 'C:\\ProgramData' } }),
    ['C:\\Windows', 'C:\\Program Files', 'C:\\ProgramData']);
  assert.ok(isProtectedDir('c:\\windows\\x', { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } }), 'Windows comparison ignores case');
  assert.ok(!isProtectedDir('C:\\Windowsx', { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } }));
  assert.ok(isProtectedDir('/usr/share/zh', { platform: 'linux', env: {}, homedir: '/home/u' }));
  assert.ok(!isProtectedDir('/home/u/zh', { platform: 'linux', env: {}, homedir: '/home/u' }));
  assert.ok(!isProtectedDir('/root/zh', { platform: 'linux', env: {}, homedir: '/root' }), "root's home is never protected");
});

test('readLocation rejects relative or malformed entries', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-loc-'));
  try {
    fs.writeFileSync(path.join(tmp, 'location.json'), '{"dataRoot":"relative/dir"}');
    assert.equal(readLocation(tmp), null);
    fs.writeFileSync(path.join(tmp, 'location.json'), 'not json');
    assert.equal(readLocation(tmp), null);
    assert.throws(() => writeLocation(tmp, 'relative'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('electron paths all live under <dataRoot>/electron', () => {
  const p = electronPaths('/d', 'linux');
  assert.deepEqual(Object.keys(p).sort(), ['crashDumps', 'logs', 'sessionData', 'temp', 'userData']);
  for (const v of Object.values(p)) assert.ok(v.startsWith('/d/electron/'));
});

test('writeDataPointer publishes the data root next to location.json on Windows and under XDG_CONFIG_HOME on Linux', () => {
  const { dataPointerFile, writeDataPointer } = require('../data-root');
  assert.equal(dataPointerFile({ platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, homedir: 'C:\\Users\\u', base: 'E:\\Apps\\执衡\\data' }), 'E:\\Apps\\执衡\\data\\current-data-root.json');
  assert.equal(dataPointerFile({ platform: 'win32', env: {}, homedir: 'C:\\Users\\u', base: null }), null, 'never falls back to %APPDATA% on its own');
  assert.equal(dataPointerFile({ platform: 'linux', env: { XDG_CONFIG_HOME: '/cfg' }, homedir: '/home/u' }), '/cfg/trutina/current-data-root.json');
  assert.equal(dataPointerFile({ platform: 'linux', env: {}, homedir: '/home/u' }), '/home/u/.config/trutina/current-data-root.json');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-ptr-'));
  try {
    const base = path.join(tmp, 'data');
    const env = { XDG_CONFIG_HOME: path.join(tmp, 'cfg') };
    const file = writeDataPointer({ platform: process.platform, env, homedir: tmp, base, dataRoot: base, now: () => new Date('2026-01-01T00:00:00Z') });
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(written, { dataRoot: path.normalize(base), runtime: path.join(base, 'runtime'), writtenAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(fs.existsSync(file + '.tmp'), false);
    assert.equal(writeDataPointer({ platform: process.platform, env, homedir: tmp, base, dataRoot: 'relative' }), null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('isWritable still creates and probes the directory (used for user-chosen directories)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-iw-'));
  try {
    const dir = path.join(tmp, 'chosen');
    assert.equal(isWritable(dir), true);
    assert.equal(fs.existsSync(dir), true);
    assert.equal(isWritable(''), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('desktop fallbacks publish a pointer the backend resolves to the same root and runtime', async () => {
  const { dataRoot, readDataPointer } = await import('../../src/platform.ts');
  const { writeDataPointer } = require('../data-root');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-backend-root-'));
  try {
    const install = path.join(temp, 'app', 'data');
    const fallback = path.join(temp, 'fallback');
    const custom = path.join(temp, 'workspace');
    for (const dir of [install, fallback, custom]) fs.mkdirSync(dir, { recursive: true });
    for (const [base, selected] of [[install, install], [fallback, fallback], [fallback, custom]]) {
      const env = { XDG_CONFIG_HOME: path.join(temp, 'config') };
      const runtime = path.join(selected, 'runtime');
      const file = writeDataPointer({ env, homedir: temp, base, dataRoot: selected, runtime });
      if (process.platform === 'win32') env.HARNESS_DATA_POINTER = file;
      assert.equal(dataRoot(env), selected);
      assert.deepEqual(readDataPointer(env), { file, dataRoot: selected, runtime });
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
