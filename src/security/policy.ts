import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path';
import { assertHarnessLocation, isInsidePath, isWindows, pathApi, samePath } from '../platform.ts';

/** Remove common credential patterns before text enters context or persistence. */
export function redact(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[a-zA-Z0-9+._~\/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(/((?:api[_-]?key|password|secret|token|authorization|cookie)["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\r\n])*\2/gi,'$1[REDACTED]')
    .replace(/(--(?:api[_-]?key|password|secret|token)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,'$1[REDACTED]')
    .replace(
      /\b(api[_-]?key|password|secret|token)\b(\s*[:=]\s*)([^\s,;]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\bsk-(?:live|test)-[a-zA-Z0-9_-]+\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, '[REDACTED]')
    .replace(/\bghp_[A-Za-z0-9]{30,}/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(
      /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----(?:[\s\S]*?-----END \1?PRIVATE KEY-----|(?:\r?\n[A-Za-z0-9+/=]+)*)/g,
      '[REDACTED]',
    )
    .replace(/\bxox[baprs]-[A-Za-z0-9-]+/g, '[REDACTED]');
}

/** Detect only unambiguous credential formats so ordinary code naming tokens or passwords stays editable. */
export function looksLikeSecret(text: string): boolean {
  return /\bsk-[A-Za-z0-9_-]{20,}/.test(text)
    || /\bghp_[A-Za-z0-9]{30,}/.test(text)
    || /\bAKIA[0-9A-Z]{16}\b/.test(text)
    || /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)
    || /\bxox[baprs]-[A-Za-z0-9-]+/.test(text);
}

/** Return the canonical absolute path, rejecting escapes, ADS, and symlink hops. */
export function canonicalFile(
  root: string,
  target: string,
  _options: { write?: boolean } = {},
): string {
  const normalizedRoot = normalizeRoot(root);
  const requested = normalizeTarget(normalizedRoot, target);
  const relative = relativePath(normalizedRoot, requested).split(sep).filter(Boolean);

  let current = normalizedRoot;
  for (const segment of relative) {
    const next = join(current, segment);
    assertInsideRoot(normalizedRoot, next);
    let metadata;
    try {
      metadata = lstatSync(next);
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    if (metadata === undefined) continue;
    if (metadata.isSymbolicLink()) {
      throw new Error(`symlink is not allowed inside authorized root: ${next}`);
    }
    if (!metadata.isDirectory() && !metadata.isFile()) {
      throw new Error(`unsupported path type: ${next}`);
    }
    current = next;
  }

  assertInsideRoot(normalizedRoot, requested);
  return requested;
}

/** Atomically write text in the root while binding overwrite permission to sha256. */
export async function writeText(
  root: string,
  target: string,
  text: string,
  expectedHash: string | null,
): Promise<void> {
  const normalizedRoot = normalizeRoot(root);
  const destination = canonicalFile(normalizedRoot, target, { write: true });
  let metadata: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    metadata = await lstat(destination);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const exists = metadata !== undefined;
  const previouslyAbsent = !exists;
  if (exists && expectedHash === null) {
    throw new Error('existing file requires expectedHash before overwrite');
  }
  if (!exists && expectedHash !== null) {
    throw new Error('new file cannot specify expectedHash');
  }
  if (exists && metadata?.isSymbolicLink()) {
    throw new Error(`symlink is not allowed inside authorized root: ${destination}`);
  }
  if (exists && createHash('sha256').update(await readFile(destination)).digest('hex') !== expectedHash) {
    throw new Error(`current sha256 does not match expectedHash: ${destination}`);
  }

  await mkdir(dirname(destination), { recursive: true });
  const temporaryDirectory = await createTemporaryDirectory(normalizedRoot);
  const temporary = join(temporaryDirectory, 'pending.txt');
  try {
    await writeFile(temporary, text, { encoding: 'utf8', mode: 0o644 });
    if (previouslyAbsent && expectedHash === null) {
      try {
        await link(temporary, destination);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw new Error(`destination appeared concurrently: ${destination}`);
        if (!hardLinkUnsupported(code)) throw error;
        // FAT/exFAT volumes have no hard links; an exclusive copy keeps the never-replace guarantee.
        await copyFile(temporary, destination, fsConstants.COPYFILE_EXCL).catch((copyError: NodeJS.ErrnoException) => {
          if (copyError.code === 'EEXIST') throw new Error(`destination appeared concurrently: ${destination}`);
          throw copyError;
        });
      }
    } else {
      const verified = canonicalFile(normalizedRoot, destination, { write: true });
      if (createHash('sha256').update(await readFile(verified)).digest('hex') !== expectedHash) {
        throw new Error(`current sha256 changed before overwrite: ${destination}`);
      }
      await rename(temporary, verified);
    }
  } finally {
    // These names belong to a newly allocated private directory. Avoid recursive cleanup.
    await unlink(temporary).catch((error: unknown) => { if (!isMissingFile(error)) throw error; });
    await rmdir(temporaryDirectory);
  }
}

/** Compute the lowercase hex sha256 used by file and evidence bindings. */
export async function sha256(text: string): Promise<string> {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeRoot(root: string): string {
  const normalized = assertHarnessLocation(root, 'authorized root');
  verifyRootAncestry(normalized);
  return normalized;
}

function verifyRootAncestry(root: string): void {
  const realRoot = realpathSync(root);
  if (!samePath(realRoot, root)) {
    throw new Error(`authorized root is a reparse point: ${root}`);
  }
  let current = pathApi.parse(root).root;
  for (const segment of root.slice(current.length).split(pathApi.sep).filter(Boolean)) {
    const next = join(current, segment);
    const metadata = lstatSync(next);
    if (metadata.isSymbolicLink()) {
      throw new Error(`authorized root ancestor is a symlink: ${next}`);
    }
    current = next;
  }
  assertInsideRoot(root, current);
}

function normalizeTarget(root: string, target: string): string {
  if (target.startsWith('\\\\') || target.startsWith('//')) {
    throw new Error('UNC paths are outside the authorized root');
  }
  if (isWindows && (/:[^\\/]/.test(target) || /::\$data$/i.test(target))) {
    throw new Error('path contains an alternate data stream');
  }

  const absolute = isAbsolute(target) ? target : join(root, target);
  const resolved = resolve(absolute);
  assertInsideRoot(root, resolved);
  return resolved;
}

function assertInsideRoot(root: string, candidate: string): void {
  if (!isInsidePath(root, candidate)) {
    throw new Error(`path is outside the authorized root: ${candidate}`);
  }
}
function isMissingFile(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function createTemporaryDirectory(root: string): Promise<string> {
  return mkdtemp(join(root, '.harness-write-'));
}

/** Error codes for a volume without hard links: exFAT/FAT on Windows reports EISDIR, others ENOTSUP or EPERM. */
export function hardLinkUnsupported(code: string | undefined): boolean {
  return code === 'EISDIR' || code === 'ENOTSUP' || code === 'EPERM' || code === 'ENOSYS' || code === 'EXDEV';
}
