// Fixed, pipe-only video profile. A trusted host must inject its restricted process launcher.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { RestrictedChild as ChildProcessWithoutNullStreams } from './restricted-process.ts';

export interface OrchestralTool { path: string; sha256: string }
export interface OrchestralProcess {
  executable: string; args: string[]; cwd: string; env: Record<string, string>; signal: AbortSignal;
}
export type OrchestralLaunch = (spec: OrchestralProcess) => ChildProcessWithoutNullStreams;
export interface MediaContext {
  cwd: string; tools: { ffmpeg: OrchestralTool; ffprobe: OrchestralTool };
  launch: OrchestralLaunch; signal: AbortSignal;
}
const frameBytes = 160 * 90 * 3;
const fps = 12;
const movInput = ['-protocol_whitelist', 'pipe', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0', '-i', 'pipe:0'];

/** Require regular, non-linked files at pinned absolute paths before a job can spend anything. */
export function verifyTool(tool: OrchestralTool): void {
  try {
    if (!isAbsolute(tool.path) || !/^[ef]:[\\/]/i.test(tool.path) || !/^[\da-f]{64}$/i.test(tool.sha256)
      || realpathSync.native(tool.path).toLowerCase() !== resolve(tool.path).toLowerCase()
      || !lstatSync(tool.path).isFile()) throw Error();
    const fd = openSync(tool.path, 'r');
    try {
      const stat = fstatSync(fd);
      if (stat.nlink !== 1 || !stat.isFile() || !stat.size || stat.size > 256 * 1024 * 1024) throw Error();
      const hash = createHash('sha256'), chunk = Buffer.alloc(1024 * 1024);
      for (let n; (n = readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, n));
      if (hash.digest('hex') !== tool.sha256.toLowerCase()) throw Error();
    } finally { closeSync(fd); }
  } catch { throw Error('untrusted_tool'); }
}

/** Spawn only through the host containment boundary, with no inherited user environment. */
export function launchTool(ctx: MediaContext, tool: OrchestralTool, args: string[], signal: AbortSignal) {
  if (signal.aborted) throw Error('cancelled');
  if (!ctx.launch || !/^e:[\\/]/i.test(ctx.cwd)) throw Error('isolation_required');
  const env: Record<string, string> = { HARNESS_PROTECT_SYSTEM_DRIVE: '1', NODE_DISABLE_COMPILE_CACHE: '1' };
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CACHE_HOME', 'npm_config_cache'])
    env[key] = ctx.cwd;
  return ctx.launch({ executable: tool.path, args, cwd: ctx.cwd, env, signal });
}

/** Discard diagnostics instead of forwarding arbitrary provider metadata or paths. */
async function pipe(ctx: MediaContext, tool: OrchestralTool, args: string[], bytes: Buffer, max: number): Promise<Buffer> {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(6000)]);
  const child = launchTool(ctx, tool, args, signal);
  const chunks: Buffer[] = [];
  let size = 0;
  const stop = () => { child.kill(); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      child.on('error', () => reject(Error('media_process_failed')));
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > max) stop();
        else chunks.push(chunk);
      });
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.once('close', code => {
        if (ctx.signal.aborted) reject(Error('cancelled'));
        else if (signal.aborted || code !== 0 || size > max || !size) reject(Error('media_process_failed'));
        else resolve(Buffer.concat(chunks));
      });
      child.stdin.end(bytes);
      if (signal.aborted) stop();
    });
  } finally { signal.removeEventListener('abort', stop); }
}

/** Verify that this precise FFmpeg installation has the required H.264 encoder and probe. */
export async function checkMedia(ctx: MediaContext): Promise<void> {
  if (!ctx.launch) throw Error('isolation_required');
  verifyTool(ctx.tools.ffmpeg);
  verifyTool(ctx.tools.ffprobe);
  try {
    const list = await pipe(ctx, ctx.tools.ffmpeg, ['-hide_banner', '-encoders'], Buffer.alloc(0), 256 * 1024);
    if (!/^\s*V\S*\s+libx264\s/m.test(list.toString())) throw Error();
    const probe = await pipe(ctx, ctx.tools.ffprobe, ['-version'], Buffer.alloc(0), 32768);
    if (!probe.toString().startsWith('ffprobe version ')) throw Error();
    // ffprobe can list the same encoders. Exercise the exact write/read profile before paying.
    const sample = await encodeVideo(ctx, Buffer.alloc(frameBytes * fps), 1);
    await decodeVideo(ctx, sample, 1);
  } catch { throw Error(ctx.signal.aborted ? 'cancelled' : 'missing_encoder'); }
}

/** Encode bounded RGB frames; user input never contributes a path, filter, protocol or switch. */
export async function encodeVideo(ctx: MediaContext, pixels: Buffer, seconds: number): Promise<Buffer> {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 24 || pixels.length !== seconds * fps * frameBytes)
    throw Error('invalid_media');
  return pipe(ctx, ctx.tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror',
    '-protocol_whitelist', 'pipe', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', '160x90',
    '-framerate', '12', '-i', 'pipe:0', '-map', '0:v:0', '-map_metadata', '-1', '-an', '-sn', '-dn',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-bf', '0', '-g', '12', '-pix_fmt', 'yuv420p',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'], pixels, 8_388_608);
}

/** Validate the only supported track, timing, geometry and decoded byte count before accepting an asset. */
export async function decodeVideo(ctx: MediaContext, bytes: Buffer, seconds: number): Promise<Buffer> {
  try {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 24 || bytes.length > 8_388_608
      || bytes.toString('ascii', 4, 8) !== 'ftyp') throw Error();
    const report = await pipe(ctx, ctx.tools.ffprobe, ['-v', 'error', '-max_alloc', '16777216',
      '-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate,duration', '-of', 'json', ...movInput], bytes, 32_768);
    const { streams } = JSON.parse(report.toString('utf8'));
    const track = streams[0];
    if (streams.length !== 1 || track.codec_type !== 'video' || track.codec_name !== 'h264'
      || track.width !== 160 || track.height !== 90 || track.avg_frame_rate !== '12/1'
      || (track.duration !== undefined && Math.abs(Number(track.duration) - seconds) > 0.001)) throw Error();
    const expected = seconds * fps * frameBytes;
    const data = await pipe(ctx, ctx.tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror',
      '-max_alloc', '16777216', '-threads', '1', '-c:v', 'h264', ...movInput, '-map', '0:v:0', '-an', '-sn',
      '-dn', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], bytes, expected);
    if (data.length !== expected) throw Error();
    return data;
  } catch { throw Error(ctx.signal.aborted ? 'cancelled' : 'invalid_media'); }
}
