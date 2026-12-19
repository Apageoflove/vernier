import {copyFileSync, existsSync, mkdtempSync, rmSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';

type Compensate = (backup: string | null) => void;

/** Undo may span multiple turns and the same path more than once. Keep its pre-call bytes once. */
export function withUndoRollback<T>(runtime: string, restore: (remember: (path: string, compensate: Compensate) => void) => T): T {
  const before = new Map<string, { backup: string | null; compensate: Compensate }>();
  let dir: string | undefined;
  const remember = (path: string, compensate: Compensate) => {
    if (before.has(path)) return;
    let backup: string | null = null;
    if (existsSync(path)) {
      dir ??= mkdtempSync(join(runtime, 'undo-'));
      backup = join(dir, String(before.size));
      copyFileSync(path, backup);
    }
    before.set(path, { backup, compensate });
  };
  try {
    return restore(remember);
  } catch (cause) {
    const errors: unknown[] = [];
    for (const { backup, compensate } of [...before.values()].reverse()) {
      try {
        compensate(backup);
      } catch (error) { errors.push(error); }
    }
    if (errors.length) {
      const recovery = dir;
      dir = undefined;
      throw new AggregateError([cause, ...errors], `检查点回滚失败；恢复副本：${recovery ?? '无'}`);
    }
    throw cause;
  } finally {
    if (dir) rmSync(dir, {recursive: true, force: true});
  }
}
