/** 体检分区: injected probes keep the tests offline and fast; Magpie checks run against a loopback fixture server. */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createHealthSection, measureDirectory, runHealthCheck, type HealthProbes, type HealthReport } from '../../src/chat/insights/health.ts';
import type { InsightsDeps } from '../../src/chat/insights/index.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { ChatEngine, ChatSettings, ChatStore, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-insights-health-` + process.pid;
mkdirSync(root, { recursive: true });
const stores = new Set<ChatStore>();
after(() => {
  for (const store of stores) store.db.close();
  rmSync(root, { recursive: true, force: true });
});
let counter = 0;
const runtimeDir = () => join(root, `case-${++counter}`);

const GB = 1024 ** 3;
const autoModel: ModelInfo = { id: 'auto/test-model', label: 'Auto', source: 'magpie', providerId: 'magpie', api: 'openai-completions',
  toolCall: true, reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };

function makeDeps(overrides: { models?: Partial<ModelCatalog> & { magpieStatus?: () => unknown }; store?: ChatStore } = {}): InsightsDeps {
  const runtime = runtimeDir();
  const store = overrides.store ?? openChatStore(runtime);
  stores.add(store);
  const models = {
    list: () => [autoModel], get: (id: string) => (id === autoModel.id ? autoModel : null),
    refresh: async () => [autoModel], lastError: () => null, pick: () => autoModel,
    register: async () => null, listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start: () => {}, stop: () => {},
    ...overrides.models,
  } as unknown as ModelCatalog;
  return { runtime, store, bus: createEventBus(), models,
    settings: () => ({ defaultModelId: null }) as unknown as ChatSettings,
    engine: {} as unknown as ChatEngine, skills: () => [] };
}

/** Probes with every slow or environment-dependent part stubbed. */
function quietProbes(extra: HealthProbes = {}): HealthProbes {
  return { drives: () => [], cpuSample: async () => ({ busy: 0.2, cores: 8 }), memory: () => ({ free: 8 * GB, total: 16 * GB }),
    fetch: (async () => { throw new Error('offline fixture'); }) as typeof fetch, ...extra };
}

const item = (report: HealthReport, id: string) => report.items.find(i => i.id === id || i.id.startsWith(id));

test('disk space thresholds: error below 300MB, warn below 2GB, ok otherwise', async () => {
  const deps = makeDeps();
  const space = (free: number) => ({ bavail: free, bsize: 1, blocks: 200 * GB });
  for (const [free, level] of [[250 * 1024 ** 2, 'error'], [1.5 * GB, 'warn'], [50 * GB, 'ok']] as const) {
    const report = await runHealthCheck(deps, quietProbes({ drives: () => ['X:\\'], statfs: async () => space(free) }));
    const disk = item(report, 'disk:');
    assert.equal(disk?.level, level, `free=${free}`);
    if (level !== 'ok') assert.match(disk?.hint ?? '', /清理/);
  }
});

test('Magpie probe skips non-loopback gateways without fetching', async () => {
  let fetched = 0;
  const deps = makeDeps({ models: { magpieStatus: () => ({ gateway: 'http://magpie.example.com', lastAttemptAt: null, lastSuccessAt: null, lastError: null }) } });
  const report = await runHealthCheck(deps, quietProbes({
    fetch: (async () => { fetched++; throw new Error('must not fetch'); }) as typeof fetch }));
  assert.equal(fetched, 0);
  assert.equal(item(report, 'magpie')?.level, 'skip');
  assert.match(item(report, 'magpie')?.detail ?? '', /非本机/);
});

test('Magpie probe does not fetch or expose malformed or credentialed URLs', async () => {
  let fetched = 0;
  const probes = quietProbes({ fetch: (async () => { fetched++; throw new Error('must not fetch'); }) as typeof fetch });
  const marker = 'synthetic-gateway-value';
  for (const gateway of [marker, `http://fixture:${marker}@127.0.0.1:1234`]) {
    const deps = makeDeps({ models: { magpieStatus: () => ({ gateway, lastAttemptAt: null, lastSuccessAt: null, lastError: null }) } });
    const magpie = item(await runHealthCheck(deps, probes), 'magpie');
    assert.equal(magpie?.level, 'warn');
    assert.doesNotMatch(JSON.stringify(magpie), new RegExp(marker));
  }
  assert.equal(fetched, 0);
});

async function withServer(handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
  run: (url: string) => Promise<void>): Promise<void> {
  const server: Server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    await run(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test('Magpie probe reports model counts for a healthy loopback gateway', async () => {
  await withServer((req, res) => {
    assert.equal(req.url, '/v1/models');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'auto/a' }, { id: 'auto/b' }, { id: 'vendor/c' }] }));
  }, async url => {
    const deps = makeDeps({ models: { magpieStatus: () => ({ gateway: url, lastAttemptAt: null, lastSuccessAt: null, lastError: null }) } });
    const report = await runHealthCheck(deps, quietProbes({ fetch: globalThis.fetch }));
    const magpie = item(report, 'magpie');
    assert.equal(magpie?.level, 'ok');
    assert.match(magpie?.detail ?? '', /3 个模型（auto\/\* 2 个）/);
  });
});

test('Magpie probe flags HTTP errors and timeouts', async () => {
  await withServer((req, res) => { res.statusCode = 503; res.end('down'); }, async url => {
    const deps = makeDeps({ models: { magpieStatus: () => ({ gateway: url, lastAttemptAt: null, lastSuccessAt: null, lastError: null }) } });
    const report = await runHealthCheck(deps, quietProbes({ fetch: globalThis.fetch }));
    assert.equal(item(report, 'magpie')?.level, 'error');
    assert.match(item(report, 'magpie')?.detail ?? '', /HTTP 503/);
  });
  await withServer((req, res) => { setTimeout(() => res.end('{}'), 2000).unref(); }, async url => {
    const deps = makeDeps({ models: { magpieStatus: () => ({ gateway: url, lastAttemptAt: null, lastSuccessAt: null, lastError: null }) } });
    const report = await runHealthCheck(deps, quietProbes({ fetch: globalThis.fetch, magpieTimeoutMs: 300 }));
    const magpie = item(report, 'magpie');
    assert.equal(magpie?.level, 'error');
    assert.match(magpie?.detail ?? '', /无响应/);
  });
});

test('auto/* check warns when the route is missing, the refresh failed, or the default model is gone', async () => {
  const deps = makeDeps({ models: {
    list: () => [], get: () => null,
    magpieStatus: () => ({ gateway: 'http://127.0.0.1:3425', lastAttemptAt: new Date().toISOString(), lastSuccessAt: null, lastError: 'Magpie 模型目录刷新失败：HTTP 500' }),
  } });
  const report = await runHealthCheck(deps, quietProbes());
  const routes = item(report, 'auto-routes');
  assert.equal(routes?.level, 'warn');
  assert.match(routes?.detail ?? '', /没有 auto\/\* 路由/);
  assert.match(routes?.detail ?? '', /HTTP 500/);
  assert.match(routes?.hint ?? '', /Magpie/);
});

test('auto/* check flags stuck auto turns from the store without any model request', async () => {
  const store = openChatStore(runtimeDir());
  const started = new Date(Date.now() - 30 * 60_000).toISOString();
  store.db.prepare(`INSERT INTO turns (id, conversation_id, started_at, json) VALUES (?, ?, ?, ?)`)
    .run('t-stuck', 'c1', started, JSON.stringify({ id: 't-stuck', conversationId: 'c1', modelId: 'auto/test-model', status: 'running', startedAt: started }));
  const deps = makeDeps({ store });
  const report = await runHealthCheck(deps, quietProbes());
  const routes = item(report, 'auto-routes');
  assert.equal(routes?.level, 'warn');
  assert.match(routes?.detail ?? '', /已运行超过/);
  assert.match(routes?.hint ?? '', /挂起/);
});

test('CPU and memory probes map to warn and error levels', async () => {
  const deps = makeDeps();
  const hot = await runHealthCheck(deps, quietProbes({ cpuSample: async () => ({ busy: 0.93, cores: 8 }) }));
  assert.equal(item(hot, 'cpu')?.level, 'warn');
  const low = await runHealthCheck(deps, quietProbes({ memory: () => ({ free: 400 * 1024 ** 2, total: 16 * GB }) }));
  assert.equal(item(low, 'memory')?.level, 'error');
});

test('a throwing probe becomes a skipped item instead of failing the whole report', async () => {
  const deps = makeDeps();
  const report = await runHealthCheck(deps, quietProbes({ drives: () => ['X:\\'], statfs: async () => { throw new Error('IO 错误'); } }));
  const disk = item(report, 'disk:');
  assert.equal(disk?.level, 'skip');
  assert.match(disk?.detail ?? '', /IO 错误/);
  assert.ok(report.items.length >= 6);
});

test('measureDirectory sums sizes, names the largest subdirectories and flags truncation', async () => {
  const dir = join(root, 'walk');
  mkdirSync(join(dir, 'a'), { recursive: true });
  mkdirSync(join(dir, 'b'), { recursive: true });
  writeFileSync(join(dir, 'a', 'f1'), Buffer.alloc(1000));
  writeFileSync(join(dir, 'a', 'f2'), Buffer.alloc(500));
  writeFileSync(join(dir, 'b', 'f3'), Buffer.alloc(200));
  const full = await measureDirectory(dir, 100);
  assert.deepEqual([full.bytes, full.files, full.truncated], [1700, 3, false]);
  assert.equal(full.top[0]?.name, 'a');
  const capped = await measureDirectory(dir, 2);
  assert.equal(capped.truncated, true);
  assert.ok(capped.files <= 2);
});

test('the section caches for 30 seconds, post(run) forces a fresh check, and start() emits on warnings', async () => {
  let clock = 1_000_000;
  const deps = makeDeps();
  const events: unknown[] = [];
  deps.bus.subscribe(event => events.push(event));
  const section = createHealthSection(deps, { ...quietProbes(), now: () => clock });
  /** Check the field exposed by both the cached and forced health responses. */
  function assertTimestamp(report: unknown): asserts report is Pick<HealthReport, 'checkedAt'> {
    assert.ok(report && typeof report === 'object' && 'checkedAt' in report && typeof report.checkedAt === 'string');
  }
  assert.ok(section.get && section.post && section.close);
  const first = await section.get(new URLSearchParams());
  assertTimestamp(first);
  clock += 5_000;
  const second = await section.get(new URLSearchParams());
  assertTimestamp(second);
  assert.equal(second.checkedAt, first.checkedAt, 'within the cache window the same report is served');
  clock += 5_000;
  const fresh = await section.post('run', {});
  assertTimestamp(fresh);
  assert.notEqual(fresh.checkedAt, first.checkedAt);
  const invalid = section.post('nope', {});
  assert.ok(invalid instanceof Promise);
  await assert.rejects(invalid, /没有这个操作/);

  // A failing Magpie makes the startup check emit exactly one insights_health event.
  const section2 = createHealthSection(deps, { ...quietProbes(), now: () => clock });
  assert.ok(section2.start && section2.get && section2.close);
  section2.start();
  await section2.get(new URLSearchParams());
  await section2.close();
  const healthEvents = events.filter(e => (e as { type?: string }).type === 'insights_health') as { visibility?: string; payload: { level: string; errorCount: number; summary: string } }[];
  assert.equal(healthEvents.length, 1);
  assert.equal(healthEvents[0]!.visibility, 'session');
  assert.equal(healthEvents[0]!.payload.level, 'error');
  assert.ok(healthEvents[0]!.payload.errorCount >= 1);
  await section.close();
});

test('model health separates startup and usable explicit providers from a missing selected route', async () => {
  const status = () => ({ gateway:'http://127.0.0.1:3425', lastAttemptAt:new Date().toISOString(), lastSuccessAt:null, lastError:null });
  const pending=makeDeps({models:{list:()=>[],get:()=>null,magpieStatus: status}});
  assert.equal(item(await runHealthCheck(pending,quietProbes()),'auto-routes')?.level,'ok');
  const direct=makeDeps({models:{list:()=>[{...autoModel,id:'fixture/explicit'}],get:()=>null}});
  assert.equal(item(await runHealthCheck(direct,quietProbes()),'auto-routes')?.level,'ok');
  direct.settings=()=>({defaultModelId:'auto/missing'} as ChatSettings);
  assert.equal(item(await runHealthCheck(direct,quietProbes()),'auto-routes')?.level,'warn');
});
