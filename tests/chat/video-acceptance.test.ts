import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { discoverMediaTools } from '../../src/chat/media-tools.ts';
import { finalAudit, finalFile, inspectFinal, verifyReviewer } from '../../src/chat/video-acceptance.ts';

test('checks actual streams, container, decoded frames and inclusive duration tolerance', async t => {
  const media = discoverMediaTools();
  if (!media.ffmpeg || !media.ffprobe) return t.skip('requires ffmpeg and ffprobe');
  mkdirSync(tmpRoot, { recursive: true });
  const dir = mkdtempSync(join(tmpRoot, 'video-acceptance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'final'));
  const file = join(dir, 'final', 'sample.mp4');
  const build = (config: string[]) => execFileSync(media.ffmpeg!.path, ['-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=400', '-t', '1', ...config, file]);
  const format = { width: 160, height: 96, fps: 25, duration: 1 };
  const check = (patch = {}) => inspectFinal(media.ffprobe!.path, finalFile(dir, file), { ...format, ...patch });
  writeFileSync(file, 'mp4');
  await assert.rejects(check());
  assert.throws(() => finalFile(dir, import.meta.filename), /项目 final/);
  build(['-c:v', 'libx264', '-c:a', 'aac']);
  assert.equal(await check({ duration: 1.5 }), 1);
  await assert.rejects(check({ duration: 1.51 }), /时长/);
  await assert.rejects(check({ width: 128 }), /画幅/);
  await assert.rejects(check({ fps: 24 }), /帧率/);
  await assert.rejects(inspectFinal(undefined, file, format), /ffprobe/);
  build(['-vn', '-c:a', 'aac']);
  await assert.rejects(check(), /H.264/);
  build(['-an', '-c:v', 'libx264']);
  await assert.rejects(check(), /AAC/);
  assert.equal(await check({ audio: false }), 1, 'a preview that promised no sound accepts a silent film');
  build(['-c:v', 'libx264', '-c:a', 'mp3']);
  await assert.rejects(check({ audio: false }), /AAC/, 'a sound track that exists must still be AAC');
  build(['-c:v', 'mpeg4', '-c:a', 'aac']);
  await assert.rejects(check(), /H.264/);
  build(['-c:v', 'libx264', '-c:a', 'aac', '-f', 'matroska']);
  await assert.rejects(check());
});

test('requires the current reviewer report and zero critical findings', () => {
  const review = { id: 'run', video: 'film', digest: 'sha' };
  const good = 'RESULT: PASS\nVERDICT: PASS\nREVIEW: run\nSHA256: sha\nCRITICAL: 0\nformat PASS 160x96';
  verifyReviewer(review, good, good);
  for (const wrong of [good.replace('run', 'old'), good.replace('sha', 'other'), good.replace('CRITICAL: 0', 'CRITICAL: 1'), good + '\nOCR: NOT RUN', good + '\nVERDICT: FAIL']) {
    assert.throws(() => verifyReviewer(review, wrong, wrong));
  }
  verifyReviewer(review, good.split('\n').slice(0, 5).join('\n') + '\n摘要：四组检查通过', good);
  assert.throws(() => verifyReviewer(review, '质检完成，见 qa/report.md', good), /五行开头/);
  assert.throws(() => verifyReviewer(review, good + '\n未出现黑场，不判 FAIL', good + '\n未出现黑场，不判 FAIL'), /FAIL 或 NOT RUN/);
});

test('persists two repairs per stage and waits for a fresh approved cycle', () => {
  const states = new Map<string, unknown>();
  const store = { getState: <T,>(key: string) => structuredClone(states.get(key)) as T ?? null, setState: (key: string, value: unknown) => { states.set(key, structuredClone(value)); } };
  const audit = () => finalAudit(store, 'film', 'approval-1');
  assert.match(audit().fail('edit', 'duration'), /1\/2/);
  assert.match(audit().fail('qa', 'critical'), /1\/2/);
  assert.match(audit().fail('edit', 'fps'), /2\/2/);
  audit().ready();
  assert.match(audit().fail('edit', 'fps'), /向用户/);
  assert.throws(() => audit().ready(), /两轮/);
  finalAudit(store, 'film', 'approval-2').ready();
});
