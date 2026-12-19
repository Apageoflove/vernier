/** Offline checks for bounded, persistent semantic recall over the authorized memory ledger. */
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { tmpRoot } from '../helpers/platform.ts';
import { commitMemoryFiles, readActiveMemoryEntry, readMemoryFiles, type MemoryEntry } from '../../src/chat/memory-files.ts';
import { closeMemoryIndexMonitor } from '../../src/chat/memory-index-watch.ts';
import { renderScopedMemory, searchMemory, searchMemoryAsync } from '../../src/chat/memory-index.ts';
import { createMemoryRetrieval, createSemanticMemoryAdapter } from '../../src/chat/memory-retrieval.ts';
import * as retrievalModule from '../../src/chat/memory-retrieval.ts';

const scope = 'project:orchard', query = 'when does the ferry leave';
const answer = '轮渡每天清晨开航';

/** Use real ledger generations, including unique timestamps and distinct unrelated bodies. */
function note(i: number, patch: Partial<MemoryEntry> = {}): MemoryEntry {
  const date = new Date(Date.UTC(2024, 0, i + 1)).toISOString();
  return { scope, id: 'note-' + i, text: i ? '苹果品种 ' + i : answer, type: 'fact', source_kind: 'stated',
    status: 'active', source_events: [], agent_id: 'fixture', mode: 'code', supersedes: [], created: date, updated: date, ...patch };
}

/** Restrict every body and SQLite file to this test's own runtime. */
async function fixture(t: TestContext, rows = Array.from({ length: 81 }, (_, i) => note(i))) {
  const runtime = mkdtempSync(join(tmpRoot, 'memory-vector-'));
  t.after(async () => { await closeMemoryIndexMonitor(runtime); rmSync(runtime, { recursive: true, force: true }); });
  await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: rows });
  return runtime;
}

/** Encode a single semantic concept on a separate axis without a network or a language model. */
function encoder(id = 'offline', hit = answer) {
  const passages: string[] = [], pools: number[] = [];
  const adapter = createSemanticMemoryAdapter({
    id, dimensions: 2, minSimilarity: 0.9,
    async embed(texts, kind) {
      if (kind === 'passage') passages.push(...texts);
      return texts.map(text => kind === 'query' || text === hit ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
    },
  });
  const prepare = adapter.prepare!;
  adapter.prepare = async (needle, rows) => { pools.push(rows.length); await prepare(needle, rows); };
  return { retrieval: createMemoryRetrieval(adapter), passages, pools };
}

test('only built-in natural-language retrieval can exchange cached vectors, bound to model and content', async () => {
  const local = encoder(), other = encoder('replacement');
  const custom = createMemoryRetrieval({ async prepare() {}, rank: () => [] });
  assert.equal(typeof retrievalModule.memoryEncoder, 'function');
  assert.equal(retrievalModule.memoryEncoder(custom, query), undefined);
  assert.equal(retrievalModule.memoryEncoder(local.retrieval, 'TKT701'), undefined);
  const first = retrievalModule.memoryEncoder(local.retrieval, query)!;
  assert.notEqual(first.capability, retrievalModule.memoryEncoder(other.retrieval, query)!.capability);
  const row = note(0), source = { ...row, readText: () => row.text };
  const vectors = await first.encode(row);
  const fresh = encoder(), second = retrievalModule.memoryEncoder(fresh.retrieval, query)!;
  assert.equal(second.capability, first.capability);
  second.remember(row, vectors);
  assert.deepEqual(await second.encode(row), [Float32Array.of(1, 0)]);
  await fresh.retrieval.prepare(query, [source]);
  assert.deepEqual(fresh.passages, []);
  assert.deepEqual(await second.encode({ ...row, text: 'edited' }), [Float32Array.of(0, 1)]);
  assert.deepEqual(fresh.passages, ['edited']);
});

test('bucket probes read a fixed number of payloads even when every note collides', async () => {
  const { memoryVectorWriter, probeMemoryVectors, storeMemoryVectors } = await import('../../src/chat/memory-vector-index.ts');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON; CREATE TABLE files(key TEXT UNIQUE,stamp TEXT);');
    assert.equal(memoryVectorWriter(db, false), undefined);
    const change = memoryVectorWriter(db, true)!;
    const rows = Array.from({ length: 200 }, (_, i) => note(i));
    for (const row of rows) {
      db.prepare('INSERT INTO files(key,stamp) VALUES(?, ?)').run(JSON.stringify([row.scope, row.id]), 'one');
      change(row, row.text);
    }
    const vector = Float32Array.of(1, 0);
    storeMemoryVectors(db, 'first', rows.map(entry => ({ entry, stamp: 'one', vectors: [vector] })));
    const matches = probeMemoryVectors(db, 'first', vector);
    assert.ok(matches.size > 0 && matches.size <= 32);
    assert.equal(probeMemoryVectors(db, 'other', vector).size, 0);
    const key = matches.keys().next().value!;
    const row = rows.find(entry => JSON.stringify([entry.scope, entry.id]) === key)!;
    change(row, 'updated');
    assert.ok(!probeMemoryVectors(db, 'first', vector).has(key));
    storeMemoryVectors(db, 'first', [{ entry: row, stamp: 'stale', vectors: [vector] }]);
    assert.ok(!probeMemoryVectors(db, 'first', vector).has(key));
    db.exec('DELETE FROM files');
    assert.equal(probeMemoryVectors(db, 'first', vector).size, 0);
  } finally { db.close(); }
});

test('an old zero-overlap note survives a bounded cold build, a fresh adapter and synchronous rendering', async t => {
  const runtime = await fixture(t);
  const cold = encoder();
  const find = (probe: ReturnType<typeof encoder>) => searchMemoryAsync(runtime, [scope], query, 8, probe);
  assert.deepEqual((await find(cold)).map(row => row.id), ['note-0']);
  assert.ok(cold.passages.length <= 64, 'at most one migration batch plus the rerank pool');
  assert.ok(cold.pools.length === 1 && cold.pools[0]! <= 32);
  const next = encoder();
  assert.deepEqual((await find(next)).map(row => row.text), [answer]);
  assert.ok(!next.passages.includes(answer), 'a new adapter must reuse the old note on disk');
  assert.ok(!next.passages.some(text => cold.passages.includes(text)), 'no previously encoded body needs migration');
  const second = next.passages.length;
  // Finish the bounded backfill before measuring steady-state work.
  for (let i = 0; i < 3; i++) await find(next);
  const hot = encoder();
  const spy = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const reads = () => spy.mock.calls.filter(call => /[\\/]topic[\\/]/.test(String(call.arguments[0]))).length;
  assert.deepEqual((await find(hot)).map(row => row.id), ['note-0']);
  assert.equal(hot.passages.length, 0);
  assert.ok(hot.pools.length === 1 && hot.pools[0]! <= 32);
  const bodyReads = reads();
  assert.ok(bodyReads <= 64, 'at most 32 source reads and 32 post-inference checks');
  spy.mock.resetCalls();
  assert.deepEqual(searchMemory(runtime, [scope], query, 8, hot).map(row => row.id), ['note-0']);
  assert.ok(reads() <= 33);
  spy.mock.resetCalls();
  const rendered = renderScopedMemory(runtime, [scope], query, 1536, hot);
  assert.equal(rendered.ids[0], 'note-0');
  assert.ok(rendered.text.includes(answer));
  assert.ok(reads() <= 33);
  t.diagnostic(JSON.stringify({ cold: cold.passages.length, second, total: cold.passages.length + next.passages.length,
    hot: hot.passages.length, bodyReads, rerank: hot.pools, renderReads: reads() }));
});

test('scope, preference, exclusion, same-length edits and retirement are enforced on reused vectors', async t => {
  const foreign = 'project:dock';
  const rows = Array.from({ length: 70 }, (_, i) => note(i, { type: 'preference' }));
  const runtime = await fixture(t, [...rows, note(77, { text: 'private fact' }),
    note(0, { scope: foreign, text: 'foreign note' }), note(78, { status: 'archived', text: 'retired' })]);
  const first = encoder();
  const find = (probe: ReturnType<typeof encoder>, suppress = false) => searchMemoryAsync(runtime, [scope], query, 8,
    { ...probe, preferencesOnly: true, exclude: row => suppress && row.text === answer });
  assert.deepEqual(await find(first, true), []);
  assert.ok(first.passages.every(text => text.startsWith('苹果品种 ')));
  assert.deepEqual((await find(first)).map(row => row.id), ['note-0']);
  assert.deepEqual(await find(encoder(), true), []);
  assert.deepEqual(await searchMemoryAsync(runtime, [foreign], query, 8, first), []);
  const changed = encoder('changed', 'foreign note');
  assert.deepEqual(await find(changed), []);
  assert.ok(changed.passages.includes(answer));
  assert.deepEqual((await find(first)).map(row => row.text), [answer]);
  const path = readActiveMemoryEntry(runtime, scope, 'note-0', new Set([scope]))!.path;
  const before = fs.statSync(path);
  fs.writeFileSync(path, '苹果每天清晨发货');
  fs.utimesSync(path, before.atime, before.mtime);
  assert.equal(fs.statSync(path).size, before.size);
  assert.deepEqual(await find(encoder()), []);
  assert.deepEqual(searchMemory(runtime, [scope], query, 8, { ...first, preferencesOnly: true }), []);
  await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision, upserts: [
    { ...rows[0]!, text: answer }, { ...rows[1]!, status: 'archived' }] });
  assert.deepEqual((await find(encoder())).map(row => row.text), [answer]);
  await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision,
    upserts: [{ ...rows[0]!, status: 'archived' }] });
  assert.deepEqual(await find(first), []);
  assert.deepEqual(searchMemory(runtime, [scope], query, 8, first), []);
});

test('a revocation during vector preparation cannot publish or return the old generation', async t => {
  const runtime = await fixture(t);
  let revoked = false;
  const retrieval = createMemoryRetrieval(createSemanticMemoryAdapter({
    id: 'delayed', dimensions: 2, minSimilarity: 0.9,
    async embed(texts, kind) {
      if (kind === 'passage' && texts.includes(answer) && !revoked) {
        revoked = true;
        await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime).revision,
          upserts: [note(0, { status: 'archived' })] });
      }
      return texts.map(text => kind === 'query' || text === answer ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
    },
  }));
  assert.deepEqual(await searchMemoryAsync(runtime, [scope], query, 8, { retrieval }), []);
  assert.ok(revoked);
  assert.deepEqual(await searchMemoryAsync(runtime, [scope], query, 8, { retrieval }), []);
  assert.ok(!renderScopedMemory(runtime, [scope], query, 1536, { retrieval }).text.includes(answer));
});

test('literal preparation retains an old technical identifier and bounds the synchronous second read', async t => {
  const runtime = await fixture(t, Array.from({ length: 81 }, (_, i) =>
    note(i, { text: i ? 'path for owner.ts cache src ' + i : 'src/cache/owner.ts ' + 'history '.repeat(30) })));
  const local = encoder(), needle = 'path for src/cache/owner.ts';
  assert.deepEqual((await searchMemoryAsync(runtime, [scope], needle, 8, local)).map(row => row.id), ['note-0']);
  assert.equal(local.passages.length, 0);
  const spy = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(searchMemory(runtime, [scope], needle, 8, local).map(row => row.id), ['note-0']);
  const reads = spy.mock.calls.filter(call => /[\\/]topic[\\/]/.test(String(call.arguments[0]))).length;
  assert.ok(reads <= 33, 'literal synchronous lookup reopened ' + reads + ' bodies');
});

test('a failed encoder cannot reopen a scope revoked during the first query vector', async t => {
  const runtime = await fixture(t), scopes = [scope];
  const seen: string[] = [];
  const retrieval = createMemoryRetrieval(createSemanticMemoryAdapter({
    id: 'offline-revoked', dimensions: 2, minSimilarity: 0.9,
    async embed(texts, kind) {
      if (kind === 'query' && scopes.length) {
        scopes.length = 0;
        throw Error('encoder stopped');
      }
      if (kind === 'passage') seen.push(...texts);
      return texts.map(() => Float32Array.of(1, 0));
    },
  }));
  assert.deepEqual(await searchMemoryAsync(runtime, scopes, query, 8, { retrieval }), []);
  assert.deepEqual(seen, []);
});

test('revoking the grant in a recent passage stops subsequent encoding and preparation of cached bodies', async t => {
  const runtime = await fixture(t), scopes = [scope];
  let afterRevocation = 0, prepared = 0;
  const adapter = createSemanticMemoryAdapter({
    id: 'recent-revoked', dimensions: 2, minSimilarity: 0.9,
    async embed(texts, kind) {
      if (!scopes.length && kind === 'passage') afterRevocation += texts.length;
      if (texts.includes('苹果品种 80')) scopes.length = 0;
      return texts.map(text => kind === 'query' || text === answer ? Float32Array.of(1, 0) : Float32Array.of(0, 1));
    },
  });
  const prepare = adapter.prepare!;
  adapter.prepare = async (q, rows) => { prepared += rows.length; await prepare(q, rows); };
  const retrieval = createMemoryRetrieval(adapter);
  assert.deepEqual(await searchMemoryAsync(runtime, scopes, query, 8, { retrieval }), []);
  assert.equal(scopes.length, 0);
  assert.equal(afterRevocation, 0);
  assert.equal(prepared, 0);
});

test('a second link to the derived database cannot redirect semantic writes into another grant', async t => {
  const runtime = await fixture(t);
  searchMemory(runtime, [scope], query);
  const directory = join(runtime, 'chat', 'memory-index');
  const path = join(directory, fs.readdirSync(directory)[0]!);
  const other = join(runtime, 'alias.sqlite');
  fs.linkSync(path, other);
  const before = fs.readFileSync(other);
  await assert.rejects(searchMemoryAsync(runtime, [scope], query, 8, encoder()), /link/i);
  assert.deepEqual(fs.readFileSync(other), before);
});

test('an existing FTS-only database backfills past a full excluded batch and never encodes excluded text', async t => {
  const rows = Array.from({ length: 113 }, (_, i) => note(i, i < 32 ? { text: 'omitted ' + i } : i === 32 ? { text: answer } : {}));
  const runtime = await fixture(t, rows);
  const directory = join(runtime, 'chat', 'memory-index');
  const custom = createMemoryRetrieval({ async prepare() {}, rank: () => [] });
  await searchMemoryAsync(runtime, [scope], query, 8, { retrieval: custom });
  const [file] = fs.readdirSync(directory);
  const db = new DatabaseSync(join(directory, file!), { readOnly: true });
  try { assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_vectors'").get(), undefined); }
  finally { db.close(); }
  const probe = encoder();
  const search = () => searchMemoryAsync(runtime, [scope], query, 8,
    { ...probe, exclude: row => row.text.startsWith('omitted') });
  let hits = await search();
  assert.ok(probe.passages.length <= 64);
  if (!hits.length) hits = await search();
  assert.deepEqual(hits.map(row => row.id), ['note-32']);
  assert.ok(!probe.passages.some(text => text.startsWith('omitted')));
  assert.deepEqual(fs.readdirSync(directory), [file]);
});

test('stated constraints and current preferences survive a bounded synchronous prompt with many guides', async t => {
  const hardText = 'Never publish the private log.';
  const runtime = await fixture(t, Array.from({ length: 90 }, (_, i) =>
    note(i, { type: 'preference', text: i === 44 ? hardText : 'choice ' + i })));
  const local = encoder('rules', hardText);
  const options = { ...local, preferencesOnly: true };
  assert.deepEqual((await searchMemoryAsync(runtime, [scope], query, 8, options)).map(row => row.id), ['note-44']);
  assert.ok(local.passages.includes('choice 89'));
  const spy = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const rendered = renderScopedMemory(runtime, [scope], query, 1536, options);
  assert.ok(rendered.text.includes(hardText));
  const reads = spy.mock.calls.filter(call => /[\\/]topic[\\/]/.test(String(call.arguments[0]))).length;
  assert.ok(reads <= 64, 'guide rendering reopened ' + reads + ' bodies');
});

test('at most 32 authorized notes never install a vector table even with a built-in adapter', async t => {
  const runtime = await fixture(t, [...Array.from({ length: 32 }, (_, i) => note(i)),
    ...Array.from({ length: 36 }, (_, i) => note(i, { scope: 'project:other' }))]);
  const local = encoder();
  assert.deepEqual((await searchMemoryAsync(runtime, [scope], query, 8, local)).map(row => row.text), [answer]);
  const directory = join(runtime, 'chat', 'memory-index');
  const db = new DatabaseSync(join(directory, fs.readdirSync(directory)[0]!), { readOnly: true });
  try { assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_vectors'").get(), undefined); }
  finally { db.close(); }
});
