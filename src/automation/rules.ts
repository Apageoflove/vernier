import { createHash } from 'node:crypto';

type Scalar = string | number | boolean | null;
type Attributes = Readonly<Record<string, Scalar>>;
export type InputEvent = Readonly<{
  source: string;
  id: string;
  type: string;
  subject: string;
  occurredAt: number;
  hop: number;
  attributes: Attributes;
  payload?: Readonly<{ ref: string; sha256: string }>;
}>;

export const modelAction = 'local.model';
export const localTriggerTypes = { git: 'commit', folder: 'changed', cron: 'scheduled' } as const;
export function isLocalTrigger(source: string, type: string): source is keyof typeof localTriggerTypes {
  return Object.hasOwn(localTriggerTypes, source) ? localTriggerTypes[source as keyof typeof localTriggerTypes] === type : false;
}
type Instruction = { skill: string; prompt?: string } | { prompt: string; skill?: string };
type Target = Readonly<{
  project: string;
  role: string;
  tier: 'T1' | 'T2' | 'T3';
  dispatch?: typeof modelAction;
} & Instruction>;

export type Rule = Readonly<{
  id: string;
  version: number;
  enabled: boolean;
  trigger: Readonly<{ source: string; type: string; equals: Attributes }>;
  target: Target;
  coalesceSeconds: number;
  approvalActions: readonly string[];
  hopLimit: number;
  hash: string;
}>;

export type Filter = 'disabled' | 'condition-mismatch' | 'hop-limit';
export type Match = Readonly<{ rule: Rule; filter: Filter | null }>;

const unpairedSurrogate = /[\uD800-\uDFFF]/u;
const MAX_RULE_FILE_BYTES = 256 * 1024;
const MAX_TIMESTAMP = 8_640_000_000_000_000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

function invalid(field: string): never {
  throw new TypeError(`Invalid ${field}`);
}

function record(value: unknown, field: string, fields?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object') invalid(field);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(field);
  const keys = Reflect.ownKeys(value);
  if (keys.length > (fields?.length ?? 32)) invalid(field);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor) ||
        (fields && !fields.includes(key))) invalid(field);
    result[key] = descriptor.value;
  }
  return result;
}

function text(value: unknown, field: string, maxBytes: number): string {
  if (typeof value !== 'string' || value.length > maxBytes || unpairedSurrogate.test(value) ||
      value.includes('\0') || !value.trim() || Buffer.byteLength(value) > maxBytes) invalid(field);
  return value;
}

function identifier(value: unknown, field: string): string {
  const result = text(value, field, 128);
  if (!IDENTIFIER.test(result)) invalid(field);
  return result;
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid(field);
  return value === 0 ? 0 : value;
}

export function timestamp(value: unknown, field: string): number {
  return integer(value, field, 0, MAX_TIMESTAMP);
}

function attributes(value: unknown, field: string): Attributes {
  const result: Record<string, Scalar> = Object.create(null);
  for (const [key, item] of Object.entries(record(value, field))) {
    identifier(key, `${field} key`);
    if (item === null || typeof item === 'boolean') result[key] = item;
    else if (typeof item === 'number' && Number.isFinite(item)) result[key] = item === 0 ? 0 : item;
    else if (typeof item === 'string' && item.length <= 1024 && !unpairedSurrogate.test(item) && Buffer.byteLength(item) <= 1024) result[key] = item;
    else invalid(`${field} value`);
  }
  return Object.freeze(result);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const fields = value as Record<string, unknown>;
    return `{${Object.keys(fields).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(fields[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function digest(domain: string, value: unknown): string {
  return createHash('sha256').update(`${domain}\0${canonicalJson(value)}`, 'utf8').digest('hex');
}

export function normalizeEvent(input: unknown): InputEvent {
  const event = record(input, 'event', ['source', 'id', 'type', 'subject', 'occurredAt', 'hop', 'attributes', 'payload']);
  let payload: InputEvent['payload'];
  if (Object.hasOwn(event, 'payload')) {
    const value = record(event.payload, 'event.payload', ['ref', 'sha256']);
    if (typeof value.sha256 !== 'string' || value.sha256.length !== 64 || !/^[0-9a-f]+$/u.test(value.sha256)) invalid('event.payload.sha256');
    payload = Object.freeze({ ref: identifier(value.ref, 'event.payload.ref'), sha256: value.sha256 });
  }
  return Object.freeze({
    source: identifier(event.source, 'event.source'),
    id: identifier(event.id, 'event.id'),
    type: identifier(event.type, 'event.type'),
    subject: text(event.subject, 'event.subject', 512),
    occurredAt: timestamp(event.occurredAt, 'event.occurredAt'),
    // One extra hop lets the highest rule limit still produce a circuit receipt.
    hop: integer(event.hop, 'event.hop', 0, 1001),
    attributes: attributes(event.attributes, 'event.attributes'),
    ...(payload ? { payload } : {}),
  });
}

export function eventDigest(event: InputEvent): string {
  return digest('automation-event/v1', event);
}

function normalizeRule(input: unknown): Rule {
  const rule = record(input, 'rule', ['id', 'version', 'enabled', 'trigger', 'target', 'coalesceSeconds', 'approvalActions', 'hopLimit']);
  const trigger = record(rule.trigger, 'rule.trigger', ['source', 'type', 'equals']);
  const target = record(rule.target, 'rule.target', ['project', 'role', 'tier', 'skill', 'prompt', 'dispatch']);
  if (typeof rule.enabled !== 'boolean') invalid('rule.enabled');
  if (target.tier !== 'T1' && target.tier !== 'T2' && target.tier !== 'T3') invalid('rule.target.tier');
  const hasSkill = Object.hasOwn(target, 'skill');
  const hasPrompt = Object.hasOwn(target, 'prompt');
  const hasDispatch = Object.hasOwn(target, 'dispatch');
  if (hasDispatch && target.dispatch !== modelAction) invalid('rule.target.dispatch');
  if ((!hasSkill && !hasPrompt) || (hasSkill && hasPrompt && !hasDispatch)) invalid('rule.target skill or prompt');
  if (!Array.isArray(rule.approvalActions) || rule.approvalActions.length > 32) invalid('rule.approvalActions');
  const approvalActions = Array.from(rule.approvalActions, item => identifier(item, 'rule.approvalActions item')).sort();
  if (new Set(approvalActions).size !== approvalActions.length) invalid('rule.approvalActions duplicates');
  if (hasDispatch && !approvalActions.includes(modelAction)) invalid('rule.approvalActions for model dispatch');
  const instruction = hasPrompt
    ? { prompt: text(target.prompt, 'rule.target.prompt', 4096), ...(hasSkill ? { skill: identifier(target.skill, 'rule.target.skill') } : {}) }
    : { skill: identifier(target.skill, 'rule.target.skill') };
  const normalized = {
    id: identifier(rule.id, 'rule.id'),
    version: integer(rule.version, 'rule.version', 1, Number.MAX_SAFE_INTEGER),
    enabled: rule.enabled,
    trigger: Object.freeze({
      source: identifier(trigger.source, 'rule.trigger.source'),
      type: identifier(trigger.type, 'rule.trigger.type'),
      equals: attributes(trigger.equals, 'rule.trigger.equals'),
    }),
    target: Object.freeze<Target>({
      project: identifier(target.project, 'rule.target.project'),
      role: identifier(target.role, 'rule.target.role'),
      tier: target.tier,
      ...instruction,
      ...(hasDispatch ? { dispatch: modelAction } : {}),
    }),
    coalesceSeconds: integer(rule.coalesceSeconds, 'rule.coalesceSeconds', 0, 86_400),
    approvalActions: Object.freeze(approvalActions),
    hopLimit: integer(rule.hopLimit, 'rule.hopLimit', 0, 1000),
  };
  return Object.freeze({ ...normalized, hash: digest('automation-rule/v1', normalized) });
}

export function normalizeRuleSet(input: unknown): readonly Rule[] {
  const file = record(input, 'rule file', ['schemaVersion', 'rules']);
  if (file.schemaVersion !== 1 || !Array.isArray(file.rules) || file.rules.length > 128) invalid('rule file schema or rule count');
  const rules = Array.from(file.rules, normalizeRule);
  if (new Set(rules.map(rule => rule.id)).size !== rules.length) invalid('rule file duplicate rule IDs');
  return Object.freeze(rules.sort((left, right) => left.id < right.id ? -1 : Number(left.id > right.id)));
}

export function parseRuleFile(json: string): unknown {
  if (typeof json !== 'string' || json.length > MAX_RULE_FILE_BYTES || Buffer.byteLength(json) > MAX_RULE_FILE_BYTES) invalid('rule file byte limit');
  return JSON.parse(json);
}

export function matchRules(rules: readonly Rule[], event: InputEvent): readonly Match[] {
  const candidates = rules.filter(({ trigger }) => trigger.source === event.source && trigger.type === event.type);
  return candidates.map(rule => {
    if (!rule.enabled) return { rule, filter: 'disabled' };
    const matches = Object.entries(rule.trigger.equals).every(([key, expected]) =>
      Object.hasOwn(event.attributes, key) && event.attributes[key] === expected);
    const scoped = !isLocalTrigger(event.source, event.type) || event.attributes.projectId === rule.target.project;
    if (!matches || !scoped) return { rule, filter: 'condition-mismatch' };
    if (event.hop > rule.hopLimit) return { rule, filter: 'hop-limit' };
    return { rule, filter: null };
  });
}
