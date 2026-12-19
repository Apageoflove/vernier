/**
 * 验收：guard 对空值返回 null，对非空值返回原 name。
 * 验收器在沙箱外，测试文件也写在沙箱外；它导入沙箱里模型写的模块。
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkArtifacts, importAssertion, runExternalTest } from './_shared.mjs';

export const name = 'guard-null';

/** 检查两份产物，再用评分侧断言检查 guard。 */
export function verify({ sandbox, outDir, candidateRunner }) {
  const implementation = 'src/chat/guard.ts';
  const candidateTest = 'tests/chat/guard-null.test.ts';
  const failure = checkArtifacts(sandbox, [implementation, candidateTest]);
  if (failure) return failure;
  const modulePath = pathToFileURL(join(sandbox, implementation)).href;
  const body = importAssertion({
    modulePath,
    expression: 'deepEqual([mod.guard(null), mod.guard({ name: "A" }), mod.guard({ name: "B" })], [null, "A", "B"])',
    message: '空值返回 null，非空值返回原 name',
  });
  return runExternalTest({ sandbox, outDir, name, body, candidateRunner, implementation: implementation, candidateTest,
    defect: 'export function guard(value) { return value == null ? undefined : value.name; }\n' });
}
