/** SQLite persistence for chat conversations, turns, module state, full-text search and settings. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalFile } from '../security/policy.ts';
import { createEventBus } from './events.ts';
import { defaultProtectedRoots, defaultShell, inWorkZone, isPlatformAbsolute, isWindows, normalizeProtectedRoots, withProtectedFloor } from '../platform.ts';
import { defaultFeatureFlags, FEATURE_FLAG_NAMES, THINKING_LEVELS, type ChatSettings, type ChatStore, type Conversation, type EventBus, type FeatureFlagName, type FeatureFlags, type SearchHit, type SearchScope, type Turn } from './types.ts';
import { defaultAssistantSettings, patchAssistantSettings } from './assistant-settings.ts';

export { createEventBus };
export type { ReplayableEventBus } from './events.ts';

const cjk = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
const bodyLimit = 200_000;

/** Resolve a file under the runtime directory, creating its parent directories. */
export function runtimeFile(runtime: string, relative: string): string {
  mkdirSync(runtime, { recursive: true });
  const file = canonicalFile(runtime, relative, { write: true });
  mkdirSync(dirname(file), { recursive: true });
  return file;
}

/** Open (or create) <runtime>/chat/chat.sqlite. */
export function openChatStore(runtime: string): ChatStore {
  const db = new DatabaseSync(runtimeFile(runtime, 'chat/chat.sqlite'));
  // Concurrent journal-mode upgrades may return SQLITE_BUSY immediately. Retry with a fresh statement.
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode=WAL');
      break;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!(error instanceof Error) || !('errcode' in error) || error.errcode !== 5 || remaining <= 0) {
        db.close();
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(25, remaining));
    }
  }
  db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, started_at TEXT NOT NULL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS turns_by_conversation ON turns(conversation_id, started_at);
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, json TEXT NOT NULL);
  `);
  const tokenizer = createFts(db);

  const getConv = db.prepare('SELECT json FROM conversations WHERE id = ?');
  const putConv = db.prepare('INSERT INTO conversations (id, updated_at, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, json = excluded.json');
  const getTurnStmt = db.prepare('SELECT json FROM turns WHERE id = ?');
  const putTurn = db.prepare('INSERT INTO turns (id, conversation_id, started_at, json) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json');
  // Match listTurns transcript order before looking at the result, so a newer incomplete turn masks an older done turn.
  const prepareLatestVisibleResults = (single: boolean) => db.prepare(`
    WITH visible AS (
      SELECT MIN(rowid) AS first_id, MAX(rowid) AS latest_id FROM turns
      WHERE CASE WHEN json_valid(json) THEN COALESCE(json_extract(json, '$.hidden'), 0) = 0 ELSE 0 END
        ${single ? 'AND conversation_id = ?' : ''}
      GROUP BY conversation_id
    )
    SELECT conversation_id,
      (SELECT substr(json_extract(first.json, '$.userText'),1,2048) FROM turns AS first
        WHERE first.rowid=visible.first_id AND NOT coalesce(json_extract(first.json,'$.undone'),0)
        AND json_extract(first.json,'$.withdrawnAt') IS NULL) AS opening,
      substr(json_extract(json, '$.userText'),1,2048) AS latest,
      json_extract(json, '$.status') AS status,
      json_extract(json, '$.outcome') AS outcome,
      json_extract(json, '$.verification.state') AS verification,
      json_extract(json, '$.assessment') AS assessment,
      json_extract(json, '$.undone') AS undone,
      json_extract(json, '$.withdrawnAt') AS withdrawn_at
    FROM visible JOIN turns ON turns.rowid=visible.latest_id`);
  const allVisibleResults = prepareLatestVisibleResults(false);
  const oneVisibleResult = prepareLatestVisibleResults(true);
  const delFtsTurn = db.prepare('DELETE FROM chat_fts WHERE turn_id = ?');
  const delFtsTitle = db.prepare("DELETE FROM chat_fts WHERE conversation_id = ? AND turn_id = ''");
  const insFts = db.prepare('INSERT INTO chat_fts (conversation_id, turn_id, at, title, body) VALUES (?, ?, ?, ?, ?)');
  const setFtsTitle = db.prepare('UPDATE chat_fts SET title = ? WHERE conversation_id = ?');

  const titleOf = (id: string) => (parse<Conversation>(getConv.get(id)?.json)?.title ?? '');

  return {
    db,
    listConversations() {
      return db.prepare('SELECT json FROM conversations ORDER BY updated_at DESC').all()
        .map((row) => parse<Conversation>(row.json)).filter((c): c is Conversation => c !== null);
    },
    getConversation(id) { return parse<Conversation>(getConv.get(id)?.json); },
    saveConversation(conversation) {
      const previous = titleOf(conversation.id);
      transaction(db, () => {
        putConv.run(conversation.id, conversation.updatedAt, JSON.stringify(conversation));
        delFtsTitle.run(conversation.id);
        insFts.run(conversation.id, '', conversation.updatedAt, conversation.title, '');
        if (previous !== conversation.title) setFtsTitle.run(conversation.title, conversation.id);
      });
    },
    deleteConversation(id) {
      transaction(db, () => {
        db.prepare('DELETE FROM turns WHERE conversation_id = ?').run(id);
        db.prepare('DELETE FROM chat_fts WHERE conversation_id = ?').run(id);
        db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
      });
    },
    latestVisibleTurnResults(conversationId,assessments,topics) {
      const rows = conversationId === undefined ? allVisibleResults.all() : oneVisibleResult.all(conversationId);
      const results = new Map<string, 'done' | 'error'>();
      for (const row of rows) {
        if (typeof row.conversation_id !== 'string') continue;
        if(topics && typeof row.opening==='string') {
          const latest=!row.undone && !row.withdrawn_at && typeof row.latest==='string' ? row.latest : '';
          topics.set(row.conversation_id,{first:row.opening,latest});
        }
        if(assessments && !row.undone && !row.withdrawn_at && typeof row.assessment==='string'){
          const item=parse<NonNullable<Turn['assessment']>>(row.assessment);
          if(item && typeof item.delivered==='boolean')assessments.set(row.conversation_id,item);
        }
        if (row.status === 'error') results.set(row.conversation_id, 'error');
        if (row.status === 'done' && row.outcome !== 'unconfirmed' && !row.undone && !row.withdrawn_at
          && row.verification !== 'failed' && row.verification !== 'unverified') results.set(row.conversation_id, 'done');
      }
      return results;
    },
    listTurns(conversationId, includeHidden = false) {
      // Imports append in transcript order, and subsequent saves update each row in place.
      return db.prepare('SELECT json FROM turns WHERE conversation_id = ? ORDER BY rowid').all(conversationId)
        .map((row) => parse<Turn>(row.json)).filter((t): t is Turn => t !== null && (includeHidden || !t.hidden));
    },
    getTurn(turnId) { return parse<Turn>(getTurnStmt.get(turnId)?.json); },
    saveTurn(turn) {
      const body = [...(turn.messages?.map(m => m.text) ?? [turn.userText]), ...turn.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : []))].join('\n').slice(0, bodyLimit);
      transaction(db, () => {
        putTurn.run(turn.id, turn.conversationId, turn.startedAt, JSON.stringify(turn));
        delFtsTurn.run(turn.id);
        if (!turn.hidden) insFts.run(turn.conversationId, turn.id, turn.startedAt, titleOf(turn.conversationId), body);
      });
    },
    search(query, limit = 30, scope) { return searchFts(db, tokenizer, query, Math.max(1, Math.min(200, limit)), scope); },
    getState<T>(key: string) { return parse<T>(db.prepare('SELECT json FROM state WHERE key = ?').get(key)?.json); },
    setState(key, value) {
      if (value === undefined) db.prepare('DELETE FROM state WHERE key = ?').run(key);
      else db.prepare('INSERT INTO state (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json').run(key, JSON.stringify(value));
    },
  };
}

function createFts(db: DatabaseSync): 'trigram' | 'unicode61' {
  const columns = 'conversation_id UNINDEXED, turn_id UNINDEXED, at UNINDEXED, title, body';
  const create = (tokenizer: 'trigram' | 'unicode61') => db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS chat_fts USING fts5(" + columns + ", tokenize='" + tokenizer + "')");
  try {
    create('trigram');
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'no such tokenizer: trigram') throw error;
    create('unicode61');
  }
  // Another process may have created the table first. Its tokenizer determines how we search.
  const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'chat_fts' COLLATE NOCASE").get()?.sql;
  if (typeof sql !== 'string' || !/\bUSING\s+fts5\s*\(/i.test(sql)) throw new Error('Expected chat_fts to be an FTS5 table');
  const tokenizer = /,\s*tokenize\s*=\s*['"]?(\w+)/i.exec(sql)?.[1]?.toLowerCase() ?? 'unicode61';
  if (tokenizer === 'trigram' || tokenizer === 'unicode61') return tokenizer;
  throw new Error('Unsupported chat_fts tokenizer: ' + tokenizer);
}

type FtsRow = { conversation_id: string; turn_id: string; at: string; title: string; body: string; snip?: string };

function searchFts(db: DatabaseSync, tokenizer: 'trigram' | 'unicode61', query: string, limit: number, scope?: SearchScope): SearchHit[] {
  const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (terms.length === 0) return [];
  const useMatch = tokenizer === 'trigram' ? terms.every((t) => [...t].length >= 3) : !cjk.test(query);
  let visibility = '';
  const visibilityArgs: string[] = [];
  if (scope) {
    visibility = ' AND conversation_id <> ?';
    visibilityArgs.push(scope.excludeConversationId);
    if (scope.origin !== undefined) {
      visibility += " AND conversation_id IN (SELECT id FROM conversations WHERE json_extract(json, '$.origin') = ?)";
      visibilityArgs.push(scope.origin);
    }
    if (scope.coding) visibility += " AND conversation_id IN (SELECT id FROM conversations WHERE coalesce(json_extract(json, '$.origin'), 'user') = 'user')";
  }
  let rows: FtsRow[];
  if (useMatch) {
    const match = terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(' AND ');
    rows = db.prepare(`SELECT conversation_id, turn_id, at, title, body, snippet(chat_fts, 4, '', '', '…', 24) AS snip
      FROM chat_fts WHERE chat_fts MATCH ?${visibility} ORDER BY rank LIMIT ?`).all(match, ...visibilityArgs, limit) as unknown as FtsRow[];
  } else {
    const where = terms.map(() => "(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')").join(' AND ');
    const args = terms.flatMap((t) => { const like = '%' + t.replace(/[\\%_]/g, (c) => '\\' + c) + '%'; return [like, like]; });
    rows = db.prepare(`SELECT conversation_id, turn_id, at, title, body FROM chat_fts WHERE ${where}${visibility} ORDER BY at DESC LIMIT ?`)
      .all(...args, ...visibilityArgs, limit) as unknown as FtsRow[];
  }
  return rows.map((row) => ({
    conversationId: row.conversation_id,
    turnId: row.turn_id,
    title: row.title,
    snippet: (row.snip && row.snip.trim()) ? oneLine(row.snip) : likeSnippet(row.body || row.title, terms[0]!),
    at: row.at,
  }));
}

function likeSnippet(text: string, term: string): string {
  const index = text.toLowerCase().indexOf(term.toLowerCase());
  if (index < 0) return oneLine(text.slice(0, 80));
  const from = Math.max(0, index - 30);
  const to = Math.min(text.length, index + term.length + 50);
  return (from > 0 ? '…' : '') + oneLine(text.slice(from, to)) + (to < text.length ? '…' : '');
}

function oneLine(text: string): string { return text.replace(/\s+/g, ' ').trim(); }

function parse<T>(json: unknown): T | null {
  if (typeof json !== 'string') return null;
  try { return JSON.parse(json) as T; } catch { return null; }
}

function transaction(db: DatabaseSync, fn: () => void): void {
  db.exec('SAVEPOINT chat_store_write');
  try { fn(); db.exec('RELEASE chat_store_write'); } catch (error) { db.exec('ROLLBACK TO chat_store_write; RELEASE chat_store_write'); throw error; }
}

/** Default command prefixes that run without approval outside "full" mode on Windows. */
export const windowsCommandAllowlist = [
  'git status', 'git diff', 'git log', 'git show', 'git branch', 'ls', 'dir', 'Get-ChildItem', 'Get-Content', 'Select-String',
  'rg', 'cat', 'type', 'node --test', 'npm test', 'npm run test', 'npm run lint', 'npm run build', 'pnpm test', 'pytest',
  'python -m pytest', 'tsc', 'cargo check', 'cargo test', 'go test', 'go build',
  // Changing directory is part of almost every test command; its target is still checked against the protected roots.
  'cd', 'Set-Location', 'pushd', 'popd',
  // Output-only cmdlets commonly piped after a test or listing command.
  'Out-String', 'Format-Table', 'Format-List', 'Select-Object', 'Sort-Object', 'Measure-Object', 'Out-Null',
  'Write-Output', 'Write-Host', 'echo', 'Get-Location', 'pwd', 'Test-Path', 'Get-Date',
];

/** Linux defaults: read-only commands and test runners only. */
export const linuxCommandAllowlist = [
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'pwd', 'echo', 'sort', 'cd',
  'git status', 'git diff', 'git log', 'git show', 'git branch',
  'node --test', 'npm test', 'npm run test', 'pnpm test', 'pytest', 'python -m pytest', 'python3 -m pytest', 'cargo test', 'go test',
];

export const defaultCommandAllowlist = isWindows ? windowsCommandAllowlist : linuxCommandAllowlist;

/** Settings used when settings.json is missing or a field is invalid. */
export function defaultSettings(): ChatSettings {
  return {
    defaultModelId: null, permission: 'auto-edit', thinking: 'medium', theme: 'system', fontSize: 14, sendKey: 'enter',
    shell: defaultShell(), commandAllowlist: [...defaultCommandAllowlist], protectedRoots: defaultProtectedRoots(),
    subagents: { enabled: true, maxParallel: 8, models: {}, agents: {}, verifyGate: true },
    learning: { memory: true, skills: true, review: true, correctionsOnly: false, reviewModelId: null, nudgeInterval: 4, memoryTokenBudget: 1536, requireAudienceApproval: true },
    compaction: { enabled: true, thresholdPercent: 80 },
    steer: { preempt: 'auto', preemptDebounceMs: 400, preemptTimeoutMs: 500, pendingApproval: 'cancel' },
    composer: { whileRunning: 'steer' },
    engine: { shellTimeoutSec: 300, allowNonUtf8Edits: false, postEditTypeCheck: true, fallbackModelId: null, fallbackAfter: 2, turnBudgetTokens: 0 },
    cron: { enabled: true },
    bot: { enabled: false, name: '小衡', persona: '', modelId: null, project: homedir(), channels: [], access: 'read' },
    ...(process.env.HARNESS_DESKTOP === '1' ? { features: defaultFeatureFlags() } : {}),
    assistant: defaultAssistantSettings(),
  };
}

/** Read one feature flag; a settings object without the flag (older file) falls back to the default. */
export function featureEnabled(settings: Pick<ChatSettings, 'features'>, name: FeatureFlagName): boolean {
  return settings.features?.[name] ?? defaultFeatureFlags()[name];
}

type Patch = Partial<Omit<ChatSettings, 'subagents' | 'learning' | 'compaction' | 'engine' | 'cron' | 'bot' | 'steer' | 'composer' | 'features'>> & {
  subagents?: Partial<ChatSettings['subagents']>; learning?: Partial<ChatSettings['learning']>;
  compaction?: Partial<ChatSettings['compaction']>; engine?: Partial<ChatSettings['engine']>; cron?: Partial<ChatSettings['cron']>; bot?: Partial<ChatSettings['bot']>;
  steer?: Partial<NonNullable<ChatSettings['steer']>>; composer?: Partial<NonNullable<ChatSettings['composer']>>; features?: Partial<FeatureFlags>;
};

/** Merge an untrusted patch into settings, dropping invalid fields and clamping numbers. */
export function applySettingsPatch(base: ChatSettings, patch: unknown): ChatSettings {
  const next = structuredClone(base);
  if (!isRecord(patch)) return next;
  const p = patch as Record<string, unknown>;
  if (p.defaultModelId === null || typeof p.defaultModelId === 'string') next.defaultModelId = (p.defaultModelId as string | null) || null;
  pick(p.permission, ['ask', 'auto-edit', 'full', 'all'] as const, (v) => { next.permission = v; });
  pick(p.thinking, THINKING_LEVELS, (v) => { next.thinking = v; });
  pick(p.language, ['zh-CN','en'] as const, v => { next.language = v; });
  pick(p.theme, ['system', 'light', 'dark'] as const, (v) => { next.theme = v; });
  pick(p.sendKey, ['enter', 'ctrl-enter'] as const, (v) => { next.sendKey = v; });
  pick(p.shell, ['powershell', 'bash'] as const, (v) => { next.shell = v; });
  if (typeof p.fontSize === 'number' && Number.isFinite(p.fontSize)) next.fontSize = clamp(Math.round(p.fontSize), 11, 20);
  const roots = normalizeProtectedRoots(p.protectedRoots);
  if (roots) next.protectedRoots = withProtectedFloor(roots);
  if (Array.isArray(p.commandAllowlist)) {
    next.commandAllowlist = [...new Set(p.commandAllowlist.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].slice(0, 500);
  }
  if (isRecord(p.subagents)) {
    const s = p.subagents;
    if (typeof s.enabled === 'boolean') next.subagents.enabled = s.enabled;
    if (typeof s.maxParallel === 'number' && Number.isFinite(s.maxParallel)) next.subagents.maxParallel = clamp(Math.round(s.maxParallel), 1, Number.MAX_SAFE_INTEGER);
    if (isRecord(s.models)) {
      next.subagents.models = Object.fromEntries(Object.entries(s.models).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0));
    }
    if (isRecord(s.agents)) {
      next.subagents.agents = Object.fromEntries(Object.entries(s.agents).filter((e): e is [string, boolean] => typeof e[1] === 'boolean' && /^[\w.-]{1,64}$/.test(e[0])).slice(0, 100));
    }
    if (typeof s.verifyGate === 'boolean') next.subagents.verifyGate = s.verifyGate;
  }
  if (isRecord(p.learning)) {
    const l = p.learning;
    for (const key of ['memory', 'skills', 'review', 'correctionsOnly', 'requireAudienceApproval'] as const) if (typeof l[key] === 'boolean') next.learning[key] = l[key] as boolean;
    if (l.reviewModelId === null || typeof l.reviewModelId === 'string') next.learning.reviewModelId = (l.reviewModelId as string | null) || null;
    if (typeof l.memoryTokenBudget === 'number' && Number.isFinite(l.memoryTokenBudget)) next.learning.memoryTokenBudget = clamp(Math.round(l.memoryTokenBudget), 1, 32768);
    if (typeof l.nudgeInterval === 'number' && Number.isFinite(l.nudgeInterval)) next.learning.nudgeInterval = clamp(Math.round(l.nudgeInterval), 1, 100);
  }
  if (isRecord(p.compaction)) {
    const c = p.compaction;
    if (typeof c.enabled === 'boolean') next.compaction.enabled = c.enabled;
    if (typeof c.thresholdPercent === 'number' && Number.isFinite(c.thresholdPercent)) next.compaction.thresholdPercent = clamp(Math.round(c.thresholdPercent), 50, 95);
  }
  if (isRecord(p.engine)) {
    const e = p.engine;
    if (typeof e.shellTimeoutSec === 'number' && Number.isFinite(e.shellTimeoutSec)) next.engine.shellTimeoutSec = clamp(Math.round(e.shellTimeoutSec), 1, 86_400);
    for (const key of ['allowNonUtf8Edits', 'postEditTypeCheck'] as const) if (typeof e[key] === 'boolean') next.engine[key] = e[key] as boolean;
    if (e.fallbackModelId === null || typeof e.fallbackModelId === 'string') next.engine.fallbackModelId = (e.fallbackModelId as string | null) || null;
    if (typeof e.turnBudgetTokens === 'number' && Number.isSafeInteger(e.turnBudgetTokens)) next.engine.turnBudgetTokens = clamp(e.turnBudgetTokens, 0, 1_000_000_000);
    if (typeof e.fallbackAfter === 'number' && Number.isFinite(e.fallbackAfter)) next.engine.fallbackAfter = clamp(Math.round(e.fallbackAfter), 1, 20);
  }
  if (isRecord(p.steer)) {
    // The type has carried steer since S2, but the patch path never accepted it, so these keys could only be
    // changed by hand-editing settings.json. Validate them here; an unknown value is dropped, not defaulted.
    const s = p.steer;
    const nextSteer = { ...(next.steer ?? { preempt: 'auto' as const, preemptDebounceMs: 400 }) };
    pick(s.preempt, ['auto', 'boundary'] as const, (v) => { nextSteer.preempt = v; });
    if (typeof s.preemptDebounceMs === 'number' && Number.isFinite(s.preemptDebounceMs)) nextSteer.preemptDebounceMs = clamp(Math.round(s.preemptDebounceMs), 0, 60_000);
    if (typeof s.preemptTimeoutMs === 'number' && Number.isFinite(s.preemptTimeoutMs)) nextSteer.preemptTimeoutMs = clamp(Math.round(s.preemptTimeoutMs), 1, 60_000);
    pick(s.pendingApproval, ['cancel', 'keep'] as const, (v) => { nextSteer.pendingApproval = v; });
    next.steer = nextSteer;
  }
  if (isRecord(p.composer)) pick(p.composer.whileRunning, ['steer', 'queue'] as const, (v) => { next.composer = { ...next.composer, whileRunning: v }; });
  if (isRecord(p.cron) && typeof p.cron.enabled === 'boolean') next.cron.enabled = p.cron.enabled;
  if (isRecord(p.features)) {
    // Only known names with boolean values are kept; anything else is dropped and the previous value stays.
    const features = { ...defaultFeatureFlags(), ...next.features };
    for (const name of FEATURE_FLAG_NAMES) if (typeof p.features[name] === 'boolean') features[name] = p.features[name] as boolean;
    next.features = features;
  }
  if (isRecord(p.media)) {
    const root = p.media.projectsRoot;
    // A media root inside a protected root is dropped, never honoured.
    if (root === null || root === '') next.media = { projectsRoot: null };
    else if (typeof root === 'string' && isPlatformAbsolute(root) && inWorkZone(root, next.protectedRoots)) next.media = { projectsRoot: root };
  }
  if (isRecord(p.assistant)) next.assistant = patchAssistantSettings(next.assistant, p.assistant);
  if (isRecord(p.bot)) {
    const b = p.bot;
    if (typeof b.enabled === 'boolean') next.bot.enabled = b.enabled;
    if (typeof b.name === 'string' && b.name.trim()) next.bot.name = b.name.trim().slice(0, 40);
    if (typeof b.persona === 'string') next.bot.persona = b.persona.slice(0, 4000);
    if (b.modelId === null || typeof b.modelId === 'string') next.bot.modelId = (b.modelId as string | null) || null;
    if (typeof b.project === 'string' && isPlatformAbsolute(b.project)) next.bot.project = b.project;
    pick(b.access, ['read', 'edit'] as const, (v) => { next.bot.access = v; });
    if (Array.isArray(b.channels)) next.bot.channels = b.channels.filter((c) => isRecord(c) && (c.kind === 'feishu' || c.kind === 'telegram')) as ChatSettings['bot']['channels'];
  }
  return next;
}

/** settings.json format version; a file without it predates the migrations in migrateSettings. */
export const SETTINGS_VERSION = 3;

/** Apply one-time upgrades for a stored settings file to `settings`; true when the file needs rewriting. */
export function migrateSettings(stored: unknown, settings: ChatSettings): boolean {
  const version = isRecord(stored) && typeof stored.settingsVersion === 'number' ? stored.settingsVersion : 1;
  if (version >= SETTINGS_VERSION) return false;
  // A stored opt-out survives upgrades. Fresh settings already enable review.
  // A stored subagents.maxParallel is the user's choice and is never rewritten here.
  if (version < 2 && settings.learning.nudgeInterval === 8) settings.learning.nudgeInterval = 4;
  return true;
}

/** Load <runtime>/chat/settings.json; `update` validates, persists and emits a settings event. */
export function loadSettings(runtime: string, bus?: EventBus): { get(): ChatSettings; update(patch: Patch | Record<string, unknown>): ChatSettings } {
  const file = runtimeFile(runtime, 'chat/settings.json');
  let current = defaultSettings();
  let stored: unknown;
  try { stored = JSON.parse(readFileSync(file, 'utf8')); current = applySettingsPatch(current, stored); }
  catch (error) {
    // The next save would overwrite a damaged file, so keep one copy (always the same name, so it never accumulates).
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      stored = undefined;
      let backup = 'damaged copy kept as settings.json.corrupt';
      try { renameSync(file, file + '.corrupt'); }
      catch { backup = 'could not move settings.json to settings.json.corrupt'; }
      // JSON parse errors may quote file contents. Log the failure category only.
      const reason = error instanceof SyntaxError ? 'invalid JSON' : 'read failed';
      console.error(`settings: settings.json could not be loaded (${reason}); defaults in use, ${backup}`);
    }
  }
  const persist = (next: ChatSettings) => {
    const temporary = file + '.tmp';
    writeFileSync(temporary, JSON.stringify({ settingsVersion: SETTINGS_VERSION, ...next }, null, 2), 'utf8');
    renameSync(temporary, file);
  };
  if (stored !== undefined && migrateSettings(stored, current)) persist(current);
  return {
    get: () => structuredClone(current),
    update(patch) {
      const next = applySettingsPatch(current, patch);
      persist(next);
      current = next;
      const snapshot = structuredClone(current);
      bus?.emit({ type: 'settings', settings: snapshot });
      return structuredClone(current);
    },
  };
}

function pick<T extends string>(value: unknown, allowed: readonly T[], set: (value: T) => void): void {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) set(value as T);
}
function clamp(value: number, min: number, max: number): number { return Math.min(max, Math.max(min, value)); }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
