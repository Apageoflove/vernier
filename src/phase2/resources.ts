/** Read explicitly approved local skill documents as bounded evidence. */
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { assertHarnessLocation, isInsidePath, pathApi, samePath } from '../platform.ts';

export type SkillApproval =
  | { manifest: string }
  | { names: readonly string[] };

export interface SkillResource {
  kind: 'skill';
  name: string;
  path: string;
  sha256: string;
  text: string;
}

export interface SkillResourceOptions {
  maxBytes?: number;
}

const defaultMaxBytes = 1_048_576;

/** Load one human-approved SKILL.md without installing or executing the skill. */
export async function loadSkillResource(
  root: string,
  approval: SkillApproval,
  name: string,
  options: SkillResourceOptions = {},
): Promise<SkillResource> {
  const approvedNames = await approvedSkillNames(root, approval);
  const skillName = assertSkillName(name, approvedNames);
  const maxBytes = assertMaxBytes(options.maxBytes);
  const absoluteRoot = await validateRoot(root);
  const relativePath = `${skillName}/SKILL.md`;
  const target = join(absoluteRoot, ...relativePath.split('/'));

  const bytes = await readRegularFile(target, relativePath, maxBytes);
  const text = decodeUtf8(bytes, relativePath);

  return {
    kind: 'skill',
    name: skillName,
    path: relativePath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    text,
  };
}

/** Resolve the fixed host allowlist or a JSON manifest of approved names. */
async function approvedSkillNames(root: string, approval: SkillApproval): Promise<readonly string[]> {
  if ('names' in approval) {
    if (!Array.isArray(approval.names)) throw new Error('approved names must be an array');
    return approval.names.map((name) => assertSkillName(name, null));
  }

  const manifestName = approval.manifest;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/.test(manifestName)) throw new Error('manifest must be a simple JSON filename');
  const absoluteRoot = await validateRoot(root);
  const manifestPath = join(absoluteRoot, manifestName);
  const bytes = await readRegularFile(manifestPath, manifestName, 65_536);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('manifest must contain valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('manifest must be an object');
  if (!Object.hasOwn(parsed as object, 'names') || !Array.isArray((parsed as { names?: unknown }).names)) {
    throw new Error('manifest names must be an array');
  }
  const names = (parsed as { names: unknown[] }).names;
  return names.filter((name): name is string => typeof name === 'string').map((name) => assertSkillName(name, null));
}

/** Resolve each path component before reading so a reparse point cannot be followed. */
async function readRegularFile(target: string, relativePath: string, maxBytes: number): Promise<Buffer> {
  const metadata = await lstat(target).catch(() => undefined);
  if (!metadata?.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${relativePath} must be a regular file`);
  }
  if (metadata.size > maxBytes) throw new Error(`${relativePath} exceeds the maximum size of ${maxBytes} bytes`);
  const realTarget = await resolveWithoutReparse(target);
  if (!samePath(realTarget, target)) {
    throw new Error(`${relativePath} resolves through a reparse point`);
  }
  const bytes = await readFile(target);
  if (bytes.length > maxBytes) throw new Error(`${relativePath} exceeds the maximum size of ${maxBytes} bytes`);
  return bytes;
}

function decodeUtf8(bytes: Buffer, relativePath: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${relativePath} is not valid UTF-8`);
  }
}

async function resolveWithoutReparse(target: string): Promise<string> {
  const separator = sep;
  const components: string[] = [];
  for (let current = target; basename(current).length > 0; current = dirname(current)) {
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) throw new Error(`path component is a symlink: ${current}`);
    components.push(basename(current));
    if (current === dirname(current)) break;
  }
  return pathApi.parse(target).root + components.reverse().join(separator);
}

/** Validate a path-safe skill name and enforce explicit host approval. */
function assertSkillName(value: string, approvedNames: readonly string[] | null): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value)) {
    throw new Error('skill name must be a path-safe identifier');
  }
  if (approvedNames !== null && !approvedNames.includes(value)) {
    throw new Error(`skill is not in the approved name allowlist: ${value}`);
  }
  return value;
}

/** Validate a root outside the protected roots and reject symbolic links, junctions, and path escapes. */
async function validateRoot(root: string): Promise<string> {
  const normalized = resolve(assertHarnessLocation(root, 'authorized root'));
  const resolved = await resolveWithoutReparse(normalized);
  if (!samePath(resolved, normalized)) {
    throw new Error('authorized root is a reparse point');
  }
  return normalized;
}

function assertMaxBytes(value: number | undefined): number {
  if (value === undefined) return defaultMaxBytes;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > defaultMaxBytes) {
    throw new Error(`maxBytes must be an integer between 1 and ${defaultMaxBytes}`);
  }
  return value;
}

function insideRoot(root: string, candidate: string): boolean {
  return isInsidePath(root, candidate);
}
