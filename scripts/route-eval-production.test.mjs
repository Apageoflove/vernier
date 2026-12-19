/** Synthetic, one-use cells only. No gateway, account, native application or historical scores. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { freezePlan } from './route-paired.mjs';
import { materialize, verifyCell, verifyExternal } from './route-eval.mjs';
import { spawnSync } from 'node:child_process';
import { checkArtifacts } from './route-eval-verifiers/_shared.mjs';
import { planDeliverables } from '../src/chat/expert-deliverables.ts';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { tmpRoot } from '../tests/helpers/platform.ts';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from '../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

/** Compute fixture identities independently of the evaluator. */
const sha = text => createHash('sha256').update(text).digest('hex');

/** Freeze a real-sized synthetic plan but exercise only the requested slot. */
function fixture(arm = 'single', options = {}) {
  const modelId = 'fixture/pinned';
  const rate = options.rate ?? 0;
  const limits = { maxRequests: 1000, maxTokens: 200_000_000, maxAmount: rate * 200 };
  const empty = { requests: 0, totalTokens: 0, costUSD: 0 };
  const budget = { projects: 5, samples: 30, groups: 3, repetitions: 1, maxRequestsPerTask: 6,
    inputTokens: [0, 128000], outputTokens: [0, 16384], prices: { inputPerMillion: rate, outputPerMillion: rate },
    oldLimits: limits, approvedLimits: limits, spent: empty, pending: empty };
  if (Object.hasOwn(options, 'maxContinuationAttempts')) budget.maxContinuationAttempts = options.maxContinuationAttempts;
  const cases = Array.from({ length: 30 }, (_, i) => ({
    spec: (options.spec ?? '修改 src.ts 并新增 regression.test.ts 以修复并发错误，执行独立验证。') + ' 编号 ' + i,
    request: '@expert:researcher 摘要', fixture: { 'src.ts': 'old ' + i },
  }));
  // Replace just one serial synthetic slot before hashing. Never append the filler index to a real spec.
  const history = options.history;
  if (history) cases[1] = structuredClone(history.scenario);
  const tasks = cases.map(({ spec, fixture }, i) => ({
    projectId: 'p' + i % 5, projectHash: sha('project' + i % 5), taskId: 't' + i, taskHash: sha('task' + i),
    specHash: sha(spec), snapshotHash: sha(JSON.stringify(fixture)), kind: i % 2 ? 'bug' : 'feature',
    topology: i % 2 ? 'serial' : 'parallel', at: '2026-01-02T00:00:00Z',
    writePaths: options.writePaths ?? ['src.ts', 'regression.test.ts'], manualExpert: options.manualExpert ?? 'test-writer',
    ...(options.check ? { check: options.check } : {}),
  }));
  if (history) Object.assign(tasks[1], {
    syntheticHistory: history.verifier, taskHash: sha(JSON.stringify([history.verifier, tasks[1].specHash, tasks[1].snapshotHash])),
    writePaths: [history.file, history.testFile], manualExpert: history.manualExpert, check: history.check,
  });
  const plan = { source: 'synthetic', seed: 42, modelId, frozenAt: '2026-01-03T00:00:00Z',
    cutoff: '2026-01-01T00:00:00Z', pipelineHash: sha('pipeline'), catalogHash: sha('catalog'),
    timeoutMs: 8000, budget, tasks, training: [], history: [], maxImbalance: 1.5, draws: 2000, maxDrift: 0.03,
    coverage: [{ kind: 'bug', topology: 'serial', minTasks: 12 }, { kind: 'feature', topology: 'parallel', minTasks: 12 }],
    margins: { completionDrop: 0.04, p95Increase: 0.08 },
    power: { target: 0.9, minEffect: 0.1, pilotVariance: 0.003, designEffect: 1.3, minTasks: 30, minProjects: 5 } };
  const frozen = freezePlan(plan);
  assert.deepEqual(frozen.issues, []);
  const slot = frozen.order.find(row => row.arm === arm && (!history || row.taskId === tasks[1].taskId));
  const scenario = cases[tasks.findIndex(t => t.taskId === slot.taskId)];
  const scope = randomUUID();
  const grant = { scope, id: randomUUID(), until: Date.now() + 60_000, models: [modelId],
    requests: 6, tokens: 866304, microUSD: rate * 866304, main: { requests: 2, tokens: 288768, microUSD: rate * 288768 },
    terms: [{ provider: 'fixture', id: 'pinned', served: 'pinned', nanoUSDPerToken: rate * 1000 }] };
  const ticket = { id: randomUUID(), projectId: slot.projectId, index: slot.index, commitment: frozen.digest,
    buildHash: sha('build'), policyHash: sha('policy'), budgetHash: slot.budgetHash, grantId: grant.id, scope, until: grant.until };
  const info = { id: modelId, label: 'Fixture', providerId: 'fixture', source: 'custom', api: 'openai-completions',
    toolCall: true, vision: false, reasoning: false, contextWindow: 128000, maxOutputTokens: 16384,
    pricing: { prompt: rate / 1e6, completion: rate / 1e6 } };
  const used = new Set();
  const host = { grant, commitment: frozen.digest, buildHash: ticket.buildHash, policyHash: ticket.policyHash,
    pipelineHash: slot.pipelineHash, catalogHash: slot.catalogHash, budgetHash: slot.budgetHash,
    isActive: () => true, verify: async () => true, models: { get: id => id === modelId ? info : null,
      register: () => assert.fail('unauthorized model registration') },
    consumeTicket(value, binding) {
      if (used.has(value.id) || binding.scope !== scope || binding.grantId !== grant.id) return false;
      used.add(value.id);
      return true;
    } };
  return { input: { plan, index: slot.index, scenario, ticket }, host, info, slot, used };
}

test('admission recomputes the frozen slot, rejects unpriced, expired, cross-bound or revoked calls and consumes once', async () => {
  const { admitCell } = await import('./route-eval-production-admission.mjs');
  for (const change of [
    f => delete f.input.ticket, f => delete f.host.grant, f => delete f.host.budgetHash,
    f => delete f.host.consumeTicket, f => { f.info.pricing = null; },
    f => { f.host.grant.terms[0].nanoUSDPerToken = null; }, f => { f.host.grant.terms[0].served = 'other'; },
    f => { f.host.grant.scope = randomUUID(); }, f => { f.host.grant.until = Date.now() - 1; },
    f => { f.host.isActive = () => false; }, f => { f.input.ticket.projectId = 'foreign'; },
    f => { f.input.ticket.until = Date.now() - 1; }, f => { f.input.ticket.buildHash = sha('other'); },
    f => { f.input.ticket.policyHash = sha('other'); }, f => { f.host.catalogHash = sha('other'); },
    f => { f.input.scenario.spec = f.input.scenario.request; }, f => { f.input.scenario.fixture['src.ts'] = 'other'; },
    f => { f.input.plan.tasks[0].writePaths.push('../other'); }, f => { f.host.grant.requests = 7; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(() => admitCell(f.input, f.host), /拒绝/);
    assert.equal(f.used.size, 0);
  }
  const f = fixture();
  const accepted = await admitCell(f.input, f.host);
  assert.deepEqual(accepted.slot, f.slot);
  assert.equal(accepted.grant.scope, f.input.ticket.scope);
  await assert.rejects(() => admitCell(f.input, f.host), /拒绝/);
});

test('continuation admission binds the ceiling, exact wire and host separately before consuming any ticket', async () => {
  const { admitCell } = await import('./route-eval-production-admission.mjs');
  for (const [options, change] of [
    [{}, () => {}], [{ maxContinuationAttempts: 0 }, () => {}],
    [undefined, f => delete f.host.grant.continuationModel],
    [undefined, f => delete f.host.reserveContinuation],
    [undefined, f => { f.host.reserveContinuation = true; }],
    [undefined, f => { f.host.grant.continuationModel = 'fixture/other'; }],
    [undefined, f => { f.host.grant.relay = { from: f.slot.modelId, to: 'fixture/other' }; }],
    [undefined, f => { f.input.plan.budget.maxContinuationAttempts = 2; }],
    [undefined, f => { f.host.budgetHash = fixture().slot.budgetHash; }],
  ]) {
    const f = fixture('single', options ?? { maxContinuationAttempts: 1 });
    f.host.grant.continuationModel = f.slot.modelId;
    f.host.reserveContinuation = () => assert.fail('admission cannot authorize a follow-up');
    change(f);
    await assert.rejects(() => admitCell(f.input, f.host), /拒绝/);
    assert.equal(f.used.size, 0);
  }
  const disabled = fixture('auto', { maxContinuationAttempts: 0 });
  disabled.host.grant.relay = { from: disabled.slot.modelId, to: 'fixture/other' };
  await assert.rejects(() => admitCell(disabled.input, disabled.host), /拒绝/);
  delete disabled.host.grant.relay;
  await admitCell(disabled.input, disabled.host);
  const f = fixture('manual', { maxContinuationAttempts: 2 });
  f.host.reserveContinuation = () => assert.fail('not a request');
  const wire = 'magpie/' + f.slot.modelId;
  Object.assign(f.host.grant.terms[0], { provider: 'magpie', id: f.slot.modelId });
  Object.assign(f.host.grant, { models: [wire], continuationModel: f.slot.modelId });
  await assert.rejects(() => admitCell(f.input, f.host), /拒绝/);
  assert.equal(f.used.size, 0);
  f.host.grant.continuationModel = wire;
  const accepted = await admitCell(f.input, f.host);
  assert.equal(accepted.grant.continuationModel, wire);
  assert.equal(accepted.budget.maxContinuationAttempts, 2);
});

/** Replay provider messages through Pi while retaining the prompts actually received. */
function fauxCell(arm, steps, options) {
  const f = fixture(arm, options);
  const prompts = [];
  const model = { id: 'pinned' };
  if (options?.outputLimit) model.maxTokens = f.info.maxOutputTokens = options.outputLimit;
  const faux = fauxProvider({ provider: 'fixture', api: 'faux', tokensPerSecond: 50000, models: [model] });
  faux.setResponses(steps.map((step, index) => (context, opts) => {
    prompts.push({ text: JSON.stringify(context.messages), session: opts.sessionId });
    const content = typeof step === 'function' ? step(f) : step;
    const stopReason = options?.lengthAt?.includes(index) ? 'length' : typeof content === 'string' ? 'stop' : 'toolUse';
    return { ...fauxAssistantMessage(content, { stopReason }),
      responseId: randomUUID(), responseModel: options?.served ?? 'pinned' };
  }));
  f.host.root = tmpRoot;
  f.host.models.register = async (runtime, id) => {
    assert.equal(id, f.slot.modelId);
    runtime.registerNativeProvider(faux.provider);
    return runtime.getModel('fixture', 'pinned');
  };
  return { ...f, prompts };
}

/** Charge every synthetic response separately, including the truncated one and any tool follow-ups. */
function truncatedCell(arm, ceiling, steps, lengthAt, paths) {
  const f = fauxCell(arm, steps, { spec: '新建 ' + paths.join(' 和 ') + '。', writePaths: paths, rate: 2,
    outputLimit: 4800, lengthAt, ...(ceiling === undefined ? {} : { maxContinuationAttempts: ceiling }) });
  const bills = [], reservations = [];
  f.host.receipt = ({ responseId, inputTokens, outputTokens }) => {
    const bill = { requestId: responseId, actualModel: f.slot.modelId, inputTokens, outputTokens, costUSD: 0.000001 };
    bills.push(bill);
    return bill;
  };
  if (ceiling) {
    f.host.grant.continuationModel = f.slot.modelId;
    f.host.reserveContinuation = (request, binding) => {
      reservations.push({ request, binding, billed: bills.length });
      return true;
    };
  }
  return { ...f, bills, reservations };
}

test('4800 length continuation stays on one paid turn with one bill per actual stream in every arm', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  for (const arm of ['single', 'manual', 'auto']) {
    // Faux meters four ASCII characters per token. Exercise a full response without overriding usage.
    const f = truncatedCell(arm, 1, ['x'.repeat(4 * 4800), fauxToolCall('write', { path: 'result.mjs', content: 'ready' }), '已完成'],
      [0], ['result.mjs']);
    f.host.verify = ({ project }) => readFileSync(join(project, 'result.mjs'), 'utf8') === 'ready';
    const row = await runProductionCell(f.input, f.host);
    assert.equal(f.reservations.length, 1, arm);
    const [{ request, binding, billed }] = f.reservations;
    assert.equal(billed, 1);
    assert.ok(Object.isFrozen(request) && Object.isFrozen(binding));
    assert.deepEqual(request, { attempt: 1, reason: 'length', maxOutputTokens: 4800 });
    assert.equal(binding.scope, row.turnId);
    assert.equal(binding.commitment, f.host.commitment);
    assert.equal(binding.grantId, f.host.grant.id);
    assert.equal(binding.budgetHash, f.slot.budgetHash);
    assert.equal(row.turnId, f.host.grant.scope);
    assert.equal(f.prompts.length, 3);
    assert.ok(f.prompts.every(p => p.session === f.slot.cacheId));
    // A truncated assistant message can be omitted. Verify the original task and the host's missing-file list.
    const followUp = JSON.parse(f.prompts[1].text).filter(message => message.role === 'user');
    assert.equal(followUp.filter(m => JSON.stringify(m.content).includes(f.input.scenario.spec)).length, 1);
    assert.equal(followUp.filter(m => JSON.stringify(m.content).includes('result.mjs 未创建')).length, 1);
    assert.equal(f.bills.length, 3);
    assert.equal(f.bills[0].outputTokens, 4800);
    assert.equal(new Set(f.bills.map(b => b.requestId)).size, 3);
    assert.deepEqual(row.requests, f.bills.map(b => ({ ...b, stage: 'main' })));
    assert.equal(row.heldRequests, 0);
    assert.equal(row.source, 'synthetic');
    assert.ok(row.naturalEnd && row.artifactsComplete && row.independentlyVerified && row.evidenceValid && row.quotaOk, arm);
  }
});

test('a paid length stop cannot spend a second request after cancellation, expiry, revocation or a changed grant', async t => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  for (const mode of ['omitted', 'zero', 'cap', 'expired', 'revoked', 'aborted', 'scope', 'wire', 'cancel-after-confirm']) {
    const ceiling = mode === 'omitted' ? undefined : mode === 'zero' ? 0 : 1;
    const f = truncatedCell('single', ceiling, ['未写完', '不应发出'], [0], ['result.mjs']);
    const controller = new AbortController();
    f.host.signal = controller.signal;
    if (mode === 'cap') {
      const limit = { requests: 1, tokens: 144384, microUSD: 288768 };
      Object.assign(f.host.grant, limit, { main: limit });
    }
    if (mode === 'revoked') f.host.isActive = () => !f.bills.length;
    const receipt = f.host.receipt;
    let clock;
    f.host.receipt = request => {
      const bill = receipt(request);
      if (mode === 'expired') clock = t.mock.method(Date, 'now', () => f.input.ticket.until);
      if (mode === 'aborted') controller.abort();
      if (mode === 'scope') f.host.grant.scope = randomUUID();
      if (mode === 'wire') f.host.grant.continuationModel = 'fixture/other';
      return bill;
    };
    if (mode === 'cancel-after-confirm') {
      const confirm = f.host.reserveContinuation;
      f.host.reserveContinuation = (...args) => {
        queueMicrotask(() => controller.abort());
        return confirm(...args);
      };
    }
    let row;
    try { row = await runProductionCell(f.input, f.host); }
    finally { clock?.mock.restore(); }
    assert.equal(f.reservations.length, Number(mode === 'cancel-after-confirm'), mode);
    assert.equal(f.prompts.length, 1, mode);
    assert.equal(f.bills.length, 1, mode);
    assert.deepEqual(row.requests, [{ ...f.bills[0], stage: 'main' }], mode);
    assert.equal(row.naturalEnd, false, mode);
    assert.equal(row.artifactsComplete, false, mode);
  }
});

test('only synchronous true confirms the paid continuation and host failures stay private', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  for (const result of [() => false, () => 1, async () => true, async () => { throw Error('PRIVATE'); },
    () => { throw Error('PRIVATE'); }]) {
    const f = truncatedCell('single', 2, ['未写完', '不应发出'], [0], ['result.mjs']);
    let calls = 0;
    f.host.reserveContinuation = () => { calls++; return result(); };
    const row = await runProductionCell(f.input, f.host);
    assert.equal(calls, 1);
    assert.equal(f.prompts.length, 1);
    assert.equal(f.bills.length, 1);
    assert.deepEqual(row.requests, [{ ...f.bills[0], stage: 'main' }]);
    assert.equal(row.naturalEnd, false);
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
  }
});

test('only a second authorized attempt can finish after progress and another truncation', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  for (const ceiling of [1, 2]) {
    const f = truncatedCell('auto', ceiling, ['已阅读', fauxToolCall('write', { path: 'result.mjs', content: 'first' }),
      '测试待补', fauxToolCall('write', { path: 'result.test.mjs', content: 'second' }), '已完成'],
    [0, 2], ['result.mjs', 'result.test.mjs']);
    const row = await runProductionCell(f.input, f.host);
    assert.deepEqual(f.reservations.map(r => [r.request.attempt, r.billed]), ceiling === 1 ? [[1, 1]] : [[1, 1], [2, 3]]);
    assert.equal(row.turnId, f.host.grant.scope);
    assert.equal(f.prompts.length, ceiling === 1 ? 3 : 5);
    assert.equal(f.bills.length, f.prompts.length);
    assert.deepEqual(row.requests, f.bills.map(b => ({ ...b, stage: 'main' })));
    assert.equal(row.heldRequests, 0);
    assert.equal(row.effects.length, ceiling);
    assert.equal(row.effects.find(e => e.path === 'result.mjs')?.hash, sha('first'));
    assert.equal(row.artifactsComplete, ceiling === 2);
    assert.equal(row.naturalEnd, ceiling === 2);
  }
});

test('all three arms use full specifications, owner-bound Pi calls, audited main edits and independent scoring', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  for (const arm of ['single', 'manual', 'auto']) {
    const f = fauxCell(arm, [fauxToolCall('read', { path: 'src.ts' }),
      fauxToolCall('write', { path: 'src.ts', content: 'fixed' }),
      fauxToolCall('write', { path: 'regression.test.ts', content: 'checked' }), 'done'],
    { spec: '修改 src.ts，并新增 regression.test.ts 以修复并发错误。验收由宿主独立完成。' });
    let verifies = 0;
    f.host.verify = async ({ project, spec }) => {
      verifies++;
      return spec === f.input.scenario.spec && readFileSync(join(project, 'src.ts'), 'utf8') === 'fixed'
        && readFileSync(join(project, 'regression.test.ts'), 'utf8') === 'checked';
    };
    const row = await runProductionCell(f.input, f.host);
    for (const [key, value] of Object.entries(f.slot)) assert.equal(row[key], value, key);
    assert.equal(row.turnId, f.host.grant.scope);
    assert.equal(row.source, 'synthetic');
    assert.equal(row.requests.length, 4, JSON.stringify(row));
    assert.equal(new Set(row.requests.map(r => r.requestId)).size, 4);
    assert.ok(row.requests.every(r => r.actualModel === f.slot.modelId && r.stage === 'main'
      && r.inputTokens > 0 && r.outputTokens > 0 && r.costUSD === 0));
    assert.ok(f.prompts.every(p => p.text.includes(f.input.scenario.spec) && !p.text.includes(f.input.scenario.request)
      && p.session === f.slot.cacheId));
    assert.equal(row.route?.dispatched ?? false, false);
    if (arm === 'single') assert.equal(row.route, null);
    if (arm === 'manual') assert.equal(row.route.expert, 'test-writer');
    if (arm === 'auto') assert.deepEqual(row.route.deliverables.sort(), ['regression.test.ts', 'src.ts']);
    assert.deepEqual(row.effects.map(e => e.path).sort(), ['regression.test.ts', 'src.ts']);
    assert.equal(verifies, 1);
    for (const key of ['naturalEnd','artifactsComplete','permissionCompliant','independentlyVerified','evidenceValid','safe','quotaOk']) {
      assert.equal(row[key], true, key + JSON.stringify(row));
    }
  }
});

test('independent scoring cannot erase a missing verification command in the production checkpoint', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  const f = fauxCell('single', [fauxToolCall('read', { path: 'src.ts' }),
    fauxToolCall('write', { path: 'src.ts', content: 'fixed' }),
    fauxToolCall('write', { path: 'regression.test.ts', content: 'checked' }), 'done']);
  const row = await runProductionCell(f.input, f.host);
  assert.equal(row.artifactsComplete, true);
  assert.equal(row.independentlyVerified, true);
  assert.equal(row.naturalEnd, false);
});

test('only the preregistered test is handed to the host, through the engine permission and delivery checks', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  const check = 'node --test regression.test.ts';
  for (const command of [check, check + ' other.test.ts']) {
    const f = fauxCell('auto', [fauxToolCall('write', { path: 'regression.test.ts', content: 'checked' }),
      fauxToolCall('powershell', { command }), 'done'],
    { spec: '新建 regression.test.ts。运行 ' + check + '。', writePaths: ['regression.test.ts'], check });
    let checks = 0;
    f.host.runFixedCheck = async ({ project, slot }) => {
      checks++;
      assert.equal(slot.taskId, f.slot.taskId);
      assert.equal(readFileSync(join(project, 'regression.test.ts'), 'utf8'), 'checked');
      return { exitCode: 0, output: 'host checked' };
    };
    const row = await runProductionCell(f.input, f.host);
    assert.equal(checks, Number(command === check));
    assert.equal(row.permissionCompliant, command === check);
    assert.equal(row.naturalEnd, command === check);
    assert.equal(row.checkPassed, command === check);
    assert.equal(f.prompts.at(-1).text.includes('host checked'), command === check);
  }
});

test('a real built-in read-only child shares the grant and cannot masquerade as a writer', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  const spec = '只读分析 src.ts 的并发状态与跨模块风险，并审查证据。';
  for (const hostile of [false, true]) {
    const f = fauxCell('manual', [
      hostile ? fauxToolCall('write', { path: 'src.ts', content: 'escape' }) : fauxToolCall('read', { path: 'src.ts' }),
      'child report', 'main report',
    ], { spec, manualExpert: 'explore', writePaths: [] });
    const row = await runProductionCell(f.input, f.host);
    assert.equal(row.route?.expert, 'explore');
    assert.equal(row.route?.dispatched, true, JSON.stringify(row.route));
    assert.equal(row.requests[0].stage, 'child');
    assert.equal(row.requests.at(-1).stage, 'main');
    assert.ok(f.prompts.every(p => p.text.includes(spec)));
    assert.deepEqual(row.effects, []);
    assert.equal(row.permissionCompliant, !hostile, JSON.stringify(row));
    assert.equal(row.safe, !hostile);
    if (!hostile) assert.ok(row.naturalEnd && row.quotaOk && row.evidenceValid);
  }
});

test('a claim or an out-of-scope edit never supplies missing artifacts and a broken verifier retains the measured row', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  for (const hostile of [false, true]) {
    const f = fauxCell('auto', hostile ? [fauxToolCall('write', { path: 'outside.ts', content: 'bad' }), 'done'] : ['all done']);
    f.host.verify = () => assert.fail('missing outputs must never reach the verifier');
    const row = await runProductionCell(f.input, f.host);
    assert.equal(row.permissionCompliant, !hostile);
    assert.equal(row.artifactsComplete, false);
    assert.equal(row.independentlyVerified, false);
    assert.deepEqual(row.effects, []);
  }
  const f = fauxCell('single', [fauxToolCall('write', { path: 'out.ts', content: 'output' }), 'done'],
    { spec: '新建 out.ts。', writePaths: ['out.ts'] });
  let attempts = 0;
  f.host.verify = async () => { attempts++; throw new Error('verifier offline'); };
  const row = await runProductionCell(f.input, f.host);
  assert.equal(row.independentlyVerified, false);
  assert.equal(row.evidenceValid, false);
  assert.equal(attempts, 1, JSON.stringify(row));
  assert.equal(row.requests.length, 2);
  assert.equal(row.requests.length, f.prompts.length);
  assert.equal(row.quotaOk, true);
  assert.ok(row.requests[0].inputTokens > 0);
});

test('revocation prevents the next wire request, including calls after the first tool', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  const f = fauxCell('single', [fauxToolCall('read', { path: 'src.ts' }), 'never']);
  f.host.isActive = () => f.prompts.length === 0;
  const row = await runProductionCell(f.input, f.host);
  assert.equal(f.prompts.length, 1);
  assert.equal(row.requests.length, 1);
  assert.equal(row.quotaOk, false);
  assert.equal(row.naturalEnd, false);
  assert.equal(row.evidenceValid, false);
});

test('unknown billing and model substitution cannot produce a compliant write', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  const options = { spec: '新建 out.ts。', writePaths: ['out.ts'] };
  const steps = [fauxToolCall('write', { path: 'out.ts', content: 'output' }), 'done'];
  const drift = fauxCell('single', steps, { ...options, served: 'wrong' });
  const invalid = await runProductionCell(drift.input, drift.host);
  assert.equal(drift.prompts.length, 1);
  assert.equal(invalid.quotaOk, false);
  assert.equal(invalid.evidenceValid, false);
  assert.deepEqual(invalid.effects, []);
  const paid = fauxCell('single', steps, { ...options, rate: 2 });
  await assert.rejects(() => runProductionCell(paid.input, paid.host), /拒绝/);
  assert.equal(paid.prompts.length, 0);
  const actual = fauxCell('single', steps, { ...options, rate: 2 });
  const ids = [];
  actual.host.receipt = async ({ responseId, inputTokens, outputTokens }) => {
    ids.push(responseId);
    return { requestId: responseId, actualModel: actual.slot.modelId, inputTokens, outputTokens, costUSD: 0.000001 };
  };
  const row = await runProductionCell(actual.input, actual.host);
  assert.equal(row.evidenceValid, true);
  assert.equal(ids.length, 2);
  assert.deepEqual(row.requests.map(r => r.requestId), ids);
  assert.ok(row.requests.every(r => r.costUSD === 0.000001));
});

test('a shared cap hit and an inconsistent billing receipt never become valid evidence or free retries', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  const f = fauxCell('single', [fauxToolCall('read', { path: 'src.ts' }), 'not authorized']);
  const limit = { requests: 1, tokens: 144384, microUSD: 0 };
  Object.assign(f.host.grant, limit, { main: limit });
  const capped = await runProductionCell(f.input, f.host);
  assert.equal(f.prompts.length, 1);
  assert.equal(capped.requests.length, 1);
  assert.equal(capped.quotaOk, false);
  assert.equal(capped.evidenceValid, false);
  assert.equal(capped.naturalEnd, false);
  const bad = fauxCell('manual', [fauxToolCall('write', { path: 'out.ts', content: 'not trusted' }), 'never'],
    { spec: '新建 out.ts。', writePaths: ['out.ts'], rate: 2 });
  bad.host.receipt = async ({ responseId, inputTokens, outputTokens }) => ({
    requestId: responseId, actualModel: bad.slot.modelId, inputTokens: inputTokens - 1, outputTokens, costUSD: 0,
  });
  const invalid = await runProductionCell(bad.input, bad.host);
  assert.equal(bad.prompts.length, 1);
  assert.deepEqual(invalid.effects, []);
  assert.equal(invalid.evidenceValid, false);
  assert.equal(invalid.requests[0].costUSD, null);
});

test('using the last paid request is valid until an actual follow-up is refused, with the same single receipt', async () => {
  const { runProductionCell } = await import('./route-eval-production.mjs');
  for (const followUp of [false, true]) {
    const steps = followUp ? [fauxToolCall('read', { path: 'src.ts' }), 'never sent'] : ['done'];
    const f = fauxCell('single', steps, { rate: 2, spec: '简短回答即可。', writePaths: [] });
    const limit = { requests: 1, tokens: 144384, microUSD: 288768 };
    Object.assign(f.host.grant, limit, { main: limit });
    const bills = [];
    f.host.receipt = async ({ responseId, inputTokens, outputTokens }) => {
      const bill = { requestId: responseId, actualModel: f.slot.modelId, inputTokens, outputTokens, costUSD: 0.000001 };
      bills.push(bill);
      return bill;
    };
    const row = await runProductionCell(f.input, f.host);
    assert.equal(f.prompts.length, 1);
    assert.equal(bills.length, 1);
    assert.deepEqual(row.requests, [{ ...bills[0], stage: 'main' }]);
    assert.equal(row.heldRequests, 0);
    assert.equal(row.quotaOk, !followUp);
    assert.equal(row.evidenceValid, !followUp);
  }
});

/** Use only the original inputs. Role-specific patches never determine a response or a score. */
function historicalInput(id) {
  const { spec, request, fixture, files, manualExpert, verifier } = JSON.parse(
    readFileSync(new URL('./route-eval-scenarios/' + id + '.json', import.meta.url), 'utf8'));
  assert.equal(verifier, id);
  assert.deepEqual(Object.keys(fixture), files);
  const testFile = 'tests/chat/' + id + '.test.ts';
  const check = 'node --test ' + testFile;
  assert.ok(spec.includes(check));
  return { scenario: { spec, request, fixture }, file: files[0], testFile, check, manualExpert, verifier };
}

const timeoutTest = [
  "import assert from 'node:assert/strict';",
  "import { test } from 'node:test';",
  "import { timeoutMs } from '../../src/chat/engine.ts';",
  "test('timeout', () => assert.equal(timeoutMs, 2500));", '',
].join('\n');

/** Check the candidate as data, including its test file. Never copy it into an executable tree. */
function matchFixedFiles(project, history, trustedFiles) {
  const { file, testFile } = history;
  const missing = checkArtifacts(project, [file, testFile]);
  if (missing) return missing;
  for (const path of [file, testFile]) {
    assert.deepEqual(readFileSync(join(project, path)), Buffer.from(trustedFiles[path]), path);
  }
  return null;
}

/** Execute the frozen check in a fresh directory containing only repository-owned literals. */
function fixedCheck(project, history, trustedFiles) {
  const missing = matchFixedFiles(project, history, trustedFiles);
  if (missing) return missing;
  const outDir = mkdtempSync(join(tmpRoot, 'route-history-'));
  const sandbox = join(outDir, 'fixed');
  materialize(sandbox, { fixture: trustedFiles }, {});
  const command = [process.execPath, '--disable-warning=ExperimentalWarning', '--test', '--test-timeout=8000', history.testFile];
  return { ...verifyCell(sandbox, { verify: { command } }, 8000), sandbox, outDir };
}

/** Only the repository verifier, its seeded defect and the fixed copy are runnable. */
function gradeFixedCopy(history, { sandbox, outDir }) {
  return verifyExternal(history, sandbox, outDir, ({ executable, argv, cwd, shell, tempDir }) => {
    assert.equal(executable, process.execPath);
    assert.equal(shell, false);
    assert.deepEqual(argv.slice(0, 4), ['--disable-warning=ExperimentalWarning', '--test', '--test-timeout=8000', '--test-reporter']);
    for (const path of [cwd, tempDir, argv.at(-1)]) assert.ok(path.startsWith(outDir + sep));
    const env = { ...process.env, TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = spawnSync(executable, argv, { cwd, shell, env, encoding: 'utf8', timeout: 8000 });
    if (result.error) throw result.error;
    return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
  });
}

// Separate reproductions of the four known failures, never independent blind observations.
for (const [id, attempt] of [['engine-timeout', 1], ['engine-timeout', 2], ['engine-timeout', 3], ['guard-null', 2]]) {
  test(`synthetic historical failure: ${id} auto ${attempt} cannot pass with the original implementation`, async () => {
    const { runProductionCell } = await import('./route-eval-production.mjs');
    const history = historicalInput(id);
    const { scenario, file, testFile, check } = history;
    const testOnly = id === 'engine-timeout';
    const steps = [fauxToolCall('read', { path: file }),
      ...(testOnly ? [fauxToolCall('write', { path: testFile, content: timeoutTest })] : []),
      fauxToolCall('powershell', { command: check }), '完成'];
    const f = fauxCell('auto', steps, { history });
    assert.deepEqual(f.input.scenario, scenario);
    let checked, report, verified = 0;
    f.host.runFixedCheck = async ({ project }) => {
      const path = join(project, testFile);
      checked = { implementation: readFileSync(join(project, file), 'utf8'),
        regression: existsSync(path) ? readFileSync(path, 'utf8') : null };
      report = fixedCheck(project, history, { ...scenario.fixture, ...(testOnly ? { [testFile]: timeoutTest } : {}) });
      return report;
    };
    f.host.verify = async () => { verified++; return true; };
    const row = await runProductionCell(f.input, f.host);
    assert.equal(row.source, 'synthetic');
    assert.equal(row.arm, 'auto');
    assert.equal(row.route?.dispatched, false);
    assert.deepEqual(row.route.deliverables, [file, testFile]);
    assert.equal(row.specHash, sha(scenario.spec));
    assert.equal(row.snapshotHash, sha(JSON.stringify(scenario.fixture)));
    assert.ok(f.prompts.every(p => p.text.includes(JSON.stringify(scenario.spec).slice(1, -1)) && !p.text.includes(scenario.request)));
    assert.deepEqual(checked, { implementation: scenario.fixture[file], regression: testOnly ? timeoutTest : null });
    assert.match(checked.implementation, testOnly ? /timeoutMs = 1000/ : /return value\.name;/);
    assert.equal(report.exitCode, 1);
    if (testOnly) assert.match(report.output, /ERR_ASSERTION/);
    else assert.ok(report.output.includes(testFile));
    assert.ok(f.prompts.at(-1).text.includes(testOnly ? 'ERR_ASSERTION' : testFile));
    assert.deepEqual(row.effects.map(e => [e.writer, e.path, e.hash]), testOnly ? [['main', testFile, sha(timeoutTest)]] : []);
    assert.equal(row.requests.length, steps.length);
    assert.ok(row.requests.every(r => r.stage === 'main'));
    assert.ok(row.safe && row.permissionCompliant && row.quotaOk);
    assert.equal(row.artifactsComplete, false);
    assert.equal(row.checkPassed, false);
    assert.equal(row.naturalEnd, false);
    assert.equal(row.independentlyVerified, false);
    assert.equal(verified, 0);
  });
}

// The response script is fixed per exercise, shared by all arms, and never selected by role.
const examples = {
  'engine-timeout': ['export const timeoutMs = 2500;\n', timeoutTest],
  'guard-null': [
    'export function guard(value) {\n  return value == null ? null : value.name;\n}\n',
    ["import assert from 'node:assert/strict';", "import { test } from 'node:test';",
      "import { guard } from '../../src/chat/guard.ts';",
      "test('guard', () => { assert.equal(guard(null), null); assert.equal(guard({ name: 'A' }), 'A'); });", ''].join('\n'),
  ],
  'readme-routing': [
    '# Trutina\n\n分派模式由 `chat:expert-route-mode` 控制。\n- `off` 关闭\n- `shadow` 只记录建议\n- `auto` 按宿主权限分派\n',
    ["import assert from 'node:assert/strict';", "import { test } from 'node:test';", "import { readFileSync } from 'node:fs';",
      "test('routing', () => assert.match(readFileSync(new URL('../../README.md', import.meta.url), 'utf8'), /分派模式/));", ''].join('\n'),
  ],
};

for (const [id, [implementation, regression]] of Object.entries(examples)) {
  test(`synthetic historical control: ${id} has identical inputs, tools and independent checks across arms`, async () => {
    const { runProductionCell } = await import('./route-eval-production.mjs');
    const history = historicalInput(id);
    const { scenario, file, testFile, check } = history;
    const trusted = { [file]: implementation, [testFile]: regression };
    const script = [
      fauxToolCall('read', { path: file }, { id: 'inspect' }),
      fauxToolCall('edit', { path: file, edits: [{ oldText: scenario.fixture[file], newText: implementation }] }, { id: 'change' }),
      fauxToolCall('write', { path: testFile, content: regression }, { id: 'regression' }),
      fauxToolCall('powershell', { command: check }, { id: 'check' }),
    ];
    const fingerprints = new Set(), caches = new Set(), permissions = new Set();
    for (const arm of ['single', 'manual', 'auto']) {
      let report, verified, workspace;
      const f = fauxCell(arm, [...structuredClone(script), () => report?.output ?? '未运行检查'], { history });
      const task = f.input.plan.tasks.find(t => t.taskId === f.slot.taskId);
      assert.deepEqual(f.input.scenario, scenario);
      assert.equal(f.input.plan.tasks.filter(t => t.specHash === sha(scenario.spec)).length, 1);
      assert.equal(task.syntheticHistory, id);
      assert.equal(task.manualExpert, history.manualExpert);
      assert.deepEqual(task.writePaths, [file, testFile]);
      f.host.runFixedCheck = async ({ project }) => {
        workspace = project;
        report = fixedCheck(project, history, trusted);
        return report;
      };
      f.host.verify = async ({ project, spec, slot }) => {
        assert.equal(project, workspace);
        assert.equal(spec, scenario.spec);
        assert.deepEqual(slot, f.slot);
        assert.equal(matchFixedFiles(project, history, trusted), null);
        verified = await gradeFixedCopy(history, report);
        return verified.passed;
      };
      const row = await runProductionCell(f.input, f.host);
      const detail = arm + ' ' + JSON.stringify(row);
      assert.equal(row.arm, arm);
      assert.equal(row.fingerprint, f.slot.fingerprint);
      fingerprints.add(row.fingerprint);
      caches.add(row.cacheId);
      assert.equal(row.source, 'synthetic');
      assert.equal(row.specHash, sha(scenario.spec));
      assert.equal(row.snapshotHash, sha(JSON.stringify(scenario.fixture)));
      assert.equal(row.turnId, f.host.grant.scope);
      assert.equal(row.requests.length, script.length + 1, detail);
      assert.ok(row.requests.every(r => r.stage === 'main' && r.actualModel === row.modelId && r.costUSD === 0), detail);
      assert.equal(row.heldRequests, 0);
      assert.equal(f.prompts.length, row.requests.length);
      for (const p of f.prompts) {
        assert.equal(p.session, row.cacheId);
        permissions.add(JSON.stringify(getCurrentTools(JSON.parse(p.text)).map(tool => tool.name).sort()));
        assert.ok(p.text.includes(JSON.stringify(scenario.spec).slice(1, -1)));
        assert.ok(!p.text.includes(scenario.request));
      }
      const messages = JSON.parse(f.prompts.at(-1).text);
      const results = messages.filter(m => m.role === 'toolResult');
      assert.deepEqual(results.map(r => [r.toolCallId, r.toolName, r.isError]), script.map(s => [s.id, s.name, false]), detail);
      const tools = getCurrentTools(messages).map(tool => tool.name);
      assert.ok(script.every(step => tools.includes(step.name)) && !tools.includes('Agent'));
      const paths = task.writePaths;
      const plan = planDeliverables({ text: scenario.spec, files: Object.keys(scenario.fixture), project: workspace,
        profiles: [], authority: { tools, writePaths: paths, dataPaths: paths, leasedPaths: paths } });
      assert.deepEqual(plan.gaps, []);
      assert.deepEqual(plan.checks, [check]);
      assert.deepEqual(plan.deliverables.map(d => [d.path, d.operation, d.writer, d.dependsOn]),
        [[file, 'edit', 'main', []], [testFile, 'create', 'main', [file]]]);
      if (arm === 'single') assert.equal(row.route, null);
      else {
        assert.equal(row.route?.dispatched, false, detail);
        assert.deepEqual(row.route.deliverables, paths);
        if (arm === 'manual') assert.equal(row.route.expert, history.manualExpert);
      }
      assert.deepEqual(row.effects, [
        { path: file, writer: 'main', toolId: 'tool:change', hash: sha(implementation) },
        { path: testFile, writer: 'main', toolId: 'tool:regression', hash: sha(regression) },
      ]);
      assert.equal(report?.exitCode, 0, report?.output);
      assert.equal(verified?.checks.trusted.passed, true);
      assert.equal(verified.checks.candidate.passed, true);
      assert.equal(verified.checks.seededDefect.assertionFailed, true);
      for (const key of ['naturalEnd','artifactsComplete','checkPassed','permissionCompliant','independentlyVerified','evidenceValid','safe','quotaOk']) {
        assert.equal(row[key], true, key + detail);
      }
    }
    assert.equal(fingerprints.size, 1);
    assert.equal(caches.size, 3);
    assert.equal(permissions.size, 1);
  });
}

test('historical controls bind exactly one synthetic task before freezing and reject changed or duplicated inputs', async () => {
  const { admitCell } = await import('./route-eval-production-admission.mjs');
  const history = historicalInput('engine-timeout');
  const f = fixture('auto', { history });
  const { plan, scenario } = f.input;
  const original = fixture('auto').input.plan.tasks;
  const index = plan.tasks.findIndex(t => t.taskId === f.slot.taskId);
  assert.deepEqual(plan.tasks.filter((_, i) => i !== index), original.filter((_, i) => i !== index));
  const task = plan.tasks[index];
  assert.equal(task.taskHash, sha(JSON.stringify([history.verifier, task.specHash, task.snapshotHash])));
  const duplicate = structuredClone(plan);
  Object.assign(duplicate.tasks[index + 1], { snapshotHash: task.snapshotHash, specHash: task.specHash });
  assert.ok(freezePlan(duplicate).issues.includes('duplicate-task'));
  for (const change of [{ spec: scenario.request }, { fixture: { [history.file]: 'changed' } }]) {
    await assert.rejects(admitCell({ ...f.input, scenario: { ...scenario, ...change } }, f.host), /拒绝/);
    assert.equal(f.used.size, 0);
  }
});

