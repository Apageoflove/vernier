import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';

import { compactContext } from '../../src/phase2/context.ts';

test('compactContext keeps the user text and fixed critical sections in Chinese', () => {
  const result = compactContext({
    originalUserText: '请完成 R12：记录实际 usage，并压缩上下文。',
    decisions: ['账本使用本地 SQLite', 'unknown 成本不得记为 0'],
    importantPaths: ['E:/agent/harness/src/phase2/usage-ledger.ts'],
    errors: ['DatabaseSync 无法打开目录'],
    pending: ['验证 CLI 接入'],
    recentTurns: [{
      id: 'turn-1',
      digest: '讨论了 UTC 时间戳',
      summary: '确定 timestamp 必须是 UTC ISO。',
    }],
  }, 2_000);

  assert.ok(result.text.includes('请完成 R12：记录实际 usage，并压缩上下文。'));
  assert.ok(result.text.includes('# 关键决策'));
  assert.ok(result.text.includes('账本使用本地 SQLite'));
  assert.ok(result.text.includes('# 重要路径'));
  assert.ok(result.text.includes('E:/agent/harness/src/phase2/usage-ledger.ts'));
  assert.ok(result.text.includes('# 错误'));
  assert.ok(result.text.includes('DatabaseSync 无法打开目录'));
  assert.ok(result.text.includes('# 未完成'));
  assert.ok(result.text.includes('验证 CLI 接入'));
  assert.ok(result.text.includes('# 近期轮次'));
  assert.ok(result.text.includes('turn-1'));
  assert.equal(result.overBudget, false);
  assert.equal(result.originalUserTextPreserved, true);
  assert.ok(result.retainedTurnIds.includes('turn-1'));
  assert.ok(result.bytes <= 2_000);
});

test('compactContext deduplicates repeated decisions, paths, errors, and turns', () => {
  const result = compactContext({
    originalUserText: '保留一次即可。',
    decisions: ['重复决策', '重复决策'],
    importantPaths: ['E:/a.ts', 'E:/a.ts'],
    errors: ['重复错误', '重复错误'],
    pending: ['重复待办', '重复待办'],
    recentTurns: [
      { id: 'turn-1', digest: 'A', summary: '内容一' },
      { id: 'turn-1', digest: 'A', summary: '内容一' },
      { id: 'turn-2', digest: 'B', summary: '内容二' },
    ],
  }, 2_000);

  assert.equal(result.text.match(/重复决策/g)?.length, 1);
  assert.equal(result.text.match(/E:\/a\.ts/g)?.length, 1);
  assert.equal(result.text.match(/重复错误/g)?.length, 1);
  assert.equal(result.text.match(/重复待办/g)?.length, 1);
  assert.deepEqual(result.retainedTurnIds, ['turn-1', 'turn-2']);
});

test('compactContext marks overBudget instead of dropping mandatory content', () => {
  const result = compactContext({
    originalUserText: '这句必须保留，不可为了预算删除。',
    decisions: ['决策很长'.repeat(100)],
    importantPaths: ['E:/agent/harness/src/phase2/context.ts'],
    errors: ['错误很长'.repeat(100)],
    pending: ['未完成很长'.repeat(100)],
    recentTurns: [{ id: 'turn-1', digest: 'D', summary: '总结'.repeat(100) }],
  }, 32);

  assert.ok(result.text.includes('这句必须保留，不可为了预算删除。'));
  assert.ok(result.text.includes('决策很长'.repeat(100)));
  assert.ok(result.text.includes('E:/agent/harness/src/phase2/context.ts'));
  assert.ok(result.text.includes('错误很长'.repeat(100)));
  assert.ok(result.text.includes('未完成很长'.repeat(100)));
  assert.equal(result.overBudget, true);
  assert.equal(result.droppedTurnIds.length, 1);
  assert.deepEqual(result.retainedTurnIds, []);
  assert.ok(result.bytes > 32);
});

test('compactContext preserves safe redaction in the original user text', () => {
  const result = compactContext({
    originalUserText: 'API key=REDACTED 不能泄漏。',
    decisions: [],
    importantPaths: [],
    errors: [],
    pending: [],
    recentTurns: [],
  }, 2_000);

  assert.ok(result.text.includes('API key=REDACTED 不能泄漏。'));
  assert.doesNotMatch(result.text, /sk-[a-zA-Z0-9_-]+/);
});

test('compactContext does not modify the supplied original archive file', () => {
  const root = mkdtempSync(`${tmpRoot}/harness-data-context-`);
  const archive = join(root, 'archive.json');
  const before = JSON.stringify({ turn: '原始' });
  writeFileSync(archive, before, 'utf8');

  const result = compactContext({
    originalUserText: '只读测试。',
    decisions: [],
    importantPaths: [],
    errors: [],
    pending: [],
    recentTurns: [],
  }, 2_000);

  assert.equal(result.overBudget, false);
  assert.equal(readFileSync(archive, 'utf8'), before);
});
