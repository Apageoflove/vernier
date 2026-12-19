/** Projects: path checks, the store and seeding, the HTTP routes, and the provider draft routes. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { startWorkbench, type WorkbenchController } from '../../src/workbench/server.ts';
import type { ChatHttpContext } from '../../src/chat/http.ts';
import { createModelCatalog } from '../../src/chat/models.ts';
import { checkProjectPath, createProjectsService, projectName } from '../../src/chat/projects.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import type { Conversation, ChatSettings } from '../../src/chat/types.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

const temp = mkdtempSync(`${tmpRoot}/harness-projects-`);
after(() => rmSync(temp, { recursive: true, force: true }));
const dir = (name: string) => { const p = join(temp, name); mkdirSync(p, { recursive: true }); return p; };

test('checkProjectPath: existing directories pass, files, missing, relative, protected and own data fail, broad folders warn', () => {
  const ok = checkProjectPath(dir('alpha'));
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.name, 'alpha');
  assert.equal(ok.ok && ok.warning, null);
  const file = join(temp, 'note.txt');
  writeFileSync(file, 'x');
  const cases: Array<[unknown, RegExp]> = [
    [file, /文件/], [join(temp, 'missing'), /不存在/], ['relative/dir', /完整路径/], ['', /选择/], [42, /选择/],
    [`${temp}/../x`, /\.\./],
  ];
  for (const [input, reason] of cases) {
    const r = checkProjectPath(input);
    assert.equal(r.ok, false, String(input));
    assert.match(!r.ok ? r.reason : '', reason, String(input));
  }
  const guarded = dir('guarded');
  const blocked = checkProjectPath(join(guarded), { protectedRoots: [guarded] });
  assert.equal(blocked.ok, false);
  assert.match(!blocked.ok ? blocked.reason : '', /保护/);
  const runtime = dir('runtime-x');
  const own = checkProjectPath(dir('runtime-x/sub'), { runtime });
  assert.equal(own.ok, false);
  assert.match(!own.ok ? own.reason : '', /执衡自己的/);
  const home = checkProjectPath(dir('fakehome'), { home: join(temp, 'fakehome') });
  assert.match(home.ok && home.warning || '', /主目录/);
  const root = isWindows ? `${temp.slice(0, 2)}\\` : '/';
  const rootCheck = checkProjectPath(root, { protectedRoots: [] });
  if (rootCheck.ok) assert.match(rootCheck.warning ?? '', /根目录/);
  if (isWindows) {
    const system = checkProjectPath(process.env.SystemRoot ?? 'C:\\Windows');
    assert.equal(system.ok, false);
  }
  assert.equal(projectName('E:\\work\\demo\\'), 'demo');
  assert.ok(homedir());
});

function conversation(id: string, project: string, updatedAt: string, origin = 'user'): Conversation {
  return { id, title: id, project, modelId: null, mode: 'chat', permission: 'auto-edit', thinking: 'medium', pinned: false, archived: false, origin, createdAt: updatedAt, updatedAt, lastStatus: 'idle', unread: false };
}

test('projects service seeds from conversations once, adds, renames, pins, touches and removes', () => {
  const runtime = dir('rt-service');
  const store = openChatStore(runtime);
  const a = dir('seed-a'), b = dir('seed-b');
  store.saveConversation(conversation('c1', a, '2025-01-01T00:00:00Z'));
  store.saveConversation(conversation('c2', b, '2025-02-01T00:00:00Z'));
  store.saveConversation(conversation('c3', join(temp, 'deleted-dir'), '2025-03-01T00:00:00Z'));
  store.saveConversation(conversation('c4', dir('cron-only'), '2025-04-01T00:00:00Z', 'cron:j1'));
  const service = createProjectsService({ store, runtime, protectedRoots: () => [] });
  assert.deepEqual(service.list().map((p) => p.name), ['seed-b', 'seed-a'], 'newest first; missing folders and automated chats are skipped');

  const c = service.add({ path: dir('gamma') });
  assert.equal(service.list()[0]!.id, c.id, 'a new project shows first without any conversation');
  assert.equal(service.add({ path: c.path.toUpperCase() === c.path ? c.path : c.path }).id, c.id, 'adding again returns the same entry');
  assert.throws(() => service.add({ path: join(temp, 'nope') }), /不存在/);
  const renamed = service.update(c.id, { name: '伽马', pinned: true });
  assert.equal(renamed.name, '伽马');
  assert.equal(renamed.pinned, true);
  service.touch(a);
  assert.deepEqual(service.list().map((p) => p.name), ['伽马', 'seed-a', 'seed-b'], 'pinned first, then most recently used');
  service.remove(c.id);
  assert.equal(service.list().some((p) => p.id === c.id), false);
  assert.ok(existsSync(c.path), 'removing never deletes files');
  assert.throws(() => service.remove(c.id), /找不到/);

  service.remove(service.list().find((p) => p.name === 'seed-b')!.id);
  const again = createProjectsService({ store, runtime, protectedRoots: () => [] });
  assert.equal(again.list().some((p) => p.name === 'seed-b'), false, 'seeding runs once, so a removed project stays removed');
  store.db.close();
});

test('broad folders need explicit confirmation', () => {
  const runtime = dir('rt-broad');
  const store = openChatStore(runtime);
  const home = dir('home-like');
  const service = createProjectsService({ store, runtime, protectedRoots: () => [] });
  const original = process.env.USERPROFILE, originalHome = process.env.HOME;
  try {
    // homedir() reads these, so the warning path can be exercised without touching the real home directory.
    process.env.USERPROFILE = home; process.env.HOME = home;
    assert.throws(() => service.add({ path: home }), (error: Error & { status?: number }) => error.status === 409 && /主目录/.test(error.message));
    assert.equal(service.add({ path: home, allowBroad: true }).name, 'home-like');
  } finally {
    if (original === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = original;
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    store.db.close();
  }
});

const controller: WorkbenchController = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };

async function bootServer() {
  const runtime = dir(`rt-http-${Math.random().toString(36).slice(2, 8)}`);
  const store = openChatStore(runtime);
  const bus = createEventBus();
  const models = createModelCatalog({ runtime, bus, magpieBaseUrl: 'http://127.0.0.1:9', fetcher: (...args: Parameters<typeof fetch>) => fetch(...args) });
  const projects = createProjectsService({ store, runtime, protectedRoots: () => [] });
  const conversations: Conversation[] = [];
  const ctx = {
    bus, models, projects, providerTools: models.tools,
    settings: { get: () => ({ bot: { channels: [] } }) as unknown as ChatSettings, update: () => ({}) as ChatSettings },
    engine: {
      listConversations: () => conversations,
      createConversation: (input: { project: string }) => { const c = conversation(`c${conversations.length + 1}`, input.project, new Date().toISOString()); conversations.push(c); return c; },
    },
    memory: { read: () => ({ memory: '', user: '' }), write: () => undefined },
    skills: { list: () => [] },
  } as unknown as ChatHttpContext;
  const handle = await startWorkbench(controller, { port: 0, chat: ctx });
  const url = new URL(handle.url);
  const key = new URLSearchParams(url.hash.slice(1)).get('key') ?? '';
  const headers = { authorization: `Bearer ${key}`, origin: url.origin, 'content-type': 'application/json' };
  const call = (method: string, path: string, body?: unknown) => fetch(url.origin + path, { method, headers: method === 'GET' ? { authorization: headers.authorization } : headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { runtime, store, models, call, close: async () => { await handle.close(); store.db.close(); } };
}

test('projects HTTP routes: list, add, check, rename, pin, remove, and bootstrap and new conversations include them', async () => {
  const s = await bootServer();
  try {
    const json = async (r: Response, status = 200) => { const text = await r.text(); assert.equal(r.status, status, text); return JSON.parse(text); };
    assert.deepEqual((await json(await s.call('GET', '/api/chat/projects'))).projects, []);
    const path = dir('http-proj');
    const added = await json(await s.call('POST', '/api/chat/projects', { path }));
    assert.equal(added.project.name, 'http-proj');
    assert.equal(added.projects.length, 1);
    await json(await s.call('POST', '/api/chat/projects', { path: join(temp, 'missing') }), 400);
    await json(await s.call('POST', '/api/chat/projects', { path, extra: 1 }), 400);
    const check = await json(await s.call('POST', '/api/chat/projects/check', { path: join(temp, 'missing') }));
    assert.equal(check.ok, false);
    const id = added.project.id;
    const patched = await json(await s.call('PATCH', `/api/chat/projects/${id}`, { name: '新名字', pinned: true }));
    assert.equal(patched.project.name, '新名字');
    assert.equal(patched.project.pinned, true);
    await json(await s.call('PATCH', `/api/chat/projects/${id}`, { name: '' }), 400);
    await json(await s.call('PATCH', '/api/chat/projects/00000000-0000-0000-0000-000000000000', { pinned: false }), 404);
    const boot = await json(await s.call('GET', '/api/chat/bootstrap'));
    assert.equal(boot.projects.length, 1);
    const other = dir('via-conversation');
    await json(await s.call('POST', '/api/chat/conversations', { project: other }));
    assert.ok((await json(await s.call('GET', '/api/chat/projects'))).projects.some((p: { path: string }) => p.path.toLowerCase().endsWith('via-conversation')), 'a new conversation records its project');
    const removed = await json(await s.call('DELETE', `/api/chat/projects/${id}`, {}));
    assert.equal(removed.projects.some((p: { id: string }) => p.id === id), false);
    assert.ok(existsSync(path));
    await json(await s.call('DELETE', `/api/chat/projects/${id}`, {}), 404);
    await json(await s.call('PUT', '/api/chat/projects', {}), 405);
  } finally { await s.close(); }
});

test('provider draft routes: normalize, check and models work without saving, proxy setting round-trips and keys stay masked', async () => {
  const KEY = 'sk-route-secret-0123456789';
  const upstream = createServer((req, res) => {
    res.writeHead(req.headers.authorization === `Bearer ${KEY}` ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'auto/deepseek-v4.1-flash' }, { id: 'other' }] } : { error: 'x' }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const gw = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const s = await bootServer();
  try {
    const json = async (r: Response, status = 200) => { const text = await r.text(); assert.equal(r.status, status, text); return JSON.parse(text); };
    const normalized = await json(await s.call('POST', '/api/chat/providers/normalize', { baseUrl: `${gw}/v1/chat/completions`, api: 'openai-completions' }));
    assert.equal(normalized.base, `${gw}/v1`);
    assert.equal(normalized.chatUrl, `${gw}/v1/chat/completions`);
    const draft = { id: 'gw', name: 'GW', template: 'custom', api: 'openai-completions', baseUrl: `${gw}/v1/chat/completions`, apiKey: KEY, headers: {}, models: [], enabled: true };
    const check = await json(await s.call('POST', '/api/chat/providers/check', { provider: draft }));
    assert.equal(check.ok, true, JSON.stringify(check));
    assert.deepEqual(check.models, ['auto/deepseek-v4.1-flash', 'other']);
    assert.equal(existsSync(join(s.runtime, 'chat', 'providers.json')), false, 'testing a draft never saves it');
    const bad = await json(await s.call('POST', '/api/chat/providers/check', { provider: { ...draft, apiKey: 'sk-wrong-key-000000000' } }));
    assert.equal(bad.steps[0].error.kind, 'auth');
    assert.doesNotMatch(JSON.stringify(bad), /sk-wrong-key/);
    const listed = await json(await s.call('POST', '/api/chat/providers/models', { provider: { ...draft, models: [{ id: 'mine', manual: true }] } }));
    assert.deepEqual(listed.models.map((m: { id: string }) => m.id), ['auto/deepseek-v4.1-flash', 'other', 'mine']);

    await json(await s.call('POST', '/api/chat/providers/save', { ...draft, models: [{ id: 'auto/deepseek-v4.1-flash', contextWindow: 64000, sources: { contextWindow: 'user' } }] }));
    const stored = JSON.parse(readFileSync(join(s.runtime, 'chat', 'providers.json'), 'utf8'));
    assert.equal(stored.providers[0].baseUrl, `${gw}/v1`, 'the pasted endpoint is normalized on save');
    assert.equal(stored.providers[0].models[0].sources.contextWindow, 'user');
    const view = await json(await s.call('GET', '/api/chat/providers'));
    assert.notEqual(view.providers[0].apiKey, KEY);
    assert.match(view.providers[0].apiKey, /…/);
    const masked = await json(await s.call('POST', '/api/chat/providers/check', { provider: { ...draft, apiKey: view.providers[0].apiKey } }));
    assert.equal(masked.ok, true, 'a masked key resolves to the saved key for the same provider');
    await json(await s.call('POST', '/api/chat/providers/check', { provider: { ...draft, baseUrl: 'https://elsewhere.invalid/v1', apiKey: view.providers[0].apiKey } }), 400);
    const model = s.models.get('custom:gw/auto/deepseek-v4.1-flash');
    assert.equal(model?.contextWindow, 64000);

    const proxy = await json(await s.call('GET', '/api/chat/proxy'));
    assert.equal(proxy.setting.mode, 'system');
    const set = await json(await s.call('POST', '/api/chat/proxy', { mode: 'custom', url: 'http://u:pw@127.0.0.1:7890', magpie: false }));
    assert.equal(set.setting.url, 'http://u:***@127.0.0.1:7890');
    const kept = await json(await s.call('POST', '/api/chat/proxy', { ...set.setting, magpie: true }));
    assert.equal(kept.setting.magpie, true);
    assert.equal(JSON.parse(readFileSync(join(s.runtime, 'chat', 'providers.json'), 'utf8')).proxy.url, 'http://u:pw@127.0.0.1:7890', 'the masked password keeps the stored one');
    await json(await s.call('POST', '/api/chat/proxy', { mode: 'custom', url: 'ftp://x' }), 409);
    assert.equal(s.models.tools.proxyFor(`${gw}/v1/models`), null, 'loopback providers connect directly');
  } finally {
    await s.close();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('legacy import retries partial inserts and a failed completion marker without duplicating projects', () => {
  const runtime = dir('rt-retry');
  const store = openChatStore(runtime);
  try {
    store.saveConversation(conversation('older', dir('retry-older'), '2025-01-01T00:00:00Z'));
    store.saveConversation(conversation('newer', dir('retry-newer'), '2025-02-01T00:00:00Z'));
    const service = createProjectsService({ store, runtime, protectedRoots: () => [] });
    store.db.exec(`CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON projects WHEN NEW.name = 'retry-older'
      BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END`);
    assert.throws(() => service.list(), /fixture insert failure/);
    assert.ok(!store.getState('projects:seeded'));
    const partial = store.db.prepare('SELECT id, name FROM projects').all();
    assert.deepEqual(partial.map((p) => p.name), ['retry-newer']);
    store.db.exec(`DROP TRIGGER fail_insert;
      CREATE TEMP TRIGGER fail_marker BEFORE INSERT ON state WHEN NEW.key = 'projects:seeded'
      BEGIN SELECT RAISE(ABORT, 'fixture marker failure'); END`);
    assert.throws(() => service.list(), /fixture marker failure/);
    assert.ok(!store.getState('projects:seeded'));
    store.db.exec('DROP TRIGGER fail_marker');
    const final = service.list();
    assert.deepEqual(final.map((p) => p.name), ['retry-newer', 'retry-older']);
    assert.equal(final[0]!.id, partial[0]!.id);
    assert.equal(store.getState('projects:seeded'), true);
  } finally { store.db.close(); }
});

test('a temporary project directory read error leaves the legacy import pending', (t) => {
  const runtime = dir('rt-read-retry');
  const store = openChatStore(runtime);
  try {
    store.saveConversation(conversation('read-retry', dir('read-retry'), '2025-01-01T00:00:00Z'));
    const service = createProjectsService({ store, runtime, protectedRoots: () => [] });
    const failure = Object.assign(new Error('fixture busy directory'), { code: 'EBUSY' });
    t.mock.method(realpathSync, 'native', () => { throw failure; }, { times: 1 });
    assert.throws(() => service.list(), /fixture busy directory/);
    assert.ok(!store.getState('projects:seeded'));
    assert.deepEqual(service.list().map((p) => p.name), ['read-retry']);
    assert.equal(store.getState('projects:seeded'), true);
  } finally { store.db.close(); }
});
