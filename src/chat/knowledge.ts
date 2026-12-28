/** Stores knowledge documents and resolves current access to catalog entries and citations. */
import { Buffer } from 'node:buffer';
import { supportsAnswer } from './answer-evidence.ts';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openBuckets } from './knowledge-buckets.ts';
import { kernelFor } from './native-kernel.ts';
import { parallelKeys } from './native-engine.ts';
import { canonicalFile } from '../security/policy.ts';
import { knowledgeTerms, MAX_KNOWLEDGE_BYTES, splitKnowledgeMarkdown } from './knowledge-markdown.ts';
import { extractOriginalText, inspectOriginal, KnowledgeError, originalFormat, previewBytes, type OriginalFormat } from './knowledge-originals.ts';
import { coherentEvidence, evidenceSnippet, exactLookup, literalQuery, rerankKnowledge, retrievalQueries, semanticEvidence,
  semanticPool, splitKnowledgeText, topicSupport, translationEvidence, vectorSimilarity, type PassageScore } from './knowledge-retrieval.ts';
export { KnowledgeError } from './knowledge-originals.ts';
import { createLocalKnowledgeEmbedder, type KnowledgeEmbedder } from './knowledge-vector.ts';
import { navigationTargets, uniqueAnchor } from './knowledge-navigation.ts';
import { createLocalReranker, maxPairs, rerankPairs, type KnowledgeReranker } from './knowledge-rerank.ts';
import { corroboratedTopic, prepareEvidence, type KnowledgeAlignment } from './knowledge-alignment.ts';

export type KnowledgeScope =
  | { kind: 'private' | 'global' }
  | { kind: 'project'; projectId: string }
  | { kind: 'bot'; botIds: string[] }
  | { kind: 'shared'; userIds?: string[]; projectIds?: string[]; botIds?: string[] };

/** Construct in the host from the authenticated local actor and current session. Never use request-supplied grants. */
export interface KnowledgeContext {
  ownerId: string;
  projectId?: string;
  botId?: string;
  allowProjectForBot?: boolean;
  libraryIds?: readonly string[];
  purpose?: 'local' | 'model';
  allowModelUse?: boolean;
  management?: boolean;
  sessionId?: string;
  runId?: string;
}

export interface KnowledgeLibrary {
  id: string;
  name: string;
  revision: number;
  canManage: boolean;
  scope?: KnowledgeScope;
}
interface LibraryRow {
  id: string; owner_id: string; name: string; scope: string; revision: number; deleted: number;
}
export interface KnowledgeInput {
  filename: string;
  markdown: string;
  libraryId?: string;
  category?: string;
  tags?: string[];
  scope?: KnowledgeScope;
  authority?: 'reference' | 'authoritative';
}

export type KnowledgeUpdate = Partial<KnowledgeInput> & { active?: boolean; expectedRevision?: number };
export type KnowledgeOriginalInput = Omit<KnowledgeInput, 'markdown'> & { bytes: Uint8Array; extractText?: boolean };
type Replacement = Pick<KnowledgeOriginalInput, 'filename' | 'bytes' | 'extractText'> & { expectedRevision: number };
export type KnowledgeOriginalRef = { documentId: string; version: number };
export interface KnowledgeCitation { documentId: string; version: number; sectionId: string }
export interface KnowledgeDocument {
  id: string;
  filename: string;
  libraryId: string;
  category: string;
  tags: string[];
  scope: KnowledgeScope;
  authority: 'reference' | 'authoritative';
  active: boolean;
  version: number;
  revision: number;
  sha256: string;
  updatedAt: number;
  format: OriginalFormat;
  /** Only explicit text-original consent, independent of ordinary Markdown indexing. */
  extractText: boolean;
  indexState: 'ready' | 'pending-vector' | 'source-error' | 'inactive' | 'original-only';
  canManage: boolean;
}

export interface KnowledgeLibraryManifest {
  libraryIds: readonly string[];
  files: readonly Pick<KnowledgeDocument, 'libraryId' | 'filename' | 'version' | 'authority'>[];
  truncated: boolean;
}

export interface KnowledgeStatus {
  mode: 'keyword' | 'hybrid';
  keyword: 'fts5' | 'scan';
  reranker?: 'ready' | 'error';
  vector: 'model-missing' | 'model-error' | 'pending' | 'ready' | 'disabled';
  degraded: boolean;
}

export interface KnowledgeSearchOptions { limit?: number; category?: string; tag?: string; keywordOnly?: boolean }
export interface KnowledgeHit extends KnowledgeCitation {
  filename: string;
  libraryId: string;
  category: string;
  headingPath: string[];
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  sha256: string;
  authority: KnowledgeDocument['authority'];
  score: number;
  match: 'keyword' | 'semantic' | 'hybrid';
  snippet: string;
  /** A winning passage inside the original citation. The section ID still opens the full section. */
  evidence?: { startOffset: number; endOffset: number };
  related: (KnowledgeCitation & ({ relation: 'previous' | 'next' } | {
    relation: 'reference'; filename: string; headingPath: string[]; startLine: number; endLine: number;
  }))[];
}

interface DocumentRow {
  id: string; owner_id: string; filename: string; library_id: string; category: string; tags: string; scope: string;
  authority: KnowledgeDocument['authority']; active: number; deleted: number; version: number; revision: number;
  sha: string; updated_at: number; source_error: number; extract_text: number;
}
interface SectionRow {
  id: string; document_id: string; version: number; heading_path: string; start_line: number; end_line: number;
  start_offset: number; end_offset: number; terms: string; text: string; embedding?: Uint8Array;
}
const documentSchema = `
  CREATE TABLE IF NOT EXISTS knowledge_libraries(
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, scope TEXT NOT NULL,
    revision INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS library_name ON knowledge_libraries(owner_id,name) WHERE deleted=0;
  CREATE TABLE IF NOT EXISTS documents(
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, filename TEXT NOT NULL, library_id TEXT NOT NULL,
    category TEXT NOT NULL, tags TEXT NOT NULL, scope TEXT NOT NULL, authority TEXT NOT NULL,
    active INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL, revision INTEGER NOT NULL,
    sha TEXT NOT NULL, updated_at INTEGER NOT NULL, source_error INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS knowledge_duplicate ON documents(owner_id, library_id, sha) WHERE deleted=0;
  CREATE TABLE IF NOT EXISTS sections(
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id), version INTEGER NOT NULL,
    heading_path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
    start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, terms TEXT NOT NULL, text TEXT NOT NULL,
    vector_model TEXT, embedding BLOB
  );
  CREATE INDEX IF NOT EXISTS knowledge_sections_document ON sections(document_id);
  CREATE TABLE IF NOT EXISTS knowledge_windows(
    section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
    start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, embedding BLOB,
    PRIMARY KEY(section_id,start_offset)
  );
  CREATE TABLE IF NOT EXISTS knowledge_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS knowledge_use(
    session_id TEXT NOT NULL, run_id TEXT NOT NULL, document_id TEXT NOT NULL, version INTEGER NOT NULL,
    section_id TEXT NOT NULL, used_at INTEGER NOT NULL,
    PRIMARY KEY(session_id,run_id,document_id,version,section_id)
  );`;
const ftsSchema = 'CREATE VIRTUAL TABLE IF NOT EXISTS phrase_index USING fts5(section_id UNINDEXED, terms, tokenize="unicode61 remove_diacritics 0");';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hexUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const activeVersion = 's.version=d.version AND d.deleted=0 AND d.active=1 AND d.source_error=0';
const selectedIds = 's.document_id IN (SELECT value FROM json_each(?))';
// Keyword and citation reads must not materialize the embedding BLOB outside the bounded vector path.
const sectionFields = 's.id,s.document_id,s.version,s.heading_path,s.start_line,s.end_line,s.start_offset,s.end_offset,s.terms,s.text';
const matchesProject = (scope: KnowledgeScope, context: KnowledgeContext) => scope.kind === 'project' && scope.projectId === context.projectId;
const modelAllowed = (context: KnowledgeContext) => context.purpose !== 'model' || context.allowModelUse === true;
const manager = (context: KnowledgeContext) => context.management === true && !context.botId && context.purpose !== 'model' && Boolean(context.ownerId);
const invalid = (message: string): never => { throw new KnowledgeError('invalid-input', message); };

function label(value: unknown, name: string, max = 160): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\p{Cc}\p{Cf}]/u.test(value)) return invalid(`无效的${name}。`);
  return value.trim();
}
/** Validate every input ID before deduplicating and sorting. */
function idList(value: unknown, name: string, max = 64): string[] {
  if (!Array.isArray(value) || value.length > max) return invalid(`无效的${name}。`);
  return [...new Set(Array.from(value, item => label(item, name)))].sort();
}
function filename(value: unknown) {
  const result = label(value, '文件名', 250);
  if (/[\\/:*?"<>|]/u.test(result) || !/\.(?:md|markdown)$/i.test(result)) return invalid('请选择 Markdown 文件（.md 或 .markdown）。');
  return result;
}
function markdownBytes(value: unknown): Buffer {
  if (typeof value !== 'string' || !value.trim() || /\u0000/u.test(value)) return invalid('Markdown 内容为空或含无效字符。');
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > MAX_KNOWLEDGE_BYTES || decoder.decode(bytes) !== value) return invalid('Markdown 须为有效 UTF-8，大小不得超过 1 MiB。');
  return bytes;
}
function scopeFor(scope: KnowledgeScope | undefined, context: KnowledgeContext): KnowledgeScope {
  if (scope === undefined) return context.projectId ? { kind: 'project', projectId: context.projectId } : { kind: 'private' };
  switch (scope?.kind) {
    case 'private': return { kind: 'private' };
    case 'global': return { kind: 'global' };
    case 'project':
      if (!matchesProject(scope, context)) return invalid('项目资料只能归入当前会话项目。');
      return { kind: 'project', projectId: label(scope.projectId, '项目') };
    case 'bot': {
      const botIds = idList(scope.botIds, 'Bot 授权');
      if (!botIds.length) return invalid('请选择至少一个已授权 Bot。');
      return { kind: 'bot', botIds };
    }
    case 'shared': {
      const userIds = idList(scope.userIds ?? [], '用户授权');
      const projectIds = idList(scope.projectIds ?? [], '项目授权');
      const botIds = idList(scope.botIds ?? [], 'Bot 授权');
      if (userIds.length + projectIds.length + botIds.length === 0) return invalid('请输入共享授权对象。');
      return { kind: 'shared', userIds, projectIds, botIds };
    }
    default: return invalid('请选择有效作用域。');
  }
}
function readScope(row: { scope: string }): KnowledgeScope { return JSON.parse(row.scope) as KnowledgeScope; }
/** Evaluate the same grants for an explicit library and a document inside it. */
function scopePermits(row: Pick<DocumentRow, 'owner_id' | 'scope' | 'active' | 'deleted' | 'source_error' | 'library_id'>, context: KnowledgeContext): boolean {
  if (!context.ownerId || !modelAllowed(context) || !row.active || row.deleted || row.source_error ||
      (context.libraryIds && !context.libraryIds.includes(row.library_id))) return false;
  const scope = readScope(row);
  switch (scope.kind) {
    case 'private': return !context.botId && row.owner_id === context.ownerId;
    case 'project': return (!context.botId || context.allowProjectForBot === true) && matchesProject(scope, context);
    case 'bot': return Boolean(context.botId && scope.botIds.includes(context.botId));
    case 'global': return !context.botId || context.purpose !== 'model';
    case 'shared': return context.botId
      ? Boolean(scope.botIds?.includes(context.botId))
      : row.owner_id === context.ownerId || Boolean(scope.userIds?.includes(context.ownerId) || (context.projectId && scope.projectIds?.includes(context.projectId)));
  }
}
function canManage(row: DocumentRow, context: KnowledgeContext): boolean {
  return manager(context) && row.owner_id === context.ownerId && !row.deleted
    && (!context.libraryIds || context.libraryIds.includes(row.library_id));
}
function cap(value: number | undefined, fallback: number, maximum: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? Math.min(maximum, value!) : fallback;
}
function authority(value: unknown): KnowledgeDocument['authority'] {
  if (value !== 'reference' && value !== 'authoritative') return invalid('请选择有效的资料权威等级。');
  return value;
}
function normalizeVector(value: Float32Array, dimensions: number): Float32Array {
  if (!(value instanceof Float32Array) || value.length !== dimensions) throw new Error('invalid vector dimensions');
  let square = 0;
  for (const item of value) square += item * item;
  if (!Number.isFinite(square) || square <= 0) throw new Error('invalid vector norm');
  const norm = Math.sqrt(square);
  return value.map(item => item / norm);
}

export function openKnowledge(runtime: string, options: {
  embedder?: KnowledgeEmbedder | null; reranker?: KnowledgeReranker | null; clock?: () => number;
  /** Host-only source policy, evaluated after the document and library grants. */
  allowSource?: (projectId: string | undefined, documentId: string, filename: string) => boolean;
} = {}) {
  const file = (target: string) => canonicalFile(runtime, `knowledge/${target}`, { write: true });
  const databasePath = file('catalog.sqlite');
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath, { timeout: 5000, enableForeignKeyConstraints: true });
  const embedder = options.embedder === undefined ? createLocalKnowledgeEmbedder(runtime) : options.embedder;
  const reranker = options.reranker === undefined && options.embedder === undefined ? createLocalReranker(runtime) : options.reranker;
  const evidenceVectors = new Map<string,Float32Array>();
  const clock = options.clock ?? Date.now;
  let vectorState: KnowledgeStatus['vector'] = embedder?.availability?.() ?? (embedder ? 'pending' : 'disabled');
  let closed = false;
  let activeIndex: Promise<number> | undefined;
  db.exec(documentSchema);
  const buckets = transact(()=>openBuckets(db));
  // Upgrade in place without inferring consent from names, catalog summaries or previews.
  transact(() => {
    if (!db.prepare('PRAGMA table_info(documents)').all().some(column => column.name === 'extract_text')) {
      db.exec('ALTER TABLE documents ADD COLUMN extract_text INTEGER NOT NULL DEFAULT 0 CHECK(extract_text IN (0,1))');
    }
  });
  const hadFts = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='phrase_index'").get();
  try {
    db.exec(ftsSchema);
    if (!hadFts && db.prepare('SELECT 1 FROM sections LIMIT 1').get()) markKeyword(false);
  } catch { markKeyword(false); }
  cleanupDeleted();

  function transact<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function markKeyword(ok: boolean) {
    db.prepare('INSERT OR REPLACE INTO knowledge_state(key,value) VALUES(?,?)').run('fts', ok ? 'ready' : 'scan');
  }
  function keywordMode(): KnowledgeStatus['keyword'] {
    return db.prepare("SELECT value FROM knowledge_state WHERE key='fts'").get()?.value === 'scan' ? 'scan' : 'fts5';
  }
  function updateFts(work: () => void) {
    if (keywordMode() !== 'fts5') return;
    try { work(); } catch { markKeyword(false); }
  }
  function status(): KnowledgeStatus {
    if (vectorState === 'model-missing') availability();
    const keyword = keywordMode();
    return { mode: vectorState === 'ready' ? 'hybrid' : 'keyword', keyword, vector: vectorState, degraded: keyword === 'scan' || vectorState !== 'ready' };
  }
  function owned(id: string, context: KnowledgeContext): DocumentRow {
    const row = find(id);
    if (!row || !canManage(row, context)) throw new KnowledgeError('not-found', '找不到可管理的文档。');
    return row;
  }
  function find(id: string): DocumentRow | undefined {
    // A corrupt ID must not reach a read, update or cleanup path, even for its owner.
    if (typeof id !== 'string' || !hexUuid.test(id)) return undefined;
    return db.prepare('SELECT * FROM documents WHERE id=? AND deleted=0').get(id) as unknown as DocumentRow | undefined;
  }
  function serialize(row: DocumentRow, context: KnowledgeContext): KnowledgeDocument {
    let indexState: KnowledgeDocument['indexState'] = 'ready';
    if (!row.active) indexState = 'inactive';
    else if (row.source_error) indexState = 'source-error';
    else if (!indexedSource(row)) indexState = 'original-only';
    else if (embedder && db.prepare('SELECT 1 FROM sections WHERE document_id=? AND (vector_model IS NOT ? OR embedding IS NULL) LIMIT 1').get(row.id, embedder.id)) indexState = 'pending-vector';
    return { id: row.id, filename: row.filename, libraryId: row.library_id, category: row.category,
      tags: JSON.parse(row.tags), scope: readScope(row), authority: row.authority, active: Boolean(row.active),
      version: row.version, revision: row.revision, sha256: row.sha, updatedAt: row.updated_at,
      format: originalFormat(row.filename), extractText: row.extract_text === 1, indexState, canManage: canManage(row, context) };
  }
  function library(context: KnowledgeContext, value: unknown): string {
    const selected = label(value, '知识库');
    if (context.libraryIds && !context.libraryIds.includes(selected)) return invalid('当前会话未选中此知识库。');
    writableLibrary(context, selected);
    return selected;
  }
  /** Remember retired IDs so stale writes cannot recreate a library as a legacy label. */
  function libraryRow(id: string) {
    return db.prepare('SELECT * FROM knowledge_libraries WHERE id=?').get(id) as unknown as LibraryRow | undefined;
  }
  /** A shared library grants reading, never the right to insert somebody else's files. */
  function writableLibrary(context: KnowledgeContext, id: string) {
    const row = libraryRow(id);
    if (row && (row.deleted || !manager(context) || row.owner_id !== context.ownerId ||
        (context.libraryIds && !context.libraryIds.includes(id)))) throw new KnowledgeError('not-found', '找不到可管理的栏目。');
    return row;
  }
  /** Check the library grant even when the underlying document has a broader scope. */
  function visibleLibrary(row: LibraryRow, context: KnowledgeContext) {
    return scopePermits({ ...row, library_id: row.id, active: 1, source_error: 0 }, context);
  }
  /** Legacy labels do not introduce a new grant or change any earlier document ACL. */
  function permits(row: DocumentRow, context: KnowledgeContext) {
    if (!scopePermits(row, context)) return false;
    const parent = libraryRow(row.library_id);
    if (parent && !visibleLibrary(parent, context)) return false;
    if (options.allowSource === undefined) return true;
    try { return options.allowSource(context.projectId, row.id, row.filename) === true; }
    catch { return false; }
  }
  /** Expose library grants only to their administrator. */
  function libraryInfo(row: LibraryRow, context: KnowledgeContext): KnowledgeLibrary {
    const canManage = manager(context) && row.owner_id === context.ownerId;
    return { id: row.id, name: row.name, revision: row.revision, canManage, ...(canManage ? { scope: readScope(row) } : {}) };
  }
  /** Show independently created empty libraries as well as accessible legacy names. */
  function listLibraries(context: KnowledgeContext): KnowledgeLibrary[] {
    const result = new Map<string, KnowledgeLibrary>();
    const rows = db.prepare('SELECT * FROM knowledge_libraries WHERE deleted=0 ORDER BY name,id').all() as unknown as LibraryRow[];
    for (const row of rows) {
      if (context.libraryIds && !context.libraryIds.includes(row.id)) continue;
      const entry = libraryInfo(row, context);
      if (entry.canManage || visibleLibrary(row, context)) result.set(row.id, entry);
    }
    for (const row of documentRows()) {
      const id = row.library_id;
      if (!result.has(id) && (canManage(row, context) || permits(row, context)) && !libraryRow(id)) {
        result.set(id, { id, name: id, canManage: false, revision: 0 });
      }
    }
    return [...result.values()];
  }
  /** Validate unique display names inside the same write transaction as the change. */
  function libraryName(context: KnowledgeContext, value: unknown, exclude = '') {
    const name = label(value, '栏目名称');
    if (db.prepare('SELECT 1 FROM knowledge_libraries WHERE owner_id=? AND name=? AND id<>? AND deleted=0')
      .get(context.ownerId, name, exclude)) throw new KnowledgeError('duplicate', '已有同名栏目。');
    return name;
  }
  /** Allocate a persistent ID independently of the name or the first import. */
  function createLibrary(context: KnowledgeContext, input: { name: string; scope?: KnowledgeScope }) {
    if (!manager(context) || context.libraryIds) throw new KnowledgeError('forbidden', '当前身份无法建立栏目。');
    return transact(() => {
      const id = randomUUID();
      const name = libraryName(context, input.name);
      const scope = JSON.stringify(scopeFor(input.scope, context));
      db.prepare('INSERT INTO knowledge_libraries(id,owner_id,name,scope,revision) VALUES(?,?,?,?,1)').run(id, context.ownerId, name, scope);
      return libraryInfo(libraryRow(id)!, context);
    });
  }
  /** Reject outdated changes and protect legacy labels from destructive edits. */
  function managedLibrary(context: KnowledgeContext, id: string, expectedRevision?: number) {
    const row = writableLibrary(context, label(id, '栏目'));
    if (!row) throw new KnowledgeError('not-found', '找不到可管理的栏目。');
    if (expectedRevision !== undefined && expectedRevision !== row.revision) throw new KnowledgeError('conflict', '栏目已更新，请重新加载。');
    return row;
  }
  /** Change the display name or narrow access without rewriting document IDs. */
  function updateLibrary(context: KnowledgeContext, id: string, patch: { name?: string; scope?: KnowledgeScope; expectedRevision?: number }) {
    return transact(() => {
      const row = managedLibrary(context, id, patch.expectedRevision);
      const name = patch.name === undefined ? row.name : libraryName(context, patch.name, row.id);
      const scope = patch.scope === undefined ? row.scope : JSON.stringify(scopeFor(patch.scope, context));
      db.prepare('UPDATE knowledge_libraries SET name=?,scope=?,revision=revision+1 WHERE id=?').run(name, scope, row.id);
      return libraryInfo(libraryRow(row.id)!, context);
    });
  }
  /** Only empty libraries can be retired, including when some files are disabled. */
  function removeLibrary(context: KnowledgeContext, id: string, expectedRevision?: number) {
    return transact(() => {
      const row = managedLibrary(context, id, expectedRevision);
      if (db.prepare('SELECT 1 FROM documents WHERE library_id=? AND deleted=0 LIMIT 1').get(row.id)) {
        throw new KnowledgeError('conflict', '请先移走栏目中的文件。');
      }
      db.prepare('UPDATE knowledge_libraries SET deleted=1,revision=revision+1 WHERE id=?').run(row.id);
      return { removed: true };
    });
  }
  function documentRows(): DocumentRow[] {
    return db.prepare('SELECT * FROM documents WHERE deleted=0 ORDER BY updated_at DESC,id').all() as unknown as DocumentRow[];
  }
  function authorized(context: KnowledgeContext, filters: KnowledgeSearchOptions = {}): DocumentRow[] {
    return documentRows().filter(row => indexedSource(row) && permits(row, context) && (!filters.category || row.category === filters.category)
      && (!filters.tag || (JSON.parse(row.tags) as string[]).includes(filters.tag)));
  }
  function list(context: KnowledgeContext, filters: KnowledgeSearchOptions = {}): KnowledgeDocument[] {
    return documentRows().filter(row => (permits(row, context) || (canManage(row, context) && (!context.libraryIds || context.libraryIds.includes(row.library_id))))
      && (!filters.category || row.category === filters.category) && (!filters.tag || (JSON.parse(row.tags) as string[]).includes(filters.tag)))
      .map(row => serialize(row, context));
  }
  /** Describe a local model selection using catalog metadata and current document ACLs. */
  function describeLibraries(context: KnowledgeContext, selection: unknown): KnowledgeLibraryManifest {
    if (context.purpose !== 'model' || !modelAllowed(context) || context.botId || !context.ownerId || !context.sessionId || !context.projectId) {
      throw new KnowledgeError('forbidden', '当前会话未获准将知识库用于模型。');
    }
    const libraryIds = idList(selection, '知识库选择', 8);
    const rows = db.prepare(`SELECT d.* FROM json_each(?) AS selected JOIN documents AS d ON d.library_id=selected.value
      WHERE d.deleted=0 ORDER BY selected.key,d.filename,d.id`).iterate(JSON.stringify(libraryIds)) as unknown as Iterable<DocumentRow>;
    const visible = new Set<string>();
    const files: Array<KnowledgeLibraryManifest['files'][number]> = [];
    let truncated = false;
    for (const row of rows) {
      if (!permits(row, context)) continue;
      visible.add(row.library_id);
      if (files.length < 20) {
        files.push({ libraryId: row.library_id, filename: row.filename, version: row.version, authority: row.authority });
      } else {
        truncated = true;
        // A full directory can still leave a selected library unverified.
        if (visible.size === libraryIds.length) break;
      }
    }
    // Only a real empty entity can be selected without a currently readable file.
    for (const id of libraryIds) {
      if (visible.has(id)) continue;
      const parent = libraryRow(id);
      if (parent && visibleLibrary(parent, context) &&
          !db.prepare('SELECT 1 FROM documents WHERE library_id=? AND deleted=0 LIMIT 1').get(id)) visible.add(id);
    }
    if (visible.size !== libraryIds.length) throw new KnowledgeError('not-found', '找不到当前会话可用的知识库。');
    return { libraryIds, files, truncated };
  }
  /** Never interpolate a client filename, unverified ID or path into the store. */
  function sourcePath(id: string, version: number, format: OriginalFormat) {
    if (!hexUuid.test(id) || !Number.isSafeInteger(version) || version < 1) return invalid('无效的原件版本。');
    return file(`originals/${id}/${version}.${format === 'markdown' ? 'md' : 'bin'}`);
  }
  /** Bound allocation before reading and reject hard links as well as canonicalFile's symlinks. */
  function sourceBytes(row: DocumentRow): Buffer {
    try {
      const fd = openSync(sourcePath(row.id, row.version, originalFormat(row.filename)), 'r');
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_KNOWLEDGE_BYTES) throw new Error('invalid original');
        const bytes = Buffer.alloc(stat.size + 1);
        let used = 0;
        while (used < bytes.length) {
          const count = readSync(fd, bytes, used, bytes.length - used, null);
          if (!count) break;
          used += count;
        }
        const content = bytes.subarray(0, used);
        if (used !== stat.size || digest(content) !== row.sha) throw new Error('hash mismatch');
        return content;
      } finally { closeSync(fd); }
    } catch {
      db.prepare('UPDATE documents SET source_error=1 WHERE id=? AND version=?').run(row.id, row.version);
      throw new KnowledgeError('source-unavailable', '文档原文缺失或校验失败。恢复备份后可重建索引。');
    }
  }
  /** Never infer search consent from the existence of an index or a readable preview. */
  function indexedSource(row: DocumentRow) {
    const format = originalFormat(row.filename);
    return format === 'markdown' || (format === 'text' && row.extract_text === 1);
  }
  /** Both text formats require a hash-verified original. */
  function source(row: DocumentRow): string {
    if (!indexedSource(row)) return invalid('此文件只保存原件。');
    if (row.extract_text === 1) return extractOriginalText(originalFormat(row.filename), sourceBytes(row));
    return decoder.decode(sourceBytes(row));
  }
  function publish(id: string, version: number, bytes: Buffer, format: OriginalFormat) {
    const destination = sourcePath(id, version, format);
    const temporary = file(`originals/${id}/${randomUUID()}.tmp`);
    mkdirSync(dirname(destination), { recursive: true });
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, destination);
    } finally { rmSync(temporary, { force: true }); }
    return destination;
  }
  function eraseIndex(id: string) {
    updateFts(() => db.prepare('DELETE FROM phrase_index WHERE section_id IN (SELECT id FROM sections WHERE document_id=?)').run(id));
    db.prepare('DELETE FROM sections WHERE document_id=?').run(id);
  }
  function writeSections(id: string, version: number, content: string, plain = false) {
    const insert = db.prepare('INSERT INTO sections(id,document_id,version,heading_path,start_line,end_line,start_offset,end_offset,terms,text) VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (const section of plain ? splitKnowledgeText(content) : splitKnowledgeMarkdown(content)) {
      const sectionId = digest(`${id}/${version}/${section.startOffset}/${section.endOffset}`).slice(0, 32);
      const terms = knowledgeTerms(`${section.headingPath.join('\n')}\n${section.text}`).join(' ');
      insert.run(sectionId, id, version, JSON.stringify(section.headingPath), section.startLine, section.endLine,
        section.startOffset, section.endOffset, terms, section.text);
      updateFts(() => db.prepare('INSERT INTO phrase_index(section_id,terms) VALUES(?,?)').run(sectionId, terms));
    }
  }
  /** Equal bytes in different formats must not turn an opaque file into an indexed document. */
  function duplicate(context: KnowledgeContext, libraryId: string, sha: string, scope: string, format: OriginalFormat, ignore = '') {
    const rows = db.prepare('SELECT * FROM documents WHERE owner_id=? AND library_id=? AND sha=? AND scope=? AND deleted=0 AND id<>? ORDER BY updated_at DESC,id')
      .iterate(context.ownerId, libraryId, sha, scope, ignore) as unknown as Iterable<DocumentRow>;
    for (const row of rows) if (originalFormat(row.filename) === format) return row;
    return undefined;
  }
  function importDocument(context: KnowledgeContext, input: KnowledgeInput): { document: KnowledgeDocument; duplicate: boolean } {
    if (!manager(context)) throw new KnowledgeError('forbidden', '当前身份无法导入文档。');
    const name = filename(input.filename);
    const bytes = markdownBytes(input.markdown);
    return saveOriginal(context, input, name, bytes, input.markdown);
  }
  /** Preserve the byte stream. Only an explicit boolean can opt plain text into indexing. */
  function importOriginal(context: KnowledgeContext, input: KnowledgeOriginalInput) {
    if (!manager(context)) throw new KnowledgeError('forbidden', '当前身份无法导入原件。');
    if (input.extractText !== undefined && typeof input.extractText !== 'boolean') return invalid('无效的正文提取选项。');
    const original = inspectOriginal(input.filename, input.bytes);
    const body = input.extractText ? extractOriginalText(original.format, original.bytes) : original.markdown;
    return saveOriginal(context, input, original.filename, original.bytes, body);
  }
  /** Publish the file and the catalog row together under the existing writer lock. */
  function saveOriginal(context: KnowledgeContext, input: Omit<KnowledgeInput, 'markdown'>, name: string, bytes: Buffer, body?: string) {
    const format = originalFormat(name);
    const sha = digest(bytes);
    const category = label(input.category ?? '未分类', '分类');
    const tags = JSON.stringify(idList(input.tags ?? [], '标签'));
    const rank = authority(input.authority ?? 'reference');
    let published: string | undefined;
    try {
      return transact(() => {
        const libraryId = library(context, input.libraryId ?? context.libraryIds?.[0] ?? 'default');
        const parent = libraryRow(libraryId);
        const scope = input.scope === undefined && parent ? parent.scope : JSON.stringify(scopeFor(input.scope, context));
        const existing = duplicate(context, libraryId, sha, scope, format);
        if (existing) return { document: serialize(existing, context), duplicate: true };
        const id = randomUUID();
        published = publish(id, 1, bytes, format);
        const plain = format === 'text' && body !== undefined;
        db.prepare(`INSERT INTO documents(id,owner_id,filename,library_id,category,tags,scope,authority,active,version,revision,sha,updated_at,extract_text)
          VALUES(?,?,?,?,?,?,?,?,1,1,1,?,?,?)`).run(id, context.ownerId, name, libraryId, category, tags, scope, rank, sha, clock(), Number(plain));
        if (plain && !permits(find(id)!, context)) throw new KnowledgeError('not-found', '找不到可提取的文档。');
        if (body !== undefined) writeSections(id, 1, body, plain);
        return { document: serialize(find(id)!, context), duplicate: false };
      });
    } catch (error) { if (published) rmSync(published, { force: true }); throw error; }
  }
  function update(context: KnowledgeContext, id: string, patch: KnowledgeUpdate): KnowledgeDocument {
    return updateDocument(context, id, patch);
  }
  /** Replace bytes on the same ID without letting metadata-only patches change the storage type. */
  function replaceOriginal(context: KnowledgeContext, id: string, input: Replacement) {
    if (!Number.isSafeInteger(input.expectedRevision)) return invalid('请指定要替换的原件修订号。');
    if (input.extractText !== undefined && typeof input.extractText !== 'boolean') return invalid('无效的正文提取选项。');
    return updateDocument(context, id, { expectedRevision: input.expectedRevision }, input);
  }
  /** Rebuild exactly one owned original. Changing consent invalidates old citations and tickets. */
  function rebuildText(context: KnowledgeContext, id: string, input: { expectedRevision: number; extractText: boolean }) {
    if (!Number.isSafeInteger(input.expectedRevision) || typeof input.extractText !== 'boolean') return invalid('请指定原件修订号和正文提取选项。');
    const row = owned(id, context);
    if (input.extractText && !permits(row, context)) throw new KnowledgeError('not-found', '找不到可提取的文档。');
    if (input.expectedRevision !== row.revision) throw new KnowledgeError('conflict', '文档已更新，请重新加载。');
    if (originalFormat(row.filename) !== 'text') return invalid('仅可重建文本原件。');
    return updateDocument(context, id, { expectedRevision: input.expectedRevision },
      { filename: row.filename, bytes: sourceBytes(row), expectedRevision: input.expectedRevision, extractText: input.extractText }, true);
  }
  /** An old reference must expire when the bytes or the interpretation of a file changes. */
  function updateDocument(context: KnowledgeContext, id: string, patch: KnowledgeUpdate, replacement?: Replacement, refresh = false): KnowledgeDocument {
    let published: string | undefined;
    try {
      return transact(() => {
        const row = owned(id, context);
        if (patch.expectedRevision !== undefined && patch.expectedRevision !== row.revision) throw new KnowledgeError('conflict', '文档已更新，请重新加载。');
        if (patch.active !== undefined && typeof patch.active !== 'boolean') return invalid('无效的文档状态。');
        const original = replacement && inspectOriginal(replacement.filename, replacement.bytes);
        const before = originalFormat(row.filename);
        const name = original?.filename ?? (patch.filename === undefined ? row.filename :
          before === 'markdown' ? filename(patch.filename) : inspectOriginal(patch.filename, Buffer.alloc(0)).filename);
        const format = originalFormat(name);
        if (!original && (before !== format || (patch.markdown !== undefined && before !== 'markdown'))) return invalid('请通过替换原件修改文件格式。');
        const bytes = original?.bytes ?? (patch.markdown === undefined ? undefined : markdownBytes(patch.markdown));
        const sha = bytes ? digest(bytes) : row.sha;
        const plain = replacement ? replacement.extractText === true : row.extract_text === 1;
        if (replacement && plain && !permits(row, context)) throw new KnowledgeError('not-found', '找不到可提取的文档。');
        const extracted = original && plain ? extractOriginalText(format, original.bytes) : undefined;
        const changed = sha !== row.sha || before !== format || (bytes !== undefined && Boolean(row.source_error))
          || Number(plain) !== row.extract_text;
        const scope = patch.scope === undefined ? row.scope : JSON.stringify(scopeFor(patch.scope, context));
        const libraryId = patch.libraryId === undefined ? row.library_id : library(context, patch.libraryId);
        if ((changed || scope !== row.scope || libraryId !== row.library_id) && duplicate(context, libraryId, sha, scope, format, id)) {
          throw new KnowledgeError('duplicate', '目标知识库和作用域已存在相同内容。');
        }
        const version = row.version + Number(changed);
        const category = patch.category === undefined ? row.category : label(patch.category, '分类');
        const tags = patch.tags === undefined ? row.tags : JSON.stringify(idList(patch.tags, '标签'));
        const rank = patch.authority === undefined ? row.authority : authority(patch.authority);
        const active = patch.active === undefined ? row.active : Number(patch.active);
        if (changed) published = publish(id, version, bytes!, format);
        if (changed || refresh) {
          eraseIndex(id);
          if (format === 'markdown') writeSections(id, version, original?.markdown ?? patch.markdown!);
          else if (extracted !== undefined) writeSections(id, version, extracted, true);
        }
        db.prepare(`UPDATE documents SET filename=?,library_id=?,category=?,tags=?,scope=?,authority=?,active=?,version=?,
          revision=revision+1,sha=?,updated_at=?,source_error=?,extract_text=? WHERE id=?`)
          .run(name, libraryId, category, tags, scope, rank, active, version, sha, clock(), changed ? 0 : row.source_error, Number(plain), id);
        return serialize(find(id)!, context);
      });
    } catch (error) { if (published) rmSync(published, { force: true }); throw error; }
  }
  function removeFiles(id: string): boolean {
    if (!hexUuid.test(id)) return false;
    try {
      const directory = file(`originals/${id}`);
      const names = readdirSync(directory, { withFileTypes: true });
      for (const entry of names) {
        if (entry.isFile() && /^(?:\d+\.(?:md|bin)|[a-f0-9-]+\.tmp)$/.test(entry.name)) rmSync(file(`originals/${id}/${entry.name}`), { force: true });
      }
      return true;
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  }
  function cleanupDeleted() {
    for (const row of db.prepare('SELECT id FROM documents WHERE deleted=1').all()) {
      const id = row.id;
      if (typeof id === 'string' && removeFiles(id)) db.prepare('DELETE FROM documents WHERE id=? AND deleted=1').run(id);
    }
  }
  function remove(context: KnowledgeContext, id: string, expectedRevision?: number): { cleanupPending: boolean } {
    transact(() => {
      const row = owned(id, context);
      if (expectedRevision !== undefined && row.revision !== expectedRevision) throw new KnowledgeError('conflict', '文档已更新，请重新加载。');
      db.prepare('UPDATE documents SET active=0,deleted=1 WHERE id=?').run(id);
      eraseIndex(id);
    });
    const cleaned = removeFiles(id);
    if (cleaned) db.prepare('DELETE FROM documents WHERE id=? AND deleted=1').run(id);
    return { cleanupPending: !cleaned };
  }
  function preview(context: KnowledgeContext, id: string) {
    const row = find(id);
    if (!row || originalFormat(row.filename) !== 'markdown' || (!canManage(row, context) && !permits(row, context))) return null;
    return { document: serialize(row, context), markdown: source(row) };
  }
  /** Resolve exactly the requested current version, never falling back to a newer file. */
  function readOriginal(context: KnowledgeContext, ref: KnowledgeOriginalRef) {
    if (!ref || typeof ref.documentId !== 'string' || !hexUuid.test(ref.documentId) || !Number.isSafeInteger(ref.version)) return null;
    const row = permittedVersion(context, ref.documentId, ref.version);
    if (!row) return null;
    const bytes = sourceBytes(row);
    const current = permittedVersion(context, ref.documentId, ref.version);
    if (!current || current.revision !== row.revision) return null;
    return { document: serialize(current, context), bytes };
  }
  /** Exclude the original byte buffer from all preview responses. */
  function previewOriginal(context: KnowledgeContext, ref: KnowledgeOriginalRef) {
    const original = readOriginal(context, ref);
    if (!original) return null;
    return { document: original.document, ...previewBytes(original.document.format, original.bytes) };
  }
  const tickets = new Map<string, KnowledgeOriginalRef & {
    actor: string; expiresAt: number; revision: number; libraryRevision: number;
  }>();
  /** Bind the opaque handle to the original host context, never to client-provided grants. */
  function ticketActor(context: KnowledgeContext) {
    return JSON.stringify([context.ownerId, context.projectId, context.sessionId, context.botId, context.purpose,
      context.runId, context.libraryIds, context.management, context.allowModelUse, context.allowProjectForBot]);
  }
  /** Short-lived handles contain no path or contents, and are invalidated by a service restart. */
  function issueOriginalTicket(context: KnowledgeContext, ref: KnowledgeOriginalRef) {
    if (!ref || typeof ref.documentId !== 'string' || !hexUuid.test(ref.documentId) || !Number.isSafeInteger(ref.version)) return null;
    const row = permittedVersion(context, ref.documentId, ref.version);
    if (!row) return null;
    const now = clock();
    for (const [id, value] of tickets) if (value.expiresAt <= now) tickets.delete(id);
    if (tickets.size >= 128) tickets.delete(tickets.keys().next().value!);
    const token = randomUUID(), expiresAt = now + 60_000;
    tickets.set(token, { documentId: row.id, version: row.version, revision: row.revision, actor: ticketActor(context),
      libraryRevision: libraryRow(row.library_id)?.revision ?? 0, expiresAt });
    return { token, expiresAt };
  }
  /** Check both current grants and revision history, including a revoke followed by a regrant. */
  function redeemOriginalTicket(context: KnowledgeContext, token: string) {
    const ticket = tickets.get(token);
    if (!ticket || ticket.actor !== ticketActor(context)) return null;
    tickets.delete(token);
    if (ticket.expiresAt <= clock()) return null;
    const row = permittedVersion(context, ticket.documentId, ticket.version);
    if (!row || row.revision !== ticket.revision || (libraryRow(row.library_id)?.revision ?? 0) !== ticket.libraryRevision) return null;
    const result = readOriginal(context, ticket);
    return result && result.document.revision === ticket.revision && ticket.expiresAt > clock() ? result : null;
  }
  function section(id: string): SectionRow | undefined {
    return db.prepare(`SELECT ${sectionFields} FROM sections s WHERE id=?`).get(id) as unknown as SectionRow | undefined;
  }
  function reference(row: DocumentRow, part: SectionRow) {
    return { documentId: row.id, version: row.version, sectionId: part.id, filename: row.filename,
      libraryId: row.library_id, category: row.category, headingPath: JSON.parse(part.heading_path) as string[],
      startLine: part.start_line, endLine: part.end_line, startOffset: part.start_offset, endOffset: part.end_offset,
      sha256: row.sha, authority: row.authority };
  }
  /** Resolve a document version only while it is permitted for the caller. */
  function permittedVersion(context: KnowledgeContext, documentId: string, version: number): DocumentRow | undefined {
    const row = find(documentId);
    return row && row.version === version && permits(row, context) ? row : undefined;
  }
  /** One hop only. Each citation needs a separate read with fresh host authority. */
  function related(context: KnowledgeContext, origin: DocumentRow, part: SectionRow, original: string,
    eligible?: ReadonlyMap<string,DocumentRow>): KnowledgeHit['related'] {
    const links: KnowledgeHit['related'] = [];
    for (const relation of ['previous', 'next'] as const) {
      const order = relation === 'previous' ? '< ? ORDER BY start_offset DESC' : '> ? ORDER BY start_offset ASC';
      const id = db.prepare(`SELECT id FROM sections WHERE document_id=? AND version=? AND start_offset ${order} LIMIT 1`)
        .get(part.document_id, part.version, part.start_offset)?.id;
      if (typeof id === 'string') links.push({ relation, documentId: part.document_id, version: part.version, sectionId: id });
    }
    if (originalFormat(origin.filename) !== 'markdown' || !part.text.includes('[')) return links;
    const targets = navigationTargets(original,part.start_offset,part.end_offset);
    const seen = new Set<string>();
    let budget = 16;
    /** Only read a target after the same library and current caller grants resolve it unambiguously. */
    function resolveTarget(filename: string, heading: string) {
      const rows = db.prepare('SELECT id FROM documents WHERE library_id=? AND filename=? AND deleted=0')
        .iterate(origin.library_id,filename);
      let target: DocumentRow | undefined;
      for (const row of rows) {
        const doc = typeof row.id === 'string' ? find(row.id) : undefined;
        if (!doc || (eligible && eligible.get(doc.id)?.version !== doc.version) || !permits(doc,context)) continue;
        if (target) { target = undefined; break; }
        target = doc;
      }
      if (!target || target.id === origin.id) return;
      let body: string;
      try { body = source(target); } catch { return; }
      const anchor = uniqueAnchor(body,heading);
      if (!anchor) return;
      const id = digest(`${target.id}/${target.version}/${anchor.startOffset}/${anchor.endOffset}`).slice(0,32);
      const verified = section(id);
      if (!verified || verified.document_id !== target.id || verified.version !== target.version ||
          verified.text !== anchor.text || verified.start_offset !== anchor.startOffset || verified.end_offset !== anchor.endOffset) return;
      return {id,target,anchor,outgoing:navigationTargets(body,anchor.startOffset,anchor.endOffset)};
    }
    /** Inspect a bounded set of edges only to reject cycles. Never return transitive targets. */
    function acyclic(outgoing: typeof targets, path: Set<string>): boolean {
      for (const edge of outgoing) {
        if (path.has(edge.filename) || path.size >= 5 || --budget < 0) return false;
        const next = resolveTarget(edge.filename,edge.heading);
        if (next && !acyclic(next.outgoing,new Set([...path,edge.filename]))) return false;
      }
      return true;
    }
    for (const {filename,heading} of targets) {
      if (seen.size >= 4 || --budget < 0) break;
      if (filename === origin.filename) continue;
      const resolved = resolveTarget(filename,heading);
      if (!resolved || seen.has(resolved.id) || !acyclic(resolved.outgoing,new Set([origin.filename,filename]))) continue;
      const {id,target,anchor} = resolved;
      seen.add(id);
      links.push({relation:'reference',documentId:target.id,version:target.version,sectionId:id,
        filename:target.filename,headingPath:anchor.headingPath,startLine:anchor.startLine,endLine:anchor.endLine});
    }
    return links;
  }
  /** Recheck the original and its current grants at handoff, including changes outside SQLite. */
  function canReadDocumentVersion(context: KnowledgeContext, citation: Pick<KnowledgeCitation, 'documentId' | 'version'>): boolean {
    const row = permittedVersion(context, citation.documentId, citation.version);
    if (!row || !indexedSource(row)) return false;
    try { sourceBytes(row); return true; } catch { return false; }
  }
  function read(context: KnowledgeContext, citation: KnowledgeCitation) {
    if (!citation || typeof citation.documentId !== 'string' || typeof citation.sectionId !== 'string' || !Number.isSafeInteger(citation.version)) return null;
    const row = permittedVersion(context, citation.documentId, citation.version);
    if (!row || !indexedSource(row)) return null;
    const part = section(citation.sectionId);
    if (!part || part.document_id !== row.id || part.version !== row.version) return null;
    const original = source(row);
    const text = original.slice(part.start_offset, part.end_offset);
    if (text !== part.text) return null;
    const result = { ...reference(row, part), text, related: related(context,row,part,original) };
    noteUse(context, [result]);
    return result;
  }
  function noteUse(context: KnowledgeContext, citations: readonly KnowledgeCitation[]) {
    const { sessionId, runId } = context;
    if (context.purpose !== 'model' || !sessionId || !runId || citations.length === 0) return;
    transact(() => {
      const insert = db.prepare('INSERT OR IGNORE INTO knowledge_use VALUES(?,?,?,?,?,?)');
      const now = clock();
      for (const ref of citations) insert.run(sessionId, runId, ref.documentId, ref.version, ref.sectionId, now);
    });
  }
  function matchingRows(ids: string, terms: string[]): SectionRow[] {
    if (keywordMode() === 'fts5') {
      const pattern = terms.map(term => `"${term}"`).join(' OR ');
      try {
        return db.prepare(`SELECT ${sectionFields} FROM phrase_index f JOIN sections s ON f.section_id=s.id JOIN documents d ON d.id=s.document_id
          WHERE phrase_index MATCH ? AND ${selectedIds} AND ${activeVersion}`).all(pattern, ids) as unknown as SectionRow[];
      } catch { markKeyword(false); }
    }
    return db.prepare(`SELECT ${sectionFields} FROM sections s JOIN documents d ON d.id=s.document_id
      WHERE ${selectedIds} AND ${activeVersion}`).all(ids) as unknown as SectionRow[];
  }
  function pending(ids: string, model: KnowledgeEmbedder, limit: number): SectionRow[] {
    // Three disjoint index ranges avoid inspecting every current embedding's length on a warm query.
    // Payload changes mark bucket_revision dirty, so the bounded migration validates those separately.
    const ranges = ['IS NULL','< ?','> ?'].map(condition=>`
        SELECT s.id FROM granted g CROSS JOIN sections s INDEXED BY knowledge_model_queue
        WHERE s.document_id=g.id AND s.vector_model ${condition}`).join(' UNION ALL ');
    return db.prepare(`WITH granted AS MATERIALIZED (SELECT value AS id FROM json_each(?)),
      due AS (${ranges})
      SELECT ${sectionFields} FROM due CROSS JOIN sections s CROSS JOIN documents d
      WHERE s.id=due.id AND d.id=s.document_id AND ${activeVersion} ORDER BY d.updated_at DESC,s.start_offset,s.id LIMIT ?`)
      .all(ids,model.id,model.id,limit) as unknown as SectionRow[];
  }
  async function writeVectors(context: KnowledgeContext, sections: SectionRow[], model: KnowledgeEmbedder): Promise<number> {
    let indexed = 0;
    let remaining = Math.min(128,Math.max(32,sections.length * 4));
    try {
      for (let offset = 0; offset < sections.length; offset += 4) {
        if (closed) return indexed;
        const batch = sections.slice(offset, offset + 4).filter(part => {
          const row = find(part.document_id);
          if (!row || row.version !== part.version || !permits(row, context)) return false;
          try { source(row); return true; } catch { return false; }
        });
        if (!batch.length) continue;
        const plans: Array<{part:SectionRow; windows:Array<{input:string; start:number; end:number}>}> = [];
        for (const part of batch) {
          const headings: string[] = JSON.parse(part.heading_path);
          const windows = model.passages ? await model.passages(part.text,headings)
            : [{input:headings.join(' / ') + '\n' + part.text,start:0,end:part.text.length}];
          if (!windows.length || windows.length > 32) throw Error('Invalid passage count');
          if (windows.length > remaining) break;
          const row = find(part.document_id);
          if (closed || !row || row.version !== part.version || !permits(row,context)) continue;
          remaining -= windows.length;
          plans.push({part,windows});
        }
        if (!plans.length) break;
        const input = plans.flatMap(plan => plan.windows.map(w => w.input));
        const result = await model.embed(input,'passage');
        if (closed) return indexed;
        if (result.length !== input.length) throw new Error('invalid embedding count');
        const vectors = result.map(item => normalizeVector(item, model.dimensions));
        const signatures = vectors.length >= 16 ? await parallelKeys(vectors) : undefined;
        if (closed) return indexed;
        indexed += transact(() => {
          const store = db.prepare('UPDATE sections SET vector_model=?,embedding=? WHERE id=? AND document_id=? AND version=?');
          const clear = db.prepare('DELETE FROM knowledge_windows WHERE section_id=?');
          const insert = db.prepare('INSERT INTO knowledge_windows VALUES(?,?,?,?)');
          let cursor = 0;
          return plans.reduce((count, {part,windows}) => {
            const first = cursor;
            cursor += windows.length;
            const row = find(part.document_id);
            if (!row || row.version !== part.version || !permits(row, context)) return count;
            const updated = store.run(model.id,new Uint8Array(vectors[first]!.buffer),part.id,part.document_id,part.version);
            if (!updated.changes) return count;
            clear.run(part.id);
            // Keep one real vector in the existing column. Only split sections need the auxiliary rows.
            if (windows.length > 1) windows.forEach((w,i) =>
              insert.run(part.id,w.start,w.end,i ? new Uint8Array(vectors[first+i]!.buffer) : null));
            buckets.replace(part,model,windows.map((window,i)=>({
              slot:windows.length === 1 ? -1 : window.start,vector:vectors[first+i]!,
            })),signatures?.slice(first,cursor));
            return count + 1;
          }, 0);
        });
        if (!remaining) break;
      }
      if (indexed) vectorState = 'ready';
    } catch { vectorState = 'model-error'; }
    return indexed;
  }
  function availability(): boolean {
    if (!embedder) return false;
    const available = embedder.availability?.();
    if (available === 'model-missing' || available === 'model-error') {
      vectorState = available;
      return false;
    }
    if (vectorState === 'model-missing' || vectorState === 'model-error') vectorState = 'pending';
    return true;
  }
  async function index(context: KnowledgeContext, limit?: number, filters: KnowledgeSearchOptions = {}): Promise<{ indexed: number; status: KnowledgeStatus }> {
    if (!modelAllowed(context) || !availability() || !embedder) return { indexed: 0, status: status() };
    if (activeIndex) {
      await activeIndex;
      return { indexed: 0, status: status() };
    }
    const ids = JSON.stringify(authorized(context, filters).map(row => row.id));
    const sections = pending(ids, embedder, cap(limit, 24, 128));
    const upgrading=buckets.pending(ids,embedder);
    if (upgrading) transact(()=>buckets.migrate(ids,embedder));
    if (!sections.length) {
      const incomplete = upgrading && (buckets.pending(ids,embedder) || pending(ids,embedder,1).length>0);
      return { indexed:0, status: incomplete ? {...status(),vector:'pending',degraded:true} : status() };
    }
    // Overlap local file verification with indexing. Never block keyword-only operation on it.
    void reranker?.warm?.().catch(()=>{});
    activeIndex = writeVectors(context, sections, embedder);
    try { return { indexed: await activeIndex, status: status() }; }
    finally { activeIndex = undefined; }
  }
  function keywordScore(part: SectionRow, terms: string[], name: string): number {
    const inSection = new Set(part.terms.split(' '));
    const inFilename = new Set(knowledgeTerms(name));
    if (terms.some(term => term.startsWith('zqid') && !inSection.has(term) && !inFilename.has(term))) return 0;
    let found = 0;
    let possible = 0;
    for (const term of terms) {
      const weight = term.startsWith('zqid') ? 3 : 1;
      possible += weight;
      if (inSection.has(term) || inFilename.has(term)) found += weight;
    }
    const score = possible > 0 ? found / possible : 0;
    return score >= 0.4 ? score : 0;
  }
  async function search(context: KnowledgeContext, query: string, options: KnowledgeSearchOptions = {}): Promise<{ hits: KnowledgeHit[]; status: KnowledgeStatus }> {
    if (typeof query !== 'string') return invalid('查询必须为文本。');
    const needle = query.trim().slice(0, 4096);
    const terms = knowledgeTerms(needle).slice(0, 48);
    let queries: Float32Array[] | undefined;
    let focusVector: Float32Array | undefined;
    const docs = authorized(context, options);
    const retrieveVector = !options.keywordOnly && terms.length && docs.length && availability() && embedder;
    if (retrieveVector && embedder) {
      await index(context, 8, options);
      if (!closed && vectorState !== 'model-error') {
        try {
          const { recall, focus } = retrievalQueries(needle, terms);
          const inputs = focus ? [...recall, focus] : recall;
          const vectors = await embedder.embed(inputs, 'query');
          if (vectors.length !== inputs.length) throw new Error('invalid query embedding count');
          const normalized = vectors.map(vector => normalizeVector(vector, embedder.dimensions));
          if (focus) focusVector = normalized.pop();
          queries = normalized;
          vectorState = 'ready';
        } catch { vectorState = 'model-error'; }
      }
    }
    const exact = exactLookup(needle,terms);
    const interaction = queries && !exact ? reranker : undefined;
    let primary: ReturnType<KnowledgeAlignment["prepare"]>;
    let compare: ReturnType<KnowledgeAlignment['prepare']>;
    let evidence: Awaited<ReturnType<typeof prepareEvidence>>;
    if (queries && !exact && embedder?.calibration === 'local-e5' && embedder.alignment) {
      try {
        const basis = await embedder.alignment(embedder.id);
        if (basis?.modelId === embedder.id) {
          if(interaction)primary=basis.prepare([queries[0]!]);
          compare = basis.prepare(focusVector ? [...queries,focusVector] : queries,Boolean(focusVector));
          if (!interaction && compare && queries.length === 2) evidence = await prepareEvidence(embedder,basis,needle,terms,queries,evidenceVectors);
        }
      } catch { /* Optional calibration failures leave the original cosine and confidence gates intact. */ }
    }
    if (closed) throw new KnowledgeError('closed', '知识库已关闭。');
    // Authorization, current version, and enabled state may change during local inference.
    const eligible = new Map(authorized(context, options).map(row => [row.id, row]));
    if (!terms.length || !eligible.size) return { hits: [], status: { ...status(), mode: 'keyword' } };
    const ids = JSON.stringify([...eligible.keys()]);
    type Ranked = { part: SectionRow; row: DocumentRow; phrase: number; similarity: number; focus?: number; topic?: number; subject?: number; background?: number; span?: PassageScore['span'] };
    const ranked = new Map<string, Ranked>();
    const coarse = semanticPool(), expanded = semanticPool();
    const literals = literalQuery(needle);
    const semanticFirst = Boolean(queries && !exact);
    if (!semanticFirst) {
      // FTS is an explicit control, an identifier lookup or a disclosed fallback, never natural-language admission.
      const nameIds = [...eligible.values()].filter(row => {
        const filenameTerms = knowledgeTerms(row.filename);
        return terms.some(term => filenameTerms.includes(term));
      }).map(row => row.id);
      const candidates = matchingRows(ids, terms);
      if (nameIds.length) {
        const matched = new Set(candidates.map(part => part.id));
        const names = db.prepare(`SELECT s.id FROM sections s JOIN documents d ON d.id=s.document_id
          WHERE ${selectedIds} AND ${activeVersion}`).iterate(JSON.stringify(nameIds));
        for (const {id} of names) {
          if (typeof id !== 'string' || matched.has(id)) continue;
          const part = section(id);
          if (part) candidates.push(part);
        }
      }
      for (const part of candidates) {
        const row = eligible.get(part.document_id);
        if (!row) continue;
        if (literals.values.length && !literals.matches(part.text + '\n' + row.filename)) continue;
        const phrase = Math.max(literals.values.length ? 0.65 : 0,keywordScore(part,terms,row.filename));
        if (phrase) ranked.set(part.id,{part,row,phrase,similarity:0});
      }
    }
    let pendingVectors = false;
    let minimum = 1;
    let supportFloor: number | undefined;
    const revised = new Map<string,number>();
    if (queries && embedder) {
      const model = embedder;
      minimum = typeof model.minSimilarity === 'number' ? model.minSimilarity : model.minSimilarity(needle);
      pendingVectors = buckets.pending(ids,model) || pending(ids,model,1).length > 0;
      const calibrate = semanticFirst && !pendingVectors && queries.length === 2 && model.calibration === 'local-e5';
      const peaks = new Map<string,number[]>();
      const topics = new Map<string,number>();
      const near = new Map<string,PassageScore>();
      const pool = semanticPool(), alignedNear=semanticPool();
      const rows = buckets.candidates(ids,model,focusVector ? [...queries,focusVector] : queries,
        exact ? [...ranked.keys()] : undefined);
      // Buffer only the bounded shortlist after current-version and access checks.
      const index = kernelFor('index');
      const views = focusVector ? [...queries,focusVector] : queries;
      const records = Array.from(rows);
      const selected = records.filter(item => typeof item.document_id === 'string' && eligible.has(item.document_id)
        && typeof item.id === 'string' && (!exact || ranked.has(item.id))
        && item.vector instanceof Uint8Array && item.vector.byteLength === model.dimensions * 4);
      const scoresByRow = new Map<typeof records[number],Float64Array>();
      if (index && selected.length && views.length && views.length <= 16) {
        const values = index.dotBatch(selected.map(item => item.vector as Uint8Array),views);
        if (values.length !== selected.length * views.length) throw Error('Invalid vector batch result');
        selected.forEach((item,offset) => scoresByRow.set(item,values.subarray(offset*views.length,(offset+1)*views.length)));
      }
      for (const record of records) {
        const {id,document_id:document,heading_path:heading,vector:bytes,start_offset:start,end_offset:end} = record;
        if (typeof id !== 'string' || typeof document !== 'string' || typeof heading !== 'string') continue;
        const row = eligible.get(document);
        if (!row || (exact && !ranked.has(id))) continue;
        if (!(bytes instanceof Uint8Array) || bytes.length !== model.dimensions * 4) { pendingVectors = true; continue; }
        const batch = scoresByRow.get(record);
        const scores = queries.map((vector,position) => batch ? batch[position]! : vectorSimilarity(bytes,vector));
        const raw = Math.max(...scores);
        if (!Number.isFinite(raw) || raw > 1.001) { pendingVectors = true; continue; }
        const aligned = calibrate && evidence ? evidence.forward(bytes) : compare?.(bytes);
        const topic = aligned?.topic;
        if (topic !== undefined) topics.set(row.sha,Math.max(topics.get(row.sha) ?? -1,topic));
        const similarity = aligned ? Math.max(raw,...aligned.corrected.slice(0,queries.length)) : raw;
        if (!interaction && !calibrate && similarity < minimum) continue;
        const focus = focusVector && (batch ? batch[queries.length] : vectorSimilarity(bytes,focusVector));
        const span = typeof start === 'number' && typeof end === 'number' ? {start,end} : undefined;
        const candidate = {id,document,heading,similarity,focus,span,topic,subject:aligned?.subject,background:aligned?.background};
        // The cross-encoder owns admission. Never discard a hard positive at the old cosine gate.
        if (interaction) {
          coarse.offer({...candidate,topic:primary?.(bytes)?.topic ?? topic});
          expanded.offer(candidate);
          continue;
        }
        if (calibrate) {
          const shared = Math.min(...scores);
          if (focus !== undefined) scores.push(focus);
          const prior = peaks.get(row.sha);
          peaks.set(row.sha,prior ? scores.map((value,i) => Math.max(value,prior[i]!)) : scores);
          if (shared >= minimum - 0.025 && shared > (near.get(row.sha)?.similarity ?? 0)) {
            near.set(row.sha,{...candidate,similarity:shared});
          }
        }
        if (similarity >= minimum) pool.offer(candidate);
        else if (calibrate && topic !== undefined && topic >= 0.27 && similarity >= minimum-0.03) alignedNear.offer(candidate);
      }
      if (!interaction) {
        const support = calibrate && !pendingVectors ? semanticEvidence(peaks,minimum) : {};
        const recovered = support.supported && near.get(support.supported);
        if (recovered) pool.offer(recovered);
        const confidence = topicSupport(topics,Boolean(calibrate && evidence));
        if (calibrate && evidence && !pendingVectors) supportFloor = confidence?.floor;
        if(confidence && !pendingVectors && topics.size>=8 && compare){
          for(const item of alignedNear.shortlist().slice(0,8)){
            const part=section(item.id);
            if(!part||item.topic===undefined||item.topic<confidence.leader-0.10)continue;
            const body=item.span?part.text.slice(item.span.start,item.span.end):part.text;
            if(translationEvidence(needle,body,item.topic,item.similarity,minimum,confidence.floor))pool.offer(item);
          }
          for(const item of pool.shortlist().slice(0,16)){
            if(item.topic===undefined||item.topic<confidence.leader-0.10)continue;
            const part=section(item.id);
            if(!part)continue;
            const body=item.span?part.text.slice(item.span.start,item.span.end):part.text;
            const boost=translationEvidence(needle,body,item.topic,item.similarity,minimum,confidence.floor);
            if(boost)revised.set(item.id,Math.min(1,item.topic+boost));
          }
        }
        if (!support.ambiguous || confidence?.separated || revised.size) for (const candidate of pool.shortlist()) {
          const {id,document,span,similarity,focus,topic} = candidate;
          if (confidence && (topic === undefined || topic < confidence.floor || topic < confidence.leader - 0.14)) continue;
          const row = eligible.get(document);
          const part = section(id);
          if (!row || !part || part.version !== row.version || part.document_id !== row.id || !permits(row,context)) continue;
          if (span && (span.start < 0 || span.end <= span.start || span.end > part.text.length)) { pendingVectors = true; continue; }
          const body = span ? part.text.slice(span.start,span.end) : part.text;
          if (semanticFirst && !coherentEvidence(body,terms)) continue;
          const phrase = semanticFirst ? keywordScore(part,terms,row.filename) : ranked.get(id)?.phrase ?? 0;
          const short = supportFloor !== undefined && body.length <= 240;
          // A short tail of one long document is not an independent comparison set.
          // Use the same distinct-source minimum as the translation correction.
          const calibrated = short && topics.size >= 8
            ? {subject:candidate.subject,background:candidate.background} : {};
          ranked.set(id,{part,row,phrase,similarity,focus,...calibrated,
            topic:short ? topic : revised.get(id)??topic,span:semanticFirst ? span : undefined});
        }
      }
    }
    const originals = new Map<string, string | null>();
    /** Only score current original text. Links cannot override a filter, a version or a source mismatch. */
    function verified(row: DocumentRow,part: SectionRow) {
      if (eligible.get(row.id)?.version !== part.version || row.id !== part.document_id || !permittedVersion(context,row.id,row.version)) return;
      if (!originals.has(row.id)) {
        try { originals.set(row.id,source(row)); } catch { originals.set(row.id,null); }
      }
      const original = originals.get(row.id);
      return original != null && original.slice(part.start_offset,part.end_offset) === part.text ? original : undefined;
    }
    // Never infer on an unchecked source. A cached vector is not a grant, and a model await can revoke one.
    let ordered: {item:Ranked;score:number}[] = [];
    let rankError = false;
    if (interaction) {
      // One strongest window per section. Give documents a first turn before
      // spending spare slots on other headings from the same original.
      const documents = new Set<string>();
      // Round-robin union: a compact auxiliary query must never crowd out the
      // original multilingual question. Both channels contribute before truncation.
      const sorted = (pool:ReturnType<typeof semanticPool>)=>pool.shortlist().sort((a,b)=>
        (b.topic??b.similarity)-(a.topic??a.similarity));
      const plain=sorted(coarse),extra=sorted(expanded);
      const all:PassageScore[]=[];
      const seen=new Set<string>();
      for(let i=0;i<Math.max(plain.length,extra.length);i++){
        for(const item of [plain[i],extra[i]]) if(item&&!seen.has(item.id)){
          seen.add(item.id);
          all.push(item);
        }
      }
      const first = all.filter(c=>{
        if (documents.has(c.document)) return false;
        documents.add(c.document);
        return true;
      });
      const pairs:{item:Ranked;body:string}[] = [];
      for (const c of [...first,...all.filter(x=>!first.includes(x))]) {
        if (pairs.length>=maxPairs) break;
        const row=eligible.get(c.document),part=section(c.id);
        if (!row || !part || row.id!==part.document_id || part.version!==row.version ||
            !permits(row,context) || verified(row,part)===undefined) continue;
        const {span,similarity}=c;
        if (span && (!Number.isInteger(span.start)||!Number.isInteger(span.end)||span.start<0||
            span.end<=span.start||span.end>part.text.length)) { pendingVectors=true;continue; }
        const body=span?part.text.slice(span.start,span.end):part.text;
        if (body.trim()) pairs.push({item:{row,part,span,similarity,phrase:0},body});
      }
      try { ordered=await rerankPairs(interaction,needle,pairs); }
      catch { rankError=true; } // Do not silently replace rejected evidence with unverified hits.
      finally { originals.clear(); }
      if (closed) throw new KnowledgeError('closed','知识库已关闭。');
      const current=new Map(authorized(context,options).map(row=>[row.id,row]));
      for(const [id,row] of eligible) if(current.get(id)?.revision!==row.revision) eligible.delete(id);
    } else {
      if (evidence && supportFloor !== undefined) {
        let remaining = 12;
        for (const [id,item] of ranked) {
          const {part,row,span,topic,similarity} = item;
          const body = span ? part.text.slice(span.start,span.end) : part.text;
          if (body.length > 240) continue;
          if (remaining <= 0 || topic === undefined || verified(row,part) === undefined) { ranked.delete(id); continue; }
          remaining--;
          let reverse: number | undefined;
          try { reverse = await evidence.reverse(body); }
          catch { pendingVectors = true; }
          finally { originals.clear(); }
          if (closed) throw new KnowledgeError('closed','知识库已关闭。');
          if (reverse === undefined) { ranked.delete(id); pendingVectors = true; continue; }
          // The reverse pass can reduce an existing cross-script margin, never grant one without independent sources.
          const translation = revised.has(id) ? translationEvidence(needle,body,(topic+reverse)/2,similarity,minimum,supportFloor) : 0;
          item.topic = corroboratedTopic(topic,reverse,translation,item.subject,item.background);
          if (item.topic === undefined) ranked.delete(id);
        }
        const current = new Map(authorized(context,options).map(row=>[row.id,row]));
        for (const [id,row] of eligible) if (current.get(id)?.revision !== row.revision) eligible.delete(id);
        for (const [id,item] of ranked) if (!eligible.has(item.row.id)) ranked.delete(id);
      }
      ordered = rerankKnowledge(ranked.values(),terms,needle,minimum,({row}) =>
        (matchesProject(readScope(row),context) ? 0.045 : 0) + (row.authority === 'authoritative' ? 0.025 : 0), semanticFirst);
    }
    // Restrict late pooling to four already admitted windows. Never turn a weak document into a new hit.
    if (!interaction && semanticFirst && queries && embedder?.lateChunks) {
      const windows = ordered.filter(({item})=>(item.span ? item.span.end-item.span.start : item.part.text.length)>240).slice(0,4);
      for (const {item} of windows) {
        const {part,row,span} = item;
        if (verified(row,part) === undefined) continue;
        const body = span ? part.text.slice(span.start,span.end) : part.text;
        try {
          const chunks = await embedder.lateChunks(body,JSON.parse(part.heading_path));
          if (closed) throw new KnowledgeError('closed','知识库已关闭。');
          if (chunks.length < 2 || chunks.length > 8) continue;
          let best = -Infinity;
          for (const {start,end,vector} of chunks) {
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > body.length ||
                vector.length !== embedder.dimensions || !body.slice(start,end).trim()) continue;
            const bytes = new Uint8Array(vector.buffer,vector.byteOffset,vector.byteLength);
            const aligned = compare?.(bytes);
            const similarity = Math.max(...queries.map(v=>vectorSimilarity(bytes,v)));
            const score = aligned ? 0.8*aligned.topic+0.2*similarity : similarity;
            if (!Number.isFinite(score) || score <= best || score > 1.001) continue;
            best = score;
            item.span = {start:start+(span?.start ?? 0),end:end+(span?.start ?? 0)};
          }
        } catch (error) {
          if (closed) throw error;
          // The existing verified window remains valid if optional late pooling fails.
          pendingVectors = true;
        } finally {
          originals.clear();
        }
      }
      if (windows.length) {
        const current = new Map(authorized(context,options).map(row=>[row.id,row]));
        for (const [id,row] of eligible) if (current.get(id)?.revision !== row.revision) eligible.delete(id);
      }
    }
    // Reuse the validated navigation graph for ranking only. The public related list remains one hop.
    if (!interaction && !exact && !options.keywordOnly && terms.length >= 3 && ordered.length) {
      const boosts = new Map<string,typeof ordered[number]>();
      let edges = 24;
      for (const seed of ordered.slice(0,4)) {
        const initial = seed.item.part;
        const words = new Set(knowledgeTerms(initial.text));
        const covered = terms.filter(term => words.has(term));
        if (covered.length < 2 || covered.length === terms.length || !edges) continue;
        const queue = [{row:seed.item.row,part:initial,depth:0}];
        const visited = new Set([initial.id]);
        while (queue.length && edges > 0) {
          const {row,part,depth} = queue.shift()!;
          const original = verified(row,part);
          if (original === undefined) continue;
          for (const link of related(context,row,part,original,eligible)) {
            if (!edges) break;
            edges--;
            if (visited.has(link.sectionId)) continue;
            const target = eligible.get(link.documentId);
            const next = section(link.sectionId);
            if (!target || target.library_id !== row.library_id || target.version !== link.version || !next || verified(target,next) === undefined) continue;
            // An adjacent chapter must share a parent heading. Mere proximity never supplies evidence.
            if (link.relation !== 'reference') {
              const parent = JSON.parse(part.heading_path)[0];
              if (!parent || parent !== JSON.parse(next.heading_path)[0]) continue;
            }
            visited.add(next.id);
            if (depth === 0 && queue.length < 3) queue.push({row:target,part:next,depth:1});
            const targetWords = new Set(knowledgeTerms(next.text));
            const matches = terms.filter(term=>targetWords.has(term));
            const union = new Set([...covered,...matches]).size;
            if (matches.length < 2 || union <= covered.length || union / terms.length < 0.75 || !coherentEvidence(next.text,terms)) continue;
            const score = Math.round((seed.score + 0.10 * union / terms.length - depth * 0.02)*10000)/10000;
            const previous = boosts.get(next.id);
            if (previous && previous.score >= score) continue;
            const item = ranked.get(next.id) ?? {row:target,part:next,phrase:matches.length/terms.length,similarity:0};
            boosts.set(next.id,{item,score});
          }
        }
      }
      if (boosts.size) {
        for (const [id,boost] of boosts) {
          const existing = ordered.find(entry=>entry.item.part.id === id);
          if (existing) existing.score = Math.max(boost.score,existing.score);
          else ordered.push(boost);
        }
        ordered.sort((a,b)=>b.score-a.score);
      }
    }
    const hits: KnowledgeHit[] = [];
    const limit = cap(options.limit, 6, 12);
    for (const { item, score } of ordered) {
      const { part, row, phrase, similarity } = item;
      if (!eligible.has(row.id)) continue;
      const original = verified(row,part);
      if (original === undefined) continue;
      const span = item.span;
      const body = span ? part.text.slice(span.start,span.end) : part.text;
      // Apply the same veto after every rerank and graph expansion. Literal search remains navigational.
      if (!exact && !options.keywordOnly && queries && !supportsAnswer(needle,body)) {
        // A weak runner-up can mention the right unit for an entirely different entity.
        if (interaction && !hits.length && score === ordered[0]?.score) break;
        continue;
      }
      hits.push({ ...reference(row, part), score, related: related(context,row,part,original),
        ...(span ? {evidence:{startOffset:part.start_offset+span.start,endOffset:part.start_offset+span.end}} : {}),
        match: phrase ? (similarity ? 'hybrid' : 'keyword') : 'semantic', snippet: evidenceSnippet(body, needle, terms) });
      if (hits.length >= limit) break;
    }
    noteUse(context, hits);
    const previous = status();
    return { hits, status: { ...previous, mode: queries ? 'hybrid' : 'keyword',
      ...(interaction ? {reranker:rankError ? 'error' as const : 'ready' as const} : {}),
      vector: pendingVectors ? 'pending' : previous.vector, degraded: previous.degraded || pendingVectors || rankError || [...originals.values()].includes(null) } };
  }
  function rebuild(context: KnowledgeContext): { rebuilt: number; sourceErrors: string[]; status: KnowledgeStatus } {
    if (!manager(context)) throw new KnowledgeError('forbidden', '当前身份无法重建索引。');
    const result = transact(() => {
      db.exec('DELETE FROM sections;');
      try { db.exec(`DROP TABLE IF EXISTS phrase_index; ${ftsSchema}`); markKeyword(true); } catch { markKeyword(false); }
      let rebuilt = 0;
      const sourceErrors: string[] = [];
      for (const row of documentRows()) {
        let markdown: string | undefined;
        try {
          if (indexedSource(row)) markdown = source(row);
          else sourceBytes(row);
        } catch {
          if (canManage(row, context)) sourceErrors.push(row.id);
          continue;
        }
        if (markdown !== undefined) writeSections(row.id, row.version, markdown, row.extract_text === 1);
        db.prepare('UPDATE documents SET source_error=0 WHERE id=?').run(row.id);
        if (markdown !== undefined && canManage(row, context)) rebuilt++;
      }
      return { rebuilt, sourceErrors };
    });
    cleanupDeleted();
    if (availability()) vectorState = 'pending';
    return { ...result, status: status() };
  }
  function listUsage(context: KnowledgeContext): KnowledgeCitation[] {
    if (!context.sessionId || !context.runId || !modelAllowed(context)) return [];
    return db.prepare('SELECT * FROM knowledge_use WHERE session_id=? AND run_id=? ORDER BY used_at,section_id')
      .all(context.sessionId, context.runId).flatMap(item => {
        const row = find(String(item.document_id));
        if (!row || !permits(row, context) || row.version !== item.version) return [];
        return [{ documentId: row.id, version: row.version, sectionId: String(item.section_id) }];
      });
  }
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    closed = true;
    tickets.clear();
    closing = (async () => {
      try { await activeIndex; await embedder?.close?.(); }
      finally { try { await reranker?.close?.(); }
        finally { evidenceVectors.clear(); db.close(); }
      }
    })();
    return closing;
  }
  return { status, list, listLibraries, createLibrary, updateLibrary, removeLibrary, describeLibraries,
    importOriginal, replaceOriginal, rebuildText, readOriginal, previewOriginal, issueOriginalTicket, redeemOriginalTicket,
    importDocument, update, remove, preview, read, canReadDocumentVersion, search, index, rebuild, listUsage, close };
}

export type KnowledgeService = ReturnType<typeof openKnowledge>;
