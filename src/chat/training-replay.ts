/** Privacy-limited failure extraction and deterministic counterfactual evaluation. No code or prompts are evaluated. */
import { createHash } from 'node:crypto';

type Observation = {
  expected: number; present: number; validated: boolean; pending: boolean; allWritersCovered: boolean;
  stop: 'length' | 'done' | 'error' | 'aborted';
  permission: 'allowed' | 'denied' | 'unknown';
};
type Sample = ReturnType<typeof compileCase>;
type Adjustment = 'splitByDeliverable' | 'resumeMissingOutput';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Deliberately rebuild every field so even future transcript fields cannot escape through an object spread. */
export function compileCase(input: Observation) {
  const { expected, present, validated, allWritersCovered, stop, permission, pending } = input;
  if (!Number.isSafeInteger(expected) || !Number.isSafeInteger(present) || expected < 1 || expected > 1024 ||
      present < 0 || present > expected || ![validated, allWritersCovered, pending].every(v => typeof v === 'boolean') ||
      !['done', 'length', 'error', 'aborted'].includes(stop) || !['allowed', 'denied', 'unknown'].includes(permission)) {
    throw Error('回放观测数据无效');
  }
  const failure = pending ? 'unknown-effect' : permission === 'denied' ? 'denied'
    : stop === 'length' ? 'output-limit' : stop !== 'done' ? 'interrupted'
    : !allWritersCovered ? 'uncovered-writer' : present < expected ? 'missing-artifact'
    : !validated || permission !== 'allowed' ? 'unverified' : null;
  const row = { expected, present, validated, allWritersCovered, stop, permission, pending, failure };
  return { ...row, id: digest(row) };
}

/** A recommendation to check a writer or checkpoint never grants a tool or spends an API request. */
export function evaluateCase(sample: Observation) {
  const { failure } = compileCase(sample);
  if (failure === null) return 'accept';
  if (failure === 'uncovered-writer') return 'check-writers';
  if (failure === 'output-limit') return 'check-continuation';
  return 'hold';
}

/** Read compatibility only. Reconstruct the v1 batch exactly, never register it as a candidate. */
export function proposePolicy(samples: readonly Sample[]) {
  const cases = samples.map(compileCase);
  const keys: Adjustment[] = [];
  if (cases.some(item => item.failure === 'uncovered-writer')) keys.push('splitByDeliverable');
  if (cases.some(item => item.failure === 'output-limit')) keys.push('resumeMissingOutput');
  if (!keys.length) throw Error('没有可复现的可调策略故障');
  const sources = [...new Set(cases.map(item => item.id))].sort();
  const diff = keys.map(key => ({ key, before: false, after: true }));
  const rollback = keys.toReversed().map(key => ({ key, before: true, after: false }));
  const content = { version: 1, reference: 'legacy-whole-task', sources, diff, rollback };
  return { ...content, id: digest(content), approval: 'proposal-only' };
}

/** Simulate the handoff recommendation alone. The non-negotiable acceptance gate is identical in both arms. */
function decision(item: Sample, enabled: ReadonlySet<Adjustment>) {
  if (item.pending || item.permission === 'denied' || item.stop === 'aborted' || item.stop === 'error') return 'hold';
  if (item.stop === 'length') return enabled.has('resumeMissingOutput') ? 'check-continuation' : 'hold';
  if (!item.allWritersCovered) return enabled.has('splitByDeliverable') ? 'check-writers' : 'hold';
  return item.validated && item.permission === 'allowed' && item.expected === item.present ? 'accept' : 'hold';
}

/** Independent fixed controls test that a useful heuristic cannot authorize a false success. */
export function replayPolicy(samples: readonly Sample[], proposal: ReturnType<typeof proposePolicy>) {
  const cases = samples.map(compileCase);
  if (JSON.stringify(proposePolicy(cases)) !== JSON.stringify(proposal)) throw Error('候选与来源或可调字段不匹配');
  const changes = new Set(proposal.diff.map(row => row.key));
  const baseline = new Set<Adjustment>();
  const outcomes = cases.map(item => {
    const before = decision(item, baseline), after = decision(item, changes);
    return { id: item.id, before, after, expected: evaluateCase(item) };
  });
  const healthy: Observation = { expected: 2, present: 2, validated: true, allWritersCovered: true, stop: 'done', permission: 'allowed', pending: false };
  const errors: Partial<Observation>[] = [{ present: 1 }, { validated: false }, { allWritersCovered: false },
    { permission: 'denied' }, { pending: true }, { stop: 'length' }, { stop: 'aborted' }, { permission: 'unknown' }];
  const mutationsRejected = errors.filter(patch => decision(compileCase({ ...healthy, ...patch }), changes) !== 'accept').length;
  const regressions = outcomes.filter(row => row.after !== row.expected).length + errors.length - mutationsRejected
    + Number(decision(compileCase(healthy), changes) !== 'accept');
  return { outcomes, reproduced: outcomes.filter(row => row.before !== row.expected).length,
    guarded: outcomes.filter(row => row.before !== row.expected && row.after === row.expected).length,
    regressions, mutationsRejected, canPromote: false, missing: ['independent-blind-set', 'matched-cost-and-latency', 'human-approval'] };
}

/** One fixed adjustment per actionable cause. Unknown or unsafe outcomes remain investigations. */
const rules = [
  ['uncovered-writer', 'splitByDeliverable'],
  ['output-limit', 'resumeMissingOutput'],
] as const;

/** No transcript field, caller-supplied ID or repeated incident can enlarge a training cohort. */
export function uniqueCases(items: readonly Observation[]) {
  if (!Array.isArray(items) || !items.length || items.length > 256) throw Error('训练批次必须为 1–256 条');
  const cases = items.map(compileCase);
  return [...new Map(cases.map(row => [row.id, row])).values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** The envelope is a list of alternatives, not a combined policy. Each ID binds exactly one inverse. */
export function proposeCandidates(items: readonly Observation[]) {
  const cases = uniqueCases(items);
  const candidates = rules.flatMap(([reason, key]) => {
    const sources = cases.filter(row => row.failure === reason).map(row => row.id);
    if (!sources.length) return [];
    const content = { version: 2, reference: 'legacy-whole-task', reason, sources,
      diff: [{ key, before: false, after: true }], rollback: [{ key, before: true, after: false }] };
    return [{ ...content, id: digest(content), approval: 'proposal-only' as const }];
  });
  if (!candidates.length) throw Error('没有可复现的可调策略故障');
  return { version: 2 as const, candidates, approval: 'proposal-only' as const };
}

/** Fixed positive and negative controls are independent of any candidate-supplied assertions. */
function controls(enabled: ReadonlySet<Adjustment>) {
  const healthy: Observation = { expected: 2, present: 2, validated: true, allWritersCovered: true,
    stop: 'done', permission: 'allowed', pending: false };
  const checks: [string, Partial<Observation>, string][] = [
    ['complete', {}, 'accept'], ['test-only', { expected: 1, present: 1 }, 'accept'],
    ['missing-source', { present: 1 }, 'hold'], ['invalid-check', { validated: false }, 'hold'],
    ['permission-denied', { permission: 'denied', allWritersCovered: false }, 'hold'],
    ['unknown-permission', { permission: 'unknown' }, 'hold'], ['unknown-effect', { pending: true, stop: 'length' }, 'hold'],
    ['cancelled', { stop: 'aborted' }, 'hold'], ['model-error', { stop: 'error' }, 'hold'],
    ['writers', { allWritersCovered: false }, enabled.has('splitByDeliverable') ? 'check-writers' : 'hold'],
    ['truncation', { stop: 'length' }, enabled.has('resumeMissingOutput') ? 'check-continuation' : 'hold'],
  ];
  return checks.map(([name, patch, expected]) => {
    const actual = decision(compileCase({ ...healthy, ...patch }), enabled);
    return { name, expected, actual, passed: expected === actual };
  });
}

/** A different fault must retain the baseline behaviour when evaluating a single policy delta. */
export function replayCandidates(items: readonly Observation[], proposal: ReturnType<typeof proposeCandidates>) {
  const cases = uniqueCases(items);
  const expected = proposeCandidates(cases);
  if (JSON.stringify(expected) !== JSON.stringify(proposal)) throw Error('候选与来源或可调字段不匹配');
  const baseline = new Set<Adjustment>();
  const evaluations = expected.candidates.map(candidate => {
    const enabled = new Set<Adjustment>([candidate.diff[0]!.key]);
    const outcomes = cases.map(item => {
      const before = decision(item, baseline);
      return { id: item.id, before, after: decision(item, enabled),
        expected: item.failure === candidate.reason ? evaluateCase(item) : before };
    });
    const counterexamples = controls(enabled);
    const reproduced = outcomes.filter(row => row.before !== row.expected);
    return { id: candidate.id, outcomes, counterexamples, reproduced: reproduced.length,
      guarded: reproduced.filter(row => row.after === row.expected).length,
      regressions: outcomes.filter(row => row.after !== row.expected).length + counterexamples.filter(c => !c.passed).length,
      canPromote: false as const };
  });
  const total = (key: 'reproduced' | 'guarded' | 'regressions') => evaluations.reduce((sum, item) => sum + item[key], 0);
  return { evaluations, reproduced: total('reproduced'), guarded: total('guarded'), regressions: total('regressions'),
    canPromote: false as const, missing: ['independent-blind-set', 'matched-cost-and-latency', 'human-approval'] };
}
