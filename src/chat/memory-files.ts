import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface MemoryEntry {
  id: string;
  type: string;
  scope: string;
  source_kind: string;
  source_events: string[];
  agent_id: string;
  mode: string;
  status: string;
  supersedes: string[];
  verify_by?: string;
  created: string;
  updated: string;
  text: string;
}

type Snapshot = { revision: string; entries: MemoryEntry[] };
export type ScopeFilter = (scope: string) => boolean;
type Commit = { expectedRevision: string; upserts: MemoryEntry[]; idempotencyKey?: string; beforePublish?: () => void };
type Manifest = { parent: string; scopes: [string, string][]; key?: string; digest: string };

const empty = '0000000000000000';
const revisionPattern = /^\d{16}$/;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const rootOf = (runtime: string) => join(runtime, 'chat', 'memory', 'ledger');
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

function head(root: string): string {
  try { return readdirSync(root).filter(name => revisionPattern.test(name)).sort().at(-1) ?? empty; }
  catch (error) { if (errorCode(error) === 'ENOENT') return empty; throw error; }
}

function ledger(root: string, revision: string): Manifest {
  if (!revisionPattern.test(revision)) throw new Error('Invalid memory revision');
  if (revision === empty) return { parent: empty, scopes: [], digest: '' };
  return JSON.parse(readFileSync(join(root, revision, 'commit.json'), 'utf8'));
}

// JSON preserves lone surrogates that would otherwise collapse under UTF-8 encoding.
function scopePath(dir: string, scope: string): string { return join(dir, hash(JSON.stringify(scope))); }

type EntryMeta = Omit<MemoryEntry, 'text'>;

function scopeDirectory(root: string, scope: string, location: string): string {
  if (!revisionPattern.test(location)) throw new Error('Invalid memory scope location');
  return scopePath(join(root, location), scope);
}

function legacyEntries(dir: string, scope: string, file: string): MemoryEntry[] {
  return readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean).map(line => {
    const entry: MemoryEntry = JSON.parse(line);
    if (entry.scope !== scope) throw new Error('Invalid memory scope reference');
    // Retain forbidden historical evidence in the archive during lazy migration.
    if (scope === 'global') {
      if (entry.source_kind === 'inferred') return { ...entry, status: 'archived' };
    }
    return entry;
  });
}

function metadata(dir: string, scope: string): EntryMeta[] {
  const rows: EntryMeta[] = JSON.parse(readFileSync(join(dir, 'entries.json'), 'utf8'));
  if (rows.some(row => row.scope !== scope)) throw new Error('Invalid memory scope reference');
  return rows;
}

function bodyFolder(row: EntryMeta): string {
  if (row.status === 'proposed') return 'proposed';
  return row.status === 'active' ? 'topic' : 'archive';
}

function bodyName(row: EntryMeta): string {
  const folder = bodyFolder(row);
  return `${folder}/${hash(JSON.stringify(row.id))}.md`;
}

function openBody(dir: string, row: EntryMeta) {
  const path = join(dir, bodyName(row));
  return { path, entry: { ...row, text: readFileSync(path, 'utf8') } };
}

function readScope(root: string, scope: string, location: string): MemoryEntry[] {
  const dir = scopeDirectory(root, scope, location);
  if (existsSync(join(dir, 'entries.json'))) return metadata(dir, scope).map(row => openBody(dir, row).entry);
  return [...legacyEntries(dir, scope, 'topic.jsonl'), ...legacyEntries(dir, scope, 'archive.jsonl')];
}

function authorizedDirectory(runtime: string, scope: string, allowedScopes: ReadonlySet<string>) {
  if (!allowedScopes.has(scope)) return undefined;
  const root = rootOf(runtime);
  const location = new Map(ledger(root, head(root)).scopes).get(scope);
  return location && scopeDirectory(root, scope, location);
}

export type ActiveMemoryTopic = { meta: EntryMeta; path: string; stamp: string; bytes: number };

function topicStat(path: string) {
  const st = statSync(path, { bigint: true });
  return { stamp: [path, st.dev, st.ino, st.size, st.birthtimeNs, st.mtimeNs, st.ctimeNs].join(':'), bytes: Number(st.size) };
}

/** Legacy topic.jsonl interleaves metadata and text. Split its active rows once, without touching archive.jsonl. */
function activeDirectory(runtime: string, dir: string, scope: string) {
  if (existsSync(join(dir, 'entries.json'))) return dir;
  const cache = join(runtime, 'chat', 'memory-index-legacy');
  const converted = join(cache, hash(topicStat(join(dir, 'topic.jsonl')).stamp));
  if (!existsSync(converted)) {
    mkdirSync(cache, { recursive: true });
    const staging = join(cache, `active-tmp-${randomUUID()}`);
    try {
      writeScope(staging, legacyEntries(dir, scope, 'topic.jsonl').filter(row => row.status === 'active'));
      try { renameSync(staging, converted); }
      catch (error) { if (!existsSync(converted)) throw error; }
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }
  return converted;
}

/** Inspect only small fact bodies, including targets hidden from normal retrieval while under review. */
export function projectManifestFacts(runtime: string, scope: string) {
  const dir = authorizedDirectory(runtime, scope, new Set([scope]));
  if (!dir || !scope.startsWith('project:')) return [];
  const active = activeDirectory(runtime, dir, scope);
  return metadata(active, scope).flatMap(row => {
    if (row.type !== 'fact' || !['active','proposed'].includes(row.status) || (row.verify_by && !(Date.parse(row.verify_by) > Date.now()))) return [];
    return topicStat(join(active, bodyName(row))).bytes <= 256 ? [openBody(active, row).entry] : [];
  });
}

function currentMetadata(dir: string, scope: string) {
  const rows = metadata(dir, scope);
  const disputed = new Set(rows.filter(row => row.status === 'proposed' && row.source_events.includes('repository:package.json#packageManager')).flatMap(row => row.supersedes));
  return rows.filter(row => row.status === 'active' && !disputed.has(row.id) && (!row.verify_by || Date.parse(row.verify_by) > Date.now()));
}

/** Pin metadata and file stamps to one ledger generation; grants and type precede even stat. */
export function listActiveMemoryTopics(runtime: string, allowed: ReadonlySet<string>, preferencesOnly = false): ActiveMemoryTopic[] {
  const root = rootOf(runtime);
  const topics: ActiveMemoryTopic[] = [];
  for (const [scope, location] of ledger(root, head(root)).scopes) {
    if (!allowed.has(scope)) continue;
    const dir = activeDirectory(runtime, scopeDirectory(root, scope, location), scope);
    for (const meta of currentMetadata(dir, scope)) {
      if (meta.status !== 'active' || ((preferencesOnly || scope === 'shared:user') && meta.type !== 'preference')) continue;
      const path = join(dir, bodyName(meta));
      topics.push({ meta, path, ...topicStat(path) });
    }
  }
  return topics;
}

/** Opens one active entry in an authorized scope. The path is pinned to its generation. */
export function readActiveMemoryEntry(runtime: string, scope: string, id: string, allowedScopes: ReadonlySet<string>): { entry: MemoryEntry; path: string } | undefined {
  const dir = authorizedDirectory(runtime, scope, allowedScopes);
  if (!dir) return undefined;
  const active = activeDirectory(runtime, dir, scope);
  const row = currentMetadata(active, scope).find(item => item.id === id && item.status === 'active' && (scope !== 'shared:user' || item.type === 'preference'));
  return row && openBody(active, row);
}

/** Reads an authorized index without opening any new-format topic or archive bodies. */
export function readMemoryScopeIndex(runtime: string, scope: string, allowedScopes: ReadonlySet<string>): string {
  const dir = authorizedDirectory(runtime, scope, allowedScopes);
  if (!dir) return '';
  const fd = openSync(join(activeDirectory(runtime, dir, scope), 'MEMORY.md'), 'r');
  try {
    const buffer = Buffer.alloc(8193);
    const size = readSync(fd, buffer);
    // A hand-edited index may exceed the writer's budget. Keep whole lines only.
    const end = size > 8192 ? buffer.lastIndexOf(10, 8191) + 1 : size;
    return (buffer.toString('utf8', 0, end).match(/[^\n]*\n|[^\n]+$/g) ?? []).slice(0, 200).join('');
  } finally { closeSync(fd); }
}

function snapshot(root: string, revision: string, manifest = ledger(root, revision), include?: ScopeFilter): Snapshot {
  return { revision, entries: manifest.scopes.flatMap(([scope, location]) => include && !include(scope) ? [] : readScope(root, scope, location)) };
}

export function readMemoryFiles(runtime: string, include?: ScopeFilter): Snapshot {
  const root = rootOf(runtime);
  return snapshot(root, head(root), undefined, include);
}

/** One-time upgrade for policy-generated public preferences from versions that allowed automatic publication. */
export async function restorePublicPreferenceReview(runtime: string) {
  const root = rootOf(runtime), scope = 'shared:user';
  const revision = head(root);
  const location = new Map(ledger(root, revision).scopes).get(scope);
  if (!location) return;
  const active = readScope(root, scope, location).filter(row => row.status === 'active' && row.type === 'preference' && /^mem-[a-f0-9]{32}$/.test(row.id));
  const remaining = new Set(active.map(row => row.id));
  const confirmed = new Set<string>();
  let cursor = location;
  while (remaining.size) {
    const parent = ledger(root, cursor).parent;
    if (parent >= cursor) throw new Error('Invalid memory ledger parent');
    const prior = new Map(ledger(root, parent).scopes).get(scope);
    if (!prior) break;
    if (prior >= cursor) throw new Error('Invalid memory scope history');
    const dir = scopeDirectory(root, scope, prior);
    const rows = existsSync(join(dir,'entries.json')) ? metadata(dir,scope) : readScope(root,scope,prior);
    const statuses = new Map(rows.map(row => [row.id,row.status]));
    for (const id of remaining) {
      const status = statuses.get(id);
      if (status === 'active') continue;
      if (status === 'proposed') confirmed.add(id);
      remaining.delete(id);
    }
    cursor = prior;
  }
  const upserts = active.filter(row => !confirmed.has(row.id)).map(row => ({...row,status:'proposed'}));
  if (upserts.length) await commitMemoryFiles(runtime,{expectedRevision:revision,upserts},candidate => candidate === scope);
}

function normalize(entry: MemoryEntry): MemoryEntry {
  for (const field of ['id', 'type', 'source_kind', 'agent_id', 'mode', 'status', 'created', 'updated', 'text'] as const) {
    if (typeof entry[field] !== 'string') throw new Error(`Invalid memory ${field}`);
  }
  if (!entry.id || typeof entry.scope !== 'string' || !(entry.scope === 'global' || /^(project|bot|shared):[\s\S]+$/.test(entry.scope))) throw new Error('Invalid memory id or scope');
  if (!['active', 'proposed', 'archived', 'superseded'].includes(entry.status)) throw new Error('Invalid memory status');
  if (!['fact', 'preference', 'decision', 'lesson', 'state'].includes(entry.type)) throw new Error('Invalid memory type');
  if (!['stated', 'observed', 'inferred'].includes(entry.source_kind)) throw new Error('Invalid memory source_kind');
  if (Buffer.from(entry.text, 'utf8').toString('utf8') !== entry.text) throw new Error('Invalid Unicode in memory text');
  if (entry.scope === 'global' && entry.source_kind === 'inferred') throw new Error('Inferred global memory is forbidden');
  for (const list of [entry.source_events, entry.supersedes]) {
    if (!Array.isArray(list) || !Array.from(list).every(item => typeof item === 'string')) throw new Error('Invalid memory references');
  }
  if (entry.verify_by !== undefined && typeof entry.verify_by !== 'string') throw new Error('Invalid memory verify_by');
  const { id, type, scope, source_kind, source_events, agent_id, mode, status, supersedes, verify_by, created, updated, text } = entry;
  return { id, type, scope, source_kind, source_events: [...source_events], agent_id, mode, status, supersedes: [...supersedes], verify_by, created, updated, text };
}

// Kernel-owned locks disappear on process exit, including termination during a commit.
async function writerLock(root: string) {
  const canonical = realpathSync.native(root);
  const key = hash(process.platform === 'win32' ? canonical.toLowerCase() : canonical);
  const endpoint = process.platform === 'win32' ? { path: `\\\\.\\pipe\\harness-memory-${key}` }
    : process.platform === 'linux' ? { path: `\0harness-memory-${key}` }
    : { host: '127.0.0.1', port: 20000 + parseInt(key.slice(0, 8), 16) % 40000 };
  for (const start = Date.now(); ; ) {
    const server = createServer(socket => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen({ ...endpoint, exclusive: true }, resolve); });
      return () => server.close();
    } catch (error) {
      if (errorCode(error) !== 'EADDRINUSE' || Date.now() - start > 30000) throw error;
      await delay(15 + Math.random() * 25);
    }
  }
}

function syncDirectory(dir: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function previewText(text: string): string {
  const plain = text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim();
  const preview = Array.from(plain.slice(0, 321)).slice(0, 160).join('');
  return preview.replace(/[&<>\\`*_{}\[\]()!|~$]/gu, char => `&#${char.codePointAt(0)};`);
}

function activeIndex(entries: Iterable<MemoryEntry>) {
  const lines = ['# Memory\n'];
  let bytes = Buffer.byteLength(lines[0]!);
  for (const entry of entries) {
    if (entry.status !== 'active') continue;
    if (lines.length >= 200) break;
    const preview = previewText(entry.text) || previewText(entry.id) || '…';
    const line = `- [${preview}](${bodyName(entry)})\n`;
    const size = Buffer.byteLength(line);
    if (bytes + size <= 8192) { bytes += size; lines.push(line); }
  }
  return lines.join('');
}

function writeScope(dir: string, entries: Iterable<MemoryEntry>) {
  mkdirSync(dir);
  const rows = [...entries];
  const meta: EntryMeta[] = [];
  const folders = new Set<string>();
  for (const row of rows) {
    const { text, ...fields } = row;
    meta.push(fields);
    const folder = bodyFolder(row);
    if (!folders.has(folder)) { mkdirSync(join(dir, folder)); folders.add(folder); }
    writeFileSync(join(dir, bodyName(row)), text, { flush: true });
  }
  writeFileSync(join(dir, 'entries.json'), JSON.stringify(meta), { flush: true });
  writeFileSync(join(dir, 'MEMORY.md'), activeIndex(rows), { flush: true });
  for (const folder of folders) syncDirectory(join(dir, folder));
  syncDirectory(dir);
}

function conflict(code: string, revision: string) {
  return Object.assign(new Error(`Memory conflict (${code}), current revision ${revision}`), { code, revision, status: 409, statusCode: 409 });
}

export async function commitMemoryFiles(runtime: string, { expectedRevision, upserts, idempotencyKey, beforePublish }: Commit, include?: ScopeFilter): Promise<Snapshot> {
  const changes = upserts.map(normalize);
  const digest = hash(JSON.stringify(changes));
  const root = rootOf(runtime);
  mkdirSync(root, { recursive: true });
  const unlock = await writerLock(root);
  try {
    beforePublish?.();
    // Only the holder can own staging directories. Published directories are immutable.
    for (const name of readdirSync(root)) {
      if (/^stage-[0-9a-f-]{36}$/.test(name)) rmSync(join(root, name), { recursive: true, force: true });
    }
    const current = head(root);
    const manifest = ledger(root, current);
    if (idempotencyKey !== undefined) {
      let cursor = current, record = manifest;
      while (cursor !== empty) {
        if (record.key === idempotencyKey) {
          if (record.digest !== digest) throw conflict('IDEMPOTENCY_CONFLICT', current);
          return snapshot(root, cursor, record, include);
        }
        if (record.parent >= cursor) throw new Error('Invalid memory ledger parent');
        cursor = record.parent;
        record = ledger(root, cursor);
      }
    }
    if (expectedRevision !== current) throw conflict('REVISION_CONFLICT', current);
    const scopes = new Map(manifest.scopes);
    const groups = new Map<string, Map<string, MemoryEntry>>();
    for (const change of changes) {
      let group = groups.get(change.scope);
      if (!group) {
        const location = scopes.get(change.scope);
        const old = location ? readScope(root, change.scope, location) : [];
        group = new Map(old.map(entry => [entry.id, entry]));
        groups.set(change.scope, group);
      }
      group.set(change.id, change);
    }
    for (const change of changes) {
      if (change.status !== 'active') continue;
      const group = groups.get(change.scope)!;
      for (const id of change.supersedes) {
        const previous = group.get(id);
        if (id !== change.id && previous?.status === 'active') group.set(id, { ...previous, status: 'superseded', updated: change.updated });
      }
    }
    const revision = (BigInt(current) + 1n).toString().padStart(16, '0');
    if (!revisionPattern.test(revision)) throw new Error('Memory ledger exhausted');
    const staging = join(root, `stage-${randomUUID()}`);
    mkdirSync(staging);
    try {
      for (const [scope, group] of groups) {
        writeScope(scopePath(staging, scope), group.values());
        scopes.set(scope, revision);
      }
      const next: Manifest = { parent: current, scopes: [...scopes], key: idempotencyKey, digest };
      writeFileSync(join(staging, 'commit.json'), JSON.stringify(next), { flush: true });
      syncDirectory(staging);
      beforePublish?.();
      renameSync(staging, join(root, revision));
      syncDirectory(root);
      return snapshot(root, revision, next, include);
    } finally { rmSync(staging, { recursive: true, force: true }); }
  } finally { unlock(); }
}
