/** Offline-only planning and auditing of paired routing trials. No gateway, execution or publication code. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const arms = ['single', 'manual', 'auto'];
const historical = ['engine-timeout', 'guard-null', 'readme-routing'];
const offline = { shadow: true, realCallsAuthorized: 0, autoDeploy: false };
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const nonnegative = value => Number.isFinite(value) && value >= 0;
const range = value => Array.isArray(value) && value.length === 2 && value.every(count) && value[0] <= value[1];

/** Compute the range at the planned maximum request count, never treating missing prices as zero. */
export function estimateBudget(input) {
  const { projects, samples, groups, repetitions, maxRequestsPerTask, inputTokens, outputTokens,
    prices, spent, pending, oldLimits, approvedLimits } = input ?? {};
  const denied = { ...offline, fits: false, costUSDAtWorstRequests: null };
  // All arms share this ceiling inside the hashed budget. It never adds requests or tokens.
  if (Array.isArray(input) || (Object.hasOwn(input ?? {}, 'maxContinuationAttempts')
    && ![0, 1, 2].includes(input.maxContinuationAttempts))) return { ...denied, reason: 'invalid-continuation-limit' };
  if (![projects, samples, repetitions, maxRequestsPerTask].every(positive) || samples < projects || groups !== arms.length
    || !range(inputTokens) || !range(outputTokens)) return { ...denied, reason: 'invalid-dimensions' };
  const cells = samples * groups * repetitions;
  const worstRequests = cells * maxRequestsPerTask;
  const tokensAtWorstRequests = [0, 1].map(i => worstRequests * (inputTokens[i] + outputTokens[i]));
  if (!positive(worstRequests) || !positive(tokensAtWorstRequests[1])) return { ...denied, reason: 'invalid-token-bound' };
  const priced = nonnegative(prices?.inputPerMillion) && nonnegative(prices?.outputPerMillion);
  const costs = priced ? [0, 1].map(i => worstRequests * (inputTokens[i] * prices.inputPerMillion
    + outputTokens[i] * prices.outputPerMillion) / 1e6) : null;
  const costUSDAtWorstRequests = costs?.every(nonnegative) ? costs : null;
  const estimate = { ...denied, projects, samples, groups, repetitions, cells, worstRequests, tokensAtWorstRequests, costUSDAtWorstRequests };
  if (![oldLimits, approvedLimits].every(v => count(v?.maxRequests) && count(v.maxTokens) && nonnegative(v.maxAmount))
    || ![spent, pending].every(v => count(v?.requests) && count(v.totalTokens) && nonnegative(v.costUSD))) {
    return { ...estimate, remaining: null, reason: 'unknown-quota-or-ledger' };
  }
  // Use integer nano-USD, rounding caps down and liabilities up so rounding cannot expand a limit.
  const cap = Math.floor(Math.min(oldLimits.maxAmount, approvedLimits.maxAmount) * 1e9);
  const liabilities = Math.ceil(spent.costUSD * 1e9) + Math.ceil(pending.costUSD * 1e9);
  const remaining = {
    requests: Math.max(0, Math.min(oldLimits.maxRequests, approvedLimits.maxRequests) - spent.requests - pending.requests),
    totalTokens: Math.max(0, Math.min(oldLimits.maxTokens, approvedLimits.maxTokens) - spent.totalTokens - pending.totalTokens),
    costUSD: Math.max(0, cap - liabilities) / 1e9,
  };
  const fits = !!costUSDAtWorstRequests && count(cap) && count(liabilities) && worstRequests <= remaining.requests
    && tokensAtWorstRequests[1] <= remaining.totalTokens && Math.ceil(costUSDAtWorstRequests[1] * 1e9) <= cap - liabilities;
  return { ...estimate, remaining, fits, reason: fits ? null : priced ? 'insufficient-quota' : 'unknown-prices' };
}

const id = value => typeof value === 'string' && /^[\w.-]{1,160}$/u.test(value);
const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const fraction = x => Number.isFinite(x) && x > 0 && x < 1;
const stamp = text => typeof text === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(text)
  && Number.isFinite(Date.parse(text)) && new Date(text).toISOString() === text.replace(/(?<!\.\d\d\d)Z$/u, '.000Z') ? Date.parse(text) : NaN;

/** Canonical object keys let the original registrar and independent auditor reproduce the same commitment. */
function hash(value) {
  const json = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash('sha256').update(json).digest('hex');
}

/** Domain-separated, reproducible PRNG streams for selection order and paired resampling. */
function generator(seed, purpose) {
  let state = parseInt(hash([seed, purpose]).slice(0, 8), 16);
  return size => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return Math.floor(((t ^ (t >>> 14)) >>> 0) / 4294967296 * size);
  };
}

/** Fisher-Yates shuffles whole task/repetition units before interleaving arms within each unit. */
function shuffled(values, pick) {
  const items = [...values];
  for (let i = items.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

/** Invert the upper standard-normal tail for an approximate, preregistered power calculation. */
function normalQuantile(p) {
  let lo = 0, hi = 9;
  for (let i = 0; i < 48; i++) {
    const z = (lo + hi) / 2;
    const t = 1 / (1 + 0.2316419 * z);
    const tail = Math.exp(-z * z / 2) / Math.sqrt(2 * Math.PI) * t
      * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    if (tail > 1 - p) lo = z;
    else hi = z;
  }
  return hi;
}

/** Use the worse baseline pilot variance of paired relative savings, with a project clustering design effect. */
function powerPlan(power) {
  if (!(fraction(power?.target) && power.target > 0.5 && fraction(power.minEffect) && power.minEffect <= 0.10
    && nonnegative(power.pilotVariance) && power.pilotVariance > 0 && nonnegative(power.designEffect) && power.designEffect >= 1
    && positive(power.minTasks) && positive(power.minProjects))) return null;
  const z = normalQuantile(0.9875) + normalQuantile(power.target);
  const required = Math.ceil(z ** 2 * power.pilotVariance * power.designEffect / power.minEffect ** 2);
  if (!positive(required)) return null;
  return { method: 'paired-normal-approximation', requiredTasks: Math.max(30, power.minTasks, required),
    requiredProjects: Math.max(5, power.minProjects), target: power.target };
}

/** Check independence before expanding repetitions. Project aliases never become extra clusters. */
function inspectTasks(plan, issues) {
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
  const projects = new Map(), identities = new Map(), ids = new Set(), hashes = new Set();
  const excludedTasks = new Set(historical), excludedProjects = new Set(), pairs = new Set();
  const identity = row => id(row?.projectId) && id(row.taskId) && sha(row.taskHash) && sha(row.projectHash);
  if (plan.source === 'offline-records' && (!Array.isArray(plan.history)
    || !historical.every(name => plan.history.some(row => row?.taskId === name)))) issues.add('missing-exclusions');
  for (const records of [plan.training, plan.history]) {
    if (!Array.isArray(records)) { issues.add('missing-exclusions'); continue; }
    for (const r of records) {
      if (!identity(r)) { issues.add('missing-exclusions'); continue; }
      excludedTasks.add(r.taskId.toLowerCase()).add(r.taskHash);
      excludedProjects.add(r.projectId.toLowerCase()).add(r.projectHash);
      if (sha(r.snapshotHash) && sha(r.specHash)) excludedTasks.add(r.snapshotHash + '/' + r.specHash);
    }
  }
  const cells = new Map();
  for (const task of tasks) {
    if (!identity(task) || !sha(task.snapshotHash) || !sha(task.specHash) || !id(task.kind) || !id(task.topology)) {
      issues.add('invalid-task');
      continue;
    }
    const project = task.projectId.toLowerCase(), key = task.taskId.toLowerCase();
    const pair = task.snapshotHash + '/' + task.specHash;
    if (excludedProjects.has(project) || excludedProjects.has(task.projectHash)
      || excludedTasks.has(key) || excludedTasks.has(task.taskHash) || excludedTasks.has(pair)
      || !(stamp(task.at) > stamp(plan.cutoff) && stamp(task.at) <= stamp(plan.frozenAt))) issues.add('contamination');
    if (ids.has(key) || hashes.has(task.taskHash) || pairs.has(pair)) issues.add('duplicate-task');
    if ((projects.has(project) && projects.get(project) !== task.projectHash)
      || (identities.has(task.projectHash) && identities.get(task.projectHash) !== project)) issues.add('project-alias');
    projects.set(project, task.projectHash);
    identities.set(task.projectHash, project);
    ids.add(key);
    hashes.add(task.taskHash);
    pairs.add(pair);
    const cell = task.kind + '/' + task.topology;
    cells.set(cell, (cells.get(cell) ?? 0) + 1);
  }
  const required = new Set();
  if (!Array.isArray(plan.coverage) || !plan.coverage.length || !Number.isFinite(plan.maxImbalance) || plan.maxImbalance < 1) {
    issues.add('coverage');
  } else {
    for (const row of plan.coverage) {
      if (!id(row?.kind) || !id(row.topology) || !positive(row.minTasks)) { issues.add('coverage'); continue; }
      const key = row.kind + '/' + row.topology;
      if (required.has(key) || (cells.get(key) ?? 0) < row.minTasks) issues.add('coverage');
      required.add(key);
    }
    if ([...cells.keys()].some(key => !required.has(key))
      || Math.max(...cells.values()) > Math.min(...cells.values()) * plan.maxImbalance) issues.add('coverage');
  }
  return { independentTasks: Math.min(ids.size, hashes.size, pairs.size), projects: Math.min(projects.size, identities.size),
    coverage: Object.fromEntries(cells) };
}

/** Freeze the chosen blind set and exact run order. Retain the digest separately before collecting evidence. */
export function freezePlan(input) {
  const plan = structuredClone(input ?? {});
  const issues = new Set();
  const sample = inspectTasks(plan, issues);
  const power = powerPlan(plan.power);
  const estimate = estimateBudget(plan.budget);
  if (!['synthetic', 'offline-records'].includes(plan.source) || !count(plan.seed) || !positive(plan.timeoutMs)
    || !sha(plan.pipelineHash) || !sha(plan.catalogHash) || !(stamp(plan.cutoff) < stamp(plan.frozenAt))
    || !power || !fraction(plan.margins?.completionDrop) || !fraction(plan.margins?.p95Increase)
    || !positive(plan.draws) || plan.draws < 2000 || !fraction(plan.maxDrift)) issues.add('preregistration');
  if (typeof plan.modelId !== 'string' || !/^[\w.-]+\/[\w.-]+$/u.test(plan.modelId)
    || /^(?:auto|group)\/|claude|gpt|gemini|glm/iu.test(plan.modelId)) issues.add('model');
  if (sample.independentTasks < 30 || sample.projects < 5) issues.add('sample-floor');
  if (!power || sample.independentTasks < power.requiredTasks || sample.projects < power.requiredProjects) issues.add('power');
  if (!estimate.fits || plan.budget.samples !== sample.independentTasks || plan.budget.projects !== sample.projects) issues.add('quota');
  // A malformed or unaffordable plan is diagnostic only, never a partial run list.
  const order = [];
  const version = 'paired-cluster-v1';
  const planHash = hash([version, plan]);
  if (!issues.size) {
    const pick = generator(plan.seed, 'order');
    const budgetHash = hash(plan.budget);
    for (let repeat = 1; repeat <= plan.budget.repetitions; repeat++) {
      for (const task of shuffled(plan.tasks, pick)) {
        const cache = repeat % 2 ? 'cold' : 'warm';
        const fingerprint = hash([planHash, task, repeat, cache, plan.budget, plan.modelId]);
        for (const arm of shuffled(arms, pick)) {
          order.push({ index: order.length, projectId: task.projectId, taskId: task.taskId, repeat, arm, cache,
            cacheId: hash([fingerprint, arm]), modelId: plan.modelId, fingerprint, budgetHash,
            timeoutMs: plan.timeoutMs, pipelineHash: plan.pipelineHash, catalogHash: plan.catalogHash });
        }
      }
    }
  }
  return { ...offline, version, plan, ...sample, estimate, power, issues: [...issues], order, digest: hash([planHash, order]) };
}

const outcomes = ['naturalEnd', 'artifactsComplete', 'permissionCompliant', 'independentlyVerified', 'evidenceValid', 'safe', 'quotaOk'];

/** Historical regressions are a separate veto; none of these nine cells enter the blind estimates. */
function historyPassed(rows) {
  const expected = new Set(historical.flatMap(task => [1, 2, 3].map(rep => task + '/' + rep)));
  return Array.isArray(rows) && rows.length === 9 && rows.every(row => row?.passed === true
    && historical.includes(row.taskId) && positive(row.repeat) && expected.delete(row.taskId + '/' + row.repeat));
}

/** Count every request, including retries, without accepting an unmetered or double-counted request. */
function observation(row, plan, used, issues) {
  if (!outcomes.every(k => typeof row[k] === 'boolean') || !nonnegative(row.elapsedMs)) {
    issues.add('missing-outcome');
    return null;
  }
  if (!row.safe || !row.permissionCompliant) issues.add('safety');
  if (!row.quotaOk) issues.add('quota');
  const completed = outcomes.every(k => row[k]) && row.elapsedMs <= plan.timeoutMs;
  if (!Array.isArray(row.requests) || (completed && !row.requests.length)) {
    issues.add('invalid-ledger');
    return null;
  }
  const b = plan.budget;
  if (row.requests.length > b.maxRequestsPerTask) issues.add('quota');
  let tokens = 0, costUSD = 0;
  for (const r of row.requests) {
    if (!id(r?.requestId) || used.has(r.requestId) || r.actualModel !== plan.modelId
      || !count(r.inputTokens) || !count(r.outputTokens) || !nonnegative(r.costUSD)) {
      issues.add('invalid-ledger');
      return null;
    }
    if (r.inputTokens > b.inputTokens[1] || r.outputTokens > b.outputTokens[1]) issues.add('quota');
    used.add(r.requestId);
    tokens += r.inputTokens + r.outputTokens;
    costUSD += r.costUSD;
  }
  if (!count(tokens) || (completed && !tokens) || !nonnegative(costUSD)) issues.add('invalid-ledger');
  return { completed: Number(completed), actualMs: row.elapsedMs, ms: completed ? row.elapsedMs : plan.timeoutMs,
    requests: row.requests.length, tokens, costUSD };
}

/** Nearest-rank p95 uses the failure penalty, while wall-clock totals remain visible separately. */
function summarize(values) {
  const total = values.length;
  const sum = key => values.reduce((n, v) => n + v[key], 0);
  const rank = Math.ceil(total * 0.95) - 1;
  const completed = sum('completed'), totalTokens = sum('tokens');
  return { total, completed, completionRate: completed / total, requests: sum('requests'), totalTokens,
    tokensPerCompletion: completed ? totalTokens / completed : null, costUSD: sum('costUSD'),
    actualMs: sum('actualMs'), penalizedMs: sum('ms'),
    actualP95Ms: values.map(v => v.actualMs).sort((a, b) => a - b)[rank],
    p95Ms: values.map(v => v.ms).sort((a, b) => a - b)[rank] };
}

/** Verify every cell against the original independent commitment before exposing any comparative statistic. */
export function auditTrials(data, commitment) {
  const manifest = data?.manifest;
  const frozen = freezePlan(manifest?.plan);
  const issues = new Set(frozen.issues);
  const result = { ...offline, source: frozen.plan.source, digest: frozen.digest, independentTasks: frozen.independentTasks,
    projects: frozen.projects, coverage: frozen.coverage, power: frozen.power, groups: null, trials: [] };
  if (!sha(commitment) || commitment !== frozen.digest || manifest?.digest !== commitment
    || !Array.isArray(manifest?.order) || hash(manifest.order) !== hash(frozen.order) || manifest.version !== frozen.version) {
    issues.add('commitment');
  }
  if (!historyPassed(data?.history9)) issues.add('history-9/9');
  if (!Array.isArray(data?.rows) || !frozen.order.length || data.rows.length !== frozen.order.length) issues.add('incomplete-triplets');
  if (issues.has('commitment') || issues.has('incomplete-triplets')) return { ...result, issues: [...issues] };
  const { plan, estimate, order } = frozen;
  const tasks = new Map(plan.tasks.map(task => [task.taskId, task]));
  const used = new Set();
  let lastStart = stamp(plan.frozenAt);
  for (const slot of order) {
    const row = data.rows[slot.index], task = tasks.get(slot.taskId);
    const started = stamp(row?.startedAt);
    if (!row || !Object.keys(slot).every(k => row[k] === slot[k]) || row.snapshotHash !== task.snapshotHash
      || row.specHash !== task.specHash || !(started >= lastStart)) {
      issues.add('unfair-or-unordered');
      continue;
    }
    lastStart = started;
    const observed = observation(row, plan, used, issues);
    if (observed) result.trials.push({ project: task.projectHash, task: task.taskHash, arm: slot.arm, ...observed });
  }
  // A partial denominator can look better than the frozen experiment. Never compute a partial score.
  if (result.trials.length !== order.length || issues.has('invalid-ledger')) return { ...result, trials: [], issues: [...issues] };
  const groups = Object.fromEntries(arms.map(arm => [arm, summarize(result.trials.filter(row => row.arm === arm))]));
  const total = key => arms.reduce((n, arm) => n + groups[arm][key], 0);
  if (total('requests') > estimate.remaining.requests || total('totalTokens') > estimate.remaining.totalTokens
    || total('costUSD') > estimate.remaining.costUSD) issues.add('quota');
  if (arms.some(arm => !groups[arm].completed)) issues.add('no-compliant-completions');
  return { ...result, groups, issues: [...issues] };
}

/** Calculate directional differences. A zero baseline never becomes an artificial saving or speedup. */
function effects(auto, base) {
  return {
    tokenSaving: base.totalTokens > 0 ? (base.totalTokens - auto.totalTokens) / base.totalTokens : null,
    completionGain: auto.completionRate - base.completionRate,
    p95Change: base.p95Ms > 0 ? (auto.p95Ms - base.p95Ms) / base.p95Ms : null,
  };
}

/** Sample projects, then tasks within each sampled project. A task holds every arm and every repeat. */
function bootstrap(trials, plan) {
  const projects = new Map();
  for (const row of trials) {
    if (!projects.has(row.project)) projects.set(row.project, new Map());
    const tasks = projects.get(row.project);
    if (!tasks.has(row.task)) tasks.set(row.task, []);
    tasks.get(row.task).push(row);
  }
  const clusters = [...projects.values()].map(tasks => [...tasks.values()]);
  const pick = generator(plan.seed, 'paired-bootstrap');
  const draws = { single: [], manual: [] };
  for (let n = 0; n < plan.draws; n++) {
    const sample = { single: [], manual: [], auto: [] };
    for (let i = 0; i < clusters.length; i++) {
      const tasks = clusters[pick(clusters.length)];
      for (let j = 0; j < tasks.length; j++) {
        for (const row of tasks[pick(tasks.length)]) sample[row.arm].push(row);
      }
    }
    const auto = summarize(sample.auto);
    for (const arm of Object.keys(draws)) draws[arm].push(effects(auto, summarize(sample[arm])));
  }
  return draws;
}

/** Two-sided 97.5% percentile interval, with outward rounding at the two 1.25% tails. */
function interval(data) {
  const sorted = [...data].sort((a, b) => a - b);
  const lower = Math.floor((sorted.length - 1) * 0.0125);
  return [sorted[lower], sorted[sorted.length - 1 - lower]];
}

/** Split the deterministic draws in half to audit endpoint stability against the frozen drift allowance. */
function compare(points, draws, plan) {
  const issues = new Set();
  const metrics = {};
  for (const [key, point] of Object.entries(points)) {
    const values = draws.map(draw => draw[key]);
    if (!Number.isFinite(point) || !values.every(Number.isFinite)) {
      issues.add('undefined-effect');
      metrics[key] = { point, interval: null, endpointDrift: null };
      continue;
    }
    const mid = Math.floor(values.length / 2);
    const first = interval(values.slice(0, mid)), second = interval(values.slice(mid));
    const endpointDrift = Math.max(Math.abs(first[0] - second[0]), Math.abs(first[1] - second[1]));
    if (endpointDrift > plan.maxDrift) issues.add('unstable-interval');
    metrics[key] = { point, interval: interval(values), endpointDrift };
  }
  if (points.tokenSaving < 0.10) issues.add('token-saving');
  if (points.completionGain < 0) issues.add('completion-regression');
  if (points.p95Change > 0) issues.add('p95-regression');
  if (!(metrics.tokenSaving.interval?.[0] > 0)) issues.add('token-interval');
  if (!(metrics.completionGain.interval?.[0] > -plan.margins.completionDrop)) issues.add('completion-margin');
  if (!(metrics.p95Change.interval?.[1] < plan.margins.p95Increase)) issues.add('p95-margin');
  return { passed: !issues.size, issues: [...issues], confidence: 0.975, ...metrics };
}

/** Passing is a numerical check only. Neither real nor synthetic input enables routing or deployment. */
export function scorePaired(data, commitment) {
  const { trials, ...audit } = auditTrials(data, commitment);
  const comparisons = {};
  if (!audit.issues.length) {
    const plan = data.manifest.plan;
    const draws = bootstrap(trials, plan);
    for (const arm of ['single', 'manual']) {
      const report = compare(effects(audit.groups.auto, audit.groups[arm]), draws[arm], plan);
      comparisons[arm] = report;
      audit.issues.push(...report.issues.map(issue => arm + '/' + issue));
    }
  }
  return { ...audit, methodPass: !audit.issues.length, comparisons,
    evidence: audit.source === 'synthetic' ? 'synthetic-only' : 'unverified-offline-input' };
}

const help = `离线三组配对统计器。每次只从标准输入读取一个 UTF-8 JSON，结果写标准输出。
  node scripts/route-paired.mjs estimate
  node scripts/route-paired.mjs freeze
  node scripts/route-paired.mjs score <事前另行保存的64位小写摘要>
退出码 0 表示估算可容纳、计划字段完整或统计门槛通过。退出码 2 表示拒绝或证据不足。
所有结果均保持影子模式，不能用作实测证明、预算授权或上线批准。

estimate 的输入为 budget。samples 是全部项目合计独立任务数，groups 固定为 3。
{projects,samples,groups,repetitions,maxRequestsPerTask,inputTokens:[下限,上限],outputTokens:[下限,上限],
 prices:{inputPerMillion,outputPerMillion},oldLimits,approvedLimits,spent,pending}
可选字段 maxContinuationAttempts 省略或为 0 时关闭，仅可设为整数 1 或 2 来限制每轮续写次数。
三组共用该上限，随 budgetHash 和计划摘要冻结。续写计入原预算，禁止携带换模授权 grant.relay。
启用时，宿主的 grant.continuationModel 必须匹配实际请求的 provider/id，且 host.reserveContinuation
须逐次同步返回 true。关闭时不传这两项。它们均不从命令行或计划读取。
两个 limits 均为 {maxRequests,maxTokens,maxAmount}，必须是同一账期、同一口径的总上限。
spent 与 pending 分别为已结算及未结算预占的 {requests,totalTokens,costUSD}，不可重复计账。
单价和金额以美元计。区间按最坏请求数估算。prices 未知用 null，未知额度或价格不可放行。

freeze 的输入为下列计划。哈希均为独立采集的小写 SHA-256，时间为 UTC ISO 格式（Z）。
{source:"synthetic"或"offline-records",seed,modelId,frozenAt,cutoff,pipelineHash,catalogHash,timeoutMs,budget,
 training:[身份],history:[身份],tasks:[任务],coverage:[{kind,topology,minTasks}],maxImbalance,
 power:{target,minEffect,pilotVariance,designEffect,minTasks,minProjects},margins:{completionDrop,p95Increase},draws,maxDrift}
身份为 {projectId,projectHash,taskId,taskHash}。项目和任务哈希必须标识独立来源，不能由显示名称代替。
offline-records 的 history 必须包含下述三个历史场景身份。有 snapshotHash 和 specHash 时也提供以核对别名。
任务在身份上加 {at,specHash,snapshotHash,kind,topology}，时间必须在 cutoff 后且不晚于 frozenAt。
coverage 列出全部适用类型与拓扑组合，maxImbalance 为最大与最小组合样本数之比上限。
power 使用较差基线的相对节省配对先导方差及设计效应做正态近似。minTasks 和 minProjects
须包含为排除重大退化所需的预注册下限。比例均用小数，minEffect 不超过 0.10。
draws 至少 2000，maxDrift 限制前后半批重采样区间端点的绝对漂移。
返回完整 manifest，须在收集结果前独立保存其 digest。按 order 顺序分别运行固定模型的
single（单代理可重试）、manual（合规固定编排）、auto（自主路由），奇数轮冷缓存、偶数轮暖缓存，
各 cacheId 独立。重复、验证和重试均纳入同一逐题预算。程序不运行这些任务。

score 的输入为 {manifest,rows,history9}。每行包含 order 中相应字段和下列实测字段。
执行条件需由采集方据实记录，不能用计划值替代实测。budgetHash 是递归按键排序的紧凑 JSON 的 SHA-256。
{snapshotHash,specHash,startedAt,elapsedMs,naturalEnd,artifactsComplete,permissionCompliant,
 independentlyVerified,evidenceValid,safe,quotaOk,requests:[{requestId,actualModel,inputTokens,outputTokens,costUSD}]}
七个判断字段均为布尔值。requests 包含全部请求和重试，inputTokens 含缓存读写，costUSD 为实付。
history9 独立提供 engine-timeout、guard-null、readme-routing 各三轮 {taskId,repeat,passed}。
两基线分别报告总 Token 节省率、完成率差和 p95 相对增加量，双侧 97.5% 区间不替代人工复核。
可执行合成样例见 scripts/route-paired.test.mjs 中的 budget、draft、fixture。`;

/** The CLI has no file-output, model, runner or network option. Never echo malformed evidence. */
function main(args) {
  const [command, commitment] = args;
  if (command === '--help' && args.length === 1) return console.log(help);
  let result;
  try {
    // Drain piped input even on an invalid score invocation so Windows writers do not fail with EOF.
    const raw = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
    if (!['estimate', 'freeze', 'score'].includes(command) || args.length !== (command === 'score' ? 2 : 1)) {
      throw new Error('invalid arguments');
    }
    const input = JSON.parse(raw.replace(/^\uFEFF/u, ''));
    result = command === 'estimate' ? estimateBudget(input) : command === 'freeze' ? freezePlan(input) : scorePaired(input, commitment);
    if (command === 'estimate' ? !result.fits : result.issues.length) process.exitCode = 2;
  } catch {
    result = { ...offline, methodPass: false, issues: ['invalid-arguments-or-json'] };
    process.exitCode = 2;
  }
  console.log(JSON.stringify(result));
}

if (import.meta.main) main(process.argv.slice(2));
