import { execFile } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { promisify } from 'node:util';
import { digest, isLocalTrigger, localTriggerTypes, type InputEvent, type Rule } from '../automation/rules.ts';
import { findGit, gitDirectoryArgs, pathKey } from '../platform.ts';
import { nextCronAfter, parseCron } from './cron.ts';
import { checkProjectPath, projectStore } from './projects.ts';
import { childEnv } from './child-env.ts';
import type { ChatStore } from './types.ts';

const run = promisify(execFile);
type Source = keyof typeof localTriggerTypes;
type Slot = { key: string; source: Source; project: string; path: string; expression: string; timeZone: string };
type Folder = { watcher: FSWatcher; since: number | null; changes: number };
const maximumSources = 24;

export function createLocalTriggers(options: {
  runtime: string;
  store: ChatStore;
  rules: () => readonly Rule[];
  protectedRoots: () => readonly string[];
  emit: (event: InputEvent) => void;
  clock?: () => number;
}) {
  const clock = options.clock ?? Date.now;
  const projects = projectStore(options.store.db);
  const folders = new Map<string, Folder>();
  const controller = new AbortController();
  const git = findGit();
  let running = false;
  const reported = new Set<string>();

  function configured(): Slot[] {
    const slots = new Map<string, Slot>();
    for (const rule of options.rules()) {
      const { source, type, equals } = rule.trigger;
      if (!rule.enabled || !isLocalTrigger(source, type)) continue;
      const project = projects.get(rule.target.project);
      if (!project || (equals.projectId !== undefined && equals.projectId !== project.id)) continue;
      const checked = checkProjectPath(project.path, { runtime: options.runtime, protectedRoots: options.protectedRoots() });
      if (!checked.ok || checked.warning || pathKey(checked.path) !== pathKey(project.path)) continue;
      const expression = typeof equals.expression === 'string' ? equals.expression : '';
      const timeZone = typeof equals.timeZone === 'string' ? equals.timeZone : 'Asia/Shanghai';
      const key = digest('workbench-local-trigger/v1', [source, project.id, pathKey(project.path), expression, timeZone]);
      slots.set(key, { key, source, project: project.id, path: project.path, expression, timeZone });
      if (slots.size >= maximumSources) break;
    }
    return [...slots.values()];
  }

  function publish(slot: Slot, occurredAt: number, attributes: InputEvent['attributes'], marker: unknown) {
    if (controller.signal.aborted) return;
    options.emit({ source: slot.source, type: localTriggerTypes[slot.source],
      id: digest('workbench-local-trigger-event/v1', [slot.key, marker]), subject: slot.project, occurredAt, hop: 0,
      attributes: { projectId: slot.project, ...attributes } });
  }

  function folder(slot: Slot, now: number) {
    let state = folders.get(slot.key);
    if (!state) {
      const watcher = watch(slot.path, { persistent: false }, (_event, filename) => {
        if (filename === '.git') return;
        const current = folders.get(slot.key);
        if (current) { current.since ??= clock(); current.changes = Math.min(1000, current.changes + 1); }
      });
      state = { watcher, since: null, changes: 0 };
      folders.set(slot.key, state);
      watcher.on('error', error => {
        console.warn('本机文件夹触发器已关闭', error.name);
        watcher.close();
        folders.delete(slot.key);
      });
    }
    if (state.since === null || now - state.since < 1000) return;
    publish(slot, state.since, { changes: state.changes }, state.since);
    state.since = null;
    state.changes = 0;
  }

  async function commit(slot: Slot, now: number) {
    if (!git) return;
    const { stdout } = await run(git, [...gitDirectoryArgs(slot.path), 'rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: slot.path, timeout: 3000, maxBuffer: 4096, windowsHide: true, signal: controller.signal,
      env: childEnv(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }),
    });
    const head = stdout.trim();
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) || controller.signal.aborted) return;
    const key = `automation:head:${slot.key}`;
    const saved = options.store.getState<{ head: string; pending?: { head: string; at: number } }>(key);
    const prior = saved?.head;
    if (!prior) { options.store.setState(key, { head }); return; }
    const pending = saved.pending ?? (prior !== head ? { head, at: now } : null);
    if (!pending) return;
    if (!saved.pending) options.store.setState(key, { head: prior, pending });
    publish(slot, pending.at, { commit: pending.head, previous: prior }, [prior, pending.head, pending.at]);
    options.store.setState(key, { head: pending.head });
  }

  function schedule(slot: Slot, now: number) {
    if (!slot.expression) return;
    const spec = parseCron(slot.expression);
    const key = `automation:cron:${slot.key}`;
    const previous = options.store.getState<number>(key);
    // On first enable start from the present minute. After downtime replay only the last minute.
    const next = nextCronAfter(spec, slot.timeZone, Math.max(previous ?? now - 60_000, now - 60_000));
    if (next === null || next > now) return;
    publish(slot, next, { expression: slot.expression, timeZone: slot.timeZone }, next);
    options.store.setState(key, next);
  }

  return {
    async poll() {
      if (running || controller.signal.aborted) return;
      running = true;
      try {
        const slots = configured();
        const watched = new Set(slots.filter(slot => slot.source === 'folder').map(slot => slot.key));
        for (const [key, folder] of folders) {
          if (!watched.has(key)) { folder.watcher.close(); folders.delete(key); }
        }
        const now = clock();
        await Promise.all(slots.map(async slot => {
          try {
            if (slot.source === 'git') await commit(slot, now);
            else if (slot.source === 'folder') folder(slot, now);
            else schedule(slot, now);
          } catch (error) {
            if (!controller.signal.aborted && !reported.has(slot.key)) {
              reported.add(slot.key);
              console.warn(`本机触发器 ${slot.source} 检查失败`, error instanceof Error ? error.name : 'unknown error');
            }
          }
        }));
        const active = new Set(slots.map(slot => slot.key));
        for (const key of reported) if (!active.has(key)) reported.delete(key);
      } finally { running = false; }
    },
    close() {
      controller.abort();
      for (const folder of folders.values()) folder.watcher.close();
      folders.clear();
    },
  };
}
