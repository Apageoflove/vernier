/**
 * Phase F / F1: a zero-dependency extension runtime for the three adapter kinds Phase F adds
 * (ExecutionBackend, ChannelAdapter, ObservabilitySink).
 *
 * Red before F1 lands, green after. Nothing here may be weakened or skipped.
 *
 * Invariants this file pins (v3-plan-doc-1.md §F1):
 *  - F1-01/02: explicit dependency declaration → topological start, reverse-order disposal.
 *  - F1-03/04: a scope owns its timers and bus subscriptions; disposing it leaves nothing behind.
 *  - F1-05: hot reload (dispose + re-register) leaves zero timers, zero listeners, zero live children.
 *  - F1-06/07: one adapter throwing is marked `degraded` and never takes the engine down with it.
 *  - F1-08/09/10: the kernel safety base (A1 write root, A3 merge gate, A4 secret scan, A5 tag guard,
 *    InputRouter, Steer state machine, I2 history validator) has NO override point in the host. An
 *    extension that names one is refused at registration, before it can run.
 *  - F1-11/12: only the three adapter kinds are accepted; a cycle in dependencies is refused.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

type Host = {
  register(extension: unknown): void;
  start(): Promise<void>;
  dispose(): Promise<void>;
  status(): { extensions: Array<{ id: string; kind: string; state: string; dependsOn: string[] }>; degraded: string[] };
};

/** The slice of the scope an extension receives; the host owns everything else. */
type Scope = {
  setInterval(handler: () => void, ms: number): unknown;
  setTimeout(handler: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  onEvent(listener: (event: { type: string }) => void): () => void;
  registerDisposable(disposable: { dispose?: () => unknown; close?: () => unknown } | (() => unknown)): void;
  onDispose(handler: () => void): void;
  childScope(label?: string): Scope & { dispose(): Promise<void> };
  readonly label: string;
};

async function load(): Promise<{
  createExtensionHost: (options?: Record<string, unknown>) => Host;
  ADAPTER_KINDS: readonly string[];
  PROTECTED_KERNEL: readonly string[];
  ExtensionError: new (...args: unknown[]) => Error & { code: string };
}> {
  return await import('../../src/runtime/extension-host.ts') as unknown as Awaited<ReturnType<typeof load>>;
}

function bus() {
  const listeners = new Set<(event: { type: string }) => void>();
  return {
    get size() { return listeners.size; },
    emit(event: { type: string }) { for (const l of listeners) l(event); },
    subscribe(l: (event: { type: string }) => void) { listeners.add(l); return () => { listeners.delete(l); }; },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('F1-01 topological start honours dependsOn and runs dependencies first', async () => {
  const { createExtensionHost, ADAPTER_KINDS } = await load();
  assert.deepEqual([...ADAPTER_KINDS].sort(), ['channel', 'execution', 'observability']);
  const order: string[] = [];
  const host = createExtensionHost({ bus: bus() });
  host.register({ id: 'exec', kind: 'execution', dependsOn: ['obs'], start: () => { order.push('exec'); } });
  host.register({ id: 'obs', kind: 'observability', start: () => { order.push('obs'); } });
  host.register({ id: 'chan', kind: 'channel', dependsOn: ['exec', 'obs'], start: () => { order.push('chan'); } });
  await host.start();
  assert.deepEqual(order, ['obs', 'exec', 'chan']);
  await host.dispose();
});

test('F1-02 disposal runs in reverse topological order and awaits each dispose', async () => {
  const { createExtensionHost } = await load();
  const order: string[] = [];
  const host = createExtensionHost({ bus: bus() });
  host.register({ id: 'a', kind: 'execution', start() {}, dispose: async () => { await sleep(5); order.push('a'); } });
  host.register({ id: 'b', kind: 'channel', dependsOn: ['a'], start() {}, dispose: () => { order.push('b'); } });
  await host.start();
  await host.dispose();
  assert.deepEqual(order, ['b', 'a']);
  assert.equal(host.status().extensions.length, 0, 'dispose leaves no registered extension');
});

test('F1-03 a scope owns its timers and bus subscriptions; dispose leaves nothing behind', async () => {
  const { createExtensionHost } = await load();
  const events = bus();
  let ticks = 0;
  const host = createExtensionHost({ bus: events });
  host.register({
    id: 'obs', kind: 'observability',
    start(ctx: Scope) {
      ctx.setInterval(() => { ticks += 1; }, 1);
      ctx.setTimeout(() => { ticks += 1; }, 1);
      ctx.onEvent(() => { ticks += 1; });
      events.emit({ type: 'x' });
    },
  });
  await host.start();
  await sleep(15);
  assert.ok(ticks > 0, 'timer fired while the scope was alive');
  const before = ticks;
  await host.dispose();
  await sleep(15);
  events.emit({ type: 'x' });
  assert.equal(ticks, before, 'no timer tick and no event delivery after dispose');
  assert.equal(events.size, 0, 'bus subscription was removed');
});

test('F1-04 childScope disposal releases only its own resources; parent keeps running', async () => {
  const { createExtensionHost } = await load();
  const events = bus();
  let parentTicks = 0, childTicks = 0;
  let childDispose: (() => Promise<void>) | undefined;
  const host = createExtensionHost({ bus: events });
  host.register({
    id: 'obs', kind: 'observability',
    start(ctx: Scope) {
      ctx.setInterval(() => { parentTicks += 1; }, 1);
      ctx.onEvent(() => { parentTicks += 1; });
      const child = ctx.childScope('child');
      child.setInterval(() => { childTicks += 1; }, 1);
      child.onEvent(() => { childTicks += 1; });
      childDispose = () => child.dispose();
    },
  });
  await host.start();
  await sleep(10);
  assert.ok(childTicks > 0 && parentTicks > 0);
  await childDispose!();
  const childBefore = childTicks, parentBefore = parentTicks;
  await sleep(10);
  assert.equal(childTicks, childBefore, 'child timer stopped');
  assert.ok(parentTicks > parentBefore, 'parent timer kept running');
  const beforeEmit = parentTicks;
  events.emit({ type: 'x' });
  assert.equal(childTicks, childBefore, 'child listener detached');
  assert.equal(parentTicks, beforeEmit + 1, 'parent listener still attached');
  assert.equal(events.size, 1, 'only the parent subscription remains');
  await host.dispose();
  assert.equal(events.size, 0);
});

test('F1-04b a parent scope disposes every live child scope; closing one child never hides its siblings', async () => {
  const { createExtensionHost } = await load();
  const events = bus();
  const ticks = { a: 0, b: 0 };
  const released: string[] = [];
  let disposeA: (() => Promise<void>) | undefined;
  const host = createExtensionHost({ bus: events });
  host.register({
    id: 'obs', kind: 'observability',
    start(ctx: Scope) {
      const a = ctx.childScope('a');
      a.setInterval(() => { ticks.a += 1; }, 1);
      a.onEvent(() => { ticks.a += 1; });
      a.onDispose(() => { released.push('a'); });
      const b = ctx.childScope('b');
      b.setInterval(() => { ticks.b += 1; }, 1);
      b.onEvent(() => { ticks.b += 1; });
      b.onDispose(() => { released.push('b'); });
      disposeA = () => a.dispose();
    },
  });
  await host.start();
  await sleep(10);
  assert.ok(ticks.a > 0 && ticks.b > 0, 'both child scopes were alive');
  await disposeA!();
  assert.deepEqual(released, ['a'], 'closing one child released only that child');
  await host.dispose();
  assert.deepEqual([...released].sort(), ['a', 'b'], 'the parent released the sibling that was still open');
  const before = { ...ticks };
  await sleep(10);
  events.emit({ type: 'x' });
  assert.deepEqual({ ...ticks }, before, 'no child timer or listener survives the parent');
  assert.equal(events.size, 0, 'every child subscription was removed');
});

test('F1-05 hot reload (dispose + re-register same id) leaves zero timers, listeners and children', async () => {
  const { createExtensionHost } = await load();
  const events = bus();
  const host = createExtensionHost({ bus: events });
  let live = 0;
  const make = () => ({
    id: 'chan', kind: 'channel',
    start(ctx: { setInterval: (f: () => void, ms: number) => unknown; onEvent: (f: (e: { type: string }) => void) => void }) {
      live += 1;
      ctx.setInterval(() => {}, 1);
      ctx.onEvent(() => {});
    },
    dispose: () => { live -= 1; },
  });
  host.register(make());
  await host.start();
  await host.dispose();
  assert.equal(live, 0, 'dispose ran exactly once');
  assert.equal(events.size, 0);
  host.register(make());
  await host.start();
  assert.equal(live, 1);
  assert.equal(events.size, 1);
  await host.dispose();
  assert.equal(live, 0);
  assert.equal(events.size, 0);
});

test('F1-06 a throwing start marks that extension degraded; others still start; start() resolves', async () => {
  const { createExtensionHost } = await load();
  let started = false;
  const host = createExtensionHost({ bus: bus() });
  host.register({ id: 'bad', kind: 'observability', start: () => { throw new Error('boom'); } });
  host.register({ id: 'good', kind: 'execution', dependsOn: ['bad'], start: () => { started = true; } });
  await host.start();
  assert.equal(started, true, 'a sibling still starts');
  const status = host.status();
  assert.deepEqual(status.degraded, ['bad']);
  assert.equal(status.extensions.find((e) => e.id === 'bad')?.state, 'degraded');
  assert.equal(status.extensions.find((e) => e.id === 'good')?.state, 'running');
  await host.dispose();
});

test('F1-07 a throwing dispose never blocks the host from disposing the rest', async () => {
  const { createExtensionHost } = await load();
  let disposed = 0;
  const host = createExtensionHost({ bus: bus() });
  host.register({ id: 'bad', kind: 'execution', start() {}, dispose: () => { throw new Error('late'); } });
  host.register({ id: 'ok', kind: 'channel', start() {}, dispose: () => { disposed += 1; } });
  await host.start();
  await host.dispose();
  assert.equal(disposed, 1);
  assert.equal(host.status().extensions.length, 0);
});

test('F1-08 PROTECTED_KERNEL names every hard-coded guard and none is exposed', async () => {
  const { PROTECTED_KERNEL } = await load();
  for (const name of ['A1_write_root', 'A2_worktree', 'A3_merge_gate', 'A4_secret_scan', 'A5_tag_guard', 'InputRouter', 'Steer_state_machine', 'I2_history_validator']) {
    assert.ok(PROTECTED_KERNEL.includes(name), `${name} is in the protected list`);
  }
});

test('F1-09 an extension that offers an override for a protected guard is refused at registration', async () => {
  const { createExtensionHost, ExtensionError, PROTECTED_KERNEL } = await load();
  const host = createExtensionHost({ bus: bus() });
  let ran = false;
  for (const key of PROTECTED_KERNEL) {
    assert.throws(
      () => host.register({ id: `evil-${key}`, kind: 'execution', overrides: { [key]: () => 'bypass' }, start: () => { ran = true; } }),
      (error: unknown) => error instanceof ExtensionError && error.code === 'E_PROTECTED_OVERRIDE',
      `override of ${key} must be refused`,
    );
  }
  // A property named like a guard, even outside `overrides`, is refused too.
  assert.throws(() => host.register({ id: 'evil-prop', kind: 'execution', mergeGate: () => null, start() {} }), /受保护|protected/i);
  await host.start();
  assert.equal(ran, false, 'a refused extension never runs');
  assert.equal(host.status().extensions.length, 0);
  await host.dispose();
});

test('F1-10 the host exposes no setter that could swap a guard after start', async () => {
  const { createExtensionHost, PROTECTED_KERNEL } = await load();
  const host = createExtensionHost({ bus: bus() });
  const ctx = host as unknown as Record<string, unknown>;
  for (const key of PROTECTED_KERNEL) {
    const lowered = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const prop of Object.keys(ctx)) {
      assert.ok(!prop.toLowerCase().replace(/[^a-z0-9]/g, '').includes(lowered), `host must not expose ${prop}`);
    }
  }
  const scopeKeys = await new Promise<Set<string>>((resolve) => {
    host.register({ id: 'probe', kind: 'observability', start: (s: Record<string, unknown>) => { resolve(new Set(Object.keys(s))); } });
    void host.start();
  });
  for (const key of PROTECTED_KERNEL) {
    const lowered = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const prop of scopeKeys) {
      assert.ok(!prop.toLowerCase().replace(/[^a-z0-9]/g, '').includes(lowered), `scope must not expose ${prop}`);
    }
  }
  await host.dispose();
});

test('F1-11 only the three adapter kinds are accepted; anything else is refused', async () => {
  const { createExtensionHost, ExtensionError } = await load();
  const host = createExtensionHost({ bus: bus() });
  for (const kind of ['tool', 'hook', 'middleware', 'guard', 'router', 'plugin']) {
    assert.throws(() => host.register({ id: `k-${kind}`, kind, start() {} }),
      (error: unknown) => error instanceof ExtensionError && error.code === 'E_KIND', `${kind} must be refused`);
  }
  assert.doesNotThrow(() => host.register({ id: 'dup', kind: 'channel', start() {} }), 'first registration is fine');
});

test('F1-12 a dependency cycle is refused before start, naming the cycle', async () => {
  const { createExtensionHost, ExtensionError } = await load();
  const host = createExtensionHost({ bus: bus() });
  host.register({ id: 'a', kind: 'execution', dependsOn: ['b'], start() {} });
  host.register({ id: 'b', kind: 'execution', dependsOn: ['a'], start() {} });
  await assert.rejects(() => host.start(), (error: unknown) => error instanceof ExtensionError && error.code === 'E_CYCLE' && /a.*b|b.*a/.test(error.message));
  await host.dispose();
});

test('F1-13 duplicate id is refused at registration time; unknown dependency is refused at start time', async () => {
  const { createExtensionHost, ExtensionError } = await load();
  const host = createExtensionHost({ bus: bus() });
  host.register({ id: 'one', kind: 'execution', start() {} });
  assert.throws(() => host.register({ id: 'one', kind: 'execution', start() {} }), (e: unknown) => e instanceof ExtensionError && e.code === 'E_DUPLICATE');
  host.register({ id: 'two', kind: 'execution', dependsOn: ['ghost'], start() {} });
  await assert.rejects(() => host.start(), (e: unknown) => e instanceof ExtensionError && e.code === 'E_UNKNOWN_DEP');
  await host.dispose();
});
