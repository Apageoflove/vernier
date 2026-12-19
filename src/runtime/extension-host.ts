/**
 * Phase F / F1: a zero-dependency extension runtime for the three adapter kinds Phase F adds.
 *
 * What this host is for
 * ---------------------
 * `ExecutionBackend` (F3), `ChannelAdapter` (F4) and `ObservabilitySink` all need the same three things:
 * a declared start order, a scope that owns their timers and bus subscriptions, and a disposal path that
 * runs in reverse and never lets one adapter's failure block the others. That is all this module does.
 *
 * What this host will never do
 * ----------------------------
 * The kernel safety base stays hard-coded in the engine and is NOT pluggable. The list below is exported
 * so tests can pin it; the registration check refuses any extension that offers an override for one of
 * them, and the scope handed to `start()` exposes no setter that could reach them. See PROTECTED_KERNEL.
 *
 * Reference implementations that already exist in this repository and are NOT replaced by this host:
 *  - `src/plugins/market.ts` `createPlugins().close()` (third-party plugins with a trust flow).
 *  - `src/chat/bot/index.ts` `stopAll()` (adapters Map + `Promise.allSettled(stop)`).
 * Both keep working unchanged; F4's gateway registers through this host instead of duplicating them.
 */

/** The only extension kinds this host accepts. Anything else is refused with E_KIND. */
export const ADAPTER_KINDS = ['execution', 'channel', 'observability'] as const;
export type AdapterKind = (typeof ADAPTER_KINDS)[number];

/**
 * Kernel guards that have no override point here. Names are stable identifiers for tests and audits;
 * they are not property names of any live object (that is the point).
 */
export const PROTECTED_KERNEL = [
  'A1_write_root', 'A2_worktree', 'A3_merge_gate', 'A4_secret_scan', 'A5_tag_guard',
  'InputRouter', 'Steer_state_machine', 'I2_history_validator',
] as const;
export type ProtectedKernelName = (typeof PROTECTED_KERNEL)[number];

export type ExtensionErrorCode = 'E_KIND' | 'E_DUPLICATE' | 'E_UNKNOWN_DEP' | 'E_PROTECTED_OVERRIDE' | 'E_CYCLE' | 'E_SHAPE';

export class ExtensionError extends Error {
  readonly code: ExtensionErrorCode;
  constructor(code: ExtensionErrorCode, message: string) {
    super(message);
    this.name = 'ExtensionError';
    this.code = code;
  }
}

/** Minimal event surface the scope subscribes to; structural so any EventBus fits. */
export type ScopeEvent = { type: string };
export type ScopeBus = { subscribe(listener: (event: ScopeEvent) => void): () => void };

/** What an extension may do with its own resources. Nothing here reaches the kernel. */
export type ExtensionContext = {
  /** Interval that stops when the scope is disposed. Returns a handle only usable with `clear`. */
  setInterval(handler: () => void, ms: number): unknown;
  setTimeout(handler: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  /** Subscribe to the bus; unsubscribed when the scope is disposed. Returns an explicit unsubscribe too. */
  onEvent(listener: (event: ScopeEvent) => void): () => void;
  /** Register anything with a `dispose()` or `close()`; run on scope disposal, errors isolated. */
  registerDisposable(disposable: { dispose?: () => unknown | Promise<unknown>; close?: () => unknown } | (() => unknown)): void;
  /** Run when the scope is disposed, LIFO. */
  onDispose(handler: () => void): void;
  /** A nested scope whose resources are released together with, or before, this one. */
  childScope(label?: string): ExtensionContext & { dispose(): Promise<void> };
  readonly label: string;
};

export type ExtensionDefinition = {
  id: string;
  kind: AdapterKind;
  /** Ids that must start before this one. May be registered in any order; a name that is still unknown when `start()` runs is refused with E_UNKNOWN_DEP. */
  dependsOn?: string[];
  start?(context: ExtensionContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
  /** Anything else an adapter wants to carry. Keys matching PROTECTED_KERNEL are refused. */
  [key: string]: unknown;
};

export type ExtensionState = 'registered' | 'starting' | 'running' | 'degraded' | 'disposing' | 'disposed';

export type ExtensionStatus = { id: string; kind: AdapterKind; state: ExtensionState; dependsOn: string[]; error?: string };

export type ExtensionHost = {
  register(definition: ExtensionDefinition): void;
  start(): Promise<void>;
  /** Disposes every extension in reverse topological order; resolves even if some disposals throw. */
  dispose(): Promise<void>;
  status(): { extensions: ExtensionStatus[]; degraded: string[] };
};

type Entry = { def: ExtensionDefinition; state: ExtensionState; error?: string; scope?: Scope; dependsOn: string[] };

/** Normalize a key the way the protected list is compared: case-insensitive, separators dropped. */
const normalize = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');

// The bare guard name without its A1_/I2_ prefix is what an adapter would actually write (mergeGate, secretScan).
const PROTECTED_NORMALIZED = new Set<string>(PROTECTED_KERNEL.flatMap((name) => [normalize(name), normalize(name.replace(/^[A-Z]\d_/, ''))]));
// Also catch the names the guards are known by in source, so `mergeGuard`/`secretScan`/`writeRoot` are refused too.
const PROTECTED_ALIASES = new Set<string>([
  'writeroot', 'mergeguard', 'mergetoken', 'secretscan', 'tagguard', 'inputrouter', 'steerqueue', 'steerpreempt',
  'validatehistory', 'repairhistory', 'repocfgsafe', 'worktreeguard',
]);

function isProtectedKey(key: string): boolean {
  const n = normalize(key);
  if (PROTECTED_NORMALIZED.has(n)) return true;
  for (const alias of PROTECTED_ALIASES) if (n === alias || n.startsWith(alias)) return true;
  return false;
}

/** Walk every own key (shallow + one level into plain objects) looking for a protected name. */
function findProtectedKey(value: unknown, depth = 0): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  for (const key of Object.keys(value)) {
    if (key === 'id' || key === 'kind' || key === 'dependsOn' || key === 'start' || key === 'dispose') continue;
    if (isProtectedKey(key)) return key;
  }
  if (depth < 1) {
    for (const key of Object.keys(value)) {
      const inner = (value as Record<string, unknown>)[key];
      const found = findProtectedKey(inner, depth + 1);
      if (found) return `${key}.${found}`;
    }
  }
  return undefined;
}

class Scope implements ExtensionContext {
  readonly label: string;
  private readonly bus: ScopeBus | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>();
  private readonly unsubscribes: Array<() => void> = [];
  private readonly disposables: Array<() => unknown | Promise<unknown>> = [];
  private readonly children: Scope[] = [];
  private disposed = false;
  private disposing: Promise<void> | null = null;
  private detach: (() => void) | null = null;

  constructor(label: string, bus: ScopeBus | undefined) { this.label = label; this.bus = bus; }

  setInterval(handler: () => void, ms: number): unknown {
    if (this.disposed) return null;
    const handle: NodeJS.Timeout = setInterval(() => { if (!this.disposed) handler(); }, ms);
    // A scope timer must never keep the process alive by itself; releasing it is the owner's job.
    handle.unref?.();
    this.timers.add(handle);
    return handle;
  }
  setTimeout(handler: () => void, ms: number): unknown {
    if (this.disposed) return null;
    const handle: NodeJS.Timeout = setTimeout(() => { this.timers.delete(handle); if (!this.disposed) handler(); }, ms);
    handle.unref?.();
    this.timers.add(handle);
    return handle;
  }
  clear(handle: unknown): void {
    const h = handle as ReturnType<typeof setTimeout>;
    this.timers.delete(h);
    clearTimeout(h as ReturnType<typeof setTimeout>);
    clearInterval(h as ReturnType<typeof setInterval>);
  }
  onEvent(listener: (event: ScopeEvent) => void): () => void {
    if (this.disposed || !this.bus) return () => {};
    const unsubscribe = this.bus.subscribe((event) => { if (!this.disposed) listener(event); });
    this.unsubscribes.push(unsubscribe);
    return unsubscribe;
  }
  registerDisposable(disposable: { dispose?: () => unknown | Promise<unknown>; close?: () => unknown } | (() => unknown)): void {
    if (this.disposed) { void (typeof disposable === 'function' ? disposable() : disposable.dispose?.() ?? disposable.close?.()); return; }
    this.disposables.push(typeof disposable === 'function' ? disposable : () => disposable.dispose?.() ?? disposable.close?.());
  }
  onDispose(handler: () => void): void {
    if (this.disposed) { handler(); return; }
    this.disposables.push(handler);
  }
  childScope(label = 'child'): ExtensionContext & { dispose(): Promise<void> } {
    const child = new Scope(`${this.label}/${label}`, this.bus);
    if (this.disposed) child.disposed = true;
    this.children.push(child);
    child.detach = () => { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); };
    return child;
  }

  /** Release everything this scope owns: children first, then timers, subscriptions, disposables (LIFO). */
  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposed = true;
    this.disposing = (async () => {
      for (const child of this.children.splice(0).reverse()) await child.dispose();
      for (const handle of this.timers) { clearTimeout(handle as ReturnType<typeof setTimeout>); clearInterval(handle as ReturnType<typeof setInterval>); }
      this.timers.clear();
      for (const unsubscribe of this.unsubscribes.splice(0).reverse()) { try { unsubscribe(); } catch { /* isolated */ } }
      for (const run of this.disposables.splice(0).reverse()) { try { await run(); } catch { /* isolated */ } }
      this.detach?.();
      this.detach = null;
    })();
    return this.disposing;
  }
}

/** Kahn's algorithm; returns ids in start order. Throws E_CYCLE naming the remaining nodes. */
export function topologicalOrder(nodes: Iterable<{ id: string; dependsOn: string[] }>): string[] {
  const depends = new Map<string, Set<string>>();
  for (const node of nodes) depends.set(node.id, new Set(node.dependsOn));
  const order: string[] = [];
  const ready = [...depends.keys()].filter((id) => depends.get(id)!.size === 0).sort();
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const [other, set] of depends) if (set.delete(id) && set.size === 0) ready.push(other);
    ready.sort();
  }
  if (order.length !== depends.size) {
    const remaining = [...depends.keys()].filter((id) => !order.includes(id));
    throw new ExtensionError('E_CYCLE', `扩展依赖成环：${remaining.join(' → ')}`);
  }
  return order;
}

export function createExtensionHost(options: { bus?: ScopeBus } = {}): ExtensionHost {
  const entries = new Map<string, Entry>();
  let started = false;
  let starting: Promise<void> | null = null;
  let startOrder: string[] = [];

  function register(definition: ExtensionDefinition): void {
    if (!definition || typeof definition !== 'object') throw new ExtensionError('E_SHAPE', '扩展定义必须是对象');
    const { id, kind } = definition;
    if (typeof id !== 'string' || !/^[\w.-]{1,80}$/.test(id)) throw new ExtensionError('E_SHAPE', `扩展 id 非法：${String(id)}`);
    if (!(ADAPTER_KINDS as readonly string[]).includes(kind)) throw new ExtensionError('E_KIND', `不支持的扩展类型：${String(kind)}（仅允许 ${ADAPTER_KINDS.join(' / ')}）`);
    if (entries.has(id)) throw new ExtensionError('E_DUPLICATE', `扩展 id 重复：${id}`);
    if (definition.start !== undefined && typeof definition.start !== 'function') throw new ExtensionError('E_SHAPE', `${id}.start 必须是函数`);
    if (definition.dispose !== undefined && typeof definition.dispose !== 'function') throw new ExtensionError('E_SHAPE', `${id}.dispose 必须是函数`);
    const dependsOn = definition.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.some((d) => typeof d !== 'string')) throw new ExtensionError('E_SHAPE', `${id}.dependsOn 必须是字符串数组`);
    for (const dep of dependsOn) if (dep === id) throw new ExtensionError('E_CYCLE', `扩展不能依赖自己：${id}`);
    const protectedKey = findProtectedKey(definition);
    if (protectedKey) throw new ExtensionError('E_PROTECTED_OVERRIDE', `${id} 试图覆盖受保护的内核守卫：${protectedKey}（安全底座不可外置）`);
    entries.set(id, { def: definition, state: 'registered', dependsOn: [...dependsOn] } as Entry);
  }

  async function start(): Promise<void> {
    if (started) return;
    if (starting) return starting;
    starting = (async () => {
      let order: string[];
      try {
        for (const entry of entries.values()) for (const dep of entry.dependsOn) if (!entries.has(dep)) throw new ExtensionError('E_UNKNOWN_DEP', `${entry.def.id} 依赖未注册的扩展：${dep}`);
        order = topologicalOrder([...entries.values()].map((e) => ({ id: e.def.id, dependsOn: e.dependsOn }))); }
      catch (error) { starting = null; throw error; }
      startOrder = order;
      for (const id of order) {
        const entry = entries.get(id)!;
        entry.scope = new Scope(id, options.bus);
        entry.state = 'starting';
        try {
          await entry.def.start?.(entry.scope);
          entry.state = 'running';
        } catch (error) {
          entry.state = 'degraded';
          entry.error = error instanceof Error ? error.message : String(error);
        }
      }
      started = true;
    })();
    return starting;
  }

  async function dispose(): Promise<void> {
    if (starting) await starting.catch(() => {});
    const order = [...new Set([...startOrder, ...entries.keys()])].reverse();
    for (const id of order) {
      const entry = entries.get(id)!;
      entry.state = 'disposing';
      try { await entry.def.dispose?.(); } catch { /* isolated: one adapter's failure must not block the rest */ }
      await entry.scope?.dispose();
      entry.state = 'disposed';
    }
    entries.clear();
    startOrder = [];
    started = false;
    starting = null;
  }

  function status() {
    const extensions = [...entries.values()].map((e) => ({ id: e.def.id, kind: e.def.kind, state: e.state, dependsOn: e.dependsOn, ...(e.error ? { error: e.error } : {}) }));
    return { extensions, degraded: extensions.filter((e) => e.state === 'degraded').map((e) => e.id) };
  }

  return { register, start, dispose, status };
}
