'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { trayIconFiles, taskbarIsDark, trayImage, TRAY_DIR } = require('../tray-icon');

test('Windows uses a light glyph on a dark taskbar and a dark glyph on a light one, with a 2x representation', () => {
  const dark = trayIconFiles('win32', true);
  assert.equal(path.basename(dark.base), 'tray-dark-16.png');
  assert.equal(path.basename(dark.hidpi), 'tray-dark-32.png');
  assert.equal(dark.template, false);
  assert.equal(path.basename(trayIconFiles('win32', false).base), 'tray-light-16.png');
});

test('macOS uses template images; Linux uses the 22px light glyph', () => {
  const mac = trayIconFiles('darwin', false);
  assert.equal(mac.template, true);
  assert.equal(path.basename(mac.base), 'trayTemplate.png');
  assert.equal(path.basename(trayIconFiles('linux', false).base), 'tray-dark-22.png');
});

test('every tray file the shell can ask for ships in assets/tray', () => {
  for (const platform of ['win32', 'darwin', 'linux']) for (const dark of [true, false]) {
    const f = trayIconFiles(platform, dark);
    for (const file of [f.base, f.hidpi].filter(Boolean)) {
      assert.ok(fs.existsSync(file), file);
      const head = fs.readFileSync(file).subarray(0, 8);
      assert.equal(head.toString('hex'), '89504e470d0a1a0a', `${file} is a PNG`);
    }
  }
  assert.ok(TRAY_DIR.endsWith(path.join('assets', 'tray')));
});

test('taskbar theme prefers the system-integrated UI flag (light apps, dark taskbar is the Windows default)', () => {
  assert.equal(taskbarIsDark({ shouldUseDarkColorsForSystemIntegratedUI: true, shouldUseDarkColors: false }), true);
  assert.equal(taskbarIsDark({ shouldUseDarkColorsForSystemIntegratedUI: false, shouldUseDarkColors: true }), false);
  assert.equal(taskbarIsDark({ shouldUseDarkColors: true }), true);
  assert.equal(taskbarIsDark(undefined), true);
});

test('trayImage falls back to the resized app icon when the tray files are missing', () => {
  const calls = [];
  const img = { addRepresentation: (r) => calls.push(['rep', r.scaleFactor]), setTemplateImage: (v) => calls.push(['tpl', v]), resize: (o) => { calls.push(['resize', o.width]); return img; } };
  const nativeImage = { createFromPath: (p) => { calls.push(['from', path.basename(p)]); return img; } };
  trayImage(nativeImage, { shouldUseDarkColors: true }, 'win32', '/x/icon.png', { existsSync: () => false, readFileSync: () => Buffer.alloc(0) });
  assert.deepEqual(calls, [['from', 'icon.png'], ['resize', 16]]);
  calls.length = 0;
  trayImage(nativeImage, { shouldUseDarkColors: false }, 'darwin', '/x/icon.png', { existsSync: () => true, readFileSync: () => Buffer.alloc(1) });
  assert.deepEqual(calls, [['from', 'trayTemplate.png'], ['rep', 2], ['tpl', true]]);
});
