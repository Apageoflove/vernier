'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { connectHost } = require('../ssh-host.js');
const input = { host: 'worker@chosen-host', backend: "/opt/执衡 User's Workbench/resources/backend" };
function mockSSH(ready) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stdin = new PassThrough();
  child.stdin.on('finish', () => child.emit('close', 0));
  let invocation;
  return { portFor: async () => 38001, child, invocation: () => invocation,
    launch(bin, argv, opts) { invocation = { bin, argv, opts }; setImmediate(() => child.stdout.write(ready + '\n')); return child; } };
}
test('system SSH uses the selected host with strict host checking and loopback forwarding', async () => {
  const url = 'http://127.0.0.1:38001/#key=' + 'a'.repeat(64);
  const mock = mockSSH('HARNESS_READY ' + url);
  const connection = await connectHost(input, mock);
  const { argv, opts } = mock.invocation();
  assert.equal(connection.url, url); assert.equal(argv.at(-2), input.host);
  assert.ok(argv.includes('127.0.0.1:38001:127.0.0.1:38001'));
  assert.ok(argv.includes('StrictHostKeyChecking=yes')); assert.ok(argv.includes('UpdateHostKeys=no')); assert.ok(argv.includes('BatchMode=yes'));
  assert.equal(opts.shell, false); assert.equal(opts.env.HARNESS_DATA_ROOT, undefined);
  assert.match(argv.at(-1), /zhiheng-harness".*if \[ ! -d "\$HARNESS_DATA_ROOT" \].*\/trutina"/);
  await connection.stop(); assert.equal(mock.child.stdin.writableEnded, true);
});
test('SSH inherits the parent ProgramData path required by Windows OpenSSH', async t => {
  const previous = process.env.ProgramData;
  const programData = 'D:\\SSH test\\ProgramData';
  process.env.ProgramData = programData;
  t.after(() => {
    if (previous === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = previous;
  });
  const mock = mockSSH('HARNESS_READY http://127.0.0.1:38001/#key=' + 'a'.repeat(64));
  const connection = await connectHost(input, mock);
  t.after(() => connection.stop());
  assert.equal(mock.invocation().opts.env.ProgramData, programData);
});
test('invalid targets never launch SSH and unexpected READY URLs close the session', async () => {
  for (const host of ['-oProxyCommand=x','user:password@host','host name','host\nother']) {
    await assert.rejects(connectHost({ ...input, host }, { launch() { assert.fail(); } }), /别名/);
  }
  const mock = mockSSH('HARNESS_READY http://example.invalid/#key=' + 'a'.repeat(64));
  await assert.rejects(connectHost(input, mock), /就绪地址/); assert.ok(mock.child.stdin.writableEnded);
});
