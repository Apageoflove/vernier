import {mkdirSync, renameSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {runtimeFile} from './store.ts';

/**
 * C5: before a compaction replaces the transcript with a summary, write the full transcript to a file the
 * operator can open. The Pi session file keeps the entries too, but as append-only JSONL under Pi's own
 * format; this snapshot is one standalone JSON per compaction, named by the compaction that consumed it.
 *
 * Path: <runtime>/chat/sessions/<conversationId>/pre-compaction/<compactionId>.json (under the data root).
 */

export type CompactionSnapshot = {
  compactionId: string;
  conversationId: string;
  takenAt: string;
  reason: string;
  tokensBefore: number | null;
  entries: unknown[];
};

export const SNAPSHOT_DIR_NAME = 'pre-compaction';

export function snapshotDir(runtime: string, conversationId: string): string {
  return dirname(runtimeFile(runtime, `chat/sessions/${conversationId}/${SNAPSHOT_DIR_NAME}/.keep`)).replace(/[\\/]\.keep$/, '');
}

/**
 * Write the snapshot. Returns the path, or null when it could not be written: a failed snapshot must never
 * block the compaction, because the compaction itself is what keeps the session usable.
 */
export function writeCompactionSnapshot(runtime: string, snapshot: CompactionSnapshot): string | null {
  try {
    const file = runtimeFile(runtime, `chat/sessions/${snapshot.conversationId}/${SNAPSHOT_DIR_NAME}/${snapshot.compactionId}.json`);
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file + '.tmp', JSON.stringify(snapshot));
    renameSync(file + '.tmp', file);
    return file;
  } catch {
    return null;
  }
}
