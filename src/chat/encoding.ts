/** Detect text encodings before tools decode or overwrite existing files. */
import { isAscii } from 'node:buffer';
import { closeSync, createReadStream, openSync, readSync } from 'node:fs';

export type EncodingVerdict = { encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'unknown'; utf8: boolean };
const chunkSize = 256 * 1024;
const encodings = ['utf-8', 'gb18030', 'utf-16le', 'utf-16be'] as const;

class EncodingScan {
  private prefix = Buffer.alloc(3);
  private length = 0;
  private zeros = [0, 0];
  private decoders = new Map<(typeof encodings)[number], TextDecoder>();
  private startedDecoding = false;

  add(chunk: Buffer) {
    if (this.length < 3) chunk.copy(this.prefix, this.length, 0, 3 - this.length);
    const firstZero = chunk.indexOf(0);
    if (firstZero !== -1) {
      for (let i = firstZero; i < chunk.length; i++) {
        if (chunk[i] === 0) this.zeros[(this.length + i) % 2]++;
      }
    }
    this.length += chunk.length;
    // Even-length ASCII prefixes end at a character boundary in all four encodings.
    if (!this.startedDecoding && chunk.length % 2 === 0 && isAscii(chunk)) return;
    if (!this.startedDecoding) {
      for (const name of encodings) {
        try { this.decoders.set(name, new TextDecoder(name, { fatal: true })); }
        catch (error) {
          // Reduced ICU installations can omit GB18030. UTF-8 validation is independent.
          if (name !== 'gb18030' || (error as NodeJS.ErrnoException).code !== 'ERR_ENCODING_NOT_SUPPORTED') throw error;
        }
      }
      this.startedDecoding = true;
    }
    this.decode(chunk, true);
  }

  private decode(chunk: Buffer | undefined, stream: boolean) {
    for (const [name, decoder] of this.decoders) {
      try { decoder.decode(chunk, { stream }); }
      catch { this.decoders.delete(name); }
    }
  }

  finish(truncated: boolean): EncodingVerdict {
    if (!truncated) this.decode(undefined, false);
    const [a, b, c] = this.prefix;
    const [even, odd] = this.zeros;
    let encoding: EncodingVerdict['encoding'] = 'unknown';
    if (a === 0xff && b === 0xfe) encoding = 'utf-16le';
    else if (a === 0xfe && b === 0xff) encoding = 'utf-16be';
    else if (a === 0xef && b === 0xbb && c === 0xbf) encoding = 'utf-8';
    else if (even || odd) {
      // BOM-less UTF-16 text often has zero high bytes. Binary padding on both lanes is ambiguous.
      if (even * 4 > this.length && even > odd * 4) encoding = 'utf-16be';
      if (odd * 4 > this.length && odd > even * 4) encoding = 'utf-16le';
    } else if (!this.startedDecoding || this.decoders.has('utf-8')) encoding = 'utf-8';
    else if (this.decoders.has('gb18030')) encoding = 'gb18030';
    if (encoding !== 'unknown' && this.startedDecoding && !this.decoders.has(encoding)) encoding = 'unknown';
    return { encoding, utf8: encoding === 'utf-8' };
  }
}

export function detectEncoding(buffer: Buffer, truncated = false): EncodingVerdict {
  const scan = new EncodingScan();
  for (let i = 0; i < buffer.length; i += chunkSize) scan.add(buffer.subarray(i, i + chunkSize));
  return scan.finish(truncated);
}

/** Synchronous compatibility entry point. Scans to EOF; null indicates a read failure. */
export function fileEncoding(path: string): EncodingVerdict | null {
  try {
    const buffer = Buffer.allocUnsafe(chunkSize);
    const scan = new EncodingScan();
    const fd = openSync(path, 'r');
    try {
      let n: number;
      while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) scan.add(buffer.subarray(0, n));
    } finally { closeSync(fd); }
    return scan.finish(false);
  } catch { return null; }
}

/** Full-file validation with asynchronous disk reads and bounded buffering. */
export async function fileEncodingAsync(path: string, signal?: AbortSignal): Promise<EncodingVerdict | null> {
  const scan = new EncodingScan();
  try {
    for await (const chunk of createReadStream(path, { highWaterMark: chunkSize, signal })) scan.add(chunk);
    return scan.finish(false);
  } catch { return null; }
}

export const encodingLabel: Record<EncodingVerdict['encoding'], string> = {
  'utf-8': 'UTF-8', 'utf-16le': 'UTF-16 LE', 'utf-16be': 'UTF-16 BE', gb18030: 'GBK/GB18030', unknown: '未知（非 UTF-8）',
};
