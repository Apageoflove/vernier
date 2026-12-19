/**
 * MB4: the desktop assistant, two IM channels and MausBot rooms share the allowed user memory, keep their histories
 * apart by role, channel and project, and keep both properties after the runtime is closed and reopened. Channels are
 * synthetic adapters behind the bot's injectable fetcher and WebSocket, so nothing reaches Telegram or Feishu.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, loadSettings, openChatStore } from '../../src/chat/store.ts';
import { createMemoryPolicy } from '../../src/chat/memory-policy.ts';
import { readMemoryFiles, commitMemoryFiles } from '../../src/chat/memory-files.ts';
import { memoryExtension, readMemory } from '../../src/chat/memory.ts';
import { searchExtension } from '../../src/chat/search.ts';
import { assistantExtension, assistantHome, createAssistantService } from '../../src/chat/assistant.ts';
import { createDigestService } from '../../src/chat/assistant-digest.ts';
import { createCronScheduler } from '../../src/chat/cron.ts';
import { createMausRooms, mausRoomExtension } from '../../src/chat/maus-rooms.ts';
import { createBot } from '../../src/chat/bot/index.ts';
import { encodeFrame } from '../../src/chat/bot/feishu.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { acquireRuntimeLock } from '../../src/chat/runtime-lock.ts';
import { tmpRoot, windowsOnly } from '../helpers/platform.ts';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

const PREF = 'PREF-汇报先给一句话结论再分点';
const SECRET_NOTE = 'SECRETNOTE-机密项目部署走内网';
const SECRET_PREF = 'SECRETPREF-机密项目里称用户为代号X';

async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

type Seen = { system: string; tools: string[]; messages: string };
type Reply = ReturnType<typeof fauxAssistantMessage>;

/** One runtime opened the way createChatStack wires it, with a faux model and synthetic channel transports. */
async function open(runtime: string) {
  const lock = acquireRuntimeLock(runtime);
  const store = openChatStore(runtime);
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'faux-1', reasoning: true, input: ['text'] }] });
  const info = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true, reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const models = { list: () => [info], get: (id: string) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (rt: any) => { rt.registerNativeProvider(faux.provider); return rt.getModel('faux', 'faux-1'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {}, testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {} } as any;
  const seen: Seen[] = [];
  const queue: Array<Reply | (() => Reply)> = [];
  // Every provider call is recorded; a script entry is either a canned reply or a function of the request.
  faux.setResponses(Array.from({ length: 200 }, () => (ctx: any) => {
    const system = ctx.messages.find((m: any) => m.role === 'system');
    seen.push({ system: String(system?.content ?? ''), tools: (system?.toolsAdded ?? []).map((t: any) => t.name), messages: JSON.stringify(ctx.messages) });
    const next = queue.shift();
    if (!next) throw new Error('unexpected model call');
    return typeof next === 'function' ? next() : next;
  }));
  const extensions = [memoryExtension(), searchExtension(), mausRoomExtension, assistantExtension({ store, settings: () => settings.get() })];
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings.get(), extensions });
  const cron = createCronScheduler({ store, bus, engine, settings: () => settings.get() });
  const rooms = createMausRooms(store, engine, () => assistantHome(runtime));
  const pushed: string[] = [];
  const digest = createDigestService({ store, engine, bus, settings: () => settings.get(), home: () => assistantHome(runtime), broadcast: async (text) => { pushed.push(text); return 0; } });
  const assistant = createAssistantService({ engine, store, settings, runtime, digest });

  // Synthetic Telegram: long polling answered from a local queue; sendMessage is recorded, never sent.
  const tgSent: Array<{ chat_id: string; text: string }> = [];
  let tgPending: unknown[] = [];
  let wake: (() => void) | null = null;
  let updateId = (store.getState<number>('mb4.update') ?? 0);
  // Synthetic Feishu: a fake WebSocket and a message API that only records.
  const fsSent: Array<{ receive_id: string; content: string }> = [];
  const sockets: any[] = [];
  const network: string[] = [];
  const bot = createBot({
    engine, store, bus, settings, rateLimitMs: 0,
    // F4: the gateway refuses an unpaired sender before the allowlist is even consulted. The two allowlisted
    // fixtures are declared paired (Telegram id bare, Feishu id namespaced as `feishu.ts` builds it); the
    // unlisted `222` stays refused by the allowlist either way.
    pairedSenders: () => ['111', 'open:ou_ok'],
    fetcher: async (url, init) => {
      network.push(url);
      const json = (v: unknown) => ({ status: 200, text: async () => JSON.stringify(v) });
      if (url.includes('api.telegram.org')) {
        const method = url.split('/').pop();
        if (method === 'getMe') return json({ ok: true, result: { username: 'synthetic' } });
        if (method === 'sendMessage') { tgSent.push(JSON.parse(init.body!)); return json({ ok: true, result: {} }); }
        if (method === 'getUpdates') {
          if (!tgPending.length) await new Promise<void>((resolve, reject) => { wake = resolve; init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
          const out = tgPending; tgPending = []; return json({ ok: true, result: out });
        }
      }
      if (url.endsWith('/callback/ws/endpoint')) return json({ code: 0, data: { URL: 'wss://synthetic.invalid/ws?device_id=d&service_id=33', ClientConfig: { PingInterval: 120 } } });
      if (url.includes('tenant_access_token')) return json({ code: 0, tenant_access_token: 't-synthetic', expire: 7200 });
      if (url.includes('/im/v1/messages')) { fsSent.push(JSON.parse(init.body!)); return json({ code: 0 }); }
      return json({ code: 1 });
    },
    webSocket: () => {
      const ws = { binaryType: '', sent: [] as unknown[], onopen: null as any, onmessage: null as any, onclose: null as any, onerror: null as any,
        send(d: unknown) { this.sent.push(d); }, close() { this.onclose?.({}); } };
      sockets.push(ws);
      return ws as any;
    },
  });
  bot.start();

  function telegram(from: number, chat: number, text: string) {
    updateId += 1; store.setState('mb4.update', updateId);
    tgPending = [...tgPending, { update_id: updateId, message: { text, chat: { id: chat, type: 'private', first_name: `u${from}` }, from: { id: from } } }];
    wake?.();
  }
  async function feishu(openId: string, chatId: string, text: string) {
    await until(() => sockets.length > 0);
    const ws = sockets.at(-1);
    if (!ws.opened) { ws.onopen({}); ws.opened = true; }
    const id = randomUUID();
    const frame = encodeFrame({ seqId: 1n, logId: 1n, service: 33, method: 1, headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: id }, { key: 'sum', value: '1' }, { key: 'seq', value: '0' }],
      payload: new TextEncoder().encode(JSON.stringify({ schema: '2.0', header: { event_id: id, event_type: 'im.message.receive_v1' },
        event: { sender: { sender_id: { open_id: openId } }, message: { message_id: `m-${id}`, chat_id: chatId, chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }) } } })) });
    ws.onmessage({ data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) });
  }
  async function close() {
    await bot.stop();
    await cron.stop();
    digest.stop();
    await engine.close();
    store.db.close();
    lock.release();
  }
  return { store, settings, engine, models, bus, cron, rooms, assistant, digest, seen, queue, pushed, tgSent, fsSent, network, telegram, feishu, close, bot };
}
type Stack = Awaited<ReturnType<typeof open>>;
const say = (text: string) => fauxAssistantMessage(text);
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const lastTurn = (s: Stack, id: string) => s.store.listTurns(id).at(-1)!;
const toolResult = (s: Stack, id: string, name: string) => String((lastTurn(s, id).blocks.find((b: any) => b.kind === 'tool' && b.name === name) as any)?.result ?? '');
const telegramConversation = (s: Stack) => s.store.listConversations().find(c => c.origin?.startsWith('bot:telegram:v2:private:'))!;

test('MB4 shared memory and isolated histories survive a runtime restart', { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpRoot, 'mb4-'));
  const runtime = join(root, 'runtime');
  const alpha = join(root, 'alpha'), secret = join(root, 'secret-proj'), botHome = join(root, 'bot-home');
  for (const d of [runtime, alpha, secret, botHome]) mkdirSync(d, { recursive: true });
  const roles = ['Analyst-A', 'Analyst-B'].map((soul) => ({ id: randomUUID(), name: '同名', soul }));
  let s = await open(runtime);
  try {
    s.settings.update({
      assistant: { codingAccess: 'summary', excludedProjects: [secret] },
      bot: { enabled: true, name: '小衡', persona: '', project: botHome, access: 'read', modelId: null, channels: [
        { kind: 'telegram', enabled: true, token: '000000:SYNTHETIC', proxy: '', allowUsers: ['111'] },
        { kind: 'feishu', enabled: true, appId: 'cli_synthetic', appSecret: 'synthetic-secret', allowUsers: ['ou_ok'] },
      ] },
    });
    await s.bot.applySettings();

    // Coding work: one allowed project, one excluded project that writes notes and a preference into shared memory.
    const coding = s.engine.createConversation({ project: alpha, title: 'ALPHA-修登录', permission: 'full' });
    s.queue.push(say('alpha-coding-private 已完成'));
    await s.engine.runToCompletion(coding.id, { text: 'alpha-coding-private 修登录' });
    const hidden = s.engine.createConversation({ project: secret, title: 'SECRET-TITLE', permission: 'full' });
    s.queue.push(call('memory', { target: 'memory', action: 'add', text: SECRET_NOTE }), call('memory', { target: 'user', action: 'add', text: SECRET_PREF }), say('记下了'));
    await s.engine.runToCompletion(hidden.id, { text: 'secret-coding-private' });

    // The desktop assistant learns a personal preference and drafts a handoff.
    const chat = s.assistant.createConversation({});
    s.queue.push(call('memory', { target: 'user', action: 'add', text: PREF }), say('记住了'));
    await s.engine.runToCompletion(chat.id, { text: '记住我的汇报格式' });
    s.queue.push(call('open_in_coding', { project: secret, prompt: '去机密项目' }), call('open_in_coding', { project: alpha, prompt: 'HANDOFF-补登录测试' }), say('草稿已备好'));
    await s.engine.runToCompletion(chat.id, { text: '交给编程模式' });
    assert.match(toolResult(s, chat.id, 'open_in_coding'), /找不到|排除/, 'an excluded project cannot be a handoff target');
    assert.ok(lastTurn(s, chat.id).blocks.some((b: any) => b.kind === 'tool' && b.name === 'open_in_coding' && b.status === 'done' && b.args.prompt === 'HANDOFF-补登录测试'));

    // Approval grants the preference to the configured shared audience.
    const policy = createMemoryPolicy(runtime, {readMemoryFiles, commitMemoryFiles});
    const owner = {agentId:'fixture-owner',mode:'owner',sharedScopes:['user'],canApprove:true};
    const proposal = await policy.submit(owner, {scope:'shared:user',type:'preference',source_kind:'stated',source_events:[lastTurn(s,chat.id).id],text:PREF});
    assert.equal(proposal.status, 'proposed');
    await policy.decide(owner, proposal.id, 'approve');

    // Two IM users on two channels; a third sender is not allowlisted and never reaches the engine.
    const before = s.seen.length;
    s.queue.push(say('tg-answer-1'));
    s.telegram(111, 900, 'tg-private-1');
    await until(() => s.tgSent.length === 1);
    s.telegram(222, 901, 'stranger-private');
    s.queue.push(say('fs-answer-1'));
    await s.feishu('ou_ok', 'oc_1', 'fs-private-1');
    await until(() => s.fsSent.length === 1);
    assert.equal(s.seen.length, before + 2, 'the stranger message made no model call');

    // Two rooms whose roles share one display name; each room has its own private history.
    for (const role of roles) s.cron.importMaus!(role);
    const roomA = s.rooms.create({ name: '甲', members: roles.map((r) => r.id) });
    const roomB = s.rooms.create({ name: '乙', members: [roles[0]!.id] });
    s.queue.push(say('room-answer-A'));
    await s.rooms.send({ room: roomA.id, thread: roomA.thread, role: roles[0]!.id, message: 'room-A-private', request: randomUUID() });
    s.queue.push(say('room-answer-B'));
    await s.rooms.send({ room: roomB.id, thread: roomB.thread, role: roles[0]!.id, message: 'room-B-private', request: randomUUID() });
    assert.equal(s.queue.length, 0);
    await s.close();

    // ------------------------------------------------------------ reopen the same runtime directory
    s = await open(runtime);
    assert.deepEqual(s.settings.get().assistant?.excludedProjects, [secret]);
    assert.ok(readMemory(runtime).user.includes(PREF));
    const forbidden = (text: string, ...markers: string[]) => { for (const m of markers) assert.ok(!text.includes(m), `leaked ${m}`); };

    // Telegram: shared preference, its own history only, and session_search limited to the same chat.
    s.queue.push(call('session_search', { query: 'private' }), say('tg-answer-2'));
    s.telegram(111, 900, 'tg-second');
    await until(() => s.tgSent.length === 1);
    const tg = s.seen.at(-1)!;
    assert.ok(tg.system.includes(PREF), 'telegram sees the shared preference');
    forbidden(tg.system, SECRET_NOTE, SECRET_PREF);
    assert.ok(tg.messages.includes('tg-private-1'), 'telegram keeps its own history across restart');
    forbidden(tg.messages, 'fs-private-1', 'room-A-private', 'room-B-private', 'alpha-coding-private', 'secret-coding-private', 'stranger-private');
    assert.ok(tg.tools.includes('session_search') && !tg.tools.some((t) => t.startsWith('coding_') || t === 'project_list'));
    const tgId = telegramConversation(s).id;
    assert.match(toolResult(s, tgId, 'session_search'), /没有找到/);

    // Feishu: the same preference, and nothing from Telegram.
    s.queue.push(say('fs-answer-2'));
    await s.feishu('ou_ok', 'oc_1', 'fs-second');
    await until(() => s.fsSent.length === 1);
    const fs = s.seen.at(-1)!;
    assert.ok(fs.system.includes(PREF));
    forbidden(fs.system, SECRET_NOTE, SECRET_PREF);
    assert.ok(fs.messages.includes('fs-private-1'));
    forbidden(fs.messages, 'tg-private-1', 'tg-second', 'room-A-private', 'room-B-private', 'alpha-coding-private');

    // Rooms: the preference without tools, and only the room's own thread, whichever same-named role answers.
    s.queue.push(say('room-answer-B2'));
    await s.rooms.send({ room: roomB.id, thread: roomB.thread, role: roles[0]!.id, message: 'room-B-second', request: randomUUID() });
    const rb = s.seen.at(-1)!;
    assert.deepEqual(rb.tools, []);
    assert.ok(rb.system.includes(PREF), 'room roles see the shared preference');
    forbidden(rb.system, SECRET_NOTE, SECRET_PREF);
    assert.ok(rb.messages.includes('room-B-private') && rb.messages.includes('Analyst-A'));
    forbidden(rb.messages, 'room-A-private', 'Analyst-B', 'tg-private-1', 'fs-private-1', 'alpha-coding-private');
    s.queue.push(say('room-answer-A2'));
    await s.rooms.send({ room: roomA.id, thread: roomA.thread, role: roles[1]!.id, message: 'room-A-second', request: randomUUID() });
    const ra = s.seen.at(-1)!;
    assert.deepEqual(ra.tools, []);
    assert.ok(ra.messages.includes('room-A-private') && ra.messages.includes('Analyst-B'));
    forbidden(ra.messages, 'room-B-private', 'room-B-second', 'tg-private-1');

    // Desktop assistant: the preference, coding history of allowed projects only, no channel or room chats.
    const next = s.assistant.createConversation({ title: '重开后' });
    s.queue.push(call('coding_history_search', { limit: 30 }), say('看完了'));
    await s.engine.runToCompletion(next.id, { text: '我最近做了什么' });
    const asst = s.seen.at(-2)!;
    assert.ok(asst.system.includes(PREF));
    forbidden(asst.system, SECRET_NOTE, SECRET_PREF);
    assert.ok(!asst.tools.includes('session_search'));
    const history = toolResult(s, next.id, 'coding_history_search');
    assert.ok(history.includes('ALPHA-修登录'), history);
    forbidden(history, 'SECRET-TITLE', 'secret-coding-private', '小衡', '甲', '乙', 'tg-private-1', 'room-A-private');

    // Coding receives the approved shared preference and stays within its project grant.
    s.queue.push(say('ok'));
    await s.engine.runToCompletion(coding.id, { text: 'alpha 继续' });
    const code = s.seen.at(-1)!;
    assert.ok(code.system.includes(PREF) && !code.system.includes(SECRET_NOTE));

    // The daily digest stays local: it posts into the app, never through the bot, and skips excluded and IM chats.
    const sentBefore = s.network.filter((u) => /sendMessage|im\/v1\/messages/.test(u)).length;
    const run = await s.assistant.runDigest();
    assert.equal(run.status, 'posted');
    assert.equal(s.settings.get().assistant?.digest.deliverToBot, false);
    assert.deepEqual(s.pushed, []);
    assert.equal(s.network.filter((u) => /sendMessage|im\/v1\/messages/.test(u)).length, sentBefore);
    const digestConv = s.store.listConversations().find((c) => c.origin === 'assistant:digest')!;
    const digestText = JSON.stringify(s.store.listTurns(digestConv.id));
    assert.ok(digestText.includes('ALPHA-修登录'));
    forbidden(digestText, 'SECRET-TITLE', 'tg-private-1', 'fs-private-1', 'room-A-private', SECRET_NOTE);
    assert.equal(s.queue.length, 0);
    await s.close();

    // ------------------------------------------------------------ reopen again and open the handoff draft in a browser
    s = await open(runtime);
    await handoffInBrowser(s, chat.id, alpha);
  } finally {
    await s.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

const executablePath = 'E:/agent/codex/harness/tools/browsers/chromium_headless_shell-1208/chrome-headless-shell-win64/chrome-headless-shell.exe';
async function handoffInBrowser(s: Stack, conversationId: string, project: string) {
  if (windowsOnly) return;
  const entry = 'file:///E:/agent/codex/harness/tools/playwright/node_modules/playwright/index.mjs';
  const { chromium }: Pick<typeof import('playwright'), 'chromium'> = await import(entry);
  const board = await startWorkbench({} as any, { port: 0, chat: { engine: s.engine, store: s.store, bus: s.bus, models: s.models, cron: s.cron, assistant: s.assistant,
    settings: s.settings, memory: { read: async () => ({ memory: '', user: '' }), write: async () => ({}) }, skills: { list: () => [] }, commands: () => [] } as any });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const conversations = s.store.listConversations().length;
    const turns = s.store.listConversations().reduce((n, c) => n + s.store.listTurns(c.id).length, 0);
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    page.setDefaultTimeout(8000);
    const writes: string[] = [];
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    page.on('request', (r) => { if (r.method() === 'POST' && /\/send$|\/api\/chat\/conversations$/.test(new URL(r.url()).pathname)) writes.push(r.url()); });
    await page.addInitScript((id: string) => { localStorage.setItem('zh.v2.mode', 'assistant'); localStorage.setItem('zh.v2.current', id); }, conversationId);
    await page.goto(board.url);
    await page.waitForSelector('.handoff button');
    assert.match(await page.textContent('.handoff') ?? '', /HANDOFF-补登录测试/);
    await page.click('.handoff button');
    assert.equal(await page.getAttribute('html', 'data-mode'), 'coding');
    assert.equal(await page.inputValue('#input'), 'HANDOFF-补登录测试');
    await page.waitForTimeout(1500);
    assert.deepEqual(writes, [], 'opening the draft sends nothing');
    assert.equal(s.store.listConversations().length, conversations);
    assert.equal(s.store.listConversations().reduce((n, c) => n + s.store.listTurns(c.id).length, 0), turns);
    assert.match(await page.textContent('#chip-project') ?? '', new RegExp(project.split(/[\\/]/).pop()!));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await board.close();
  }
}

test('a filtered memory tool neither matches nor lists entries hidden from the session', async () => {
  const { applyMemoryOp } = await import('../../src/chat/memory.ts');
  const root = mkdtempSync(join(tmpRoot, 'mb4-tool-'));
  try {
    await applyMemoryOp(root, { target: 'memory', action: 'add', text: SECRET_NOTE });
    await applyMemoryOp(root, { target: 'memory', action: 'add', text: '公开笔记' });
    const visible = (entry: string) => entry !== SECRET_NOTE;
    const miss = await applyMemoryOp(root, { target: 'memory', action: 'remove', old_text: 'SECRETNOTE' }, undefined, undefined, visible);
    assert.equal(miss.ok, false);
    assert.ok(miss.message.includes('公开笔记') && !miss.message.includes(SECRET_NOTE));
    const kept = await applyMemoryOp(root, { target: 'memory', action: 'replace', old_text: '公开', text: '公开笔记 v2' }, undefined, undefined, visible);
    assert.equal(kept.ok, true);
    assert.deepEqual(readMemory(root).memory.split('\n§\n'), [SECRET_NOTE, '公开笔记']);
    assert.ok(readMemoryFiles(root).entries.some(row => row.status === 'proposed' && row.text === '公开笔记 v2'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('MB4 automatic session_search stays inside its source across legacy rows, exclusion, branch switches and reopen', { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpRoot, 'mb4-search-'));
  const runtime = join(root, 'runtime');
  const alpha = join(root, 'alpha'), secret = join(root, 'secret-proj'), botHome = join(root, 'bot-home');
  for (const d of [runtime, alpha, secret, botHome]) mkdirSync(d, { recursive: true });
  const role = { id: randomUUID(), name: '同名', soul: 'Analyst' };
  let s = await open(runtime);
  const finished = (id: string) => until(() => { const t = s.store.getTurn(id); return !!t && t.status !== 'running'; });
  // Run session_search from a conversation and return what the tool handed to the model.
  async function search(id: string, query = 'SCOPEMARK') {
    s.queue.push(call('session_search', { query, limit: 10 }), say('ok'));
    await s.engine.runToCompletion(id, { text: 'search' });
    return toolResult(s, id, 'session_search');
  }
  const has = (text: string, ...markers: string[]) => { for (const m of markers) assert.ok(text.includes(m), `missing ${m}: ${text}`); };
  const lacks = (text: string, ...markers: string[]) => { for (const m of markers) assert.ok(!text.includes(m), `leaked ${m}: ${text}`); };
  const PRIVATE = ['SCOPEMARK-电报', 'SCOPEMARK-飞书', 'SCOPEMARK-房间', 'SCOPEMARK-助手', 'SCOPEMARK-定时一', 'SCOPEMARK-定时二'];
  try {
    s.settings.update({
      assistant: { excludedProjects: [secret] },
      bot: { enabled: true, name: '小衡', persona: '', project: botHome, access: 'read', modelId: null, channels: [
        { kind: 'telegram', enabled: true, token: '000000:SYNTHETIC', proxy: '', allowUsers: ['111'] },
        { kind: 'feishu', enabled: true, appId: 'cli_synthetic', appSecret: 'synthetic-secret', allowUsers: ['ou_ok'] },
      ] },
    });
    await s.bot.applySettings();
    const turnOf = async (id: string, text: string) => { s.queue.push(say('done')); return (await s.engine.runToCompletion(id, { text })).turn; };

    const coding = s.engine.createConversation({ project: alpha, title: '编程甲' });
    await turnOf(coding.id, 'SCOPEMARK-编程甲');
    const excluded = s.engine.createConversation({ project: secret, title: '排除项目' });
    await turnOf(excluded.id, 'SCOPEMARK-排除项目');
    // A conversation stored by an older build has no origin field at all; it is coding history.
    const legacy = { ...s.engine.createConversation({ project: alpha, title: '旧会话' }) } as Record<string, unknown>;
    delete legacy.origin;
    s.store.saveConversation(legacy as never);
    await turnOf(String(legacy.id), 'SCOPEMARK-旧会话');
    assert.equal(s.store.db.prepare("SELECT json_extract(json,'$.origin') AS o FROM conversations WHERE id=?").get(String(legacy.id))!.o, null);
    // An index row whose conversation row is gone must not surface anywhere.
    s.store.db.prepare('INSERT INTO chat_fts (conversation_id, turn_id, at, title, body) VALUES (?,?,?,?,?)').run('ghost', 'ghost-t', new Date().toISOString(), '幽灵', 'SCOPEMARK-孤儿索引');

    const branchy = s.engine.createConversation({ project: alpha, title: '分支会话' });
    const old = await turnOf(branchy.id, 'SCOPEMARK-分支旧');
    s.queue.push(say('edited'));
    const edit = await s.engine.messageAction!(branchy.id, { turnId: old.id, mode: 'edit', text: 'SCOPEMARK-分支新' }) as { newTurnId: string };
    await finished(edit.newTurnId);

    s.queue.push(say('tg'));
    s.telegram(111, 900, 'SCOPEMARK-电报');
    await until(() => s.tgSent.length === 1);
    s.queue.push(say('fs'));
    await s.feishu('ou_ok', 'oc_1', 'SCOPEMARK-飞书');
    await until(() => s.fsSent.length === 1);
    s.cron.importMaus!(role);
    const room = s.rooms.create({ name: '甲', members: [role.id] });
    s.queue.push(say('room'));
    await s.rooms.send({ room: room.id, thread: room.thread, role: role.id, message: 'SCOPEMARK-房间', request: randomUUID() });
    const app = s.assistant.createConversation({});
    await turnOf(app.id, 'SCOPEMARK-助手');
    const runA1 = s.engine.createConversation({ project: alpha, title: '定时 · 一', origin: 'cron:job-1' });
    await turnOf(runA1.id, 'SCOPEMARK-定时一');
    const runB = s.engine.createConversation({ project: alpha, title: '定时 · 二', origin: 'cron:job-2' });
    await turnOf(runB.id, 'SCOPEMARK-定时二');

    // Coding sees coding history only: new and legacy rows, the excluded project (exclusion is an assistant setting) and the live branch.
    let found = await search(coding.id);
    has(found, 'SCOPEMARK-旧会话', 'SCOPEMARK-排除项目', 'SCOPEMARK-分支新');
    lacks(found, ...PRIVATE, 'SCOPEMARK-分支旧', 'SCOPEMARK-孤儿索引');
    found = await search(String(legacy.id));
    has(found, 'SCOPEMARK-编程甲');
    lacks(found, ...PRIVATE);
    // Every other source sees only earlier conversations of the same source.
    const runA2 = s.engine.createConversation({ project: alpha, title: '定时 · 一', origin: 'cron:job-1' });
    found = await search(runA2.id);
    has(found, 'SCOPEMARK-定时一');
    lacks(found, 'SCOPEMARK-定时二', 'SCOPEMARK-编程甲', 'SCOPEMARK-旧会话', 'SCOPEMARK-排除项目', 'SCOPEMARK-电报', 'SCOPEMARK-房间');
    // The user's own workbench search and the explicitly opened channel mirror keep seeing everything.
    has(JSON.stringify(s.engine.search('SCOPEMARK')), telegramConversation(s).id);
    await s.close();

    // ------------------------------------------------------------ reopen; switch back to the old branch
    s = await open(runtime);
    s.queue.push(call('session_search', { query: 'SCOPEMARK', limit: 10 }), say('tg-2'));
    s.telegram(111, 900, '/new');
    await until(() => s.tgSent.length === 1);
    s.telegram(111, 900, 'again');
    await until(() => s.tgSent.length === 2);
    const fresh = s.store.listConversations().filter((c) => c.origin?.startsWith('bot:telegram:v2:private:')).find((c) => s.store.listTurns(c.id).some((t) => t.userText.endsWith('again')))!;
    found = toolResult(s, fresh.id, 'session_search');
    has(found, 'SCOPEMARK-电报');
    lacks(found, 'SCOPEMARK-飞书', 'SCOPEMARK-房间', 'SCOPEMARK-助手', 'SCOPEMARK-定时一', 'SCOPEMARK-编程甲', 'SCOPEMARK-旧会话', 'SCOPEMARK-排除项目');

    await s.engine.messageAction!(branchy.id, { mode: 'switch', turnId: old.id });
    found = await search(coding.id);
    has(found, 'SCOPEMARK-旧会话', 'SCOPEMARK-分支旧');
    lacks(found, ...PRIVATE, 'SCOPEMARK-分支新', 'SCOPEMARK-孤儿索引');
    // Assistant-side sessions have no session_search at all; rooms have no tools.
    s.queue.push(say('ok'));
    await s.engine.runToCompletion(app.id, { text: 'hi' });
    assert.ok(!s.seen.at(-1)!.tools.includes('session_search'));
    assert.equal(s.queue.length, 0);
  } finally {
    await s.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
