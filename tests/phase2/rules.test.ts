// Verify the compact rule core and managed Markdown synchronization.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { linksUnsupported, tmpRoot } from '../helpers/platform.ts';
import {
  applyRuleSync,
  planRuleSync,
  tinyCoreGuidance,
  type RuleSyncRequest,
  type RuleTarget,
} from '../../src/phase2/rules.ts';

const runtime = mkdtempSync(join(tmpRoot, 'harness-rules-'));
mkdirSync(join(runtime, 'codex'), { recursive: true });
mkdirSync(join(runtime, 'zcode'), { recursive: true });

const codexTarget: RuleTarget = { client: 'codex', path: join(runtime, 'codex', 'AGENTS.md') };
const zcodeTarget: RuleTarget = { client: 'zcode', path: join(runtime, 'zcode', 'AGENTS.md') };

const request = (targets: RuleTarget[] = [codexTarget, zcodeTarget]): RuleSyncRequest => ({
  runtime,
  rules: {
    core: tinyCoreGuidance(),
    intent: { kind: 'small', behavior: true },
  },
  targets,
});

test.after(() => rmSync(runtime, { recursive: true, force: true }));

test('tiny core is bounded and includes fixed host gates', () => {
  const guidance = tinyCoreGuidance();
  assert.equal(new TextEncoder().encode(guidance).length <= 3072, true);
  assert.match(guidance, /用户为当前任务指定的目录/);
  assert.doesNotMatch(guidance, /[A-Z] 盘/);
  assert.ok(guidance.includes('亲自'));
  assert.ok(guidance.includes('回归'));
});

test('plan is a dry run and hashes every proposed file', async () => {
  writeFileSync(
    codexTarget.path,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('正文前\r\n', 'utf8')]),
  );
  writeFileSync(zcodeTarget.path, '正文后\n');

  const plan = await planRuleSync(request());
  assert.equal(plan.approved, false);
  assert.equal(plan.targets.length, 2);
  assert.ok(plan.targets[0].oldHash !== null);
  assert.ok(plan.targets[1].oldHash !== null);
  assert.match(plan.targets[0].oldHash, /^[a-f0-9]{64}$/);
  assert.match(plan.targets[1].oldHash, /^[a-f0-9]{64}$/);
  assert.match(plan.targets[0].newHash, /^[a-f0-9]{64}$/);
  assert.ok(plan.planHash.length >= 64);
  assert.ok(readFileSync(codexTarget.path).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
  assert.equal(readFileSync(zcodeTarget.path, 'utf8'), '正文后\n');
});

test('apply preserves human content, BOM, and CRLF around one managed block', async () => {
  writeFileSync(
    codexTarget.path,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('人的内容\r\n<!-- local-harness managed:start -->旧规则<!-- local-harness managed:end -->\r\n尾部\r\n', 'utf8')]),
  );
  const plan = await planRuleSync(request([codexTarget]));
  const result = await applyRuleSync({ ...request([codexTarget]), planHash: plan.planHash });
  const content = readFileSync(codexTarget.path);
  assert.equal(content[0], 0xef);
  assert.ok(content.includes(Buffer.from('人的内容\r\n', 'utf8')));
  assert.ok(content.includes(Buffer.from('尾部\r\n', 'utf8')));
  assert.ok(content.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
  assert.ok(content.includes(Buffer.from('人的内容\r\n<!-- local-harness managed:start -->', 'utf8')));
  assert.ok(content.includes(Buffer.from('<!-- local-harness managed:end -->\r\n尾部\r\n', 'utf8')));
  assert.equal(/(?<!\r)\n/.test(content.toString('utf8')), false);
  assert.equal(result.targets.length, 1);
  assert.equal(result.backup.directory.length > 0, true);
});

test('invalid UTF-8 is rejected before a sync plan can rewrite the file', async () => {
  const binaryTarget: RuleTarget = { client: 'codex', path: join(runtime, 'invalid', 'AGENTS.md') };
  mkdirSync(join(runtime, 'invalid'));
  const invalid = Buffer.from([0x61, 0xff, 0x62]);
  writeFileSync(binaryTarget.path, invalid);
  await assert.rejects(() => planRuleSync(request([binaryTarget])), /UTF-8/i);
  assert.deepEqual(readFileSync(binaryTarget.path), invalid);
});

test('apply creates a new safe E target and is idempotent', async () => {
  const plan = await planRuleSync(request([zcodeTarget]));
  await applyRuleSync({ ...request([zcodeTarget]), planHash: plan.planHash });
  const first = readFileSync(zcodeTarget.path, 'utf8');
  const secondPlan = await planRuleSync(request([zcodeTarget]));
  const second = await applyRuleSync({ ...request([zcodeTarget]), planHash: secondPlan.planHash });
  assert.equal(readFileSync(zcodeTarget.path, 'utf8'), first);
  assert.notEqual(second.backup.directory, plan.backupDirectory);
  assert.ok(first.includes('test-driven-development'));
});

test('rejects stale, unapproved, and invalid managed-marker content', async () => {
  writeFileSync(codexTarget.path, '开始\n<!-- local-harness managed:start -->旧<!-- local-harness managed:end -->\n结束\n');
  const plan = await planRuleSync(request([codexTarget]));
  const stalePlanHash = '0'.repeat(64);
  await assert.rejects(() => applyRuleSync({ ...request([codexTarget]), planHash: stalePlanHash }), /stale|planHash/i);
  await assert.rejects(
    () => applyRuleSync({ ...request([codexTarget]), planHash: undefined as unknown as string }),
    /planHash|stale/i,
  );

  writeFileSync(codexTarget.path, '<!-- local-harness managed:start -->A<!-- local-harness managed:end -->B<!-- local-harness managed:start -->C<!-- local-harness managed:end -->\n');
  await assert.rejects(() => planRuleSync(request([codexTarget])), /ambiguous|marker/i);
  writeFileSync(codexTarget.path, '<!-- local-harness managed:start -->未闭合\n');
  await assert.rejects(() => planRuleSync(request([codexTarget])), /ambiguous|marker/i);
  writeFileSync(codexTarget.path, '<!-- local-harness managed:end -->孤立结束\n');
  await assert.rejects(() => planRuleSync(request([codexTarget])), /ambiguous|marker|unpaired/i);
});

test('rejects duplicate, relative, protected, UNC and misnamed targets', async () => {
  for (const targets of [
    [codexTarget, codexTarget],
    [{ client: 'codex', path: 'AGENTS.md' }],
    [{ client: 'codex', path: 'C:\\tmp\\AGENTS.md' }],
    [{ client: 'codex', path: '\\\\server\\share\\AGENTS.md' }],
    [{ client: 'codex', path: join(runtime, 'notes.md') }],
  ]) {
    await assert.rejects(() => planRuleSync(request(targets as RuleTarget[])), /path|target|duplicate|UNC|E:|AGENTS/i);
  }

});

test('rejects a symlink at the requested rule target', { skip: linksUnsupported }, async (t) => {
  const dir = join(runtime, 'linked-client');
  mkdirSync(dir);
  const linked = join(dir, 'AGENTS.md');
  try {
    symlinkSync(zcodeTarget.path, linked, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('symlink privilege unavailable');
    throw error;
  }
  await assert.rejects(() => planRuleSync(request([{ client: 'zcode', path: linked }])), /symlink|reparse/i);
});

test('apply refuses to overwrite a file changed after planning', async () => {
  writeFileSync(codexTarget.path, '开始\n<!-- local-harness managed:start -->旧<!-- local-harness managed:end -->\n结束\n');
  const plan = await planRuleSync(request([codexTarget]));
  writeFileSync(codexTarget.path, '开始\n<!-- local-harness managed:start -->第三方改写<!-- local-harness managed:end -->\n结束\n');
  await assert.rejects(
    () => applyRuleSync({ ...request([codexTarget]), planHash: plan.planHash }),
    /stale|planHash|sha256|changed|concurrent/i,
  );
});
