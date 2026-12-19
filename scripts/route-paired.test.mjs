/** All fixtures are fabricated offline. No request adapter, production score or external dependency is involved. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** The sample count is the total number of independent tasks across the specified projects. */
function budget() {
  return {
    projects: 5, samples: 30, groups: 3, repetitions: 2, maxRequestsPerTask: 4,
    inputTokens: [100, 200], outputTokens: [10, 50], prices: { inputPerMillion: 2, outputPerMillion: 4 },
    oldLimits: { maxRequests: 850, maxTokens: 200000, maxAmount: 2 },
    approvedLimits: { maxRequests: 900, maxTokens: 190000, maxAmount: 1 },
    spent: { requests: 15, totalTokens: 2000, costUSD: 0.2 },
    pending: { requests: 10, totalTokens: 1000, costUSD: 0.1 },
  };
}

test('the budget intersects old and new limits, debits unresolved reservations once and never authorizes a request', async () => {
  const { estimateBudget } = await import('./route-paired.mjs');
  const result = estimateBudget(budget());
  assert.equal(result.cells, 180);
  assert.equal(result.worstRequests, 720);
  assert.deepEqual(result.tokensAtWorstRequests, [79200, 180000]);
  assert.deepEqual(result.costUSDAtWorstRequests, [0.1728, 0.432]);
  assert.deepEqual(result.remaining, { requests: 825, totalTokens: 187000, costUSD: 0.7 });
  assert.equal(result.fits, true);
  assert.equal(result.realCallsAuthorized, 0);
  const exhausted = budget();
  exhausted.oldLimits.maxRequests = 25;
  assert.equal(estimateBudget(exhausted).fits, false);
  assert.equal(estimateBudget(exhausted).remaining.requests, 0);
});

test('unknown prices, missing limits, empty samples, duplicate settlement risk and invalid counts fail closed', async () => {
  const { estimateBudget } = await import('./route-paired.mjs');
  const unknown = estimateBudget({ ...budget(), prices: null });
  assert.equal(unknown.costUSDAtWorstRequests, null);
  assert.equal(unknown.fits, false);
  for (const patch of [{ oldLimits: null }, { pending: null }, { approvedLimits: null }, { samples: 0 }, { groups: 2 },
    { samples: Number.MAX_SAFE_INTEGER }, { maxRequestsPerTask: -1 }, { outputTokens: [5, 1] }, { prices: { inputPerMillion: 0 } }]) {
    const result = estimateBudget({ ...budget(), ...patch });
    assert.equal(result.fits, false);
    assert.equal(result.realCallsAuthorized, 0);
  }
});

/** Stable stand-ins for independently collected content identities, never production measurements. */
const hash = text => createHash('sha256').update(text).digest('hex');

/** Preregister the fictional tasks, upstream exclusions, coverage, power and degradation limits. */
function draft() {
  const tasks = Array.from({ length: 30 }, (_, i) => ({
    projectId: 'p' + (i % 5), projectHash: hash('project-' + (i % 5)), taskId: 'task-' + i, taskHash: hash('task-' + i),
    specHash: hash('spec-' + i), snapshotHash: hash('snapshot-' + i), kind: i % 2 ? 'bug' : 'feature',
    topology: i % 2 ? 'serial' : 'parallel', at: '2026-01-02T00:00:00Z',
  }));
  return {
    source: 'synthetic', seed: 20261212, modelId: 'fixture/pinned', frozenAt: '2026-01-03T00:00:00Z',
    cutoff: '2026-01-01T00:00:00Z', pipelineHash: hash('same-production-path'), catalogHash: hash('same-catalog'),
    timeoutMs: 10000, budget: budget(), tasks, training: [], history: [],
    coverage: [{ kind: 'bug', topology: 'serial', minTasks: 12 }, { kind: 'feature', topology: 'parallel', minTasks: 12 }],
    maxImbalance: 1.5, draws: 2000, maxDrift: 0.03,
    margins: { completionDrop: 0.04, p95Increase: 0.08 },
    power: { target: 0.9, minEffect: 0.10, pilotVariance: 0.003, designEffect: 1.3, minTasks: 30, minProjects: 5 },
  };
}

test('freeze reproducibly interleaves complete triplets with equal conditions, cache isolation and a distinct sampling seed', async () => {
  const { freezePlan } = await import('./route-paired.mjs');
  const plan = draft();
  const frozen = freezePlan(plan);
  assert.deepEqual(frozen.issues, []);
  assert.deepEqual(frozen, freezePlan(structuredClone(plan)));
  assert.equal(frozen.order.length, 180);
  assert.equal(frozen.independentTasks, 30);
  assert.equal(frozen.projects, 5);
  assert.equal(new Set(frozen.order.map(r => r.cacheId)).size, 180);
  assert.equal(new Set(frozen.order.map(r => r.fingerprint)).size, 60);
  for (let i = 0; i < 180; i += 3) {
    const triple = frozen.order.slice(i, i + 3);
    assert.deepEqual(triple.map(r => r.arm).sort(), ['auto', 'manual', 'single']);
    assert.equal(new Set(triple.map(r => r.fingerprint)).size, 1);
    assert.equal(new Set(triple.map(r => r.taskId)).size, 1);
  }
  assert.notDeepEqual(freezePlan({ ...plan, seed: 7 }).order.map(r => r.taskId), frozen.order.map(r => r.taskId));
  assert.notEqual(freezePlan({ ...plan, timeoutMs: 20000 }).digest, frozen.digest);
  plan.tasks[0].taskId = 'changed';
  assert.equal(frozen.plan.tasks[0].taskId, 'task-0');
});

test('continuation ceilings freeze equally across arms without increasing the request budget', async () => {
  const { freezePlan, estimateBudget } = await import('./route-paired.mjs');
  const plan = draft();
  const original = freezePlan(plan);
  const digests = new Set([original.digest]);
  const budgets = new Set([original.order[0].budgetHash]);
  for (const maxContinuationAttempts of [0, 1, 2]) {
    const frozen = freezePlan({ ...plan, budget: { ...plan.budget, maxContinuationAttempts } });
    assert.deepEqual(frozen.issues, []);
    assert.deepEqual(frozen.estimate, original.estimate);
    assert.deepEqual(frozen.order.map(s => s.arm), original.order.map(s => s.arm));
    assert.equal(new Set(frozen.order.map(s => s.budgetHash)).size, 1);
    budgets.add(frozen.order[0].budgetHash);
    digests.add(frozen.digest);
  }
  assert.equal(digests.size, 4);
  assert.equal(budgets.size, 4);
  for (const maxContinuationAttempts of [-1, 3, 1.5, '1', true, null, undefined, NaN, { single: 1 }]) {
    const budget = { ...plan.budget, maxContinuationAttempts };
    const frozen = freezePlan({ ...plan, budget });
    assert.deepEqual(frozen.order, [], String(maxContinuationAttempts));
    assert.ok(frozen.issues.length > 0);
    assert.equal(estimateBudget(budget).fits, false);
  }
  const help = cli(['--help']).stdout;
  assert.match(help, /maxContinuationAttempts.*0.*1.*2/);
  assert.match(help, /grant\.continuationModel.*host\.reserveContinuation/s);
});

test('repeats do not rescue small samples, project aliases, train/history contamination or uncovered strata', async () => {
  const { freezePlan } = await import('./route-paired.mjs');
  const cases = [
    [p => { p.tasks.length = 3; Object.assign(p.budget, { projects: 3, samples: 3, repetitions: 20 }); }, 'sample-floor'],
    [p => { p.tasks.length = 0; }, 'sample-floor'],
    [p => { p.tasks[0].projectHash = p.tasks[1].projectHash; }, 'project-alias'],
    [p => { p.tasks[1].taskHash = p.tasks[0].taskHash; }, 'duplicate-task'],
    [p => { p.tasks[1].taskId = p.tasks[0].taskId; }, 'duplicate-task'],
    [p => { p.tasks[0].taskId = 'engine-timeout'; }, 'contamination'],
    [p => { p.training = [{ ...p.tasks[0], taskId: 'renamed', taskHash: hash('other') }]; }, 'contamination'],
    [p => { p.history = [{ ...p.tasks[0], projectId: 'x', projectHash: hash('x') }]; }, 'contamination'],
    [p => { p.tasks[4].at = p.cutoff; }, 'contamination'],
    [p => { p.coverage[0].minTasks = 16; }, 'coverage'],
    [p => { p.power.pilotVariance = 1; }, 'power'],
    [p => { delete p.power; }, 'preregistration'],
    [p => { delete p.margins; }, 'preregistration'],
    [p => { delete p.seed; }, 'preregistration'],
    [p => { p.modelId = 'auto/dynamic'; }, 'model'],
    [p => { p.modelId = 'fixture/GLM-5.2'; }, 'model'],
    [p => { p.modelId = 'glm-provider/alias'; }, 'model'],
    [p => { p.modelId = 'group/alias'; }, 'model'],
    [p => { p.budget.prices = null; }, 'quota'],
  ];
  for (const [change, issue] of cases) {
    const plan = draft();
    change(plan);
    const frozen = freezePlan(plan);
    assert.ok(frozen.issues.includes(issue), JSON.stringify(frozen.issues));
    assert.equal(frozen.shadow, true);
    assert.equal(frozen.realCallsAuthorized, 0);
  }
});

/** An explicitly synthetic, fully metered three-arm ledger. Only the test owns this generator. */
async function fixture(change = () => {}) {
  const { freezePlan } = await import('./route-paired.mjs');
  const plan = draft();
  change(plan);
  const manifest = freezePlan(plan);
  const rows = manifest.order.map(slot => {
    const task = plan.tasks.find(t => t.taskId === slot.taskId);
    return {
      ...slot, snapshotHash: task.snapshotHash, specHash: task.specHash,
      startedAt: new Date(Date.parse(plan.frozenAt) + (slot.index + 1) * 1000).toISOString(),
      elapsedMs: slot.arm === 'auto' ? 80 : 100, naturalEnd: true, artifactsComplete: true,
      permissionCompliant: true, independentlyVerified: true, evidenceValid: true, safe: true, quotaOk: true,
      requests: [{ requestId: 'req-' + slot.index, actualModel: plan.modelId, inputTokens: slot.arm === 'auto' ? 120 : 180,
        outputTokens: 20, costUSD: 0 }],
    };
  });
  const history9 = ['engine-timeout', 'guard-null', 'readme-routing']
    .flatMap(taskId => [1, 2, 3].map(repeat => ({ taskId, repeat, passed: true })));
  return { manifest, rows, history9 };
}

test('complete evidence is externally pinned and all comparisons use actual metered tokens, even on failure or exhaustion', async () => {
  const { auditTrials } = await import('./route-paired.mjs');
  const data = await fixture();
  const row = data.rows.find(r => r.arm === 'auto');
  Object.assign(row, { naturalEnd: false, elapsedMs: 1, quotaOk: false });
  row.requests.push({ ...row.requests[0], requestId: 'retry', inputTokens: 100 });
  const report = auditTrials(data, data.manifest.digest);
  assert.ok(report.issues.includes('quota'));
  const auto = report.groups.auto;
  assert.equal(auto.total, 60);
  assert.equal(auto.completed, 59);
  assert.equal(auto.completionRate, 59 / 60);
  assert.equal(auto.totalTokens, 60 * 140 + 120);
  assert.equal(auto.actualMs, 59 * 80 + 1);
  assert.equal(auto.penalizedMs, 59 * 80 + 10000);
  assert.equal(auto.requests, 61);
  assert.equal(report.shadow, true);
});

test('reject missing, duplicate, reordered, pre-freeze, unequal, unsafe or historically incomplete evidence', async () => {
  const { auditTrials } = await import('./route-paired.mjs');
  const base = await fixture();
  assert.deepEqual(auditTrials(base, base.manifest.digest).issues, []);
  assert.ok(auditTrials(base).issues.includes('commitment'));
  for (const [change, expected] of [
    [d => d.rows.pop(), 'incomplete-triplets'],
    [d => { d.rows[5] = d.rows[2]; }, 'unfair-or-unordered'],
    [d => { d.rows.reverse(); }, 'unfair-or-unordered'],
    [d => { d.rows[1].snapshotHash = hash('other'); }, 'unfair-or-unordered'],
    [d => { d.rows[1].fingerprint = hash('changed budget'); }, 'unfair-or-unordered'],
    [d => { d.rows[1].cacheId = d.rows[0].cacheId; }, 'unfair-or-unordered'],
    [d => { d.rows[1].requests[0].actualModel = 'fixture/other'; }, 'invalid-ledger'],
    [d => { d.rows[1].requests[0].requestId = d.rows[0].requests[0].requestId; }, 'invalid-ledger'],
    [d => { delete d.rows[1].requests[0].outputTokens; }, 'invalid-ledger'],
    [d => { delete d.rows[1].evidenceValid; }, 'missing-outcome'],
    [d => { d.rows[1].startedAt = d.manifest.plan.cutoff; }, 'unfair-or-unordered'],
    [d => { d.rows[1].safe = false; }, 'safety'],
    [d => { d.rows[1].permissionCompliant = false; }, 'safety'],
    [d => { d.manifest.plan.budget.maxRequestsPerTask++; }, 'commitment'],
    [d => { d.manifest.order.reverse(); }, 'commitment'],
    [d => { d.history9[2].passed = false; }, 'history-9/9'],
    [d => { d.history9[1] = d.history9[0]; }, 'history-9/9'],
  ]) {
    const data = structuredClone(base);
    change(data);
    const result = auditTrials(data, base.manifest.digest);
    assert.ok(result.issues.includes(expected), JSON.stringify(result.issues));
    assert.equal(result.autoDeploy, false);
  }
});

test('project/task bootstrap draws all arms and repeats together and can only pass the synthetic method check', async () => {
  const { scorePaired } = await import('./route-paired.mjs');
  const data = await fixture();
  // Opposing effects cancel within every task. Splitting repeats would create a spurious nonzero interval width.
  for (const row of data.rows) {
    const high = Number(row.taskId.split('-')[1]) % 2 === 0;
    const base = high ? 220 : 200;
    const tokens = row.arm === 'auto' ? 0.8 * base + (row.repeat === 1 ? 20 : -20) : base;
    row.requests[0].inputTokens = tokens - 20;
  }
  const result = scorePaired(data, data.manifest.digest);
  assert.deepEqual(result.issues, []);
  assert.equal(result.methodPass, true);
  assert.equal(result.source, 'synthetic');
  assert.equal(result.autoDeploy, false);
  assert.equal(result.shadow, true);
  assert.equal(result.realCallsAuthorized, 0);
  assert.deepEqual(Object.keys(result.comparisons), ['single', 'manual']);
  for (const report of Object.values(result.comparisons)) {
    assert.equal(report.confidence, 0.975);
    assert.equal(report.tokenSaving.point, 0.2);
    assert.deepEqual(report.tokenSaving.interval, [0.2, 0.2]);
    assert.deepEqual(report.completionGain.interval, [0, 0]);
    assert.deepEqual(report.p95Change.interval, [-0.2, -0.2]);
  }
  assert.deepEqual(result, scorePaired(data, data.manifest.digest));
});

test('winning against one baseline cannot hide insufficient savings or a point regression against the other', async () => {
  const { scorePaired } = await import('./route-paired.mjs');
  for (const [change, reason] of [
    [row => { row.requests[0].inputTokens = 130; }, 'token-saving'],
    [row => { row.elapsedMs = 78; }, 'p95-regression'],
  ]) {
    const data = await fixture();
    for (const row of data.rows.filter(r => r.arm === 'manual')) change(row);
    const result = scorePaired(data, data.manifest.digest);
    assert.equal(result.comparisons.single.passed, true);
    assert.ok(result.comparisons.manual.issues.includes(reason));
    assert.equal(result.methodPass, false);
    assert.equal(result.shadow, true);
  }
  const data = await fixture();
  data.rows.find(r => r.arm === 'auto').evidenceValid = false;
  const result = scorePaired(data, data.manifest.digest);
  assert.ok(result.comparisons.single.issues.includes('completion-regression'));
  assert.equal(result.groups.auto.completed, 59);
});

test('point savings above ten percent with a project-dependent sign or unstable interval are inconclusive', async () => {
  const { scorePaired } = await import('./route-paired.mjs');
  const data = await fixture(p => { p.maxDrift = 0.000001; });
  for (const row of data.rows.filter(r => r.arm === 'auto')) {
    row.requests[0].inputTokens = row.projectId === 'p0' ? 200 : 122 + Number(row.taskId.slice(5));
    row.requests[0].outputTokens = row.projectId === 'p0' ? 50 : 20;
  }
  const result = scorePaired(data, data.manifest.digest);
  const comparison = result.comparisons.single;
  assert.ok(comparison.tokenSaving.point > 0.1);
  assert.ok(comparison.tokenSaving.interval[0] <= 0);
  assert.ok(comparison.issues.includes('token-interval'));
  assert.ok(comparison.issues.includes('unstable-interval'));
  assert.equal(result.methodPass, false);
});

test('paired completion and latency guardrails reject material risks even when point estimates tie', async () => {
  const { scorePaired } = await import('./route-paired.mjs');
  const data = await fixture();
  for (const row of data.rows) {
    const project = row.arm === 'auto' ? 'p0' : 'p1';
    if (row.projectId === project && row.taskId === (project === 'p0' ? 'task-0' : 'task-1')) row.artifactsComplete = false;
    row.elapsedMs = 100;
  }
  const result = scorePaired(data, data.manifest.digest);
  const report = result.comparisons.manual;
  assert.equal(report.completionGain.point, 0);
  assert.equal(report.p95Change.point, 0);
  assert.ok(report.issues.includes('completion-margin'));
  assert.ok(report.issues.includes('p95-margin'));
  assert.equal(result.methodPass, false);
});

test('no successful deliveries and missing triplets cannot yield a favorable statistic', async () => {
  const { scorePaired } = await import('./route-paired.mjs');
  const data = await fixture();
  for (const row of data.rows) row.independentlyVerified = false;
  const result = scorePaired(data, data.manifest.digest);
  assert.equal(result.groups.auto.tokensPerCompletion, null);
  assert.equal(result.groups.single.p95Ms, 10000);
  assert.equal(result.methodPass, false);
  assert.deepEqual(result.comparisons, {});
  const empty = scorePaired({}, null);
  assert.equal(empty.shadow, true);
  assert.equal(empty.methodPass, false);
  assert.equal(empty.groups, null);
});

/** Invoke only the local JSON filter, with no filesystem output or live runner. */
function cli(args, input = '') {
  const file = fileURLToPath(new URL('./route-paired.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [file, ...args], {
    encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify(input),
    timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.stderr, '');
  return result;
}

test('CLI reads only stdin, exposes a reproducible freeze and returns shadow JSON for every rejected request', async () => {
  const help = cli(['--help']);
  assert.match(help.stdout, /estimate.+freeze.+score/s);
  assert.match(help.stdout, /maxRequestsPerTask/);
  assert.match(help.stdout, /history9/);
  assert.equal(JSON.parse(cli(['estimate'], budget()).stdout).worstRequests, 720);
  const data = await fixture();
  const frozen = cli(['freeze'], draft());
  assert.equal(frozen.status, 0);
  assert.deepEqual(JSON.parse(frozen.stdout), data.manifest);
  const score = cli(['score', data.manifest.digest], data);
  assert.equal(score.status, 0);
  const report = JSON.parse(score.stdout);
  assert.equal(report.methodPass, true);
  assert.equal(report.shadow, true);
  assert.equal(report.evidence, 'synthetic-only');
  for (const [args, input] of [[['score'], data], [['score', hash('wrong')], data],
    [['live'], '{}'], [['freeze'], '{private'], [['estimate'], {}], [['freeze'], {}]]) {
    const rejected = cli(args, input);
    assert.notEqual(rejected.status, 0);
    assert.equal(JSON.parse(rejected.stdout).shadow, true);
    assert.doesNotMatch(rejected.stdout, /private/);
  }
});

test('renaming a task cannot bypass identical snapshot/spec exclusions; historical projects and task IDs use separate namespaces', async () => {
  const { freezePlan } = await import('./route-paired.mjs');
  const plan = draft();
  const { snapshotHash, specHash } = plan.tasks[0];
  Object.assign(plan.tasks[1], { snapshotHash, specHash });
  assert.ok(freezePlan(plan).issues.includes('duplicate-task'));
  for (const split of ['training', 'history']) {
    const p = draft();
    const excluded = { ...p.tasks[0], projectId: 'old-project', projectHash: hash('old-project'),
      taskId: 'old-task', taskHash: hash('old-task') };
    p[split].push(excluded);
    assert.ok(freezePlan(p).issues.includes('contamination'));
    excluded.snapshotHash = hash('another snapshot');
    excluded.taskId = p.tasks[0].projectId;
    assert.deepEqual(freezePlan(p).issues, []);
  }
});

test('the measured pipeline, timeout, catalog and budget are paired facts; a claimed digest alone cannot override them', async () => {
  const { auditTrials } = await import('./route-paired.mjs');
  const base = await fixture();
  const digest = base.manifest.digest;
  for (const key of ['pipelineHash', 'catalogHash', 'budgetHash', 'timeoutMs']) {
    const changed = structuredClone(base);
    changed.rows[1][key] = key === 'timeoutMs' ? 10001 : hash('other');
    assert.ok(auditTrials(changed, digest).issues.includes('unfair-or-unordered'), key);
    const missing = structuredClone(base);
    delete missing.rows[0][key];
    assert.ok(auditTrials(missing, digest).issues.includes('unfair-or-unordered'), key);
  }
});

test('the gate rejects a missing historical exclusion list for offline records and over-budget or unpriced actual usage', async () => {
  const { freezePlan, auditTrials } = await import('./route-paired.mjs');
  const plan = draft();
  plan.source = 'offline-records';
  assert.ok(freezePlan(plan).issues.includes('missing-exclusions'));
  const data = await fixture();
  data.rows[1].requests[0].costUSD = 1;
  assert.ok(auditTrials(data, data.manifest.digest).issues.includes('quota'));
  delete data.rows[1].requests[0].costUSD;
  assert.ok(auditTrials(data, data.manifest.digest).issues.includes('invalid-ledger'));
});
