/** Run only fabricated predicates through the package's source-only, pinned Windows sandbox. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';

const sample = { expected: 2, present: 1, pending: false, permission: 'unknown', stop: 'done',
  validated: false, allWritersCovered: false, privateData: 'must-never-leave-host' } as const;

/** Restore process fields even when the isolated runner or an assertion rejects. */
async function withEnvironment(fields: Record<string, string>, run: () => Promise<void>) {
  const before = Object.fromEntries(Object.keys(fields).map(k => [k, process.env[k]]));
  try {
    Object.assign(process.env, fields);
    await run();
  } finally {
    for (const [k, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
  }
}

test('packaged backend runs the pinned Node outside Electron and passes only compiled cases into MXC', async () => {
  const { runTraining, verifyReplay } = await import('../../src/chat/training-sandbox.ts');
  const parent = mkdtempSync(join(tmpRoot, 'packaged-'));
  const temp = join(parent, 'temp');
  mkdirSync(temp);
  const original = process.execPath;
  await withEnvironment({ HARNESS_DESKTOP: '1', TEMP: temp, HARNESS_DATA_ROOT: 'F:/unavailable-profile',
    HARNESS_WORK_ITEM_CHECK_NODE: join(parent, 'untrusted.exe') }, async () => {
    try {
      process.execPath = join(parent, 'electron.exe');
      const bundle = await runTraining([sample, { ...sample, stop: 'length' }]);
      assert.deepEqual(verifyReplay(bundle), bundle.result);
      assert.deepEqual(bundle.sandbox, { canSpawn: false, canWrite: false, canReadProfile: false });
      assert.equal(bundle.result.guarded, 2);
      const jobs = readdirSync(parent).filter(name => name.startsWith('critic-'));
      assert.equal(jobs.length, 1);
      const input = join(parent, jobs[0]!, 'in');
      assert.deepEqual(readdirSync(input).sort(), ['critic.ts', 'sample.json']);
      assert.doesNotMatch(readFileSync(join(input, 'sample.json'), 'utf8'), /must-never-leave-host|privateData|unavailable-profile/);
    } finally { process.execPath = original; }
  });
});

test('custom executable arguments, untrusted executors and redirected roots fail closed', async () => {
  const { runTraining } = await import('../../src/chat/training-sandbox.ts');
  const root = mkdtempSync(join(tmpRoot, 'critic-host-'));
  const fake = join(root, 'wrong.exe');
  writeFileSync(fake, 'invalid executor', { flag: 'wx' });
  await assert.rejects(() => Reflect.apply(runTraining, null, [[sample], { executable: fake }]), /参数|执行文件/);
  await withEnvironment({ HARNESS_WINDOWS_MXC_EXE: fake }, async () => {
    await assert.rejects(() => runTraining([sample]), /integrity|指纹/);
  });
  const real = join(root, 'physical');
  mkdirSync(real);
  mkdirSync(join(real, 'nested'));
  const link = join(root, 'junction');
  symlinkSync(real, link, 'junction');
  for (const data of [join(link, 'nested'), 'E:/agent/codex/tmp-other/unknown', 'E:/agent/codex/tmp/../other',
    'E:/agent/codex/tmp', 'C:/unavailable', 'relative']) {
    await withEnvironment({ HARNESS_DATA_ROOT: data, HARNESS_DESKTOP: '0' }, async () => {
      await assert.rejects(() => runTraining([sample]), /临时|路径|链接/);
    });
  }
  await withEnvironment({ HARNESS_DESKTOP: '1', TEMP: join(link, 'nested') }, async () => {
    await assert.rejects(() => runTraining([sample]), /临时|路径|链接/);
  });
  assert.deepEqual(readdirSync(real), ['nested']);
  assert.deepEqual(readdirSync(join(real, 'nested')), []);
});
