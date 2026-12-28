import assert from 'node:assert/strict';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { nativeKernel } from '../../src/chat/native-kernel.ts';
import { shellNeedsIsolation } from '../../src/chat/shell-isolation.ts';
import { forecast, settlement } from '../../src/chat/adaptive-cost.ts';
import { createRequestLedger } from '../../src/chat/request-ledger.ts';
import { chooseAuto } from '../../src/chat/auto-route.ts';
import { attachBenchmarks } from '../../src/chat/magpie-auto.ts';
import { trainAlignment } from '../../src/chat/knowledge-alignment.ts';

const seed = 0x713e521b;
let state = seed;
function random() {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state / 2 ** 32;
}
const index = length => Math.floor(random() * length);
const pick = options => options[index(options.length)];
const times = (count, make) => Array.from({length: count}, (_, position) => make(position));

function shell() {
  const commands = ['echo', 'Get-Date', 'Get-ChildItem', 'git', 'printf', 'Set-Content',
    'test-app', 'node', 'Get-Location', 'cd', 'powershell', '\udfff', ''];
  const pieces = [' ', ' > ', ' & ', ' && ', '\r\n', ' | ', '\t', '\\', '\u2028', '😀', '文件', '\ud800',
    '$(foo)', '`', '"', "'", '$value', '<# comment #>', '; ', ' 2>&1 ', '#', '>'];
  return times(20000, () => {
    const line = pick(commands) + times(index(6), () => pick(pieces) + pick(commands)).join('');
    return [shellNeedsIsolation(line, 'powershell'), shellNeedsIsolation(line, 'bash')];
  });
}

function costs() {
  const load = { input: 300, read: 10, write: 20, output: 80, reasoning: 14, calls: 1, retry: 0, rework: 0 };
  const result = [forecast([]), ...[null, {}, {prompt: 1, completion: 1, cacheRead: null}].map(tariff =>
    forecast([{stage: 'main', load, tariff}])), settlement([{id: 'no-price'}], 1)];
  for (let trial = 0; trial < 5000; trial++) {
    const legs = times(1 + index(5), () => ({
      stage: pick(['main','verify','expert','handoff']),
      load: {...load, calls: 1 + index(8), read: index(301), retry: random(), rework: random()},
      tariff: {prompt: random() / 1e6, completion: random() / 1e5, cacheWrite: pick([undefined, 0, random()]),
        cacheRead: pick([undefined, 0, random()]), reasoning: pick([undefined, 0, random()])},
    }));
    if (trial % 7 === 0) legs[0].load.calls = pick([0, NaN, Infinity, -1, 1e18, 0.1]);
    const first = {id: '\ud800', cost: random(), costSource: 'gateway', currency: 'USD'};
    const second = {...first, id: pick(['\ud800','\ud801']), cost: pick([null, 0, random(), -1])};
    result.push([forecast(legs), settlement([first, second], 2)]);
  }
  return result;
}

function ledger() {
  const db = new DatabaseSync(':memory:');
  try {
    return times(300, trial => {
      const grant = {id: String(trial), scope: 'scope', until: 100, models: ['test'],
        requests: 5, tokens: 1200, microUSD: 500, main: {requests: 1, tokens: 300, microUSD: 100},
        ...(trial % 3 ? {unknownCost: 'ceiling', meterOnly: trial % 3 === 2} : {})};
      let time = 50;
      const ledger = createRequestLedger(db, grant, () => time);
      const keys = [];
      return times(12, step => {
        const request = {stage: pick(['main', 'child', 'review']), model: 'test', scope: 'scope',
          tokens: 1 + index(700), microUSD: index(300), relay: random() < 0.15};
        const available = ledger.available(request);
        let outcome;
        try {
          if (step === 6 && trial % 3) outcome = ledger.recover(++time);
          else if (!keys.length || random() < 0.6) {
            keys.push(ledger.reserve(request));
            outcome = 'reserved';
          } else {
            const key = pick(keys);
            const charge = {model: 'test', tokens: 1, microUSD: 0};
            outcome = ledger.settle(key, pick([null, charge, charge, {...charge, tokens: 800},
              {...charge, model:'wrong'}, {...charge, tokens: NaN}]));
          }
        } catch (error) {
          assert.match(error.message, /冻结|限额|未核账|回执冲突/);
          outcome = error.message;
        }
        return {available, outcome, account: ledger.accounting(), balance: ledger.balance()};
      });
    });
  } finally {
    db.close();
  }
}

function routing() {
  const names = ['alpha', 'beta', 'gamma', 'theta', 'omega', 'delta', 'epsilon', 'sigma'];
  const now = 123456789;
  const decisions = times(2500, trial => {
    const pool = times(1 + index(12), position => ({
      id: 'fixture' + position + '/' + pick(names) + '-' + position,
      source: 'magpie', api: 'openai-completions', label: 'synthetic', providerId: 'magpie',
      toolCall: true, vision: random() < 0.5, reasoning: true, supportedReasoningLevels: ['low', 'high'],
      pricing: random() < 0.2 ? null : {prompt: index(4), completion: index(4)},
      contextWindow: 64000, maxOutputTokens: pick([8192, 16384, 32768]),
    }));
    const tiers = new Map(pool.map(model => [model.id, pick(['free', 'plan', 'metered'])]));
    const rows = pool.map(model => {
      const release = model.id.split('/')[1];
      return {release, shortName: release, suffix: null, isReasoning: true, intelligenceIndex: index(100),
        scores: {'frontiercode-2-0': random(), 'terminalbench-4-1': random(),
          'omniscience-accuracy': random(), 'omniscience-non-hallucination': random()}};
    });
    if (trial % 2) attachBenchmarks(tiers, {
      version: 1, source: 'https://artificialanalysis.ai/leaderboards/models', observedAt: now, rows,
    }, now);
    const work = {text: pick(['开发测试', '问候', '请分析问题']), strategy: pick(['deep', 'balanced', 'fast']),
      role: pick([undefined, 'implement', 'verify', 'explore']), context: 3124, vision: trial % 6 === 0};
    const history = times(index(33), () => {
      const modelId = pick(pool).id;
      const pass = random() < 0.6;
      return {modelId, userText: work.text, status: 'done', assessment: {verification: pass ? 'verified' : 'failed'},
        blocks: [{kind: 'subagent', agentType: work.role, modelId, status: 'completed',
          hostReceipt: {}, verdict: pass ? 'PASS' : 'FAIL'}]};
    });
    return chooseAuto(work, pool, history, trial % 5 ? tiers : undefined);
  });
  assert.ok(decisions.some(item => item?.why.includes('AA 参考')));
  assert.ok(decisions.some(item => item?.alternate && item.upgrade));
  assert.ok(decisions.some(item => item?.why.includes('排除')));
  return decisions;
}

async function alignment() {
  const vector = () => Float32Array.from({length: 384}, () => random() * 2 - 1);
  const basis = await trainAlignment({id: 'synthetic', dimensions: 384, embed: rows => rows.map(vector)});
  const queries = [vector(), vector()];
  const scorers = [basis.prepare(queries), basis.prepare(queries, true), basis.preparePair(queries, vector())];
  const inputs = times(1024, () => {
    const row = new Uint8Array(1536 + 7);
    row.set(new Uint8Array(vector().buffer), 3);
    return row.subarray(3, 1539);
  });
  for (const score of scorers) {
    assert.equal(score(new Uint8Array(1536)), undefined);
    assert.equal(score(new Uint8Array(1535)), undefined);
    assert.equal(score(new Uint8Array(1536).fill(255)), undefined);
    assert.ok(score(inputs[0]));
  }
  return inputs.map(input => scorers.map(score => score(input)));
}

const cases = { shell, costs, ledger, routing, alignment };
if (!isMainThread) {
  assert.equal(Boolean(nativeKernel), workerData.native);
  const execute = cases[workerData.name];
  if (workerData.bench) await execute();
  const timings = [];
  let values;
  for (let round = 0; round < (workerData.bench ? 5 : 1); round++) {
    state = seed;
    const started = performance.now();
    values = await execute();
    timings.push(performance.now() - started);
  }
  parentPort.postMessage({timings, values});
} else {
  const bench = process.argv.includes('--bench');
  function run(name, native) {
    return new Promise((resolve, reject) => {
      const child = new Worker(new URL(import.meta.url), {workerData: {name, native, bench},
        execArgv: native ? ['--conditions=vernier-rust'] : []});
      let report;
      child.once('message', result => { report = result; });
      child.once('error', reject);
      child.once('exit', code => {
        if (code !== 0 || !report) reject(new Error(name + ' failed with exit code ' + code));
        else resolve(report);
      });
    });
  }
  console.log('seed', seed);
  for (const name of Object.keys(cases)) {
    const baseline = await run(name, false);
    const candidate = await run(name, true);
    assert.equal(candidate.values.length, baseline.values.length);
    for (const [position, value] of baseline.values.entries()) {
      assert.deepStrictEqual(candidate.values[position], value, name + ' mismatch at ' + position);
    }
    const median = values => values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)];
    console.log(JSON.stringify({name, cases: baseline.values.length, mismatches: 0,
      tsMs: median(baseline.timings), rustHostMs: median(candidate.timings),
      ...(bench ? {tsRounds: baseline.timings, rustRounds: candidate.timings} : {})}));
  }
}
