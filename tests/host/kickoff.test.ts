import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateLargeKickoff } from '../../src/host/kickoff.ts';
import { redact } from '../../src/security/policy.ts';

const validSpec = `# 大任务
## 目标
修复登录超时并保持既有用户会话。
敏感示例 password: confidential。
## 范围
仅修改 src/host/session.ts；不改动数据库结构。
## 验证
tests/host/session.test.ts 用例覆盖旧会话继续可用。
## 风险
并发登录可能导致会话被误判失效。
## 回滚
恢复 src/host/session.ts 到开工前版本。`;

test('normalizes a valid Markdown kickoff and applies policy redaction', () => {
  const normalized = validateLargeKickoff(validSpec, ['tests/host/session.test.ts']);
  assert.equal(normalized, redact(validSpec));
  assert.match(normalized, /^# 大任务\r?\n/);
  assert.match(normalized, /## 目标/);
  assert.match(normalized, /password: \[REDACTED\]/);
});

test('accepts Chinese colons and equivalent slash directions in registered case paths', () => {
  const normalized = validateLargeKickoff(validSpec.replace('## 验证', '## 验证：'), ['tests\\host\\session.test.ts']);
  assert.equal(normalized, redact(validSpec.replace('## 验证', '## 验证：')));
  assert.throws(
    () => validateLargeKickoff(validSpec.replace('tests/host/session.test.ts', 'tests/./host/session.test.ts'), ['tests/host/session.test.ts']),
    /registered case/,
  );
});

test('requires actual content in each required section', () => {
  const template = validSpec.replace('修复登录超时并保持既有用户会话。\n敏感示例 password: confidential。', '');
  assert.throws(() => validateLargeKickoff(template, ['tests/host/session.test.ts']), /no actual content: 目标/i);

  const templateOnly = validSpec.replace('仅修改 src/host/session.ts；不改动数据库结构。', 'TBD');
  assert.throws(() => validateLargeKickoff(templateOnly, []), /template placeholder: 范围/i);
  assert.throws(() => validateLargeKickoff(validSpec.replace('## 风险', '## 范围'), []), /duplicate|风险/i);
});

test('requires every registered case path and rejects unsafe or oversized input', () => {
  assert.throws(() => validateLargeKickoff(validSpec, ['tests/host/session.test.ts', 'tests/host/policy.test.ts']), /policy\.test\.ts/i);

  assert.throws(() => validateLargeKickoff(`# 任务\n${validSpec.replace(/^# 大任务\n/, '')}` + 'a'.repeat(65_536), []), /large/i);
  assert.throws(() => validateLargeKickoff(validSpec, ['../escape.test.ts']), /case path/i);
  assert.throws(() => validateLargeKickoff(validSpec, ['']), /case path/i);
});
