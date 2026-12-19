'use strict';
const nodeFs = require('node:fs');
const nodePath = require('node:path');

/**
 * Resolve a folder the page asked to show in the file manager, or null. Only existing local directories qualify:
 * shell.openPath on a file would launch it, and UNC paths could reach other machines.
 */
function folderToOpen(value, { platform = process.platform, fs = nodeFs } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1000 || value.includes('\0')) return null;
  const local = platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(value) : value.startsWith('/') && !value.startsWith('//');
  if (!local) return null;
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  if (value.split(/[\\/]/).includes('..') || (platform === 'win32' && value.slice(2).includes(':'))) return null;
  try {
    const real = fs.realpathSync.native(p.resolve(value));
    return fs.statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}

module.exports = { folderToOpen };
