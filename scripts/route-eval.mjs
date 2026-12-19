#!/usr/bin/env node
/**
 * 09 分派对照运行器：3 个场景 × 3 种分派方式 × 3 次 = 27 个完整工程任务样本。
 *
 * 口径：
 *   - 27 是任务样本数，不是 27 次模型请求；一次任务可能发出多次请求，账本按请求 ID 去重后计数；
 *   - 每个场景用真实文件测试评分：把这一格产出的文件放进独立沙箱，跑场景自己的检查命令；
 *   - 遇限流或超额立即停止：已完成的格保留证据，剩下的格标为未运行；
 *   - 默认离线。真实 CLI 只使用受信宿主、固定模型和内置场景。
 *
 * 用法：
 *   node scripts/route-eval.mjs --dry-run
 *   node scripts/route-eval.mjs --sampler offline --out F:\harness\tmp\...\route-eval
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requireCandidateRunner } from './route-eval-verifiers/_shared.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

/** The three dispatch ways under comparison: one agent, a human's choice, the local router's choice. */
export const MODES = ['single', 'manual', 'auto'];

export const defaultPaths = {
  scenarios: join(here, 'route-eval-scenarios'),
  outDir: 'F:\\harness\\tmp\\trutina-implementation-20261211\\route-eval',
};

/** The local Magpie gateway. Reading the catalog costs nothing; a model call does. */
export const GATEWAY = 'http://127.0.0.1:3425';

/**
 * The model every request is pinned to. It is a concrete id in the live catalog, reported as
 * free with rate 0 and tool calls on. An `auto/...` alias is never used here: an alias resolves
 * per request and can land on a paid model.
 */
export const DEFAULT_PINNED_MODEL = 'workbuddy-ai/deepseek-v4.1-flash';
const PROHIBITED_MODEL = /claude|gpt|gemini/iu;

/** The raw catalog rows: the runner reads `free` and `rate`, which the harness provider ignores. */
export function parseCatalogRecords(payload) {
  if (!payload || !Array.isArray(payload.data)) throw new Error('目录响应缺少 data 数组');
  return payload.data.filter((record) => record && typeof record.id === 'string');
}

/**
 * The pinned model must exist, must be free, and must support tool calls: the expert dispatch
 * runs tools. A paid model is never accepted as a fallback.
 */
export function verifyPinnedModel(records, pinnedModelId, options = {}) {
  if (!pinnedModelId) return { ok: false, reason: 'model-missing', detail: '未指定钉住的模型' };
  if (PROHIBITED_MODEL.test(pinnedModelId)) return { ok: false, reason: 'prohibited-model', detail: `禁止的模型：${pinnedModelId}` };
  const record = records.find((item) => item.id === pinnedModelId);
  if (!record) return { ok: false, reason: 'model-missing', detail: `目录中没有 ${pinnedModelId}` };
  const { rate } = record;
  if (!Number.isFinite(rate) || rate < 0) return { ok: false, reason: 'unknown-catalog-rate', detail: `目录没有提供 ${pinnedModelId} 的有效费率` };
  if (rate !== 0 || record.free !== true) return { ok: false, reason: 'paid-model', detail: `${pinnedModelId} 未明确标为免费零费率（free=${record.free} rate=${rate}）` };
  if (options.requireTools !== false && record.tool_call !== true) {
    return { ok: false, reason: 'no-tool-call', detail: `${pinnedModelId} 不支持工具调用` };
  }
  return { ok: true, reason: 'pinned', modelId: pinnedModelId, free: true, rate, toolCall: record.tool_call === true };
}

/** Normalize IDs consistently for validation, matching and accounting. */
function requestIdOf(request) {
  return typeof request?.requestId === 'string' ? request.requestId.trim() : '';
}

/** Recognize trustworthy integer token counts, including a metered zero. */
function hasTokenUsage(request) {
  return Number.isSafeInteger(request?.inputTokens) && request.inputTokens >= 0
    && Number.isSafeInteger(request.outputTokens) && request.outputTokens >= 0
    && Number.isSafeInteger(request.inputTokens + request.outputTokens);
}

/**
 * One request must have used the pinned model and must not have been billed.
 * A fallback to a paid model is a stop condition, not a warning. A zero price is only believable
 * when the usage ledger recorded that request's own consumption: a subscription that reports
 * "free" without metering evidence is not evidence of anything.
 */
export function verifyRequest(request, pinnedModelId) {
  const requestId = requestIdOf(request);
  if (!requestId) return { ok: false, reason: 'missing-request-id', detail: '账本里有请求没有 requestId' };
  const actual = request.actualModel;
  if (typeof actual !== 'string' || !actual.trim()) return { ok: false, reason: 'missing-actual-model', detail: `请求 ${requestId} 缺少实际模型` };
  if (PROHIBITED_MODEL.test(actual)) return { ok: false, reason: 'prohibited-model', detail: `请求 ${requestId} 使用了禁止的模型 ${actual}` };
  if (actual !== pinnedModelId || (request.modelId != null && request.modelId !== pinnedModelId)) {
    return { ok: false, reason: 'model-mismatch', detail: `请求 ${requestId} 实际用了 ${actual}` };
  }
  const { rate, costUSD: cost } = request;
  if ((Number.isFinite(rate) && rate > 0) || (Number.isFinite(cost) && cost > 0)) {
    return { ok: false, reason: 'paid-fallback', detail: `请求 ${requestId} 产生费用（rate=${rate} cost=${cost}）` };
  }
  if (cost !== 0 || (rate != null && rate !== 0)) return { ok: false, reason: 'unknown-price', detail: `请求 ${requestId} 没有有效的逐请求价格证据` };
  if (request.metered !== true || !hasTokenUsage(request)) {
    return { ok: false, reason: 'unmetered-zero', detail: `请求 ${requestId} 报零价但没有打点证据` };
  }
  return { ok: true, reason: 'pinned' };
}

/** Read the catalog without spending anything: the check happens before the first model call. */
export async function readCatalog(fetcher = fetch) {
  const response = await fetcher(`${GATEWAY}/v1/models`, { headers: { accept: 'application/json' }, redirect: 'error',
    signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`目录读取失败：HTTP ${response.status}`);
  return parseCatalogRecords(await response.json());
}

/** Every cell of the plan: one scenario, one dispatch way, one repetition. */
export function planCells(scenarios, modes = MODES, repetitions = 3) {
  const cells = [];
  for (const scenario of scenarios) {
    for (const mode of modes) {
      for (let repetition = 1; repetition <= repetitions; repetition++) {
        cells.push({ id: `${scenario.id}:${mode}:${repetition}`, scenario: scenario.id, mode, repetition });
      }
    }
  }
  return cells;
}

/**
 * One request id is counted once, however many ledgers mention it: a main turn, a dispatched
 * sub-task and a retry of either may all name the same id.
 */
export function dedupeRequests(requests) {
  const unique = new Map();
  for (const request of requests ?? []) {
    const id = requestIdOf(request);
    if (!id) continue;
    const prior = unique.get(id);
    if (!prior) {
      unique.set(id, { ...request, requestId: id });
      continue;
    }
    unique.set(id, {
      ...prior,
      ...request,
      requestId: id,
      inputTokens: Math.max(nonnegative(request.inputTokens), nonnegative(prior.inputTokens)),
      outputTokens: Math.max(nonnegative(request.outputTokens), nonnegative(prior.outputTokens)),
      costUSD: Math.max(nonnegative(request.costUSD), nonnegative(prior.costUSD)),
    });
  }
  return [...unique.values()];
}

/** Keep known nonnegative usage and ignore malformed fields in totals. */
function nonnegative(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Detect conflicting observations without overwriting either original row. */
function requestConflict(requests, priorIds) {
  const observations = new Map();
  const fields = ['modelId', 'actualModel', 'inputTokens', 'outputTokens', 'costUSD', 'estimatedUSD',
    'subscriptionCredits', 'access', 'cacheReadTokens', 'cacheWriteTokens', 'rate', 'metered', 'stage', 'parentRequestId', 'attempt'];
  for (const request of requests) {
    const id = requestIdOf(request);
    if (!id) continue;
    if (priorIds.has(id)) return `请求 ${id} 已在另一格尝试出现`;
    const prior = observations.get(id) ?? {};
    for (const field of fields) {
      if (request[field] == null) continue;
      if (Object.hasOwn(prior, field) && prior[field] !== request[field]) return `请求 ${id} 的 ${field} 观测冲突`;
      prior[field] = request[field];
    }
    observations.set(id, prior);
  }
  return null;
}

/** The ledger totals of one run: request count, tokens and cost, each counted once per request id. */
export function summarizeRequests(requests) {
  const unique = dedupeRequests(requests);
  const sum = (pick) => unique.reduce((total, request) => total + nonnegative(request[pick]), 0);
  return {
    requests: unique.length,
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    totalTokens: sum('inputTokens') + sum('outputTokens'),
    costUSD: sum('costUSD'),
    ids: unique.map((request) => request.requestId),
    /** The parent/child and retry relations, kept per request id so a retry is not hidden. */
    tree: unique.map((request) => ({
      requestId: request.requestId,
      stage: request.stage ?? null,
      parentRequestId: request.parentRequestId ?? null,
      attempt: request.attempt ?? 1,
      modelId: request.modelId ?? null,
      actualModel: request.actualModel ?? null,
      inputTokens: nonnegative(request.inputTokens),
      outputTokens: nonnegative(request.outputTokens),
      costUSD: nonnegative(request.costUSD),
    })),
  };
}

/** The stop conditions: a rate limit or an exhausted budget stops the run at once. */
export function stopCheck({ cell, spent, limits }) {
  if (cell?.stop?.reason) return { stop: true, reason: cell.stop.reason, detail: cell.stop.detail ?? '', cell: cell.id ?? '' };
  if (limits.maxRequests != null && spent.requests >= limits.maxRequests) {
    return { stop: true, reason: 'budget-exceeded', detail: `request ${spent.requests} >= ${limits.maxRequests}`, cell: cell?.id ?? '' };
  }
  if (limits.maxTokens != null && spent.totalTokens >= limits.maxTokens) {
    return { stop: true, reason: 'budget-exceeded', detail: `token ${spent.totalTokens} >= ${limits.maxTokens}`, cell: cell?.id ?? '' };
  }
  if (limits.maxAmount != null && spent.costUSD >= limits.maxAmount) {
    return { stop: true, reason: 'budget-exceeded', detail: `amount ${spent.costUSD} >= ${limits.maxAmount}`, cell: cell?.id ?? '' };
  }
  return { stop: false };
}

export function loadScenarios(dir = defaultPaths.scenarios) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const scenario = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    if (!scenario?.id) throw new Error(`场景缺少 id：${name}`);
    return scenario;
  });
}

export function statePath(outDir) {
  return join(outDir, 'state.json');
}

export function loadState(outDir) {
  const path = statePath(outDir);
  if (!existsSync(path)) return { version: 2, completed: {}, stopped: null, sampler: null, attempts: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    // A half-written or edited state file stops the run: silently starting over would spend money twice.
    throw new Error(`状态文件损坏，不自动续跑：${path}（${error?.message ?? error}）。换一个 --out 目录，或显式加 --reset-state。`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`状态文件不是一个对象，不自动续跑：${path}。换一个 --out 目录，或显式加 --reset-state。`);
  }
  return {
    version: 2,
    completed: parsed.completed ?? {},
    stopped: parsed.stopped ?? null,
    sampler: parsed.sampler ?? null,
    attempts: parsed.attempts ?? {},
    pinnedModelId: parsed.pinnedModelId ?? null,
    liveAttempts: parsed.liveAttempts ?? null,
  };
}

/** The state is written to a temp file and renamed: a reader never sees half a file. */
export function saveState(outDir, state) {
  mkdirSync(outDir, { recursive: true });
  const path = statePath(outDir);
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

/** The files a cell left behind, relative to the sandbox: the record of what was produced. */
export function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(root, full).replace(/\\/g, '/'));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

/**
 * Select a repository-owned verifier. Candidate execution requires a runner supplied by trusted code.
 * @param {import('./route-eval-verifiers/_shared.mjs').CandidateRunner} candidateRunner
 */
export async function verifyExternal(scenario, sandbox, outDir, candidateRunner) {
  requireCandidateRunner(candidateRunner);
  const name = scenario?.verifier;
  if (!name) return { passed: false, exitCode: null, output: '场景缺少 verifier' };
  if (!['engine-timeout', 'guard-null', 'readme-routing'].includes(name)) {
    return { passed: false, exitCode: null, output: '场景指定的验收器未注册' };
  }
  const path = join(repoRoot, 'scripts', 'route-eval-verifiers', `${name}.mjs`);
  if (!existsSync(path)) return { passed: false, exitCode: null, output: `找不到验收器：${path}` };
  const module = await import(pathToFileURL(path).href);
  if (typeof module.verify !== 'function') return { passed: false, exitCode: null, output: `验收器 ${name} 没有 verify()` };
  return module.verify({ sandbox, outDir, candidateRunner });
}

/** A cell id must be a plain name: it becomes a directory, and it may not point anywhere else. */
const SAFE_CELL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** The raw cell id may not carry a path: no separator, no drive letter, no parent hop. */
function assertPlainCellId(cellId) {
  const raw = String(cellId ?? '');
  if (!raw || raw.length > 120) throw new Error(`格 id 无效：${cellId}`);
  if (/[\\/]/.test(raw)) throw new Error(`格 id 不安全：${cellId}`);
  if (raw.includes('..')) throw new Error(`格 id 不安全：${cellId}`);
  if (/^[A-Za-z]:/.test(raw)) throw new Error(`格 id 不安全：${cellId}`);
  if (/[\u0000-\u001f]/.test(raw)) throw new Error(`格 id 不安全：${cellId}`);
  return raw;
}

/** A short stable digest, so two different cell ids never share a directory. */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * The directory name one cell uses: a safe slug plus a digest of the original id, so two
 * different cells can never end up in one directory.
 */
export function cellDirName(cellId) {
  const raw = assertPlainCellId(cellId);
  const slug = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._-]+/, '').slice(0, 60);
  const name = `${slug || 'cell'}-${fnv1a(raw)}`;
  if (!SAFE_CELL.test(name)) throw new Error(`格 id 不安全：${cellId}`);
  return name;
}

/** The directory one cell works in. Every attempt gets its own directory; nothing is reused. */
export function cellDir(root, cellId, attempt = 1) {
  const base = resolve(root, cellDirName(cellId));
  const inside = relative(resolve(root), base);
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error(`格 id 越界：${cellId}`);
  return attempt <= 1 ? base : join(base, `attempt-${attempt}`);
}

/**
 * Materialize one cell's sandbox: the scenario's starting files plus what this cell produced.
 * The directory must be new: nothing that already exists is deleted, and a path may not leave
 * the sandbox or walk through a link.
 */
export function materialize(sandbox, scenario, produced) {
  // A link in the way would let a write land outside the sandbox.
  if (existsSync(sandbox) && lstatSync(sandbox).isSymbolicLink()) throw new Error(`沙箱目录是一个链接，拒绝写入：${sandbox}`);
  const files = { ...(scenario.fixture ?? {}), ...(produced ?? {}) };
  const root = resolve(sandbox);
  const targets = [];
  for (const [path, content] of Object.entries(files)) {
    if (!path || isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.includes('..')) {
      throw new Error(`沙箱路径不安全：${path}`);
    }
    const target = resolve(sandbox, path);
    const inside = relative(sandbox, target);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error(`沙箱路径越界：${path}`);
    // A link in the way would let a write land outside the sandbox.
    let probe = dirname(target);
    while (true) {
      if (existsSync(probe) && lstatSync(probe).isSymbolicLink()) throw new Error(`沙箱路径穿过链接：${path}`);
      if (resolve(probe) === root) break;
      const next = dirname(probe);
      if (next === probe) break;
      probe = next;
    }
    targets.push([target, content]);
  }
  // The paths are checked first: a link inside the sandbox is reported as a link, not as "not empty".
  if (existsSync(sandbox)) {
    if (readdirSync(sandbox).length) throw new Error(`沙箱目录不是空的，拒绝覆盖：${sandbox}`);
  } else {
    mkdirSync(sandbox, { recursive: true });
  }
  for (const [target, content] of targets) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  return Object.keys(files);
}

/** Run the scenario check for trusted local offline fixtures under the current user. */
export function verifyCell(sandbox, scenario, timeoutMs = 120_000) {
  const command = scenario.verify?.command;
  if (!Array.isArray(command) || !command.length) return { passed: false, exitCode: null, output: '场景缺少 verify.command' };
  // The child must not inherit the test runner's context: node refuses a recursive `node --test`
  // run, skips the files and exits 0, which would score every cell as passed.
  const env = { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  const result = spawnSync(command[0], command.slice(1), {
    cwd: sandbox,
    shell: false,
    encoding: 'utf8',
    timeout: timeoutMs,
    env,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-2000);
  return { passed: result.status === 0, exitCode: result.status ?? null, output };
}

/** Replay the historical role choice and reference patch without planning or dispatching work. */
export async function offlineAdapter({ scenario, mode, cell }) {
  let expert = null;
  if (mode === 'auto') {
    const { rankExpertRoles } = await import(pathToFileURL(join(repoRoot, 'src', 'chat', 'expert-route.ts')).href);
    const { loadAgentProfiles } = await import(pathToFileURL(join(repoRoot, 'src', 'chat', 'subagents.ts')).href);
    const { profiles } = loadAgentProfiles(join(repoRoot, '.route-eval-runtime'), null);
    const decision = rankExpertRoles({
      text: scenario.request,
      files: scenario.files ?? [],
      profiles: profiles.map((profile) => ({
        name: profile.name, description: profile.description, dispatchReason: profile.dispatchReason,
        tools: profile.tools, body: profile.body,
      })),
    });
    expert = decision.selected?.name ?? null;
  } else if (mode === 'manual') {
    expert = scenario.manualExpert ?? null;
  } else {
    expert = scenario.singleExpert ?? null;
  }
  // Main is an owner, never a child. Only look up the selected role's own patch after ranking.
  if (expert === 'main') expert = null;
  const patches = expert && scenario.patches;
  const files = patches && Object.hasOwn(patches, expert) ? patches[expert] ?? {} : {};
  const mainRequestId = `sim-${cell.id}-main`;
  const requests = [{ requestId: mainRequestId, modelId: 'simulated', stage: 'main', inputTokens: 0, outputTokens: 0, costUSD: 0 }];
  if (mode !== 'single' && expert) {
    // Preserve the synthetic parent/child ledger for comparison with historical runs.
    requests.push({ requestId: `sim-${cell.id}-child-${expert}`, modelId: 'simulated', stage: 'child', parentRequestId: mainRequestId, inputTokens: 0, outputTokens: 0, costUSD: 0 });
  }
  return { expert, files, requests, simulated: true };
}

/** Require explicit whole-run allowances before a live cell or adapter can start. */
function assertLiveLimits(limits) {
  for (const key of ['maxRequests', 'maxTokens']) {
    if (!Number.isSafeInteger(limits?.[key]) || limits[key] < 1) throw new Error(`真实调用需要显式的正整数 ${key}`);
  }
  if (limits.maxAmount != null && (!Number.isFinite(limits.maxAmount) || limits.maxAmount < 0)) {
    throw new Error('maxAmount 必须为有限非负金额');
  }
}

/** Unmetered sends retain their reserved ceiling in the allowance ledger. */
function spentForAttempt(record) {
  const tickets = record.requestAttempts;
  const byProviderId = new Map(dedupeRequests(record.requests).map(request => [request.requestId, request]));
  const knownIds = new Set(tickets.map(ticket => requestIdOf(ticket.observation)).filter(Boolean));
  const extra = record.adapterRequests.filter(request => !knownIds.has(requestIdOf(request)));
  const external = summarizeRequests(extra);
  const anonymous = extra.filter(request => !requestIdOf(request));
  /** Count observed input and output even when provider identity is missing. */
  const observedTokens = request => nonnegative(request?.inputTokens) + nonnegative(request?.outputTokens);
  const reserved = tickets.reduce((total, ticket) => {
    const observation = ticket.observation;
    const observed = byProviderId.get(requestIdOf(observation)) ?? observation;
    const minimum = observation?.metered === true && hasTokenUsage(observation) ? 0 : ticket.tokenCeiling;
    return total + Math.max(observedTokens(observed), minimum);
  }, 0);
  const anonymousCost = [...anonymous, ...tickets.map(ticket => ticket.observation).filter(item => !requestIdOf(item))]
    .reduce((sum, request) => sum + nonnegative(request?.costUSD), 0);
  return {
    requests: tickets.length + external.requests + anonymous.length,
    totalTokens: reserved + external.totalTokens + anonymous.reduce((sum, request) => sum + observedTokens(request), 0),
    costUSD: record.usage.costUSD + anonymousCost,
  };
}

/** Add allowance ledgers without dropping historical attempts. */
function addSpent(left, right) {
  return { requests: left.requests + right.requests, totalTokens: left.totalTokens + right.totalTokens, costUSD: left.costUSD + right.costUSD };
}

/** A stop verdict has the same shape at the send, response, and adapter boundaries. */
function stopVerdict(reason, detail = '') {
  return { ok: false, reason, detail };
}

/** Recover the latest cell index from complete, ordered live checkpoints. */
function restoreLiveAttempts(state, pinnedModelId) {
  const invalid = '已有真实状态缺少完整尝试账本，不能自动续跑';
  if (!Array.isArray(state.liveAttempts)) throw new Error(invalid);
  const latest = new Map();
  for (const record of state.liveAttempts) {
    if (!record || typeof record.id !== 'string' || record.modelId !== pinnedModelId
      || !Array.isArray(record.requestAttempts) || !Array.isArray(record.adapterRequests)
      || typeof record.pending !== 'boolean' || typeof record.ran !== 'boolean') throw new Error(invalid);
    const previous = latest.get(record.id);
    if (record.attempt !== (previous?.attempt ?? 0) + 1 || previous?.ran === true
      || record.attemptId !== `${record.id}:attempt-${record.attempt}`) throw new Error(invalid);
    if (record.pending) throw new Error('已有未结算的格尝试，需要先核对请求证据再续跑');
    if (record.requestAttempts.some((ticket, index) => !ticket || !Number.isSafeInteger(ticket.tokenCeiling) || ticket.tokenCeiling < 1
      || ticket.requestAttemptId !== `${record.attemptId}:request-${index + 1}` || !Object.hasOwn(ticket, 'observation'))) throw new Error(invalid);
    refreshLiveLedger(record);
    latest.set(record.id, record);
  }
  if (Object.keys(state.completed).length !== latest.size || [...latest].some(([id, record]) =>
    state.attempts[id] !== record.attempt || state.completed[id]?.attemptId !== record.attemptId)) throw new Error(invalid);
  state.completed = Object.fromEntries(latest);
}

/** Recompute usage from raw observations, retaining both sides of a conflict. */
function refreshLiveLedger(record) {
  record.requests = [...record.requestAttempts.filter(ticket => ticket.observation !== null).map(ticket => ticket.observation), ...record.adapterRequests];
  record.usage = summarizeRequests(record.requests);
}

/**
 * Live adapter contract (trusted host only).
 * Before each provider send, including retries and children, call beforeSend with the exact
 * model and a trusted upper bound on all billed input and output tokens. Send only on ok.
 * Immediately settle each permit once with afterResponse, including HTTP errors and transport
 * errors without provider IDs or usage. Never send again after a failed verdict. Return { stop:
 * verdict, requests?: supplemental raw observations, expert? } on any stop, or return the
 * completed outcome after settling all permits. Do not schedule sends outside the callback's
 * lifetime. A thrown exception preserves checkpoints but is not a successful response.
 * This runner does not own network transport; the host must enforce the bound before sending.
 */
async function runLiveCell({ adapter, candidateRunner, scenario, cell, sandbox, outDir, record, spent, limits, pinnedModelId, priorIds, checkpoint }) {
  let stopped = null;
  let closed = false;
  const observedIds = new Set(priorIds);
  /** Latch the first failed boundary so an adapter cannot obtain another send permit. */
  const halt = (reason, detail) => {
    stopped ??= stopVerdict(reason, detail);
    return stopped;
  };
  const gate = Object.freeze({
    /** Reserve the next provider send before handing its stable ID to the adapter. */
    beforeSend({ modelId, tokenCeiling } = {}) {
      if (closed) return stopVerdict('adapter-closed', '适配器已返回');
      if (stopped) return stopped;
      if (PROHIBITED_MODEL.test(modelId ?? '')) return halt('prohibited-model', `禁止的模型：${modelId}`);
      if (modelId !== pinnedModelId) return halt('model-mismatch', `发送请求的模型 ${modelId} 与钉定模型不一致`);
      if (record.requestAttempts.at(-1)?.observation === null) return halt('response-pending', '必须先结算上一条请求');
      if (!Number.isSafeInteger(tokenCeiling) || tokenCeiling < 1) return halt('missing-request-bound', '发送前需要可信的输入和输出总 token 上界');
      const current = addSpent(spent, spentForAttempt(record));
      const budget = stopCheck({ spent: current, limits });
      if (budget.stop) return halt(budget.reason, budget.detail);
      if (tokenCeiling > limits.maxTokens - current.totalTokens) {
        return halt('budget-exceeded', `请求上界 ${tokenCeiling} 超出剩余 token 额度 ${limits.maxTokens - current.totalTokens}`);
      }
      const requestAttemptId = `${record.attemptId}:request-${record.requestAttempts.length + 1}`;
      record.requestAttempts.push({ requestAttemptId, tokenCeiling, observation: null });
      checkpoint();
      return { ok: true, requestAttemptId };
    },
    /** Settle a specific admitted send and preserve observations before returning a stop. */
    afterResponse(requestAttemptId, observation) {
      if (closed) return stopVerdict('adapter-closed', '适配器已返回');
      const ticket = record.requestAttempts.at(-1);
      if (!ticket || ticket.requestAttemptId !== requestAttemptId || ticket.observation !== null || !observation || typeof observation !== 'object') {
        if (observation != null) {
          record.adapterRequests.push(structuredClone(observation));
          refreshLiveLedger(record);
          checkpoint();
        }
        return halt('unexpected-response', '响应没有匹配的待结算请求');
      }
      ticket.observation = structuredClone(observation);
      refreshLiveLedger(record);
      checkpoint();
      if (observation.stop?.reason) return halt(observation.stop.reason, observation.stop.detail);
      if (observation.httpStatus === 429) return halt('rate-limited', 'HTTP 429');
      if (observation.httpStatus >= 400) return halt('provider-http-error', `HTTP ${observation.httpStatus}`);
      const checked = verifyRequest(observation, pinnedModelId);
      if (!checked.ok) return halt(checked.reason, checked.detail);
      const id = requestIdOf(observation);
      if (observedIds.has(id)) return halt('conflicting-request', `请求 ${id} 已在另一条发送尝试出现`);
      observedIds.add(id);
      if (observation.inputTokens + observation.outputTokens > ticket.tokenCeiling) {
        return halt('request-token-overrun', `请求 ${id} 的实际用量超出发送前上界`);
      }
      return { ok: true };
    },
  });

  let outcome;
  try {
    outcome = await adapter({ scenario, mode: cell.mode, repetition: cell.repetition, modelId: pinnedModelId, cell, sandbox,
      project: repoRoot, attempt: record.attempt, attemptId: record.attemptId, gate });
  } catch (error) {
    halt('adapter-error', error?.message ?? String(error));
  } finally {
    closed = true;
  }
  if (Array.isArray(outcome?.requests)) record.adapterRequests.push(...outcome.requests);
  else if (outcome?.requests != null) halt('invalid-ledger', '适配器返回的 requests 必须为数组');
  record.expert = outcome?.expert ?? null;
  if (outcome?.why) record.routingWhy = outcome.why;
  refreshLiveLedger(record);
  try {
    record.files = listFiles(sandbox);
  } catch (error) {
    record.fileEvidenceError = error?.message ?? String(error);
    halt('artifact-read-error', record.fileEvidenceError);
  }
  checkpoint();
  if (outcome?.stop?.reason) return stopVerdict(outcome.stop.reason, outcome.stop.detail);
  if (stopped) return stopped;
  const conflict = requestConflict(record.requests, priorIds);
  if (conflict) return stopVerdict('conflicting-request', conflict);
  if (!record.requests.length && !record.requestAttempts.length) return stopVerdict('ledger-empty', '这一格没有任何模型请求记录');
  const invalid = record.requests.map(request => verifyRequest(request, pinnedModelId)).find(check => !check.ok);
  if (invalid) return invalid;
  if (record.requestAttempts.some(ticket => ticket.observation === null)) return stopVerdict('response-pending', '适配器返回时仍有请求未结算');
  if (record.requests.some(request => !observedIds.has(requestIdOf(request)))) {
    return stopVerdict('request-not-gated', '账本出现未通过发送与响应门控的请求');
  }
  try {
    const score = await verifyExternal(scenario, sandbox, outDir, candidateRunner);
    Object.assign(record, { score: score.passed ? 'pass' : 'fail', exitCode: score.exitCode, output: score.output,
      verifierChecks: score.checks ?? null, ran: true });
  } catch (error) {
    return stopVerdict('verifier-error', error?.message ?? String(error));
  }
  return { ok: true };
}

/**
 * Run the plan. `resume` keeps the evidence of the cells that already ran; a stop condition ends
 * the run at once and leaves the remaining cells unrun.
 */
export async function runRouteEval(options) {
  const {
    scenarios, modes = MODES, repetitions = 3, outDir = defaultPaths.outDir, sampler = 'offline',
    adapter = null, modelId = null, approvedBy = null, limits = {}, resume = false, retryBlocked = false,
    dryRun = false, resetState = false, catalogRecords = null, candidateRunner = null,
  } = options ?? {};
  const live = sampler === 'live';
  const pinnedModelId = modelId ?? DEFAULT_PINNED_MODEL;
  if (live) {
    requireCandidateRunner(candidateRunner);
    if (typeof adapter !== 'function') throw new Error('真实调用需要 --adapter：运行器自己不发模型请求');
    if (typeof approvedBy !== 'string' || !approvedBy.trim()) throw new Error('真实调用需要 --approved-by：额度与停止条件由人确认');
    if (typeof pinnedModelId !== 'string' || !pinnedModelId.trim()) throw new Error('需要有效的钉定模型');
    if (PROHIBITED_MODEL.test(pinnedModelId)) throw new Error(`禁止的模型：${pinnedModelId}`);
    if (pinnedModelId.startsWith('auto/')) throw new Error(`钉住的模型不能是 auto 别名：${pinnedModelId}`);
    assertLiveLimits(limits);
    if (resetState) throw new Error('真实调用不能重置账本，请使用新的 --out 目录');
  }
  const cells = planCells(scenarios, modes, repetitions);
  if (live && !resume && existsSync(statePath(outDir))) throw new Error('输出目录已有状态，真实调用请显式续跑或使用新的 --out 目录');
  const state = resume ? loadState(outDir) : { version: 2, completed: {}, stopped: null, sampler: null, attempts: {} };
  state.attempts ??= {};
  if (resetState) {
    state.completed = {};
    state.stopped = null;
  }
  if (resume && state.sampler && state.sampler !== sampler) {
    throw new Error(`上一次跑的是 ${state.sampler}，这次是 ${sampler}：离线与真实不可自动续跑。换一个 --out 目录，或显式加 --reset-state。`);
  }
  if (live && state.sampler === 'live') {
    if (state.pinnedModelId !== pinnedModelId) throw new Error('续跑时不得更换钉定模型');
    restoreLiveAttempts(state, pinnedModelId);
  }
  if (live) state.liveAttempts ??= [];
  if (resume) {
    // The operator asked to continue: the previous stop reason must not end this run at once.
    state.stopped = null;
    if (retryBlocked && !live) {
      // A cell that stopped before finishing may be attempted again on request.
      for (const [id, record] of Object.entries(state.completed)) {
        if (record.ran === false) delete state.completed[id];
      }
    }
  }
  let spent = { requests: 0, totalTokens: 0, costUSD: 0 };
  const priorIds = new Set();
  if (live) {
    for (const record of state.liveAttempts) {
      spent = addSpent(spent, spentForAttempt(record));
      for (const id of record.usage.ids) priorIds.add(id);
    }
  }
  const byId = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  const sandboxRoot = join(outDir, 'sandbox');
  state.sampler = sampler;
  state.pinnedModelId = pinnedModelId;
  /** Stop the run and keep the evidence: the next real call must not happen. */
  const stopRun = (reason, detail, cellId) => {
    state.stopped = { reason, detail: detail ?? '', cell: cellId ?? '', at: new Date().toISOString() };
    saveState(outDir, state);
  };

  for (const cell of cells) {
    const done = state.completed[cell.id];
    if (done && !(live && resume && retryBlocked && done.ran === false)) {
      if (!live) spent = addSpent(spent, done.usage ?? { requests: 0, totalTokens: 0, costUSD: 0 });
      continue;
    }
    if (state.stopped) break;
    if (dryRun) continue;
    const allowance = stopCheck({ cell, spent, limits });
    if (allowance.stop) {
      stopRun(allowance.reason, allowance.detail, cell.id);
      break;
    }
    const scenario = byId.get(cell.scenario);
    // Every attempt of a cell gets its own directory: nothing is ever reused or overwritten.
    const attempt = (state.attempts[cell.id] ?? 0) + 1;
    const sandbox = cellDir(sandboxRoot, cell.id, attempt);
    if (live) {
      let pinned;
      try {
        pinned = verifyPinnedModel(catalogRecords ?? await readCatalog(), pinnedModelId);
      } catch (error) {
        stopRun('catalog-unavailable', error?.message ?? String(error), cell.id);
        break;
      }
      if (!pinned.ok) {
        stopRun(pinned.reason === 'paid-model' ? 'model-not-free' : pinned.reason, pinned.detail, cell.id);
        break;
      }
      state.pinned = pinned;
      materialize(sandbox, scenario, {});
      const record = {
        ...cell, attempt, attemptId: `${cell.id}:attempt-${attempt}`, pending: true, requestAttempts: [], adapterRequests: [],
        expert: null, simulated: false, files: [], score: 'stopped', exitCode: null, output: '',
        usage: summarizeRequests([]), requests: [], modelId: pinnedModelId, ran: false,
      };
      state.attempts[cell.id] = attempt;
      state.liveAttempts.push(record);
      state.completed[cell.id] = record;
      const checkpoint = () => saveState(outDir, state);
      checkpoint();
      const startedAt = performance.now();
      const verdict = await runLiveCell({ adapter, candidateRunner, scenario, cell, sandbox, outDir, record, spent, limits, pinnedModelId, priorIds, checkpoint });
      record.elapsedMs = Math.round(performance.now() - startedAt);
      record.writeDomain = scenario.candidateFiles ?? scenario.files ?? [];
      record.pending = false;
      spent = addSpent(spent, spentForAttempt(record));
      for (const id of record.usage.ids) priorIds.add(id);
      if (!verdict.ok) {
        record.stop = { reason: verdict.reason, detail: verdict.detail ?? '' };
        stopRun(record.stop.reason, record.stop.detail, cell.id);
        break;
      }
      checkpoint();
      continue;
    }
    state.attempts[cell.id] = attempt;
    const outcome = adapter
      ? await adapter({ scenario, mode: cell.mode, repetition: cell.repetition, modelId: pinnedModelId, cell, sandbox, project: repoRoot })
      : await offlineAdapter({ scenario, mode: cell.mode, repetition: cell.repetition, cell, sandbox });
    const files = materialize(sandbox, scenario, outcome.files);
    const score = verifyCell(sandbox, scenario);
    const usage = summarizeRequests(outcome.requests);
    const record = {
      id: cell.id, scenario: cell.scenario, mode: cell.mode, repetition: cell.repetition,
      expert: outcome.expert ?? null, simulated: outcome.simulated === true,
      ...(!adapter ? { historicalRoleMatch: true } : {}),
      files, score: score.passed ? 'pass' : 'fail', exitCode: score.exitCode, output: score.output,
      usage, requests: outcome.requests ?? [], modelId: modelId ?? 'simulated',
      ran: true,
    };
    spent = addSpent(spent, usage);
    state.completed[cell.id] = record;
    saveState(outDir, state);
    const check = stopCheck({ cell: { ...record, stop: outcome.stop }, spent, limits });
    if (check.stop) {
      // The cell did not finish: its evidence stays, but it is not counted as a completed run.
      record.ran = false;
      record.score = 'stopped';
      record.stop = { reason: check.reason, detail: check.detail };
      state.completed[cell.id] = record;
      stopRun(check.reason, check.detail, check.cell);
      break;
    }
  }

  const report = summarize(cells, state, { sampler, spent, scenarios: scenarios.length, modes, repetitions });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}

/** The comparison the operator reads: per mode, how many cells passed and what they cost. */
export function summarize(cells, state, context) {
  const byMode = new Map();
  for (const cell of cells) {
    const bucket = byMode.get(cell.mode) ?? { mode: cell.mode, cells: 0, passed: 0, failed: 0, notRun: 0, requests: 0, totalTokens: 0, costUSD: 0 };
    const record = state.completed[cell.id];
    bucket.cells += 1;
    if (!record || record.ran === false) { bucket.notRun += 1; byMode.set(cell.mode, bucket); continue; }
    if (record.score === 'pass') bucket.passed += 1; else bucket.failed += 1;
    bucket.requests += record.usage?.requests ?? 0;
    bucket.totalTokens += record.usage?.totalTokens ?? 0;
    bucket.costUSD = Number((bucket.costUSD + (record.usage?.costUSD ?? 0)).toFixed(6));
    byMode.set(cell.mode, bucket);
  }
  const ran = cells.map(cell => state.completed[cell.id]).filter(record => record && record.ran !== false);
  // A resumed report may also contain records from a custom adapter.
  const historical = context.sampler === 'offline' && ran.length > 0 && ran.every(record => record.historicalRoleMatch && record.simulated);
  return {
    kind: context.sampler === 'live' ? 'live-evaluation' : 'offline-rehearsal',
    ...(historical ? { replay: { method: 'historical role match', artifacts: 'synthetic reference patches',
      production: false, realRequests: 0 } } : {}),
    sampler: context.sampler,
    scenarios: context.scenarios, modes: context.modes, repetitions: context.repetitions,
    planned: cells.length, ran: ran.length,
    stopped: state.stopped,
    byMode: [...byMode.values()],
    expertHits: ran.filter((record) => record.expert && record.score === 'pass').length,
    totalTokens: ran.reduce((sum, record) => sum + (record.usage?.totalTokens ?? 0), 0),
    costUSD: Number(ran.reduce((sum, record) => sum + (record.usage?.costUSD ?? 0), 0).toFixed(6)),
    requests: ran.reduce((sum, record) => sum + (record.usage?.requests ?? 0), 0),
    ...(context.sampler === 'live' ? { spent: context.spent } : {}),
  };
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) values[key] = true;
    else { values[key] = next; index++; }
  }
  return values;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const values = parseArgs(process.argv.slice(2));
  const live = values.sampler === 'live';
  if (live && (values.adapter || values['candidate-runner'])) requireCandidateRunner(null);
  if (live && (values.scenarios || values.modes || values.repetitions || values['retry-blocked'])) {
    throw new Error('真实 CLI 固定使用受信宿主、内置场景和 27 格计划，不会重试已触发止损的任务');
  }
  const outDir = values.out ? resolve(String(values.out)) : defaultPaths.outDir;
  const scenarios = loadScenarios(values.scenarios ? resolve(String(values.scenarios)) : defaultPaths.scenarios);
  const modes = typeof values.modes === 'string' ? String(values.modes).split(',').map((mode) => mode.trim()).filter(Boolean) : MODES;
  const repetitions = values.repetitions ? Number(values.repetitions) : 3;
  const limits = {
    maxRequests: typeof values['max-requests'] === 'string' && values['max-requests'].trim() ? Number(values['max-requests']) : null,
    maxTokens: typeof values['max-tokens'] === 'string' && values['max-tokens'].trim() ? Number(values['max-tokens']) : null,
    maxAmount: typeof values['max-amount'] === 'string' && values['max-amount'].trim() ? Number(values['max-amount']) : null,
  };
  const cells = planCells(scenarios, modes, repetitions);
  if (values['dry-run']) {
    console.log(JSON.stringify({ kind: 'plan', planned: cells.length, scenarios: scenarios.map((scenario) => scenario.id), modes, repetitions }, null, 2));
  } else {
    if (live && [values.out, values.model, values['approved-by']].some(value => typeof value !== 'string' || !value.trim())) {
      throw new Error('真实 CLI 需要显式指定 --out、--model 与 --approved-by');
    }
    let host = {};
    let preparedScenarios = scenarios;
    if (live) {
      assertLiveLimits(limits);
      const { bindCandidatePaths, createLiveRouteHost } = await import('./route-eval-live-host.mjs');
      preparedScenarios = scenarios.map(bindCandidatePaths);
      host = await createLiveRouteHost({ outDir });
    }
    const module = !live && values.adapter ? await import(pathToFileURL(resolve(String(values.adapter))).href) : null;
    const adapter = host.adapter ?? (module ? (module.routeEvalAdapter ?? module.default ?? module.adapter ?? null) : null);
    if (module && typeof adapter !== 'function') {
      throw new Error(`适配器 ${values.adapter} 没有导出 routeEvalAdapter 函数`);
    }
    const report = await runRouteEval({
      scenarios: preparedScenarios, modes, repetitions, outDir, candidateRunner: host.candidateRunner,
      sampler: typeof values.sampler === 'string' ? values.sampler : 'offline',
      adapter, modelId: values.model ?? DEFAULT_PINNED_MODEL, approvedBy: values['approved-by'] ?? null,
      limits, resume: values.resume === true, retryBlocked: values['retry-blocked'] === true,
      resetState: values['reset-state'] === true,
    });
    console.log(JSON.stringify(report, null, 2));
  }
}
