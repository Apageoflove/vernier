'use strict';
/* Free-space check for the data root: a full disk made SQLite and log writes fail mid-way with ENOSPC. */
const nodeFs = require('node:fs');

const LOW_BYTES = 2 * 1024 ** 3;
const CRITICAL_BYTES = 300 * 1024 ** 2;

function freeBytes(dir, fs = nodeFs) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch { return null; }
}

function spaceLevel(free) {
  if (free === null || !Number.isFinite(free)) return 'unknown';
  if (free < CRITICAL_BYTES) return 'critical';
  if (free < LOW_BYTES) return 'low';
  return 'ok';
}

function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(0, Math.round(bytes / 1024 ** 2))} MB`;
}

/** Message for a level worth telling the user about, or null. */
function spaceWarning(dir, free) {
  const level = spaceLevel(free);
  if (level === 'low') return { level, title: '磁盘空间偏低', body: `数据目录所在磁盘仅剩 ${formatBytes(free)}（${dir}）。低于 300 MB 时会话和记忆可能写入失败，请清理空间。` };
  if (level === 'critical') return { level, title: '磁盘空间不足', body: `数据目录所在磁盘仅剩 ${formatBytes(free)}（${dir}）。会话、记忆和日志可能写入失败，请立即清理空间或更改数据目录。` };
  return null;
}

module.exports = { LOW_BYTES, CRITICAL_BYTES, freeBytes, spaceLevel, spaceWarning, formatBytes };
