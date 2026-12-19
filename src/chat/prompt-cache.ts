/**
 * Local prompt-prefix hashes, change attribution, and formatting for trusted system facts.
 * The system builder in prompts.ts supplies the static sections and environment separately.
 * Provider-reported cache usage comes from cache-usage.ts.
 */
import { createHash } from 'node:crypto';
import type { ModelInfo } from './types.ts';

/**
 * The seven reasons a prefix cache can miss.
 *
 * `provider_evicted` and `ttl_expired` are the two that are NOT the caller's fault: they are reported so
 * a rising miss rate can be told apart from a prefix that keeps being rebuilt.
 */
export const CACHE_MISS_REASONS = [
  'first_request',
  'tools_changed',
  'system_changed',
  'prefix_messages_changed',
  'model_changed',
  'ttl_expired',
  'provider_evicted',
] as const;

export type CacheMissReason = typeof CACHE_MISS_REASONS[number];

export type CacheKeyInput = {
  tools: readonly unknown[];
  system: string;
  prefixMessages: readonly unknown[];
  modelId: string;
};

export type CacheKeys = {
  toolsHash: string;
  systemHash: string;
  prefixMessagesHash: string;
};

/** Stable JSON: object keys are emitted in sorted order so an equivalent object hashes the same. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Hash each layer separately, so a change can be attributed to the layer that caused it.
 *
 * Array order is preserved on purpose: a reordered tool array is a different prefix as far as the
 * provider is concerned, so it must produce a different hash.
 */
export function computePrefixKeys(input: CacheKeyInput): CacheKeys {
  return {
    toolsHash: digest(canonical(input.tools)),
    systemHash: digest(input.system),
    prefixMessagesHash: digest(canonical(input.prefixMessages)),
  };
}

export type CacheKeySnapshot = CacheKeys & { modelId: string };

/**
 * Attribute a miss to exactly one reason, or null when the prefix did not move.
 *
 * Precedence is most-specific-first: a model switch invalidates everything, so it is reported before the
 * layer hashes that also changed as a consequence of it.
 */
export function diagnoseCacheMiss(prev: CacheKeySnapshot | null, next: CacheKeySnapshot): CacheMissReason | null {
  if (!prev) return 'first_request';
  if (prev.modelId !== next.modelId) return 'model_changed';
  if (prev.toolsHash !== next.toolsHash) return 'tools_changed';
  if (prev.systemHash !== next.systemHash) return 'system_changed';
  if (prev.prefixMessagesHash !== next.prefixMessagesHash) return 'prefix_messages_changed';
  return null;
}

/** A wire observation contains byte counts and digests, with no prompt text or credentials. */
export type WirePrefixObservation = CacheKeySnapshot & {
  api: ModelInfo['api']; messageCount: number; toolBytes: number; systemBytes: number;
  messageBytes: number; cause: CacheMissReason | null;
};

/** Compare only the preceding request's message prefix so ordinary conversation growth stays distinguishable. */
export function observeWirePrefix(api: ModelInfo['api'], modelId: string, payload: unknown,
  previous?: WirePrefixObservation | null): WirePrefixObservation | null {
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as Record<string, unknown>;
  const input = api === 'openai-responses' ? body.input : body.messages;
  const rows: unknown[] | null = Array.isArray(input) ? input : api === 'openai-responses' && typeof input === 'string' ? [input] : null;
  if (!rows) return null;
  let fixed = api === 'openai-responses' ? body.instructions : body.system;
  let messages = rows;
  if (api === 'openai-completions') {
    const first = rows.findIndex(row => !row || typeof row !== 'object' || !('role' in row) || (row.role !== 'system' && row.role !== 'developer'));
    const offset = first < 0 ? rows.length : first;
    fixed = rows.slice(0, offset);
    messages = rows.slice(offset);
  }
  const tools = JSON.stringify(body.tools ?? null);
  const system = JSON.stringify(fixed ?? null);
  const serialized = JSON.stringify(messages);
  const observation = { api, modelId, toolsHash: digest(tools), systemHash: digest(system),
    prefixMessagesHash: digest(serialized), messageCount: messages.length, toolBytes: Buffer.byteLength(tools),
    systemBytes: Buffer.byteLength(system), messageBytes: Buffer.byteLength(serialized) };
  const prefix = previous && messages.length > previous.messageCount ? digest(JSON.stringify(messages.slice(0, previous.messageCount))) : observation.prefixMessagesHash;
  const cause = previous && previous.api !== api ? 'model_changed' : diagnoseCacheMiss(previous ?? null, { ...observation, prefixMessagesHash: prefix });
  return { ...observation, cause };
}

/** Render the delta as an appended block, so it is visibly separate from the frozen prefix. */
export function renderSystemDelta(delta: string): string {
  return delta ? `<system_delta>\n${delta}\n</system_delta>` : '';
}
