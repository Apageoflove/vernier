// Read bounded authorized files through the pinned local rtk executable.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { canonicalFile, redact } from '../security/policy.ts';
import { minimalChildEnv } from '../chat/child-env.ts';
import { assertHarnessLocation, findRtk, isWindows, pathApi, rtkPinnedHash, samePath } from '../platform.ts';

export interface RtkReadResult {
  text: string;
  originalBytes: number;
  renderedBytes: number;
}

const maximumFileBytes = 2_097_152;
const maximumOutputBytes = 512_000;
const processTimeoutMs = 5_000;

/** Run the fixed read-only command and return redacted, bounded rtk output. */
export async function rtkRead(runtime: string, scopedFile: string): Promise<RtkReadResult> {
  const runtimeDirectory = await validateDirectory(runtime);
  const file = await validateRegularFile(scopedFile);
  const source = await readSourceFile(file);

  const output = await runRtk(runtimeDirectory, file);
  return {
    text: output,
    originalBytes: source.length,
    renderedBytes: Buffer.byteLength(output, 'utf8'),
  };
}

/** Execute only the fixed read command with an environment scoped to the runtime. */
async function runRtk(runtimeDirectory: string, file: string): Promise<string> {
  const executable = await verifyExecutable();
  const rtkDirectory = await scopedDirectory(runtimeDirectory, 'rtk');
  const cacheDirectory = await scopedDirectory(runtimeDirectory, 'rtk/cache');
  const configDirectory = await scopedDirectory(runtimeDirectory, 'rtk/config');
  const stateDirectory = await scopedDirectory(runtimeDirectory, 'rtk/state');
  const dataDirectory = await scopedDirectory(runtimeDirectory, 'rtk/data');
  const roamingDirectory = await scopedDirectory(runtimeDirectory, 'home/roaming');
  const localDirectory = await scopedDirectory(runtimeDirectory, 'home/local');

  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, [
      'read',
      '-l',
      'aggressive',
      '-m',
      '4000',
      '--',
      file,
    ], {
      cwd: rtkDirectory,
      env: minimalChildEnv({
        HOME: runtimeDirectory,
        USERPROFILE: runtimeDirectory,
        APPDATA: roamingDirectory,
        LOCALAPPDATA: localDirectory,
        XDG_CACHE_HOME: cacheDirectory,
        XDG_CONFIG_HOME: configDirectory,
        XDG_STATE_HOME: stateDirectory,
        XDG_DATA_HOME: dataDirectory,
        RTK_RECALL: '0',
        RTK_TEE: '0',
        RTK_TELEMETRY_DISABLED: '1',
      }),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let stopped = false;
    const timer = setTimeout(() => {
      stopped = true;
      child.kill();
    }, processTimeoutMs);
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maximumOutputBytes) {
        stopped = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on('data', collect(stdoutChunks));
    child.stderr.on('data', collect(stderrChunks));

    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      if (stopped) {
        reject(new Error(`rtk process exceeded its output or time limit`));
        return;
      }
      if (exitCode !== 0) {
        reject(new Error(`rtk read failed with exit code ${exitCode}: ${failureText(stderrChunks)}`));
        return;
      }
      resolvePromise(redact(Buffer.concat(stdoutChunks).toString('utf8')));
    });
  });
}

/** Read the source first so its exact byte count survives rtk filtering. */
async function readSourceFile(file: string): Promise<Buffer> {
  const bytes = await readFile(file);
  if (bytes.length > maximumFileBytes) {
    throw new Error(`file exceeds the maximum size of ${maximumFileBytes} bytes`);
  }
  return bytes;
}

/** Locate rtk and verify its HARNESS_RTK_SHA256 hash before every invocation; no path is exempt. */
async function verifyExecutable(): Promise<string> {
  const executable = findRtk();
  if (!executable) throw new Error('未找到 rtk（设置 HARNESS_RTK 或加入 PATH，并提供 HARNESS_RTK_SHA256）');
  // findRtk already requires a pin; re-reading it keeps this module from trusting an unpinned candidate.
  const expected = rtkPinnedHash();
  if (!expected) throw new Error('未找到 rtk（设置 HARNESS_RTK 或加入 PATH，并提供 HARNESS_RTK_SHA256）');
  // Every candidate, explicit or from PATH, may live in system directories and behind package-manager symlinks.
  const real = await realpath(executable);
  if (!(await lstat(real)).isFile()) throw new Error('rtk executable must be a regular file');
  const actual = createHash('sha256').update(await readFile(real)).digest('hex');
  if (actual !== expected) throw new Error('rtk executable sha256 does not match HARNESS_RTK_SHA256');
  return real;
}

/** Validate an existing regular file with no reparse point in its path. */
async function validateRegularFile(path: string): Promise<string> {
  const normalized = await validatePath(path, 'file');
  const metadata = await lstat(normalized);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('file must be a regular file');
  if (metadata.size > maximumFileBytes) {
    throw new Error(`file exceeds the maximum size of ${maximumFileBytes} bytes`);
  }
  return normalized;
}

/** Validate an existing directory with no reparse point in its path. */
async function validateDirectory(path: string): Promise<string> {
  const normalized = await validatePath(path, 'runtime');
  const metadata = await lstat(normalized);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error('runtime must be a regular directory');
  }
  return normalized;
}

/** Resolve an absolute local path outside the protected roots while rejecting symlinks, junctions, ADS, and escapes. */
async function validatePath(path: string, label: string): Promise<string> {
  if (typeof path !== 'string' || path.length === 0) throw new Error(`${label} must be a non-empty string`);
  if (path.startsWith('\\\\') || path.startsWith('//')) throw new Error(`${label} must be a local path, not a UNC path`);
  if (isWindows && (/:[^\\/]/.test(path) || /::\$data$/i.test(path))) {
    throw new Error(`${label} contains an alternate data stream`);
  }
  const normalized = assertHarnessLocation(resolve(assertHarnessLocation(path, label)), label);
  const resolved = await resolveWithoutReparse(normalized);
  if (!samePath(resolved, normalized)) {
    throw new Error(`${label} resolves through a reparse point`);
  }
  return normalized;
}

/** Create one runtime-scoped environment directory and verify it after creation. */
async function scopedDirectory(runtime: string, relativePath: string): Promise<string> {
  const planned = canonicalFile(runtime, relativePath, { write: true });
  await mkdir(planned, { recursive: true });
  return canonicalFile(runtime, planned, { write: true });
}

/** Resolve each path component before reading so a reparse point cannot be followed. */
async function resolveWithoutReparse(target: string): Promise<string> {
  const components: string[] = [];
  for (let current = target; basename(current).length > 0; current = dirname(current)) {
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) throw new Error(`path component is a symlink: ${current}`);
    components.push(basename(current));
    if (current === dirname(current)) break;
  }
  return pathApi.parse(target).root + components.reverse().join(sep);
}

/** Turn bounded stderr bytes into a safe diagnostic message. */
function failureText(chunks: Buffer[]): string {
  return redact(Buffer.concat(chunks).toString('utf8')).slice(0, 2000);
}
