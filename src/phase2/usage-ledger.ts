import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { canonicalFile } from '../security/policy.ts';
import { assertHarnessLocation, isWindows } from '../platform.ts';

/** Token usage and optional gateway cost for one completed model request. */
export type UsageEvent = {
  readonly id: string;
  readonly taskId: string;
  readonly modelId: string;
  readonly timestamp: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUSD: number | null;
  readonly source: 'gateway' | 'estimated' | 'unknown';
};

export type UsagePricing = {
  readonly prompt: number;
  readonly completion: number;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
};

export type UsageReport = {
  readonly eventCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUSD: number | null;
  readonly pricedEvents: number;
  readonly unpricedEvents: number;
};

type UsageRow = {
  id: string;
  task_id: string;
  model_id: string;
  timestamp: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  source: string;
};

const tokenFields = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
] as const;
const usageFields = ['id', 'taskId', 'modelId', 'timestamp', ...tokenFields, 'costUSD', 'source'] as const;

/** Persist actual model usage in SQLite, then aggregate it without account access. */
export class UsageLedger {
  private readonly database: DatabaseSync;

  constructor(runtimeOrDbPath: string) {
    this.database = new DatabaseSync(resolveDatabasePath(runtimeOrDbPath));
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS usage_event (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cost_usd REAL,
        source TEXT NOT NULL
      );
    `);
  }

  record(event: UsageEvent): UsageEvent {
    validateUsageEvent(event);
    const normalized = event;
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.database
        .prepare('SELECT * FROM usage_event WHERE id = ?')
        .get(normalized.id) as UsageRow | undefined;
      if (existing) {
        if (!sameRecord(mapUsage(existing), normalized)) {
          throw new Error(`usage request id conflict: ${normalized.id}`);
        }
        this.database.exec('COMMIT');
        return normalized;
      }
      this.database
        .prepare(
          `INSERT INTO usage_event (
             id, task_id, model_id, timestamp, input_tokens, output_tokens,
             cache_read_tokens, cache_write_tokens, cost_usd, source
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          normalized.id,
          normalized.taskId,
          normalized.modelId,
          normalized.timestamp,
          normalized.inputTokens,
          normalized.outputTokens,
          normalized.cacheReadTokens,
          normalized.cacheWriteTokens,
          normalized.costUSD,
          normalized.source,
        );
      this.database.exec('COMMIT');
      return normalized;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  report(taskId?: string): UsageReport {
    const rows = taskId === undefined
      ? this.database.prepare('SELECT * FROM usage_event ORDER BY id').all() as unknown as UsageRow[]
      : this.database
        .prepare('SELECT * FROM usage_event WHERE task_id = ? ORDER BY id')
        .all(taskId) as unknown as UsageRow[];
    const events = rows.map(mapUsage);
    const priced = events.filter((item) => item.costUSD !== null);
    return {
      eventCount: events.length,
      inputTokens: sum(events.map((item) => item.inputTokens)),
      outputTokens: sum(events.map((item) => item.outputTokens)),
      cacheReadTokens: sum(events.map((item) => item.cacheReadTokens)),
      cacheWriteTokens: sum(events.map((item) => item.cacheWriteTokens)),
      costUSD: priced.length === events.length && events.length > 0
        ? sum(priced.map((item) => item.costUSD as number))
        : null,
      pricedEvents: priced.length,
      unpricedEvents: events.length - priced.length,
    };
  }

  close(): void {
    this.database.close();
  }
}

/** Calculate an exact token cost; unknown required rates return null instead of zero. */
export function estimateCost(
  usage: Pick<UsageEvent, typeof tokenFields[number]>,
  pricing: UsagePricing,
): number | null {
  validateTokenCounts(usage);
  validatePricing(pricing);
  if (usage.cacheReadTokens > 0 && pricing.cacheRead === null) return null;
  if (usage.cacheWriteTokens > 0 && pricing.cacheWrite === null) return null;
  return usage.inputTokens * pricing.prompt
    + usage.outputTokens * pricing.completion
    + usage.cacheReadTokens * (pricing.cacheRead ?? 0)
    + usage.cacheWriteTokens * (pricing.cacheWrite ?? 0);
}

function resolveDatabasePath(runtimeOrDbPath: string): string {
  if (runtimeOrDbPath === ':memory:') return runtimeOrDbPath;
  if (!isAbsolute(runtimeOrDbPath)) {
    throw new Error('database path must be :memory: or an absolute path');
  }
  const resolved = resolve(runtimeOrDbPath);
  const target = existingDirectory(runtimeOrDbPath, resolved) ? join(resolved, 'usage.sqlite') : resolved;
  assertHarnessLocation(target, 'database path');
  if (runtimeOrDbPath.startsWith('\\\\') || runtimeOrDbPath.startsWith('//')) {
    throw new Error('database path must not be a UNC path');
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(runtimeOrDbPath) || (isWindows && /:[^\\/]|::\$data$/i.test(runtimeOrDbPath))) {
    throw new Error('database path must not contain traversal or alternate data streams');
  }
  return canonicalFile(dirname(target), target, { write: true });
}

/** Treat a trailing separator or existing directory as a runtime directory. */
function existingDirectory(requested: string, resolved: string): boolean {
  if (/[\\/]$/.test(requested)) return true;
  try {
    return lstatSync(resolved).isDirectory();
  } catch {
    return false;
  }
}

/** Validate the complete event schema before touching SQLite. */
function validateUsageEvent(event: UsageEvent): void {
  if (!isRecord(event)) throw new Error('usage event must be an object');
  for (const field of usageFields) {
    if (!Object.hasOwn(event, field)) {
      throw new Error(`usage event field ${field} is required`);
    }
  }
  if (typeof event.id !== 'string' || !/^[a-zA-Z0-9_.:-]+$/.test(event.id)) {
    throw new Error('usage event id must be non-empty and request-safe');
  }
  if (typeof event.taskId !== 'string' || !event.taskId.trim()) {
    throw new Error('usage event taskId must be a non-empty string');
  }
  if (typeof event.modelId !== 'string' || !event.modelId.trim()) {
    throw new Error('usage event modelId must be a non-empty string');
  }
  validateTimestamp(event.timestamp);
  validateTokenCounts(event);
  if (event.costUSD !== null && (typeof event.costUSD !== 'number' || !Number.isFinite(event.costUSD) || event.costUSD < 0)) {
    throw new Error('usage event costUSD must be null or a non-negative finite number');
  }
  if (event.source !== 'gateway' && event.source !== 'estimated' && event.source !== 'unknown') {
    throw new Error('usage event source must be gateway, estimated, or unknown');
  }
  if ((event.costUSD === null) !== (event.source === 'unknown')) throw new Error('usage event price and source disagree');
}

/** Require millisecond-precision UTC ISO strings so timestamps are sortable. */
function validateTimestamp(value: unknown): void {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new Error('usage event timestamp must be an ISO UTC instant');
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) throw new Error('usage event timestamp is not a valid instant');
}

/** Reject fractional, negative, or unsafe token counts. */
function validateTokenCounts(usage: Pick<UsageEvent, typeof tokenFields[number]>): void {
  for (const field of tokenFields) {
    const value = usage[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`usage event ${field} must be a non-negative integer`);
    }
  }
}

/** Validate known Magpie rates and distinguish absent cache rates from zero. */
function validatePricing(pricing: UsagePricing): void {
  if (!isRecord(pricing)) throw new Error('pricing must be an object');
  for (const field of ['prompt', 'completion'] as const) {
    const value = pricing[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`pricing ${field} must be a non-negative finite number`);
    }
  }
  for (const field of ['cacheRead', 'cacheWrite'] as const) {
    const value = pricing[field];
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
      throw new Error(`pricing ${field} must be null or a non-negative finite number`);
    }
  }
}

/** Map a SQLite row back to the public usage event shape. */
function mapUsage(row: UsageRow): UsageEvent {
  return {
    id: row.id,
    taskId: row.task_id,
    modelId: row.model_id,
    timestamp: row.timestamp,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    costUSD: row.cost_usd,
    source: row.source as UsageEvent['source'],
  };
}

/** Compare persisted values independently of JSON property insertion order. */
function sameRecord(left: UsageEvent, right: UsageEvent): boolean {
  return usageFields.every((field) => left[field] === right[field]);
}

/** Sum report values while keeping token totals exact integers. */
function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** Recognize JSON-like objects while excluding arrays and null. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
