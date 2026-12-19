import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { canonicalFile } from '../security/policy.ts';
import { join } from 'node:path';
import type { Attachment, ModelInfo } from './types.ts';

/** 1.5 MiB binary, 2 MiB base64 per original. */
export const MAX_VIDEO_BASE64 = 2 * 1024 * 1024;
const marker = /\[MP4:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\]/g;

export function videoScope(model: ModelInfo) {
  if (model.api !== 'openai-completions' || !model.video || !/^[a-f0-9]{64}$/.test(model.nativeVideoScope ?? '')) return undefined;
  return model.nativeVideoScope;
}

/** Validate the entire batch before creating files. References are unique to this upload. */
export function prepareVideos(dir: string, attachments: Attachment[], model: ModelInfo) {
  const files: { scope: string; ref: string; bytes: Buffer }[] = [];
  const prepared = attachments.map((a): Attachment => {
    if (a.kind !== 'video' || !a.original) return a;
    const { original, ...video } = a;
    const scope = videoScope(model);
    if (!scope || original.scope !== scope) return video;
    if (a.mime !== 'video/mp4' || original.dataBase64.length > MAX_VIDEO_BASE64) throw new Error('原视频必须是 1.5 MiB 以内的 MP4');
    const bytes = Buffer.from(original.dataBase64, 'base64');
    if (bytes.length !== a.sizeBytes || bytes.length < 12 || bytes.toString('latin1', 4, 8) !== 'ftyp' || bytes.toString('base64') !== original.dataBase64) throw new Error('MP4 附件数据无效');
    const ref = randomUUID();
    files.push({ scope, ref, bytes });
    return { ...video, videoRef: ref, videoScope: scope };
  });
  function write() {
    for (const { scope, ref, bytes } of files) {
      mkdirSync(dir, { recursive: true });
      mkdirSync(canonicalFile(dir, scope), { recursive: true });
      writeFileSync(canonicalFile(dir, join(scope, ref)), bytes, { flag: 'wx', mode: 0o600 });
    }
  }
  return { attachments: prepared, write, refs: files.map(f => join(f.scope, f.ref)) };
}

type VideoAttachment = Extract<Attachment, { kind: 'video' }>;
type Part = { type: string; text?: string; cache_control?: unknown };
type Message = { role: string; content: string | Part[] };

function framePart(api: ModelInfo['api'], frame: VideoAttachment['frames'][number]) {
  if (api === 'anthropic-messages') return { type: 'image', source: { type: 'base64', media_type: frame.mime, data: frame.dataBase64 } };
  const url = `data:${frame.mime};base64,${frame.dataBase64}`;
  if (api === 'openai-responses') return { type: 'input_image', image_url: url, detail: 'auto' };
  return { type: 'image_url', image_url: { url } };
}

/** Project references present in both the provider's user history and a visible turn. */
export function videoPayload(payload: unknown, originalDir: () => string, api: ModelInfo['api'], vision: boolean, scope: string | undefined, visibleVideos: () => Map<string, VideoAttachment>) {
  const body = payload as { input?: Message[]; messages?: Message[] };
  const messages = api === 'openai-responses' ? body?.input : body?.messages;
  if (!Array.isArray(messages)) return payload;
  let visible: Map<string, VideoAttachment> | undefined;
  let originalsLeft = 2;
  let picturesLeft = 20;
  let frameBudget = 14 * 1024 * 1024;

  function materialize(ref: string): { note: string; media: Part[] } {
    const video = (visible ??= visibleVideos()).get(ref);
    if (video && api === 'openai-completions' && scope && video.videoScope === scope && originalsLeft) {
      let bytes: Buffer | undefined;
      try { bytes = readFileSync(canonicalFile(originalDir(), join(scope, ref))); } catch { /* Missing originals can still have keyframes. */ }
      if (bytes && bytes.length <= MAX_VIDEO_BASE64 * 3 / 4) {
        originalsLeft--;
        const original = { type: 'video_url', video_url: { url: `data:video/mp4;base64,${bytes.toString('base64')}` } };
        return { note: '（附原视频）', media: [original] };
      }
    }
    const times: string[] = [];
    const media: Part[] = [];
    if (vision && video) {
      for (const frame of video.frames) {
        if (!picturesLeft || frame.dataBase64.length > frameBudget) break;
        picturesLeft--;
        frameBudget -= frame.dataBase64.length;
        times.push(`${Number(frame.atSec.toFixed(1))}s`);
        media.push(framePart(api, frame));
      }
    }
    return { note: times.length ? `（附 ${times.length} 张关键帧：${times.join('、')}）` : '（仅路径）', media };
  }

  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') continue;
    const parts: Part[] = typeof message.content === 'string' ? [{ type: api === 'openai-responses' ? 'input_text' : 'text', text: message.content }] : message.content;
    if (!Array.isArray(parts) || !parts.some(part => part.text?.includes('[MP4:'))) continue;
    message.content = parts.flatMap((part): Part[] => {
      if ((part.type !== 'text' && part.type !== 'input_text') || !part.text) return [part];
      const result: Part[] = [];
      const { cache_control, ...rest } = part;
      let offset = 0;
      for (const match of part.text.matchAll(marker)) {
        const { note, media } = materialize(match[1]);
        result.push({ ...rest, text: part.text.slice(offset, match.index) + note }, ...media);
        offset = match.index + match[0].length;
      }
      if (!offset) return [part];
      if (offset < part.text.length) result.push({ ...rest, text: part.text.slice(offset) });
      if (cache_control) result[result.length - 1].cache_control = cache_control;
      return result;
    });
  }
  return payload;
}
