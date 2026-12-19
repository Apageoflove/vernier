import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/* Model IDs come from the Magpie catalog or the operator, never from product code (AGENTS.md). */
const MODEL_LITERAL = /["'`][a-z][\w-]*\/[\w.-]*(?:gpt|claude|gemini|glm|deepseek|minimax|kimi|qwen|grok)[\w.-]*["'`]/giu;
/* Provider templates and the offline metadata table describe vendors on purpose. */
const ALLOWED = new Map([
  ['chat/provider-templates.ts', Infinity],
  ['chat/model-meta.json', Infinity],
  ['plugins/catalog.ts', Infinity],
]);

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:"'`\\])\/\/.*$/gmu, '$1');
}

test('product code does not hardcode model IDs', () => {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const offenders: string[] = [];
  for (const rel of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(?:[cm]?[jt]sx?|json)$/u.test(rel)) continue;
    const key = rel.replaceAll('\\', '/');
    const hits = stripComments(readFileSync(join(src, rel), 'utf8')).match(MODEL_LITERAL) ?? [];
    if (hits.length > (ALLOWED.get(key) ?? 0)) offenders.push(`${key}: ${hits.join(', ')}`);
  }
  assert.deepEqual(offenders, []);
  assert.equal(`const lead = 'codex/gpt-6.2-sol';`.match(MODEL_LITERAL)?.length, 1, 'the guard turns red on a hardcoded ID');
});
