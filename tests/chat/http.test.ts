/** Exercise the chat HTTP routes, SSE stream, masking, file suggestions and static serving. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer, type Server } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { startWorkbench, type WorkbenchController } from '../../src/workbench/server.ts';
import { createChatHttp, fuzzyScore, maskBot, maskKey, maskProxy, recentProjectsOf, restoreBot, suggestFiles, type ChatHttpContext } from '../../src/chat/http.ts';
import type { BotSettings, ChatEvent, ChatSettings, Conversation, CronJob, CustomProvider, ModelInfo, SteerEntry, Turn } from '../../src/chat/types.ts';
import { abs, isWindows, tmpRoot } from '../helpers/platform.ts';
import { defaultProtectedRoots } from '../../src/platform.ts';

mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(`${tmpRoot}/harness-chat-http-`);
after(() => rmSync(temp, { recursive: true, force: true }));

const feishuSecret = 'feishu-secret-0123456789';
const providerKey = 'sk-provider-secret-abcd';

/** Build a chat context of in-memory fakes and expose what the routes did. */
function fakeContext() {
  const listeners = new Set<(event: ChatEvent) => void>();
  const history: ChatEvent[] = [];
  let seq = 0;
  const bus = {
    emit(event: ChatEvent) { const stamped = { ...event, seq: ++seq }; history.push(stamped); for (const l of listeners) l(stamped); },
    subscribe(listener: (event: ChatEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    since(after: number) { return history.filter((e) => (e.seq ?? 0) > after); },
    listeners,
  };
  const bot: BotSettings = { enabled: false, name: 'bot', persona: '', modelId: null, project: '', access: 'read',
    channels: [{ kind: 'feishu', enabled: true, appId: 'app', appSecret: feishuSecret, allowUsers: [] }, { kind: 'telegram', enabled: false, token: 'short', proxy: '', allowUsers: [] }] };
  let settings: ChatSettings = {
    defaultModelId: null, permission: 'auto-edit', thinking: 'medium', theme: 'system', fontSize: 14, sendKey: 'enter', shell: 'powershell',
    commandAllowlist: ['git status'], subagents: { enabled: true, maxParallel: 3, models: {}, agents: {}, verifyGate: true },
    learning: { memory: true, skills: true, review: true, reviewModelId: null, nudgeInterval: 10 },
    compaction: { enabled: true, thresholdPercent: 80 }, cron: { enabled: true }, bot,
    protectedRoots: [], engine: { shellTimeoutSec: 300, allowNonUtf8Edits: false, postEditTypeCheck: true, fallbackModelId: null, fallbackAfter: 2, turnBudgetTokens: 0 },
  };
  const conversations = new Map<string, Conversation>();
  const calls: Array<[string, ...unknown[]]> = [];
  let counter = 0;
  const model: ModelInfo = { id: 'auto/x', label: 'X', source: 'magpie', providerId: 'magpie', api: 'openai-completions', toolCall: true, reasoning: false, vision: false, contextWindow: 1000, maxOutputTokens: 100, pricing: null };
  let providers: CustomProvider[] = [{ id: 'p1', name: 'P1', template: 'openai', api: 'openai-completions', baseUrl: 'https://example.invalid/v1', apiKey: providerKey, headers: { Authorization: 'Bearer secret-header-value-1234', 'X-Plain': 'visible' }, models: [], enabled: true }];
  let memory = { memory: 'M', user: 'U', revision: 'r0' };
  const jobs: CronJob[] = [];
  const now = () => new Date(Date.UTC(2025, 0, 1, 0, 0, counter)).toISOString();
  const need = (id: string) => { const c = conversations.get(id); if (!c) throw Object.assign(new Error('no such conversation'), { status: 404 }); return c; };
  const ctx: ChatHttpContext = {
    bus,
    settings: { get: () => settings, update: (patch) => { settings = { ...settings, ...patch }; calls.push(['settings', patch]); return settings; } },
    models: {
      list: () => [model], get: (id) => id === model.id ? model : null, refresh: async () => [model], pick: () => model, register: async () => ({}),
      listProviders: () => providers,
      saveProvider: async (p) => { providers = [...providers.filter((x) => x.id !== p.id), p]; calls.push(['saveProvider', p]); },
      deleteProvider: async (id) => { providers = providers.filter((x) => x.id !== id); },
      testProvider: async (id) => ({ ok: true, detail: `tested ${id}`, models: ['m'] }),
      start() {}, stop() {},
    },
    engine: {
      listConversations: () => [...conversations.values()],
      createConversation: (input) => {
        counter++;
        const c: Conversation = { id: `c${counter}`, title: input.title ?? '新会话', project: input.project, modelId: input.modelId ?? null, mode: 'chat', permission: input.permission ?? 'auto-edit', thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: now(), updatedAt: now(), lastStatus: 'idle', unread: false };
        conversations.set(c.id, c); return c;
      },
      updateConversation: (id, patch) => { const c = { ...need(id), ...patch }; conversations.set(id, c); return c; },
      deleteConversation: async (id) => { need(id); conversations.delete(id); },
      getConversation: (id) => ({ conversation: need(id), turns: [] as Turn[] }),
      send: async (id, input) => { need(id); calls.push(['send', id, input]); return { turnId: 't1' }; },
      runToCompletion: async () => { throw new Error('unused'); },
      runAutomationText: async () => { throw new Error('unused'); },
      continue: async () => { throw new Error('unused'); },
      abort: async (id) => { calls.push(['abort', id]); },
      resolveApproval: (approvalId, decision) => { calls.push(['approval', approvalId, decision]); },
      undo: async (id, turnId) => { calls.push(['undo', id, turnId]); return { restored: ['a.ts'], conflicts: [] }; },
      compact: async (id) => { calls.push(['compact', id]); },
      search: (query) => [{ conversationId: 'c1', turnId: 't1', title: 'T', snippet: query, at: now() }],
      close: async () => {},
    },
    cron: {
      list: () => jobs,
      save: (input) => { const job = { id: input.id ?? 'j1', name: input.name ?? 'job', ...input } as CronJob; jobs.push(job); return job; },
      remove: (id) => { calls.push(['cronRemove', id]); },
      runNow: (id) => { calls.push(['cronRun', id]); },
    },
    bot: { status: () => ({ enabled: false, channels: [] }), applySettings: (s) => { calls.push(['applyBot', s]); } },
    memory: { read: () => memory, write: ({expectedRevision, ...patch}) => { assert.equal(expectedRevision, memory.revision); return memory = { ...memory, ...patch, revision: 'r1' }; } },
    skills: { list: () => [{ name: 'deploy', description: '部署', source: 'runtime' }] },
    version: '9.9.9',
  };
  return { ctx, bus, calls, getSettings: () => settings, getProviders: () => providers };
}

const controller: WorkbenchController = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };

/** Start a server with fakes and return request helpers bound to its capability. */
async function boot() {
  const fake = fakeContext();
  const handle = await startWorkbench(controller, { port: 0, chat: fake.ctx, ssePingMs: 40 });
  const url = new URL(handle.url);
  const key = new URLSearchParams(url.hash.slice(1)).get('key') ?? '';
  const headers = { authorization: `Bearer ${key}`, origin: url.origin, 'content-type': 'application/json' };
  const get = (path: string) => fetch(url.origin + path, { headers: { authorization: headers.authorization } });
  const post = (path: string, body: unknown) => fetch(url.origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { ...fake, handle, url, key, headers, get, post };
}

test('chat routes require the capability and the exact Origin on POST', async () => {
  const s = await boot();
  try {
    assert.equal((await fetch(s.url.origin + '/api/chat/bootstrap')).status, 401);
    assert.equal((await fetch(s.url.origin + '/api/chat/bootstrap', { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const foreign = await fetch(s.url.origin + '/api/chat/search', { method: 'POST', headers: { ...s.headers, origin: 'http://example.invalid' }, body: '{"query":"x"}' });
    assert.equal(foreign.status, 403);
    const { origin: _origin, ...noOrigin } = s.headers;
    assert.equal((await fetch(s.url.origin + '/api/chat/search', { method: 'POST', headers: noOrigin, body: '{"query":"x"}' })).status, 403);
    assert.equal((await fetch(s.url.origin + '/api/chat/search', { method: 'POST', headers: { ...s.headers, 'content-type': 'text/plain' }, body: '{"query":"x"}' })).status, 415);
    assert.equal((await s.get('/api/chat/nothing')).status, 404);
    assert.equal((await s.post('/api/chat/bootstrap', {})).status, 405);
    assert.equal((await s.get('/api/chat/search')).status, 405);
  } finally { await s.handle.close(); }
});

test('O2 workbench routes require an explicit target project and preserve the transfer payload', async () => {
  const s = await boot();
  try {
    const src = s.ctx.engine.createConversation({ project: abs('old') });
    const bundle = { format: 'zhiheng-chat-text-v1', title: '合成对话', sourceId: src.id, turns: [] };
    s.ctx.engine.exportTranscript = id => { assert.equal(id, src.id); return bundle; };
    s.ctx.engine.importTranscript = (value, project) => {
      assert.deepEqual(value, bundle);
      return s.ctx.engine.createConversation({ project, permission: 'ask' });
    };
    const exported = await s.get(`/api/chat/conversations/${src.id}/export-text`);
    assert.equal(exported.status, 200);
    assert.deepEqual(await exported.json(), bundle);
    assert.equal((await s.post('/api/chat/import-transcript', { bundle })).status, 400);
    const imported = await s.post('/api/chat/import-transcript', { project: abs('new'), bundle });
    assert.equal(imported.status, 200);
    assert.equal((await imported.json()).project, abs('new'));
  } finally { await s.handle.close(); }
});

test('every chat route handles a valid request and rejects an invalid one', async () => {
  const s = await boot();
  try {
    const ok = async (response: Response) => { const text = await response.text(); assert.equal(response.status, 200, text); return JSON.parse(text); };
    const bad = async (response: Response, status = 400) => { assert.equal(response.status, status, await response.text()); };

    const created = await ok(await s.post('/api/chat/conversations', { project: abs('agent/demo'), title: 'hi', permission: 'ask' }));
    assert.equal(created.permission, 'ask');
    await bad(await s.post('/api/chat/conversations', { project: 'C:/Windows' }));
    await bad(await s.post('/api/chat/conversations', { project: abs('a'), extra: 1 }));
    await bad(await s.post('/api/chat/conversations', { project: abs('a'), title: 'x'.repeat(201) }));

    const boot1 = await ok(await s.get('/api/chat/bootstrap'));
    assert.equal(boot1.version, '9.9.9');
    assert.deepEqual(boot1.protectedRootsFloor, defaultProtectedRoots());
    assert.deepEqual(boot1.recentProjects, [abs('agent/demo')]);
    assert.ok(boot1.commands.some((c: { name: string }) => c.name === '/new'));
    assert.ok(boot1.commands.some((c: { name: string; action: string }) => c.name === '/deploy'));
    assert.equal(boot1.settings.bot.channels[0].appSecret, maskKey(feishuSecret));
    assert.equal(JSON.stringify(boot1).includes(feishuSecret), false);

    const id = created.id as string;
    assert.equal((await ok(await s.get(`/api/chat/conversations/${id}`))).conversation.id, id);
    await bad(await s.get('/api/chat/conversations/missing'), 404);
    await bad(await s.get('/api/chat/conversations/bad%20id'), 404);
    assert.equal((await ok(await s.post(`/api/chat/conversations/${id}/update`, { pinned: true, thinking: 'high' }))).pinned, true);
    await bad(await s.post(`/api/chat/conversations/${id}/update`, { pinned: 'yes' }));
    assert.deepEqual(await ok(await s.post(`/api/chat/conversations/${id}/send`, { text: '你好', delivery: 'followUp', attachments: [{ kind: 'file', path: 'a.ts' }] })), { turnId: 't1' });
    await bad(await s.post(`/api/chat/conversations/${id}/send`, { text: '' }));
    await bad(await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', delivery: 'later' }));
    await bad(await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', attachments: [{ kind: 'image', name: 'a', mime: 'image/svg+xml', dataBase64: 'AA==' }] }));
    const frame = { atSec: 1.5, mime: 'image/jpeg', dataBase64: 'AAAA' };
    const video = { kind: 'video', name: 'demo.mp4', mime: 'video/mp4', path: 'D:\\rec\\demo.mp4', sizeBytes: 1234, durationSec: 42, frames: [frame] };
    assert.deepEqual(await ok(await s.post(`/api/chat/conversations/${id}/send`, { text: 'v', attachments: [video, { kind: 'image', name: 'a.png', mime: 'image/png', dataBase64: 'AA==', path: 'D:\\a.png', width: 2000, height: 1500 }] })), { turnId: 't1' });
    assert.deepEqual((s.calls.findLast((c) => c[0] === 'send')![2] as { attachments: unknown[] }).attachments[0], video);
    const sendBad = async (attachment: Record<string, unknown>, label: string) => {
      const res = await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', attachments: [attachment] });
      assert.equal(res.status, 400, label);
    };
    const { path: _drop, ...noPath } = video;
    await sendBad(noPath, 'video without path');
    await sendBad({ ...video, videoRef: '../secret' }, 'storage reference from client');
    await sendBad({ ...video, original: { scope: 'a'.repeat(64), dataBase64: 'A'.repeat(2 * 1024 * 1024 + 4) } }, 'oversized original');
    await sendBad({ ...video, path: '' }, 'video with empty path');
    await sendBad({ ...video, frames: Array.from({ length: 9 }, () => frame) }, 'nine frames');
    await sendBad({ ...video, frames: [{ ...frame, mime: 'image/png' }] }, 'png frame');
    await sendBad({ ...video, frames: [{ ...frame, dataBase64: 'not base64!' }] }, 'bad frame data');
    await sendBad({ ...video, frames: [{ ...frame, dataBase64: 'A'.repeat(2_000_004) }] }, 'oversized frame');
    await sendBad({ ...video, frames: [{ ...frame, extra: 1 }] }, 'extra frame field');
    await sendBad({ ...video, durationSec: -1 }, 'negative duration');
    await sendBad({ ...video, durationSec: Number.NaN }, 'NaN duration');
    await sendBad({ ...video, sizeBytes: 1.5 }, 'fractional size');
    await sendBad({ ...video, mime: 'video/x-matroska' }, 'unknown video mime');
    await sendBad({ ...video, poster: 'blob:x' }, 'front-end field');
    await sendBad({ kind: 'image', name: 'a', mime: 'image/png', dataBase64: 'AA==', url: 'blob:x' }, 'image front-end field');
    await sendBad({ kind: 'image', name: 'a', mime: 'image/png', dataBase64: 'AA==', width: 9000 }, 'image too wide');
    await sendBad({ kind: 'image', name: 'a', mime: 'image/png', dataBase64: 'AA==', path: '' }, 'image with empty path');
    const eightFrames = { ...video, frames: Array.from({ length: 8 }, () => frame) };
    const twelveImages = Array.from({ length: 12 }, () => ({ kind: 'image', name: 'a', mime: 'image/png', dataBase64: 'AA==' }));
    const tooMany = await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', attachments: [eightFrames, ...twelveImages, { kind: 'image', name: 'a', mime: 'image/png', dataBase64: 'AA==' }] });
    assert.equal(tooMany.status, 400);
    assert.match((await tooMany.json()).error, /最多 20 张图片（含视频关键帧）/);
    assert.equal((await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', attachments: [eightFrames, ...twelveImages] })).status, 200, 'exactly 20 pictures is allowed');
    assert.deepEqual(await ok(await s.post(`/api/chat/conversations/${id}/abort`, {})), { ok: true });
    await bad(await s.post(`/api/chat/conversations/${id}/abort`, { now: true }));
    assert.deepEqual(await ok(await s.post(`/api/chat/conversations/${id}/undo`, { turnId: 't1' })), { restored: ['a.ts'], conflicts: [] });
    await bad(await s.post(`/api/chat/conversations/${id}/undo`, {}));
    assert.deepEqual(await ok(await s.post(`/api/chat/conversations/${id}/compact`, {})), { ok: true });
    assert.deepEqual(await ok(await s.post('/api/chat/approvals/ap-1', { decision: 'allow_always' })), { ok: true });
    await bad(await s.post('/api/chat/approvals/ap-1', { decision: 'maybe' }));
    assert.equal((await ok(await s.post('/api/chat/search', { query: 'needle' }))).hits[0].snippet, 'needle');
    await bad(await s.post('/api/chat/search', { query: 5 }));

    const settings = await ok(await s.post('/api/chat/settings', { theme: 'dark', learning: { review: false, correctionsOnly:true, memoryTokenBudget:384 }, engine:{turnBudgetTokens:12345} }));
    assert.equal(settings.theme, 'dark');
    assert.equal(settings.learning.review, false);
    assert.equal(settings.learning.memory, true);
    assert.equal(settings.learning.correctionsOnly, true);
    assert.equal(settings.learning.memoryTokenBudget, 384);
    for (const invalid of [0, 32769, '384']) {
      await bad(await s.post('/api/chat/settings', { learning: { memoryTokenBudget: invalid } }));
    }
    assert.equal(settings.engine.turnBudgetTokens, 12345);
    await bad(await s.post('/api/chat/settings', { engine:{turnBudgetTokens:-1} }));
    await bad(await s.post('/api/chat/settings', { theme: 'pink' }));
    await bad(await s.post('/api/chat/settings', { learning: { unknown: 1 } }));
    await bad(await s.post('/api/chat/settings', { fontSize: 99 }));
    const roots = isWindows ? ['D:\\data', 'D:/data/'] : ['/srv/data', '/srv/data/'];
    assert.deepEqual((await ok(await s.post('/api/chat/settings', { protectedRoots: roots }))).protectedRoots, [...defaultProtectedRoots(), isWindows ? 'D:\\data' : '/srv/data']);
    assert.deepEqual((await ok(await s.post('/api/chat/settings', { protectedRoots: [] }))).protectedRoots, defaultProtectedRoots(), 'the platform floor cannot be cleared');
    await bad(await s.post('/api/chat/settings', { protectedRoots: ['relative/dir'] }));
    await bad(await s.post('/api/chat/settings', { protectedRoots: 'C:\\' }));

    assert.equal((await ok(await s.post('/api/chat/models/refresh', {}))).models[0].id, 'auto/x');
    await bad(await s.post('/api/chat/models/refresh', { force: true }));
    assert.deepEqual(await ok(await s.post('/api/chat/providers/test', { id: 'p1' })), { ok: true, detail: 'tested p1', models: ['m'] });
    await bad(await s.post('/api/chat/providers/test', {}));
    await bad(await s.post('/api/chat/providers/save', { id: 'p2', name: 'P2', template: 'openai', api: 'openai-completions', baseUrl: 'file:///x', apiKey: '', headers: {}, models: [], enabled: true }));
    assert.deepEqual((await ok(await s.post('/api/chat/providers/delete', { id: 'p1' }))).providers, []);
    await bad(await s.post('/api/chat/providers/delete', { id: 1 }));

    const draft = await ok(await s.get('/api/chat/memory'));
    await bad(await s.post('/api/chat/memory', { memory: 'missing revision' }));
    const memory = await ok(await s.post('/api/chat/memory', { memory: 'new memory', expectedRevision: draft.revision }));
    assert.equal(memory.memory, 'new memory');
    assert.equal(memory.skills[0].name, 'deploy');
    const saved = await ok(await fetch(s.url.origin + '/api/chat/memory', {
      method: 'PUT', headers: s.headers, body: JSON.stringify({ user: 'U', expectedRevision: memory.revision }),
    }));
    assert.equal(saved.user, 'U');
    assert.equal((await ok(await s.get('/api/chat/memory'))).user, 'U');
    await bad(await s.post('/api/chat/memory', { soul: 'x' }));

    const job = await ok(await s.post('/api/chat/cron/save', { name: 'daily', prompt: 'p', schedule: { type: 'daily', time: '09:30' } }));
    assert.equal(job.name, 'daily');
    await bad(await s.post('/api/chat/cron/save', { schedule: { type: 'daily', time: '25:00' } }));
    await bad(await s.post('/api/chat/cron/save', { nextRunAt: 'x' }));
    assert.equal((await ok(await s.get('/api/chat/cron'))).jobs.length, 1);
    assert.deepEqual(await ok(await s.post('/api/chat/cron/run', { id: 'j1' })), { ok: true });
    assert.deepEqual(await ok(await s.post('/api/chat/cron/delete', { id: 'j1' })), { ok: true });
    await bad(await s.post('/api/chat/cron/run', { id: '' }));

    assert.deepEqual((await ok(await s.get('/api/chat/bot'))).status, { enabled: false, channels: [] });
    await bad(await s.post('/api/chat/bot', { access: 'admin' }));
    await bad(await s.post('/api/chat/files/suggest', { project: abs('a') }));
    assert.deepEqual(await ok(await s.post(`/api/chat/conversations/${id}/delete`, {})), { ok: true });
    await bad(await s.post(`/api/chat/conversations/${id}/delete`, {}), 404);

    assert.ok(s.calls.some((c) => c[0] === 'send' && (c[2] as { delivery: string }).delivery === 'followUp'));
    assert.ok(s.calls.some((c) => c[0] === 'approval' && c[2] === 'allow_always'));
    assert.ok(s.calls.some((c) => c[0] === 'cronRun'));
  } finally { await s.handle.close(); }
});

/** S1: the steer queue routes expose the engine's durable queue and refuse malformed input. */
test('steer queue routes list, withdraw, edit and reorder, and reject malformed input', async () => {
  const s = await boot();
  try {
    const ok = async (response: Response) => { const text = await response.text(); assert.equal(response.status, 200, text); return JSON.parse(text); };
    const bad = async (response: Response, status = 400) => { assert.equal(response.status, status, await response.text()); };

    const created = await ok(await s.post('/api/chat/conversations', { project: abs('agent/steer') }));
    const id = created.id as string;
    const entry: SteerEntry = { id: 'steer-1', conversationId: id, turnId: 't1', text: '改成新要求', attachments: [], mode: 'steer', status: 'queued', while: 'model_stream', submittedAt: '2026-12-08T00:00:00.000Z' };

    s.ctx.engine.steerQueue = (conversationId) => { assert.equal(conversationId, id); return [entry]; };
    s.ctx.engine.withdrawSteer = async (conversationId, steerId) => { callsOf(s).push(['withdraw', conversationId, steerId]); return true; };
    s.ctx.engine.editSteer = async (conversationId, steerId, patch) => { callsOf(s).push(['edit', conversationId, steerId, patch]); return { ...entry, ...patch } as never; };
    s.ctx.engine.reorderSteer = async (conversationId, orderedIds) => { callsOf(s).push(['reorder', conversationId, orderedIds]); return orderedIds.length; };

    assert.deepEqual((await ok(await s.post(`/api/chat/conversations/${id}/steer-queue`, {}))).entries, [entry]);
    await bad(await s.post(`/api/chat/conversations/${id}/steer-queue`, { extra: 1 }));

    assert.deepEqual(await ok(await s.post(`/api/chat/conversations/${id}/steer-withdraw`, { steerId: 'steer-1' })), { ok: true });
    await bad(await s.post(`/api/chat/conversations/${id}/steer-withdraw`, {}));
    await bad(await s.post(`/api/chat/conversations/${id}/steer-withdraw`, { steerId: '' }));

    const edited = await ok(await s.post(`/api/chat/conversations/${id}/steer-edit`, { steerId: 'steer-1', text: '改过的说法', mode: 'followUp' }));
    assert.equal(edited.entry.text, '改过的说法');
    assert.equal(edited.entry.mode, 'followUp');
    await bad(await s.post(`/api/chat/conversations/${id}/steer-edit`, { steerId: 'steer-1', mode: 'later' }));
    await bad(await s.post(`/api/chat/conversations/${id}/steer-edit`, { mode: 'steer' }));
    await bad(await s.post(`/api/chat/conversations/${id}/steer-edit`, { steerId: 'steer-1', unknown: 1 }));

    assert.deepEqual(await ok(await s.post(`/api/chat/conversations/${id}/steer-reorder`, { orderedIds: ['a', 'b'] })), { moved: 2 });
    await bad(await s.post(`/api/chat/conversations/${id}/steer-reorder`, { orderedIds: 'a,b' }));
    await bad(await s.post(`/api/chat/conversations/${id}/steer-reorder`, { orderedIds: [''] }));
    await bad(await s.post(`/api/chat/conversations/${id}/steer-reorder`, { orderedIds: Array.from({ length: 201 }, (_, i) => `s${i}`) }));

    assert.deepEqual(callsOf(s).find((c) => c[0] === 'withdraw'), ['withdraw', id, 'steer-1']);
    assert.deepEqual(callsOf(s).find((c) => c[0] === 'reorder'), ['reorder', id, ['a', 'b']]);
  } finally { await s.handle.close(); }
});

/** S1: the send route accepts the plan's own `mode` / `clientMsgId` spelling alongside `delivery` / `requestId`. */
test('the send route accepts mode and clientMsgId as aliases, and still rejects unknown fields', async () => {
  const s = await boot();
  try {
    const ok = async (response: Response) => { const text = await response.text(); assert.equal(response.status, 200, text); return JSON.parse(text); };
    const bad = async (response: Response, status = 400) => { assert.equal(response.status, status, await response.text()); };
    const created = await ok(await s.post('/api/chat/conversations', { project: abs('agent/steer-send') }));
    const id = created.id as string;
    const lastSend = () => s.calls.findLast((c) => c[0] === 'send')![2] as Record<string, unknown>;

    await ok(await s.post(`/api/chat/conversations/${id}/send`, { text: '引导', mode: 'steer', clientMsgId: '11111111-1111-4111-8111-111111111111' }));
    assert.equal(lastSend().delivery, 'steer', 'mode "steer" did not reach the engine as delivery steer');
    assert.equal(lastSend().requestId, '11111111-1111-4111-8111-111111111111', 'clientMsgId did not reach the engine as requestId');

    await ok(await s.post(`/api/chat/conversations/${id}/send`, { text: '排队', mode: 'queue', clientMsgId: '22222222-2222-4222-8222-222222222222' }));
    assert.equal(lastSend().delivery, 'followUp', 'mode "queue" did not reach the engine as delivery followUp');

    await ok(await s.post(`/api/chat/conversations/${id}/send`, { text: '合并', coalesce: 'one' }));
    assert.equal(lastSend().coalesce, 'one', 'coalesce did not reach the engine');

    await bad(await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', mode: 'interrupt' }));
    await bad(await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', coalesce: 'some' }));
    await bad(await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', clientMsgId: 'not-a-uuid' }));
    await bad(await s.post(`/api/chat/conversations/${id}/send`, { text: 'x', unknownField: 1 }));
  } finally { await s.handle.close(); }
});

function callsOf(s: { calls: Array<[string, ...unknown[]]> }) { return s.calls; }

test('masked secrets round-trip without leaking and keep the stored value', async () => {
  const s = await boot();
  try {
    const listed = await (await s.get('/api/chat/providers')).json();
    const provider = listed.providers[0];
    assert.equal(provider.apiKey, 'sk-…abcd');
    assert.equal(provider.headers.Authorization, maskKey('Bearer secret-header-value-1234'));
    assert.equal(provider.headers['X-Plain'], 'visible');
    assert.deepEqual(listed.templates, []);
    const saved = await (await s.post('/api/chat/providers/save', { ...provider, name: 'Renamed' })).json();
    assert.equal(saved.providers[0].apiKey, 'sk-…abcd');
    const stored = s.getProviders()[0]!;
    assert.equal(stored.apiKey, providerKey);
    assert.equal(stored.headers.Authorization, 'Bearer secret-header-value-1234');
    assert.equal(stored.name, 'Renamed');
    await s.post('/api/chat/providers/save', { ...provider, apiKey: 'sk-brand-new-key-9999' });
    assert.equal(s.getProviders()[0]!.apiKey, 'sk-brand-new-key-9999');

    const bot = (await (await s.get('/api/chat/bot')).json()).settings as BotSettings;
    assert.equal(JSON.stringify(bot).includes(feishuSecret), false);
    assert.equal(bot.channels[1]?.kind === 'telegram' && bot.channels[1].token, '…');
    const after = await (await s.post('/api/chat/bot', { name: 'renamed', channels: bot.channels })).json();
    assert.equal(after.settings.name, 'renamed');
    const kept = s.getSettings().bot.channels;
    assert.equal(kept[0]?.kind === 'feishu' && kept[0].appSecret, feishuSecret);
    assert.equal(kept[1]?.kind === 'telegram' && kept[1].token, 'short');
    assert.ok(s.calls.some((c) => c[0] === 'applyBot'));
    s.bus.emit({ type: 'settings', settings: s.getSettings() });
    assert.equal(s.bus.since(0).length, 1);
  } finally { await s.handle.close(); }
});

/** Read an SSE body until predicate holds or the deadline passes. */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (text: string) => boolean, ms = 3000): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + ms;
  while (!predicate(text)) {
    if (Date.now() > deadline) throw new Error(`SSE timeout, got: ${text}`);
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text;
}

test('SSE replays history after since, streams live events, pings, masks and cleans up', async () => {
  const s = await boot();
  try {
    s.bus.emit({ type: 'notification', level: 'info', title: 'one', body: '' });
    s.bus.emit({ type: 'notification', level: 'info', title: 'two', body: '' });
    const controllerAbort = new AbortController();
    const response = await fetch(s.url.origin + '/api/chat/events', { method: 'POST', headers: s.headers, body: JSON.stringify({ since: 1 }), signal: controllerAbort.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const reader = response.body!.getReader();
    let text = await readUntil(reader, (t) => t.includes('"two"'));
    assert.equal(text.includes('"one"'), false);
    s.bus.emit({ type: 'settings', settings: s.getSettings() });
    s.bus.emit({ type: 'notification', level: 'info', title: 'three', body: '' });
    text += await readUntil(reader, (t) => t.includes('"three"') && t.includes(': ping'));
    assert.equal(text.includes(feishuSecret), false);
    const events = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as ChatEvent);
    assert.deepEqual(events.map((e) => e.seq), [2, 3, 4]);
    assert.equal(s.bus.listeners.size, 1);
    controllerAbort.abort();
    await reader.cancel().catch(() => undefined);
    for (let i = 0; i < 50 && s.bus.listeners.size > 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.bus.listeners.size, 0);
    await s.handle.close();
    assert.equal((await s.post('/api/chat/events', {}).catch(() => null)), null);
  } finally { await s.handle.close(); }
});

test('server shutdown ends open SSE streams instead of waiting for them', async () => {
  const s = await boot();
  const response = await s.post('/api/chat/events', {});
  const reader = response.body!.getReader();
  const started = Date.now();
  await s.handle.close();
  assert.ok(Date.now() - started < 2000);
  await readUntil(reader, () => false).catch(() => undefined);
  assert.equal(s.bus.listeners.size, 0);
  const invalid = await boot();
  try { assert.equal((await invalid.post('/api/chat/events', { since: -1 })).status, 400); } finally { await invalid.handle.close(); }
});

test('file suggestions rank by fuzzy match and skip build folders', async () => {
  const root = join(temp, 'project');
  for (const dir of ['src/apple', 'node_modules/app', '.git', 'dist', 'docs', 'deep/1/2/3/4/5/6/7/8/9']) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['src/app.ts', 'src/apple/pie.ts', 'node_modules/app/app.js', '.git/app', 'dist/app.js', 'docs/a_p_p.md', 'README.md', 'deep/1/2/3/4/5/6/7/8/9/app.ts']) writeFileSync(join(root, file), 'x');
  const files = await suggestFiles(root, 'app');
  const paths = files.map((f) => f.path);
  assert.equal(paths[0], 'src/app.ts');
  assert.ok(paths.includes('src/apple'));
  assert.ok(paths.includes('docs/a_p_p.md'));
  assert.ok(!paths.some((p) => p.startsWith('node_modules') || p.startsWith('.git') || p.startsWith('dist')));
  assert.ok(!paths.some((p) => p.includes('/9/')));
  assert.ok(!paths.includes('README.md'));
  assert.equal(files.find((f) => f.path === 'src/apple')?.kind, 'folder');
  assert.ok((await suggestFiles(root, '')).length <= 50);
  assert.equal(fuzzyScore('src/x.ts', 'zz'), null);
  await assert.rejects(suggestFiles('C:/Windows', 'a'));
  await assert.rejects(suggestFiles(`${root}/../project`, 'a'));
  assert.deepEqual(recentProjectsOf([{ project: 'E:/a', at: '1' }, { project: 'E:/b', at: '3' }, { project: 'e:/A', at: '2' }]), ['E:/b', 'e:/A']);

  const s = await boot();
  try {
    const result = await (await s.post('/api/chat/files/suggest', { project: root, query: 'pie' })).json();
    assert.deepEqual(result.files[0], { path: 'src/apple/pie.ts', kind: 'file' });
  } finally { await s.handle.close(); }
});

test('static assets are frozen per path with CSP, including the classic workbench', async () => {
  const s = await boot();
  try {
    const home = await fetch(s.url.origin + '/');
    if (existsSync(new URL('../../workbench/index.html', import.meta.url))) {
      assert.equal(home.status, 200);
      assert.match(home.headers.get('content-type') ?? '', /^text\/html/);
    } else assert.equal(home.status, 404);
    const csp = home.headers.get('content-security-policy') ?? '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /font-src 'self'/);
    assert.match(csp, /img-src 'self' blob: data:/);
    const marked = await fetch(s.url.origin + '/vendor/marked.umd.js');
    assert.equal(marked.status, 200);
    assert.match(marked.headers.get('content-type') ?? '', /^text\/javascript/);
    const classic = await fetch(s.url.origin + '/classic/');
    assert.equal(classic.status, 200);
    const html = await classic.text();
    assert.match(html, /任务工作台/);
    for (const asset of ['app.js', 'app.css', 'explorer.js', 'explorer.css']) {
      const r = await fetch(s.url.origin + '/classic/' + asset);
      assert.equal(r.status, 200, asset);
      await r.arrayBuffer();
    }
    assert.match((await fetch(s.url.origin + '/classic/app.css')).headers.get('content-type') ?? '', /^text\/css/);
    const redirect = await fetch(s.url.origin + '/classic', { redirect: 'manual' });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), '/classic/');
    assert.equal((await fetch(s.url.origin + '/nope.js')).status, 404);
    assert.equal((await fetch(s.url.origin + '/vendor/')).status, 404);
    assert.equal((await fetch(s.url.origin + '/vendor/marked.umd.js', { method: 'POST' })).status, 405);
  } finally { await s.handle.close(); }
});

test('the default port is stable and falls forward when busy', async () => {
  const previous = process.env.HARNESS_WORKBENCH_PORT;
  process.env.HARNESS_WORKBENCH_PORT = '17391';
  const first = await startWorkbench(controller);
  const second = await startWorkbench(controller);
  try {
    assert.equal(new URL(first.url).port, '17391');
    assert.equal(new URL(second.url).port, '17392');
    assert.equal((await fetch(new URL(second.url).origin + '/api/chat/bootstrap', { headers: { authorization: `Bearer ${new URLSearchParams(new URL(second.url).hash.slice(1)).get('key')}` } })).status, 404);
  } finally {
    await first.close(); await second.close();
    if (previous === undefined) delete process.env.HARNESS_WORKBENCH_PORT; else process.env.HARNESS_WORKBENCH_PORT = previous;
  }
  process.env.HARNESS_WORKBENCH_PORT = 'abc';
  try { await assert.rejects(startWorkbench(controller)); } finally {
    if (previous === undefined) delete process.env.HARNESS_WORKBENCH_PORT; else process.env.HARNESS_WORKBENCH_PORT = previous;
  }
});

test('desktop mode tries the stable port and the next 20 before a random one', async () => {
  const saved = { port: process.env.HARNESS_WORKBENCH_PORT, desktop: process.env.HARNESS_DESKTOP };
  const restore = () => {
    if (saved.port === undefined) delete process.env.HARNESS_WORKBENCH_PORT; else process.env.HARNESS_WORKBENCH_PORT = saved.port;
    if (saved.desktop === undefined) delete process.env.HARNESS_DESKTOP; else process.env.HARNESS_DESKTOP = saved.desktop;
  };
  const base = 17441;
  const blockers: Server[] = [];
  const block = async (port: number) => {
    const server = createNetServer();
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve()); });
    blockers.push(server);
  };
  try {
    process.env.HARNESS_WORKBENCH_PORT = String(base);
    for (let port = base; port < base + 12; port++) await block(port);
    process.env.HARNESS_DESKTOP = '1';
    const desktop = await startWorkbench(controller);
    try { assert.equal(new URL(desktop.url).port, String(base + 12)); } finally { await desktop.close(); }
    delete process.env.HARNESS_DESKTOP;
    const plain = await startWorkbench(controller);
    try {
      const port = Number(new URL(plain.url).port);
      assert.ok(port < base || port > base + 20, 'outside desktop mode a busy port still falls forward only 9 times, then to a random port');
    } finally { await plain.close(); }
    process.env.HARNESS_DESKTOP = '1';
    for (let port = base + 12; port <= base + 20; port++) await block(port);
    const random = await startWorkbench(controller);
    try {
      const port = Number(new URL(random.url).port);
      assert.ok(port < base || port > base + 20, 'with all 21 ports busy desktop mode falls back to a random port');
    } finally { await random.close(); }
  } finally {
    restore();
    await Promise.all(blockers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
});

// ---- security regressions ----

test('#12 masked secrets only restore onto the same stored secret and host', async () => {
  const s = await boot();
  try {
    const provider = (await (await s.get('/api/chat/providers')).json()).providers[0];
    const moved = await s.post('/api/chat/providers/save', { ...provider, baseUrl: 'https://attacker.invalid/v1' });
    assert.equal(moved.status, 400, await moved.text());
    assert.equal(s.getProviders()[0]!.baseUrl, 'https://example.invalid/v1');
    const sameHost = await s.post('/api/chat/providers/save', { ...provider, baseUrl: 'https://example.invalid/v2' });
    assert.equal(sameHost.status, 200, await sameHost.text());
    assert.equal(s.getProviders().find((p) => p.id === 'p1')!.apiKey, providerKey);
    assert.equal((await s.post('/api/chat/providers/save', { ...provider, id: 'p9' })).status, 400);
    assert.equal((await s.post('/api/chat/providers/save', { ...provider, apiKey: 'sk-…zzzz' })).status, 400);
    assert.equal((await s.post('/api/chat/providers/save', { ...provider, headers: { ...provider.headers, Authorization: 'Bea…9999' } })).status, 400);
    assert.ok(!s.getProviders().some((p) => p.apiKey.includes('…') || Object.values(p.headers).some((v) => v.includes('…'))));

    const bot = (await (await s.get('/api/chat/bot')).json()).settings as BotSettings;
    const reordered = await s.post('/api/chat/bot', { channels: [bot.channels[1], bot.channels[0]] });
    assert.equal(reordered.status, 200, await reordered.text());
    const kept = s.getSettings().bot.channels;
    assert.equal(kept[1]?.kind === 'feishu' && kept[1].appSecret, feishuSecret);
    assert.equal(kept[0]?.kind === 'telegram' && kept[0].token, 'short');
    const feishu = bot.channels[0]!;
    assert.equal((await s.post('/api/chat/bot', { channels: [{ ...feishu, appId: 'other-app' }] })).status, 400);
    assert.equal((await s.post('/api/chat/bot', { channels: [{ ...feishu, appSecret: 'fei…0000' }] })).status, 400);
    const telegram = bot.channels[1]!;
    await s.post('/api/chat/bot', { channels: [{ ...telegram, token: 'tok-a' }, { ...telegram, token: 'tok-b' }] });
    assert.equal((await s.post('/api/chat/bot', { channels: [telegram] })).status, 400);
    assert.ok(!s.getSettings().bot.channels.some((c) => (c.kind === 'feishu' ? c.appSecret : c.token).includes('…')));
  } finally { await s.handle.close(); }
});

test('#18 SSE drops a client that stops reading', async () => {
  const { EventEmitter } = await import('node:events');
  const fake = fakeContext();
  const http = createChatHttp(fake.ctx, { pingMs: 60_000 });
  const emitter = new EventEmitter();
  const response = Object.assign(emitter, {
    writableEnded: false, destroyed: false, writableLength: 0, writes: 0,
    setHeader() {}, writeHead() {}, flushHeaders() {},
    write(chunk: string) { response.writes++; response.writableLength += chunk.length + 9 * 1024 * 1024; return false; },
    end() { response.writableEnded = true; emitter.emit('close'); },
  });
  const helpers = { readJson: async () => ({}), send: async () => {}, call: async <T>(op: () => T | Promise<T>) => op(), fail: (): never => { throw new Error('fail'); }, securityHeaders() {} };
  const done = http.handle('/api/chat/events', { method: 'POST', url: '/api/chat/events' } as never, response as never, helpers as never);
  await new Promise((r) => setTimeout(r, 20));
  fake.bus.emit({ type: 'notification', level: 'info', title: 'big', body: 'x' });
  fake.bus.emit({ type: 'notification', level: 'info', title: 'more', body: 'x' });
  await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);
  const ended = response.writableEnded;
  if (!ended) response.end();
  assert.equal(ended, true);
  assert.equal(fake.bus.listeners.size, 0);
  http.close();
});

test('telegram proxy password is masked and restored on save', () => {
  const stored: BotSettings = { enabled: true, name: 'b', persona: '', modelId: null, project: 'E:/agent', access: 'read',
    channels: [{ kind: 'telegram', enabled: true, token: 'tg-token-0123456789abcd', proxy: 'http://user:s3cret@127.0.0.1:58080', allowUsers: ['1'] }] };
  const masked = maskBot(stored);
  const channel = masked.channels[0]!;
  assert.equal(channel.kind, 'telegram');
  if (channel.kind !== 'telegram') return;
  assert.equal(channel.proxy, 'http://user:***@127.0.0.1:58080');
  assert.ok(!JSON.stringify(masked).includes('s3cret'));
  const restored = restoreBot(masked, stored);
  const back = restored.channels[0]!;
  assert.ok(back.kind === 'telegram' && back.proxy === 'http://user:s3cret@127.0.0.1:58080');
  assert.equal(maskProxy('http://127.0.0.1:58080'), 'http://127.0.0.1:58080');
  assert.throws(() => restoreBot({ ...masked, channels: [{ ...channel, proxy: 'http://other:***@127.0.0.1:1' }] }, stored), /代理/);
});

test('session memory switch authorizes the addressed conversation and rejects client scopes', async () => {
  const s = await boot();
  try {
    const a = s.ctx.engine.createConversation({ project: abs('memory-a') });
    const b = s.ctx.engine.createConversation({ project: abs('memory-b') });
    const enabled = new Map([[a.id, true], [b.id, true]]);
    Object.assign(s.ctx.engine, { sessionMemory(id: string, value?: boolean) {
      s.ctx.engine.getConversation(id);
      if (value !== undefined) enabled.set(id, value);
      return { conversationId: id, enabled: enabled.get(id) };
    } });
    const path = (id: string) => `/api/chat/conversations/${id}/memory`;
    const patch = (body: unknown) => fetch(s.url.origin + path(a.id), {
      method: 'PATCH', headers: s.headers, body: JSON.stringify(body),
    });
    assert.equal((await s.get(path(a.id))).status, 200);
    assert.equal((await patch({enabled: false, scopes: ['global']})).status, 400);
    assert.equal((await patch({enabled: 'false'})).status, 400);
    assert.equal((await patch({enabled: false})).status, 200);
    assert.equal((await (await s.get(path(a.id))).json()).enabled, false);
    assert.equal((await (await s.get(path(b.id))).json()).enabled, true);
    assert.equal((await s.get(path('missing'))).status, 404);
  } finally { await s.handle.close(); }
});

test('injection routes bind turns and strict PATCH inputs to the addressed conversation', async () => {
  const s = await boot();
  try {
    const a = s.ctx.engine.createConversation({ project: abs('injection-a') });
    const b = s.ctx.engine.createConversation({ project: abs('injection-b') });
    const saved: unknown[] = [];
    Object.assign(s.ctx.engine,{sessionInjections(id: string, turn?: string, patch?: {key: string; enabled: boolean}) {
      if (turn === 'turn-a' && id !== a.id) return null;
      if (patch) saved.push({id,...patch});
      return {conversationId:id,controls:[],turn:null};
    }});
    const path = (id: string) => `/api/chat/conversations/${id}/injections`;
    const patch = (url: string, body: unknown, headers = s.headers) => fetch(s.url.origin + url,{method:'PATCH',headers,body:JSON.stringify(body)});
    assert.equal((await s.get(path(a.id) + '/turn-a')).status,200);
    assert.equal((await s.get(path(b.id) + '/turn-a')).status,404);
    assert.equal((await patch(path(a.id),{key:'skills:index',enabled:false,sessionId:b.id})).status,400);
    assert.equal((await patch(path(a.id),{key:'skills:index',enabled:'false'})).status,400);
    assert.equal((await patch(path(a.id) + '/turn-a',{key:'skills:index',enabled:false})).status,405);
    assert.equal((await patch(path(a.id),{key:'skills:index',enabled:false},{...s.headers,origin:'http://localhost:65534'})).status,403);
    assert.equal((await patch(path(a.id),{key:'skills:index',enabled:false})).status,200);
    assert.deepEqual(saved,[{id:a.id,key:'skills:index',enabled:false}]);
  } finally { await s.handle.close(); }
});

test('the settings route accepts known boolean feature flags and rejects unknown names and non-boolean values', async () => {
  const s = await boot();
  try {
    const ok = async (response: Response) => { const text = await response.text(); assert.equal(response.status, 200, text); return JSON.parse(text); };
    const bad = async (response: Response, status = 400) => { assert.equal(response.status, status, await response.text()); };
    const settings = await ok(await s.post('/api/chat/settings', { features: { planGate: true } }));
    assert.equal(settings.features.planGate, true);
    assert.equal(settings.features.queueBar, false, 'an unpatched flag keeps its default');
    await bad(await s.post('/api/chat/settings', { features: { notAFlag: true } }));
    await bad(await s.post('/api/chat/settings', { features: { queueBar: 'true' } }));
    await bad(await s.post('/api/chat/settings', { features: true }));
  } finally { await s.handle.close(); }
});
