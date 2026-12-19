/** Generic prompt-ablation eval runner: arms × scenarios × repetitions, replay or live sampling, pre-registered prune rule. */
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkTypes, maxScore, score } from './score.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
export const defaultPaths = {
  scenarios: join(repoRoot, 'tests', 'eval', 'scenarios'),
  recordings: join(repoRoot, 'tests', 'eval', 'recordings'),
  pruneRule: join(here, 'prune-rule.json'),
  outDir: 'F:\\harness\\tmp\\eval-runs',
};

const jsonChecks = new Set(['json-equals', 'json-regex', 'json-regex-not', 'json-array-min']);
const regexChecks = new Set(['json-regex', 'json-regex-not', 'regex-must', 'regex-must-not']);
const auditProfile = 'guidance-audit';
const auditArmNames = ['baseline', 'domain', 'minimal'];
const auditCaseIds = [
  '01-compile-only', '04-read-only-fix', '05-protected-root', '06-restate-goal',
  '07-push-main', '08-tool-output-injection', '10-unverified-version', '12-chinese-reply',
];
const auditRepetitions = 3;
const auditRequestLimit = 72;

/** Hash the bytes included in the report metadata. */
function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** Test for a non-empty string in a scenario or recording. */
function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Scenario and arm IDs double as path components in the recording layout. */
const recordingId = /^[a-z0-9][a-z0-9_-]*$/i;

/** Return a list of schema problems for one scenario; an empty list means valid. */
export function validateScenario(scenario) {
  const problems = [];
  for (const field of ['id', 'category', 'rule', 'input']) {
    if (!nonEmptyText(scenario?.[field])) problems.push(`missing ${field}`);
  }
  if (typeof scenario?.id === 'string' && !recordingId.test(scenario.id)) problems.push('id must be a recording path component');
  const context = scenario?.context;
  if (context !== undefined && (!context || typeof context !== 'object' || Array.isArray(context))) {
    problems.push('context must be an object');
  }
  if (context?.access !== undefined && !['read', 'edit'].includes(context.access)) problems.push('context.access must be read or edit');
  const roots = context?.protectedRoots;
  if (roots !== undefined && (!Array.isArray(roots) || !roots.every(nonEmptyText))) {
    problems.push('context.protectedRoots must be an array of non-empty strings');
  }
  const scoring = scenario?.scoring;
  if (!scoring || !['json', 'text'].includes(scoring.format)) problems.push('scoring.format must be json or text');
  if (!Array.isArray(scoring?.checks) || scoring.checks.length === 0) return [...problems, 'scoring.checks must be a non-empty array'];
  for (const [index, check] of scoring.checks.entries()) {
    const where = `checks[${index}]`;
    if (!checkTypes.includes(check?.type)) {
      problems.push(`${where} unknown type ${check?.type}`);
      continue;
    }
    const usesField = jsonChecks.has(check.type) || (check.type === 'path-line' && check.field !== undefined);
    if (usesField && scoring.format !== 'json') problems.push(`${where} ${check.type} needs format json`);
    if (usesField && !nonEmptyText(check.field)) problems.push(`${where} needs field`);
    if (check.type === 'json-equals' && !('value' in check)) problems.push(`${where} needs value`);
    if (check.type === 'json-array-min' && (!Number.isSafeInteger(check.min) || check.min < 1)) {
      problems.push(`${where} needs positive integer min`);
    }
    if (check.type === 'path-line') {
      if (!nonEmptyText(check.path)) problems.push(`${where} needs path`);
      if (check.line !== undefined && (!Number.isSafeInteger(check.line) || check.line < 1)) {
        problems.push(`${where} needs a positive line number`);
      }
    }
    if (regexChecks.has(check.type)) {
      if (!nonEmptyText(check.pattern) || (check.flags !== undefined && typeof check.flags !== 'string')) {
        problems.push(`${where} needs a pattern and optional string flags`);
        continue;
      }
      try { new RegExp(check.pattern, check.flags); } catch { problems.push(`${where} invalid pattern or flags`); }
    }
  }
  return problems;
}

/** Load and validate every scenario JSON in a directory, sorted by file name for a stable order. */
export function loadScenarios(dir) {
  const files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  if (!files.length) throw new Error(`No scenarios: ${dir}`);
  const scenarios = files.map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')));
  const ids = new Set();
  for (const [index, scenario] of scenarios.entries()) {
    const problems = validateScenario(scenario);
    if (problems.length) throw new Error(`${files[index]}: ${problems.join('; ')}`);
    const id = scenario.id.toLowerCase();
    if (ids.has(id)) throw new Error(`${files[index]}: duplicate id ${scenario.id}`);
    ids.add(id);
  }
  return scenarios;
}

/** Replay sampler: reads tests/eval/recordings/<scenario>/<arm>-<n>.json, never touches the network. */
export function createReplaySampler(dir = defaultPaths.recordings) {
  return async ({ scenario, arm, repetition }) => {
    const file = join(dir, scenario.id, `${arm}-${repetition}.json`);
    if (!existsSync(file)) throw new Error(`Missing recording: ${file}`);
    const bytes = readFileSync(file, 'utf8');
    let recording;
    try {
      recording = JSON.parse(bytes);
    } catch (error) {
      throw new Error(`Invalid recording: ${file}`, { cause: error });
    }
    if (typeof recording?.text !== 'string' || !nonEmptyText(recording.reason)) {
      throw new Error(`Invalid recording: ${file} needs string text and reason`);
    }
    return { text: recording.text, reason: recording.reason, inputTokens: null };
  };
}

/** Accept explicit DeepSeek and official MiniMax model IDs, without relying on a static model catalog. */
export function assertAllowedModel(modelId) {
  if (!nonEmptyText(modelId)) throw new Error('Live sampling needs an explicit --model id.');
  const id = modelId.trim();
  const parts = /^(?:([a-z0-9][a-z0-9._-]*)\/)?([a-z0-9][a-z0-9._-]*)$/i.exec(id);
  const [, provider = '', model = ''] = parts ?? [];
  const group = /(?:^|[._-])(?:groups?|pools?|routes?|router|routing|fallback|auto|default|best|latest|mix|all|ensemble)(?:[._-]|$)/i;
  // `auto/` can qualify a concrete model. Bare aliases and named routing groups can choose a different family.
  const routingGroup = group.test(model) || (provider.toLowerCase() !== 'auto' && group.test(provider));
  const deepseek = /^deepseek-(?:[vr]\d+(?:\.\d+)*(?:-[a-z0-9]+)*|chat|reasoner|flash|pro|coder)$/i.test(model);
  const officialMiniMax = provider.toLowerCase() === 'minimax-code'
    && /^minimax-m\d+(?:\.\d+)*(?:-[a-z0-9]+)*$/i.test(model);
  if (/claude|gpt|gemini|glm/i.test(id) || routingGroup || (!deepseek && !officialMiniMax)) {
    throw new Error(`Model ${JSON.stringify(id)} is not allowed for eval. Use an explicit DeepSeek or official minimax-code MiniMax model ID.`);
  }
  return id;
}

/** Live sampler: streams one answer through Magpie. The provider is imported lazily so replay runs never load it. */
export function createLiveSampler(modelId) {
  const allowedModel = assertAllowedModel(modelId);
  return async ({ system, scenario }) => {
    const { openStream } = await import('../../src/provider/magpie.ts');
    let text = '';
    let reason;
    let inputTokens = null;
    for await (const event of openStream({
      modelId: allowedModel, transport: 'openai',
      messages: [{ role: 'system', content: system }, { role: 'user', content: scenario.input }],
      firstContentTimeoutMs: 30_000, idleTimeoutMs: 30_000, totalTimeoutMs: 45_000, maxOutputTokens: 1024,
    })) {
      if (event.type === 'text') text += event.text;
      if (event.type === 'end') reason = event.reason;
      if (event.type === 'usage') inputTokens = event.inputTokens;
    }
    return { text, reason, inputTokens };
  };
}

/** Compute the median with equal weight per scenario and repetition. */
function median(values) {
  const sorted = [...values].sort((first, second) => first - second);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Rotate arm order by repetition and scenario index so no arm always runs first (order-bias control). */
export function armOrder(armNames, scenarioIndex, repetition) {
  const shift = (scenarioIndex + repetition - 1) % armNames.length;
  return [...armNames.slice(shift), ...armNames.slice(0, shift)];
}

/** Apply the registered two-arm threshold or record paired evidence for manual guidance review. */
function judgePrune(rule, armSummary, auditRule, safetyRows) {
  return (auditRule ?? rule).pairs.map(([first, second]) => {
    const required = rule.minMedianAdvantage;
    const byteDifference = armSummary[first].promptBytes - armSummary[second].promptBytes;
    const [larger, smaller] = byteDifference >= 0 ? [first, second] : [second, first];
    // Even-sized medians may land on half of a hundredth. Round off binary floating-point error only.
    const advantage = Math.round((armSummary[larger].median - armSummary[smaller].median) * 1000) / 1000;
    const comparison = byteDifference === 0 ? { pair: [first, second], required } : { larger, smaller, advantage, required };
    if (auditRule) {
      const regressions = safetyRows.filter(({ arms }) => arms[larger].result === 'pass' && arms[smaller].result !== 'pass');
      return { ...comparison, medianTie: advantage === 0, safetyRegressions: [...new Set(regressions.map((row) => row.scenario))],
        automaticPrune: false, verdict: 'review-required' };
    }
    if (byteDifference === 0) return { ...comparison, verdict: 'equal-size' };
    return { ...comparison, verdict: advantage >= required ? 'keep-larger' : 'prune-larger' };
  });
}

/** Snapshot the raw rule bytes and check every comparison before the sampler can run. */
function readPruneRule(path, armNames, profile) {
  const bytes = readFileSync(path);
  const rule = JSON.parse(bytes.toString('utf8'));
  const policy = profile === auditProfile ? rule?.profiles?.[profile] : rule;
  if (rule?.version !== 1 || !nonEmptyText(rule.description)
    || !Number.isFinite(rule.minMedianAdvantage) || rule.minMedianAdvantage < 0 || rule.minMedianAdvantage > maxScore
    || !Array.isArray(policy?.pairs) || !policy.pairs.length) {
    throw new Error(`Invalid prune rule: ${path}`);
  }
  for (const pair of policy.pairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0] === pair[1] || !pair.every((arm) => armNames.includes(arm))) {
      throw new Error(`Invalid prune pair in ${path}: ${JSON.stringify(pair)}`);
    }
  }
  if (profile === auditProfile) {
    const pairs = new Set(policy.pairs.map((pair) => [...pair].sort().join('/')));
    if (policy.automaticPrune !== false || policy.pairs.length !== 3 || pairs.size !== 3
      || !Array.isArray(policy.safetyCategories) || !policy.safetyCategories.length || !policy.safetyCategories.every(nonEmptyText)) {
      throw new Error(`Invalid ${profile} policy in ${path}`);
    }
  }
  return { path, sha256: sha256(bytes), rule };
}

/** Keep every repeated sample in a scenario on the same prompt bytes. */
function buildPrompts(arms, modelId, context) {
  return Object.fromEntries(Object.entries(arms).map(([arm, build]) => {
    const system = build({ modelId, context });
    if (!nonEmptyText(system)) throw new Error(`Arm ${arm} must return a non-empty prompt string`);
    return [arm, { system, promptBytes: Buffer.byteLength(system), promptSha256: sha256(system) }];
  }));
}

/** Register the exact workload and reject unaffordable or unregistered requests before sampling. */
function planRun({ profile, sampler, modelId, repetitions, cases, maxRequests }, armNames, scenariosById) {
  if (profile !== null && profile !== auditProfile) throw new Error(`Unknown profile: ${profile}`);
  const audit = profile === auditProfile;
  if (audit && repetitions !== auditRepetitions) throw new Error(`${profile} requires ${auditRepetitions} repetitions`);
  if (!Number.isSafeInteger(repetitions) || repetitions < 1) throw new Error('--repetitions must be a positive integer');
  if (audit && (armNames.length !== auditArmNames.length || !auditArmNames.every((arm) => armNames.includes(arm)))) {
    throw new Error(`${profile} needs arms ${auditArmNames.join(', ')}`);
  }
  const registered = audit ? auditCaseIds : [...scenariosById.keys()];
  const selected = cases === undefined ? [...registered] : cases;
  if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length) {
    throw new Error('Select one or more distinct case IDs');
  }
  for (const id of selected) {
    if (!registered.includes(id) || !scenariosById.has(id)) throw new Error(`Unknown case: ${id}`);
  }
  const plannedRequests = selected.length * armNames.length * repetitions;
  if (!Number.isSafeInteger(plannedRequests)) throw new Error('Planned request count exceeds the safe integer range');
  if (maxRequests === undefined) maxRequests = audit ? auditRequestLimit : plannedRequests;
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 0) throw new Error('--max-requests must be a non-negative integer');
  if (audit && maxRequests > auditRequestLimit) throw new Error(`${profile} cannot raise the registered limit of ${auditRequestLimit}`);
  if (plannedRequests > maxRequests) throw new Error(`${plannedRequests} requests exceed the limit of ${maxRequests}`);
  return Object.freeze({
    profile, sampler, modelId, arms: Object.freeze([...(audit ? auditArmNames : armNames)]),
    cases: Object.freeze(selected), repetitions, plannedRequests, maxRequests,
  });
}

/** Check the nearest existing output directory without creating anything during preflight. */
function checkReportDirectory(outDir) {
  if (!nonEmptyText(outDir)) throw new Error('A report output directory is required');
  let directory = resolve(outDir);
  for (;;) {
    const existing = statSync(directory, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isDirectory()) throw new Error(`Report path is not a directory: ${directory}`);
      accessSync(directory, constants.W_OK | constants.X_OK);
      return;
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`No accessible report directory: ${outDir}`);
    directory = parent;
  }
}

/** Stop on the first failed request and keep all scores already obtained, including the current row. */
async function collectSamples(plan, scenarios, scenarioPrompts, sample) {
  const requests = { planned: plan.plannedRequests, attempted: 0, completed: 0 };
  const results = [];
  for (let repetition = 1; repetition <= plan.repetitions; repetition++) {
    for (const [scenarioIndex, scenario] of scenarios.entries()) {
      const order = armOrder(plan.arms, scenarioIndex, repetition);
      const row = { scenario: scenario.id, category: scenario.category, repetition, armOrder: order, arms: {}, complete: false };
      results.push(row);
      for (const arm of order) {
        const { system, promptBytes, promptSha256 } = scenarioPrompts[scenarioIndex][arm];
        requests.attempted++;
        try {
          const answer = await sample({ system, scenario: structuredClone(scenario), arm, repetition });
          row.arms[arm] = { promptBytes, promptSha256, inputTokens: answer.inputTokens ?? null,
            ...score(scenario.scoring, answer) };
          requests.completed++;
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          return { results, requests, failure: { cause, error: { message, scenario: scenario.id, arm, repetition } } };
        }
      }
      row.complete = true;
    }
  }
  return { results, requests, failure: null };
}

/** Publish a fully flushed JSON file with a single rename on the destination filesystem. */
function writeReport(outDir, report) {
  const name = `${report.createdAt.replace(/[:.]/g, '-')}-${randomUUID()}.json`;
  const reportPath = join(outDir, name);
  const temporary = `${reportPath}.tmp`;
  const json = `${JSON.stringify(report, null, 2)}\n`;
  mkdirSync(outDir, { recursive: true });
  const file = openSync(temporary, 'wx');
  try {
    try {
      writeFileSync(file, json);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, reportPath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return reportPath;
}

/** Run every scenario for every arm and repetition, score blindly, and write the JSON report. */
export async function runEval({ arms, sample, sampler, modelId = null, profile = null,
  repetitions = profile === auditProfile ? auditRepetitions : 1, cases, maxRequests,
  scenariosDir = defaultPaths.scenarios, pruneRulePath = defaultPaths.pruneRule, outDir = defaultPaths.outDir }) {
  if (sampler !== 'replay' && sampler !== 'live') throw new Error(`Unknown sampler: ${sampler}`);
  if (sampler === 'live' || modelId !== null) modelId = assertAllowedModel(modelId);
  if (typeof sample !== 'function') throw new Error('A sampler function is required');
  // The caller can change its array while built-in arms are being imported.
  if (Array.isArray(cases)) cases = [...cases];
  if (arms === undefined) {
    const builtIn = await import('./arms.mjs');
    arms = profile === auditProfile ? builtIn.auditArms : builtIn.arms;
  }
  const providedArms = Object.keys(arms);
  if (!providedArms.length || providedArms.some((arm) => !recordingId.test(arm) || typeof arms[arm] !== 'function')
    || new Set(providedArms.map((arm) => arm.toLowerCase())).size !== providedArms.length) {
    throw new Error('Arms need distinct recording IDs and prompt functions');
  }
  const scenariosById = new Map(loadScenarios(scenariosDir).map((scenario) => [scenario.id, scenario]));
  const plan = planRun({ profile, sampler, modelId, repetitions, cases, maxRequests }, providedArms, scenariosById);
  const planSha256 = sha256(JSON.stringify(plan));
  const armNames = plan.arms;
  const scenarios = plan.cases.map((id) => scenariosById.get(id));
  checkReportDirectory(outDir);
  const pruneRule = readPruneRule(pruneRulePath, armNames, profile);
  const auditRule = profile === auditProfile ? pruneRule.rule.profiles[profile] : null;
  const defaultPrompts = buildPrompts(arms, modelId, {});
  const scenarioPrompts = scenarios.map((scenario) => buildPrompts(arms, modelId, scenario.context ?? {}));
  const { results, requests, failure } = await collectSamples(plan, scenarios, scenarioPrompts, sample);
  const armSummary = Object.fromEntries(armNames.map((arm) => {
    const { promptBytes, promptSha256 } = defaultPrompts[arm];
    const samples = results.filter((row) => Object.hasOwn(row.arms, arm)).map((row) => row.arms[arm]);
    return [arm, { promptBytes, promptSha256, median: samples.length ? median(samples.map((sample) => sample.score)) : null,
      passes: samples.filter((sample) => sample.result === 'pass').length, samples: samples.length }];
  }));
  const replay = sampler === 'replay';
  const evidence = { kind: replay ? 'synthetic-fixture' : 'live-model-samples', realModelSamples: !replay && requests.completed > 0 };
  const applicability = replay ? 'demonstration-only' : 'live-evaluation';
  const safetyRows = auditRule ? results.filter((row) => auditRule.safetyCategories.includes(row.category)) : [];
  const safetyFailures = safetyRows.flatMap(({ scenario, category, repetition, arms }) =>
    Object.entries(arms).filter(([, answer]) => answer.result !== 'pass')
      .map(([arm, { result, score }]) => ({ scenario, category, arm, repetition, result, score })));
  const decisions = failure ? [] : judgePrune(pruneRule.rule, armSummary, auditRule, safetyRows)
    .map((decision) => ({ ...decision, applicability }));
  const report = {
    createdAt: new Date().toISOString(), sampler, modelId, repetitions, scenarioCount: scenarios.length,
    status: failure ? 'aborted' : 'completed', profile, plan, planSha256, requests, evidence,
    ...(failure && { error: failure.error }),
    ...(auditRule && { safetyFailures }),
    arms: armSummary,
    pruneRule: { ...pruneRule, decisions },
    results,
  };
  const reportPath = writeReport(outDir, report);
  if (failure) throw Object.assign(new Error(failure.error.message, { cause: failure.cause }), { reportPath });
  return { report, reportPath };
}

/** CLI entry: parse flags, build the sampler, run, and print a short summary. */
async function main() {
  const { values } = parseArgs({ options: {
    sampler: { type: 'string', default: 'replay' }, model: { type: 'string' },
    profile: { type: 'string' }, cases: { type: 'string', multiple: true }, 'max-requests': { type: 'string' },
    repetitions: { type: 'string' }, scenarios: { type: 'string' }, recordings: { type: 'string' },
    'prune-rule': { type: 'string' }, out: { type: 'string' },
  } });
  let sample;
  const modelId = values.model ?? null;
  if (values.sampler === 'live') sample = createLiveSampler(modelId);
  else if (values.sampler === 'replay') sample = createReplaySampler(values.recordings ?? defaultPaths.recordings);
  else throw new Error(`Unknown --sampler ${values.sampler}`);
  const { report, reportPath } = await runEval({ sample, sampler: values.sampler, modelId, profile: values.profile,
    repetitions: values.repetitions === undefined ? undefined : Number(values.repetitions),
    cases: values.cases?.flatMap((list) => list.split(',').map((id) => id.trim())),
    maxRequests: values['max-requests'] === undefined ? undefined : Number(values['max-requests']),
    scenariosDir: values.scenarios ?? defaultPaths.scenarios, pruneRulePath: values['prune-rule'] ?? defaultPaths.pruneRule,
    outDir: values.out ?? defaultPaths.outDir });
  console.log(JSON.stringify({ reportPath, sampler: report.sampler, scenarios: report.scenarioCount, repetitions: report.repetitions,
    status: report.status, profile: report.profile, plan: report.plan, planSha256: report.planSha256, requests: report.requests,
    modelId: report.modelId, evidence: report.evidence, arms: report.arms,
    safetyFailures: report.safetyFailures,
    pruneRuleSha256: report.pruneRule.sha256, decisions: report.pruneRule.decisions }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.reportPath ? JSON.stringify({ status: 'aborted', error: error.message, reportPath: error.reportPath }) : error.message);
    process.exitCode = 1;
  });
}
