'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { freeBytes, spaceLevel, spaceWarning, LOW_BYTES, CRITICAL_BYTES } = require('../disk-space');

test('space levels follow the low and critical thresholds', () => {
  assert.equal(spaceLevel(null), 'unknown');
  assert.equal(spaceLevel(LOW_BYTES + 1), 'ok');
  assert.equal(spaceLevel(LOW_BYTES - 1), 'low');
  assert.equal(spaceLevel(CRITICAL_BYTES - 1), 'critical');
  assert.equal(spaceWarning('F:\\d', LOW_BYTES * 2), null);
  assert.match(spaceWarning('F:\\d', 1.5 * 1024 ** 3).body, /仅剩 1\.5 GB/);
  assert.match(spaceWarning('F:\\d', 100 * 1024 ** 2).body, /100 MB.*立即清理/);
});

test('free space is read from the real volume and a missing path is unknown', () => {
  assert.ok(freeBytes(os.tmpdir()) > 0);
  assert.equal(freeBytes('Z:\\definitely\\missing\\zh'), null);
});
