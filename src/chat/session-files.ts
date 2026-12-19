import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalFile } from '../security/policy.ts';
import type { ChatStore } from './types.ts';

const safeId = /^[A-Za-z0-9_-]+$/;
const originalId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function sessionFiles(runtime: string, store: ChatStore) {
  const recovery = canonicalFile(runtime, 'chat/delete-recovery');
  const session = (id: string) => canonicalFile(runtime, join('chat/sessions', id));

  function reclaim(id: string, candidates?: string[]) {
    if (!safeId.test(id)) return;
    const dir = canonicalFile(runtime, join('chat/sessions', id, 'originals'));
    if (!existsSync(dir)) return;
    const references = new Set<string>();
    for (const turn of store.listTurns(id, true)) {
      for (const a of [...(turn.attachments ?? []), ...(turn.messages ?? []).flatMap(m => m.attachments ?? [])]) {
        if (a.kind === 'video' && a.videoRef && a.videoScope) references.add(join(a.videoScope, a.videoRef));
      }
    }
    function unlink(key: string) {
      if (references.has(key)) return;
      try { rmSync(canonicalFile(dir, key), { force: true }); } catch { /* Retry locked originals on reopen. */ }
    }
    if (candidates) {
      candidates.forEach(unlink);
      return;
    }
    for (const scope of readdirSync(dir, { withFileTypes: true })) {
      if (!scope.isDirectory() || !/^[a-f0-9]{64}$/.test(scope.name)) continue;
      for (const file of readdirSync(canonicalFile(dir, scope.name), { withFileTypes: true })) {
        if (file.isFile() && originalId.test(file.name)) unlink(join(scope.name, file.name));
      }
    }
  }

  function discard(path: string) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* Retry leftover garbage on reopen. */ }
  }

  // rm only unlinks entries. Move missing subtrees back atomically, so recovery can
  // itself be interrupted without leaving a partially copied history or original.
  function restoreMissing(backup: string, dir: string) {
    for (const item of readdirSync(backup, { withFileTypes: true })) {
      const source = join(backup, item.name);
      const destination = join(dir, item.name);
      if (!existsSync(destination)) renameSync(source, destination);
      else if (item.isDirectory()) restoreMissing(source, destination);
    }
  }

  function recoverDelete(id: string) {
    const backup = canonicalFile(recovery, id);
    if (!existsSync(backup)) return;
    if (store.getConversation(id)) {
      const dir = session(id);
      if (!existsSync(dir)) { renameSync(backup, dir); return; }
      restoreMissing(backup, dir);
    }
    // Retire the completed snapshot before attempting to unlink any of its files.
    const partial = canonicalFile(recovery, id + '.partial');
    renameSync(backup, partial);
    discard(partial);
  }

  function recover() {
    if (!existsSync(recovery)) return;
    for (const item of readdirSync(recovery, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      if (safeId.test(item.name)) recoverDelete(item.name);
      else if (item.name.endsWith('.partial') && safeId.test(item.name.slice(0, -8))) discard(canonicalFile(recovery, item.name));
    }
  }

  function remove(id: string, commit: () => void) {
    if (!safeId.test(id)) { commit(); return; }
    const dir = session(id);
    mkdirSync(recovery, { recursive: true });
    recoverDelete(id);
    if (!existsSync(dir)) { commit(); return; }
    const backup = canonicalFile(recovery, id);
    const partial = canonicalFile(recovery, id + '.partial');
    rmSync(partial, { recursive: true, force: true });
    try {
      cpSync(dir, partial, { recursive: true, verbatimSymlinks: true });
      renameSync(partial, backup);
    } catch (error) { discard(partial); throw error; }
    try {
      rmSync(dir, { recursive: true });
      commit();
    } catch (error) {
      recoverDelete(id);
      throw error;
    }
    try { recoverDelete(id); } catch { /* A committed backup can be reclaimed on reopen. */ }
  }
  return { recover, reclaim, remove };
}
