/** On Windows a same-size edit can retain every stat field. Read a fence acknowledged by a
 * write/name-only FileSystemWatcher, then apply only the changed path hashes to FTS stamps. */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { closeSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalFile } from '../security/policy.ts';
import { minimalChildEnv } from './child-env.ts';
import type { ActiveMemoryTopic } from './memory-files.ts';

const timing = channel('harness.memory-index.fence');
const memoryDirs = ['chat/memory', 'chat/memory-index-legacy'];
const wait = new Int32Array(new SharedArrayBuffer(4));
const response = Buffer.alloc(65536);
const cooling = new Map<string, NodeJS.Timeout>();
const closing = new Map<string, Set<Promise<void>>>();
type Monitor = { session: string; epoch: string; child: ChildProcess; exited: Promise<void>; stopped: boolean; fd: number;
  ack: string; marker: string; sequence: number; versions: Map<string, number>; idle: NodeJS.Timeout };
const monitors = new Map<string, Monitor>();

// Other processes may hold a marker without FILE_SHARE_DELETE. Retry only our own paths.
// No open handle or referenced timer is needed while waiting for the external lock.
const cleanupDelays = [50, 200, 750, 1500];
type Cleanup = { attempt: number; timer?: NodeJS.Timeout };
const deferred = new Map<string, Cleanup>();

function reclaim(path: string) {
  try { unlinkSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      const state: Cleanup = deferred.get(path) ?? { attempt: 0 };
      deferred.set(path, state);
      if (!state.timer && state.attempt < cleanupDelays.length) {
        state.timer = setTimeout(() => { state.timer = undefined; reclaim(path); }, cleanupDelays[state.attempt++]).unref();
      }
      return;
    }
  }
  clearTimeout(deferred.get(path)?.timer);
  deferred.delete(path);
}

function reclaimDeferred(root: string) {
  for (const path of deferred.keys()) if (dirname(path) === root) reclaim(path);
}

function stop(root: string, monitor: Monitor) {
  if (monitors.get(root) !== monitor) return;
  monitors.delete(root);
  clearTimeout(monitor.idle);
  monitor.child.ref();
  monitor.child.kill();
  closeSync(monitor.fd);
  const pending = closing.get(root) ?? new Set<Promise<void>>();
  closing.set(root, pending);
  const done = monitor.exited.then(() => {
    reclaim(monitor.ack);
    reclaim(monitor.marker);
    pending.delete(done);
    if (!pending.size) closing.delete(root);
  });
  pending.add(done);
}

function start(root: string): Monitor {
  reclaimDeferred(root);
  if (monitors.size >= 8) { const [key, old] = monitors.entries().next().value!; stop(key, old); }
  const session = randomUUID();
  const ack = join(root, `.ack-${session}.tmp`);
  const marker = join(root, `.fence-${session}-init.md`);
  const fd = openSync(ack, 'wx+', 0o600);
  try {
    writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
    const exe = fileURLToPath(new URL('./memory-index-notify.exe', import.meta.url));
    const child = spawn(exe, [root, String(process.pid), session, ack], { windowsHide: true, stdio: 'ignore', env: minimalChildEnv() });
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    const idle = setTimeout(() => stop(root, monitor), 3000).unref();
    const monitor: Monitor = { session, epoch: session, sequence: 0, versions: new Map(), fd, ack, marker, child, exited, stopped: false, idle };
    child.once('error', () => { monitor.stopped = true; });
    child.once('exit', () => { monitor.stopped = true; });
    child.unref();
    monitors.set(root, monitor);
    return monitor;
  } catch (error) { closeSync(fd); reclaim(ack); reclaim(marker); throw error; }
}

export async function closeMemoryIndexMonitor(runtime: string) {
  const pending: Promise<void>[] = [];
  for (const dir of memoryDirs) {
    const root = resolve(runtime, dir);
    reclaimDeferred(root);
    clearTimeout(cooling.get(root)); cooling.delete(root);
    const monitor = monitors.get(root);
    if (monitor) stop(root, monitor);
    pending.push(...(closing.get(root) ?? []));
  }
  await Promise.all(pending);
}

function fence(root: string, monitor: Monitor, cold: boolean) {
  const id = cold ? 'ready' : `${++monitor.sequence}.md`;
  const marker = cold ? undefined : join(root, `.fence-${monitor.session}-${id}`);
  const startTime = performance.now();
  const deadline = startTime + (cold ? 650 : 25);
  let received = false;
  if (marker) { renameSync(monitor.marker, marker); monitor.marker = marker; }
  try {
    // The helper acknowledges directly from its filesystem callback. Node's event loop and an
    // intermediate worker need not run before a synchronous search can see the acknowledgment.
    do {
      const size = readSync(monitor.fd, response, 0, response.length, 0);
      const end = response.subarray(0, size).indexOf(10);
      if (end >= 0) {
        const fields = response.toString('ascii', 0, end).split(' ');
        if (fields[0] === id && fields.at(-1) === id) {
          if (fields[1] === 'reset' || monitor.versions.size > 32768) { monitor.epoch = randomUUID(); monitor.versions.clear(); }
          for (const key of fields.slice(2, -1)) monitor.versions.set(key, monitor.sequence);
          received = true;
          return true;
        }
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0 || monitor.stopped || !monitor.child.pid) break;
      Atomics.wait(wait, 0, 0, Math.min(remaining, 1));
    } while (true);
    return false;
  } finally {
    if (timing.hasSubscribers) timing.publish({ cold, received, elapsedMs: performance.now() - startTime });
  }
}

export function includeWindowsChanges(runtime: string, topics: ActiveMemoryTopic[]) {
  const unverified: ActiveMemoryTopic[] = [];
  if (process.platform !== 'win32' || !topics.length) return unverified;
  for (const dir of memoryDirs) {
    const root = resolve(runtime, dir);
    const group = topics.filter(topic => {
      const name = relative(root, topic.path);
      return !isAbsolute(name) && !name.startsWith(`..${sep}`) && name !== '..';
    });
    if (!group.length) continue;
    try {
      if (!cooling.has(root)) {
        const existing = monitors.get(root);
        const monitor = existing ?? start(canonicalFile(runtime, dir));
        monitor.idle.refresh();
        if (!monitor.stopped && fence(root, monitor, !existing)) {
          for (const topic of group) {
            const key = createHash('sha256').update(relative(root, topic.path).toLowerCase()).digest('base64');
            topic.stamp += `:${monitor.epoch}/${monitor.versions.get(key) ?? 0}`;
          }
          continue;
        }
      }
    } catch { /* A damaged or unavailable monitor cannot certify unchanged postings. */ }
    const monitor = monitors.get(root);
    if (monitor) stop(root, monitor);
    if (!cooling.has(root)) cooling.set(root, setTimeout(() => cooling.delete(root), 10_000).unref());
    unverified.push(...group);
  }
  return unverified;
}
