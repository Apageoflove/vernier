// Verify safe memory manifest preview, human-bound apply, and idempotent import.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { tmpRoot } from '../helpers/platform.ts';

import { applyMemoryImport, previewMemoryImport } from '../../src/host/memory-import.ts';
import { MemoryStore } from '../../src/profile/memory.ts';

const observedAt = '2026-11-30T10:00:00Z';
const normalizedAt = '2026-11-30T10:00:00.000Z';
const manifestName = 'memory-manifest.json';

const validManifest = {
  version: 1,
  records: [
    {
      key: 'language',
      value: '中文',
      scope: 'user',
      source: 'operator-export',
      observedAt,
    },
    {
      key: 'regression',
      value: 'rerun the accumulated regression list',
      scope: 'global',
      source: 'operator-export',
      observedAt,
    },
  ],
};

test('retains no partial candidate after a database write fails mid-import', () => {
  const runtime = runtimeDirectory();
  const path = join(runtime, 'memory.sqlite');
  writeManifest(runtime, validManifest);
  const store = new MemoryStore(path);
  store.close();
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TRIGGER reject_second BEFORE INSERT ON memory WHEN NEW.key='regression' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END;");
    const { hash } = previewMemoryImport(runtime, manifestName);
    assert.throws(() => applyMemoryImport(runtime, manifestName, { hash, confirmedBy: 'operator', confirmedAt: normalizedAt }), /synthetic write failure/);
    assert.equal(database.prepare('SELECT count(*) AS n FROM memory').get()?.n, 0);
  } finally { database.close(); }
});

function runtimeDirectory(): string {
  return mkdtempSync(`${tmpRoot}/harness-memory-import-`);
}

function writeManifest(runtime: string, value: unknown): void {
  writeFileSync(
    join(runtime, manifestName),
    typeof value === 'string' ? value : JSON.stringify(value),
    'utf8',
  );
}

test('preview validates a synthetic manifest and apply stores only idempotent candidates', () => {
  const runtime = runtimeDirectory();
  writeManifest(runtime, validManifest);

  const preview = previewMemoryImport(runtime, manifestName);
  assert.equal(preview.kind, 'memory-import-preview');
  assert.equal(preview.count, 2);
  assert.match(preview.hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.records, [
    {
      key: 'language',
      value: '中文',
      scope: 'user',
      source: 'operator-export',
      observedAt: normalizedAt,
    },
    {
      key: 'regression',
      value: 'rerun the accumulated regression list',
      scope: 'global',
      source: 'operator-export',
      observedAt: normalizedAt,
    },
  ]);
  assert.equal(exists(join(runtime, 'memory.sqlite')), false);

  const applied = applyMemoryImport(runtime, manifestName, {
    hash: preview.hash,
    confirmedBy: 'operator',
    confirmedAt: observedAt,
  });
  assert.equal(applied.kind, 'memory-import-apply');
  assert.equal(applied.hash, preview.hash);
  assert.equal(applied.ids.length, 2);

  const store = new MemoryStore(join(runtime, 'memory.sqlite'));
  try {
    assert.deepEqual(store.confirmed(), []);
    assert.deepEqual(store.forScope('user'), []);
    for (const id of applied.ids) {
      assert.equal(store.conflict(id).state, 'candidate');
    }
    const reimported = applyMemoryImport(runtime, manifestName, {
      hash: preview.hash,
      confirmedBy: 'operator',
      confirmedAt: '2026-11-30T11:00:00Z',
    });
    assert.deepEqual(reimported.ids, applied.ids);
    assert.equal(
      store.propose({
        key: 'language',
        value: '中文',
        scope: 'user',
        source: 'operator-export',
        observedAt,
        explicitUserConfirmation: false,
      }),
      applied.ids[0],
    );
  } finally {
    store.close();
  }
  rmSync(runtime, { recursive: true, force: true });
});

test('preview validates all records before creating or changing the memory database', () => {
  const runtime = runtimeDirectory();
  writeManifest(runtime, {
    version: 1,
    records: [
      validManifest.records[0],
      {
        key: 'credential',
        value: 'password=hunter2',
        scope: 'global',
        source: 'operator-export',
        observedAt,
      },
    ],
  });
  assert.throws(() => previewMemoryImport(runtime, manifestName), /sensitive/i);
  assert.equal(exists(join(runtime, 'memory.sqlite')), false);

  const invalidManifests: unknown[] = [
    null,
    [],
    {},
    { version: 2, records: [] },
    { version: 1, records: {} },
    { version: 1, records: [], extra: true },
    { version: 1, records: [{ ...validManifest.records[0], extra: true }] },
    { version: 1, records: [{ key: 'language' }] },
    { version: 1, records: [{ ...validManifest.records[0], scope: 'domain' }] },
    { version: 1, records: [{ ...validManifest.records[0], observedAt: '2026-02-30T00:00:00Z' }] },
    { version: 1, records: Array.from({ length: 101 }, () => validManifest.records[0]) },
  ];
  for (const manifest of invalidManifests) {
    writeManifest(runtime, manifest);
    assert.throws(() => previewMemoryImport(runtime, manifestName), /manifest|scope|date|candidate/i);
  }

  writeManifest(runtime, 'x'.repeat(1_048_577));
  assert.throws(() => previewMemoryImport(runtime, manifestName), /exceeds/i);
  assert.throws(() => previewMemoryImport(runtime, '../escape.json'), /named/i);
  assert.throws(() => previewMemoryImport(runtime, 'missing.json'), /named/i);
  assert.equal(exists(join(runtime, 'memory.sqlite')), false);
  rmSync(runtime, { recursive: true, force: true });
});

test('apply requires the current manifest fingerprint and leaves an existing database unchanged', () => {
  const runtime = runtimeDirectory();
  writeManifest(runtime, validManifest);
  const preview = previewMemoryImport(runtime, manifestName);
  const memoryPath = join(runtime, 'memory.sqlite');
  const store = new MemoryStore(memoryPath);
  const existingId = store.propose({
    key: 'existing',
    value: 'stable',
    scope: 'user',
    source: 'operator',
    observedAt,
    explicitUserConfirmation: false,
  });
  store.close();
  const before = readFileSync(memoryPath);

  assert.throws(() => applyMemoryImport(runtime, manifestName, {
    hash: 'a'.repeat(64),
    confirmedBy: 'operator',
    confirmedAt: observedAt,
  }), /fingerprint/i);
  assert.deepEqual(readFileSync(memoryPath), before);

  writeManifest(runtime, { ...validManifest, records: [validManifest.records[1]] });
  const changed = previewMemoryImport(runtime, manifestName);
  assert.notEqual(changed.hash, preview.hash);
  assert.throws(() => applyMemoryImport(runtime, manifestName, {
    hash: preview.hash,
    confirmedBy: 'operator',
    confirmedAt: observedAt,
  }), /fingerprint/i);
  assert.deepEqual(readFileSync(memoryPath), before);

  const unchanged = new MemoryStore(memoryPath);
  try {
    assert.equal(unchanged.conflict(existingId).state, 'candidate');
    assert.equal(unchanged.confirmed().length, 0);
  } finally {
    unchanged.close();
  }
  rmSync(runtime, { recursive: true, force: true });
});

test('manifest symlinks and directory junctions are rejected without opening the target', (t) => {
  const runtime = runtimeDirectory();
  const targetDirectory = mkdtempSync(`${tmpRoot}/harness-memory-target-`);
  try {
    symlinkSync(targetDirectory, join(runtime, manifestName), 'junction');
  } catch (error) {
    rmSync(runtime, { recursive: true, force: true });
    rmSync(targetDirectory, { recursive: true, force: true });
    if (/^(EPERM|EISDIR|ENOTSUP)$/.test(String((error as NodeJS.ErrnoException).code))) return t.skip('scratch volume has no junctions (FAT/exFAT)');
    throw error;
  }
  assert.throws(() => previewMemoryImport(runtime, manifestName), /regular file|reparse point|symlink/i);
  assert.equal(exists(join(runtime, 'memory.sqlite')), false);
  rmSync(runtime, { recursive: true, force: true });
  rmSync(targetDirectory, { recursive: true, force: true });
});

function exists(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
