import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/truncate.js';

const structuredLimit = 1024 * 1024;
const edgeBytes = DEFAULT_MAX_BYTES / 2 - 512;
const edgeLines = DEFAULT_MAX_LINES / 2 - 4;
function head(bytes: Buffer) { return new TextDecoder().decode(bytes, {stream: true}); }
function tail(bytes: Buffer) {
  let start = 0;
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
}

/** Keep previews and programmatic results available independently of the spill file. */
export class ShellOutput {
  private first: Buffer[] = [];
  private last: Buffer[] = [];
  private lastSize = 0;
  private size = 0;
  private newlines = 0;
  private openLine = false;
  private decoder = new TextDecoder();
  private decodedBytes = 0;
  private fd?: number;
  private spillPath?: string;
  private attempted = false;
  private prefix: string;
  /** S3: true once the operator skipped the command; the output so far is the whole, final output. */
  skipped = false;
  constructor(prefix: string) { this.prefix = prefix; }
  private get lines() { return this.newlines + Number(this.openLine); }
  get truncated() { return Math.max(this.size, this.decodedBytes) > DEFAULT_MAX_BYTES || this.lines > DEFAULT_MAX_LINES; }

  append(chunk: Buffer) {
    if (!chunk.length) return;
    const previous = this.size;
    this.size += chunk.length;
    this.decodedBytes += Buffer.byteLength(this.decoder.decode(chunk, {stream: true}));
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, i + 1)) this.newlines++;
    this.openLine = chunk.at(-1) !== 10;
    if (this.truncated && !this.attempted) {
      this.attempted = true;
      const path = join(tmpdir(), `pi-${this.prefix}-${randomUUID()}.log`);
      try {
        this.fd = fs.openSync(path, 'wx', 0o600);
        this.spillPath = path;
        for (const prior of this.first) fs.writeFileSync(this.fd, prior);
      } catch { this.discard(); }
    }
    if (this.fd !== undefined) {
      try { fs.writeFileSync(this.fd, chunk); } catch { this.discard(); }
    }
    if (previous < structuredLimit) this.first.push(chunk.subarray(0, structuredLimit - previous));
    this.last.push(chunk);
    this.lastSize += chunk.length;
    if (this.lastSize > structuredLimit) {
      this.last = [Buffer.from(Buffer.concat(this.last).subarray(-structuredLimit / 2))];
      this.lastSize = this.last[0]!.length;
    }
  }
  private discard() {
    try { if (this.fd !== undefined) fs.closeSync(this.fd); } catch { /* already closed */ }
    try { if (this.spillPath) fs.unlinkSync(this.spillPath); } catch { /* never advertise a partial file */ }
    this.fd = undefined;
    this.spillPath = undefined;
  }
  finish() {
    this.decodedBytes += Buffer.byteLength(this.decoder.decode());
    if (this.fd !== undefined) {
      try { fs.closeSync(this.fd); this.fd = undefined; } catch { this.discard(); }
    }
  }
  /** S3: a skipped command's output is complete as it stands, so a spill file would only mislead. */
  markSkipped() {
    this.skipped = true;
    this.discard();
  }
  preview() {
    const first = Buffer.concat(this.first);
    if (!this.truncated) return first.toString('utf8');
    // Invalid input bytes can expand when decoded. Apply the display budget to decoded text too.
    const start = head(Buffer.from(head(first.subarray(0, edgeBytes))).subarray(0, edgeBytes));
    const end = tail(Buffer.from(tail(Buffer.concat(this.last).subarray(-edgeBytes))).subarray(-edgeBytes));
    return `${start.split('\n', edgeLines).join('\n')}\n[... output omitted ...]\n${end.split('\n').slice(-edgeLines).join('\n')}`;
  }
  result() {
    const first = Buffer.concat(this.first);
    const clipped = this.size > structuredLimit;
    const output = clipped ? `${head(first.subarray(0, structuredLimit / 2))}\n[... output omitted ...]\n${tail(Buffer.concat(this.last).subarray(-structuredLimit / 2))}` : first.toString('utf8');
    return {output, clipped, path: this.spillPath, lines: this.lines, bytes: this.size};
  }
}
