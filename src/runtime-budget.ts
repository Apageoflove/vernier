/** Keep the runtime scratch directory from growing across launches: shell spill files and tool leftovers age out. */
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type ScratchBudget = { maxAgeMs?: number; maxBytes?: number; keepRecentMs?: number; now?: number };

const DAY = 24 * 60 * 60_000;

function entrySize(path: string): number {
  try {
    const stat = statSync(path);
    if (!stat.isDirectory()) return stat.size;
    return readdirSync(path).reduce((total, name) => total + entrySize(join(path, name)), 0);
  } catch { return 0; }
}

/**
 * Remove top-level entries older than `maxAgeMs`, then the oldest remaining ones until the directory fits `maxBytes`.
 * Entries touched within `keepRecentMs` are never removed, so a command still writing its spill file is safe.
 */
export function pruneScratch(dir: string, { maxAgeMs = 3 * DAY, maxBytes = 256 * 1024 * 1024, keepRecentMs = 60 * 60_000, now = Date.now() }: ScratchBudget = {}): { removed: string[]; bytes: number } {
  let names: string[];
  try { names = readdirSync(dir); } catch { return { removed: [], bytes: 0 }; }
  const entries = names.flatMap((name) => {
    const path = join(dir, name);
    try { return [{ path, mtime: statSync(path).mtimeMs, size: entrySize(path) }]; } catch { return []; }
  }).sort((a, b) => a.mtime - b.mtime);
  const removed: string[] = [];
  let bytes = entries.reduce((total, entry) => total + entry.size, 0);
  for (const entry of entries) {
    const age = now - entry.mtime;
    if (age < keepRecentMs) continue;
    if (age <= maxAgeMs && bytes <= maxBytes) continue;
    try {
      rmSync(entry.path, { recursive: true, force: true });
      removed.push(entry.path);
      bytes -= entry.size;
    } catch { /* still open on Windows; retried next start */ }
  }
  return { removed, bytes };
}
