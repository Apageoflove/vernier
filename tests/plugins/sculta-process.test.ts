// Pinned Node/WASM integration and fault injection; never auto-discover or install a package.
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { test } from 'node:test';
import { ScultaMcp, type ScultaEngine, type ScultaLaunch } from '../../src/plugins/sculta-mcp.ts';
import { digest } from '../../src/plugins/sculta-checks.ts';

const pkg = process.env.TRUTINA_SCULTA_TEST_PACKAGE;
const signal = new AbortController().signal;

/** The only uncontained spawn path is an explicitly opted-in, pinned offline test fixture. */
const launch: ScultaLaunch = spec => {
  assert.equal(spec.env.HOME, spec.cwd);
  assert.equal(spec.env.SCULTA_MCP_ROOT, undefined);
  assert.equal(spec.env.NODE_OPTIONS, undefined);
  assert.deepEqual(spec.args.slice(-2), ['--root', spec.cwd]);
  assert.ok(spec.args.includes('--permission'));
  return spawn(spec.executable, spec.args, {cwd:spec.cwd, env:spec.env, shell:false, windowsHide:true});
};

test('no fallback to direct spawn without an isolated launcher', async () => {
  await assert.rejects(ScultaMcp.open({} as ScultaEngine, 'E:/not-a-scene', signal), /isolation_required/);
});

if (pkg) {
  const engine: ScultaEngine = { packageDir: pkg, version: '0.4.6', launch,
    node: { path: process.execPath, sha256: digest(readFileSync(process.execPath)) } };
  const scratch = () => mkdtempSync(join(tmpdir(), 'sculta-process-'));

  test('mismatched protocol, reply ID, server version and silent transport all revoke the launch', async () => {
    for (const fault of ['protocol','id','version','timeout']) {
      let life!: AbortSignal;
      const faulty: ScultaLaunch = spec => {
        life = spec.signal;
        const stdin = new PassThrough(), stdout = new PassThrough();
        stdin.once('data', () => {
          if (fault === 'timeout') return;
          stdout.write(JSON.stringify({jsonrpc:'2.0', id:fault === 'id' ? 2 : 1, result:{
            capabilities:{tools:{}}, protocolVersion:fault === 'protocol' ? 'unknown' : '2024-11-05',
            serverInfo:{name:'sculta-mcp', version:fault === 'version' ? '0.4.5' : '0.4.6'}
          }}) + '\n');
        });
        return Object.assign(new EventEmitter(), {stdin,stdout,stderr:new PassThrough(),exitCode:1}) as unknown as ChildProcessWithoutNullStreams;
      };
      await assert.rejects(ScultaMcp.open({...engine, launch:faulty, timeoutMs:50}, scratch(), signal),
        fault === 'timeout' ? /mcp_timeout/ : fault === 'id' ? /protocol_error/ : /protocol_mismatch/);
      assert.equal(life.aborted,true);
    }
  });

  test('one real MCP keeps ordered strict edits, lint and part geometry between calls', async t => {
    const session = await ScultaMcp.open(engine, scratch(), signal);
    t.after(() => session.close());
    const first = await session.apply('base=box(40,20,5)', 'mm', signal);
    assert.equal(first.engineRevision, 1);
    const second = await session.apply('top=box(5,5,5)|move(0,0,20)', 'mm', signal);
    assert.equal(second.engineRevision, 2);
    assert.match(second.inspection, /parts=2/);
    assert.match(await session.inspectPart('base', signal), /features\(base\)/);
    const out = await session.export('mm', 128, signal);
    assert.equal(out.png.readUInt32BE(16), 128);
    assert.equal(out.glb.toString('latin1', 0, 4), 'glTF');
    const single = await session.export('mm', 256, signal, 'top');
    assert.ok(single.glb.length < out.glb.length);
    await assert.rejects(session.apply('collision=box(10,10,10)', 'mm', signal), /lint_rejected/);
  });

  test('real WASM rejects degenerate solids, approx booleans and invalid syntax', async t => {
    const session = await ScultaMcp.open(engine, scratch(), signal);
    t.after(() => session.close());
    await assert.rejects(session.apply('p=box(2,2,2)|add(box(1,1,1)|rot(0,0,0.0000001),at=(1.499999,1,1.5))',
      'm', signal), /boolean_approximate/);
    await assert.rejects(session.apply('a=box(0,1,1)', 'm', signal), /eval_failed/);
    await assert.rejects(session.apply('a=bogus()', 'm', signal), /eval_failed/);
  });

  test('wrong package or Node pin and damaged WASM fail closed before launch', async () => {
    const damaged = scratch();
    cpSync(pkg, damaged, {recursive:true});
    writeFileSync(join(damaged, 'wasm/sculta.wasm'), Buffer.of(1));
    let calls = 0;
    for (const change of [{packageDir:damaged}, {node:{...engine.node,sha256:'0'.repeat(64)}}, {version:'0.0.1'}])
      await assert.rejects(ScultaMcp.open({...engine,...change,launch:spec => { calls++; return launch(spec); }},
        scratch(), signal), /untrusted_engine/);
    assert.equal(calls, 0);
  });

  test('cancel and exit both close the dedicated connection', async () => {
    for (const cancel of [false,true]) {
      let proc!: ChildProcessWithoutNullStreams;
      const session = await ScultaMcp.open({...engine,launch:spec => proc = launch(spec)}, scratch(), signal);
      const ac = new AbortController();
      const pending = session.apply('a=box(1,1,1)', 'm', ac.signal);
      if (cancel) ac.abort(); else proc.kill();
      await assert.rejects(pending, cancel ? /cancelled/ : /process_closed/);
      assert.equal(session.closed, true);
    }
  });
}
