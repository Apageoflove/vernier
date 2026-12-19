'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { folderToOpen } = require('../open-folder');

test('folderToOpen accepts existing local directories only', () => {
  const base = process.env.TEMP && fs.existsSync(process.env.TEMP) ? process.env.TEMP : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, 'open-folder-'));
  const file = path.join(dir, 'run.cmd');
  fs.writeFileSync(file, 'echo hi');
  try {
    assert.equal(folderToOpen(dir), fs.realpathSync.native(dir));
    assert.equal(folderToOpen(file), null, 'files would be launched, so they are refused');
    assert.equal(folderToOpen(path.join(dir, 'missing')), null);
    assert.equal(folderToOpen(`${dir}${path.sep}..${path.sep}${path.basename(dir)}`), null, 'no traversal');
    assert.equal(folderToOpen('relative/dir'), null);
    assert.equal(folderToOpen(''), null);
    assert.equal(folderToOpen(42), null);
    assert.equal(folderToOpen('\\\\server\\share', { platform: 'win32' }), null, 'UNC is refused');
    assert.equal(folderToOpen('C:\\x:stream', { platform: 'win32' }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
