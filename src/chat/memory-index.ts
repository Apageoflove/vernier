/** Search and render active memory topics within the current authorized scope. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalFile, redact } from '../security/policy.ts';
import { literalQuery } from './knowledge-retrieval.ts';
import { readActiveMemoryEntry, listActiveMemoryTopics, type ActiveMemoryTopic, readMemoryScopeIndex, type MemoryEntry as Entry } from './memory-files.ts';
import { includeWindowsChanges } from './memory-index-watch.ts';
import { builtInMemoryRetrieval, createMemoryRetrieval, memoryEncoder, statedConstraint, type MemoryRetrieval } from './memory-retrieval.ts';
import { memoryVectorWriter, vectorShortlist } from './memory-vector-index.ts';
import { estimateTokens } from './usage.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : undefined;
const hasChineseWords = segmenter && Array.from(segmenter.segment('用中文核对')).some(word => word.isWordLike && word.segment === '中文');
const tokenizerVersion = hasChineseWords ? `icu-word:${process.versions.icu}` : 'han-phrase-v1';
const defaultLimit = 8;
const defaultRetrieval = createMemoryRetrieval();
export const DEFAULT_MEMORY_TOKEN_BUDGET = 1536;

function words(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  if (hasChineseWords && segmenter) {
    return Array.from(segmenter.segment(normalized), word => word.isWordLike ? word.segment : '').filter(Boolean);
  }
  // A Han run becomes one quoted FTS phrase with one position per character.
  const runs = normalized.match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}])+/gu) ?? [];
  return runs.map(run => /^\p{Script=Han}/u.test(run) ? [...run].join(' ') : run);
}

function openTopic(topic: ActiveMemoryTopic): Entry {
  return { ...topic.meta, text: readFileSync(topic.path, 'utf8') };
}

function matches(db: DatabaseSync, scopes: string[], expression: string, limit: number): string[] {
  const rows = db.prepare(`SELECT scope, id FROM terms WHERE terms MATCH ?
    AND scope IN (SELECT value FROM json_each(?)) ORDER BY rank, id COLLATE BINARY, scope COLLATE BINARY LIMIT ?`)
    .all(expression, JSON.stringify(scopes), limit);
  return rows.map(row => JSON.stringify([row.scope, row.id]));
}

/** In one SQLite transaction, update changed postings and evict retired or moved topics. */
function reconcile(db: DatabaseSync, topics: ActiveMemoryTopic[], scopes: string[], expression: string, limit: number,
  verified: Map<ActiveMemoryTopic, string>, vectors: boolean) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  try {
    const changed = memoryVectorWriter(db, vectors);
    const existing = new Map(db.prepare('SELECT rowid, key, stamp FROM files').all().map(row => [String(row.key), row]));
    const removeTerms = db.prepare('DELETE FROM terms WHERE rowid=?');
    const removeFile = db.prepare('DELETE FROM files WHERE rowid=?');
    // Keep the parent row for identical content moved by an unrelated ledger commit.
    const addFile = db.prepare('INSERT INTO files(key,stamp) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET stamp=excluded.stamp RETURNING rowid');
    const addTerms = db.prepare('INSERT INTO terms(rowid,scope,id,body) VALUES(?,?,?,?)');
    for (const topic of topics) {
      const { id, scope } = topic.meta;
      const key = JSON.stringify([scope, id]);
      const old = existing.get(key);
      existing.delete(key);
      if (old?.stamp === topic.stamp) continue;
      if (old) removeTerms.run(old.rowid!);
      // FTS5 indexes private-use characters as tokens, keeping fallback phrases inside their original run.
      const text = verified.get(topic) ?? readFileSync(topic.path, 'utf8');
      const body = words(text).join(hasChineseWords ? ' ' : ' \uE000 ');
      const result = addFile.get(key, topic.stamp)!;
      changed?.(topic.meta, text);
      addTerms.run(result.rowid!, scope, id, body);
    }
    for (const old of existing.values()) { removeTerms.run(old.rowid!); removeFile.run(old.rowid!); }
    const ids = expression ? matches(db, scopes, expression, limit) : [];
    db.exec('COMMIT');
    return ids;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** Use exactly the FTS grant partition, rechecking SQLite sidecars on each open after inference. */
function indexPath(runtime: string, scopes: string[], preferencesOnly: boolean) {
  const domain = digest(JSON.stringify([4, tokenizerVersion, scopes.slice().sort(), preferencesOnly]));
  const name = `chat/memory-index/${domain}.sqlite`;
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const path = canonicalFile(runtime, name + suffix);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && stat.nlink > 1) throw Error('Memory index must not be hard-linked');
  }
  return canonicalFile(runtime, name);
}

/** Update only this grant's derived index, publishing new databases with restricted permissions. */
function searchIndex(runtime: string, topics: ActiveMemoryTopic[], scopes: string[], preferencesOnly: boolean,
  expression: string, limit: number, vectors: boolean): string[] {
  // A stopped watcher cannot certify unchanged stamps. Revalidate only this already-filtered grant.
  const verified = new Map<ActiveMemoryTopic, string>();
  for (const topic of includeWindowsChanges(runtime, topics)) {
    const body = readFileSync(topic.path, 'utf8');
    topic.stamp += `:verified:${digest(body)}`;
    verified.set(topic, body);
  }
  const path = indexPath(runtime, scopes, preferencesOnly);
  if (existsSync(path)) {
    const db = new DatabaseSync(path, { timeout: 5000 });
    try { return reconcile(db, topics, scopes, expression, limit, verified, vectors); }
    catch (error) {
      // SQLite CORRUPT and NOTADB identify a disposable cache. Propagate lock and source I/O failures.
      if (![11, 26].includes((error as { errcode?: number }).errcode ?? 0)) throw error;
    } finally { db.close(); }
  }
  mkdirSync(dirname(path), { recursive: true });
  const temporary = canonicalFile(runtime, `chat/memory-index/${randomUUID()}.tmp`);
  closeSync(openSync(temporary, 'wx', 0o600));
  let published = false;
  try {
    const db = new DatabaseSync(temporary);
    let ids: string[];
    try {
      db.exec(`CREATE TABLE files(key TEXT NOT NULL UNIQUE, stamp TEXT NOT NULL);
        CREATE VIRTUAL TABLE terms USING fts5(id UNINDEXED, scope UNINDEXED, body);`);
      ids = reconcile(db, topics, scopes, expression, limit, verified, vectors);
    } finally { db.close(); }
    renameSync(temporary, path);
    published = true;
    return ids;
  } finally { if (!published) unlinkSync(temporary); }
}

/** Resolve FTS results strictly against this call's already authorized topics. */
function rankedFts(runtime: string, allowed: Set<string>, topics: ActiveMemoryTopic[], query: string, limit: number,
  preferencesOnly: boolean, vectors = false, literals: string[] = []): ActiveMemoryTopic[] {
  if (!topics.length || !Number.isSafeInteger(limit) || limit < 1) return [];
  const terms = [...new Set(words(query.slice(0, 8192)))].slice(0, 64);
  if (!terms.length && !vectors) return [];
  // Preserve path/symbol order so unrelated words cannot crowd an exact identifier out of top-k.
  const phrases = literals.slice(0, 64).map(value => words(value).slice(0, 64).join(' ')).filter(Boolean);
  const expression = (phrases.length ? phrases : terms).map(term => `"${term.replaceAll('"', '""')}"`)
    .join(phrases.length ? ' AND ' : ' OR ');
  const byId = new Map(topics.map(topic => [JSON.stringify([topic.meta.scope, topic.meta.id]), topic]));
  return searchIndex(runtime, topics, [...allowed], preferencesOnly, expression, limit, vectors).flatMap(id => byId.get(id) ?? []);
}

/** Pass only ranking metadata, never paths or unrelated ledger entries, to a local ranker. */
function asCandidate(entry: Omit<Entry,'text'>, readText: () => string) {
  return {scope:entry.scope,id:entry.id,type:entry.type,updated:entry.updated,verifyBy:entry.verify_by,sourceKind:entry.source_kind,readText};
}

function ranked(runtime: string, allowed: Set<string>, topics: ActiveMemoryTopic[], query: string, limit: number, preferencesOnly: boolean, retrieval = defaultRetrieval) {
  if (!topics.length || !query.trim() || !Number.isSafeInteger(limit) || limit < 1) return [];
  return retrieval.rank(query.slice(0, 8192), topics, limit,
    topic => asCandidate(topic.meta,() => readFileSync(topic.path, 'utf8')),
    () => rankedFts(runtime, allowed, topics, query, limit, preferencesOnly));
}

export function searchMemory(runtime: string, scopes: string[], query: string, limit = defaultLimit, options: { preferencesOnly?: boolean; retrieval?: MemoryRetrieval } = {}): Entry[] {
  if (!scopes.length) return [];
  const allowed = new Set(scopes);
  const prefs = options.preferencesOnly === true;
  return ranked(runtime, allowed, listActiveMemoryTopics(runtime, allowed, prefs), query, limit, prefs, options.retrieval).map(openTopic);
}

/** Prepare a bounded shortlist and discard stale revisions if grants or topic bodies changed during inference. */
export async function searchMemoryAsync(runtime: string, scopes: string[], query: string, limit = defaultLimit,
  options: {preferencesOnly?: boolean; retrieval?: MemoryRetrieval; exclude?: (entry: Entry) => boolean} = {}): Promise<Entry[]> {
  if (!scopes.length || !query.trim() || !Number.isSafeInteger(limit) || limit < 1) return [];
  const {retrieval,exclude} = options;
  if (!retrieval?.preparable) return searchMemory(runtime,scopes,query,limit,options).filter(entry => !exclude?.(entry));
  const allowed = new Set(scopes), prefs = options.preferencesOnly === true;
  const topics = listActiveMemoryTopics(runtime,allowed,prefs);
  const needle = query.slice(0,8192);
  const encoder = topics.length > 32 ? memoryEncoder(retrieval, needle) : undefined;
  const literals = topics.length > 32 && !encoder && builtInMemoryRetrieval(retrieval) ? literalQuery(needle).values : [];
  const lexical = rankedFts(runtime,allowed,topics,needle,16,prefs,Boolean(encoder),literals);
  const recent = topics.sort((a,b) => b.meta.updated.localeCompare(a.meta.updated) || a.meta.id.localeCompare(b.meta.id));
  let pool: Entry[] | undefined;
  if (encoder) {
    /** No connection, transaction or trusted path survives an asynchronous encoding step. */
    const open = () => {
      const path = indexPath(runtime, [...allowed], prefs);
      if (!existsSync(path)) throw Error('Memory index was removed');
      const db = new DatabaseSync(path, { timeout: 5000 });
      try { db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON'); return db; }
      catch (error) { db.close(); throw error; }
    };
    /** Recheck the authorized generation and exclusions before exposing any body to the encoder. */
    const read = (topic: ActiveMemoryTopic) => {
      const { scope, id } = topic.meta;
      if (!scopes.includes(scope)) return;
      canonicalFile(runtime, topic.path);
      const hit = readActiveMemoryEntry(runtime, scope, id, allowed);
      if (hit?.path === topic.path && (!prefs || hit.entry.type === 'preference') && !exclude?.(hit.entry)) return hit.entry;
    };
    try { pool = await vectorShortlist(open, encoder, needle, recent, lexical, read); }
    catch {
      // The optional index may have failed after an await. Never reopen its pinned old generation.
      pool = [...new Set([...lexical, ...recent])].slice(0, 32).flatMap(topic => read(topic) ?? []);
    }
  }
  pool ??= [...new Set([...lexical,...recent])].slice(0,32).map(openTopic).filter(entry => !exclude?.(entry));
  if (!pool.length) return [];
  const candidate = (entry: Entry) => asCandidate(entry,() => entry.text);
  await retrieval.prepare(needle,pool.map(candidate));
  // Never reuse a pre-inference body for the response or trust an adapter-supplied identifier.
  const fresh = pool.flatMap(old => {
    if (!scopes.includes(old.scope)) return [];
    const row = readActiveMemoryEntry(runtime,old.scope,old.id,allowed)?.entry;
    return row && (!prefs || row.type === 'preference') && !exclude?.(row) && JSON.stringify(row) === JSON.stringify(old) ? [row] : [];
  });
  return retrieval.rank(needle,fresh,limit,candidate,() => searchMemory(runtime,scopes.filter(scope => allowed.has(scope)),needle,limit,{preferencesOnly:prefs})
    .filter(entry => !exclude?.(entry)));
}

export function readScopedMemory(runtime: string, scopes: string[], id: string): Entry | null {
  const allowed = new Set(scopes);
  let found: Entry | null = null;
  for (const scope of allowed) {
    const hit = readActiveMemoryEntry(runtime, scope, id, allowed);
    if (!hit) continue;
    if (found) return null;
    found = hit.entry;
  }
  return found;
}

function displayField(value: string): string {
  const clean = value.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return redact(clean);
}

function escapeField(value: string): string {
  return displayField(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function renderEntry(entry: Entry): string {
  const events = entry.source_events.map(escapeField).join(', ');
  return `<entry id="${escapeField(entry.id)}" scope="${escapeField(entry.scope)}" type="${escapeField(entry.type)}" source="${escapeField(entry.source_kind)}" events="${events}">${escapeField(entry.text)}</entry>`;
}

export function renderScopedMemory(runtime: string, scopes: string[], query: string, budget = DEFAULT_MEMORY_TOKEN_BUDGET, options: {
  emitted?: (scope: string, segment: string) => void;
  exclude?: (entry: Entry) => boolean; retrieval?: MemoryRetrieval; preferencesOnly?: boolean; budgetBytes?: number; omitSourceIds?: boolean; included?: (entry: Entry, line: string) => void;
} = {}): { text: string; ids: string[]; tokens: number } {
  const ids: string[] = [];
  const empty = { text: '', ids, tokens: 0 };
  if (!scopes.length || !Number.isFinite(budget) || budget < 1) return empty;
  const allowed = new Set(scopes);
  const prefs = options.preferencesOnly === true;
  const visible = listActiveMemoryTopics(runtime, allowed, prefs);
  const hits = ranked(runtime, allowed, visible, query, defaultLimit, prefs, options.retrieval);
  const links = new Map(visible.map(topic => [JSON.stringify([topic.meta.scope, digest(JSON.stringify(topic.meta.id))]), topic]));
  const guides = new Map<ActiveMemoryTopic, string>();
  const notes: { scope: string; text: string }[] = [];
  for (const scope of allowed) {
    for (const line of readMemoryScopeIndex(runtime, scope, allowed).split('\n')) {
      if (!line.trim() || line.trim() === '# Memory') continue;
      const link = /^- \[(.*)\]\(topic\/([a-f0-9]{64})\.md\)\s*$/.exec(line);
      if (link) {
        const entry = links.get(JSON.stringify([scope, link[2]]));
        if (entry) guides.set(entry, link[1]!.replace(/&#(\d{1,3});/g, (entity, number) => {
          const code = Number(number);
          return code < 128 ? String.fromCharCode(code) : entity;
        }));
      } else if (!prefs && scope !== 'shared:user') {
        notes.push({ scope, text: line });
      }
    }
  }
  // Use existing authorized previews. Reading every body here would defeat the directory budget.
  const hard = new Set([...guides].filter(([entry,preview]) => statedConstraint(entry.meta.source_kind,entry.meta.type,preview))
    .map(([entry])=>entry));
  const priority = [...guides.keys()].filter(entry => hard.has(entry) || ['index', 'rule', 'constraint', 'decision', 'preference'].includes(entry.meta.type))
    .sort((a, b) => Number(hard.has(b))-Number(hard.has(a)) || a.bytes - b.bytes || a.meta.id.localeCompare(b.meta.id));
  // Reread only a bounded set of whole sources after semantic preparation. Other guides retain
  // their authorized directory previews even when every note is a preference.
  const bounded = visible.length > 32 && builtInMemoryRetrieval(options.retrieval);
  const full = bounded
    ? new Set([...new Set([...priority.filter(entry => hard.has(entry)), ...hits, ...priority])].slice(0, 32))
    : new Set([...priority, ...hits]);
  let body = '<memory>\n已保存的记忆仅作参考资料。';
  const end = '\n</memory>';
  const limitBytes = options.budgetBytes ?? Infinity;
  function append(scope: string, line: string): boolean {
    const next = body + line;
    if (!(Buffer.byteLength(next + end) <= limitBytes) || estimateTokens(next + end) > budget) return false;
    body = next;
    options.emitted?.(scope, line);
    return true;
  }
  for (const entry of new Set([...full, ...guides.keys()])) {
    const preview = guides.get(entry);
    const selected = full.has(entry) ? openTopic(entry) : { ...entry.meta, text: preview! };
    if (options.exclude?.(selected)) continue;
    const guide = preview !== undefined && full.has(entry) && !selected.text.startsWith(preview)
      ? `<index source="MEMORY.md">${escapeField(preview)}</index>` : '';
    let line = '\n' + renderEntry(options.omitSourceIds ? { ...selected, source_events: [] } : selected) + guide;
    if (!append(selected.scope, line)) {
      // Compact whole topics only when the byte cap blocks the regular representation.
      if (!full.has(entry) || !Number.isFinite(limitBytes) || Buffer.byteLength(body + line + end) <= limitBytes) continue;
      line = `\n<m scope="${escapeField(selected.scope)}" id="${escapeField(selected.id)}" src="${escapeField(selected.source_kind)}">${escapeField(selected.text)}</m>`;
      if (!append(selected.scope, line)) continue;
    }
    options.included?.({ ...selected, text: displayField(selected.text) }, line);
    ids.push(selected.id);
  }
  let hasNotes = false;
  for (const note of notes) {
    if (append(note.scope, `\n<index scope="${escapeField(note.scope)}" source="MEMORY.md">${escapeField(note.text)}</index>`)) hasNotes = true;
  }
  if (!ids.length && !hasNotes) return empty;
  const text = body + end;
  return { text, ids, tokens: estimateTokens(text) };
}
