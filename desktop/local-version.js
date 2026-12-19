'use strict';

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const { electronPaths } = require('./data-root');

const SELECTOR_FILE = 'local-release-selector.sqlite';
const RECEIPT_FILE = 'receipt.json';
const MAX_RECEIPT_BYTES = 8192;
const RELEASE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ARTIFACT_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

const LAUNCH_FORMAT = {
  win32: { extension: '.exe', magic: '4d5a', offset: 0 },
  linux: { extension: '.appimage', magic: '414902', offset: 8 },
};
const UPDATE_OFFER_FILE = 'desktop-update.json';
const RELEASE_ROOT = 'HARNESS_LOCAL_RELEASE_ROOT';
const RELEASE_BASE = 'HARNESS_LOCAL_RELEASE_BASE';
const RELEASE_HANDOFF = 'HARNESS_LOCAL_RELEASE_HANDOFF';
const LEGACY_HANDOFF_MS = 15_000;
// Windows portable installers extract the entire app before Electron can take the lock; until the candidate's
// first heartbeat this is the reservation's fallback cap.
const ACKNOWLEDGED_HANDOFF_MS = process.platform === 'win32' ? 10 * 60_000 : 60_000;
/* The Electron main process can still acknowledge shortly after a wrapper exits. */
const EXITED_ACKNOWLEDGEMENT_GRACE_MS = 15_000;
/* A live candidate renews its reservation every HEARTBEAT_INTERVAL_MS; the reservation then expires
   HEARTBEAT_VALIDITY_MS after the last heartbeat, so a crashed candidate blocks ordinary starts for
   seconds instead of the whole extraction window. */
const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_VALIDITY_MS = 30_000;

function validReleaseId(value) {
  return typeof value === 'string' && RELEASE_ID.test(value) && !WINDOWS_DEVICE.test(value);
}

function validDigest(value) {
  return typeof value === 'string' && SHA256.test(value);
}

function canonicalDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(directory))) {
    throw new Error('An absolute local directory is required');
  }
  const resolved = path.resolve(directory);
  const real = fs.realpathSync.native(resolved);
  const equal = process.platform === 'win32' ? resolved.toLowerCase() === real.toLowerCase() : resolved === real;
  if (!equal || !fs.lstatSync(resolved).isDirectory()) throw new Error(`Expected a directory without links: ${resolved}`);
  return resolved;
}

function regularFile(file, optional = false) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: !optional });
  if (!info && optional) return null;
  if (!info.isFile() || info.nlink !== 1n) throw new Error(`Expected an unlinked regular file: ${file}`);
  return info;
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function hashFile(file, captureLimit) {
  const before = regularFile(file);
  if (captureLimit && before.size > BigInt(captureLimit)) throw new Error('Receipt is too large');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(before, opened)) throw new Error(`File changed before verification: ${file}`);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(captureLimit || 256 * 1024);
    const header = Buffer.alloc(11);
    let headerLength = 0;
    let remaining = before.size;
    let captured = 0;
    while (remaining > 0n) {
      const offset = captureLimit ? captured : 0;
      const capacity = buffer.length - offset;
      const length = remaining < BigInt(capacity) ? Number(remaining) : capacity;
      const count = fs.readSync(fd, buffer, offset, length, null);
      if (count === 0) throw new Error(`File ended during verification: ${file}`);
      if (headerLength < header.length) headerLength += buffer.copy(header, headerLength, offset, offset + count);
      hash.update(buffer.subarray(offset, offset + count));
      remaining -= BigInt(count);
      if (captureLimit) captured += count;
    }
    if (!sameFile(before, fs.fstatSync(fd, { bigint: true })) || !sameFile(before, regularFile(file))) {
      throw new Error(`File changed during verification: ${file}`);
    }
    return {
      sha256: hash.digest('hex'), bytes: captureLimit ? buffer.subarray(0, captured) : null,
      header: header.subarray(0, headerLength), info: before,
    };
  } finally {
    fs.closeSync(fd);
  }
}

// Obtain the receipt digest from a trusted offline source independent of the staged files.
// Stage packages at <root>/releases/<release-id>/{receipt.json,<artifact>} and leave them immutable.
function verifyRelease(releases, releaseId, receiptSha256, forLaunch = false) {
  if (!validReleaseId(releaseId) || !validDigest(receiptSha256)) throw new Error('Invalid release ID or receipt SHA-256');
  const directory = canonicalDirectory(path.join(releases, releaseId));
  const receiptFile = path.join(directory, RECEIPT_FILE);
  const receipt = hashFile(receiptFile, MAX_RECEIPT_BYTES);
  if (receipt.sha256 !== receiptSha256) throw new Error(`Stale receipt or receipt SHA-256 mismatch for ${releaseId}`);

  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(receipt.bytes));
  if (!data || data.schemaVersion !== 1 || data.releaseId !== releaseId ||
      data.platform !== process.platform || data.arch !== process.arch || !validDigest(data.sha256) ||
      typeof data.artifact !== 'string' || !ARTIFACT_NAME.test(data.artifact) || data.artifact.endsWith('.') ||
      WINDOWS_DEVICE.test(data.artifact) || data.artifact.toLowerCase() === RECEIPT_FILE) {
    throw new Error(`Invalid or incompatible receipt for ${releaseId}`);
  }

  const artifact = path.join(directory, data.artifact);
  const verified = hashFile(artifact);
  if (verified.sha256 !== data.sha256) throw new Error(`Artifact SHA-256 mismatch for ${releaseId}`);
  if (hashFile(receiptFile, MAX_RECEIPT_BYTES).sha256 !== receiptSha256) throw new Error(`Stale receipt for ${releaseId}`);
  const pin = { releaseId, receiptSha256, artifact: data.artifact, artifactSha256: data.sha256 };
  if (!forLaunch) return pin;
  const format = LAUNCH_FORMAT[process.platform];
  const isLinuxAppImage = verified.header.subarray(0, 4).toString('hex') === '7f454c46' && (verified.info.mode & 0o111n);
  if (data.launch !== 'portable-executable' || !format || path.extname(artifact).toLowerCase() !== format.extension ||
      !verified.header.subarray(format.offset).toString('hex').startsWith(format.magic) || (process.platform === 'linux' && !isLinuxAppImage)) {
    throw new Error(`Release is not a runnable portable desktop artifact: ${releaseId}`);
  }
  if (data.startupAcknowledgement !== undefined && data.startupAcknowledgement !== 1) {
    throw new Error(`Unsupported startup acknowledgement for ${releaseId}`);
  }
  return { pin, executable: artifact, info: verified.info, needsAcknowledgement: data.startupAcknowledgement === 1 };
}

function emptyState() {
  return { revision: 0, current: null, previous: null };
}

function readState(db) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'selection'").get();
  if (!table) return emptyState();
  const row = db.prepare('SELECT state FROM selection WHERE id = 1').get();
  const state = row && JSON.parse(row.state);
  const validPin = (pin) => pin && validReleaseId(pin.releaseId) && validDigest(pin.receiptSha256) && validDigest(pin.artifactSha256);
  if (!state || !Number.isSafeInteger(state.revision) || state.revision < 1 || (state.current !== null && !validPin(state.current)) ||
      (state.previous !== null && (!state.current || !validPin(state.previous) || state.previous.releaseId === state.current.releaseId))) {
    throw new Error('Invalid local selector state');
  }
  return state;
}

function localVersion(root, action, { expectedRevision, releaseId, receiptSha256 } = {}) {
  if (!['status', 'switch', 'rollback', 'recover'].includes(action)) throw new Error('Unknown local version action');
  if (action !== 'status' && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
    throw new Error('A nonnegative expected revision is required');
  }
  const directory = canonicalDirectory(root);
  const releases = canonicalDirectory(path.join(directory, 'releases'));
  const file = path.join(directory, SELECTOR_FILE);
  const exists = regularFile(file, true);
  for (const suffix of ['-journal', '-wal', '-shm']) regularFile(file + suffix, true);
  if (!exists && action === 'status') return emptyState();

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    if (action === 'status') return readState(db);
    // Use the local SQLite rollback journal for crash recovery and serialize revision checks with commits.
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw new Error('Unexpected selector journal mode');
    db.exec('PRAGMA synchronous = EXTRA; BEGIN IMMEDIATE');
    const state = readState(db);
    if (state.revision !== expectedRevision) throw new Error(`Stale selector revision (current: ${state.revision})`);

    if (action === 'recover') {
      if (state.revision === Number.MAX_SAFE_INTEGER || !state.current) throw new Error('Cannot recover local selector');
      const recovered = { revision: state.revision + 1, current: state.previous, previous: null };
      db.prepare('UPDATE selection SET state = ? WHERE id = 1').run(JSON.stringify(recovered));
      db.exec('COMMIT');
      return recovered;
    }
    if (action === 'rollback') {
      if (!state.previous) throw new Error('No previous local release');
      ({ releaseId, receiptSha256 } = state.previous);
    }
    const existing = [state.current, state.previous].find((pin) => pin?.releaseId === releaseId);
    if (existing && existing.receiptSha256 !== receiptSha256) throw new Error(`Conflicting receipt pin for ${releaseId}`);
    const target = verifyRelease(releases, releaseId, receiptSha256);
    if (releaseId === state.current?.releaseId) return state;
    if (state.revision === Number.MAX_SAFE_INTEGER) throw new Error('Selector revision exhausted');

    const next = { revision: state.revision + 1, current: target, previous: state.current };
    db.exec('CREATE TABLE IF NOT EXISTS selection (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO selection VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET state = excluded.state').run(JSON.stringify(next));
    db.exec('COMMIT');
    return next;
  } finally {
    // Closing rolls back any uncommitted transaction and releases its lock.
    db.close();
  }
}

/** The local release producer writes this fixed-path offer using an independently trusted receipt digest. */
function desktopUpdateOffer(root) {
  const directory = canonicalDirectory(root);
  const file = path.join(directory, UPDATE_OFFER_FILE);
  if (!regularFile(file, true)) return null;
  const offer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(hashFile(file, MAX_RECEIPT_BYTES).bytes));
  if (!offer || offer.schemaVersion !== 1 || !validReleaseId(offer.releaseId) || !validDigest(offer.receiptSha256)) {
    throw new Error('本地更新清单无效');
  }
  const state = localVersion(directory, 'status');
  if (state.current?.releaseId === offer.releaseId) return null;
  return { releaseId: offer.releaseId, receiptSha256: offer.receiptSha256, expectedRevision: state.revision };
}

function selectDesktopUpdate(root, offer) {
  const releases = canonicalDirectory(path.join(canonicalDirectory(root), 'releases'));
  const candidate = verifyRelease(releases, offer.releaseId, offer.receiptSha256, true);
  if (!candidate.needsAcknowledgement) throw new Error('候选版本不支持启动交接');
  return localVersion(root, 'switch', offer);
}

function selectedDesktopRelease(root) {
  if (!regularFile(path.join(root, SELECTOR_FILE), true)) return null;
  return localVersion(root, 'status').current;
}

function inheritedLocalReleaseLocation(env = process.env) {
  if (env[RELEASE_ROOT] === undefined && env[RELEASE_BASE] === undefined) return null;
  return { dataRoot: canonicalDirectory(env[RELEASE_ROOT]), base: canonicalDirectory(env[RELEASE_BASE]), source: 'local-release' };
}

function withHandoff(root, action) {
  const file = path.join(electronPaths(root).userData, 'local-release-start.sqlite');
  for (const suffix of ['', '-journal', '-wal', '-shm']) regularFile(file + suffix, true);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE IF NOT EXISTS handoff (
      token TEXT PRIMARY KEY, expires INTEGER NOT NULL, pid INTEGER
    ) STRICT`);
    const result = action(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

function takeDesktopHandoffToken(env = process.env) {
  const token = env[RELEASE_HANDOFF];
  delete env[RELEASE_HANDOFF];
  return token;
}

/**
 * Renew a pending reservation. The update is a fixed-size row overwrite, never an append, and a no-op for
 * legacy reservations, unknown tokens, and reservations that already recorded their acknowledgement pid.
 */
function beatDesktopHandoff(root, token, now = Date.now()) {
  if (!root || typeof token !== 'string' || token.startsWith('legacy-')) return false;
  try {
    return withHandoff(root, (db) =>
      db.prepare('UPDATE handoff SET expires = ? WHERE token = ? AND pid IS NULL').run(now + HEARTBEAT_VALIDITY_MS, token).changes > 0);
  } catch { return false; }
}

/** Candidate-side heartbeat: first beat immediately, then on the interval until the returned stop function runs. */
function startDesktopHandoffHeartbeat(root, token, { intervalMs = HEARTBEAT_INTERVAL_MS, now = Date.now, timers = globalThis } = {}) {
  if (!root || typeof token !== 'string' || token.startsWith('legacy-')) return () => {};
  beatDesktopHandoff(root, token, now());
  const timer = timers.setInterval(() => beatDesktopHandoff(root, token, now()), intervalMs);
  timer.unref?.();
  return () => timers.clearInterval(timer);
}

// Serialize the check and Electron lock request against publication of a reservation.
function requestDesktopLock(root, token, requestLock) {
  if (!root) return requestLock();
  return withHandoff(root, (db) => {
    const pending = db.prepare('SELECT token FROM handoff WHERE expires > ? AND pid IS NULL').get(Date.now());
    if (token === undefined || (token.startsWith('legacy-') && pending?.token !== token)) return pending ? null : requestLock();
    if (pending?.token !== token) throw new Error('Local release startup reservation is missing or expired');
    if (!requestLock()) throw new Error('Selected desktop could not acquire the single-instance lock');
    db.prepare('UPDATE handoff SET pid = ? WHERE token = ?').run(process.pid, token);
    return true;
  });
}

async function launchLocalVersion(root, base, beforeSpawn) {
  const dataRoot = canonicalDirectory(root);
  const dataBase = canonicalDirectory(base);
  const { current } = localVersion(dataRoot, 'status');
  if (!current) throw new Error('No selected local release');
  const releases = canonicalDirectory(path.join(dataRoot, 'releases'));
  const { pin, executable, info, needsAcknowledgement } = verifyRelease(releases, current.releaseId, current.receiptSha256, true);
  if (pin.artifact !== current.artifact || pin.artifactSha256 !== current.artifactSha256) {
    throw new Error(`Selected artifact identity mismatch for ${pin.releaseId}`);
  }

  const temp = canonicalDirectory(electronPaths(dataRoot).temp);
  const env = { ...process.env };
  const replaced = new Set([RELEASE_ROOT, RELEASE_BASE, RELEASE_HANDOFF, 'TEMP', 'TMP', 'TMPDIR', 'ELECTRON_RUN_AS_NODE',
    'ELECTRON_NO_ASAR', 'NODE_OPTIONS', 'HARNESS_DESKTOP_BACKEND', 'APPIMAGE', 'APPDIR', 'ARGV0', 'OWD',
    'LD_LIBRARY_PATH', 'LD_PRELOAD', 'PORTABLE_EXECUTABLE_FILE', 'PORTABLE_EXECUTABLE_DIR', 'PORTABLE_EXECUTABLE_APP_FILENAME']);
  for (const name of Object.keys(env)) {
    if (replaced.has(name.toUpperCase())) delete env[name];
  }
  Object.assign(env, { [RELEASE_ROOT]: dataRoot, [RELEASE_BASE]: dataBase, TEMP: temp, TMP: temp, TMPDIR: temp });

  // The release store must remain immutable through process creation. Recheck the path immediately before spawn.
  const cwd = canonicalDirectory(path.dirname(executable));
  const entries = fs.readdirSync(cwd);
  if (entries.length !== 2 || !entries.includes(RECEIPT_FILE) || !entries.includes(pin.artifact)) {
    throw new Error(`Unexpected files in the portable release directory: ${pin.releaseId}`);
  }
  const token = needsAcknowledgement ? randomUUID() : `legacy-${randomUUID()}`;
  const expires = withHandoff(dataRoot, (db) => {
    const now = Date.now();
    db.prepare('DELETE FROM handoff WHERE expires <= ?').run(now - ACKNOWLEDGED_HANDOFF_MS);
    if (db.prepare('SELECT 1 FROM handoff WHERE expires > ? AND pid IS NULL').get(now)) {
      throw new Error('Another local release startup is in progress');
    }
    const deadline = now + (needsAcknowledgement ? ACKNOWLEDGED_HANDOFF_MS : LEGACY_HANDOFF_MS);
    db.prepare('INSERT INTO handoff VALUES (?, ?, NULL)').run(token, deadline);
    return deadline;
  });
  env[RELEASE_HANDOFF] = token;
  let child;
  try {
    if (!sameFile(info, regularFile(executable))) throw new Error(`Artifact changed before launch: ${pin.releaseId}`);
    beforeSpawn?.();
    child = spawn(executable, [], { cwd, env, shell: false, detached: true, stdio: 'ignore' });
    await once(child, 'spawn');
  } catch (error) {
    withHandoff(dataRoot, (db) => db.prepare('DELETE FROM handoff WHERE token = ?').run(token));
    throw error;
  }
  let exitedAt = null;
  child.once('exit', () => { exitedAt = Date.now(); });
  child.unref();
  const release = { ...pin, pid: child.pid };
  if (!needsAcknowledgement) return release;

  // Portable wrapper PID and Electron main-process PID can differ.
  while (true) {
    const acknowledgement = withHandoff(dataRoot, (db) => db.prepare('SELECT pid, expires FROM handoff WHERE token = ?').get(token));
    if (acknowledgement?.pid) return { ...release, acknowledgedPid: acknowledgement.pid };
    // A crashed candidate must not hold the reservation for the whole Windows extraction window.
    if (exitedAt !== null && Date.now() - exitedAt >= EXITED_ACKNOWLEDGEMENT_GRACE_MS) {
      withHandoff(dataRoot, (db) => db.prepare('DELETE FROM handoff WHERE token = ? AND pid IS NULL').run(token));
      throw new Error(`Selected desktop exited before acknowledging startup: ${pin.releaseId}`);
    }
    // The reservation lives until the row's current expiry: the fallback cap before the first heartbeat,
    // the last heartbeat plus its validity window afterwards.
    if (Date.now() >= (acknowledgement ? acknowledgement.expires : expires)) throw new Error(`Selected desktop did not acknowledge startup: ${pin.releaseId}`);
    await delay(100);
  }
}

if (require.main === module) {
  try {
    const [root, action, revision, releaseId, receiptSha256] = process.argv.slice(2);
    const argCount = { status: 2, switch: 5, rollback: 3 }[action];
    if (process.argv.length !== argCount + 2 || (action !== 'status' && !/^(0|[1-9][0-9]*)$/.test(revision))) {
      throw new Error('Usage: node local-version.js <absolute root> status | switch <revision> <release-id> <receipt-sha256> | rollback <revision>');
    }
    console.log(JSON.stringify(localVersion(root, action, { expectedRevision: Number(revision), releaseId, receiptSha256 })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { desktopUpdateOffer, selectDesktopUpdate, selectedDesktopRelease, localVersion, launchLocalVersion, inheritedLocalReleaseLocation, takeDesktopHandoffToken, requestDesktopLock, beatDesktopHandoff, startDesktopHandoffHeartbeat, HEARTBEAT_INTERVAL_MS, HEARTBEAT_VALIDITY_MS };
