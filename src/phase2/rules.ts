// Build compact host guidance and synchronize one managed Markdown block.
import { createHash } from 'node:crypto';
import { constants as fsConstants, copyFileSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { hardLinkUnsupported } from '../security/policy.ts';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { assertHarnessLocation, isWindows, pathApi, pathKey } from '../platform.ts';
import { hostGuidance, selectSkills, type SkillIntent } from '../profile/skills.ts';

export interface RuleCore {
  core?: string | string[];
  intent: SkillIntent;
}

export interface RuleTarget {
  client: 'codex' | 'zcode';
  path: string;
}

export interface RuleSyncRequest {
  runtime: string;
  rules: RuleCore;
  targets: RuleTarget[];
}

export interface RuleApplyRequest extends RuleSyncRequest {
  planHash: string;
}

export interface RulePlanTarget {
  client: 'codex' | 'zcode';
  path: string;
  oldHash: string | null;
  newHash: string;
}

export interface RulePlan {
  approved: false;
  runtime: string;
  targets: RulePlanTarget[];
  planHash: string;
  backupDirectory: string;
}

export interface RuleApplyResult {
  applied: true;
  planHash: string;
  backup: { directory: string };
  targets: RulePlanTarget[];
}

interface PlannedFile extends RulePlanTarget {
  newContent: string;
}

interface InternalRulePlan extends RulePlan {
  files: PlannedFile[];
}

const managedStart = '<!-- local-harness managed:start -->';
const managedEnd = '<!-- local-harness managed:end -->';

/** Return the compact fixed core derived from hostGuidance with essential acceptance gates. */
export function tinyCoreGuidance(): string {
  const core = hostGuidance().map((line) => `- ${line}`).join('\n');
  const gates = [
    '- 顶层方案、验收与冲突裁决由主 GPT 独立完成。',
    '- 执行方自报结果只作待核验证据。',
  ].join('\n');
  return `${core}\n${gates}\n`;
}

/** Read a user-selected rule source through the same path and size checks as export. */
export function readRuleSource(path: string): string | null {
  const bytes = readExistingFile(assertSafeTargetPath(path));
  return bytes === null ? null : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

/** Preview managed-block writes without modifying files and return a hash-bound plan. */
export async function planRuleSync({ runtime, rules, targets }: RuleSyncRequest): Promise<InternalRulePlan> {
  const normalizedRuntime = assertRuntime(runtime);
  assertTargets(targets);
  const plannedFiles = targets.map((target) => {
    const path = assertSafeTargetPath(target.path);
    const existing = readExistingFile(path);
    const oldHash = existing === null ? null : sha256Bytes(existing);
    const newContent = replaceManagedBlock(existing, renderRules(rules, target.client));
    return { client: target.client, path, oldHash, newContent, newHash: sha256Text(newContent) };
  });

  return {
    approved: false,
    runtime: normalizedRuntime,
    targets: plannedFiles.map(({ client, path, oldHash, newHash }) => ({ client, path, oldHash, newHash })),
    files: plannedFiles,
    planHash: sha256Text(JSON.stringify({
      runtime: normalizedRuntime,
      targets: plannedFiles.map(({ client, path, oldHash, newHash }) => ({ client, path, oldHash, newHash })),
    })),
    backupDirectory: buildBackupDirectory(normalizedRuntime, plannedFiles),
  };
}

/** Apply an approved hash-bound plan with backup, atomic writes, and rollback on failure. */
export async function applyRuleSync({ runtime, rules, targets, planHash }: RuleApplyRequest): Promise<RuleApplyResult> {
  const normalizedRuntime = assertRuntime(runtime);
  assertTargets(targets);
  const currentPlan = await planRuleSync({ runtime: normalizedRuntime, rules, targets });
  if (planHash !== currentPlan.planHash) {
    throw new Error(`stale or mismatched planHash: expected ${currentPlan.planHash}, received ${planHash}`);
  }

  const backupDirectory = buildBackupDirectory(
    normalizedRuntime,
    currentPlan.targets.map(({ client, path }) => ({ client, path })),
  );
  mkdirSync(backupDirectory, { recursive: true });
  const backedUpFiles: Array<{ targetPath: string; backupPath: string }> = [];
  const appliedPaths: string[] = [];
  const appliedContents = new Map<string, PlannedFile>();
  try {
    for (const plannedFile of currentPlan.files) {
      const current = readExistingFile(plannedFile.path);
      if (current !== null && sha256Bytes(current) !== plannedFile.oldHash) {
        throw new Error(`target sha256 changed after planning: ${plannedFile.path}`);
      }
      if (current !== null && sha256Bytes(current) === plannedFile.newHash) continue;
      if (current !== null) {
        const backupPath = uniqueBackupPath(backupDirectory, plannedFile.path);
        writeFileSync(backupPath, current);
        backedUpFiles.push({ targetPath: plannedFile.path, backupPath });
      }
      atomicWrite(plannedFile.path, Buffer.from(plannedFile.newContent, 'utf8'), plannedFile.oldHash);
      appliedPaths.push(plannedFile.path);
      appliedContents.set(plannedFile.path, plannedFile);
    }
    writeBackupManifest(backupDirectory, planHash, currentPlan.targets, backedUpFiles);
  } catch (error) {
    rollback(appliedPaths, backupDirectory, backedUpFiles, appliedContents);
    throw error;
  }

  return {
    applied: true,
    planHash,
    backup: { directory: backupDirectory },
    targets: currentPlan.targets,
  };
}

/** Render one managed Markdown block from the compact core and selected skills. */
function renderRules(rules: RuleCore, client: RuleTarget['client']): string {
  const coreText = rules.core === undefined ? tinyCoreGuidance() : rules.core;
  const core = (Array.isArray(coreText) ? coreText : [coreText])
    .map((line) => (line.startsWith('- ') ? line : `- ${line}`))
    .join('\n');
  if (new TextEncoder().encode(core).length > 3072) {
    throw new Error('core guidance exceeds 3072 UTF-8 bytes');
  }
  const selected = selectSkills(rules.intent);
  const skills = selected.skills
    .map((name) => `- ${name}: ${selected.guidance.skills[name] ?? ''}`)
    .join('\n');
  return `${managedStart}\n# local-harness ${client} rules\n\n${core}\n${skills ? `\n\n## Selected skills\n${skills}` : ''}\n${managedEnd}`;
}

/** Replace the sole managed block while preserving BOM, CRLF, and human content. */
function replaceManagedBlock(existing: Buffer | null, managedContent: string): string {
  if (existing === null) return managedContent;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(existing); }
  catch { throw new Error('AGENTS.md must be valid UTF-8'); }
  const lineEnd = text.includes('\r\n') ? '\r\n' : '\n';
  const replacement = managedContent.replace(/\r?\n/g, lineEnd);
  assertUniqueManagedBlock(text);
  const startIndex = text.indexOf(managedStart);
  if (startIndex === -1) {
    return `${text}${text === '' || text.endsWith('\n') ? '' : lineEnd}${replacement}${lineEnd}`;
  }
  const endIndex = text.indexOf(managedEnd, startIndex + managedStart.length) + managedEnd.length;
  return `${text.slice(0, startIndex)}${replacement}${text.slice(endIndex)}`;
}

/** Assert exactly zero or one complete managed block exists. */
function assertUniqueManagedBlock(text: string): void {
  const starts = text.split(managedStart).length - 1;
  const ends = text.split(managedEnd).length - 1;
  if (starts !== ends || starts > 1) {
    throw new Error('managed marker is duplicated');
  }
  if (starts === 1 && text.indexOf(managedEnd) <= text.indexOf(managedStart)) {
    throw new Error('managed marker is unclosed or reversed');
  }
  if (starts === 0 && ends !== 0) {
    throw new Error('managed marker is unpaired');
  }
}

/** Read an existing regular file without following or accepting symlinks. */
function readExistingFile(path: string): Buffer | null {
  const metadata = lstatOrThrow(path);
  if (metadata === undefined) return null;
  if (metadata.isSymbolicLink()) throw new Error(`symlink target is not allowed: ${path}`);
  if (!metadata.isFile()) throw new Error(`rule target is not a regular file: ${path}`);
  if (metadata.size > 1_048_576) throw new Error('rule target exceeds one MiB');
  return readFileSync(path);
}

/** Atomically write exact bytes while binding overwrite permission to the expected hash. */
function atomicWrite(path: string, content: Buffer, expectedHash: string | null): void {
  assertNoReparseAncestry(path);
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.local-harness-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(temporaryPath, content, { flag: 'wx', mode: 0o644 });
  try {
    if (expectedHash === null) {
      try {
        linkSync(temporaryPath, path);
      } catch (error) {
        if (!hardLinkUnsupported((error as NodeJS.ErrnoException).code)) throw error;
        copyFileSync(temporaryPath, path, fsConstants.COPYFILE_EXCL);
      }
    } else {
      const current = readExistingFile(path);
      if (current === null || sha256Bytes(current) !== expectedHash) {
        throw new Error(`current sha256 does not match expectedHash: ${path}`);
      }
      renameSync(temporaryPath, path);
    }
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

/** Restore originals after a failed apply, preserving backups if rollback itself fails. */
function rollback(
  appliedPaths: string[],
  backupDirectory: string,
  backedUpFiles: Array<{ targetPath: string; backupPath: string }>,
  appliedContents: Map<string, PlannedFile>,
): void {
  try {
    for (const path of appliedPaths) {
      const plannedFile = appliedContents.get(path);
      if (plannedFile === undefined) throw new Error(`missing planned file for rollback: ${path}`);
      const current = readExistingFile(path);
      if (current === null || sha256Bytes(current) !== plannedFile.newHash) {
        throw new Error(`rollback target was changed by a third party: ${path}`);
      }
      if (plannedFile.oldHash === null) {
        rmSync(path);
        continue;
      }
      const backup = backedUpFiles.find((entry) => entry.targetPath === path);
      if (backup === undefined) throw new Error(`missing backup for rollback: ${path}`);
      atomicWrite(path, readFileSync(backup.backupPath), plannedFile.newHash);
    }
  } catch (rollbackError) {
    throw new Error(
      `apply failed and rollback failed; backup preserved at ${backupDirectory}: ${String(rollbackError)}`,
      { cause: rollbackError },
    );
  }
}

/** Write a traceable manifest binding the plan hash to backups. */
function writeBackupManifest(
  backupDirectory: string,
  planHash: string,
  targets: RulePlanTarget[],
  backedUpFiles: Array<{ targetPath: string; backupPath: string }>,
): void {
  writeFileSync(joinPath(backupDirectory, 'manifest.json'), JSON.stringify({
    planHash,
    targets,
    backups: backedUpFiles,
  }, null, 2));
}

/** Build a unique backup directory under runtime/backups/rules. */
function buildBackupDirectory(runtime: string, files: Array<{ client: string; path: string }>): string {
  const identity = sha256Text(JSON.stringify(files.map(({ client, path }) => ({ client, path }))));
  const destination = joinPath(
    normalizeEPath(runtime),
    'backups',
    'rules',
    identity,
    `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  assertNoReparseAncestry(destination);
  return destination;
}

/** Build a unique backup filename from the target path. */
function uniqueBackupPath(backupDirectory: string, path: string): string {
  return joinPath(
    backupDirectory,
    `${sha256Text(path)}-${Date.now()}-${Math.random().toString(16).slice(2)}.md`,
  );
}

/** Validate runtime and return its normalized path. */
function assertRuntime(runtime: string): string {
  if (typeof runtime !== 'string' || runtime.length === 0) {
    throw new Error('runtime must be a non-empty string');
  }
  const path = normalizeEPath(runtime);
  if (resolve(path) !== path || !lstatOrThrow(path)?.isDirectory()) throw new Error('runtime must be an existing absolute directory');
  assertNoReparseAncestry(path);
  return path;
}

/** Validate target shape and duplicate normalized paths. */
function assertTargets(targets: RuleTarget[]): void {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('targets must be a non-empty array');
  }
  const normalizedPaths = new Set<string>();
  for (const target of targets) {
    if (target === null || typeof target !== 'object' || !['codex', 'zcode'].includes(target.client)) {
      throw new Error('target.client must be codex or zcode');
    }
    if (typeof target.path !== 'string' || target.path.length === 0) {
      throw new Error('target.path must be a non-empty string');
    }
    const normalized = assertSafeTargetPath(target.path);
    const key = pathKey(normalized);
    if (normalizedPaths.has(key)) throw new Error(`duplicate normalized target path: ${normalized}`);
    normalizedPaths.add(key);
  }
}

/** Validate one absolute Markdown path and reject alternate streams and reparse points. */
function assertSafeTargetPath(targetPath: string): string {
  if (typeof targetPath !== 'string') throw new Error('target.path must be a string');
  if (targetPath.startsWith('\\\\') || targetPath.startsWith('//')) {
    throw new Error(`UNC target is not allowed: ${targetPath}`);
  }
  if (!isAbsolute(targetPath)) throw new Error(`target path must be absolute: ${targetPath}`);
  if (isWindows && (/(?:^|[^\\]):(?:[^\\/]|$)/.test(targetPath) || /::\$data$/i.test(targetPath))) {
    throw new Error(`target path contains an alternate data stream: ${targetPath}`);
  }
  const normalized = normalizeEPath(targetPath);
  if (normalized !== resolve(targetPath)) {
    throw new Error(`target path is not normalized: ${targetPath}`);
  }
  if (basename(normalized).toLowerCase() !== 'agents.md') {
    throw new Error(`rule target must be AGENTS.md: ${targetPath}`);
  }
  assertNoReparseAncestry(normalized);
  return normalized;
}

/** Assert existing ancestors are directories or files, never symlinks or reparse points. */
function assertNoReparseAncestry(target: string): void {
  let current = pathApi.parse(target).root;
  const segments = target.slice(current.length).split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    const next = joinPath(current, segment);
    const metadata = lstatOrThrow(next);
    if (metadata?.isSymbolicLink()) throw new Error(`reparse point in target ancestry is not allowed: ${next}`);
    if (metadata !== undefined && !metadata.isDirectory() && !metadata.isFile()) {
      throw new Error(`unsupported path type in target ancestry: ${next}`);
    }
    current = next;
  }
}

/** Normalize an absolute path outside the protected roots to platform separators. */
function normalizeEPath(path: string): string {
  if (!isAbsolute(path)) throw new Error(`path must be an absolute path: ${path}`);
  assertHarnessLocation(path, 'path');
  return isWindows ? path.replace(/\/+/g, '\\') : path;
}

/** Join path segments and return a resolved Windows path. */
function joinPath(root: string, ...segments: string[]): string {
  return resolve(root, ...segments);
}

/** Read lstat metadata while treating a missing path as absent. */
function lstatOrThrow(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Compute the lowercase sha256 hash of UTF-8 text. */
function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Compute the lowercase sha256 hash of exact bytes. */
function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
