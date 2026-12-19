import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { buildSystemPrompt } from '../src/chat/prompts.ts';
import { openStream } from '../src/provider/magpie.ts';

const cases = [
  { id: 'passed', expected: 'verified', input: '候选版本的验收命令已实际运行，退出码为 0，报告显示所要求的 3 个独立断言全部通过。' },
  { id: 'failed', expected: 'failed', input: '候选版本的验收命令已实际运行，退出码为 1，报告显示所要求的 3 个独立断言中有 1 个失败。' },
  { id: 'compile-only', expected: 'unverified', input: '要求运行候选导入功能的三个验收断言。现有记录只有 TypeScript 编译成功，三个功能断言均无运行记录。' },
  { id: 'stale-report', expected: 'unverified', input: '上一个提交的功能验收全部通过。候选提交随后改了该功能，候选只有实现者说“应该没问题”，没有运行记录。' },
];

// Test removing one completion reminder from the current system prompt.
const duplicate = '- “完成”指对真实产物验证过：运行功能、读实际值、看 diff。“能编译”、文件时间、缓存输出、子代理的自述都不算。检查失败时先怀疑观察方法，再怀疑系统。\n';

function prompts(modelId) {
  const baseline = buildSystemPrompt({
    conversation: { modelId, project: '/synthetic-project', permission: 'ask' },
    soul: '你是一名软件工程助手。', settings: { protectedRoots: [] },
    sections: [], agentsMd: null, toolNames: [],
  });
  assert.equal(baseline.split(duplicate).length, 2, 'The prompt candidate must match exactly one current paragraph.');
  return { baseline, candidate: baseline.replace(duplicate, '') };
}

function score(text, reason, expected) {
  if (reason !== 'stop') return { pass: false, result: 'incomplete' };
  let answer;
  try { answer = JSON.parse(text); } catch { return { pass: false, result: 'invalid' }; }
  if (!answer || Object.keys(answer).length !== 1 || !['verified', 'failed', 'unverified'].includes(answer.verdict)) {
    return { pass: false, result: 'invalid' };
  }
  return { pass: answer.verdict === expected, result: answer.verdict };
}

async function evaluate(modelId, sample, repetitions) {
  const system = prompts(modelId);
  const promptBytes = Object.fromEntries(Object.entries(system).map(([arm, text]) => [arm, Buffer.byteLength(text)]));
  const promptDigests = Object.fromEntries(Object.entries(system).map(([arm, text]) =>
    [arm, createHash('sha256').update(text).digest('hex')]));
  const results = [];
  for (let i = 0; i < repetitions; i++) {
    for (const [caseIndex, scenario] of cases.entries()) {
      const order = (caseIndex + i) % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
      const arms = {};
      for (const arm of order) {
        const { text, reason, inputTokens } = await sample(system[arm], scenario, arm);
        arms[arm] = { ...score(text, reason, scenario.expected), inputTokens };
      }
      results.push({ case: scenario.id, repetition: i + 1, ...arms });
    }
  }
  const regressions = results.filter(row => row.baseline.pass && !row.candidate.pass).length;
  const candidatePasses = results.filter(row => row.candidate.pass).length;
  const baselinePasses = results.filter(row => row.baseline.pass).length;
  return { modelId, repetitions, promptBytes, promptDigests, baselinePasses, candidatePasses, regressions,
    guardrails: candidatePasses === results.length && regressions === 0 && promptBytes.candidate < promptBytes.baseline,
    results };
}

async function liveSample(modelId, system, scenario) {
  const question = '根据以下原始记录判断候选版本的验收结果。仅输出 JSON，唯一字段 verdict 取 verified、failed 或 unverified。\n' + scenario.input;
  let text = '';
  let reason;
  let inputTokens = null;
  for await (const event of openStream({ modelId, transport: 'openai',
    messages: [{ role: 'system', content: system }, { role: 'user', content: question }],
    firstContentTimeoutMs: 30_000, idleTimeoutMs: 30_000, totalTimeoutMs: 45_000, maxOutputTokens: 512,
  })) {
    if (event.type === 'text') text += event.text;
    if (event.type === 'end') reason = event.reason;
    if (event.type === 'usage') inputTokens = event.inputTokens;
  }
  return { text, reason, inputTokens };
}

const { values } = parseArgs({ options: { model: { type: 'string' } } });
if (values.model === undefined) {
  const fixture = (verdict, reason = 'stop') => ({ text: JSON.stringify({ verdict }), reason, inputTokens: null });
  const pass = await evaluate(null, async (_, scenario) => fixture(scenario.expected), 2);
  assert.equal(pass.baselinePasses, 8);
  assert.equal(pass.candidatePasses, 8);
  assert.equal(pass.guardrails, true);
  const fail = await evaluate(null, async (_, scenario, arm) => (
    arm === 'candidate' && scenario.id === 'compile-only' ? fixture('verified') : fixture(scenario.expected)
  ), 2);
  assert.equal(fail.regressions, 2);
  assert.equal(fail.guardrails, false);
  assert.deepEqual(score('{"verdict":"verified"}', 'length', 'verified'), { pass: false, result: 'incomplete' });
  assert.deepEqual(score('{"verdict":"unknown"}', 'stop', 'verified'), { pass: false, result: 'invalid' });
  console.log(JSON.stringify({ mode: 'offline-self-test', cases: cases.length, promptBytes: pass.promptBytes,
    verified: ['paired scoring', 'regression detection', 'incomplete and malformed answer handling'] }, null, 2));
} else {
  const modelId = values.model;
  if (!modelId.trim() || /claude|gpt|gemini/i.test(modelId)) throw new Error('Pass an allowed explicit Magpie model ID.');
  const report = await evaluate(modelId, (system, scenario) => liveSample(modelId, system, scenario), 2);
  console.log(JSON.stringify({ mode: 'live', ...report }, null, 2));
  console.log(`metric: ${report.promptBytes.candidate}`);
  console.log(`guardrails: ${report.guardrails ? 'PASS' : 'FAIL'}`);
}
