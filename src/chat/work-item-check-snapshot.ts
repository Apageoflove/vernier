/** Sample bounded, host-resolved workspace state for work item verification evidence. */
import { createHash } from 'node:crypto';
import fs, { type BigIntStats } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

type SnapshotLimits = { maxEntries: number; maxBytes: number; maxDepth: number };
const ceilings: Readonly<SnapshotLimits> = { maxEntries: 20_000, maxBytes: 128 * 1024 * 1024, maxDepth: 32 };

export type WorkItemCheckSnapshotInput = Readonly<{
  projectRoot: string;
  runtimeRoot: string;
  protectionFiles: readonly string[];
  outputDirectories: readonly string[];
  environment: Readonly<{
    platform: string;
    arch: string;
    nodeVersion: string;
    toolchainDigest?: string;
  }>;
  limits?: Readonly<Partial<SnapshotLimits>>;
}>;

type Observation = { path: string; name: string; stat: BigIntStats };
type FileRecord = readonly ['file', string, string];
type SourceRecord = FileRecord | readonly ['directory', string];

/** Compare portable relative paths by UTF-8 bytes, independently of system locale. */
function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** Frame records unambiguously and version each digest domain independently. */
function digest(domain: 'source' | 'protection' | 'environment', records: Iterable<unknown>): string {
  const hash = createHash('sha256').update(`work-item-check-${domain}-v1\n`);
  for (const record of records) hash.update(JSON.stringify(record)).update('\n');
  return hash.digest('hex');
}

/** Accept only explicit non-secret host facts, in a fixed order. */
function environmentDigest({ platform, arch, nodeVersion, toolchainDigest }: WorkItemCheckSnapshotInput['environment']): string {
  if (typeof platform !== 'string' || !/^[a-z][a-z0-9]{0,31}$/.test(platform) ||
      typeof arch !== 'string' || !/^[a-z][a-z0-9]{0,31}$/.test(arch) ||
      typeof nodeVersion !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(nodeVersion) ||
      (toolchainDigest !== undefined && (typeof toolchainDigest !== 'string' || !/^[a-f0-9]{64}$/.test(toolchainDigest)))) {
    throw new Error('Invalid snapshot environment facts');
  }
  return digest('environment', [['platform', platform], ['arch', arch], ['nodeVersion', nodeVersion],
    ['toolchainDigest', toolchainDigest ?? null]]);
}

/** Reject ambiguous platform aliases and names that cannot round-trip through UTF-8. */
function validateSegment(name: string): void {
  if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\u0000-\u001f\ufffd]|[ .]$/u.test(name) ||
      (process.platform === 'win32' && /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(name))) {
    throw new Error('Invalid snapshot relative path');
  }
}

/** Accept only exact slash-separated project-relative policy paths. */
function checkedPaths(paths: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const path of paths) {
    if (typeof path !== 'string') throw new Error('Invalid snapshot relative path');
    for (const segment of path.split('/')) validateSegment(segment);
    result.add(path);
  }
  return result;
}

/** Normalize a host-provided absolute path without deriving it from a caller's working directory. */
function absolute(path: string): string {
  // On Windows either leading slash can be relative to the current drive.
  if (!isAbsolute(path) || (process.platform === 'win32' && parse(path).root.length === 1)) {
    throw new Error('Expected an absolute snapshot root');
  }
  return resolve(path);
}

/** Test whether a canonical path is at or below the root. */
function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Validate the entry without opening its contents, and reject unsupported file identities. */
function inspect(path: string, name: string): Observation {
  const stat = fs.lstatSync(path, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error(`Snapshot link or junction: ${name}`);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error(`Unsupported snapshot path: ${name}`);
  if (stat.isFile() && stat.nlink !== 1n) throw new Error(`Snapshot hard-linked file: ${name}`);
  if (relative(path, fs.realpathSync.native(path)) !== '') throw new Error(`Snapshot path redirected by a link: ${name}`);
  return { path, name, stat };
}

/** Compare identity and mutation indicators without relying on last-access time. */
function assertUnchanged({ name, stat }: Observation, current: BigIntStats): void {
  if (stat.dev !== current.dev || stat.ino !== current.ino || stat.mode !== current.mode || stat.nlink !== current.nlink ||
      stat.size !== current.size || stat.mtimeNs !== current.mtimeNs || stat.ctimeNs !== current.ctimeNs) {
    throw new Error(`Snapshot path changed while sampling: ${name}`);
  }
}

/** Hash the bytes from the verified file descriptor, reading exactly the observed size. */
function hashFile(entry: Observation, buffer: Buffer, destination?: string): FileRecord {
  const hash = createHash('sha256');
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(entry.path, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  let copy: number | undefined;
  try {
    assertUnchanged(entry, fs.fstatSync(fd, { bigint: true }));
    assertUnchanged(entry, inspect(entry.path, entry.name).stat);
    if (destination) copy = fs.openSync(destination, 'wx', 0o600);
    let remaining = Number(entry.stat.size);
    while (remaining > 0) {
      const count = fs.readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      if (count === 0) throw new Error(`Unexpected EOF while reading snapshot path: ${entry.name}`);
      hash.update(buffer.subarray(0, count));
      if (copy !== undefined) {
        let written = 0;
        while (written < count) {
          const n = fs.writeSync(copy, buffer, written, count - written);
          if (n <= 0) throw new Error(`Could not copy snapshot path: ${entry.name}`);
          written += n;
        }
      }
      remaining -= count;
    }
    assertUnchanged(entry, fs.fstatSync(fd, { bigint: true }));
  } finally {
    try { fs.closeSync(fd); } finally { if (copy !== undefined) fs.closeSync(copy); }
  }
  return ['file', entry.name, hash.digest('hex')];
}

/**
 * Sample an already-authorized local project. The host must keep the paths and inputs trusted,
 * supply the physical project and external runtime roots, and exclude concurrent untrusted writers.
 * Path checks and descriptor metadata reject observed drift. This synchronous walk is not atomic:
 * mutation restored between observations, writes after verification, and changes between calls can escape it.
 */
function capture(input: WorkItemCheckSnapshotInput, imageRoot?: string) {
  const projectRoot = absolute(input.projectRoot);
  const runtimeRoot = absolute(input.runtimeRoot);
  if (contains(projectRoot, runtimeRoot) || contains(runtimeRoot, projectRoot)) {
    throw new Error('Snapshot runtime must be external to the project');
  }
  const environment = environmentDigest(input.environment);
  const protectionFiles = checkedPaths(input.protectionFiles);
  const outputs = checkedPaths(input.outputDirectories);
  const limits = { ...ceilings, ...input.limits };
  for (const key of ['maxEntries', 'maxBytes', 'maxDepth'] as const) {
    const limit = limits[key];
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > ceilings[key]) throw new Error(`Invalid snapshot budget: ${key}`);
  }

  const root = inspect(projectRoot, '.');
  if (!root.stat.isDirectory()) throw new Error('Snapshot project root must be a directory');
  const observed = [root];
  const source: SourceRecord[] = [];
  const protection: FileRecord[] = [];
  const buffer = Buffer.alloc(64 * 1024);
  let bytes = 0n;
  let entries = 0;

  /** Stream one directory at a time so even a single huge directory is subject to the entry budget. */
  function walk(directory: Observation, depth: number): void {
    assertUnchanged(directory, inspect(directory.path, directory.name).stat);
    const listing = fs.opendirSync(directory.path);
    try {
      assertUnchanged(directory, inspect(directory.path, directory.name).stat);
      for (let child = listing.readSync(); child !== null; child = listing.readSync()) {
        if (++entries > limits.maxEntries) throw new Error('Snapshot entries budget exceeded');
        if (depth > limits.maxDepth) throw new Error('Snapshot depth budget exceeded');
        validateSegment(child.name);
        const name = directory === root ? child.name : `${directory.name}/${child.name}`;
        const entry = inspect(join(directory.path, child.name), name);
        if (entry.stat.dev !== root.stat.dev) throw new Error(`Snapshot path crosses a filesystem: ${name}`);

        // Worktree .git pointer files and directories are metadata. Planned outputs must be real directories.
        const gitName = process.platform === 'win32' ? child.name.toLowerCase() : child.name;
        if (gitName === '.git') continue;
        if (outputs.has(name)) {
          if (!entry.stat.isDirectory()) throw new Error(`Snapshot output must be a directory: ${name}`);
          continue;
        }
        observed.push(entry);
        if (entry.stat.isDirectory()) {
          source.push(['directory', name]);
          if (imageRoot) fs.mkdirSync(join(imageRoot, name));
          walk(entry, depth + 1);
          continue;
        }
        // Charge protection and source reads to the same budget before opening the file.
        bytes += entry.stat.size;
        if (bytes > BigInt(limits.maxBytes)) throw new Error('Snapshot bytes budget exceeded');
        const record = hashFile(entry, buffer, imageRoot ? join(imageRoot, name) : undefined);
        if (protectionFiles.has(name)) protection.push(record);
        else source.push(record);
      }
    } finally {
      listing.closeSync();
    }
  }

  walk(root, 1);
  if (protection.length !== protectionFiles.size) throw new Error('Snapshot protection file is missing, excluded, or not a file');
  source.sort((a, b) => comparePaths(a[1], b[1]));
  protection.sort((a, b) => comparePaths(a[1], b[1]));
  const snapshot = {
    sourceDigest: digest('source', [['outputDirectories', [...outputs].sort(comparePaths)], ...source]),
    protectionDigest: digest('protection', protection),
    environmentDigest: environment,
  };
  // Revisit entries just before return, checking each directory after its descendants.
  for (const entry of observed.reverse()) assertUnchanged(entry, inspect(entry.path, entry.name).stat);
  return snapshot;
}

/** Sample the current project without creating an image. */
export function captureWorkItemCheckSnapshot(input: WorkItemCheckSnapshotInput) {
  return capture(input);
}

/** Create a disposable check image whose bytes and reported fingerprint come from the same reads. */
export function captureWorkItemCheckImage(input: WorkItemCheckSnapshotInput) {
  const workspace = absolute(input.projectRoot);
  const runtime = absolute(input.runtimeRoot);
  if (contains(workspace, runtime) || contains(runtime, workspace)) {
    throw new Error('Snapshot runtime must be external to the project');
  }
  const systemDrive = (process.env.SystemDrive || 'C:').toLowerCase() + sep;
  if (process.platform === 'win32' && parse(runtime).root.toLowerCase() === systemDrive) {
    throw new Error('Snapshot image requires a runtime outside the system drive');
  }
  if (!inspect(runtime, '.').stat.isDirectory()) throw new Error('Snapshot runtime is not a directory');
  const root = fs.mkdtempSync(join(runtime, 'work-item-check-image-'));
  /** Remove only this invocation's direct child directory while its physical identity is intact. */
  function dispose() {
    if (!fs.existsSync(root)) return;
    if (!contains(runtime, root) || !inspect(root, '.').stat.isDirectory()) {
      throw new Error('Snapshot image location changed');
    }
    fs.rmSync(root, { recursive: true, maxRetries: 3 });
  }
  try {
    return { root, snapshot: capture(input, root), dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
