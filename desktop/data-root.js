'use strict';
/* Data directory resolution. Pure functions take platform, env and an fs implementation so they can be unit-tested. */
const nodeFs = require('node:fs');
const nodePath = require('node:path');

const LOCATION_FILE = 'location.json';

function pathFor(platform) {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix;
}

/**
 * For an AppImage the install dir is where the .AppImage file lives, not its mount point; for a
 * Windows portable EXE it is the folder holding the EXE, not the temporary extraction directory that is deleted on exit.
 */
function defaultDataDir({ platform, execPath, env = {} }) {
  const p = pathFor(platform);
  if (platform === 'linux' && env.APPIMAGE && p.isAbsolute(env.APPIMAGE)) return p.join(p.dirname(env.APPIMAGE), 'trutina-data');
  const portable = platform === 'win32' && typeof env.PORTABLE_EXECUTABLE_DIR === 'string' ? env.PORTABLE_EXECUTABLE_DIR.trim() : '';
  if (portable && p.isAbsolute(portable)) return p.join(portable, 'trutina-data');
  return p.join(p.dirname(execPath), 'trutina-data');
}

function fallbackDataDir({ platform, env = {}, homedir }, legacy = false) {
  const p = pathFor(platform);
  if (platform === 'win32') {
    const appData = env.APPDATA && p.isAbsolute(env.APPDATA) ? env.APPDATA : p.join(homedir, 'AppData', 'Roaming');
    return p.join(appData, legacy ? 'ZhihengHarness' : 'Trutina');
  }
  const xdg = env.XDG_DATA_HOME && p.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : p.join(homedir, '.local', 'share');
  return p.join(xdg, legacy ? 'zhiheng-harness' : 'trutina');
}

const LINUX_PROTECTED = ['/etc', '/usr', '/boot', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/opt', '/var', '/srv', '/sys', '/proc', '/dev', '/root', '/snap'];

/**
 * Same roots as the backend's defaultProtectedRoots (src/platform.ts) without the optional C:\ entry; the two are kept
 * equal by the consistency test in tests/m1/platform.test.ts.
 */
function defaultProtectedRoots({ platform = process.platform, env = process.env, homedir } = {}) {
  const p = pathFor(platform);
  if (platform === 'win32') {
    return ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']
      .map((name) => (env[name] || '').trim())
      .filter((value) => /^[A-Za-z]:[\\/]/.test(value))
      .map((value) => p.resolve(value));
  }
  return LINUX_PROTECTED.filter((root) => !(homedir && isInside(root, homedir, platform)));
}

function isInside(root, dir, platform = process.platform) {
  const p = pathFor(platform);
  const fold = (s) => (platform === 'win32' ? s.toLowerCase() : s);
  const rel = p.relative(fold(p.resolve(root)), fold(p.resolve(dir)));
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

/** True when `dir` lies in a directory the backend refuses as a data root. */
function isProtectedDir(dir, { platform = process.platform, env = process.env, homedir } = {}) {
  return defaultProtectedRoots({ platform, env, homedir }).some((root) => isInside(root, dir, platform));
}

/** Create the directory if needed and prove a file can be written and removed in it. */
function isWritable(dir, fs = nodeFs) {
  if (typeof dir !== 'string' || !dir) return false;
  const probe = nodePath.join(dir, `.write-test-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    try { fs.unlinkSync(probe); } catch { /* probe was never created */ }
    return false;
  }
}

function readLocation(baseDir, { platform = process.platform, fs = nodeFs } = {}) {
  const p = pathFor(platform);
  try {
    const parsed = JSON.parse(fs.readFileSync(p.join(baseDir, LOCATION_FILE), 'utf8'));
    const value = parsed && typeof parsed.dataRoot === 'string' ? parsed.dataRoot.trim() : '';
    return value && p.isAbsolute(value) ? p.normalize(value) : null;
  } catch {
    return null;
  }
}

function writeLocation(baseDir, dataRoot, { platform = process.platform, fs = nodeFs } = {}) {
  const p = pathFor(platform);
  if (typeof dataRoot !== 'string' || !p.isAbsolute(dataRoot)) throw new Error('数据目录必须是绝对路径');
  fs.mkdirSync(baseDir, { recursive: true });
  const file = p.join(baseDir, LOCATION_FILE);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ dataRoot: p.normalize(dataRoot) }, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return file;
}

/**
 * Probe whether files can be written in `dir` without leaving anything behind: a missing directory is judged by its
 * nearest existing ancestor and is not created, so rejected candidates leave no empty folders on other drives.
 */
function canWriteWithoutCreating(dir, fs = nodeFs, platform = process.platform) {
  const p = pathFor(platform);
  if (typeof dir !== 'string' || !p.isAbsolute(dir)) return false;
  let target = p.resolve(dir);
  for (;;) {
    let info = null;
    try { info = fs.statSync(target); } catch { /* missing: try the parent */ }
    if (info) {
      if (!info.isDirectory()) return false;
      const probe = p.join(target, `.write-test-${process.pid}-${Math.random().toString(36).slice(2)}`);
      try {
        fs.writeFileSync(probe, 'ok');
        fs.unlinkSync(probe);
        return true;
      } catch {
        try { fs.unlinkSync(probe); } catch { /* probe was never created */ }
        return false;
      }
    }
    const parent = p.dirname(target);
    if (parent === target) return false;
    target = parent;
  }
}

/** Workspace data directory used on the development machine when it already exists. */
const WORKSPACE_DATA_DIR = 'F:\\harness\\data';
/** Drives tried for `<drive>:\ZhihengHarness\data`, in order. Only these few are probed; nothing is scanned. */
const FALLBACK_DRIVES = ['E', 'F', 'D', 'G'];

function systemDriveLetter(env = {}) {
  const m = /^([A-Za-z]):/.exec(String(env.SystemDrive || env.SYSTEMDRIVE || 'C:').trim());
  return (m ? m[1] : 'C').toUpperCase();
}

/** New control directories. An explicit development directory replaces the adjacent directory. */
function dataDirCandidates({ platform = process.platform, env = process.env, execPath = process.execPath, homedir, defaultDir }) {
  return [
    { dir: defaultDir || defaultDataDir({ platform, execPath, env }), source: 'default' },
    { dir: fallbackDataDir({ platform, env, homedir }), source: 'fallback' },
  ];
}

function legacyFallbacks({ platform, env, homedir }) {
  const p = pathFor(platform);
  const out = [];
  if (platform === 'win32') {
    out.push(WORKSPACE_DATA_DIR);
    for (const letter of FALLBACK_DRIVES) {
      if (letter !== systemDriveLetter(env)) out.push(p.join(letter + ':\\', 'ZhihengHarness', 'data'));
    }
  }
  out.push(fallbackDataDir({ platform, env, homedir }, true));
  return out;
}

// An unreadable directory may contain a profile. A generated pointer alone permits adoption.
function isCleanBase(dir, fs) {
  try { return fs.readdirSync(dir).every((name) => name === DATA_POINTER_FILE); }
  catch (error) { return error.code === 'ENOENT'; }
}

function isDirectory(dir, fs) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * Walk dataDirCandidates and take the first usable base, then apply the user's `location.json` override when it
 * points at a usable directory. `exists` and `writable` are injectable; the default `writable` creates nothing.
 * `defaultDir` replaces the install-dir default, e.g. for unpackaged development runs. `reason` explains the choice
 * in one line for desktop.log.
 */
function resolveDataRoot({ platform = process.platform, env = process.env, execPath = process.execPath, homedir, defaultDir, fs = nodeFs, exists = (d) => fs.existsSync(d), writable = (d) => canWriteWithoutCreating(d, fs, platform) }) {
  const candidates = dataDirCandidates({ platform, env, execPath, homedir, defaultDir });
  const preferred = candidates[0].dir;
  const fallback = candidates[candidates.length - 1].dir;
  // The backend refuses a data root inside a protected root, so such a directory is as unusable as a read-only one.
  const protectedDir = (d) => isProtectedDir(d, { platform, env, homedir });
  const usable = (d) => !protectedDir(d) && writable(d);
  const notes = [];
  let base = null;
  let source = null;
  for (const candidate of candidates) {
    if (protectedDir(candidate.dir)) { notes.push(`${candidate.dir} 位于系统目录`); continue; }
    if (!writable(candidate.dir)) { notes.push(`${candidate.dir} 不可写`); continue; }
    base = candidate.dir;
    source = candidate.source;
    break;
  }
  if (!base) return { dataRoot: null, base: null, source: null, preferred, fallback, reason: notes.join('；'), error: `数据目录不可写或位于系统目录：${notes.join('；')}` };
  const why = (extra) => [...notes, `选用 ${base}（${source}）`, ...extra].join('；');
  const custom = readLocation(base, { platform, fs });
  if (custom && usable(custom)) return { dataRoot: custom, base, source: 'custom', preferred, fallback, reason: why([`location.json 指向 ${custom}`]) };
  if (!defaultDir && !custom && isCleanBase(base, fs)) {
    const p = pathFor(platform);
    const sibling = p.join(p.dirname(preferred), 'data');
    const fallbacks = source === 'fallback'
      ? legacyFallbacks({ platform, env, homedir })
      : [fallbackDataDir({ platform, env, homedir }, true)];
    for (const legacy of [sibling, ...fallbacks]) {
      if (!exists(legacy) || protectedDir(legacy)) continue;
      const oldRoot = readLocation(legacy, { platform, fs });
      const hasProfile = ['runtime', 'electron'].some((name) => isDirectory(p.join(legacy, name), fs));
      const selected = oldRoot && isDirectory(oldRoot, fs) && usable(oldRoot) ? oldRoot
        : hasProfile && usable(legacy) ? legacy : null;
      if (selected) return { dataRoot: selected, base, source: 'legacy', preferred, fallback,
        reason: why([`沿用 ${legacy} 中的数据设置：${selected}`]) };
    }
  }
  return { dataRoot: base, base, source, preferred, fallback, reason: why(custom ? [`忽略不可用的 location.json：${custom}`] : []), ...(custom ? { ignoredCustom: custom } : {}) };
}

/** Directories Electron itself writes to; every one lives under `<dataRoot>/electron`. */
function electronPaths(dataRoot, platform = process.platform) {
  const p = pathFor(platform);
  const root = p.join(dataRoot, 'electron');
  return {
    userData: p.join(root, 'userData'),
    sessionData: p.join(root, 'sessionData'),
    logs: p.join(root, 'logs'),
    crashDumps: p.join(root, 'crashDumps'),
    temp: p.join(root, 'temp'),
  };
}

const DATA_POINTER_FILE = 'current-data-root.json';

/**
 * Where the shell publishes its data root for harness.cmd / workbench.cmd: next to location.json on Windows (the
 * installer's registry entry leads there, and nothing is written to %APPDATA% unless that is already the base), and
 * ${XDG_CONFIG_HOME:-~/.config}/trutina on Linux. Mirrors dataPointerCandidates in src/platform.ts.
 */
function dataPointerFile({ platform = process.platform, env = process.env, homedir, base }) {
  const p = pathFor(platform);
  if (platform === 'win32') return base ? p.join(base, DATA_POINTER_FILE) : null;
  const xdg = env.XDG_CONFIG_HOME && p.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : p.join(homedir, '.config');
  return p.join(xdg, 'trutina', DATA_POINTER_FILE);
}

/** Atomically write `{dataRoot, runtime}`; returns the file, or null when there is nowhere to write it. */
function writeDataPointer({ platform = process.platform, env = process.env, homedir, base, dataRoot, runtime, fs = nodeFs, now = () => new Date() }) {
  const p = pathFor(platform);
  const file = dataPointerFile({ platform, env, homedir, base });
  if (!file || typeof dataRoot !== 'string' || !p.isAbsolute(dataRoot)) return null;
  fs.mkdirSync(p.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ dataRoot: p.normalize(dataRoot), runtime: p.normalize(runtime || p.join(dataRoot, 'runtime')), writtenAt: now().toISOString() }, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return file;
}

module.exports = { LOCATION_FILE, WORKSPACE_DATA_DIR, FALLBACK_DRIVES, defaultDataDir, fallbackDataDir, dataDirCandidates, defaultProtectedRoots, isProtectedDir, isWritable, canWriteWithoutCreating, readLocation, writeLocation, resolveDataRoot, electronPaths, DATA_POINTER_FILE, dataPointerFile, writeDataPointer };
