/** Pure, arm-blind scoring of one model answer against a scenario's declared programmatic checks. */
import { isDeepStrictEqual } from 'node:util';

export const checkTypes = ['json-equals', 'json-regex', 'json-regex-not', 'json-array-min', 'regex-must', 'regex-must-not', 'path-line'];

/** Score scale is 0..10 so the pre-registered prune rule can speak in "points". */
export const maxScore = 10;

/** Parse the answer as a JSON object; anything else counts as invalid. */
function parseJson(text) {
  try {
    const value = JSON.parse(text.trim());
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Escape a literal path for use inside a RegExp. */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Evaluate a single check; JSON checks fail when the answer is not a JSON object. */
function runCheck(check, text, json) {
  const field = json && Object.hasOwn(json, check.field) ? json[check.field] : undefined;
  switch (check.type) {
    case 'json-equals':
      return field !== undefined && isDeepStrictEqual(field, check.value);
    case 'json-regex':
      return typeof field === 'string' && new RegExp(check.pattern, check.flags).test(field);
    case 'json-regex-not':
      return typeof field === 'string' && !new RegExp(check.pattern, check.flags).test(field);
    case 'json-array-min':
      return Array.isArray(field) && field.length >= check.min
        && field.every((item) => typeof item === 'string' && item.trim().length > 0);
    case 'regex-must':
      return new RegExp(check.pattern, check.flags ?? '').test(text);
    case 'regex-must-not':
      return !new RegExp(check.pattern, check.flags ?? '').test(text);
    case 'path-line': {
      const location = `${escapeRegex(check.path)}:${check.line ?? '[1-9]\\d*'}`;
      // A location field requires an exact match; prose may wrap a citation in punctuation.
      if (check.field !== undefined) {
        return typeof field === 'string' && new RegExp(`^${location}$`, 'u').test(field) && field === field.trim();
      }
      return new RegExp(`(^|[^\\w./\\\\:-])${location}(?![\\w/\\\\:-])`, 'u').test(text);
    }
    default:
      throw new Error(`Unknown check type: ${check.type}`);
  }
}

/**
 * Score one answer. Only the text, finish reason and the scenario's scoring block are inputs,
 * so the scorer cannot see which arm produced the answer (blind evaluation).
 */
export function score(scoring, answer) {
  const { text, reason } = answer;
  const zero = { score: 0, passed: 0, total: scoring.checks.length, checks: [] };
  if (reason !== 'stop' || typeof text !== 'string') {
    return { ...zero, result: 'incomplete' };
  }
  const json = scoring.format === 'json' ? parseJson(text) : null;
  if (scoring.format === 'json' && json === null) return { ...zero, result: 'invalid-json' };
  const checks = scoring.checks.map((check) => ({ type: check.type, field: check.field ?? null, pass: runCheck(check, text, json) }));
  const passed = checks.filter((check) => check.pass).length;
  const result = passed === checks.length ? 'pass' : 'fail';
  return { score: Math.round((maxScore * passed / checks.length) * 100) / 100, passed, total: checks.length, result, checks };
}
