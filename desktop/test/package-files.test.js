'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../electron-builder.config.cjs');
const { trayIconFiles } = require('../tray-icon');

test('asar includes local main-process dependencies and tray artwork', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const required = Array.from(main.matchAll(/require\('\.\/(.*?)'\)/g), ([, name]) => name.endsWith('.js') ? name : `${name}.js`);
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const dark of [false, true]) {
      const { base, hidpi } = trayIconFiles(platform, dark);
      for (const asset of [base, hidpi].filter(Boolean)) required.push(path.relative(root, asset));
    }
  }
  for (const file of required) {
    const matches = pattern => path.matchesGlob(file, pattern);
    assert.ok(config.files.filter(p => !p.startsWith('!')).some(matches), `missing ${file}`);
    assert.ok(!config.files.filter(p => p.startsWith('!')).some(p => matches(p.slice(1))), `excluded ${file}`);
  }
});
