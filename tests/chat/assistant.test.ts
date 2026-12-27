/** Assistant mode: access levels, exclusions, redaction, tool set, persona prompt, handoff drafts, digest and shared memory. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { applySettingsPatch, createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { memoryExtension } from '../../src/chat/memory.ts';
import { memoryProposalExtension, memoryProposals } from '../../src/chat/memory-proposals.ts';
import { ASSISTANT_TOOLS, assistantExtension, assistantHome, createAssistantService, handleAssistantRequest } from '../../src/chat/assistant.ts';
import { ASSISTANT_ORIGIN, CODING_TOOL_NAMES, HANDOFF_TOOL, conversationKind, createContextTools, patchAssistantSettings, safeText } from '../../src/chat/assistant-context.ts';
import { collectDigestFacts, createDigestService, digestText } from '../../src/chat/assistant-digest.ts';
import { BOT_RULES } from '../../src/chat/bot/index.ts';
import { QUIET_REPLY } from '../../src/chat/discipline.ts';
import { requirementLedger } from '../../src/chat/requirements-ledger.ts';
import { findGit } from '../../src/platform.ts';
import type { ChatEvent, ChatSettings, ChatStore, Conversation, ModelCatalog, ModelInfo, ToolDefinition, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = join(tmpRoot, `harness-assistant-${process.pid}`);
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));
test('Local Bot model patches preserve channel, access and Coding defaults',()=>{
 const base=defaultSettings();
 const chosen=patchAssistantSettings(base.assistant,{mainModelId:'provider/selected'});
 assert.equal(chosen.mainModelId,'provider/selected');
 assert.equal(chosen.codingAccess,base.assistant!.codingAccess);
 assert.equal(patchAssistantSettings(chosen,{mainModelId:'\n'}).mainModelId,chosen.mainModelId);
 assert.equal(patchAssistantSettings(chosen,{mainModelId:null}).mainModelId,null);
 assert.equal(applySettingsPatch(base,{assistant:chosen}).defaultModelId,base.defaultModelId);
 assert.equal(applySettingsPatch(base,{assistant:chosen}).assistant!.mainModelId,chosen.mainModelId);
});
let counter = 0;
const SECRET = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';

function fixture() {
  const dir = join(root, `case-${++counter}`);
  const runtime = join(dir, 'runtime');
  const projectA = join(dir, 'alpha');
  const projectB = join(dir, 'secret-proj');
  for (const d of [runtime, projectA, projectB]) mkdirSync(d, { recursive: true });
  const store = openChatStore(runtime);
  const settings: ChatSettings = defaultSettings();
  return { dir, runtime, projectA, projectB, store, settings };
}

const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
function conv(store: ChatStore, input: Partial<Conversation> & { id: string; project: string }): Conversation {
  const c: Conversation = { title: input.id, modelId: null, mode: 'chat', permission: 'auto-edit', thinking: 'medium', pinned: false, archived: false, origin: 'user',
    createdAt: iso(3600_000), updatedAt: iso(60_000), lastStatus: 'idle', unread: false, ...input };
  store.saveConversation(c);
  return c;
}
function turn(store: ChatStore, conversationId: string, userText: string, blocks: TurnBlock[], extra: Partial<Turn> = {}): Turn {
  const t: Turn = { id: `${conversationId}-t${++counter}`, conversationId, userText, attachments: [], modelId: 'faux/faux-1', status: 'done', blocks, usage: null,
    startedAt: iso(30_000), endedAt: iso(20_000), undone: false, ...extra };
  store.saveTurn(t);
  return t;
}
function seed(f: ReturnType<typeof fixture>) {
  const a = conv(f.store, { id: 'ca', title: '修复登录超时', project: f.projectA });
  turn(f.store, 'ca', '把登录超时从 5 秒改成 30 秒，并补测试', [
    { kind: 'tool', id: 'x1', name: 'read', args: { path: 'login.ts' }, status: 'done', result: 'RAW TOOL OUTPUT should never leak', startedAt: iso(), endedAt: iso() },
    { kind: 'thinking', id: 'x2', text: 'PRIVATE THINKING', startedAt: iso(), endedAt: iso() },
    { kind: 'change', id: 'x3', change: { path: join(f.projectA, 'src', 'login.ts'), line: 1, before: '', after: '', truncated: false } },
    { kind: 'subagent', id: 'x4', agentId: 'v1', agentType: 'verify', description: '验证', status: 'completed', summary: '', modelId: null, childTurns: [], verdict: 'PASS' },
    { kind: 'todo', id: 'x5', items: [{ text: '改超时', status: 'completed' }, { text: '更新文档', status: 'pending' }] },
    { kind: 'text', id: 'x6', text: `已改好，测试通过。调试时用过的 key 是 ${SECRET}` },
  ]);
  conv(f.store, { id: 'cb', title: '机密项目的重构', project: f.projectB });
  turn(f.store, 'cb', '重构机密模块', [{ kind: 'text', id: 'y1', text: 'secret project answer' }]);
  conv(f.store, { id: 'bot1', title: '小衡 · Ann', project: f.projectA, origin: 'bot:telegram:900' });
  turn(f.store, 'bot1', '机器人里的闲聊', [{ kind: 'text', id: 'z1', text: '你好' }]);
  return a;
}

function tool(tools: ToolDefinition[], name: string): ToolDefinition {
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `tool ${name}`);
  return t!;
}
async function call(tools: ToolDefinition[], name: string, params: Record<string, unknown> = {}) {
  const result = await (tool(tools, name).execute as (...a: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }>)('id', params, undefined, undefined, undefined);
  return { text: result.content.map((c) => c.text).join('\n'), details: result.details, isError: !!result.isError };
}

test('conversation kind: assistant chats, the digest and IM bot chats belong to assistant mode', () => {
  assert.equal(conversationKind({ origin: 'user' }), 'coding');
  assert.equal(conversationKind({ origin: 'cron:job' }), 'coding');
  assert.equal(conversationKind({ origin: ASSISTANT_ORIGIN }), 'assistant');
  assert.equal(conversationKind({ origin: 'assistant:digest' }), 'assistant');
  assert.equal(conversationKind({ origin: 'bot:feishu:ou_1' }), 'assistant');
});

test('access levels: off exposes no coding tool, summary and full expose the same five read-only tools', async () => {
  const f = fixture();
  seed(f);
  const names = (level: 'off' | 'summary' | 'full') => {
    f.settings.assistant = patchAssistantSettings(f.settings.assistant, { codingAccess: level });
    return createContextTools({ store: f.store, settings: () => f.settings }).map((t) => t.name);
  };
  assert.deepEqual(names('off'), [HANDOFF_TOOL]);
  assert.deepEqual(names('summary'), [...CODING_TOOL_NAMES, HANDOFF_TOOL]);
  assert.deepEqual(names('full'), [...CODING_TOOL_NAMES, HANDOFF_TOOL]);
  // A session built at "summary" stops returning data as soon as the user turns access off.
  f.settings.assistant = patchAssistantSettings(f.settings.assistant, { codingAccess: 'summary' });
  const tools = createContextTools({ store: f.store, settings: () => f.settings });
  f.settings.assistant = patchAssistantSettings(f.settings.assistant, { codingAccess: 'off' });
  const refused = await call(tools, 'coding_history_search', {});
  assert.equal(refused.isError, true);
  assert.match(refused.text, /关闭/);
  f.store.db.close();
});

test('summary hides answers, full shows them; tool output and thinking never appear; secrets are redacted', async () => {
  const f = fixture();
  seed(f);
  f.settings.assistant = patchAssistantSettings(undefined, { codingAccess: 'summary' });
  const tools = createContextTools({ store: f.store, settings: () => f.settings });
  const list = await call(tools, 'coding_history_search', { since: 1 });
  assert.match(list.text, /修复登录超时/);
  assert.doesNotMatch(list.text, /小衡 · Ann/, 'bot chats are not coding history');
  const summary = await call(tools, 'coding_conversation_get', { conversationId: 'ca' });
  assert.match(summary.text, /src\/login\.ts/);
  assert.match(summary.text, /verify: PASS/);
  assert.match(summary.text, /待办：1\/2 完成，未完成：更新文档/);
  assert.doesNotMatch(summary.text, /已改好/, 'answers are full-access only');
  f.settings.assistant = patchAssistantSettings(f.settings.assistant, { codingAccess: 'full' });
  const full = await call(tools, 'coding_conversation_get', { conversationId: 'ca' });
  assert.match(full.text, /回答：已改好，测试通过/);
  for (const text of [summary.text, full.text]) {
    assert.doesNotMatch(text, /RAW TOOL OUTPUT|PRIVATE THINKING/);
    assert.ok(!text.includes(SECRET), 'the secret is redacted');
  }
  const search = await call(tools, 'coding_history_search', { query: '登录超时' });
  assert.match(search.text, /修复登录超时/);
  assert.ok(!search.text.includes(SECRET));
  assert.equal(await call(tools, 'coding_conversation_get', { conversationId: 'bot1' }).then((r) => r.isError), true, 'bot chats cannot be read as coding data');
  assert.doesNotMatch(safeText(`token=abc123\n${SECRET}`), /abc123|sk-A1b2/);
  f.store.db.close();
});

test('excluded projects are invisible to every tool', async () => {
  const f = fixture();
  seed(f);
  f.settings.assistant = patchAssistantSettings(undefined, { codingAccess: 'full', excludedProjects: [f.projectB] });
  const tools = createContextTools({ store: f.store, settings: () => f.settings });
  const list = await call(tools, 'coding_history_search', {});
  assert.match(list.text, /修复登录超时/);
  assert.doesNotMatch(list.text, /机密项目/);
  assert.doesNotMatch((await call(tools, 'coding_history_search', { query: '机密' })).text, /机密项目的重构/);
  const get = await call(tools, 'coding_conversation_get', { conversationId: 'cb' });
  assert.equal(get.isError, true);
  assert.match(get.text, /排除/);
  assert.doesNotMatch((await call(tools, 'project_list')).text, /secret-proj/);
  assert.equal((await call(tools, 'project_status', { project: f.projectB })).isError, true);
  assert.equal((await call(tools, HANDOFF_TOOL, { prompt: '改一下', project: f.projectB })).isError, true);
  f.store.db.close();
});

test('usage_summary groups coding usage by project and skips excluded projects', async () => {
  const f = fixture();
  seed(f);
  const { usageLedger } = await import('../../src/chat/usage.ts');
  const ledger = usageLedger(f.store.db);
  const step = (conversationId: string, turnId: string, input: number, cost: number) => ledger.record({ conversationId, turnId, modelId: 'faux/faux-1', input, cacheRead: 0, cacheWrite: 0, output: 10, ttftMs: null, decodeMs: null, llmMs: null, toolMs: 0, cost, currency: 'CNY', costSource: 'gateway' });
  step('ca', 't1', 100, 0.01); step('ca', 't1', 50, 0.02); step('cb', 't2', 999, 1);
  f.settings.assistant = patchAssistantSettings(undefined, { codingAccess: 'summary', excludedProjects: [f.projectB] });
  const out = await call(createContextTools({ store: f.store, settings: () => f.settings }), 'usage_summary', { days: 1 });
  assert.match(out.text, /alpha：1 轮，输入 150/);
  assert.match(out.text, /¥0\.0300/);
  assert.doesNotMatch(out.text, /secret-proj|999/);
  f.store.db.close();
});

test('project_status reads git status with hardened flags and never writes', { skip: findGit() ? false : '未找到 git' }, async () => {
  const f = fixture();
  conv(f.store, { id: 'cg', project: f.projectA });
  execFileSync(findGit()!, ['init', '-q'], { cwd: f.projectA });
  writeFileSync(join(f.projectA, 'new.txt'), 'x');
  f.settings.assistant = patchAssistantSettings(undefined, { codingAccess: 'summary' });
  const out = await call(createContextTools({ store: f.store, settings: () => f.settings }), 'project_status', { project: 'alpha' });
  assert.match(out.text, /未提交：0 个改动，1 个未跟踪文件/);
  assert.match(out.text, /最近提交/);
  assert.equal(existsSync(join(f.projectA, '.git', 'index.lock')), false);
  assert.equal((await call(createContextTools({ store: f.store, settings: () => f.settings }), 'project_status', { project: 'E:/not-a-known-project' })).isError, true);
  f.store.db.close();
});

test('open_in_coding only drafts: it resolves the project and creates nothing', async () => {
  const f = fixture();
  seed(f);
  const tools = createContextTools({ store: f.store, settings: () => f.settings });
  const before = f.store.listConversations().length;
  const draft = await call(tools, HANDOFF_TOOL, { prompt: '把登录超时改回 10 秒并跑测试', project: 'alpha' });
  assert.equal(draft.isError, false);
  assert.deepEqual(draft.details.handoff, { project: f.projectA, conversationId: null, prompt: '把登录超时改回 10 秒并跑测试' });
  const resume = await call(tools, HANDOFF_TOOL, { prompt: '继续', conversationId: 'ca' });
  assert.equal((resume.details.handoff as { conversationId: string }).conversationId, 'ca');
  assert.equal(f.store.listConversations().length, before, 'no conversation is created by the tool');
  assert.equal((await call(tools, HANDOFF_TOOL, { prompt: `用 ${SECRET} 登录` })).isError, true);
  f.store.db.close();
});

test('settings: patches are validated and persisted through applySettingsPatch', () => {
  const next = applySettingsPatch(defaultSettings(), { assistant: { codingAccess: 'root', excludedProjects: ['relative', 'E:/x', 'e:/X', 5], digest: { enabled: true, time: '7:05', timeZone: 'Mars/Base', deliverToBot: 'yes' } } });
  assert.equal(next.assistant!.codingAccess, 'summary');
  assert.deepEqual(next.assistant!.excludedProjects, process.platform === 'win32' ? ['E:/x'] : []);
  assert.deepEqual(next.assistant!.digest, { enabled: true, time: '07:05', timeZone: 'Asia/Shanghai', deliverToBot: false });
  assert.equal(defaultSettings().assistant!.digest.enabled, false, 'digest is off by default');
});

// ---------------------------------------------------------------- engine integration

function catalog(faux: FauxProviderHandle): ModelCatalog {
  const info: ModelInfo = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true, reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime) => { const r = runtime as ModelRuntime; r.registerNativeProvider(faux.provider); return r.getModel('faux', 'faux-1'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {}, testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}
type Seen = { system: string; tools: string[] };
function capture(into: Seen[], reply: ReturnType<typeof fauxAssistantMessage>) {
  return (ctx: { messages: Array<{ role: string; content?: unknown; toolsAdded?: Array<{ name: string }> }> }) => {
    const system = ctx.messages.find((m) => m.role === 'system');
    into.push({ system: String(system?.content ?? ''), tools: (system?.toolsAdded ?? []).map((t) => t.name) });
    return reply;
  };
}
function engineFixture() {
  const f = fixture();
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'faux-1', reasoning: true, input: ['text'] }] });
  const bus = createEventBus();
  const engine = createChatEngine({ runtime: f.runtime, store: f.store, bus, models: catalog(faux), settings: () => f.settings,
    extensions: [memoryExtension(), memoryProposalExtension(() => f.settings), assistantExtension({ store: f.store, settings: () => f.settings })] });
  return { ...f, faux, bus, engine };
}

test('assistant sessions get the read-only tool set and the persona prompt with the bot rules exactly once', async () => {
  const e = engineFixture();
  const seen: Seen[] = [];
  const assistant = e.engine.createConversation({ project: assistantHome(e.runtime), origin: ASSISTANT_ORIGIN });
  const coding = e.engine.createConversation({ project: e.projectA });
  e.faux.setResponses([capture(seen, fauxAssistantMessage('好')), capture(seen, fauxAssistantMessage('好'))]);
  await e.engine.runToCompletion(assistant.id, { text: '你好' });
  await e.engine.runToCompletion(coding.id, { text: '你好' });
  const [a, c] = seen;
  assert.ok(a && c);
  assert.deepEqual([...a.tools].sort(), ASSISTANT_TOOLS.filter(t => t !== 'propose_watch').sort());
  for (const banned of ['read', 'grep', 'find', 'ls', 'edit', 'write', 'powershell', 'bash', 'background_shell', 'Agent', 'ledger_update', 'todo_write']) assert.ok(!a.tools.includes(banned), banned);
  assert.ok(c.tools.includes('edit') && !c.tools.some((t) => (CODING_TOOL_NAMES as readonly string[]).includes(t)), 'coding sessions keep their tools and never get the assistant ones');
  assert.equal(a.system.split(BOT_RULES).length - 1, 1, 'BOT_RULES appears exactly once');
  assert.equal(c.system.includes(BOT_RULES), false);
  assert.match(a.system, /你是Trutina/);
  assert.match(a.system, /编程数据（只读）/);
  // The requirement ledger stays out of assistant chats.
  assert.equal(e.store.db.prepare("SELECT COUNT(*) AS n FROM chat_requirements WHERE conversation = ?").get(assistant.id)!.n, 0);
  await e.engine.close(); e.store.db.close();
});

test('the assistant tool gate refuses any tool outside its set', () => {
  const ext = assistantExtension({ store: {} as ChatStore, settings: () => defaultSettings() });
  const ctx = (origin: string) => ({ conversation: { origin } }) as never;
  assert.match(String(ext.toolGuard!(ctx(ASSISTANT_ORIGIN), 'write', {})), /助手模式不能使用 write/);
  assert.equal(ext.toolGuard!(ctx(ASSISTANT_ORIGIN), 'coding_history_search', {}), null);
  assert.equal(ext.toolGuard!(ctx('user'), 'write', {}), null);
  assert.equal(ext.sessionProfile!(ctx('bot:telegram:1')), null, 'IM chats keep the bot pipeline');
});

test('private assistant and project notes cross modes only as explicitly approved shared preferences', async () => {
  const e = engineFixture();
  try {
    const assistant = () => e.engine.createConversation({ project: assistantHome(e.runtime), origin: ASSISTANT_ORIGIN });
    const coding = (project = e.projectA) => e.engine.createConversation({ project });
    const owner = memoryProposals(e.runtime, e.store, () => e.settings);
    const pref = '用户偏好先给结论再给细节';
    const local = '项目 alpha 用 node --test 跑测试';
    const reverse = '用户偏好每周五汇总测试结果';
    async function invoke(c: Conversation, name: string, args: Parameters<typeof fauxToolCall>[1], text: string) {
      e.faux.setResponses([fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' }), fauxAssistantMessage('好')]);
      const { turn } = await e.engine.runToCompletion(c.id, { text, access: 'edit' });
      assert.equal(turn.status, 'done');
      const block = turn.blocks.find(b => b.kind === 'tool' && b.name === name);
      assert.ok(block?.kind === 'tool' && block.status === 'done', JSON.stringify(block));
      return String(block.result);
    }
    async function system(c: Conversation) {
      const seen: Seen[] = [];
      e.faux.setResponses([capture(seen, fauxAssistantMessage('好'))]);
      const { turn } = await e.engine.runToCompletion(c.id, { text: '你好' });
      assert.equal(turn.status, 'done');
      return seen[0]!.system;
    }
    async function propose(c: Conversation, audience: string, text: string) {
      const result = JSON.parse(await invoke(c, 'memory_propose', { audience, type: 'preference', text },
        audience === 'local' ? `向助手提出本地建议：${text}` : `请提出将以下偏好共享给全部助手的建议：${text}`));
      assert.equal(result.status, 'proposed');
      return result.id as string;
    }
    async function approve(c: Conversation, id: string, text: string) {
      const pending = (await owner.list(c.id)).find(row => row.id === id);
      assert.equal(pending?.scope, 'shared:user');
      assert.equal(pending.text, text);
      assert.equal((await owner.decide(c.id, id, 'approve', pending.scope)).status, 'active');
    }

    const a = assistant();
    await invoke(a, 'memory', { target: 'user', action: 'add', text: pref }, `记住：${pref}`);
    const privateRows = JSON.parse(await invoke(assistant(), 'memory_search', { query: pref }, '查找助手偏好'));
    const saved = privateRows.find((row: { text: string }) => row.text === pref);
    assert.equal(saved?.scope, 'bot:assistant');
    const localProposal = await propose(a, 'local', '助手本地草案');
    assert.equal((await owner.list(a.id)).find(row => row.id === localProposal)?.scope, 'bot:assistant');

    const desktop = coding();
    assert.ok(!(await system(desktop)).includes(pref));
    const forward = await propose(desktop, 'all-assistants', saved.text);
    assert.ok(!(await system(coding())).includes(pref));
    await approve(a, forward, pref);
    assert.ok((await system(coding())).includes(pref), 'coding provider receives the approved assistant preference');

    await invoke(desktop, 'memory', { target: 'memory', action: 'add', text: local }, `记住项目笔记：${local}`);
    const search = (c: Conversation) => invoke(c, 'memory_search', { query: local }, '查找项目笔记');
    assert.ok((await search(coding())).includes(local));
    for (const outsider of [assistant(), coding(e.projectB)]) assert.ok(!(await search(outsider)).includes(local));
    const back = await propose(desktop, 'all-assistants', reverse);
    assert.ok(!(await system(assistant())).includes(reverse));
    await approve(desktop, back, reverse);
    const received = await system(assistant());
    assert.ok(received.includes(reverse), 'assistant provider receives the approved coding preference');
    assert.ok(!received.includes(local), 'the project note stays private after approval');
  } finally {
    try { await e.engine.close(); } finally { e.store.db.close(); }
  }
});

// ---------------------------------------------------------------- digest

test('digest: no coding turns means the quiet reply, no conversation and no push', async () => {
  const e = engineFixture();
  let pushed = 0;
  const events: ChatEvent[] = [];
  e.bus.subscribe((ev) => events.push(ev));
  e.settings.assistant = patchAssistantSettings(undefined, { digest: { enabled: true, deliverToBot: true } });
  const digest = createDigestService({ store: e.store, engine: e.engine, bus: e.bus, settings: () => e.settings, home: () => assistantHome(e.runtime), broadcast: async () => { pushed++; return 1; } });
  const before = e.store.listConversations().length;
  const run = await digest.runNow();
  assert.equal(run.status, 'quiet');
  assert.equal(run.text, QUIET_REPLY);
  assert.equal(pushed, 0);
  assert.equal(e.store.listConversations().length, before);
  assert.ok(!events.some((ev) => ev.type === 'notification'));
  assert.equal(digest.status().lastStatus, 'quiet');
  await e.engine.close(); e.store.db.close();
});

test('digest: coding work is summarized, posted in-app and pushed to the bot when enabled', async () => {
  const e = engineFixture();
  seed(e);
  const ledger = requirementLedger(e.store.db);
  ledger.add('ca', null, 'm1', '更新 README');
  const finished = ledger.add('ca', null, 'm2', '改超时配置');
  ledger.update('ca', { id: finished.id, status: 'done', evidence: '测试通过' }, false);
  e.settings.assistant = patchAssistantSettings(undefined, { excludedProjects: [e.projectB], digest: { enabled: true, deliverToBot: true } });
  const facts = collectDigestFacts(e.store, [e.projectB], iso(86_400_000), iso());
  assert.deepEqual(facts.conversations.map((c) => c.id), ['ca'], 'excluded projects and bot chats are left out');
  const pushed: string[] = [];
  const digest = createDigestService({ store: e.store, engine: e.engine, bus: e.bus, settings: () => e.settings, home: () => assistantHome(e.runtime), broadcast: async (t) => { pushed.push(t); return 1; } });
  const run = await digest.runNow();
  assert.equal(run.status, 'posted');
  for (const part of ['修复登录超时', 'login.ts', 'verify: PASS', '1 项需求未完成：更新 README']) assert.ok(run.text.includes(part), part);
  assert.ok(!run.text.includes('改超时配置'), 'requirements marked done through the ledger are not open');
  assert.ok(!run.text.includes(SECRET) && !run.text.includes('机密'));
  const posted = e.store.listTurns(run.conversationId!);
  assert.equal(posted.length, 1);
  assert.equal(e.store.getConversation(run.conversationId!)!.origin, 'assistant:digest');
  assert.equal(pushed.length, 1);
  assert.doesNotMatch(pushed[0]!, /\*\*|###/, 'IM text is plain');
  // The next run covers only what happened since, so an unchanged day is quiet again.
  assert.equal((await digest.runNow()).status, 'quiet');
  assert.equal(pushed.length, 1);
  await e.engine.close(); e.store.db.close();
});

test('digest schedule: enabling starts the clock, the daily time triggers one run, disabled never runs', async () => {
  const e = engineFixture();
  seed(e);
  let clock = Date.parse('2026-05-14T00:30:00Z'); // 08:30 in Asia/Shanghai
  e.settings.assistant = patchAssistantSettings(undefined, { digest: { enabled: false, time: '09:00' } });
  const digest = createDigestService({ store: e.store, engine: e.engine, bus: e.bus, settings: () => e.settings, home: () => assistantHome(e.runtime), now: () => clock });
  assert.equal(await digest.tick(), null);
  e.settings.assistant = patchAssistantSettings(e.settings.assistant, { digest: { enabled: true } });
  assert.equal(await digest.tick(), null, 'the first tick only records when the digest was enabled');
  assert.equal(digest.status().nextRunAt, '2026-05-14T01:00:00.000Z');
  clock += 20 * 60_000;
  assert.equal(await digest.tick(), null, '08:50 is not due');
  clock += 15 * 60_000;
  const run = await digest.tick();
  assert.ok(run, '09:05 runs');
  assert.equal(digest.status().nextRunAt, '2026-05-15T01:00:00.000Z');
  assert.equal(await digest.tick(), null, 'one run per day');
  await e.engine.close(); e.store.db.close();
});

test('digestText is quiet for empty facts', () => {
  assert.equal(digestText({ since: iso(1000), until: iso(), conversations: [], usage: { byProject: [], total: { turns: 0, input: 0, output: 0, costs: [] } } }, 'Asia/Shanghai'), QUIET_REPLY);
});

// ---------------------------------------------------------------- service and routes

test('assistant service reuses an empty assistant chat and routes validate input', async () => {
  const e = engineFixture();
  const service = createAssistantService({ engine: e.engine, store: e.store, settings: { get: () => e.settings, update: (p) => (e.settings = applySettingsPatch(e.settings, p)) }, runtime: e.runtime });
  const first = service.createConversation({});
  assert.equal(first.origin, ASSISTANT_ORIGIN);
  assert.equal(service.createConversation({}).id, first.id, 'an unused chat is reused');
  const sent: unknown[] = [];
  const h = { readJson: async () => ({ codingAccess: 'full', excludedProjects: [e.projectB] }), send: async (r: unknown) => { sent.push(r); }, call: async <T>(fn: () => T | Promise<T>) => fn(),
    fail: (status: number, message: string): never => { throw Object.assign(new Error(message), { status }); } };
  assert.equal(await handleAssistantRequest(service, '/api/chat/assistant/settings', 'POST', h), true);
  assert.equal(e.settings.assistant!.codingAccess, 'full');
  await assert.rejects(handleAssistantRequest(service, '/api/chat/assistant/settings', 'POST', { ...h, readJson: async () => ({ codingAccess: 'root' }) }), /codingAccess/);
  await assert.rejects(handleAssistantRequest(service, '/api/chat/assistant/conversations', 'POST', { ...h, readJson: async () => ({ project: 'C:/' }) }), /unexpected body field/);
  assert.equal(await handleAssistantRequest(service, '/api/chat/other', 'GET', h), false);
  await e.engine.close(); e.store.db.close();
});
