import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { normalizeRuleSet, parseRuleFile, type Rule } from '../automation/rules.ts';

const limit = 256 * 1024;
const empty = { schemaVersion: 1, rules: [] } as const;
export type RuleRef = { version: number; hash: string };
type RuleSnapshot = { rules: readonly Rule[]; fingerprint: string | null };

export class RuleConflict extends Error {
  readonly status = 409;
}

function openRules(file: string): RuleSnapshot {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { rules: [], fingerprint: null };
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('Invalid automation rule file');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new RuleConflict('Automation rule file changed while opening');
    }
    const bytes = Buffer.alloc(limit + 1);
    let end = 0;
    while (end < bytes.length) {
      const count = readSync(fd, bytes, end, bytes.length - end, null);
      if (!count) break;
      end += count;
    }
    const closed = fstatSync(fd);
    if (end > limit || end !== opened.size || closed.mtimeMs !== opened.mtimeMs || closed.ctimeMs !== opened.ctimeMs) {
      throw new RuleConflict('Automation rule file changed while reading');
    }
    const body = bytes.subarray(0, end);
    return { rules: normalizeRuleSet(parseRuleFile(new TextDecoder('utf-8', { fatal: true }).decode(body))),
      fingerprint: createHash('sha256').update(body).digest('hex') };
  } finally {
    closeSync(fd);
  }
}

const ruleFile = (rules: readonly Rule[]) => ({ ...empty, rules: rules.map(({ hash: _hash, ...rule }) => rule) });

/** The chat host must hold the runtime writer lock and supply a canonical rules path. */
export function automationRuleFile(file: string) {
  function prepare(id: string, expected: RuleRef | null, draft: unknown) {
    if (typeof draft !== 'object' || draft === null || Array.isArray(draft) || Object.hasOwn(draft, 'version')) {
      throw new TypeError('Invalid automation rule draft');
    }
    const snapshot = openRules(file);
    const previous = snapshot.rules.find(rule => rule.id === id);
    if (expected === null ? Boolean(previous) : !previous || previous.version !== expected.version || previous.hash !== expected.hash) {
      throw new RuleConflict('Automation rule has changed');
    }
    const { rules } = ruleFile(snapshot.rules.filter(rule => rule.id !== id));
    const candidate = normalizeRuleSet({ schemaVersion: 1, rules: [...rules, { ...draft, version: (previous?.version ?? 0) + 1 }] });
    const next = candidate.find(rule => rule.id === id);
    if (!next) throw new TypeError('Automation rule ID differs from its path');
    return { next, file: ruleFile(candidate), fingerprint: snapshot.fingerprint };
  }

  function replace(id: string, expected: RuleRef | null, draft: unknown, previewHash: string, previewFingerprint: string | null) {
    const candidate = prepare(id, expected, draft);
    if (candidate.fingerprint !== previewFingerprint) throw new RuleConflict('Automation rule file changed after preview');
    if (candidate.next.hash !== previewHash) throw new RuleConflict('Automation rule differs from the preview');
    const serialized = JSON.stringify(candidate.file, null, 2) + '\n';
    if (Buffer.byteLength(serialized) > limit) throw new TypeError('Automation rule file exceeds byte limit');
    const temp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, serialized, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (openRules(file).fingerprint !== candidate.fingerprint) throw new RuleConflict('Automation rule file changed before commit');
      renameSync(temp, file);
      return candidate.next;
    } finally {
      try { unlinkSync(temp); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }

  return { list: () => openRules(file).rules, read: () => ruleFile(openRules(file).rules), prepare, replace };
}
