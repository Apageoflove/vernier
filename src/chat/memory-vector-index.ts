/** Bounded semantic candidate lookup in the current grant's existing SQLite FTS database. */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { kernelFor } from './native-kernel.ts';
import type { MemoryEntry, ActiveMemoryTopic } from './memory-files.ts';
import { statedConstraint, type MemoryEncoder } from './memory-retrieval.ts';

type Meta = Omit<MemoryEntry,'text'>;
type Encoded = { entry: MemoryEntry; stamp: string; vectors: readonly Float32Array[] };
const bands = [0, 1, 2, 3] as const;

/** Preserve scope and identifier boundaries even when two scopes use the same local ID. */
function address(row: Meta) { return JSON.stringify([row.scope, row.id]); }

/** Include the entire untrimmed body so edits past the encoder window still invalidate the entry. */
function fingerprint(text: string) { return createHash('sha256').update(text).digest('hex'); }

/** A signed dominant coordinate and three independent six-bit random-hyperplane hashes. */
function buckets(vector: Float32Array) {
  const native=kernelFor('index');
  if (native) return native.memoryBuckets(vector);
  let dominant = 0;
  for (let i = 1; i < vector.length; i++) if (Math.abs(vector[i]!) > Math.abs(vector[dominant]!)) dominant = i;
  const result = [dominant * 2 + Number(vector[dominant]! < 0)];
  // Fixed planes give the same buckets after an adapter or process restart.
  let seed = 0x9e3779b9;
  for (let band = 1; band < bands.length; band++) {
    let bits = 0;
    for (let bit = 0; bit < 6; bit++) {
      let sum = 0;
      for (const value of vector) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        sum += seed < 0 ? value : -value;
      }
      bits = bits * 2 + Number(sum > 0);
    }
    result.push(bits);
  }
  return result;
}

/** Install lazily inside FTS reconciliation. Unchanged content may move to a new ledger generation. */
export function memoryVectorWriter(db: DatabaseSync, enable: boolean) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_vectors'").get()) {
    if (!enable) return;
    db.exec(`ALTER TABLE files ADD COLUMN fingerprint TEXT;
      ALTER TABLE files ADD COLUMN hard INTEGER;
      ALTER TABLE files ADD COLUMN capability TEXT;
      CREATE TABLE memory_vector_progress(slot INTEGER PRIMARY KEY, last_key TEXT NOT NULL REFERENCES files(key) ON DELETE CASCADE);
      CREATE TABLE memory_vectors(key TEXT PRIMARY KEY REFERENCES files(key) ON DELETE CASCADE,
        capability TEXT NOT NULL, b0 INTEGER, b1 INTEGER, b2 INTEGER, b3 INTEGER, payload BLOB NOT NULL);`);
    for (const band of bands) db.exec(`CREATE INDEX memory_band${band} ON memory_vectors(capability,b${band},key)`);
  }
  const invalidate = db.prepare('DELETE FROM memory_vectors WHERE key=? AND EXISTS (SELECT 1 FROM files WHERE key=? AND fingerprint IS NOT ?)');
  const update = db.prepare(`UPDATE files SET hard=?,fingerprint=?,
    capability=CASE WHEN fingerprint=? THEN capability END WHERE key=?`);
  /** Reuse the body already opened for FTS, never fetching a second copy for metadata. */
  return (row: Meta, text: string) => {
    const key = address(row), hash = fingerprint(text);
    invalidate.run(key, key, hash);
    update.run(Number(statedConstraint(row.source_kind, row.type, text)), hash, hash, key);
  };
}

/** Publish under a short writer lock. A later FTS reconciliation wins over a delayed encoder. */
export function storeMemoryVectors(db: DatabaseSync, capability: string, batch: Encoded[], resumeAfter?: string) {
  if (!batch.length && !resumeAfter) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const claim = db.prepare(`UPDATE files SET capability=?,fingerprint=?,hard=?
      WHERE key=? AND stamp=? AND (fingerprint IS NULL OR fingerprint=?)`);
    const save = db.prepare('INSERT OR REPLACE INTO memory_vectors(key,capability,b0,b1,b2,b3,payload) VALUES(?,?,?,?,?,?,?)');
    for (const { entry, stamp, vectors } of batch) {
      const key = address(entry), hash = fingerprint(entry.text);
      const hard = Number(statedConstraint(entry.source_kind, entry.type, entry.text));
      if (!claim.run(capability, hash, hard, key, stamp, hash).changes) continue;
      const data = Buffer.concat(vectors.map(v => Buffer.from(v.buffer, v.byteOffset, v.byteLength)));
      save.run(key, capability, ...buckets(vectors[0]!), data);
    }
    if (resumeAfter) db.prepare('INSERT OR REPLACE INTO memory_vector_progress SELECT 1,key FROM files WHERE key=?').run(resumeAfter);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** A corrupt or mismatched cache entry cannot be passed into the final ranker. */
function unpack(data: unknown, dimensions: number) {
  const bytes = dimensions * Float32Array.BYTES_PER_ELEMENT;
  if (!(data instanceof Uint8Array) || bytes <= 0 || (data.length !== bytes && data.length !== 2 * bytes)) return;
  const values = new Float32Array(Uint8Array.from(data).buffer);
  if (!values.every(Number.isFinite)) return;
  return values.length === dimensions ? [values] : [values.subarray(0, dimensions), values.subarray(dimensions)];
}

/** Four indexed range seeks, each capped before materializing payloads, even for identical vectors. */
export function probeMemoryVectors(db: DatabaseSync, capability: string, query: Float32Array) {
  const result = new Map<string, Float32Array[]>();
  const keys = buckets(query);
  for (const band of bands) {
    const rows = db.prepare(`SELECT key,payload FROM memory_vectors INDEXED BY memory_band${band}
      WHERE capability=? AND b${band}=? ORDER BY key LIMIT 8`).all(capability, keys[band]!);
    for (const row of rows) {
      const vectors = unpack(row.payload, query.length);
      if (vectors) result.set(String(row.key), vectors);
    }
  }
  return result;
}

/** Coarse cosine ordering only proposes candidates. The established calibrated ranker decides admission. */
function similarity(query: Float32Array, vectors: readonly Float32Array[]) {
  const native=kernelFor('index');
  if (native) return native.memorySimilarity(query,vectors);
  return Math.max(...vectors.map(vector => vector.reduce((sum, value, i) => sum + query[i]! * value, 0)));
}

/** Reuse the FTS file metadata, never scanning the vector payload table or holding a writer over inference. */
export async function vectorShortlist(open: () => DatabaseSync, encoder: MemoryEncoder, needle: string,
  recent: ActiveMemoryTopic[], lexical: ActiveMemoryTopic[], read: (topic: ActiveMemoryTopic) => MemoryEntry | undefined) {
  const query = await encoder.query(needle);
  const db = open();
  const metadata = new Map<string, { stamp: string; hash?: string; hard: boolean; ready: boolean }>();
  let probes: Map<string, Float32Array[]>;
  let cursor: unknown;
  try {
    cursor = db.prepare('SELECT last_key FROM memory_vector_progress WHERE slot=1').get()?.last_key;
    for (const row of db.prepare('SELECT key,stamp,fingerprint,hard,capability FROM files').iterate()) {
      metadata.set(String(row.key), { stamp: String(row.stamp), hash: row.fingerprint as string | undefined,
        hard: row.hard === 1, ready: row.capability === encoder.capability });
    }
    probes = probeMemoryVectors(db, encoder.capability, query);
  } finally { db.close(); }

  const current = recent.filter(topic => metadata.get(address(topic.meta))?.stamp === topic.stamp);
  const pool = new Map<ActiveMemoryTopic, MemoryEntry>();
  const staged = new Map<ActiveMemoryTopic, Encoded>();
  // Start at the oldest end, which has no representation in the recent pool. A legacy FTS
  // database has null fingerprints until each bounded batch is confirmed from its source.
  const missing = current.filter(topic => !metadata.get(address(topic.meta))!.ready).reverse();
  const start = cursor ? missing.findIndex(topic => address(topic.meta) === cursor) + 1 : 0;
  const pending = missing.slice(start, start + 32);
  if (pending.length < 32 && start) pending.push(...missing.slice(0, Math.min(start, 32 - pending.length)));
  for (const topic of pending) {
    const entry = read(topic);
    if (!entry) continue;
    const vectors = await encoder.encode(entry);
    staged.set(topic, { entry, stamp: topic.stamp, vectors });
  }
  // A caller can exclude an entire batch. Remember only a rotation point, never an ACL verdict.
  const resumeAfter = !staged.size && missing.length > 32 ? address(pending.at(-1)!.meta) : undefined;

  const semantic = current.flatMap(topic => {
    const vectors = staged.get(topic)?.vectors ?? probes.get(address(topic.meta));
    return vectors ? [{ topic, score: similarity(query, vectors) }] : [];
  }).sort((a, b) => b.score - a.score).map(item => item.topic);
  const hard = current.filter(topic => metadata.get(address(topic.meta))!.hard);
  // Reserve space for each signal; deduplication gives spare slots back to the other signals.
  const order = new Set([...hard.slice(0, 4), ...lexical.slice(0, 8), ...semantic.slice(0, 16),
    ...current.slice(0, 4), ...lexical, ...semantic, ...current]);
  const selected = [...order].slice(0, 32);
  // Resolve each missing source immediately before encoding. A grant can change on any await.
  for (const topic of selected) {
    const state = metadata.get(address(topic.meta));
    if (state?.stamp !== topic.stamp || state.ready || staged.has(topic)) continue;
    const entry = read(topic);
    if (entry) staged.set(topic, { entry, stamp: topic.stamp, vectors: await encoder.encode(entry) });
  }
  if (staged.size || resumeAfter) {
    const batch = [...staged].flatMap(([topic, row]) => read(topic)?.text === row.entry.text ? [row] : []);
    const writer = open();
    try { storeMemoryVectors(writer, encoder.capability, batch, resumeAfter); } finally { writer.close(); }
  }
  // Assemble only after asynchronous work is over, so a revoked note never enters prepare().
  const source = open();
  try {
    const fetch = source.prepare('SELECT payload FROM memory_vectors WHERE key=? AND capability=?');
    for (const topic of selected) {
      const key = address(topic.meta), state = metadata.get(key);
      if (state?.stamp !== topic.stamp) continue;
      const entry = read(topic);
      if (!entry || (state.hash && state.hash !== fingerprint(entry.text))) continue;
      pool.set(topic, entry);
      if (!state.ready) continue;
      const cached = probes.get(key) ?? unpack(fetch.get(key, encoder.capability)?.payload, encoder.dimensions);
      if (cached) encoder.remember(entry, cached);
    }
  } finally { source.close(); }

  return [...pool.values()];
}
