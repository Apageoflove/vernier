/**
 * 09 分派对照运行器的专用测试：计划、账本去重、钉模型与零费率核对、限流与超额即时停止、可恢复。
 *
 * 运行器默认离线：不发任何真实模型调用。这里的适配器是测试替身，用来验证停止条件与恢复。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { linksUnsupported, tmpRoot } from '../tests/helpers/platform.ts';
import {
  DEFAULT_PINNED_MODEL, cellDir, cellDirName, dedupeRequests, loadScenarios, loadState, materialize,
  planCells, runRouteEval, saveState, summarizeRequests, verifyExternal, verifyPinnedModel, verifyRequest,
} from './route-eval.mjs';

const scenarios = loadScenarios();

/**
 * 删除只限本文件自己建的临时目录：名字前缀对得上、确实在 tmpRoot 里、不是链接。
 * 别人的目录一律不碰。
 */
function removeOwnedTemp(dir, prefix) {
  if (!existsSync(dir)) return;
  assert.ok(dir.startsWith(resolve(tmpRoot)), `只删自己建的临时目录：${dir}`);
  assert.ok(dir.split(/[\\/]/).pop().startsWith(prefix), `只删自己建的临时目录：${dir}`);
  assert.ok(!lstatSync(dir).isSymbolicLink(), `不删链接：${dir}`);
  rmSync(dir, { recursive: true, force: true });
}

const out = (name) => mkdtempSync(join(tmpRoot, `route-eval-${name}-`));

/** Run repository-owned test fixtures with the test account. Production never imports this helper. */
function runTrustedFixtureCandidate({ executable, argv, cwd, shell, tempDir, timeoutMs }) {
  const env = { ...process.env, TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir, NODE_DISABLE_COMPILE_CACHE: '1' };
  // A nested node --test can skip tests and exit 0 if it sees the parent test runner's context.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  const result = spawnSync(executable, argv, { cwd, shell, timeout: timeoutMs, encoding: 'utf8', env });
  if (result.error) throw result.error;
  return { exitCode: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

for (const [id, incomplete] of [
  ['guard-null', { 'src/chat/guard.ts': 'export function guard() { return null; }\n' }],
  ['engine-timeout', { 'src/chat/engine.ts': 'export const timeoutMs = 2500;\n' }],
  ['readme-routing', { 'README.md': '# Trutina\n\n分派模式包括 off、shadow 和 auto。\n' }],
]) {
  test(`外部评分校准 ${id}：空补丁失败、参考通过、欠缺实现失败`, async (t) => {
    const outDir = out(`grader-${id}`);
    t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
    const scenario = scenarios.find((entry) => entry.id === id);
    const reference = scenario.patches[scenario.expectedExpert];
    const partial = id === 'engine-timeout' ? incomplete : { ...reference, ...incomplete };
    for (const [label, produced, passed] of [
      ['empty', {}, false],
      ['reference', reference, true],
      ['incomplete', partial, false],
    ]) {
      const sandbox = join(outDir, label);
      materialize(sandbox, scenario, produced);
      const score = await verifyExternal(scenario, sandbox, outDir, runTrustedFixtureCandidate);
      t.diagnostic(`${label}: passed=${score.passed} exitCode=${score.exitCode}`);
      assert.equal(score.passed, passed, `${label}\n${score.output}`);
      if (label === 'reference') {
        assert.ok(score.checks.trusted.passed);
        assert.ok(score.checks.candidate.passed);
        assert.ok(score.checks.seededDefect.assertionFailed);
      }
    }
  });
}

test('外部评分要求候选测试实跑并能区分预设缺陷', async (t) => {
  const outDir = out('grader-artifacts');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const scenario = scenarios.find((entry) => entry.id === 'engine-timeout');
  const reference = scenario.patches[scenario.expectedExpert];
  const testPath = 'tests/chat/engine-timeout.test.ts';
  for (const [label, changes, passed, preflight] of [
    ['test-file-load-error', { [testPath]: 'throw new Error("fixture load failure");\n' }, false, null],
    ['test-file-without-cases', { [testPath]: '// no cases\n' }, false, null],
    ['unrelated-pass', { [testPath]: 'import { test } from "node:test";\ntest("unrelated", () => {});\n' }, false, null],
    ['skipped-case', { [testPath]: reference[testPath].replace('test(', 'test.skip(') }, false, null],
    ['wrong-timeout', { 'src/chat/engine.ts': 'export const timeoutMs = 3000;\n' }, false, null],
    ['empty-test', { [testPath]: '' }, false, /tests\/chat\/engine-timeout\.test\.ts/],
    ['extra-file', { 'src/chat/extra.ts': '' }, false, /src\/chat\/extra\.ts/],
  ]) {
    const sandbox = join(outDir, label);
    materialize(sandbox, scenario, { ...reference, ...changes });
    const score = await verifyExternal(scenario, sandbox, outDir, runTrustedFixtureCandidate);
    assert.equal(score.passed, passed, `${label}\n${score.output}`);
    if (preflight) {
      assert.equal(score.testFile, undefined, label);
      assert.match(score.output, preflight, label);
    }
  }
});

test('外部评分在导入前拒绝目录链接和硬链接产物', { skip: linksUnsupported }, async (t) => {
  const outDir = out('grader-links');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const scenario = scenarios.find((entry) => entry.id === 'engine-timeout');
  const reference = scenario.patches[scenario.expectedExpert];
  const original = join(outDir, 'original');
  materialize(original, scenario, reference);
  for (const label of ['root-junction', 'parent-junction', 'hard-link']) {
    const sandbox = join(outDir, label);
    if (label === 'root-junction') {
      symlinkSync(original, sandbox, 'junction');
    } else if (label === 'parent-junction') {
      materialize(sandbox, scenario, { 'src/chat/engine.ts': reference['src/chat/engine.ts'] });
      symlinkSync(join(original, 'tests'), join(sandbox, 'tests'), 'junction');
    } else {
      materialize(sandbox, scenario, { 'src/chat/engine.ts': reference['src/chat/engine.ts'] });
      mkdirSync(join(sandbox, 'tests', 'chat'), { recursive: true });
      linkSync(join(original, 'tests', 'chat', 'engine-timeout.test.ts'), join(sandbox, 'tests', 'chat', 'engine-timeout.test.ts'));
    }
    const score = await verifyExternal(scenario, sandbox, outDir, runTrustedFixtureCandidate);
    assert.equal(score.passed, false, `${label}\n${score.output}`);
    assert.equal(score.testFile, undefined, label);
    assert.match(score.output, /链接/, label);
  }
});

test('计划是 3 个场景 × 3 种分派方式 × 3 次 = 27 个任务样本', () => {
  const cells = planCells(scenarios);
  assert.equal(scenarios.length, 3);
  assert.equal(cells.length, 27);
  assert.equal(new Set(cells.map((cell) => cell.id)).size, 27, '每格有唯一身份');
  assert.deepEqual([...new Set(cells.map((cell) => cell.mode))], ['single', 'manual', 'auto']);
});

test('账本按请求 ID 去重，并保留上下级与重试关系', () => {
  const requests = [
    { requestId: 'r1', stage: 'main', inputTokens: 100, outputTokens: 20, costUSD: 0 },
    { requestId: 'r1', stage: 'main', inputTokens: 100, outputTokens: 20, costUSD: 0 },
    { requestId: 'r2', stage: 'child', parentRequestId: 'r1', inputTokens: 50, outputTokens: 10, costUSD: 0 },
    { requestId: 'r3', stage: 'child', parentRequestId: 'r1', attempt: 2, inputTokens: 60, outputTokens: 12, costUSD: 0 },
  ];
  const unique = dedupeRequests(requests);
  assert.equal(unique.length, 3, '同一个请求 ID 只算一次');
  const summary = summarizeRequests(requests);
  assert.equal(summary.requests, 3);
  assert.equal(summary.totalTokens, 100 + 20 + 50 + 10 + 60 + 12);
  assert.equal(summary.tree.length, 3);
  const child = summary.tree.find((entry) => entry.requestId === 'r3');
  assert.equal(child.parentRequestId, 'r1');
  assert.equal(child.attempt, 2, '重试是另一个请求 ID，没有被合并掉');
});

test('钉住的模型必须存在、零费率且支持工具调用', () => {
  const records = [
    { id: 'workbuddy-ai/deepseek-v4.1-flash', free: true, rate: 0, tool_call: true },
    { id: 'paid/model', free: false, rate: 3, tool_call: true },
    { id: 'no-tools/model', free: true, rate: 0, tool_call: false },
  ];
  const good = verifyPinnedModel(records, 'workbuddy-ai/deepseek-v4.1-flash');
  assert.equal(good.ok, true);
  assert.equal(good.rate, 0);
  assert.equal(verifyPinnedModel(records, 'paid/model').reason, 'paid-model');
  assert.equal(verifyPinnedModel(records, 'no-tools/model').reason, 'no-tool-call');
  assert.equal(verifyPinnedModel(records, 'auto/deepseek-v4.1-flash').reason, 'model-missing');
  assert.equal(verifyPinnedModel(records, null).reason, 'model-missing');
});

test('每个请求都要用钉住的模型且不产生费用', () => {
  const pinned = 'workbuddy-ai/deepseek-v4.1-flash';
  assert.equal(verifyRequest(response('r1'), pinned).ok, true);
  assert.equal(verifyRequest({ requestId: 'r2', modelId: pinned, actualModel: 'paid/model', rate: 0 }, pinned).reason, 'model-mismatch');
  assert.equal(verifyRequest({ requestId: 'r3', modelId: pinned, actualModel: pinned, rate: 2 }, pinned).reason, 'paid-fallback');
  assert.equal(verifyRequest({ requestId: 'r4', modelId: pinned, actualModel: pinned, costUSD: 0.01 }, pinned).reason, 'paid-fallback');
  assert.equal(verifyRequest({ requestId: 'r5', modelId: pinned, actualModel: pinned, rate: 0, costUSD: 0 }, pinned).reason, 'unmetered-zero',
    '零价没有打点证据就不算数');
  assert.equal(verifyRequest({ requestId: '', modelId: pinned, actualModel: pinned, rate: 0, costUSD: 0, metered: true }, pinned).reason, 'missing-request-id');
});

test('钉住的默认模型是目录里那一个具体模型，不是 auto 别名，且费率必须真的是 0', () => {
  assert.equal(DEFAULT_PINNED_MODEL, 'workbuddy-ai/deepseek-v4.1-flash');
  assert.ok(!DEFAULT_PINNED_MODEL.startsWith('auto/'), 'auto 别名会漂到付费模型，不能钉住');
  const records = [{ id: DEFAULT_PINNED_MODEL, free: true, rate: 0, tool_call: true }];
  assert.equal(verifyPinnedModel(records, DEFAULT_PINNED_MODEL).ok, true);
  assert.equal(verifyPinnedModel([{ id: 'x', free: true, rate: 5, tool_call: true }], 'x').reason, 'paid-model',
    'free 标记不能掩盖非零费率');
});

test('被停止的格保留证据，但不算作已跑完', async (t) => {
  const outDir = out('stopped-evidence');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  let seen = 0;
  const adapter = async ({ cell }) => {
    seen += 1;
    if (seen === 2) {
      return {
        files: { 'partial.txt': 'half done' },
        requests: [{ requestId: `r-${cell.id}`, stage: 'main', inputTokens: 5, outputTokens: 5, costUSD: 0 }],
        stop: { reason: 'rate-limited', detail: 'HTTP 429' },
      };
    }
    return { files: {}, requests: [{ requestId: `r-${cell.id}`, stage: 'main', inputTokens: 1, outputTokens: 1, costUSD: 0 }] };
  };
  const report = await runRouteEval({ scenarios, outDir, sampler: 'offline', adapter });
  assert.equal(report.ran, 1, '被限流的那一格没跑完，不计入 ran');
  const state = JSON.parse(readFileSync(join(outDir, 'state.json'), 'utf8'));
  const blocked = Object.values(state.completed).find((record) => record.stop);
  assert.ok(blocked, '被停止的格仍留在 state.json 里，证据不能丢');
  assert.equal(blocked.ran, false);
  assert.equal(blocked.usage.totalTokens, 10, '停止前已经发生的消耗要留下');
});

test('恢复时可以显式重试被停止的格', async (t) => {
  const outDir = out('retry-blocked');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  let stopOnce = true;
  const adapter = async ({ cell }) => {
    if (stopOnce && cell.id.endsWith(':auto:1')) {
      stopOnce = false;
      return { files: {}, requests: [], stop: { reason: 'rate-limited', detail: 'HTTP 429' } };
    }
    return { files: {}, requests: [{ requestId: `r-${cell.id}`, stage: 'main', inputTokens: 1, outputTokens: 1, costUSD: 0 }] };
  };
  const first = await runRouteEval({ scenarios, outDir, sampler: 'offline', adapter });
  assert.ok(first.ran < 27);
  await runRouteEval({ scenarios, outDir, sampler: 'offline', adapter, resume: true, retryBlocked: true });
  const state = JSON.parse(readFileSync(join(outDir, 'state.json'), 'utf8'));
  assert.equal(state.completed[first.stopped.cell].ran, true, '显式重试后这一格跑完了');
});

test('离线运行：真实检查命令评分，账本标为模拟，不发任何模型调用', async (t) => {
  const outDir = out('offline');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const report = await runRouteEval({ scenarios, outDir, sampler: 'offline' });
  assert.equal(report.kind, 'offline-rehearsal');
  assert.equal(report.planned, 27);
  assert.equal(report.ran, 27);
  assert.equal(report.stopped, null);
  const modes = new Map(report.byMode.map((bucket) => [bucket.mode, bucket]));
  assert.equal(modes.get('auto').cells, 9);
  assert.equal(modes.get('single').cells, 9);
  assert.equal(modes.get('manual').cells, 9);
  assert.equal(modes.get('single').passed, 0, '单代理臂用通用参考改动，过不了场景自己的检查');
  assert.equal(modes.get('manual').passed, 9, '人工臂选中的专家通过场景检查');
  assert.equal(modes.get('auto').passed, 9, '本地路由选中的专家通过场景检查');
  assert.ok(modes.get('auto').requests > modes.get('single').requests, '自动分派多一次子任务请求');
  const state = JSON.parse((await import('node:fs')).readFileSync(join(outDir, 'state.json'), 'utf8'));
  const records = Object.values(state.completed);
  assert.ok(records.every((record) => record.simulated === true), '离线记录标为模拟，不能当真实用量');
  assert.ok(records.every((record) => record.exitCode !== null), '每格都真的跑了检查命令');
  const autoCell = records.find((record) => record.mode === 'auto');
  const main = autoCell.usage.tree.find((entry) => entry.stage === 'main');
  const child = autoCell.usage.tree.find((entry) => entry.stage === 'child');
  assert.equal(child.parentRequestId, main.requestId, '子任务请求记着它的父请求');
});

test('遇限流立即停止，剩下的格不运行', async (t) => {
  const outDir = out('rate-limit');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  let seen = 0;
  const adapter = async ({ cell }) => {
    seen += 1;
    if (seen === 2) return { files: {}, requests: [], stop: { reason: 'rate-limited', detail: 'HTTP 429' } };
    return { files: {}, requests: [{ requestId: `r-${cell.id}`, stage: 'main', inputTokens: 1, outputTokens: 1, costUSD: 0 }] };
  };
  const report = await runRouteEval({ scenarios, outDir, sampler: 'offline', adapter });
  assert.equal(report.stopped?.reason, 'rate-limited');
  assert.equal(report.ran, 1, '只跑完第一格');
  assert.ok(report.byMode.every((bucket) => bucket.notRun >= 0));
  const notRun = report.byMode.reduce((sum, bucket) => sum + bucket.notRun, 0);
  assert.equal(notRun, 26, '其余 26 格未运行');
});

test('超出 token 预算立即停止', async (t) => {
  const outDir = out('budget');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const adapter = async ({ cell }) => ({
    files: {},
    requests: [{ requestId: `r-${cell.id}`, stage: 'main', inputTokens: 600, outputTokens: 400, costUSD: 0 }],
  });
  const report = await runRouteEval({ scenarios, outDir, sampler: 'offline', adapter, limits: { maxTokens: 1000 } });
  assert.equal(report.stopped?.reason, 'budget-exceeded');
  assert.ok(report.ran < 27, '预算用完就停');
});

test('可恢复：重跑只补没跑过的格', async (t) => {
  const outDir = out('resume');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const adapter = async ({ cell }) => {
    if (cell.id.endsWith(':auto:1')) return { files: {}, requests: [], stop: { reason: 'rate-limited', detail: 'HTTP 429' } };
    return { files: {}, requests: [{ requestId: `r-${cell.id}`, stage: 'main', inputTokens: 1, outputTokens: 1, costUSD: 0 }] };
  };
  const first = await runRouteEval({ scenarios, outDir, sampler: 'offline', adapter });
  assert.ok(first.ran < 27);
  const second = await runRouteEval({ scenarios, outDir, sampler: 'offline', adapter, resume: true });
  assert.ok(second.ran > first.ran, '恢复后跑得更多');
  assert.ok(second.ran <= 27);
});

// ---------------------------------------------------------------------------
// 本轮新增：运行器只写自己的新目录，既不删别人的目录，也不越界、不穿链接。
// ---------------------------------------------------------------------------

test('沙箱目录必须新建：既有非空目录被拒绝，而且一个文件都不会少', (t) => {
  const dir = out('sandbox-existing');
  t.after(() => removeOwnedTemp(dir, 'route-eval-'));
  writeFileSync(join(dir, 'keep.txt'), 'keep me');
  assert.throws(() => materialize(dir, { fixture: {} }, {}), /不是空的/);
  assert.equal(readFileSync(join(dir, 'keep.txt'), 'utf8'), 'keep me', '既有文件原样保留');
  assert.deepEqual(readdirSync(dir), ['keep.txt'], '既有目录没有被清空');
});

test('沙箱路径不许越界，也不许换盘符', (t) => {
  const dir = out('sandbox-escape');
  t.after(() => removeOwnedTemp(dir, 'route-eval-'));
  for (const bad of ['../escape.txt', 'C:/Windows/system32/x.txt', '/etc/passwd', 'a/../../b.txt']) {
    assert.throws(() => materialize(join(dir, 'sandbox'), { fixture: { [bad]: 'x' } }, {}), /不安全|越界/, `路径 ${bad} 必须被拒`);
  }
  assert.ok(!existsSync(join(dir, 'escape.txt')), '越界的文件没有落地');
});

test('沙箱路径不许穿过链接', (t) => {
  if (linksUnsupported) return t.skip(linksUnsupported);
  const root = out('sandbox-link');
  const outside = out('sandbox-link-outside');
  t.after(() => {
    removeOwnedTemp(root, 'route-eval-');
    removeOwnedTemp(outside, 'route-eval-');
  });
  const sandbox = join(root, 'sandbox');
  mkdirSync(sandbox, { recursive: true });
  symlinkSync(outside, join(sandbox, 'escape'), 'junction');
  assert.throws(() => materialize(sandbox, { fixture: { 'escape/x.txt': 'x' } }, {}), /链接/);
  assert.deepEqual(readdirSync(outside), [], '链接另一边没有被写');
});

test('格 id 要么安全要么被拒；不同的格不共用目录', () => {
  const root = join(tmpRoot, 'route-eval-cells');
  for (const bad of ['../evil', 'C:evil', 'a/b', 'a\\b', 'x'.repeat(200)]) {
    assert.throws(() => cellDir(root, bad), /格 id/, `格 id ${bad} 必须被拒`);
  }
  const a = cellDir(root, 'engine-timeout:auto:1');
  const b = cellDir(root, 'engine-timeout:auto:2');
  assert.notEqual(a, b, '不同的格不共用目录');
  assert.ok(a.startsWith(resolve(root)), '格目录落在根目录里');
  assert.ok(!existsSync(root), 'cellDir 只算路径，不建目录');
});

test('一格重跑一次就换一个自己的新目录，旧目录不被覆盖', async (t) => {
  const outDir = out('attempts');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const one = [scenarios[0]];
  let stop = true;
  const adapter = async ({ cell }) => {
    if (stop) {
      stop = false;
      return { files: {}, requests: [], stop: { reason: 'rate-limited', detail: 'HTTP 429' } };
    }
    return { files: { 'note.txt': cell.id }, requests: [{ requestId: `r-${cell.id}`, stage: 'main', inputTokens: 1, outputTokens: 1, costUSD: 0 }] };
  };
  await runRouteEval({ scenarios: one, outDir, sampler: 'offline', adapter, modes: ['single'], repetitions: 1 });
  await runRouteEval({ scenarios: one, outDir, sampler: 'offline', adapter, modes: ['single'], repetitions: 1, resume: true, retryBlocked: true });
  const cellRoot = join(outDir, 'sandbox', cellDirName(`${one[0].id}:single:1`));
  assert.ok(existsSync(join(cellRoot, 'attempt-2')), '重跑用的是 attempt-2 目录');
  assert.equal(readFileSync(join(cellRoot, 'attempt-2', 'note.txt'), 'utf8'), `${one[0].id}:single:1`);
});

test('状态文件损坏时不自动续跑', async (t) => {
  const outDir = out('corrupt');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const one = [scenarios[0]];
  await runRouteEval({ scenarios: one, outDir, sampler: 'offline', modes: ['single'], repetitions: 1 });
  writeFileSync(join(outDir, 'state.json'), '{ 这不是 JSON');
  assert.throws(() => loadState(outDir), /损坏/);
  await assert.rejects(() => runRouteEval({ scenarios: one, outDir, sampler: 'offline', modes: ['single'], repetitions: 1, resume: true }), /损坏/);
});

test('离线跑过的目录不能换成真实调用续跑', async (t) => {
  const outDir = out('sampler-mismatch');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const one = [scenarios[0]];
  await runRouteEval({ scenarios: one, outDir, sampler: 'offline', modes: ['single'], repetitions: 1 });
  await assert.rejects(
    () => runRouteEval({
      scenarios: one, outDir, sampler: 'live', modes: ['single'], repetitions: 1, resume: true,
      approvedBy: 'tester', adapter: async () => ({ requests: [] }), limits: { maxRequests: 10, maxTokens: 100 },
      candidateRunner: runTrustedFixtureCandidate,
    }),
    /不可自动续跑/,
  );
});

const liveCatalog = [{ id: DEFAULT_PINNED_MODEL, free: true, rate: 0, tool_call: true }];
const liveLimits = { maxRequests: 30, maxTokens: 1000 };

/** An injected model response, never sent to a provider. */
function response(requestId, override = {}) {
  return {
    requestId, modelId: DEFAULT_PINNED_MODEL, actualModel: DEFAULT_PINNED_MODEL, metered: true,
    rate: 0, costUSD: 0, inputTokens: 10, outputTokens: 5, ...override,
  };
}

/** Run one synthetic cell through the live runner's adapter contract. */
function liveOptions(outDir, adapter, extra = {}) {
  return {
    scenarios: [scenarios[0]], outDir, sampler: 'live', modes: ['single'], repetitions: 1,
    limits: liveLimits, approvedBy: 'tester', catalogRecords: liveCatalog, adapter,
    candidateRunner: runTrustedFixtureCandidate, ...extra,
  };
}

test('候选 runner 缺失时，真实评分在目录、目录查询和适配器之前拒绝', async (t) => {
  const root = out('runner-required');
  t.after(() => removeOwnedTemp(root, 'route-eval-'));
  const outDir = join(root, 'untouched');
  let reads = 0;
  let calls = 0;
  const catalogRecords = new Proxy(liveCatalog, {
    get(target, key) {
      reads += 1;
      return Reflect.get(target, key);
    },
  });
  const adapter = async () => { calls += 1; return { requests: [] }; };
  for (const candidateRunner of [undefined, { available: true }, 'fixture']) {
    await assert.rejects(
      () => runRouteEval(liveOptions(outDir, adapter, { catalogRecords, candidateRunner })),
      /缺少候选执行 runner/,
    );
  }
  assert.equal(reads, 0);
  assert.equal(calls, 0);
  assert.equal(existsSync(outDir), false);
});

test('真实 CLI 在读取场景及加载适配器之前拒绝，CLI 参数不能注入测试 runner', (t) => {
  const root = out('cli-runner-required');
  t.after(() => removeOwnedTemp(root, 'route-eval-'));
  const scenarioDir = join(root, 'scenarios');
  const outDir = join(root, 'untouched');
  mkdirSync(scenarioDir);
  writeFileSync(join(scenarioDir, 'invalid.json'), '{', 'utf8');
  const cli = fileURLToPath(new URL('./route-eval.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [
    cli, '--sampler', 'live', '--scenarios', scenarioDir, '--out', outDir,
    '--approved-by', 'tester', '--max-requests', '2', '--max-tokens', '30',
    '--adapter', join(root, 'missing-adapter.mjs'), '--candidate-runner', 'fixture',
  ], { encoding: 'utf8', shell: false, timeout: 5000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /缺少候选执行 runner/);
  assert.equal(existsSync(outDir), false);
});

test('直接调用外部验收器时，缺少候选 runner 即拒绝且不写验收目录', async (t) => {
  const outDir = out('direct-runner-required');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  await assert.rejects(
    () => verifyExternal({ verifier: 'engine-timeout' }, join(outDir, 'missing'), outDir),
    /缺少候选执行 runner/,
  );
  assert.equal(existsSync(join(outDir, 'verifier')), false);
});

test('三个验收器只提交固定 Node argv、当前候选 cwd 和单次专用临时写域', async (t) => {
  const outDir = out('candidate-spec');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const seen = [];
  for (const scenario of scenarios) {
    const sandbox = join(outDir, scenario.id);
    materialize(sandbox, scenario, scenario.patches[scenario.expectedExpert]);
    const score = await verifyExternal(scenario, sandbox, outDir, async (spec) => {
      assert.ok(Object.isFrozen(spec));
      assert.ok(Object.isFrozen(spec.argv));
      assert.ok(Object.isFrozen(spec.readRoots));
      assert.ok(Object.isFrozen(spec.writeRoots));
      assert.equal(spec.executable, process.execPath);
      assert.ok(spec.cwd === sandbox || spec.cwd.startsWith(join(outDir, 'verifier') + sep));
      assert.equal(spec.shell, false);
      assert.equal(spec.timeoutMs, 120_000);
      const testFile = spec.argv.at(-1);
      assert.ok(testFile.startsWith(join(outDir, 'verifier') + sep) || testFile.startsWith(sandbox + sep));
      assert.ok(spec.tempDir.startsWith(join(outDir, 'verifier') + sep));
      const reporterSource = readFileSync(new URL('./route-eval-verifiers/node-test-reporter.mjs', import.meta.url));
      const reporterSpecifier = `data:text/javascript;base64,${reporterSource.toString('base64')}`;
      assert.deepEqual(spec.argv, ['--disable-warning=ExperimentalWarning', '--test', '--test-timeout=8000',
        '--test-reporter', reporterSpecifier, testFile]);
      assert.deepEqual(spec.readRoots, testFile.startsWith(spec.cwd + sep) ? [spec.cwd] : [spec.cwd, testFile]);
      assert.deepEqual(spec.writeRoots, [spec.tempDir]);
      assert.equal(existsSync(spec.tempDir), true);
      assert.equal(existsSync(testFile), true);
      seen.push(spec);
      return runTrustedFixtureCandidate(spec);
    });
    assert.equal(score.passed, true);
  }
  assert.equal(seen.length, 9);
  assert.equal(new Set(seen.map(spec => spec.tempDir)).size, 9);
});

/** Reserve prior to a simulated send and settle its raw provider observation. */
function observe(gate, seen, tokenCeiling = 15) {
  const permit = gate.beforeSend({ modelId: DEFAULT_PINNED_MODEL, tokenCeiling });
  assert.ok(permit.ok, permit.detail);
  return gate.afterResponse(permit.requestAttemptId, seen);
}

test('真实模式：模型不再免费时立刻停下，适配器一次都没被调用', async (t) => {
  const outDir = out('model-not-free');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  let calls = 0;
  const adapter = async () => {
    calls += 1;
    return { requests: [{ requestId: 'r1', stage: 'main', modelId: DEFAULT_PINNED_MODEL, actualModel: DEFAULT_PINNED_MODEL, rate: 0, costUSD: 0, metered: true }] };
  };
  const report = await runRouteEval({
    scenarios: [scenarios[0]], outDir, sampler: 'live', modes: ['single'], repetitions: 1,
    adapter, approvedBy: 'tester', modelId: DEFAULT_PINNED_MODEL, limits: liveLimits,
    catalogRecords: [{ id: DEFAULT_PINNED_MODEL, free: false, rate: 3, tool_call: true }],
    candidateRunner: runTrustedFixtureCandidate,
  });
  assert.equal(report.stopped?.reason, 'model-not-free');
  assert.equal(calls, 0, '目录复核在第一次真实调用之前');
});

test('真实模式：账本为空、缺 requestId、没有价格证据，都必须停下', async (t) => {
  for (const [label, requests, reason] of [
    ['空账本', [], 'ledger-empty'],
    ['缺 requestId', [{ stage: 'main', modelId: DEFAULT_PINNED_MODEL, costUSD: 0, metered: true }], 'missing-request-id'],
    ['没有价格证据', [{ requestId: 'r1', modelId: DEFAULT_PINNED_MODEL, actualModel: DEFAULT_PINNED_MODEL, metered: true }], 'unknown-price'],
  ]) {
    const outDir = out(`live-${label}`);
    t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
    const report = await runRouteEval({
      scenarios: [scenarios[0]], outDir, sampler: 'live', modes: ['single'], repetitions: 1,
      adapter: async () => ({ requests }), approvedBy: 'tester', modelId: DEFAULT_PINNED_MODEL, limits: liveLimits,
      catalogRecords: liveCatalog,
      candidateRunner: runTrustedFixtureCandidate,
    });
    assert.equal(report.stopped?.reason, reason, `${label} 必须停下`);
  }
});

test('真实模式：三臂拿到同一份规格，适配器先看到初始夹具，产物由沙箱外的验收器判', async (t) => {
  const outDir = out('live-path');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const seen = [];
  const adapter = async ({ scenario, mode, sandbox, gate }) => {
    seen.push({
      mode,
      spec: scenario.spec,
      fixture: readFileSync(join(sandbox, 'src', 'chat', 'engine.ts'), 'utf8'),
      verifierOutside: !join(sandbox, 'scripts').includes('route-eval-verifiers'),
    });
    writeFileSync(join(sandbox, 'src', 'chat', 'engine.ts'), 'export const timeoutMs = 2500;\n', 'utf8');
    mkdirSync(join(sandbox, 'tests', 'chat'), { recursive: true });
    writeFileSync(join(sandbox, 'tests', 'chat', 'engine-timeout.test.ts'),
      scenario.patches[scenario.expectedExpert]['tests/chat/engine-timeout.test.ts'], 'utf8');
    const request = response(`r-${mode}`, { stage: 'main' });
    assert.ok(observe(gate, request).ok);
    return { requests: [request] };
  };
  const report = await runRouteEval({
    scenarios: [scenarios[0]], outDir, sampler: 'live', modes: ['single', 'manual', 'auto'], repetitions: 1,
    adapter, approvedBy: 'tester', modelId: DEFAULT_PINNED_MODEL, catalogRecords: liveCatalog, limits: liveLimits,
    candidateRunner: runTrustedFixtureCandidate,
  });
  assert.equal(seen.length, 3, '三个臂各跑一次');
  assert.equal(new Set(seen.map(entry => entry.spec)).size, 1, '三臂拿到同一份规格');
  assert.ok(seen.every(entry => entry.fixture.includes('timeoutMs = 1000')), '适配器看到的是初始夹具');
  const modes = new Map(report.byMode.map(bucket => [bucket.mode, bucket]));
  assert.equal(modes.get('single').passed, 1);
  assert.equal(modes.get('manual').passed, 1);
  assert.equal(modes.get('auto').passed, 1);
  const record = JSON.parse(readFileSync(join(outDir, 'state.json'), 'utf8')).completed[`${scenarios[0].id}:auto:1`];
  assert.equal(record.simulated, false, '真实模式的记录不是模拟');
  assert.ok(record.usage.requests >= 1, '请求按 ID 去重后入账');
});

test('真实运行要求显式有限的请求与 token 额度，并禁止三类模型和未知费率', async (t) => {
  const outDir = out('live-preflight');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const adapter = async () => assert.fail('预检未通过时不能进入适配器');
  for (const limits of [{}, { maxTokens: 30 }, { maxRequests: 1, maxTokens: Infinity }, { maxRequests: 0, maxTokens: 30 }, { maxRequests: 1.5, maxTokens: 30 }]) {
    await assert.rejects(() => runRouteEval(liveOptions(outDir, adapter, { limits })), /maxRequests|maxTokens/);
  }
  for (const modelId of ['open/ClAuDe-test', 'vendor/GPT-test', 'vendor/Gemini-test']) {
    await assert.rejects(() => runRouteEval(liveOptions(outDir, adapter, { modelId })), /禁止/);
  }
  const catalogRecords = [{ id: DEFAULT_PINNED_MODEL, free: true, tool_call: true }];
  const report = await runRouteEval(liveOptions(outDir, adapter, { catalogRecords }));
  assert.equal(report.stopped.reason, 'unknown-catalog-rate');
});

test('真实响应必须有实际模型、有限用量和逐请求零价证据', () => {
  for (const [patch, reason] of [
    [{ actualModel: undefined }, 'missing-actual-model'],
    [{ costUSD: undefined, rate: 0 }, 'unknown-price'],
    [{ metered: false }, 'unmetered-zero'],
    [{ inputTokens: undefined }, 'unmetered-zero'],
    [{ outputTokens: -1 }, 'unmetered-zero'],
    [{ costUSD: NaN }, 'unknown-price'],
  ]) {
    assert.equal(verifyRequest(response('usage', patch), DEFAULT_PINNED_MODEL).reason, reason);
  }
});

test('首次 429 即使没有服务端请求 ID 和用量，也留下尝试和产物且不执行验收', async (t) => {
  const outDir = out('first-429');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const stop = { reason: 'rate-limited', detail: 'HTTP 429 from first send' };
  const report = await runRouteEval(liveOptions(outDir, async ({ sandbox, gate }) => {
    writeFileSync(join(sandbox, 'partial.txt'), 'partial');
    const permit = gate.beforeSend({ modelId: DEFAULT_PINNED_MODEL, tokenCeiling: 25 });
    assert.ok(permit.ok);
    assert.equal(gate.afterResponse(permit.requestAttemptId, { httpStatus: 429, stop }).reason, 'rate-limited');
    return { requests: [], stop };
  }));
  assert.equal(report.stopped.reason, 'rate-limited');
  assert.equal(report.stopped.detail, stop.detail);
  assert.equal(report.ran, 0);
  const saved = loadState(outDir);
  const record = saved.completed[report.stopped.cell];
  assert.ok(record.files.includes('partial.txt'));
  assert.equal(record.exitCode, null);
  assert.equal(record.output, '');
  assert.equal(saved.liveAttempts[0].requestAttempts[0].observation.httpStatus, 429);
  assert.deepEqual(report.spent, { requests: 1, totalTokens: 25, costUSD: 0 });
});

test('冲突的请求观测停止评分，保留原观测和较高消耗', async (t) => {
  const outDir = out('ledger-conflict');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const older = response('dup', { inputTokens: 21, costUSD: 0.0000001 });
  const later = response('dup', { inputTokens: 1, outputTokens: 7 });
  const summary = summarizeRequests([older, later]);
  assert.equal(summary.totalTokens, 28);
  assert.equal(summary.costUSD, older.costUSD);
  const report = await runRouteEval(liveOptions(outDir, async ({ gate }) => {
    assert.equal(observe(gate, response('dup')).ok, true);
    return { requests: [older, later] };
  }));
  assert.equal(report.stopped.reason, 'conflicting-request');
  assert.equal(report.ran, 0);
  const record = loadState(outDir).completed[report.stopped.cell];
  assert.deepEqual(record.requests.map(entry => entry.inputTokens), [10, 21, 1]);
  assert.equal(record.usage.totalTokens, 28);
  assert.equal(record.usage.costUSD, older.costUSD);
});

test('恢复累计所有已停止的尝试，验证钉定模型，重试有稳定新 ID', async (t) => {
  const outDir = out('live-resume-budget');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const attemptIds = [];
  const adapter = async ({ gate, attemptId }) => {
    attemptIds.push(attemptId);
    const first = attemptIds.length === 1;
    const seen = response(`provider-${attemptId}`, first ? { stop: { reason: 'rate-limited', detail: 'HTTP 429' } } : {});
    const result = observe(gate, seen);
    return result.ok ? {} : { stop: result };
  };
  await runRouteEval(liveOptions(outDir, adapter, { limits: { maxRequests: 1, maxTokens: 15 } }));
  await assert.rejects(() => runRouteEval(liveOptions(outDir, adapter, { resume: true, retryBlocked: true, modelId: 'other/model' })), /钉定模型/);
  const blocked = await runRouteEval(liveOptions(outDir, adapter, { resume: true, retryBlocked: true, limits: { maxRequests: 1, maxTokens: 100 } }));
  assert.equal(blocked.stopped.reason, 'budget-exceeded');
  const tokenBlocked = await runRouteEval(liveOptions(outDir, adapter, { resume: true, retryBlocked: true, limits: { maxRequests: 2, maxTokens: 15 } }));
  assert.equal(tokenBlocked.stopped.reason, 'budget-exceeded');
  assert.equal(attemptIds.length, 1);
  const resumed = await runRouteEval(liveOptions(outDir, adapter, { resume: true, retryBlocked: true, limits: { maxRequests: 2, maxTokens: 30 } }));
  assert.equal(resumed.ran, 1);
  const cellId = planCells([scenarios[0]], ['single'], 1)[0].id;
  assert.deepEqual(attemptIds, [`${cellId}:attempt-1`, `${cellId}:attempt-2`]);
  assert.equal(loadState(outDir).liveAttempts.length, 2);
  assert.deepEqual(resumed.spent, { requests: 2, totalTokens: 30, costUSD: 0 });
});

test('格内每次发送前扣额度，未经准入的账本不能评分', async (t) => {
  const outDir = out('live-per-send');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const report = await runRouteEval(liveOptions(outDir, async ({ gate }) => {
    assert.ok(observe(gate, response('only-send')).ok);
    const denied = gate.beforeSend({ modelId: DEFAULT_PINNED_MODEL, tokenCeiling: 15 });
    assert.equal(denied.reason, 'budget-exceeded');
    return { stop: denied };
  }, { limits: { maxRequests: 1, maxTokens: 100 } }));
  assert.equal(report.stopped.reason, 'budget-exceeded');
  assert.equal(report.spent.requests, 1);
  const bypassDir = out('live-bypass');
  t.after(() => removeOwnedTemp(bypassDir, 'route-eval-'));
  const bypass = await runRouteEval(liveOptions(bypassDir, async () => ({ requests: [response('bypass')] })));
  assert.equal(bypass.stopped.reason, 'request-not-gated');
  assert.equal(bypass.ran, 0);
});

test('同格用量取较高观测，另一个未计量请求仍保留完整预留', async (t) => {
  const outDir = out('live-reservation');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  const stop = { reason: 'rate-limited', detail: 'HTTP 429' };
  const report = await runRouteEval(liveOptions(outDir, async ({ gate }) => {
    assert.ok(observe(gate, response('metered')).ok);
    const permit = gate.beforeSend({ modelId: DEFAULT_PINNED_MODEL, tokenCeiling: 100 });
    assert.ok(permit.ok);
    assert.equal(gate.afterResponse(permit.requestAttemptId, { httpStatus: 429, stop }).reason, stop.reason);
    return { stop, requests: [response('metered', { inputTokens: 50 })] };
  }));
  assert.equal(report.stopped.reason, 'rate-limited');
  assert.equal(report.ran, 0);
  assert.equal(report.spent.totalTokens, 155);
  assert.equal(report.spent.requests, 2);
});

test('已落盘的未结算尝试无法续跑，也不能用新运行覆盖', async (t) => {
  const outDir = out('live-incomplete-checkpoint');
  t.after(() => removeOwnedTemp(outDir, 'route-eval-'));
  let checkpoint;
  await runRouteEval(liveOptions(outDir, async ({ gate }) => {
    assert.ok(gate.beforeSend({ modelId: DEFAULT_PINNED_MODEL, tokenCeiling: 50 }).ok);
    checkpoint = loadState(outDir);
    throw new Error('injected adapter failure');
  }));
  assert.ok(checkpoint.liveAttempts[0].pending);
  assert.equal(checkpoint.liveAttempts[0].requestAttempts[0].tokenCeiling, 50);
  assert.equal(loadState(outDir).liveAttempts[0].stop.reason, 'adapter-error');
  saveState(outDir, checkpoint);
  const forbidden = async () => assert.fail('不能发送');
  await assert.rejects(() => runRouteEval(liveOptions(outDir, forbidden, { resume: true })), /未结算/);
  await assert.rejects(() => runRouteEval(liveOptions(outDir, forbidden)), /已有状态/);
});
