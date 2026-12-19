/** One chat engine per runtime: a pid lockfile next to chat.sqlite stops a second process from running cron, bots and memory writes twice. */
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export type LockInfo = { pid: number; host: string; startedAt: string; runtime: string };
export type RuntimeLock = { file: string; release(): void };

const held = new Map<string, { count: number; file: string; exclusive: boolean }>();

export function lockFile(runtime: string): string {
  return join(runtime, 'chat', 'engine.lock');
}

/** True when `pid` names a running process (EPERM means it exists but belongs to someone else). */
export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function readLock(file: string): LockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<LockInfo>;
    return typeof parsed.pid === 'number' ? { pid: parsed.pid, host: String(parsed.host ?? ''), startedAt: String(parsed.startedAt ?? ''), runtime: String(parsed.runtime ?? '') } : null;
  } catch { return null; }
}

/**
 * Take the runtime lock or throw a Chinese message naming the holder. A lock left by a dead process, or by another
 * host (the pid means nothing there), is replaced; only ordinary non-engine handles may share ownership.
 */
export function acquireRuntimeLock(runtime: string, { exclusive = false } = {}): RuntimeLock {
  const directory = join(runtime, 'chat');
  mkdirSync(directory, { recursive: true });
  const file = join(realpathSync.native(directory), 'engine.lock');
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  const conflict = () => new Error(`当前进程已锁定这个数据目录：${runtime}。请先关闭占用它的实例再启动。`);
  const mine = held.get(key);
  if (mine) {
    if (exclusive || mine.exclusive) throw conflict();
    mine.count++;
    return handle(file, key);
  }
  const info: LockInfo = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), runtime };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      try { writeSync(fd, JSON.stringify(info)); } finally { closeSync(fd); }
      held.set(key, { count: 1, file, exclusive });
      return handle(file, key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const other = readLock(file);
    if (other?.host === info.host && other.pid === process.pid) throw conflict();
    if (other && other.host === info.host && processAlive(other.pid)) {
      throw new Error(`另一个执衡进程（pid ${other.pid}，${other.startedAt} 启动）正在使用这个数据目录：${runtime}。两个进程同时运行会重复执行定时任务和机器人并互相覆盖设置，请先退出另一个（桌面版托盘菜单“退出”，或关闭 workbench.cmd 的窗口）再启动。如果确认没有其他执衡在运行，可以删除 ${file} 后重试。`);
    }
    try { unlinkSync(file); } catch { /* raced with another starter; retry */ }
  }
  throw new Error(`无法获取数据目录锁：${file}，请稍后重试。`);
}

function handle(file: string, key: string): RuntimeLock {
  let released = false;
  return {
    file,
    release() {
      if (released) return;
      released = true;
      release(key);
    },
  };
}

function release(key: string): void {
  const entry = held.get(key);
  if (!entry) return;
  if (--entry.count > 0) return;
  held.delete(key);
  const lock = readLock(entry.file);
  if (lock && lock.pid === process.pid) { try { unlinkSync(entry.file); } catch { /* already gone */ } }
}

process.once('exit', () => {
  for (const key of [...held.keys()]) { const entry = held.get(key); if (entry) entry.count = 1; release(key); }
});
