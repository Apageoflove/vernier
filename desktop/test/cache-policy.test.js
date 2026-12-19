'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromiumSwitches, trimRebuildableCaches, emptyDir, keepNewestFiles, rotateIfLarge, onSystemDrive, dirSize } = require('../cache-policy');

function scratch() { return fs.mkdtempSync(path.join(os.tmpdir(), 'zh-cache-')); }
function fill(file, bytes) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(bytes)); }

test('chromium switches cap the HTTP cache and turn off the shader disk cache', () => {
  const map = new Map(chromiumSwitches());
  assert.equal(map.get('disk-cache-size'), String(16 * 1024 * 1024));
  assert.ok(map.has('disable-gpu-shader-disk-cache'));
});

test('rebuildable caches are kept under budget and nothing else is touched', () => {
  const tmp = scratch();
  try {
    fill(path.join(tmp, 'GrShaderCache', 'a'), 600);
    fill(path.join(tmp, 'Cache', 'Cache_Data', 'b'), 600);
    fill(path.join(tmp, 'Local Storage', 'leveldb', 'keep'), 900);
    let r = trimRebuildableCaches([tmp], { budget: 2000 });
    assert.deepEqual(r.removed, []);
    r = trimRebuildableCaches([tmp, tmp], { budget: 1000 });
    assert.equal(r.total, 1200);
    assert.equal(fs.existsSync(path.join(tmp, 'GrShaderCache')), false);
    assert.equal(fs.existsSync(path.join(tmp, 'Cache')), false);
    assert.equal(fs.existsSync(path.join(tmp, 'Local Storage', 'leveldb', 'keep')), true, 'local storage is user state');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('repeated launches cannot grow the bounded directories', () => {
  const tmp = scratch();
  try {
    const temp = path.join(tmp, 'temp');
    const dumps = path.join(tmp, 'crashDumps');
    const log = path.join(tmp, 'desktop.log');
    for (let launch = 0; launch < 6; launch++) {
      fill(path.join(temp, `t${launch}`, 'x'), 100);
      fill(path.join(dumps, 'reports', `d${launch}.dmp`), 100);
      const at = Date.now() / 1000 - (10 - launch) * 60;
      fs.utimesSync(path.join(dumps, 'reports', `d${launch}.dmp`), at, at);
      fs.appendFileSync(log, Buffer.alloc(700));
      emptyDir(temp);
      keepNewestFiles(dumps, 3);
      rotateIfLarge(log, 1000);
    }
    assert.equal(dirSize(temp), 0);
    assert.deepEqual(fs.readdirSync(path.join(dumps, 'reports')).sort(), ['d3.dmp', 'd4.dmp', 'd5.dmp']);
    const size = (f) => (fs.existsSync(f) ? fs.statSync(f).size : 0);
    assert.ok(size(log) + size(log + '.1') <= 2 * 1000 + 700);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('system drive detection follows SystemDrive and ignores other drives', () => {
  assert.equal(onSystemDrive('C:\\Users\\u\\AppData\\Roaming\\ZhihengHarness', { SystemDrive: 'C:' }), true);
  assert.equal(onSystemDrive('c:\\x', {}), true);
  assert.equal(onSystemDrive('F:\\harness\\data', { SystemDrive: 'C:' }), false);
  assert.equal(onSystemDrive('D:\\x', { SystemDrive: 'D:' }), true);
});
