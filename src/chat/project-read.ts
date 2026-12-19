import { constants, createReadStream as fsCreateReadStream } from 'node:fs';
import { access, open, readFile, stat } from 'node:fs/promises';
import { createReadToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/read.js';
import { resolveReadPathAsync } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js';
import { detectSupportedImageMimeTypeFromFile } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/mime.js';
import { encodingLabel, fileEncodingAsync } from './encoding.ts';
import { limits } from './limits.ts';

/**
 * C6: a whole-file read (no `limit`) above this size is intercepted before pi's own 50 KB output cap, so a
 * 25–50 KB file is not silently dumped into context. A paged read (offset + limit) is never intercepted.
 */
export const READ_WHOLE_LIMIT = limits.readWholeBytes;

function formatKb(bytes: number): string { return `${Math.round(bytes / 1024)} KB`; }

/** The interception result: size, the limit, and the two ways to read the file anyway. */
export function wholeReadRefusal(path: string, bytes: number, lineCount: number): string {
  const pages = Math.max(1, Math.ceil(lineCount / 400));
  return [`【整读已拦截】${path} 是 ${formatKb(bytes)}，超过单次整读上限 ${formatKb(READ_WHOLE_LIMIT)}；文件内容未载入。`,
    '要读它请分段：read 时传 offset（起始行，从 1 起）和 limit（行数），每页建议不超过 400 行；'
    + `这个文件约 ${lineCount} 行、分 ${pages} 页可读完。`,
    '只需要开头几行就 offset=1 limit=50；要找特定内容先用 grep 定位行号再读那一段。'].join('\n');
}

/** Abort the underlying stream as well as the tool call. */
export async function checkedFileEncoding(path: string, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('Operation aborted');
  const encoding = await fileEncodingAsync(path, signal);
  if (signal?.aborted) throw new Error('Operation aborted');
  if (!encoding) throw new Error(`无法检查文件 ${path} 的编码：读取失败。`);
  return encoding;
}

/** Decode legacy text before pi selects and truncates lines, keeping its line numbers intact. */
export function projectReadTool(cwd: string, authorizedPath?: (id: string) => string | undefined,
  observed?: (id: string, path: string, text: string) => Promise<void>) {
  const base = createReadToolDefinition(cwd);
  const execute: typeof base.execute = async (id, input, signal, update, ctx) => {
    const checkAbort = () => { if (signal?.aborted) throw new Error('Operation aborted'); };
    checkAbort();
    const path = authorizedPath ? authorizedPath(id) : await resolveReadPathAsync(input.path, cwd);
    if (!path) throw new Error('缺少读取目标的授权');
    checkAbort();
    // C6: intercept a whole read above the limit. `limit` is what makes a read paged; `offset` alone is still
    // "everything from here", so it does not exempt the call. Images are not text and are left alone.
    if (input.limit === undefined && !/\.(png|jpe?g|gif|webp|bmp)$/i.test(path)) {
      const info = await stat(path).catch(() => null);
      checkAbort();
      if (info?.isFile() && info.size > READ_WHOLE_LIMIT) {
        const lineCount = await new Promise<number>((resolve) => {
          let stream;
          try { stream = fsCreateReadStream(path, { encoding: 'utf8' }); } catch { resolve(0); return; }
          let lines = 0;
          stream.on('data', (chunk: string) => { lines += chunk.split('\n').length - 1; });
          stream.on('end', () => resolve(lines + 1));
          stream.on('error', () => resolve(0));
        });
        checkAbort();
        const text = wholeReadRefusal(path, info.size, lineCount);
        const refused: Awaited<ReturnType<typeof base.execute>> = {
          content: [{ type: 'text', text }],
          details: { truncation: { content: '', truncated: true, truncatedBy: 'bytes', totalLines: lineCount, totalBytes: info.size, outputLines: 0, outputBytes: 0,
            lastLinePartial: false, firstLineExceedsLimit: false, maxLines: 0, maxBytes: READ_WHOLE_LIMIT } },
          structuredContent: text,
        };
        return refused;
      }
    }
    let encoding: 'gb18030' | 'utf-16le' | 'utf-16be' | undefined;
    // The SDK also resolves names internally. Bind every filesystem operation to the selected path.
    const tool = createReadToolDefinition(cwd, { operations: {
      access: () => access(path, constants.R_OK),
      async detectImageMimeType() {
        const mime = await detectSupportedImageMimeTypeFromFile(path);
        checkAbort();
        if (!mime) {
          const info = await stat(path);
          checkAbort();
          const detected = info.isFile() ? (await checkedFileEncoding(path, signal)).encoding : undefined;
          if (detected && detected !== 'utf-8' && detected !== 'unknown') encoding = detected;
        }
        return mime;
      },
      async readFile() {
        const bytes = await readFile(path, { signal });
        return encoding ? Buffer.from(new TextDecoder(encoding, { fatal: true }).decode(bytes)) : bytes;
      },
      async *createReadStream() {
        checkAbort();
        const handle = await open(path, 'r');
        try {
          const info = await handle.stat();
          checkAbort();
          const end = info.isFile() && info.size > 0 ? info.size - 1 : undefined;
          const decoder = encoding && new TextDecoder(encoding, { fatal: true });
          for await (const chunk of handle.createReadStream({ end, autoClose: false })) {
            checkAbort();
            yield decoder ? Buffer.from(decoder.decode(chunk, { stream: true })) : chunk;
          }
          if (decoder) yield Buffer.from(decoder.decode());
        } finally { await handle.close(); }
      },
    } });
    const result = await tool.execute(id, { ...input, path }, signal, update, ctx);
    const part = result.content[0];
    if (observed && !signal?.aborted && input.offset === undefined && input.limit === undefined &&
        !result.details?.truncation && result.content.length === 1 && part?.type === 'text') await observed(id, path, part.text);
    if (!encoding) return result;
    const text = `【文件编码：${encodingLabel[encoding]}】\n` + (result.content.find(part => part.type === 'text')?.text ?? '');
    return { ...result, content: [{ type: 'text', text }], structuredContent: text };
  };
  return { ...base, execute };
}
