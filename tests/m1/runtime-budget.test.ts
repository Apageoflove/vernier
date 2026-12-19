import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pruneScratch } from '../../src/runtime-budget.ts';
import { tmpRoot } from '../helpers/platform.ts';

const HOUR = 60 * 60_000;

function entry(dir: string, name: string, bytes: number, ageMs: number, now: number, nested = false): void {
  const path = join(dir, name);
  if (nested) { mkdirSync(path); writeFileSync(join(path, 'f'), Buffer.alloc(bytes)); }
  else writeFileSync(path, Buffer.alloc(bytes));
  const at = (now - ageMs) / 1000;
  utimesSync(path, at, at);
}

test('runtime scratch drops old entries, then the oldest until it fits, and never touches recent ones', (t) => {
  const dir = mkdtempSync(join(tmpRoot, 'runtime-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  entry(dir, 'pi-old.log', 10, 100 * HOUR, now);
  entry(dir, 'tool-dir', 10, 90 * HOUR, now, true);
  entry(dir, 'pi-a.log', 400, 10 * HOUR, now);
  entry(dir, 'pi-b.log', 400, 5 * HOUR, now);
  entry(dir, 'pi-live.log', 400, 0, now);
  const result = pruneScratch(dir, { maxAgeMs: 72 * HOUR, maxBytes: 900, keepRecentMs: HOUR, now });
  assert.deepEqual(readdirSync(dir).sort(), ['pi-b.log', 'pi-live.log']);
  assert.equal(result.bytes, 800);
  assert.equal(result.removed.length, 3);
});

test('a missing scratch directory is not an error', () => {
  assert.deepEqual(pruneScratch(join(tmpRoot, 'runtime-budget-missing-dir')), { removed: [], bytes: 0 });
});
