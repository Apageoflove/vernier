import { isAbsolute, normalize } from 'node:path';

import { redact } from '../security/policy.ts';

const requiredSections = ['目标', '范围', '验证', '风险', '回滚'] as const;
const heading = /^#{1,6}\s*(目标|范围|验证|验收|风险|回滚)(?:\s*[:：]\s*(.*))?\s*$/;
const inline = /^(目标|范围|验证|验收|风险|回滚)\s*[:：]\s*(.*)$/;
const templatePattern = /^(?:tbd|todo|n\/a|待定|占位|待补)$/i;

/** Normalize a large-task kickoff and return the policy-redacted operator text. */
export function validateLargeKickoff(spec: string, caseIds: readonly string[]): string {
  if (typeof spec !== 'string' || Buffer.byteLength(spec, 'utf8') > 65_536) {
    throw new Error('large kickoff is too large');
  }
  if (!Array.isArray(caseIds)) throw new Error('caseIds must be an array of exact test paths');

  const normalizedCases = caseIds.map((caseId) => normalizeCasePath(caseId));
  if (new Set(normalizedCases).size !== normalizedCases.length) throw new Error('caseIds must not contain duplicate paths');

  const normalized = redact(normalizeNewlines(spec));
  if (!normalized.trim()) throw new Error('large kickoff is empty');

  const sections = new Map<string, string>();
  const lines = normalized.split('\n');
  let current: string | undefined;
  let currentLines: string[] = [];
  for (const line of lines) {
    const match = heading.exec(line.trim()) ?? inline.exec(line.trim());
    if (match) {
      if (current !== undefined) sections.set(current, currentLines.join('\n'));
      const name = match[1] === '验收' ? '验证' : match[1];
      if (sections.has(name)) throw new Error(`duplicate kickoff section: ${name}`);
      current = name;
      currentLines = match[2] ? [match[2]] : [];
      continue;
    }
    if (current !== undefined) currentLines.push(line);
  }
  if (current !== undefined) sections.set(current, currentLines.join('\n'));

  for (const name of requiredSections) {
    const content = sections.get(name);
    if (content === undefined) throw new Error(`missing kickoff section: ${name}`);
    if (!content.trim()) throw new Error(`kickoff section has no actual content: ${name}`);
    if (content.split('\n').some((line) => templatePattern.test(line.trim()))) {
      throw new Error(`kickoff section contains a template placeholder: ${name}`);
    }
  }

  const verification = (sections.get('验证') ?? '').replace(/\\/g, '/').split(/[\s`"'，。；：()\[\]]+/);
  for (const caseId of normalizedCases) {
    if (!verification.includes(caseId)) {
      throw new Error(`verification section must reference registered case: ${caseId}`);
    }
  }
  return normalized;
}

/** Convert Windows line endings and reject unsafe or ambiguous case identifiers. */
function normalizeNewlines(text: string): string {
  if (/\r(?!\n)/.test(text)) throw new Error('large kickoff contains invalid line endings');
  return text.replace(/\r\n/g, '\n');
}

/** Compare registered test paths after slash normalization. */
function normalizeCasePath(caseId: string): string {
  if (typeof caseId !== 'string' || !caseId || isAbsolute(caseId) || /^[a-zA-Z]:[\\/]/.test(caseId)) {
    throw new Error(`invalid registered case path: ${caseId}`);
  }
  if (caseId.includes('\0') || caseId.split(/[\\/]/).some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`invalid registered case path: ${caseId}`);
  }
  return normalize(caseId).replace(/\\/g, '/');
}
