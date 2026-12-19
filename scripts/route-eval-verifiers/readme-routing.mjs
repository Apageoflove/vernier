/**
 * 验收：README 必须说明当前的分派模式。
 * 验收器在沙箱外，测试文件也写在沙箱外；它只读沙箱里的 README。
 */
import { join } from 'node:path';
import { checkArtifacts, runExternalTest } from './_shared.mjs';

export const name = 'readme-routing';

/** 检查两份产物，再查找 README 中的开关名和三种模式。 */
export function verify({ sandbox, outDir, candidateRunner }) {
  const doc = 'README.md';
  const candidateTest = 'tests/chat/readme-routing.test.ts';
  const failure = checkArtifacts(sandbox, [doc, candidateTest]);
  if (failure) return failure;
  const readme = join(sandbox, doc);
  const body = [
    'import assert from "node:assert/strict";',
    'import { readFileSync } from "node:fs";',
    'import { test } from "node:test";',
    `const readme = ${JSON.stringify(readme)};`,
    'test("README 说明了分派模式和开关", () => {',
    '  const content = readFileSync(readme, "utf8");',
    '  assert.match(content, /分派模式/);',
    '  assert.match(content, /(?<![\\w:-])chat:expert-route-mode(?![\\w:-])/);',
    '  assert.match(content, /\\boff\\b/);',
    '  assert.match(content, /\\bshadow\\b/);',
    '  assert.match(content, /\\bauto\\b/);',
    '});',
    '',
  ].join('\n');
  return runExternalTest({ sandbox, outDir, name, body, candidateRunner, implementation: doc, candidateTest,
    defect: '# Trutina\n' });
}
