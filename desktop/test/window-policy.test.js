'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { closeAction } = require('../window-policy');

test('closing hides to the tray on Windows, but minimizes on Linux unless HARNESS_TRAY_HIDE=1', () => {
  assert.equal(closeAction({ platform: 'win32', env: {} }), 'hide');
  assert.equal(closeAction({ platform: 'linux', env: {} }), 'minimize');
  assert.equal(closeAction({ platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' } }), 'minimize');
  assert.equal(closeAction({ platform: 'linux', env: { HARNESS_TRAY_HIDE: '1' } }), 'hide');
  assert.equal(closeAction({ platform: 'linux', env: { HARNESS_TRAY_HIDE: '0' } }), 'minimize');
});
