import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { isInsidePath } from '../platform.ts';
import { detectEncoding, encodingLabel } from './encoding.ts';
import { resolveToolPath } from './permissions.ts';
import type { ManuscriptFile } from './paragraph-coverage.ts';
import type { Sink } from './engine-stream.ts';
import type { Attachment, ModelInfo } from './types.ts';
import { limits } from './limits.ts';

const attachmentLimit = limits.attachmentInlineBytes;
const imageMimes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export type ImageInput = { type: 'image'; data: string; mimeType: string };

/** Media and archive extensions are never read: their bytes are useless as text and can be huge. */
const binaryExtensions = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mp3|wav|flac|ogg|m4a|png|jpe?g|gif|webp|bmp|ico|heic|avif|tiff?|psd|pdf|zip|7z|rar|gz|tgz|xz|bz2|tar|iso|exe|dll|so|dylib|bin|dmg|msi|sqlite|db)$/i;

/** Read at most `max` bytes from the start of a file without loading the rest. */
export function readHead(path: string, max: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(max);
    let total = 0;
    while (total < max) {
      const n = readSync(fd, buffer, total, max - total, total);
      if (n === 0) break;
      total += n;
    }
    return buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

export function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function formatSeconds(sec: number): string { return `${Number(sec.toFixed(1))}s`; }

export function prepareInput(project: string, text: string, attachments: Attachment[], model: ModelInfo, sink: Sink, deniedRoots: readonly string[] = [], sourceFiles?: ManuscriptFile[]): { text: string; images: ImageInput[] } {
  const parts: string[] = [];
  const images: ImageInput[] = [];
  const orderedImages: string[] = [];
  // The SDK appends images after the text. Keep explicit positions separate from literal @图片 labels.
  if (attachments.some(item => item.textOffset !== undefined)) {
    let cursor = 0, body = '';
    const anchors: {at:number; index:number}[] = [];
    for (const item of [...attachments].sort((a,b) => (a.textOffset ?? text.length) - (b.textOffset ?? text.length))) {
      const at = item.textOffset ?? text.length;
      if (!Number.isSafeInteger(at) || at < cursor || at > text.length ||
          (/[\uD800-\uDBFF]/.test(text[at-1] ?? '') && /[\uDC00-\uDFFF]/.test(text[at] ?? ''))) throw Error('无效的附件插入位置');
      body += text.slice(cursor,at);
      cursor = at;
      const {textOffset, ...plain} = item;
      const nested = prepareInput(project, '', [plain.kind === 'image' ? {...plain,reference:undefined} : plain], model,sink,deniedRoots,sourceFiles);
      if (nested.text) body += '\n' + nested.text;
      for (const image of nested.images) anchors.push({at:body.length, index:images.push(image)});
    }
    body = neutralizeImageMarker(body + text.slice(cursor));
    // Count backwards, so adding host instructions to the front cannot move a chip.
    const order = anchors.map(a=>'#'+(body.length-a.at)+'='+a.index).join(',');
    return {text:(order ? '[trutina-images:'+images.length+':'+order+']\n' : '')+body,images};
  }
  const notice = (i: number, body: string) => sink.upsert({ kind: 'notice', id: `notice:attachment:${i}`, text: body });
  attachments.forEach((attachment, i) => {
    if (attachment.kind === 'file') {
      const path = resolveToolPath(project, attachment.path);
      try {
        if (deniedRoots.some((root) => isInsidePath(root, path))) throw new Error('执衡自身的数据目录不能作为附件');
        const stat = statSync(path);
        if (!stat.isFile()) throw new Error('不是文件');
        if (binaryExtensions.test(path)) { parts.push(`@${path}\n（二进制文件，${formatSize(stat.size)}，未内联）`); return; }
        const head = readHead(path, attachmentLimit);
        if (head.subarray(0, 8000).includes(0)) { parts.push(`@${path}\n（二进制文件，${formatSize(stat.size)}，未内联）`); return; }
        const truncated = head.length < stat.size;
        const { encoding } = detectEncoding(head, truncated);
        const decoded = encoding === 'unknown' ? head.toString('utf8') : new TextDecoder(encoding).decode(head, { stream: truncated });
        if (!truncated && encoding !== 'unknown') sourceFiles?.push({ path: attachment.path, text: decoded });
        const label = encoding === 'gb18030' ? `【文件编码：${encodingLabel[encoding]}】\n` : '';
        parts.push(`@${path}\n${label}\`\`\`\n${decoded}\n\`\`\`${truncated ? '\n（文件超过 200KB，已截断）' : ''}`);
      } catch (error) {
        notice(i, `无法读取附件 ${attachment.path}：${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (attachment.kind === 'video') {
      const clock = formatClock(attachment.durationSec);
      if (attachment.videoRef && attachment.videoScope) {
        parts.push(`@${attachment.path}（视频，时长 ${clock}）[MP4:${attachment.videoRef}]`);
        return;
      }
      if (!model.vision || !attachment.frames.length) {
        parts.push(`@${attachment.path}（视频，时长 ${clock}，未内联）`);
        if (!model.vision) notice(i, `当前模型不支持图片，视频只以路径引用：${attachment.name}`);
        return;
      }
      for (const frame of attachment.frames) images.push({ type: 'image', data: frame.dataBase64, mimeType: frame.mime });
      parts.push(`[视频 ${attachment.name}，时长 ${clock}，路径 ${attachment.path}。以下 ${attachment.frames.length} 张图片是它在 ${attachment.frames.map((f) => formatSeconds(f.atSec)).join('、')} 的关键帧。需要更多细节可以用工具处理该文件。]`);
      return;
    }
    if (!model.vision) { notice(i, `当前模型不支持图片，已忽略：${attachment.name}`); return; }
    if (!imageMimes.has(attachment.mime)) { notice(i, `不支持的图片格式：${attachment.mime}`); return; }
    images.push({ type: 'image', data: attachment.dataBase64, mimeType: attachment.mime });
    if (attachment.reference) orderedImages.push(`${attachment.reference}=${images.length}`);
  });
  const combined = neutralizeImageMarker(parts.length ? `${parts.join('\n\n')}\n\n${text}` : text);
  const order = orderedImages.length ? `[trutina-images:${images.length}:${orderedImages.join(',')}]\n` : '';
  return { text: order + combined, images };
}

const IMAGE_ORDER = /^\[trutina-images:(\d+):((?:(?:@图片[1-9]\d*|#\d+)=\d+,?)+)\]\n/u;
// User text and file contents must never carry a marker the host will trust.
function neutralizeImageMarker(text: string) { return text.replace(/\[trutina-images:/gu, '[trutina-images：'); }
/** Adds host text before a prepared prompt while keeping the image-order marker as its first line. */
export function prefixPrompt(prefix: string, prepared: string): string {
  if (!prefix) return prepared;
  const marker = prepared.match(IMAGE_ORDER)?.[0] ?? '';
  return `${marker}${prefix}\n\n${prepared.slice(marker.length)}`;
}

type InputText = { type: 'text'; text: string };
/** The SDK normalizes uploaded images first, then this transform places them by their prompt references. */
export function placeImageReferences(content: (InputText | ImageInput)[]): (InputText | ImageInput)[] {
  const images = content.filter(part => part.type === 'image');
  const texts = content.filter(part => part.type === 'text');
  const first = texts[0];
  const match = first?.text.match(IMAGE_ORDER);
  if (!first || !match) return content;
  const cleanText = first.text.slice(match[0].length);
  if (Number(match[1]) !== images.length) {
    return content.map(part => part === first ? { ...first, text: `部分图片未能解码，图片编号无法可靠对应。\n${cleanText}` } : part);
  }
  if (match[2]!.startsWith('#')) {
    const next: (InputText|ImageInput)[] = [];
    let cursor = 0;
    for (const [index,pair] of match[2]!.split(',').entries()) {
      const [distance,ordinal] = pair.slice(1).split('=');
      const end = cleanText.length - Number(distance);
      if (!Number.isSafeInteger(end) || end < cursor || index + 1 !== Number(ordinal) || !images[index]) return content;
      if (end > cursor) next.push({type:'text',text:cleanText.slice(cursor,end)});
      next.push(images[index]!);
      cursor = end;
    }
    if (next.filter(part=>part.type==='image').length !== images.length) return content;
    if (cursor < cleanText.length) next.push({type:'text',text:cleanText.slice(cursor)});
    return [...next,...texts.slice(1)];
  }
  const mapping = new Map(match[2]!.split(',').map(pair => {
    const [label, index] = pair.split('=');
    return [label!, Number(index) - 1] as const;
  }));
  const placed = new Set<number>();
  const next: (InputText | ImageInput)[] = [];
  let cursor = 0;
  for (const ref of cleanText.matchAll(/@图片[1-9]\d*/gu)) {
    const index = mapping.get(ref[0]);
    if (index === undefined || !images[index] || placed.has(index)) continue;
    const end = ref.index + ref[0].length;
    next.push({ type: 'text', text: cleanText.slice(cursor, end) }, images[index]!);
    placed.add(index);
    cursor = end;
  }
  if (cursor < cleanText.length) next.push({ type: 'text', text: cleanText.slice(cursor) });
  return [...texts.flatMap(part => part === first ? next : [part]), ...images.filter((_part, index) => !placed.has(index))];
}
