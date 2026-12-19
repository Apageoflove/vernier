/** "关于我"画像：集中展示执衡记忆（含来源/时间/注入历史）与外部工具（Codex、ZCode 等）的记忆，可编辑与导入。 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '../../security/policy.ts';
import {
  applyImport,
  type ImportItem, type ImportItemResult,
} from '../memory-import.ts';
import {
  changeEntry, memoryDir, memoryEntries, undoMemory,
  type EntryChange, type MemoryTarget,
} from '../memory.ts';
import type { ChatStore } from '../types.ts';
import type { InsightsDeps, SectionHandle } from './index.ts';

// ---- injection history (recorded from the bus; the engine emits after saving the fresh snapshot) ----

const LOG_NAME = 'injection-log.jsonl';
const LOG_MAX_ROWS = 5000;
const LOG_MAX_PER_ENTRY = 20;

export type InjectionRow = { k: string; c: string; u: string | null; a: string };
export type InjectionInfo = { count: number; last: { conversationId: string; turnId: string | null; at: string; title: string | null } };

/** Display normalization identical to memory-index renderEntry, so injection receipts match live entries. */
const displayText = (value: string) => redact(value.normalize('NFKC')
  .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
  .replace(/[\s\p{Cc}]+/gu, ' ').trim());

export function injectionKey(text: string): string {
  return createHash('sha256').update(displayText(text), 'utf8').digest('hex').slice(0, 16);
}

function logPath(runtime: string): string {
  return join(memoryDir(runtime), LOG_NAME);
}

const rowKey = (row: InjectionRow) => `${row.k} ${row.c} ${row.u ?? ''}`;

export function readInjectionLog(runtime: string): InjectionRow[] {
  let raw: string;
  try { raw = readFileSync(logPath(runtime), 'utf8'); } catch { return []; }
  const rows: InjectionRow[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Partial<InjectionRow>;
      if (typeof row.k === 'string' && typeof row.c === 'string' && typeof row.a === 'string') {
        rows.push({ k: row.k, c: row.c, u: typeof row.u === 'string' ? row.u : null, a: row.a });
      }
    } catch { /* skip corrupt lines */ }
  }
  return rows;
}

/** Newest LOG_MAX_ROWS, at most LOG_MAX_PER_ENTRY rows per entry key. */
function trimRows(rows: InjectionRow[]): InjectionRow[] {
  const kept = rows.slice(-LOG_MAX_ROWS);
  const perKey = new Map<string, number>();
  const out: InjectionRow[] = [];
  for (let i = kept.length - 1; i >= 0; i--) {
    const row = kept[i]!;
    const count = perKey.get(row.k) ?? 0;
    if (count >= LOG_MAX_PER_ENTRY) continue;
    perKey.set(row.k, count + 1);
    out.push(row);
  }
  return out.reverse();
}

function writeInjectionLog(runtime: string, rows: InjectionRow[]): void {
  mkdirSync(memoryDir(runtime), { recursive: true });
  const path = logPath(runtime);
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  renameSync(temporary, path);
}

/** Persist one row per injected entry for the conversation's freshest snapshot; same turn never double-counts. */
export function recordMemoryInjection(runtime: string, store: Pick<ChatStore, 'getConversation'>, conversationId: string, turnId: string | null): number {
  const snapshot = store.getConversation(conversationId)?.lastMemoryInjection;
  if (!snapshot?.entries.length) return 0;
  const rows = readInjectionLog(runtime);
  const seen = new Set(rows.map(rowKey));
  const at = new Date().toISOString();
  let added = 0;
  for (const entry of snapshot.entries) {
    const row: InjectionRow = { k: injectionKey(entry.text), c: conversationId, u: turnId, a: at };
    if (seen.has(rowKey(row))) continue;
    seen.add(rowKey(row));
    rows.push(row);
    added++;
  }
  if (!added) return 0;
  writeInjectionLog(runtime, trimRows(rows));
  return added;
}

type StoreView = Pick<ChatStore, 'listConversations' | 'getConversation'>;

/** Log history merged with each conversation's latest snapshot (covers injections from before this recorder ran). */
export function injectionStats(runtime: string, store: StoreView): Record<string, InjectionInfo> {
  const rows = readInjectionLog(runtime);
  const seen = new Set(rows.map(rowKey));
  for (const conversation of store.listConversations()) {
    const snapshot = conversation.lastMemoryInjection;
    if (!snapshot?.entries.length) continue;
    const turnId = typeof conversation.memoryUsage?.turnId === 'string' ? conversation.memoryUsage.turnId : null;
    for (const entry of snapshot.entries) {
      const row: InjectionRow = { k: injectionKey(entry.text), c: conversation.id, u: turnId, a: conversation.updatedAt };
      if (seen.has(rowKey(row))) continue;
      seen.add(rowKey(row));
      rows.push(row);
    }
  }
  const titles = new Map<string, string | null>();
  const titleOf = (id: string) => {
    if (!titles.has(id)) titles.set(id, store.getConversation(id)?.title ?? null);
    return titles.get(id)!;
  };
  const byKey = new Map<string, InjectionInfo>();
  for (const row of rows) {
    const last = { conversationId: row.c, turnId: row.u, at: row.a, title: titleOf(row.c) };
    const current = byKey.get(row.k);
    if (!current) byKey.set(row.k, { count: 1, last });
    else {
      current.count++;
      if (row.a >= current.last.at) current.last = last;
    }
  }
  return Object.fromEntries(byKey);
}

// ---- external memory sources (read-only) ----

// ---- section ----

function fail(status: 400 | 404 | 409, message: string): never {
  throw Object.assign(new Error(message), { status });
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') fail(400, `${label}必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed) fail(400, `${label}不能为空`);
  if (trimmed.length > max) fail(400, `${label}不能超过 ${max} 字`);
  return trimmed;
}

function parseTarget(value: unknown): MemoryTarget {
  if (value === 'memory' || value === 'user') return value;
  fail(400, 'target 只能是 memory 或 user');
}

function parseChange(value: unknown): EntryChange {
  if (!value || typeof value !== 'object') fail(400, 'change 格式无效');
  const change = value as Record<string, unknown>;
  if (change.kind === 'add') return { kind: 'add', text: text(change.text, '条目内容', 4096) };
  if (change.kind === 'edit' || change.kind === 'delete') {
    const index = change.index;
    if (!Number.isSafeInteger(index) || (index as number) < 0) fail(400, 'index 必须是非负整数');
    if (typeof change.hash !== 'string' || !change.hash) fail(400, 'hash 无效');
    if (change.kind === 'delete') return { kind: 'delete', index: index as number, hash: change.hash };
    return { kind: 'edit', index: index as number, hash: change.hash, text: text(change.text, '条目内容', 4096) };
  }
  fail(400, 'kind 只能是 add、edit 或 delete');
}

function parseImportItems(value: unknown): ImportItem[] {
  if (!Array.isArray(value) || !value.length) fail(400, 'items 必须是非空数组');
  if (value.length > 300) fail(400, '一次最多导入 300 条');
  return value.map((item): ImportItem => {
    if (!item || typeof item !== 'object') fail(400, '导入条目格式无效');
    const row = item as Record<string, unknown>;
    const sourcePath = row.sourcePath === undefined ? undefined : text(row.sourcePath, '来源路径', 1000);
    return { text: text(row.text, '条目内容', 4096), target: parseTarget(row.target), ...(sourcePath ? { sourcePath } : {}) };
  });
}

export function createProfileSection(deps: InsightsDeps): SectionHandle {
  let unsubscribe: (() => void) | null = null;
  return {
    start() {
      unsubscribe = deps.bus.subscribe(event => {
        try {
          if (event.type !== 'injection') return;
          const payload = (event as { payload?: Record<string, unknown> }).payload;
          if (!payload || payload.source !== 'memory') return;
          const conversationId = (event as { conversationId?: unknown }).conversationId;
          if (typeof conversationId !== 'string' || !conversationId) return;
          recordMemoryInjection(deps.runtime, deps.store, conversationId, typeof payload.turnId === 'string' ? payload.turnId : null);
        } catch { /* observers must not break the bus */ }
      });
    },
    close() { unsubscribe?.(); unsubscribe = null; },
    get() {
      const targets = memoryEntries(deps.runtime);
      const stats = injectionStats(deps.runtime, deps.store);
      const withInjections = (view: (typeof targets)['memory']) => ({
        ...view,
        entries: view.entries.map(entry => ({ ...entry, injection: stats[injectionKey(entry.text)] ?? null })),
      });
      const result: Record<string, unknown> = {
        targets: { user: withInjections(targets.user), memory: withInjections(targets.memory) },
      };
      return result;
    },
    async post(action, body) {
      if (action === 'change') {
        const result = await changeEntry(deps.runtime, parseTarget(body.target), parseChange(body.change), { meta: { source: 'user' } });
        if (!result.ok) fail(result.status, result.message);
        return result;
      }
      if (action === 'undo') {
        const target = body.target === undefined ? undefined : parseTarget(body.target);
        const result = await undoMemory(deps.runtime, target);
        if (!result.ok) fail(404, result.message);
        return result;
      }
      if (action === 'import') {
        const results: ImportItemResult[] = await applyImport(deps.runtime, parseImportItems(body.items));
        return { results };
      }
      fail(404, '未知操作');
    },
  };
}
