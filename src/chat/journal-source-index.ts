import type { DatabaseSync } from 'node:sqlite';
import type { JournalEvent } from './journal.ts';

export type SourceEvent = Pick<JournalEvent, 'seq' | 'event_id' | 'session_id' | 'type' | 'ts'> & { turn_id: string | null };

export function sourceIndex(db: DatabaseSync) {
  const missing = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='journal_sources'").get();
  db.exec(`CREATE TABLE IF NOT EXISTS journal_sources (
    seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL,
    type TEXT NOT NULL, ts TEXT NOT NULL, turn_id TEXT);
    CREATE INDEX IF NOT EXISTS journal_source_turn ON journal_sources(turn_id,seq) WHERE type='turn';
    CREATE TABLE IF NOT EXISTS journal_source_cursor (id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER, bytes INTEGER);
    CREATE TABLE IF NOT EXISTS journal_automation_sources (seq INTEGER PRIMARY KEY REFERENCES journal_sources(seq));
    CREATE INDEX IF NOT EXISTS journal_source_launch ON journal_sources(turn_id,seq) WHERE type='turn_launched';`);
  if (missing) db.exec('DELETE FROM journal_source_cursor');
  const position = db.prepare('SELECT seq,bytes FROM journal_source_cursor WHERE id=1');
  const insert = db.prepare('INSERT INTO journal_sources VALUES (?,?,?,?,?,?)');
  const eligible = db.prepare('INSERT INTO journal_automation_sources VALUES (?)');
  const cursor = db.prepare('INSERT OR REPLACE INTO journal_source_cursor VALUES (1,?,?)');
  return {
    position: () => position.get() as {seq:number;bytes:number} | undefined,
    clear: () => db.exec('DELETE FROM journal_automation_sources; DELETE FROM journal_sources; DELETE FROM journal_source_cursor'),
    add(row: JournalEvent) {
      if (row.visibility !== 'session' || !row.session_id) return;
      insert.run(row.seq,row.event_id,row.session_id,row.type,row.ts, typeof row.payload.turnId === 'string' ? row.payload.turnId : null);
      if (row.type === 'conversation' && row.mode === 'coding' && row.payload.created === true) eligible.run(row.seq);
    },
    commit: (seq: number, bytes: number) => cursor.run(seq,bytes),
    // One-time upgrade of old digests that predate indexed receipt keys.
    visibleKeys: () => db.prepare('SELECT seq,event_id,session_id FROM journal_sources').iterate() as Iterable<Pick<SourceEvent, 'seq' | 'event_id' | 'session_id'>>,
    byEvent: (id: string) => db.prepare('SELECT * FROM journal_sources WHERE event_id=?').get(id) as SourceEvent | undefined,
    bySeq: (seq: number) => db.prepare('SELECT * FROM journal_sources WHERE seq=?').get(seq) as SourceEvent | undefined,
    byLaunch: (id: string) => db.prepare("SELECT * FROM journal_sources WHERE type='turn_launched' AND turn_id=? ORDER BY seq LIMIT 1").get(id) as SourceEvent | undefined,
    automationAfter: (seq: number, limit: number) => db.prepare(`SELECT j.* FROM journal_automation_sources a
      JOIN journal_sources j ON j.seq=a.seq WHERE a.seq>? ORDER BY a.seq LIMIT ?`).all(seq, limit) as SourceEvent[],
    byTurn: (id: string) => db.prepare("SELECT * FROM journal_sources WHERE type='turn' AND turn_id=? ORDER BY seq LIMIT 1").get(id) as SourceEvent | undefined,
  };
}
export function indexTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('SAVEPOINT journal_source_update');
  try { const result = run(); db.exec('RELEASE journal_source_update'); return result; }
  catch (error) { db.exec('ROLLBACK TO journal_source_update; RELEASE journal_source_update'); throw error; }
}
