'use strict';
/* Packaging config guards: upgrade/registry compatibility and the icon files the shell loads at runtime. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const config = require('../electron-builder.config.cjs');
const root = path.join(__dirname, '..');

test('frozen installer keeps its reviewed identity and upgrade pointers until migration approval', () => {
  const pkg = require('../package.json');
  assert.equal(pkg.name, 'trutina-desktop');
  assert.equal(pkg.desktopName, 'trutina.desktop');
  assert.equal(config.appId, 'com.trutina.desktop');
  assert.equal(config.productName, 'Trutina');
  assert.equal(config.executableName, 'trutina');
  assert.equal(config.linux.executableName, 'trutina');
  assert.equal(config.deb.packageName, 'trutina');
  assert.equal(config.nsis.guid, 'e7776287-152f-5d10-bffb-d9811c65d386');
  for (const target of [config, config.linux, config.nsis, config.portable]) assert.match(target.artifactName, /^trutina-/);
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.match(main, /const APP_ID = 'com\.vernier\.desktop';/);
  assert.match(main, /icon: process\.platform === 'win32' \? path\.join\(__dirname, 'assets', 'icon\.ico'\)/);
  assert.match(main, /app\.setAppUserModelId\(APP_ID\)/);
  assert.match(main, /applyWindowIdentity\(win\)/);
  assert.match(main, /applyWindowIdentity\(remote\)/);
  assert.match(main, /appIconPath: iconFile/);
  assert.match(main, /window\.setAppDetails\(details\)/);
  const cmd = fs.readFileSync(path.join(root, '..', 'harness.cmd'), 'utf8');
  assert.match(cmd, /e7776287-152f-5d10-bffb-d9811c65d386 trutina-data[\s\S]*c7865fee-5ec5-5677-8cd1-a33555e825b8 data/);
});

test('NSIS validates interactive and silent targets and keeps both adjacent data directories', () => {
  const installer = fs.readFileSync(path.join(root, config.nsis.include), 'utf8');
  assert.match(installer, /!macro customInit[\s\S]*Call VerifySeparateInstallDirectory/);
  assert.match(installer, /Page custom CheckSelectedInstallDirectory/);
  assert.match(installer, /zhiheng-harness\.exe/);
  assert.match(installer, /c7865fee-5ec5-5677-8cd1-a33555e825b8/);
  assert.match(installer, /StrCmp \$R1 "data" zh_remove_next[\s\S]*StrCmp \$R1 "trutina-data" zh_remove_next/);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false);
});

test('every icon the config or the shell references is packaged and exists', () => {
  for (const file of [config.icon, config.win.icon, config.nsis.installerIcon, config.nsis.uninstallerIcon, config.mac.icon, config.linux.icon]) {
    assert.ok(fs.existsSync(path.join(root, file)), file);
  }
  for (const pattern of ['tray-icon.js', 'assets/icon.png', 'assets/icon.ico', 'assets/tray/*.png']) assert.ok(config.files.includes(pattern), pattern);
});

test('icon.ico holds PNG entries from 16 to 256 px', () => {
  const ico = fs.readFileSync(path.join(root, config.win.icon));
  assert.equal(ico.readUInt16LE(2), 1, 'type 1 = icon');
  const sizes = [];
  for (let i = 0; i < ico.readUInt16LE(4); i++) {
    const at = 6 + i * 16;
    sizes.push(ico[at] || 256);
    const offset = ico.readUInt32LE(at + 12);
    assert.equal(ico.subarray(offset, offset + 4).toString('hex'), '89504e47');
  }
  assert.deepEqual(sizes, [16, 20, 24, 32, 40, 48, 64, 128, 256]);
});
