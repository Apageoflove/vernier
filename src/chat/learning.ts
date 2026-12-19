/** learning_runs: one row per background or manual review, including the ones that wrote nothing or were skipped. */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MemoryTarget, MemoryWriteEvent } from "./memory.ts";

/** Historical `wrote` rows did not distinguish memory proposals from writes. */
export type LearningOutcome = "running" | "wrote" | "applied" | "proposed" | "mixed" | "suggested" | "nothing" | "error" | `skipped:${string}`;
export type LearningChanges = {
  added: Array<{ target: MemoryTarget; text: string }>;
  changed: Array<{ target: MemoryTarget; from: string; to: string }>;
  removed: Array<{ target: MemoryTarget; text: string }>;
  skills: Array<{ name: string; action: string }>;
  memoryProposals?: MemoryWriteEvent[];
  /** Structural fix the review proposed for a mistake that repeated in the conversation (test, lint, script, check). */
  proposal?: string;
};
export type LearningRun = LearningChanges & {
  id: string;
  at: string;
  endedAt: string | null;
  conversationId: string;
  turnId: string | null;
  /** Trigger: tools | preference | correction | interval | repeated-mistake | manual, or the gate name for skipped rows. */
  reason: string;
  modelId: string | null;
  outcome: LearningOutcome;
  error: string | null;
};

export const MAX_RUN_ROWS = 1000;

export function emptyChanges(): LearningChanges {
  return { added: [], changed: [], removed: [], skills: [] };
}

type Row = { id: string; at: string; ended_at: string | null; conversation_id: string; turn_id: string | null; reason: string; model_id: string | null; outcome: string; changes: string; error: string | null };

export type LearningRunStore = {
  start(input: { conversationId: string; turnId: string | null; reason: string; modelId: string | null }): LearningRun;
  finish(id: string, result: { outcome: Exclude<LearningOutcome, "running">; changes?: LearningChanges; error?: string | null; modelId?: string | null }): LearningRun | null;
  skip(input: { conversationId: string; turnId: string | null; reason: string; skip: string }): LearningRun;
  get(id: string): LearningRun | null;
  list(limit?: number): LearningRun[];
};

const stores = new WeakMap<DatabaseSync, LearningRunStore>();

/** Run log stored in the chat database; one instance per database handle. */
export function learningRuns(db: DatabaseSync): LearningRunStore {
  const cached = stores.get(db);
  if (cached) return cached;
  db.exec(`
    CREATE TABLE IF NOT EXISTS learning_runs (
      id TEXT PRIMARY KEY, at TEXT NOT NULL, ended_at TEXT, conversation_id TEXT NOT NULL, turn_id TEXT,
      reason TEXT NOT NULL, model_id TEXT, outcome TEXT NOT NULL, changes TEXT NOT NULL, error TEXT
    );
    CREATE INDEX IF NOT EXISTS learning_runs_by_at ON learning_runs(at);
  `);
  // A row still "running" at open time belongs to a process that exited mid-review.
  db.prepare("UPDATE learning_runs SET outcome = 'error', error = '进程退出时回顾尚未完成', ended_at = at WHERE outcome = 'running'").run();
  const insert = db.prepare("INSERT INTO learning_runs (id, at, ended_at, conversation_id, turn_id, reason, model_id, outcome, changes, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const update = db.prepare("UPDATE learning_runs SET ended_at = ?, outcome = ?, changes = ?, error = ?, model_id = COALESCE(?, model_id) WHERE id = ?");
  const byId = db.prepare("SELECT * FROM learning_runs WHERE id = ?");
  const prune = db.prepare(`DELETE FROM learning_runs WHERE id IN (SELECT id FROM learning_runs ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ${MAX_RUN_ROWS})`);
  const now = () => new Date().toISOString();
  const get = (id: string) => { const row = byId.get(id) as Row | undefined; return row ? toRun(row) : null; };
  const add = (run: LearningRun) => {
    insert.run(run.id, run.at, run.endedAt, run.conversationId, run.turnId, run.reason, run.modelId, run.outcome, JSON.stringify(changesOf(run)), run.error);
    prune.run();
    return run;
  };
  const store: LearningRunStore = {
    start(input) {
      return add({ id: randomUUID(), at: now(), endedAt: null, ...input, outcome: "running", error: null, ...emptyChanges() });
    },
    finish(id, result) {
      const changes = result.changes ?? emptyChanges();
      update.run(now(), result.outcome, JSON.stringify(changes), result.error ?? null, result.modelId ?? null, id);
      return get(id);
    },
    skip(input) {
      const at = now();
      return add({ id: randomUUID(), at, endedAt: at, conversationId: input.conversationId, turnId: input.turnId, reason: input.reason, modelId: null, outcome: `skipped:${input.skip}`, error: null, ...emptyChanges() });
    },
    get,
    list(limit = 50) {
      const n = Math.max(1, Math.min(200, Math.floor(limit)));
      return (db.prepare("SELECT * FROM learning_runs ORDER BY at DESC, rowid DESC LIMIT ?").all(n) as unknown as Row[]).map(toRun);
    },
  };
  stores.set(db, store);
  return store;
}

function changesOf(run: LearningChanges): LearningChanges {
  return { added: run.added, changed: run.changed, removed: run.removed, skills: run.skills, ...(run.proposal ? { proposal: run.proposal } : {}) };
}

function toRun(row: Row): LearningRun {
  let changes = emptyChanges();
  try { changes = { ...changes, ...(JSON.parse(row.changes) as Partial<LearningChanges>) }; } catch { /* keep empty */ }
  return {
    id: row.id, at: row.at, endedAt: row.ended_at, conversationId: row.conversation_id, turnId: row.turn_id, reason: row.reason,
    modelId: row.model_id, outcome: row.outcome as LearningOutcome, error: row.error, ...changes,
  };
}
