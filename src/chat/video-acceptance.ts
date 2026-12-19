import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isInsidePath } from '../platform.ts';
import { childEnv } from './child-env.ts';
import { atomicVideo } from './video-controls.ts';
import type { ChatStore } from './types.ts';

const run = promisify(execFile);
type Store = Pick<ChatStore, 'getState' | 'setState'>;
type Review = { id: string; video: string; digest: string; reportDigest?: string };
type RepairStage = 'storyboard' | 'assets' | 'motion' | 'edit' | 'qa';
type Audit = { failures: Partial<Record<RepairStage, number>>; review?: Review };
/** `audio: false` records that the approved preview promised no sound track; anything else requires one. */
export type VideoFormat = { width: number; height: number; fps: number; duration: number; audio?: boolean };

export function finalAudit(store: Store, slug: string, approval: string) {
  const key = `video:acceptance:${slug}:${approval}`;
  const load = (): Audit => store.getState<Audit>(key) ?? { failures: { edit: 0, qa: 0 } };
  const save = (audit: Audit) => store.setState(key, audit);
  const exhausted = '两轮自动返修已用完。停止并向用户说明剩余问题，新的预览经用户确认后才能重新送验。';
  const message = (n: number, reason: string) => `${reason}\n${n >= 3 ? exhausted : `修复后重新质检送验（第 ${n}/2 轮返修）`}`;
  return {
    ready() { if (Object.values(load().failures).some(n => n >= 3)) throw new Error(exhausted); },
    begin(stage: RepairStage) {
      // Reserve before spawning: interrupted and concurrent attempts count against the cap.
      atomicVideo(store, () => {
        const audit = load();
        const used = audit.failures[stage] ?? 0;
        if (used >= 3) throw new Error(exhausted);
        audit.failures[stage] = used + 1;
        save(audit);
      });
      return {
        release() {
          atomicVideo(store, () => {
            const audit = load();
            audit.failures[stage] = Math.max(0, (audit.failures[stage] ?? 1) - 1);
            save(audit);
          });
        },
        failure: (reason: string) => message(load().failures[stage] ?? 1, reason),
      };
    },
    fail(stage: RepairStage, reason: string) {
      return atomicVideo(store, () => {
        const audit = load();
        const failures = Math.min(3, (audit.failures[stage] ?? 0) + 1);
        save({ failures: { ...audit.failures, [stage]: failures } });
        return message(failures, reason);
      });
    },
    start(video: string) {
      const review: Review = { id: randomUUID(), video, digest: '' };
      atomicVideo(store, () => save({ ...load(), review }));
      return review;
    },
    current() { return load().review; },
    pass(review: Review, reportDigest: string) {
      atomicVideo(store, () => {
        const audit = load();
        if (audit.review?.id !== review.id) throw new Error('本轮质检已失效');
        save({ ...audit, review: { ...review, reportDigest } });
      });
    },
  };
}

function localFile(dir: string, area: 'final' | 'qa', path: string, limit: number) {
  const base = join(realpathSync(dir), area);
  const physical = realpathSync(resolve(dir, path));
  if (!isInsidePath(base, physical)) throw new Error(`文件必须位于项目 ${area} 目录`);
  const stat = statSync(physical);
  if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw new Error(`文件为空、过大或不是普通文件：${physical}`);
  return physical;
}

export function finalFile(dir: string, path: string) {
  const file = localFile(dir, 'final', path, 1024 ** 3);
  if (extname(file).toLowerCase() !== '.mp4') throw new Error('成片须为 MP4');
  return file;
}

export async function fingerprint(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function reviewReport(dir: string, path = 'qa/report.md') {
  const text = await readFile(localFile(dir, 'qa', path, 256 * 1024), 'utf8');
  return { text, digest: createHash('sha256').update(text).digest('hex') };
}

export function verifyReviewer(review: Review, returned: string, written: string) {
  const normalized = (s: string) => s.trim().replace(/\r\n/g, '\n');
  const header = `RESULT: PASS\nVERDICT: PASS\nREVIEW: ${review.id}\nSHA256: ${review.digest}\nCRITICAL: 0\n`;
  const report = normalized(written);
  const body = report.slice(header.length);
  const problem = !report.startsWith(header) ? 'qa/report.md 开头不是本轮的 RESULT/VERDICT/REVIEW/SHA256/CRITICAL 五行'
    : !normalized(returned).startsWith(header) ? '最终回复没有以本轮报告的五行开头'
    : !body.trim() ? '报告缺少检查证据'
    : /^(?:RESULT|VERDICT|CRITICAL):/im.test(body) ? '报告正文又出现了 RESULT/VERDICT/CRITICAL 行'
    : /\b(?:FAIL|NOT RUN)\b/i.test(body) ? '通过的报告正文不能出现 FAIL 或 NOT RUN（包括否定句）'
    : '';
  if (problem) throw new Error(`需要本轮 qa-reviewer 的完整 PASS 报告、对应文件摘要和检查证据：${problem}`);
}

type Stream = { codec_type: string; codec_name: string; width?: number; height?: number; avg_frame_rate?: string; duration?: string; nb_read_frames?: string; disposition?: { attached_pic?: number } };

export async function inspectFinal(probe: string | undefined, file: string, format: VideoFormat | undefined) {
  if (!probe) throw new Error('缺少 ffprobe，无法验收成片');
  if (!format || ![format.duration, format.width, format.height, format.fps].every(v => Number.isFinite(v) && v > 0)) throw new Error('缺少有效的项目格式声明，请重新预览并确认');
  const { stdout, stderr } = await run(probe, ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mov', '-enable_drefs', '0', '-count_frames',
    '-show_entries', 'format=duration:format_tags=major_brand:stream=codec_type,codec_name,width,height,avg_frame_rate,duration,nb_read_frames:stream_disposition=attached_pic', '-of', 'json', file],
    { windowsHide: true, timeout: 300_000, maxBuffer: 1024 * 1024, env: childEnv(process.env) });
  if (stderr.trim()) throw new Error(`媒体解码出错：${stderr.slice(0, 300)}`);
  const data = JSON.parse(stdout);
  const streams: Stream[] = data.streams ?? [];
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.find(s => s.codec_type === 'audio');
  const needsAudio = format.audio !== false || audio !== undefined;
  if (!/^(?:iso.|mp4.|avc1|dash|MSNV)$/i.test(data.format?.tags?.major_brand ?? '') || video?.codec_name !== 'h264' || !(Number(video.nb_read_frames) > 0)
    || (needsAudio && (audio?.codec_name !== 'aac' || !(Number(audio.nb_read_frames) > 0)))) {
    throw new Error(format.audio === false ? '成片需要可解码的 MP4 和 H.264 画面（有音轨时须为 AAC）' : '成片需要可解码的 MP4、H.264 画面和 AAC 音轨（预览确认了有声音）');
  }
  const [n, d] = String(video.avg_frame_rate).split('/').map(Number);
  if (video.width !== format.width || video.height !== format.height || !(Math.abs(n! / d! - format.fps) <= 0.001)) throw new Error(`画幅或帧率与项目声明 ${format.width}×${format.height} @ ${format.fps} fps 不符`);
  const duration = Number(data.format.duration);
  for (const measured of [duration, Number(video.duration), ...(audio ? [Number(audio.duration)] : []), Number(video.nb_read_frames) / format.fps]) {
    if (!(measured > 0 && Math.abs(measured - format.duration) <= 0.5)) throw new Error(`成片或轨道时长 ${measured} 秒不符合项目声明 ${format.duration} ±0.5 秒`);
  }
  return duration;
}

export async function verifyDelivery(audit: ReturnType<typeof finalAudit>, dir: string, path: string, reportPath: string | undefined, probe: string | undefined, format: VideoFormat | undefined) {
  audit.ready();
  const evidence = audit.current();
  let attempt: ReturnType<typeof audit.begin> | undefined = audit.begin('edit');
  try {
    const video = finalFile(dir, path);
    const durationSec = await inspectFinal(probe, video, format);
    attempt.release();
    attempt = undefined;
    attempt = audit.begin('qa');
    const report = await reviewReport(dir, reportPath);
    if (!evidence?.reportDigest || evidence.video !== video || evidence.reportDigest !== report.digest || evidence.digest !== await fingerprint(video)) {
      throw new Error('成片与本轮 QA PASS 不匹配，请用 video_worker 派 qa-reviewer 并在 inputs 中列出成片');
    }
    attempt.release();
    return { video, durationSec, qaText: report.text, evidence };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (audit.current()?.id !== evidence?.id) {
      attempt?.release();
      throw new Error(reason);
    }
    throw new Error(attempt?.failure(reason) ?? reason);
  }
}
