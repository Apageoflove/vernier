import type { ChatStore } from './types.ts';

const stateKey = 'supervisor:policy';
const schemaVersion = 1;
const tiers = ['T1', 'T2', 'T3'] as const;

export type SupervisorTier = typeof tiers[number];
export const supervisorPolicyLimits = Object.freeze({
  maxParallel: Object.freeze({ min: 3, max: 5, default: 4 }),
  sessionTokenLimit: Object.freeze({ min: 1, max: 1_000_000, default: 100_000 }),
  childDurationMs: Object.freeze({ min: 1_000, max: 1_800_000, default: 300_000 }),
});

export type SupervisorPolicy = {
  readonly mode: 'locked' | 'auto';
  /** Exact catalog IDs, or the reserved value 'inherit' to use the session model. */
  readonly tierModels: Readonly<Record<SupervisorTier, string>>;
  readonly modelAllowlist: readonly string[];
  /** Exact catalog IDs mapped to user-confirmed model families for independent verification. */
  readonly modelFamilies?: Readonly<Record<string, string>>;
  readonly maxParallel: number;
  readonly sessionTokenLimit: number;
  readonly childDurationMs: number;
  /** USD ceiling for the session. Null disables the monetary ceiling only. */
  readonly costCeilingUSD: number | null;
};

export type SupervisorPolicySnapshot = {
  /** Zero denotes an unset policy. Null denotes unreadable or unsupported stored state. */
  readonly revision: number | null;
  readonly policy: SupervisorPolicy;
};

export class SupervisorPolicyError extends Error {
  readonly code: 'invalid-policy' | 'invalid-revision' | 'revision-conflict' | 'invalid-state';

  constructor(code: SupervisorPolicyError['code'], message: string) {
    super(message);
    this.name = 'SupervisorPolicyError';
    this.code = code;
  }
}

export function defaultSupervisorPolicy(): SupervisorPolicy {
  return {
    mode: 'locked',
    tierModels: { T1: 'inherit', T2: 'inherit', T3: 'inherit' },
    modelAllowlist: [],
    maxParallel: supervisorPolicyLimits.maxParallel.default,
    sessionTokenLimit: supervisorPolicyLimits.sessionTokenLimit.default,
    childDurationMs: supervisorPolicyLimits.childDurationMs.default,
    costCeilingUSD: null,
  };
}

export function readSupervisorPolicy(store: ChatStore): SupervisorPolicySnapshot {
  // Read the raw row so absent state and malformed JSON have distinct revisions.
  const row = store.db.prepare('SELECT json FROM state WHERE key = ?').get(stateKey);
  if (!row) return { revision: 0, policy: defaultSupervisorPolicy() };
  let decoded: unknown;
  try {
    if (typeof row.json === 'string') decoded = JSON.parse(row.json);
  } catch { /* invalid stored JSON */ }
  const state = exactRecord(decoded, ['version', 'revision', 'policy']);
  if (state?.version === schemaVersion && boundedInteger(state.revision, { min: 1, max: Number.MAX_SAFE_INTEGER })) {
    const policy = parsePolicy(state.policy);
    if (policy) return { revision: state.revision, policy };
  }
  return { revision: null, policy: defaultSupervisorPolicy() };
}

/** Replace the complete policy from a host-authorized settings update. Owns its SQLite transaction. */
export function replaceSupervisorPolicy(store: ChatStore, expectedRevision: number, value: unknown): { revision: number; policy: SupervisorPolicy } {
  if (!boundedInteger(expectedRevision, { min: 0, max: Number.MAX_SAFE_INTEGER })) {
    throw new SupervisorPolicyError('invalid-revision', '监督策略版本号无效');
  }
  const policy = parsePolicy(value);
  if (!policy) throw new SupervisorPolicyError('invalid-policy', '监督策略配置无效');

  store.db.exec('BEGIN IMMEDIATE');
  try {
    const current = readSupervisorPolicy(store);
    if (current.revision === null || current.revision === Number.MAX_SAFE_INTEGER) {
      throw new SupervisorPolicyError('invalid-state', '已存储的监督策略无法更新');
    }
    if (current.revision !== expectedRevision) {
      throw new SupervisorPolicyError('revision-conflict', '监督策略已更改，请重新读取后再保存');
    }
    const revision = current.revision + 1;
    store.setState(stateKey, { version: schemaVersion, revision, policy });
    store.db.exec('COMMIT');
    return { revision, policy };
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}

/** Resolve the configured tier using the session model and the user's exact allowlist. */
export function resolveSupervisorModel(policy: SupervisorPolicy, tier: SupervisorTier, sessionModelId: string): string | null {
  if (!tiers.includes(tier)) return null;
  const mapping = policy.tierModels[tier];
  const modelId = mapping === 'inherit' ? sessionModelId : mapping;
  return policy.modelAllowlist.includes(modelId) ? modelId : null;
}

export function independentSupervisorModels(policy: SupervisorPolicy, writer: string, verifier: string): boolean {
  const families = policy.modelFamilies;
  return Boolean(families && Object.hasOwn(families, writer) && Object.hasOwn(families, verifier)
    && families[writer] !== families[verifier]);
}

export type SupervisorCostDecision =
  | { readonly status: 'priced'; readonly allowed: true }
  | { readonly status: 'cost-ceiling'; readonly allowed: false }
  | { readonly status: 'price-unknown'; readonly allowed: boolean };

/** Evaluate the complete projected session cost. Unknown pricing blocks admission under a monetary ceiling. */
export function checkSupervisorCost(policy: SupervisorPolicy, projectedCostUSD: number | null): SupervisorCostDecision {
  const ceiling = policy.costCeilingUSD;
  if (!nonNegativeFinite(projectedCostUSD)) return { status: 'price-unknown', allowed: ceiling === null };
  if (ceiling !== null && projectedCostUSD > ceiling) return { status: 'cost-ceiling', allowed: false };
  return { status: 'priced', allowed: true };
}

function parsePolicy(value: unknown): SupervisorPolicy | null {
  const fields = ['mode', 'tierModels', 'modelAllowlist', 'maxParallel', 'sessionTokenLimit', 'childDurationMs', 'costCeilingUSD'];
  const record = exactRecord(value, fields) ?? exactRecord(value, [...fields, 'modelFamilies']);
  if (!record) return null;
  const { mode, maxParallel, sessionTokenLimit, childDurationMs, costCeilingUSD } = record;
  if (mode !== 'locked' && mode !== 'auto') return null;
  if (!boundedInteger(maxParallel, supervisorPolicyLimits.maxParallel)
    || !boundedInteger(sessionTokenLimit, supervisorPolicyLimits.sessionTokenLimit)
    || !boundedInteger(childDurationMs, supervisorPolicyLimits.childDurationMs)
    || (costCeilingUSD !== null && !nonNegativeFinite(costCeilingUSD))) return null;

  const allowlist = parseAllowlist(record.modelAllowlist);
  const mapping = exactRecord(record.tierModels, tiers);
  if (!allowlist || !mapping) return null;
  const { T1, T2, T3 } = mapping;
  const validMapping = (id: unknown): id is string => typeof id === 'string' && (id === 'inherit' || allowlist.has(id));
  if (!validMapping(T1) || !validMapping(T2) || !validMapping(T3)) return null;
  let families: Record<string, string> | undefined;
  if (Object.hasOwn(record, 'modelFamilies')) {
    const value = record.modelFamilies;
    if (!value || typeof value !== 'object') return null;
    const keys = Object.keys(value);
    const entries = exactRecord(value, keys);
    if (!entries || keys.length > allowlist.size) return null;
    for (const [id, family] of Object.entries(entries)) {
      if (!allowlist.has(id) || typeof family !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(family)) return null;
    }
    families = Object.fromEntries(Object.entries(entries).map(([id, family]) => [id, (family as string).toLowerCase()]));
  }
  return { mode, tierModels: { T1, T2, T3 }, modelAllowlist: [...allowlist], maxParallel, sessionTokenLimit, childDurationMs, costCeilingUSD,
    ...(families ? { modelFamilies: families } : {}) };
}

function parseAllowlist(value: unknown): Set<string> | null {
  if (!Array.isArray(value) || value.length > 256 || Reflect.ownKeys(value).length !== value.length + 1) return null;
  const ids = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    const id: unknown = descriptor.value;
    if (typeof id !== 'string' || !id || id.length > 200 || /[\s\p{Cc}\p{Cf}]/u.test(id) || id === 'inherit' || ids.has(id)) return null;
    ids.add(id);
  }
  return ids;
}

function exactRecord(value: unknown, fields: readonly string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object') return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (Reflect.ownKeys(value).length !== fields.length) return null;
  const entries: Array<[string, unknown]> = [];
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
    entries.push([field, descriptor.value]);
  }
  return Object.fromEntries(entries);
}

function nonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function boundedInteger(value: unknown, bounds: { min: number; max: number }): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= bounds.min && value <= bounds.max;
}
