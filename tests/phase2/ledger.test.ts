import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from '../helpers/platform.ts';

import { estimateCost, UsageLedger, type UsageEvent } from '../../src/phase2/usage-ledger.ts';

function event(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    id: 'request-1',
    taskId: 'task-1',
    modelId: 'codex/gpt-6.2-sol',
    timestamp: '2026-11-30T08:00:00.000Z',
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    costUSD: 0.002,
    source: 'gateway',
    ...overrides,
  };
}

test('UsageLedger validates actual usage events and reports token and cost totals', () => {
  const root = mkdtempSync(`${tmpRoot}/harness-data-ledger-`);
  const ledger = new UsageLedger(root);
  try {
    const recorded = ledger.record(event());
    assert.equal(recorded.id, 'request-1');

    const report = ledger.report();
    assert.equal(report.eventCount, 1);
    assert.equal(report.inputTokens, 100);
    assert.equal(report.outputTokens, 20);
    assert.equal(report.cacheReadTokens, 10);
    assert.equal(report.cacheWriteTokens, 5);
    assert.equal(report.costUSD, 0.002);
    assert.equal(report.unpricedEvents, 0);
    assert.equal(ledger.report('task-1').eventCount, 1);
    assert.equal(ledger.report('other-task').eventCount, 0);

    for (const invalid of [
      event({ id: 'bad id' }),
      event({ taskId: '' }),
      { ...event(), modelId: 42 },
      event({ timestamp: '2026-11-30T16:00:00+08:00' }),
      event({ inputTokens: -1 }),
      event({ outputTokens: 1.5 }),
      event({ cacheReadTokens: Number.NaN }),
      event({ costUSD: -1 }),
      { ...event(), costUSD: '0' },
      { ...event(), source: 'vendor' },
    ]) {
      assert.throws(() => ledger.record(invalid as never), /usage event/i);
    }

    for (const field of ['id', 'taskId', 'modelId', 'timestamp', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUSD', 'source']) {
      const incomplete = { ...event() } as Record<string, unknown>;
      delete incomplete[field];
      assert.throws(() => ledger.record(incomplete as never), new RegExp(`usage event field ${field}`));
    }
  } finally {
    ledger.close();
  }
});

test('UsageLedger makes identical request ids idempotent and conflicts on changed records', () => {
  const root = mkdtempSync(`${tmpRoot}/harness-data-ledger-`);
  const ledger = new UsageLedger(root);
  try {
    ledger.record(event());
    ledger.record(event());
    const reordered = Object.fromEntries(Object.entries(event()).reverse()) as ReturnType<typeof event>;
    ledger.record(reordered);
    assert.equal(ledger.report().eventCount, 1);

    assert.throws(
      () => ledger.record(event({ costUSD: 0.003 })),
      /usage request id conflict/i,
    );
    assert.throws(
      () => ledger.record(event({ source: 'estimated' })),
      /usage request id conflict/i,
    );
    assert.equal(ledger.report().eventCount, 1);
  } finally {
    ledger.close();
  }
});

test('UsageLedger keeps unknown costs separate from zero and reopens a persisted database', () => {
  const database = join(
    mkdtempSync(`${tmpRoot}/harness-data-ledger-`),
    'usage.sqlite',
  );
  const first = new UsageLedger(database);
  first.record(event({ id: 'known', costUSD: 0.002, source: 'gateway' }));
  first.record(event({ id: 'unknown', costUSD: null, source: 'unknown' }));
  first.close();

  const second = new UsageLedger(database);
  try {
    const report = second.report();
    assert.equal(report.eventCount, 2);
    assert.equal(report.costUSD, null);
    assert.equal(report.unpricedEvents, 1);
    assert.equal(report.pricedEvents, 1);
    assert.equal(second.report().inputTokens, 200);
  } finally {
    second.close();
  }

  assert.doesNotThrow(() => readFileSync(database));
});

test('UsageLedger rejects unsafe database paths', () => {
  assert.throws(() => new UsageLedger('C:/tmp/harness.db'), /database path/i);
  assert.throws(() => new UsageLedger('E:/tmp/../C:/harness.db'), /database path/i);
});

test('estimateCost uses known Magpie token rates and returns null for missing nonzero fields', () => {
  const usage = {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
  };
  assert.equal(
    estimateCost(usage, {
      prompt: 0.000001,
      completion: 0.000002,
      cacheRead: 0.0000005,
      cacheWrite: 0.0000015,
    }),
    0.0001525,
  );
  assert.equal(
    estimateCost(usage, {
      prompt: 0.000001,
      completion: 0.000002,
      cacheRead: null,
      cacheWrite: null,
    }),
    null,
  );
  assert.equal(
    estimateCost(
      { ...usage, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { prompt: 0.000001, completion: 0.000002, cacheRead: null, cacheWrite: null },
    ),
    0.00014,
  );
});
