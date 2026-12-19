// End-to-end offline host checks across the real child, fake connector, ledger, and FFmpeg.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir as systemTemp } from 'node:os';
/** Keep native test scratch on E: even when the enclosing suite defaults to another drive. */
const tmpdir = () => /^e:[\\/]/i.test(systemTemp()) ? systemTemp() : 'E:/agent/codex/tmp/trutina-media';
import { createHash } from 'node:crypto';
import { createOrchestralProvider, runOrchestral, type OrchestralHost, type OrchestralPlan } from '../../src/plugins/orchestral.ts';
import { encodeVideo } from '../../src/plugins/orchestral-media.ts';

const bins = 'E:/Tools/ffmpeg/ffmpeg-9.0.2-essentials_build/bin';
const plan: OrchestralPlan = {
  jobId: 'initial', modelId: 'local/offline',
  shots: [{ id: 'a', prompt: 'sunrise', seconds: 1 }, { id: 'b', prompt: 'night sky', seconds: 1 }],
};
const tools = {
  node: { path: process.execPath, sha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex') },
  worker: { path: resolve('scripts/orchestral-worker.mjs'), sha256: '2bcbfa56cf15bdbee45340e8d493c86e381c9d6f51b21200632c4b0a72bf63b5' },
  bundle: { path: process.env.ORCHESTRAL_TEST_BUNDLE ?? 'E:/agent/codex/tmp/trutina-media/inline-0.6.0.mjs',
    sha256: '91399a9f26c4a565076dbb644e58789e3edc6f2297e3540a924ec2e04a5edd1c' },
  ffmpeg: { path: join(bins, 'ffmpeg.exe'), sha256: '3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec' },
  ffprobe: { path: join(bins, 'ffprobe.exe'), sha256: 'f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52' },
};

/** Only this test injects plain stdio for trusted, local executable fixtures. */
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'orchestral-job-'));
  const sent: string[] = [], progress: unknown[] = [];
  const ctrl = new AbortController();
  const secret = 'offline_canary_secret';
  const launch: OrchestralHost['launch'] = ({ executable, args, cwd, env }) => {
    assert.ok(!JSON.stringify({ args, env }).includes(secret));
    assert.ok(!JSON.stringify({ args, env }).includes('sunrise'));
    assert.equal(env.USERPROFILE, cwd);
    return spawn(executable, args, { cwd, env, windowsHide: true, shell: false, stdio: 'pipe' });
  };
  const ctx = { launch, tools, cwd: root, signal: ctrl.signal };
  const raw = Buffer.alloc(160 * 90 * 3 * 12);
  const clips: Buffer[] = [];
  for (let channel = 0; channel < 3; channel++) {
    raw.fill(0);
    for (let i = channel; i < raw.length; i += 3) raw[i] = 215;
    clips.push(await encodeVideo(ctx, raw, 1));
  }
  const provider = createOrchestralProvider({
    modelId: plan.modelId, readKey: () => secret,
    async transport(req, key) {
      assert.equal(key, secret);
      if (req.op === 'submit') {
        sent.push(req.id);
        return { state: 'accepted', taskId: 't' + sent.length };
      }
      if (req.op === 'poll') return { state: 'done' };
      if (req.op === 'download') return { state: 'downloaded', bytes: clips[Number(req.taskId.slice(1)) - 1] };
      return { state: 'cancelled' };
    },
  });
  const host: OrchestralHost = { root, launch, signal: ctrl.signal, tools, provider, onProgress: e => { progress.push(e); } };
  return { root, sent, ctrl, host, progress, secret };
}

test('real worker creates a two-shot sample, reuses disk offline and only resubmits one approved redo', async () => {
  const { root, host, sent, progress, secret } = await setup();
  const initial = await runOrchestral(plan, host);
  assert.deepEqual(sent, ['a', 'b']);
  assert.equal(initial.video.seconds, 2);
  assert.equal(createHash('sha256').update(readFileSync(initial.video.path)).digest('hex'), initial.video.sha256);
  assert.equal(initial.shots[0].providerTaskId, 't1');
  assert.ok(initial.shots[1].runtimeId && initial.shots[1].handle);
  assert.deepEqual(await runOrchestral(plan, { ...host, provider: undefined }), initial);
  await assert.rejects(runOrchestral({ ...plan, shots: plan.shots.slice(1) }, host), /plan_conflict/);
  const redo = { ...plan, jobId: 'redo', baseJobId: plan.jobId, redoShotId: 'b' };
  await assert.rejects(runOrchestral({ ...redo, jobId: 'bad', shots: [{ ...plan.shots[0], prompt: 'changed' }, plan.shots[1]] }, host), /invalid_redo/);
  const updated = await runOrchestral(redo, host);
  assert.deepEqual(sent, ['a', 'b', 'b']);
  assert.deepEqual(updated.shots[0], initial.shots[0]);
  assert.notEqual(updated.shots[1].sha256, initial.shots[1].sha256);
  assert.notEqual(updated.video.sha256, initial.video.sha256);
  assert.deepEqual(await runOrchestral(redo, host), updated);
  assert.deepEqual(sent, ['a', 'b', 'b']);
  assert.ok(!JSON.stringify({ initial, progress }).includes(secret));
  assert.ok(!readFileSync(join(root, 'orchestral.sqlite')).includes(secret));
  console.log('verified original and redo', initial.video.path, updated.video.path);
});

test('cancel during composition preserves the shot, resumes without paying, refuses damaged cache', async () => {
  const { host, sent, ctrl } = await setup();
  const one = { ...plan, shots: plan.shots.slice(0, 1) };
  const launch = host.launch;
  let rendering = false;
  await assert.rejects(runOrchestral(one, {
    ...host,
    onProgress(e) { if (e.phase === 'composing') rendering = true; },
    launch(spec) {
      const child = launch(spec);
      if (rendering && spec.args.includes('libx264')) setTimeout(() => ctrl.abort(), 1);
      return child;
    },
  }), /cancelled/);
  const resume = { ...host, signal: new AbortController().signal };
  const result = await runOrchestral(one, resume);
  writeFileSync(result.shots[0].path, 'damaged test fixture');
  await assert.rejects(runOrchestral(one, resume), /corrupt_asset/);
  assert.deepEqual(sent, ['a']);
});

test('plan validation rejects arbitrary paths, out-of-profile media and missing isolation before dispatch', async () => {
  const { sent, host } = await setup();
  for (const bad of [{ ...plan, jobId: '../escape' }, { ...plan, shots: [] },
    { ...plan, shots: [plan.shots[0], plan.shots[0]] }, { ...plan, shots: [{ ...plan.shots[0], seconds: 99 }] }])
    await assert.rejects(runOrchestral(bad, host), /invalid_plan/);
  await assert.rejects(runOrchestral(plan, { ...host, launch: undefined as never }), /isolation_required/);
  await assert.rejects(runOrchestral(plan, { ...host, root: 'C:/unapproved' }), /unsafe_root/);
  await assert.rejects(runOrchestral(plan, { ...host, tools: { ...tools, worker: { ...tools.worker, sha256: '0'.repeat(64) } } }), /untrusted_tool/);
  assert.deepEqual(sent, []);
});

test('a lost initial receipt cannot be bypassed by requesting a redo under a new job ID', async () => {
  const { host } = await setup();
  let calls = 0;
  host.provider = createOrchestralProvider({ modelId: plan.modelId, readKey: () => 'fixture-key',
    async transport() { calls++; throw Error('lost after charge'); } });
  const one = { ...plan, shots: plan.shots.slice(0, 1) };
  await assert.rejects(runOrchestral(one, host), /reconciliation_required/);
  await assert.rejects(runOrchestral(one, host), /reconciliation_required/);
  await assert.rejects(runOrchestral({ ...one, jobId: 'attempt2', baseJobId: one.jobId, redoShotId: 'a' }, host),
    /reconciliation_required|invalid_redo/);
  assert.equal(calls, 1);
});

test('a duplicate real worker dispatch frame stops the child and replays only the received download', async () => {
  const { host, sent } = await setup();
  const one = { ...plan, shots: plan.shots.slice(0, 1) };
  await assert.rejects(runOrchestral(one, {
    ...host,
    launch(spec) {
      const child = host.launch(spec);
      if (spec.executable === tools.node.path) {
        // Deliberately replay the first protocol frame before the genuine result arrives.
        child.stdout.once('data', (frame: Buffer) => child.stdout.push(Buffer.from(frame)));
      }
      return child;
    },
  }), /worker_protocol/);
  assert.deepEqual(sent, ['a']);
  const result = await runOrchestral(one, host);
  assert.equal(result.shots[0].providerTaskId, 't1');
  assert.deepEqual(sent, ['a']);
});
