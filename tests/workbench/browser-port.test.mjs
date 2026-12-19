/** Reproduce Windows browser-blocked loopback draws without binding any of the scripted ports. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { listenLoopback, startWorkbench } from '../../src/workbench/server.ts';
import { workbench } from './alignment-ui-fixture.mjs';

/** Substitute just the HTTP listener. A redraw must wait for the asynchronous close callback. */
function scriptedServer(t, draws) {
  const server = new EventEmitter();
  const calls = [];
  let bound = null;
  server.address = () => bound;
  server.listen = (port, host) => {
    assert.equal(host, '127.0.0.1');
    assert.equal(bound, null, 'previous listener still bound');
    calls.push(['listen', port]);
    assert.ok(draws.length, 'unexpected additional bind');
    const next = draws.shift();
    if (typeof next === 'function') return next();
    queueMicrotask(() => {
      if (next instanceof Error) return server.emit('error', next);
      bound = { address: host, family: 'IPv4', port: next };
      server.emit('listening');
    });
    return server;
  };
  server.closeAllConnections = () => {};
  server.close = callback => {
    calls.push(['close', bound?.port]);
    queueMicrotask(() => { bound = null; callback?.(); });
  };
  const factory = t.mock.method(http, 'createServer', () => server);
  syncBuiltinESMExports();
  t.after(() => {
    factory.mock.restore();
    syncBuiltinESMExports();
    assert.equal(server.listenerCount('listening'), 0);
    assert.equal(server.listenerCount('error'), 0);
    assert.equal(server.address(), null);
  });
  return calls;
}

test('listenLoopback closes blocked port 2049 before drawing a fetch-safe port', async t => {
  const calls = scriptedServer(t, [2049, 24317]);
  const server = http.createServer();
  await listenLoopback(server, 0);
  try {
    assert.equal(server.address().port, 24317);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  assert.deepEqual(calls, [['listen', 0], ['close', 2049], ['listen', 0], ['close', 24317]]);
});

test('rejects 5060 and 5061 and closes each before returning a browser-safe URL', async t => {
  const calls = scriptedServer(t, [5060, 5061, 24317]);
  const board = await startWorkbench({}, { port: 0 });
  assert.equal(new URL(board.url).origin, 'http://127.0.0.1:24317');
  assert.deepEqual(calls, [['listen', 0], ['close', 5060], ['listen', 0], ['close', 5061], ['listen', 0]]);
  await board.close();
});

test('the initial draw and all twenty retries may be blocked, including the final listener', async t => {
  const calls = scriptedServer(t, Array(21).fill(5060));
  await assert.rejects(startWorkbench({}, { port: 0 }), /browser.*port/i);
  assert.deepEqual(calls, Array.from({ length: 21 }, () => [['listen', 0], ['close', 5060]]).flat());
});

test('a failed redraw returns the original listen error without retrying', async t => {
  const failure = Object.assign(new Error('listen denied'), { code: 'EACCES' });
  const calls = scriptedServer(t, [5061, failure]);
  await assert.rejects(startWorkbench({}, { port: 0 }), error => error === failure);
  assert.deepEqual(calls, [['listen', 0], ['close', 5061], ['listen', 0]]);
});

test('the Chromium fixture redraws 5060 before navigation and propagates a failed second bind', async t => {
  const failure = new Error('fixture bind failed');
  const calls = scriptedServer(t, [5060, failure]);
  await assert.rejects(workbench(t), error => error === failure);
  assert.deepEqual(calls, [['listen', 0], ['close', 5060], ['listen', 0]]);
});

test('a synchronous bind error also removes the temporary event listeners', async t => {
  const failure = new Error('synchronous bind failure');
  const calls = scriptedServer(t, [() => { throw failure; }]);
  await assert.rejects(startWorkbench({}, { port: 0 }), error => error === failure);
  assert.deepEqual(calls, [['listen', 0]]);
});

test('a busy fixed port advances past blocked neighbours before any random draw', async t => {
  const busy = Object.assign(new Error('busy'), { code: 'EADDRINUSE' });
  const calls = scriptedServer(t, [busy, 5062]);
  const board = await startWorkbench({}, { port: 5059 });
  assert.equal(new URL(board.url).port, '5062');
  assert.deepEqual(calls, [['listen', 5059], ['listen', 5062]]);
  await board.close();
});

test('the shared listener rejects non-numeric ports before Node can select a pipe', async () => {
  const server = new EventEmitter();
  server.listen = () => assert.fail('non-TCP address reached listen');
  await assert.rejects(listenLoopback(server, 'invalid-pipe'), /port must be an integer/);
});
