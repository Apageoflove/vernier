// Exercise the real, pinned FFmpeg pipeline with synthesized pixels and no network protocol.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir as systemTemp } from 'node:os';
/** Keep native test scratch on E: even when the enclosing suite defaults to another drive. */
const tmpdir = () => /^e:[\\/]/i.test(systemTemp()) ? systemTemp() : 'E:/agent/codex/tmp/trutina-media';
import { checkMedia, decodeVideo, encodeVideo, verifyTool, type MediaContext } from '../../src/plugins/orchestral-media.ts';

const bins = 'E:/Tools/ffmpeg/ffmpeg-9.0.2-essentials_build/bin';
const tools = {
  ffmpeg: { path: join(bins, 'ffmpeg.exe'), sha256: '3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec' },
  ffprobe: { path: join(bins, 'ffprobe.exe'), sha256: 'f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52' },
};
const root = mkdtempSync(join(tmpdir(), 'trutina-sample-'));
const controller = new AbortController();
const context: MediaContext = {
  cwd: root, tools, signal: controller.signal,
  launch({ executable, args, cwd, env }) {
    assert.equal(cwd, root);
    assert.ok(!('PATH' in env) && !('NODE_OPTIONS' in env));
    assert.ok(args.every(a => !/https?:|file:|concat:|filter_script|[\\/]/.test(a)));
    return spawn(executable, args, { cwd, env, windowsHide: true, shell: false, stdio: 'pipe' });
  },
};

test('real H.264 two-shot sample decodes in order, rejects wrong duration and damaged media', async () => {
  await checkMedia(context);
  const pixels = Buffer.alloc(160 * 90 * 3 * 24);
  for (let i = 0; i < pixels.length; i += 3) pixels[i + (i < pixels.length / 2 ? 0 : 2)] = 220;
  const bytes = await encodeVideo(context, pixels, 2);
  const actual = await decodeVideo(context, bytes, 2);
  assert.equal(actual.length, pixels.length);
  assert.ok(actual[0] > 180 && actual[2] < 30);
  assert.ok(actual.at(-1)! > 180 && actual.at(-3)! < 30);
  await assert.rejects(decodeVideo(context, bytes, 1), /invalid_media/);
  await assert.rejects(decodeVideo(context, bytes.subarray(0, bytes.length / 2), 2), /invalid_media/);
  await assert.rejects(decodeVideo(context, Buffer.from('https://localhost/file.mov'), 2), /invalid_media/);
  writeFileSync(join(root, 'two-shots.mp4'), bytes, { flag: 'wx' });
  console.log('verified sample', join(root, 'two-shots.mp4'));
});

test('missing encoder, unpinned binary, bad digest, missing containment or cancellation prevents rendering', async () => {
  assert.throws(() => verifyTool({ ...tools.ffmpeg, sha256: '0'.repeat(64) }), /untrusted_tool/);
  assert.throws(() => verifyTool({ ...tools.ffmpeg, path: 'ffmpeg.exe' }), /untrusted_tool/);
  assert.throws(() => verifyTool({ ...tools.ffmpeg, path: join(root, 'missing.exe') }), /untrusted_tool/);
  await assert.rejects(checkMedia({ ...context, launch: undefined as never }), /isolation_required/);
  await assert.rejects(checkMedia({ ...context, tools: { ...tools, ffmpeg: tools.ffprobe } }), /missing_encoder/);
  const cancelled = { ...context, signal: AbortSignal.abort() };
  await assert.rejects(encodeVideo(cancelled, Buffer.alloc(160 * 90 * 3 * 12), 1), /cancelled/);
});
