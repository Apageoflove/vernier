'use strict';
/* Keep everything the shell writes under the data root bounded, so repeated launches never grow caches without limit. */
const nodeFs = require('node:fs');
const nodePath = require('node:path');

const DISK_CACHE_BYTES = 16 * 1024 * 1024;
/* Chromium's GPU, shader and Dawn caches ignore --disk-cache-size; they are rebuilt cheaply, so they are dropped once over budget. */
const REBUILDABLE_CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GPUPersistentCache', 'Shared Dictionary'];
const REBUILDABLE_CACHE_BUDGET = 48 * 1024 * 1024;
const CRASH_DUMPS_KEPT = 3;
const SHELL_LOG_LIMIT = 1024 * 1024;

function chromiumSwitches() {
  return [['disk-cache-size', String(DISK_CACHE_BYTES)], ['disable-gpu-shader-disk-cache']];
}

function dirSize(dir, fs = nodeFs) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = nodePath.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full, fs);
    else { try { total += fs.statSync(full).size; } catch { /* vanished while scanning */ } }
  }
  return total;
}

/** Remove every rebuildable cache directory under the given roots when together they exceed the budget. Run before `ready`. */
function trimRebuildableCaches(roots, { budget = REBUILDABLE_CACHE_BUDGET, fs = nodeFs } = {}) {
  const dirs = [...new Set(roots)].flatMap((root) => REBUILDABLE_CACHE_DIRS.map((name) => nodePath.join(root, name)));
  const sizes = dirs.map((dir) => dirSize(dir, fs));
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= budget) return { total, removed: [] };
  const removed = [];
  dirs.forEach((dir, i) => {
    if (!sizes[i]) return;
    try { fs.rmSync(dir, { recursive: true, force: true }); removed.push(dir); } catch { /* a locked cache is retried next launch */ }
  });
  return { total, removed };
}

/** Empty a directory the shell owns outright (Electron's temp), keeping the directory itself. */
function emptyDir(dir, fs = nodeFs) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of entries) {
    try { fs.rmSync(nodePath.join(dir, name), { recursive: true, force: true }); removed++; } catch { /* in use by another process */ }
  }
  return removed;
}

/** Keep only the newest `keep` files (by mtime) anywhere under `dir`. */
function keepNewestFiles(dir, keep = CRASH_DUMPS_KEPT, fs = nodeFs) {
  const files = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = nodePath.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else { try { files.push({ full, mtime: fs.statSync(full).mtimeMs }); } catch { /* vanished */ } }
    }
  };
  walk(dir);
  files.sort((a, b) => b.mtime - a.mtime);
  const removed = [];
  for (const { full } of files.slice(keep)) {
    try { fs.unlinkSync(full); removed.push(full); } catch { /* locked */ }
  }
  return removed;
}

/** Rotate `file` to `file.1` (replacing an older `.1`) once it passes `limit`, so a log occupies at most twice the limit. */
function rotateIfLarge(file, limit = SHELL_LOG_LIMIT, fs = nodeFs) {
  try {
    if (fs.statSync(file).size <= limit) return false;
    fs.renameSync(file, file + '.1');
    return true;
  } catch { return false; }
}

/** True when a Windows path sits on the system drive (normally C:). */
function onSystemDrive(dir, env = process.env) {
  const drive = String(env.SystemDrive || 'C:').replace(/[\\/]+$/, '').toLowerCase();
  return typeof dir === 'string' && dir.toLowerCase().startsWith(drive + '\\');
}

module.exports = { DISK_CACHE_BYTES, REBUILDABLE_CACHE_DIRS, REBUILDABLE_CACHE_BUDGET, CRASH_DUMPS_KEPT, SHELL_LOG_LIMIT, chromiumSwitches, dirSize, trimRebuildableCaches, emptyDir, keepNewestFiles, rotateIfLarge, onSystemDrive };
