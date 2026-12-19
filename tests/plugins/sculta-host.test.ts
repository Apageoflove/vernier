// Full offline adapter replay, transaction, cancellation and negative-path matrix.
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ScultaAdapter, type ScultaOptions, type ScultaProcess } from '../../src/plugins/sculta.ts';
import { digest } from '../../src/plugins/sculta-checks.ts';

const pkg = process.env.TRUTINA_SCULTA_TEST_PACKAGE;
const edit = {sceneId:'organizer', jobId:'create', baseRevision:0, script:'base=box(40,20,5)'};
const head = {sceneId:'organizer', jobId:'test', baseRevision:1};

test('adapter has no implicit runtime or unscoped root', () => {
  assert.throws(() => new ScultaAdapter({} as ScultaOptions), /isolation_required|invalid_scene/);
});

if (pkg) {
  const node = {path:process.execPath, sha256:digest(readFileSync(process.execPath))};
  /** Only the explicit integration harness may select a raw spawn implementation. */
  function fixture(t: TestContext, args: Partial<ScultaOptions> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'sculta-host-'));
    const children: ChildProcessWithoutNullStreams[] = [];
    const launch = (s: ScultaProcess) => {
      const child = spawn(s.executable, s.args, {cwd:s.cwd,env:s.env,shell:false,windowsHide:true});
      children.push(child);
      return child;
    };
    const config: ScultaOptions = {projectId:'demo', sceneId:edit.sceneId, root, unit:'mm', size:256,
      engine:{node, packageDir:pkg!, version:'0.4.6', launch}, ...args};
    const open = () => {
      const client = new ScultaAdapter(config);
      t.after(() => client.close());
      return client;
    };
    return {client:open(), children, open, root};
  }

  test('lazy per-scene session serializes writers, rejects stale requests, captures versioned files', async t => {
    const {client, children} = fixture(t);
    await assert.rejects(client.eval({...edit, sceneId:'other'}), /invalid_scene/);
    await assert.rejects(client.eval({...edit, script:'x=load("../other/file.obj")'}), /unsafe_script/);
    await assert.rejects(client.eval({...edit, out:'x.blend'} as typeof edit), /invalid_request/);
    await assert.rejects(client.eval({...edit, size:8192}), /invalid_size/);
    assert.equal(children.length, 0);
    const pair = await Promise.allSettled([client.eval(edit),client.eval({...edit, jobId:'racer'})]);
    assert.equal(pair[0]!.status, 'fulfilled');
    assert.equal(pair[1]!.status, 'rejected');
    if (pair[1]!.status === 'rejected') assert.match(String(pair[1]!.reason), /stale_revision/);
    const v = client.read(1);
    assert.equal(v.jobId, 'create');
    assert.equal(digest(readFileSync(v.glb!.path)), v.glb!.sha256);
    assert.equal(readFileSync(v.png!.path).readUInt32BE(16), 256);
    assert.match(readFileSync(v.source.path, 'utf8'), /units\("mm"\)/);
    assert.match((await client.inspect({...head,part:'base'})).part!, /features\(base\)/);
    await assert.rejects(client.export({...head, formats:['blend'] as never}), /invalid_format/);
    await assert.rejects(client.export({...head, baseRevision:0}), /stale_revision/);
    const exported = await client.export({...head, part:'base', formats:['png'], size:128});
    assert.equal(exported.png?.readUInt32BE(16), 128);
    assert.equal(exported.glb, undefined);
    assert.equal(children.length, 1);
    t.diagnostic('Verified version package ' + dirname(v.manifest.path));
  });

  test('exact Boolean geometry uses a default CPU quad preview and no external resources', async t => {
    const {client} = fixture(t, {size:undefined});
    const v = await client.eval({...edit, script:'flange=box(40,20,4)|cut(cyl(5,10))'});
    assert.match(v.diagnostics!.inspection, /WT=ok NM=0 B=0/);
    assert.equal(v.diagnostics!.lint, 'OK lint: 0 findings');
    assert.equal(readFileSync(v.png!.path).readUInt32BE(16),512);
    assert.equal(digest((await client.export(head)).glb!), v.glb!.sha256);
    t.diagnostic('Exact boolean package ' + dirname(v.manifest.path));
  });

  test('requests cannot override policy or pass null selectors, empty formats or unapproved operations', async t => {
    const {client, children} = fixture(t);
    for (const extra of [{strict:false}, {unit:'cm'}, {path:'other.glb'}, {inputs:{}}, {view:'iso'}])
      await assert.rejects(client.eval({...edit,...extra}), /invalid_request/);
    await assert.rejects(client.eval({...edit,size:null as never}), /invalid_size/);
    await assert.rejects(client.export({...head,formats:null as never}), /invalid_format/);
    await assert.rejects(client.export({...head,formats:[]}), /invalid_format/);
    await assert.rejects(client.tx({...head,action:'delete' as never}), /invalid_transaction/);
    await assert.rejects(client.tx({...head,action:'rollback',targetRevision:1}), /invalid_transaction/);
    assert.equal(children.length,0);
  });

  test('real crash replay, strict rejection, rollback and undo keep last clean geometry', async t => {
    const {client, children, open} = fixture(t);
    const v1 = await client.eval(edit);
    assert.equal((await client.tx({...head, action:'checkpoint'})).revision, 1);
    const v2 = await client.eval({...head, script:'lid=box(20,10,2)|move(0,0,12)'});
    assert.equal(v2.revision, 2);
    const curr = {...head, baseRevision:2};
    const stopped = once(children[0]!, 'exit');
    children[0]!.kill();
    await stopped;
    assert.equal(digest((await client.export(curr)).glb!), v2.glb!.sha256);
    assert.equal(children.length, 2);
    await assert.rejects(client.eval({...curr, script:'invalid=box(5,5,5)'}), /lint_rejected/);
    assert.equal(client.revision, 2);
    const reopened = open();
    assert.equal((await reopened.inspect(curr)).diagnostics.engineRevision, 2);
    const v3 = await reopened.tx({...curr, action:'rollback', targetRevision:1});
    assert.equal(v3.revision, 3);
    assert.equal(v3.glb!.sha256, v1.glb!.sha256);
    const v4 = await reopened.tx({...head, baseRevision:3, action:'undo'});
    assert.equal(v4.glb!.sha256, v2.glb!.sha256);
    const v5 = await reopened.tx({...head, baseRevision:4, action:'reset'});
    assert.equal(v5.glb, undefined);
    assert.equal(v5.revision, 5);
    assert.equal((await reopened.eval({...edit,baseRevision:5})).revision, 6);
    assert.equal(reopened.read(1).glb!.sha256, v1.glb!.sha256);
  });

  test('cancel queued and active requests without publishing a revision; idle lease expires', async t => {
    const current = new AbortController(), queued = new AbortController();
    const {client,children} = fixture(t, {idleMs:50, onProgress:step => {
      if (step === 'evaluate' && !current.signal.aborted) setImmediate(() => current.abort());
    }});
    const a = client.eval({...edit, signal:current.signal});
    const b = client.eval({...edit, jobId:'queued',signal:queued.signal});
    const both = Promise.all([assert.rejects(a,/cancelled/), assert.rejects(b,/cancelled/)]);
    queued.abort();
    await both;
    assert.equal(client.revision, 0);
    await client.eval(edit);
    await wait(300);
    assert.notEqual(children.at(-1)!.exitCode ?? children.at(-1)!.signalCode,null);
    assert.equal((await client.inspect(head)).diagnostics.engineRevision,1);
    assert.equal(children.length,3);
  });

  test('source replay divergence freezes writes while the previous verified artifact remains accessible', async t => {
    const {client,open} = fixture(t);
    const v1 = await client.eval(edit);
    client.close();
    // Simulate a different engine result by changing a valid source and its hashes but leaving the old GLB.
    const m = JSON.parse(readFileSync(v1.manifest.path,'utf8'));
    m.scripts[0] = 'base=box(10,10,10)';
    m.inputHashes[0] = digest(m.scripts[0]);
    const source = 'units("mm")\nbase=box(10,10,10)\n';
    m.files['scene.sculta'] = digest(source);
    writeFileSync(v1.source.path, source);
    writeFileSync(v1.manifest.path, JSON.stringify(m));
    writeFileSync(join(dirname(v1.manifest.path),'manifest.sha256'),digest(JSON.stringify(m)));
    const next = open();
    await assert.rejects(next.inspect(head), /replay_mismatch/);
    await assert.rejects(next.tx({...head,action:'reset'}), /read_only/);
    assert.equal(next.read(1).glb!.sha256, v1.glb!.sha256);
  });
}
