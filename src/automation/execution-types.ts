import { createHash } from 'node:crypto';

export const MAX_STEPS = 32;
export const MAX_ATTEMPTS = 3;
export const MAX_LEASE_MS = 300_000;
export const MAX_TIME = 8_640_000_000_000_000;

export type RunState = 'queued' | 'running' | 'waiting' | 'completed' | 'parked' | 'circuit' | 'failed';
export type Step = Readonly<{
  id: string;
  action: string;
  owner: string;
  kind: 'local' | 'external';
  inputDigest: string;
}>;
export type Origin = Readonly<{ kind: 'wake' | 'delegate'; runId: string }>;
export type RunPlan = Readonly<{ sessionId: string; steps: readonly Step[]; origin?: Origin }>;
export type Approval = Readonly<{ runId: string; stepIndex: number; stepId: string; owner: string; digest: string }>;
export type ClaimToken = Readonly<{ runId: string; revision: number; stepIndex: number; stepKey: string }>;
export type StepResult = Readonly<{ resultDigest: string; checkpointDigest: string }>;

type StepValue = string | number;
export function key(domain: string, values: readonly StepValue[]): string {
  return createHash('sha256').update(`${domain}\0${JSON.stringify(values)}`).digest('hex');
}

export function id(value: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value)) throw new TypeError('Invalid identifier');
  return value;
}

export function hex(value: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) throw new TypeError('Invalid digest');
  return value;
}

export function integer(value: number, min = 0, max = MAX_TIME): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError('Integer outside permitted range');
  return value;
}

export function normalizePlan(plan: RunPlan): RunPlan {
  if (!Array.isArray(plan.steps)) throw new TypeError('Expected steps');
  integer(plan.steps.length, 1, MAX_STEPS);
  const steps = Array.from(plan.steps, (step: Step) => {
    if (step.kind !== 'local' && step.kind !== 'external') throw new TypeError('Invalid step kind');
    return { id: id(step.id), action: id(step.action), owner: id(step.owner), kind: step.kind, inputDigest: hex(step.inputDigest) };
  });
  if (new Set(steps.map(step => step.id)).size !== steps.length) throw new TypeError('Duplicate step identifier');
  const sessionId = id(plan.sessionId);
  if (plan.origin === undefined) return { sessionId, steps };
  if (plan.origin.kind !== 'wake' && plan.origin.kind !== 'delegate') throw new TypeError('Invalid origin kind');
  return { sessionId, steps, origin: { kind: plan.origin.kind, runId: hex(plan.origin.runId) } };
}

export function stepKey(runId: string, planDigest: string, stepIndex: number): string {
  return key('automation-step/v1', [runId, planDigest, stepIndex]);
}

export function approvalScope(runId: string, planDigest: string, stepIndex: number, step: Step): Approval {
  const digest = key('automation-approval/v1', [stepKey(runId, planDigest, stepIndex), step.id, step.owner, step.inputDigest]);
  return { runId, stepIndex, stepId: step.id, owner: step.owner, digest };
}
