/**
 * 验收：引擎的超时上限必须是 2500 毫秒。
 * 验收器在沙箱外，测试文件也写在沙箱外；它导入沙箱里模型写的模块。
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkArtifacts, importAssertion, runExternalTest } from './_shared.mjs';

export const name = 'engine-timeout';

/** 检查两份产物，再读取实际导出的超时常量。 */
export function verify({ sandbox, outDir, candidateRunner }) {
  const implementation = 'src/chat/engine.ts';
  const candidateTest = 'tests/chat/engine-timeout.test.ts';
  const failure = checkArtifacts(sandbox, [implementation, candidateTest]);
  if (failure) return failure;
  const modulePath = pathToFileURL(join(sandbox, implementation)).href;
  const body = importAssertion({
    modulePath,
    expression: 'equal(mod.timeoutMs, 2500)',
    message: '超时上限是 2500 毫秒',
  });
  return runExternalTest({ sandbox, outDir, name, body, candidateRunner, implementation: implementation, candidateTest,
    defect: 'export const timeoutMs = 3000;\n' });
}
