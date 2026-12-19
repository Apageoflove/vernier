// Local-only launch state. SQLite is the sole authority; recovery files never select a package.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { child, digestFile, directory, makeDirectory, readBytes, sha, stat, writeOnce } from './local-build-io.mjs';

const database = 'local-build-selector.sqlite';
const empty = { revision: 0, current: null, previous: null, pending: null };

/** SQLite sidecars are opened by SQLite itself; validate them before opening the database. */
function open(store, name) {
  directory(store);
  const file = child(store, name);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    if (stat(file + suffix)) digestFile(file + suffix);
  }
  const db = new DatabaseSync(file, { timeout: 0, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA; PRAGMA temp_store=MEMORY');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
        db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
      throw new Error('selector integrity or journal check failed');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** A separate SQLite handle holds an OS lock across builds, commits and the entire trial. */
export async function withLock(store, operation) {
  const lock = open(makeDirectory(store), 'local-build-lock.sqlite');
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return await operation();
  } finally {
    lock.close();
  }
}

/** Reject malformed state before using an identifier in a pathname. */
function validate(state) {
  const identity = item => item && /^[0-9a-f]{64}$/.test(item.buildId) && /^[0-9a-f]{32}$/.test(item.nonce);
  const launched = item => identity(item) && Number.isSafeInteger(item.pid) && item.pid > 0;
  if (!state || !Number.isSafeInteger(state.revision) || state.revision < 1 ||
      (state.pending !== null && !identity(state.pending)) ||
      (state.current !== null && !launched(state.current)) ||
      (state.previous !== null && (!launched(state.previous) || !state.current ||
        state.previous.buildId === state.current.buildId))) {
    throw new Error('invalid selector state');
  }
  return state;
}

/** Each complete revision has two independently flushed, numbered evidence files. */
function envelope(state) {
  return JSON.stringify({ state, checksum: sha(JSON.stringify(state)) });
}

/** Observe the highest revision even if only one of its two writes finished. */
function latest(store) {
  const dir = child(store, 'recovery');
  if (!stat(dir)) return null;
  directory(dir);
  let revision = 0;
  for (const file of fs.readdirSync(dir)) {
    const match = /^([1-9]\d*)\.[ab]\.json$/.exec(file);
    if (match) revision = Math.max(revision, Number(match[1]));
  }
  if (!revision) return null;
  try {
    const a = readBytes(child(dir, revision + '.a.json'), 16384).toString();
    const b = readBytes(child(dir, revision + '.b.json'), 16384).toString();
    const state = validate(JSON.parse(a).state);
    if (a !== b || a !== envelope(state) || state.revision !== revision) throw new Error('conflict');
    return state;
  } catch (cause) {
    throw new Error('recovery evidence incomplete or inconsistent at revision ' + revision, { cause });
  }
}

/** Never interpret an empty, malformed or partially restored database as a first launch. */
function readState(db) {
  const row = db.prepare('SELECT state FROM selection WHERE id=1').get();
  if (!row) throw new Error('missing selector row');
  return validate(JSON.parse(row.state));
}

/** Read the selector and compare both copies. No implicit recovery or fallback. */
export function status(store) {
  if (!stat(store)) return { ...empty };
  directory(store);
  const evidence = latest(store);
  if (!stat(child(store, database))) {
    if (evidence || ['-journal', '-wal', '-shm'].some(suffix => stat(child(store, database + suffix)))) {
      throw new Error('missing selector database; explicit repair required');
    }
    return { ...empty };
  }
  const db = open(store, database);
  try {
    const state = readState(db);
    if (JSON.stringify(state) !== JSON.stringify(evidence)) throw new Error('selector conflicts with recovery records');
    return state;
  } finally {
    db.close();
  }
}

/** Commit a compare-and-swap and then verify an independent re-open. */
function commit(store, expected, state, restoring) {
  const file = child(store, database);
  const exists = !!stat(file);
  if (restoring && exists) throw new Error('selector database exists; isolate damaged files before repair');
  if (!restoring && exists !== (expected.revision !== 0)) throw new Error('stale selector revision');
  if (!exists && ['-journal', '-wal', '-shm'].some(suffix => stat(file + suffix))) {
    throw new Error('orphan selector journal; isolate before repair');
  }
  const db = open(store, database);
  try {
    db.exec('BEGIN IMMEDIATE');
    if (exists) {
      if (JSON.stringify(readState(db)) !== JSON.stringify(expected)) throw new Error('stale selector revision');
    } else {
      db.exec('CREATE TABLE selection (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL) STRICT');
    }
    const result = db.prepare('INSERT OR REPLACE INTO selection(id, state) VALUES(1, ?)').run(JSON.stringify(state));
    if (result.changes !== 1) throw new Error('selector write failed');
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  if (!restoring) {
    for (const suffix of ['a', 'b']) {
      writeOnce(child(store, 'recovery/' + state.revision + '.' + suffix + '.json'), envelope(state));
    }
  }
  const persisted = status(store);
  if (JSON.stringify(state) !== JSON.stringify(persisted)) throw new Error('selector read-back mismatch');
  return persisted;
}

/** Caller holds the launch lock; recovery conflicts block even a new staging operation. */
export function save(store, expected, proposed) {
  if (JSON.stringify(status(store)) !== JSON.stringify(expected)) throw new Error('stale selector revision');
  const state = validate({ ...proposed, revision: expected.revision + 1 });
  return commit(store, expected, state, false);
}

/** Explicitly reconstruct the database only, without clearing pending, choosing or launching anything. */
export function repair(store) {
  directory(store);
  const recovered = latest(store);
  if (!recovered) throw new Error('no matching recovery records');
  return commit(store, null, recovered, true);
}
