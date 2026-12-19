import type { TurnPlan } from './turn-plane.ts';

/** Only the host can attach the task binding and settlement state. Never read either from model text. */
export type CheckedAttempt = {
  task: string;
  settled: boolean;
  model: string;
  finish: string;
  raw: string;
  role?: string;
  fingerprint?: string;
};

type Evaluation = {
  scope: string;
  plan: TurnPlan;
  /** Complete local acceptance on the exact read-only artifact, without executing response text. */
  check: (raw: string) => boolean;
};

type Verdict =
  | {lane:'primary' | 'expert'; raw:string}
  | {lane:'expert-request'; cause:'truncated' | 'invalid'}
  | {lane:'unresolved'; reason:string};

/** Shadow evaluation only. A checked artifact needs no generative rewrite.
 * Requesting an expert here conveys neither a grant nor permission to execute tools. */
export function evaluateDelivery(input: Evaluation, main: CheckedAttempt | null, expert?: CheckedAttempt | null): Verdict {
  const {scope, plan, check} = input;
  const {primary, work} = plan;
  const advisor = plan.advisor?.pick;
  const stop = (reason:string): Verdict => ({lane:'unresolved', reason});
  if (!scope.trim() || !primary?.id || typeof check !== 'function') return stop('unbound');

  function grade(result: CheckedAttempt | null, id:string, role?: {name:string; fingerprint:string}) {
    if (result?.settled !== true || result.task !== scope || result.model !== id || result.role !== role?.name ||
        result.fingerprint !== role?.fingerprint) return 'unbound';
    if (result.finish === 'length') return 'truncated';
    if (result.finish !== 'stop') return 'indeterminate';
    if (typeof result.raw !== 'string' || !result.raw || Buffer.byteLength(result.raw) > 65536) return 'invalid';
    try {
      const ok = check(result.raw);
      return ok === true ? 'pass' : ok === false ? 'invalid' : 'indeterminate';
    } catch { return 'indeterminate'; }
  }
  if (!main) return stop('unbound');
  const verdict = grade(main, primary.id);
  if (verdict === 'pass') return {lane:'primary', raw:main.raw};
  if (verdict !== 'invalid' && verdict !== 'truncated') return stop(verdict);
  if (!work.expert || work.veto || !advisor?.model || !advisor.role || !advisor.fingerprint ||
      plan.advisor?.reason !== 'shadow') return stop('main-only');
  if (expert === undefined) return {lane:'expert-request', cause:verdict};
  if (!expert) return stop('unconfirmed');
  const result = grade(expert, advisor.model, {name:advisor.role, fingerprint:advisor.fingerprint});
  return result === 'pass' ? {lane:'expert', raw:expert.raw} : stop(result);
}
