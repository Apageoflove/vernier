/** Provide human-controlled preference storage and opt-in turn guidance. */
import { join } from 'node:path';

import { MemoryStore, type MemoryRecord } from '../profile/memory.ts';
import { canonicalFile } from '../security/policy.ts';

export type PreferenceClient = 'cli' | 'terminal' | 'rpc';

export type PreferenceCommand = 'memory-propose' | 'memory-confirm' | 'memory-revoke' | 'memory-list';

export type PreferencesForTurn = {
  kind: 'preferences';
  modelUse: 'human-opt-in';
  records: MemoryRecord[];
};

const observedAt = '2026-11-30T00:00:00.000Z';
const guidanceLimit = 12;

/** Run one preference command after client, schema, and safety validation. */
export function runPreferences(
  runtime: string,
  command: PreferenceCommand,
  args: unknown,
  client: PreferenceClient,
): { command: PreferenceCommand; id?: string; removed?: boolean; records?: MemoryRecord[] } {
  assertClient(client);
  if (command !== 'memory-propose' && command !== 'memory-confirm' && command !== 'memory-revoke' && command !== 'memory-list') {
    throw new Error('unknown preference command');
  }
  if (isHumanClient(client) === false) {
    throw new Error('preferences are available only to the human CLI or terminal');
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('args must be an object');

  const store = new MemoryStore(canonicalFile(runtime, 'memory.sqlite'));
  try {
    if (command === 'memory-propose') return propose(store, args);
    if (command === 'memory-confirm') return confirm(store, args);
    if (command === 'memory-revoke') return revoke(store, args);
    const fields = Object.keys(args);
    if (fields.length > 0) throw new Error('unexpected memory-list field: ' + fields[0]);
    return { command, records: store.confirmed() };
  } finally {
    store.close();
  }
}

/** Seed the fixed 2026-11-30 rule snapshot and return stable candidate ids. */
export function seedPreferenceCandidates(runtime: string): string[] {
  const store = new MemoryStore(canonicalFile(runtime, 'memory.sqlite'));
  try {
    const snapshot: [key: string, value: string, source: 'Codex AGENTS' | 'ZCode AGENTS'][] = [
      ['root-acceptance', 'Codex 主 GPT 必须独立验收实际产物和测试证据。', 'Codex AGENTS'],
      ['artifacts-drive', 'Codex 产物、缓存和临时文件必须留在 E 盘。', 'Codex AGENTS'],
      ['repeat-failure-fuse', 'ZCode 同一错误连续出现两次时必须停止并上报。', 'ZCode AGENTS'],
      ['cumulative-regression', 'ZCode 多轮迭代必须重跑累计全量回归清单。', 'ZCode AGENTS'],
      ['human-activation', '工作偏好必须由人类确认后才能激活。', 'ZCode AGENTS'],
    ];
    return snapshot.map(([key, value, source]) => store.propose({
      key,
      value,
      scope: 'global',
      source,
      observedAt,
      explicitUserConfirmation: false,
    }));
  } finally {
    store.close();
  }
}

/** Return bounded confirmed guidance, defaulting to global scope only. */
export function prefsForTurn(runtime: string, projectScope?: `project:${string}`): PreferencesForTurn {
  const scope = projectScope === undefined ? 'global' : projectScope;
  if (scope !== 'global' && !(scope.startsWith('project:') && scope.length > 8)) {
    throw new Error('projectScope must be global or project:<identifier>');
  }
  const store = new MemoryStore(canonicalFile(runtime, 'memory.sqlite'));
  try {
    const records = store.forScope(scope)
      .filter((record) => record.scope === 'global' || record.scope === scope)
      .slice(0, guidanceLimit);
    return { kind: 'preferences', modelUse: 'human-opt-in', records };
  } finally {
    store.close();
  }
}

function propose(store: MemoryStore, args: object): { command: 'memory-propose'; id: string } {
  const required = ['key', 'value', 'scope', 'source', 'observedAt', 'explicitUserConfirmation'];
  const values = readFields(args, required);
  if (values.explicitUserConfirmation !== false) throw new Error('explicitUserConfirmation must be false');
  const id = store.propose({
    key: stringField(values.key, 'key', 1, 100),
    value: stringField(values.value, 'value', 1, 2_000),
    scope: scopeField(values.scope),
    source: stringField(values.source, 'source', 1, 200),
    observedAt: stringField(values.observedAt, 'observedAt', 10, 40),
    explicitUserConfirmation: false,
  });
  return { command: 'memory-propose', id };
}

function confirm(store: MemoryStore, args: object): { command: 'memory-confirm'; id: string } {
  const values = readFields(args, ['id', 'confirmedBy', 'confirmedAt']);
  const id = idField(values.id);
  store.confirm(id, stringField(values.confirmedBy, 'confirmedBy', 1, 100), stringField(values.confirmedAt, 'confirmedAt', 10, 40));
  return { command: 'memory-confirm', id };
}

function revoke(store: MemoryStore, args: object): { command: 'memory-revoke'; id: string; removed: boolean } {
  const values = readFields(args, ['id']);
  const id = idField(values.id);
  return { command: 'memory-revoke', id, removed: store.revoke(id) };
}

function readFields(args: object, expected: readonly string[]): Record<string, unknown> {
  const values = args as Record<string, unknown>;
  for (const field of expected) {
    if (!Object.hasOwn(values, field)) throw new Error(`${field} field is required`);
  }
  for (const field of Object.keys(values)) {
    if (expected.includes(field) === false) throw new Error(`unexpected ${expected[0].split('-')[0]} field: ${field}`);
  }
  return values;
}

function stringField(value: unknown, field: string, minimum: number, maximum: number): string {
  if (typeof value !== 'string' || value.length < minimum || value.length > maximum) {
    throw new Error(`${field} must be a ${minimum}-${maximum} character string`);
  }
  return value;
}

function scopeField(value: unknown): 'global' | 'user' | `project:${string}` {
  if (typeof value !== 'string') throw new Error('scope must be a string');
  if (value === 'global' || value === 'user') return value;
  if (value.startsWith('project:') && value.length > 8 && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value.slice(8))) {
    return value as `project:${string}`;
  }
  throw new Error('scope must be global, user, or project:<identifier>');
}

function idField(value: unknown): string {
  if (typeof value !== 'string' || /^[a-f0-9]{64}$/.test(value) === false) {
    throw new Error('memory id must be a lowercase sha256 hash');
  }
  return value;
}

function assertClient(client: PreferenceClient): void {
  if (isHumanClient(client) === false && client !== 'rpc') throw new Error('client must be cli, terminal, or rpc');
}

function isHumanClient(client: string): boolean {
  return client === 'cli' || client === 'terminal';
}
