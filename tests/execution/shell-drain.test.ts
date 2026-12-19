import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { createLocalBackend } from '../../src/execution/local.ts';

import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

const win = process.platform === 'win32';
const invoke = (code: string) => (win ? '& ' : '') + "'" + process.execPath.replaceAll('\\','/') + "' -e '" + code.replaceAll("'", win ? "''" : "'\\''") + "'";
const shell = win ? 'powershell' : 'bash';
// Model a busy IO worker. Hold both real pipes past exit and only emit close after EOF.
// A child that lost its inherited OS handle cannot produce the delayed bytes on Windows.
test('exit is not EOF: collect a delayed writer on both pipes', {timeout:20000}, async () => {
  const original = cp.spawn;
  const events: string[] = [];
  cp.spawn = ((...args: Parameters<typeof cp.spawn>) => {
    const child = original(...args);
    const stdout = new PassThrough(), stderr = new PassThrough();
    const proxy = Object.assign(new EventEmitter(), {pid:child.pid, stdin:child.stdin, stdout, stderr});
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout!.on('data', b => out.push(b));
    child.stderr!.on('data', b => err.push(b));
    child.on('error', e => proxy.emit('error',e));
    child.on('exit', code => { events.push('exit'); proxy.emit('exit',code); });
    child.on('close', code => setTimeout(() => {
      events.push('drained');
      stdout.end(Buffer.concat(out)); stderr.end(Buffer.concat(err));
      setImmediate(() => proxy.emit('close',code));
    },440));
    return proxy;
  }) as unknown as typeof cp.spawn;
  syncBuiltinESMExports();
  const chunks: Buffer[] = [];
  try {
    const cmd = win ? "[Console]::Write('late-out'); [Console]::Error.Write('late-err')" : 'printf late-out; printf late-err >&2';
    const result = await createLocalBackend().exec(cmd,tmpdir(),{shell,timeout:12,onData:b=>chunks.push(b)});
    assert.equal(result.exitCode,0);
    const out = Buffer.concat(chunks).toString();
    assert.match(out,/late-out/);
    assert.match(out,/late-err/);
    assert.deepEqual(events,['exit','drained']);
  } finally { cp.spawn = original; syncBuiltinESMExports(); }
});
test('an incomplete multibyte character belongs only to its own pipe', {timeout:20000}, async () => {
  const chunks: Buffer[] = [];
  const script = 'const b=Buffer.from("界");process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stderr.write("mid"),100);setTimeout(()=>process.stdout.write(b.subarray(1)),250)';
  const result = await createLocalBackend().exec(invoke(script),tmpdir(),{shell,timeout:12,onData:b=>chunks.push(b)});
  assert.equal(result.exitCode,0);
  assert.match(Buffer.concat(chunks).toString(),/^(mid界|界mid)\s*$/);
});

test('a retained pipe does not erase the parent status or attest to complete output', {timeout:10000}, async () => {
  const original = cp.spawn;
  const statuses = [4, 0];
  cp.spawn = ((..._args: Parameters<typeof cp.spawn>) => {
    const stdout = new PassThrough(), stderr = new PassThrough();
    const proxy = Object.assign(new EventEmitter(), {stdout, stderr});
    queueMicrotask(() => {
      stdout.write('parent');
      proxy.emit('exit', statuses.shift());
      stderr.write(' tail');
    });
    return proxy;
  }) as unknown as typeof cp.spawn;
  syncBuiltinESMExports();
  try {
    for (const exitCode of [4, 0]) {
      const chunks: Buffer[] = [];
      const result = await createLocalBackend().exec('echo parent',tmpdir(),{shell,timeout:8,onData:b=>chunks.push(b)});
      assert.equal(Buffer.concat(chunks).toString(),'parent tail');
      assert.deepEqual(result,{exitCode,outputIncomplete:true});
    }
  } finally { cp.spawn = original; syncBuiltinESMExports(); }
});
