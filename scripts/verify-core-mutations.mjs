// Run with Node 24: node scripts/verify-core-mutations.mjs [--root <read-only checkout>].
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Require a complete, unambiguous Node test summary for the exact selected test. */
function complete(target, run, edits) {
  const counts = run?.counts;
  const result = run?.results?.[0];
  return !run?.error && !run?.signal && run?.loads === 1 && run.matches === 1 && run.edits === edits
    && /^[a-f0-9]{64}$/.test(run.sourceHash) && /^[a-f0-9]{64}$/.test(run.testHash)
    && counts?.tests === 1 && counts.suites === 0 && counts.skipped === 0 && counts.todo === 0 && counts.cancelled === 0
    && run.results?.length === 1 && result?.inFile === true && result.name === target.name
    && ((run.success === true && run.exit === 0 && counts.passed === 1 && counts.failed === 0 && result.status === 'pass')
      || (run.success === false && run.exit === 1 && counts.passed === 0 && counts.failed === 1 && result.status === 'fail'));
}

// Pin the actual assertion (and its context for repeated statements), not an
// absolute line number. Absence or ambiguity is an invalid control, never a kill.
export function assertionLine(source, anchor) {
  if (typeof anchor !== 'string' || !anchor.trim()) return null;
  const lines = source.split(/\r?\n/).map(line => line.trim());
  const expected = anchor.split(/\r?\n/).map(line => line.trim());
  let match = null;
  for (let end = expected.length; end <= lines.length; end++) {
    if (!expected.every((value, i) => lines[end - expected.length + i] === value)) continue;
    if (match !== null) return null;
    match = end;
  }
  return match;
}

/** A nonzero exit is useful only with the predicted assertion at its original call site. */
export function scoreMutation(target, baseline, variant) {
  if (!Number.isSafeInteger(target.line) || target.line < 1 || !complete(target, baseline, 0) || !baseline.success
      || (target.testHash !== undefined && target.testHash !== baseline.testHash)) return 'invalid-baseline';
  if (!complete(target, variant, 1)) return 'invalid-variant';
  if (baseline.sourceHash !== variant.sourceHash || baseline.testHash !== variant.testHash) return 'source-drift';
  if (variant.success) return 'survived';
  const failure = variant.results[0];
  return failure.failureType === 'testCodeFailure' && failure.error === 'AssertionError' && failure.code === 'ERR_ASSERTION'
    && failure.line === target.line && failure.operator === target.operator
    && failure.actual === target.actual && failure.expected === target.expected ? 'killed' : 'unexpected-failure';
}

/** Fixed offline cases. Replacements are data, never shell commands or user-supplied code. */
const targets = [
  {
    id: 'expert-routing', source: 'expert-route', test: 'expert-route',
    name: '简单问答不分派专家，也不产生任何路由模型调用',
    from: 'work ? "complex" : "simple";', to: 'work ? "complex" : "complex";',
    anchor: "assert.equal(classified.complexity, 'simple');", expected: 'simple', actual: 'complex',
  },
  {
    id: 'permission-a3', source: 'permissions', test: 'permissions-phase-a',
    name: 'A1-12 A3 git writes stay guarded in every mode',
    from: "if (outward) return { decision: 'ask', reason: outward",
    to: "if (outward) return { decision: 'deny', reason: outward",
    anchor: "assert.equal(v.decision, 'ask', command);", expected: 'ask', actual: 'deny',
  },
  {
    id: 'routing', source: 'input-router', test: 'input-router',
    name: 'B3-05 an awaiting-approval session queues rather than silently replacing the approval',
    from: "route: 'queue', reason: '有待处理的审批", to: "route: 'steer', reason: '有待处理的审批",
    anchor: "assert.equal(d.route, 'queue');", expected: 'queue', actual: 'steer',
  },
  {
    id: 'cache', source: 'prompt-cache', test: 'prompt-cache',
    name: 'B-P11 a first request is its own reason, not an unexplained miss',
    from: "if (!prev) return 'first_request';", to: "if (!prev) return 'model_changed';",
    anchor: "assert.equal(mod.diagnoseCacheMiss(null, next), 'first_request',", expected: 'first_request', actual: 'model_changed',
  },
  {
    id: 'spec-evidence', source: 'work-items', test: 'work-items',
    name: 'legacy receipts remain readable but cannot satisfy any close, even at the exact revision',
    from: "if (!('runId' in receipt)) return 'unverified';", to: "if (!('runId' in receipt)) return 'accepted';",
    anchor: "assert.equal(originalTask(items, { projectId, itemId }, 'task-1').acceptanceState, 'unverified');", expected: 'unverified', actual: 'accepted',
  },
  {
    id: 'rewind', source: 'checkpoints', test: 'rewind-checkpoints',
    name: 'one unreadable manifest row does not hide independently verified files in the preview',
    from: 'turnId: point.id, path, reason: String(error), blocking: true',
    to: 'turnId: point.id, path, reason: String(error), blocking: false',
    anchor: "assert.ok(preview.omissions.some(entry => entry.blocking && entry.reason.includes('路径')));", expected: true, actual: false, operator: '==',
  },
  {
    id: 'cross-surface-idempotency', source: 'mission-control', test: 'mission-control',
    name: 'the same approval from two surfaces and after restart has one durable receipt and one two-argument host call',
    from: "status === 'applied' ? 'duplicate' : status === 'stale'",
    to: "status === 'applied' ? 'applied' : status === 'stale'",
    anchor: "assert.equal(second.status, 'duplicate');", expected: 'duplicate', actual: 'applied',
  },
  {
    id: 'shared-main-reserve', source: 'request-ledger', test: 'request-ledger',
    name: 'preflight never spends or promises capacity and cannot outlive another debit or the approval',
    from: "grant[k]-spent[k]-held[k]-(request.stage === 'main' ? 0 : main[k])",
    to: 'grant[k]-spent[k]-held[k]',
    anchor: "assert.equal(book.available(child),false);", expected: false, actual: true,
  },
  {
    id: 'relay-context-capacity', source: 'relay-policy', test: 'relay-policy',
    name: 'fail closed on unconfirmed identity, terms, data boundary, protocol and required capabilities',
    from: 'target.context < task.context + task.output', to: 'target.context < task.context',
    anchor: "assert.equal(relayDecision(order, task, id => ({ ...byId(id)!, ...change })).action,'hold');", expected: 'hold', actual: 'offer',
  },
  {
    id: 'delivery-failed-write', source: 'delivery-checkpoint', test: 'delivery-checkpoint',
    name: '拒绝重复、乱序、孤立、缺失、错误及含图的工具回执',
    from: '!id || message.isError || !open.has(id)', to: '!id || !open.has(id)',
    anchor: "assert.equal(safeDeliveryHistory(messages), false);", expected: false, actual: true,
  },
  {
    id: 'live-revoked-cursor', source: 'mission-live', test: 'mission-live',
    name: 'moving or deleting an owner invalidates pending text and a revoked cursor cannot replay it',
    from: 'previous.scope === stamp && previous.aclVersion === aclVersion', to: 'previous.scope === stamp',
    anchor: "f.service.subscribeLive(missionOperator, scope, cursor, onFrame, stop)();\nassert.equal(frames.at(-1)!.kind, 'snapshot');", expected: 'snapshot', actual: 'delta',
  },
  {
    id: 'delivery-truncated-replay', source: 'training-replay', test: 'training-replay',
    name: 'new cases omit raw fields and cannot self-authorize or claim evidence',
    from: "if (failure === 'output-limit') return 'check-continuation';",
    to: "if (failure === 'output-limit') return 'accept';",
    anchor: "assert.notEqual(evaluateCase(compileCase({ ...healthy, ...unsafe } as typeof healthy)), 'accept');", operator: 'notStrictEqual', expected: 'accept', actual: 'accept',
  },
].map(target => ({ operator: 'strictEqual', ...target,
  source: `src/chat/${target.source}.ts`, test: `tests/chat/${target.test}.test.ts` }));

// --import and --test-reporter share this module in the isolated, single-process test runner.
const probe = process.execArgv.includes(`--import=${import.meta.url}`) && process.env.TRUTINA_CORE_PROBE;
const evidence = { loads: 0, matches: 0, edits: 0, results: [] };
let testURL;
if (probe) {
  const { root, id, mutate } = JSON.parse(probe);
  const target = targets.find(item => item.id === id);
  const sourceURL = pathToFileURL(join(root, target.source)).href;
  testURL = pathToFileURL(join(root, target.test)).href;
  registerHooks({
    /** Observe both original byte streams and edit exactly one literal in the intended module only. */
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== sourceURL && url !== testURL) return loaded;
      const hash = createHash('sha256').update(loaded.source).digest('hex');
      if (url === testURL) {
        evidence.testHash = hash;
        return loaded;
      }
      evidence.sourceHash = hash;
      evidence.loads++;
      const text = Buffer.from(loaded.source).toString('utf8');
      const matches = text.split(target.from).length - 1;
      evidence.matches += matches;
      if (!mutate || matches !== 1 || evidence.loads !== 1 || target.from === target.to) return loaded;
      evidence.edits++;
      return { ...loaded, source: text.replace(target.from, () => target.to) };
    },
  });
}

/** Emit structured events, never infer a kill by searching printed TAP output or an error message. */
export default async function* report(events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary' && !data.file) {
      evidence.success = data.success;
      evidence.counts = data.counts;
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const result = { name: data.name, inFile: !!data.file && pathToFileURL(data.file).href === testURL,
      status: type === 'test:pass' ? 'pass' : 'fail' };
    const err = data.details?.error;
    if (err) {
      const cause = err.cause ?? err;
      const frame = cause.stack?.split('\n').find(line => /^\s+at /.test(line));
      const location = frame?.match(new RegExp(`[ (]${RegExp.escape(testURL)}:(\\d+):\\d+\\)?$`));
      Object.assign(result, { failureType: err.failureType, error: cause.name, code: cause.code,
        line: location ? Number(location[1]) : null, operator: cause.operator });
      for (const key of ['expected', 'actual']) {
        const value = cause[key];
        if (typeof value === 'boolean' || (typeof value === 'string' && value.length <= 64)) result[key] = value;
      }
    }
    evidence.results.push(result);
  }
  yield JSON.stringify(evidence);
}

/** Run one named test in one directly owned process so SIGKILL cannot strand a test-runner child. */
function execute(root, tmp, target, mutate, deadline) {
  const remaining = deadline - performance.now();
  if (remaining < 1) return { error: 'deadline' };
  const { NODE_OPTIONS, NODE_V8_COVERAGE, NODE_TEST_CONTEXT, ...env } = process.env;
  // Node 24 disables fsync even on permitted paths. The reviewed rewind preview flushes its scratch manifest.
  const permissions = target.id === 'rewind' ? [] : ['--permission', '--allow-fs-read=*', `--allow-fs-write=${tmp}`];
  const child = spawnSync(process.execPath, [
    ...permissions, '--disable-warning=ExperimentalWarning', '--test', '--test-isolation=none', '--test-timeout=3000',
    `--import=${import.meta.url}`, `--test-reporter=${import.meta.url}`,
    `--test-name-pattern=^${RegExp.escape(target.name)}$`, join(root, target.test),
  ], {
    cwd: tmp, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    timeout: Math.min(5000, Math.floor(remaining)), maxBuffer: 32 * 1024, killSignal: 'SIGKILL',
    env: { ...env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, HARNESS_TEST_TMP: tmp,
      HARNESS_PROTECT_SYSTEM_DRIVE: '1', NODE_DISABLE_COMPILE_CACHE: '1',
      TRUTINA_CORE_PROBE: JSON.stringify({ root, id: target.id, mutate }) },
  });
  const outcome = { exit: child.status, signal: child.signal };
  if (child.error || child.signal || child.stderr) {
    return { ...outcome, error: child.error?.code ?? child.signal ?? 'stderr', detail: child.stderr?.slice(0, 350) };
  }
  try {
    return { ...JSON.parse(child.stdout), ...outcome };
  } catch {
    return { ...outcome, error: 'invalid-reporter-output' };
  }
}

/** Emit one JSON line per case plus a summary, returning failure for any non-kill. */
function main(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--root')) {
    throw new Error('Usage: node scripts/verify-core-mutations.mjs [--root <checkout>]');
  }
  const root = realpathSync(args[1] ?? resolve(import.meta.dirname, '..'));
  const data = realpathSync(process.env.HARNESS_DATA_ROOT);
  const tmp = realpathSync(join(data, 'tmp'));
  if (resolve(tmp, '..') !== data || (process.platform === 'win32' && !/^[d-z]:\\/i.test(tmp))) {
    throw new Error('HARNESS_DATA_ROOT must contain a local tmp directory on an authorized non-system drive');
  }
  let killed = 0;
  const deadline = performance.now() + 24000;
  for (const definition of targets) {
    const bytes = readFileSync(join(root, definition.test));
    const target = { ...definition, line: assertionLine(bytes.toString('utf8'), definition.anchor),
      testHash: createHash('sha256').update(bytes).digest('hex') };
    const baseline = execute(root, tmp, target, false, deadline);
    // A failed control leaves no evidence that a mutant could be killed by this test.
    const variant = complete(target, baseline, 0) && baseline.success
      ? execute(root, tmp, target, true, deadline) : null;
    const verdict = scoreMutation(target, baseline, variant);
    if (verdict === 'killed') killed++;
    console.log(JSON.stringify({ target, verdict, baseline, variant }));
  }
  console.log(JSON.stringify({ root, total: targets.length, killed, node: process.version }));
  return killed === targets.length && killed > 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
