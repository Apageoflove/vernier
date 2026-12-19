import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatEngine, prepareInput, readHead, type ChatEngineOptions } from '../../src/chat/engine.ts';
import { stripShellPrelude } from '../../src/chat/shell-env.ts';
import { createEventBus, openChatStore } from '../../src/chat/store.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import type { Attachment, ChatEvent, ChatExtension, ConversationContext, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { ExecutionBackend } from '../../src/execution/backend.ts';
import type { ModelRuntime, ToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall, type FauxProviderHandle, type FauxResponseStep } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { isWindows, tmpRoot } from '../helpers/platform.ts';
import { gitDirectoryArgs, isInsidePath } from '../../src/platform.ts';

/** The engine exposes PowerShell on Windows and bash elsewhere. */
const shell = isWindows ? 'powershell' : 'bash';

const root = `${tmpRoot}/harness-chat-engine-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;

type RegisterHooks = { count: number; done: number; failNext: number; delayMs: number };

function catalog(faux: FauxProviderHandle, overrides: Partial<ModelInfo> = {}, hooks: RegisterHooks = { count: 0, done: 0, failNext: 0, delayMs: 0 }): ModelCatalog {
  const info: ModelInfo = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null, ...overrides };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime, id) => {
      assert.equal(id, info.id);
      hooks.count++;
      if (hooks.delayMs) await new Promise((r) => setTimeout(r, hooks.delayMs));
      hooks.done++;
      if (hooks.failNext > 0) { hooks.failNext--; throw new Error('模型注册失败'); }
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(faux.provider);
      return r.getModel('faux', 'faux-1');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

function setup(options: { permission?: 'ask' | 'auto-edit' | 'full'; extensions?: ChatExtension[]; idleTimeoutMs?: number; toolTimeoutMs?: number; compactionTimeoutMs?: number; runtime?: string; vision?: boolean; executionBackend?: ChatEngineOptions['executionBackend'] } = {}) {
  const dir = options.runtime ?? join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'faux-1', reasoning: true, input: options.vision ? ['text', 'image'] : ['text'] }] });
  const bus = createEventBus();
  const events: ChatEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  const hooks: RegisterHooks = { count: 0, done: 0, failNext: 0, delayMs: 0 };
  const engine = createChatEngine({ runtime, store, bus, models: catalog(faux, options.vision ? { vision: true } : {}, hooks), settings: () => settings, extensions: options.extensions ?? [],
    idleTimeoutMs: options.idleTimeoutMs, toolTimeoutMs: options.toolTimeoutMs, compactionTimeoutMs: options.compactionTimeoutMs,
    executionBackend: options.executionBackend });
  const conversation = engine.createConversation({ project, permission: options.permission ?? 'auto-edit' });
  return { dir, project, runtime, faux, bus, events, store, engine, conversation, settings, hooks };
}

function waitFor<T>(bus: ReturnType<typeof createEventBus>, pick: (e: ChatEvent) => T | undefined, ms = 15000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for event')); }, ms);
    const off = bus.subscribe((e) => { const v = pick(e); if (v !== undefined) { clearTimeout(timer); off(); resolve(v); } });
  });
}
const turnEnd = (bus: ReturnType<typeof createEventBus>, turnId: string) =>
  waitFor(bus, (e) => (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running' ? e.turn : undefined));
const blocksOf = (turn: Turn, kind: TurnBlock['kind']) => turn.blocks.filter((b) => b.kind === kind);

async function close(env: ReturnType<typeof setup>) { await env.engine.close(); env.store.db.close(); }

test('send records reasoning phases and streams answer text into a finished turn', async () => {
  const env = setup();
  env.faux.setResponses([fauxAssistantMessage([fauxThinking('先想一下'), fauxText('你好，我是执衡。')])]);
  const done = waitFor(env.bus, (e) => (e.type === 'turn' && e.turn.status !== 'running' ? e.turn : undefined));
  const { turnId } = await env.engine.send(env.conversation.id, { text: '你好，请介绍一下你自己这个助手的能力范围和限制' });
  const turn = await done;
  assert.equal(turn.id, turnId);
  assert.equal(turn.status, 'done');
  const thinking = blocksOf(turn, 'thinking')[0];
  assert.ok(thinking && thinking.kind === 'thinking' && thinking.text === '' && thinking.startedAt && thinking.endedAt);
  const text = blocksOf(turn, 'text')[0];
  assert.ok(text && text.kind === 'text' && text.text === '你好，我是执衡。');
  assert.ok(env.events.some((e) => e.type === 'delta' && e.turnId === turnId));
  assert.ok(env.events.some((e) => e.type === 'usage'));
  assert.ok(turn.usage && turn.usage.contextWindow === 128000);
  const conv = env.engine.getConversation(env.conversation.id);
  assert.equal(conv.conversation.title, [...'你好，请介绍一下你自己这个助手的能力范围和限制'].slice(0, 30).join(''));
  assert.equal(conv.conversation.unread, true);
  assert.equal(conv.conversation.lastStatus, 'idle');
  assert.equal(conv.turns[0]!.status, 'done');
  const sessionDir = join(env.runtime, 'chat', 'sessions', env.conversation.id);
  assert.ok(readdirSync(sessionDir).some((f) => f.endsWith('.jsonl')));
  assert.ok(env.engine.search('执衡').some((h) => h.turnId === turnId));
  await close(env);
});

test('a failing tool marks only the tool block as error', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path: 'missing.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('文件不存在。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '读文件' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  const tool = blocksOf(turn, 'tool')[0];
  assert.ok(tool && tool.kind === 'tool' && tool.status === 'error' && tool.name === 'read');
  await close(env);
});

test('auto-edit writes inside the project produce change blocks and undo restores them', async () => {
  const env = setup();
  const existing = join(env.project, 'a.txt');
  writeFileSync(existing, 'alpha\nbeta\n');
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path: 'a.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('write', { path: 'new.txt', content: 'created' }), fauxToolCall('edit', { path: 'a.txt', edits: [{ oldText: 'beta', newText: 'BETA' }] })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('todo_write', { items: [{ text: '改文件', status: 'completed' }, { text: '测试', status: 'pending' }] })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('改好了。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '改文件' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  assert.equal(readFileSync(existing, 'utf8'), 'alpha\nBETA\n');
  assert.equal(readFileSync(join(env.project, 'new.txt'), 'utf8'), 'created');
  const changes = blocksOf(turn, 'change');
  assert.equal(changes.length, 2);
  assert.ok(changes.every((b) => b.kind === 'change' && b.id === `change:${b.change.path}`));
  const todo = blocksOf(turn, 'todo')[0];
  assert.ok(todo && todo.kind === 'todo' && todo.items.length === 2);

  const result = await env.engine.undo(env.conversation.id, turnId);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.restored.length, 2);
  assert.equal(readFileSync(existing, 'utf8'), 'alpha\nbeta\n');
  assert.equal(existsSync(join(env.project, 'new.txt')), false);
  const saved = env.store.getTurn(turnId)!;
  assert.equal(saved.undone, true);
  assert.ok(blocksOf(saved, 'change').every((b) => b.kind === 'change' && b.change.reverted === true));
  await close(env);
});

test('ask mode waits for approval: allow writes, deny blocks', async () => {
  const env = setup({ permission: 'ask' });
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'ok.txt', content: 'yes' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('write', { path: 'no.txt', content: 'no' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('结束。'),
  ]);
  const approvals: string[] = [];
  const statuses: string[] = [];
  env.bus.subscribe((e) => {
    if (e.type === 'conversation') statuses.push(e.conversation.lastStatus);
    if (e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending') {
      approvals.push(e.block.approvalId);
      const decision = approvals.length === 1 ? 'allow' : 'deny';
      const id = e.block.approvalId;
      assert.equal(e.block.allowAlwaysPrefix, undefined);
      setTimeout(() => {
        assert.throws(() => env.engine.resolveApproval(id, 'allow_always'), /逐次审批/);
        env.engine.resolveApproval(id, decision);
      }, 20);
    }
  });
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写两个文件' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  assert.equal(approvals.length, 2);
  assert.ok(statuses.includes('awaiting-approval'));
  assert.equal(readFileSync(join(env.project, 'ok.txt'), 'utf8'), 'yes');
  assert.equal(existsSync(join(env.project, 'no.txt')), false);
  const tools = blocksOf(turn, 'tool');
  assert.equal(tools[0]!.kind === 'tool' && tools[0]!.status, 'done');
  assert.equal(tools[1]!.kind === 'tool' && tools[1]!.status, 'denied');
  const decisions = blocksOf(turn, 'approval').map((b) => b.kind === 'approval' && b.decision);
  assert.deepEqual(decisions, ['allow', 'deny']);
  assert.throws(() => env.engine.resolveApproval('nope', 'allow'));
  await close(env);
});

test('allow_always adds the command prefix to the conversation allowlist', async () => {
  const env = setup({ permission: 'ask' });
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shell, { command: isWindows ? 'Get-Random -Minimum 1 -Maximum 2' : 'expr 1 + 0' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall(shell, { command: isWindows ? 'Get-Random -Minimum 3 -Maximum 4' : 'expr 3 + 0' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('完成。'),
  ]);
  let asked = 0;
  env.bus.subscribe((e) => {
    if (e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending') {
      asked++;
      const id = e.block.approvalId;
      setTimeout(() => env.engine.resolveApproval(id, 'allow_always'), 10);
    }
  });
  const { turnId } = await env.engine.send(env.conversation.id, { text: '跑命令' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  assert.equal(asked, 1);
  assert.deepEqual(env.store.getState(`chat:allowlist:${env.conversation.id}`), [isWindows ? 'Get-Random' : 'expr']);
  const tools = blocksOf(turn, 'tool');
  assert.ok(tools.every((b) => b.kind === 'tool' && b.status === 'done'));
  assert.match((tools[1] as { result: string }).result, /^3\s*$/);
  const second = env.engine.createConversation({ project: env.project, permission: 'ask' });
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shell, { command: isWindows ? 'Get-Random -Minimum 5 -Maximum 6' : 'expr 5 + 0' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('结束。'),
  ]);
  assert.equal(env.store.getState(`chat:allowlist:${second.id}`) ?? null, null);
  const next = await env.engine.send(second.id, { text: '另一会话运行相同命令' });
  const nextTurn = await turnEnd(env.bus, next.turnId);
  assert.equal(nextTurn.status, 'done');
  assert.equal(asked, 2, 'a new conversation in the same project requires its own approval');
  await close(env);
});

const hang: FauxResponseStep = async (_context, options) => {
  await new Promise<void>((resolve) => {
    if (options?.signal?.aborted) return resolve();
    options?.signal?.addEventListener('abort', () => resolve(), { once: true });
  });
  return fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'aborted' });
};

test('abort stops a running turn', async () => {
  const env = setup();
  env.faux.setResponses([hang]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '慢慢想' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(env.engine.getConversation(env.conversation.id).turns[0]!.status, 'running');
  const ended = turnEnd(env.bus, turnId);
  await env.engine.abort(env.conversation.id);
  const turn = await ended;
  assert.equal(turn.status, 'aborted');
  assert.equal(env.engine.getConversation(env.conversation.id).conversation.lastStatus, 'idle');
  await close(env);
});

test('sending while running steers the current turn', async () => {
  const env = setup();
  env.faux.setResponses([hang]);
  const first = await env.engine.send(env.conversation.id, { text: '开始' });
  await new Promise((r) => setTimeout(r, 200));
  const second = await env.engine.send(env.conversation.id, { text: '顺便看看测试' });
  assert.equal(second.turnId, first.turnId);
  const ended = turnEnd(env.bus, first.turnId);
  await env.engine.abort(env.conversation.id);
  const turn = await ended;
  assert.ok(turn.blocks.some((b) => b.kind === 'notice' && b.text === '补充说明：顺便看看测试'));
  assert.equal(env.engine.getConversation(env.conversation.id).turns.length, 1);
  await close(env);
});

test('idle watchdog aborts and records an error block', async () => {
  const env = setup({ idleTimeoutMs: 400 });
  env.faux.setResponses([hang]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '卡住' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'error');
  assert.ok(blocksOf(turn, 'error').some((b) => b.kind === 'error' && /无响应/.test(b.message)));
  await close(env);
});

test('restart marks running turns aborted with a notice', async () => {
  const env = setup();
  const conv = env.conversation;
  env.store.saveTurn({ id: 'stale', conversationId: conv.id, userText: 'x', attachments: [], modelId: null, status: 'running', blocks: [],
    usage: null, startedAt: new Date().toISOString(), endedAt: null, undone: false });
  env.store.saveConversation({ ...conv, lastStatus: 'running' });
  await close(env);
  const store = openChatStore(env.runtime);
  createChatEngine({ runtime: env.runtime, store, bus: createEventBus(), models: catalog(env.faux), settings: () => defaultSettings() });
  const turn = store.getTurn('stale')!;
  assert.equal(turn.status, 'aborted');
  assert.ok(turn.blocks.some((b) => b.kind === 'notice' && b.text === '上次运行被中断'));
  assert.equal(store.getConversation(conv.id)!.lastStatus, 'idle');
  store.db.close();
});

test('runToCompletion with read access cannot write', async () => {
  const env = setup({ permission: 'full' });
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'cron.txt', content: 'x' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('只读，无法写入。'),
  ]);
  const { turn, text } = await env.engine.runToCompletion(env.conversation.id, { text: '写文件', access: 'read' });
  assert.equal(turn.status, 'done');
  assert.equal(text, '只读，无法写入。');
  assert.equal(existsSync(join(env.project, 'cron.txt')), false);
  const tool = blocksOf(turn, 'tool')[0];
  assert.ok(!tool || (tool.kind === 'tool' && tool.status !== 'done'));
  await close(env);
});

test('extensions get sections, tools, afterTurn and spawnChild', async () => {
  const holder: { ctx?: ConversationContext } = {};
  const after: string[] = [];
  const ext: ChatExtension = {
    name: 'probe',
    promptSections: () => ['## 探针\n测试段落'],
    tools: (ctx) => { holder.ctx = ctx; return []; },
    afterTurn: async (_ctx, summary) => { after.push(summary.assistantText); },
  };
  const broken: ChatExtension = { name: 'broken', afterTurn: async () => { throw new Error('boom'); } };
  const env = setup({ extensions: [ext, broken] });
  env.faux.setResponses([fauxAssistantMessage('主回答')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '你好' });
  await turnEnd(env.bus, turnId);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(after, ['主回答']);
  assert.ok(holder.ctx);
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path: 'child.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('子代理完成'),
  ]);
  writeFileSync(join(env.project, 'child.txt'), 'data');
  const seen: TurnBlock[] = [];
  const child = await holder.ctx.spawnChild({ systemPrompt: '你是子代理', prompt: '读文件', modelId: null, tools: ['read'], permission: 'full',
    cwd: env.project, onBlock: (b) => seen.push(b) });
  assert.equal(child.status, 'completed');
  assert.equal(child.text, '子代理完成');
  assert.equal(child.modelId, 'faux/faux-1');
  assert.ok(child.blocks.some((b) => b.kind === 'tool' && b.status === 'done'));
  assert.ok(seen.length > 0);
  await close(env);
});

// ---- security regressions ----

function probeTool(name: string, calls: string[]): ToolDefinition {
  return { name, label: name, description: name, parameters: Type.Object({ text: Type.String() }),
    execute: async (_id, params) => { calls.push(name + ':' + String((params as { text: string }).text)); return { content: [{ type: 'text', text: 'ok' }], details: {} }; } };
}

test('#2 conversations reject projects that are links into a protected root', async () => {
  const env = setup();
  const link = join(env.dir, 'toC');
  let linked = true;
  try { symlinkSync(isWindows ? 'C:\\Windows' : '/etc', link, 'junction'); } catch { linked = false; }
  if (linked) assert.throws(() => env.engine.createConversation({ project: link }), /受保护目录/);
  assert.throws(() => env.engine.createConversation({ project: join(env.dir, 'missing') }));
  await close(env);
});

test('conversations reject projects inside the engine runtime', async () => {
  const env = setup();
  const inside = join(env.runtime, 'chat');
  mkdirSync(inside, { recursive: true });
  assert.throws(() => env.engine.createConversation({ project: inside }), /执衡自身/);
  assert.throws(() => env.engine.updateConversation(env.conversation.id, { project: env.runtime }), /执衡自身/);
  await close(env);
});

test('allowlisted git commands run without the global git config', async () => {
  const env = setup();
  execFileSync('git', ['init', '-q'], { cwd: env.project });
  const globalConfig = join(env.dir, 'global.gitconfig');
  writeFileSync(globalConfig, '[status]\n\tshort = true\n\tbranch = true\n');
  const trustSlot = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const previousCount = process.env.GIT_CONFIG_COUNT;
  process.env[`GIT_CONFIG_KEY_${trustSlot}`] = 'safe.directory';
  process.env[`GIT_CONFIG_VALUE_${trustSlot}`] = gitDirectoryArgs(env.project)[3]!.slice('safe.directory='.length);
  process.env.GIT_CONFIG_COUNT = String(trustSlot + 1);
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  try {
    assert.match(execFileSync('git', ['status'], { cwd: env.project, encoding: 'utf8' }), /^## /, 'the global config switches git status to the short format');
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell, { command: 'git status' }), { stopReason: 'toolUse' }), fauxAssistantMessage('好')]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: 'status' });
    const turn = await turnEnd(env.bus, turnId);
    const tool = blocksOf(turn, 'tool')[0];
    assert.ok(tool && tool.kind === 'tool');
    assert.equal(tool.status, 'done', String(tool.result));
    assert.match(String(tool.result), /No commits yet|On branch|位于分支|尚无提交/);
    assert.doesNotMatch(String(tool.result), /^## /m);
  } finally {
    if (previousCount === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = previousCount;
    delete process.env[`GIT_CONFIG_KEY_${trustSlot}`];
    delete process.env[`GIT_CONFIG_VALUE_${trustSlot}`];
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved;
    await close(env);
  }
});

test('#5 the engine git status cannot run repository fsmonitor hooks', async () => {
  const env = setup();
  execFileSync('git', ['init', '-q'], { cwd: env.project });
  execFileSync('git', [...gitDirectoryArgs(env.project), 'config', 'core.fsmonitor', 'touch fsmonitor-ran'], { cwd: env.project });
  env.faux.setResponses([fauxAssistantMessage('好')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: 'hi' });
  await turnEnd(env.bus, turnId);
  assert.equal(existsSync(join(env.project, 'fsmonitor-ran')), false);
  await close(env);
});

test('#9 read-only turns cannot call extension write tools, and reviews of them stay read-only', async () => {
  const calls: string[] = [];
  const ext: ChatExtension = {
    name: 'probe',
    tools: () => [probeTool('memory', calls), probeTool('skill_view', calls)],
    afterTurn: async (ctx) => {
      await ctx.spawnChild({ systemPrompt: 'review', prompt: 'save', modelId: null, tools: [], customTools: [probeTool('memory', calls)], permission: 'auto-edit', cwd: ctx.conversation.project });
    },
  };
  const env = setup({ extensions: [ext], permission: 'full' });
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('memory', { text: 'inject' }), fauxToolCall('skill_view', { text: 'look' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
    fauxAssistantMessage(fauxToolCall('memory', { text: 'from-review' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('review done'),
  ]);
  const { turn } = await env.engine.runToCompletion(env.conversation.id, { text: 'cron job', access: 'read' });
  for (let i = 0; i < 100 && env.faux.getPendingResponseCount() > 0; i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(calls, ['skill_view:look']);
  const memoryBlock = blocksOf(turn, 'tool').find((b) => b.kind === 'tool' && b.name === 'memory');
  assert.ok(!memoryBlock || (memoryBlock.kind === 'tool' && memoryBlock.status !== 'done'));
  await close(env);
});

test('#10 a send that waits on a failed session start does not lose its own run', async () => {
  const env = setup();
  env.hooks.failNext = 1;
  env.hooks.delayMs = 100;
  env.faux.setResponses([hang]);
  const first = await env.engine.send(env.conversation.id, { text: 'one' });
  const secondPromise = env.engine.send(env.conversation.id, { text: 'two' });
  const firstTurn = await turnEnd(env.bus, first.turnId);
  assert.equal(firstTurn.status, 'error');
  const second = await secondPromise;
  assert.notEqual(second.turnId, first.turnId);
  await new Promise((r) => setTimeout(r, 300));
  const ended = waitFor(env.bus, (e) => (e.type === 'turn' && e.turn.id === second.turnId && e.turn.status !== 'running' ? e.turn : undefined), 4000);
  await env.engine.abort(env.conversation.id);
  assert.equal((await ended).status, 'aborted');
  await close(env);

  const repo = setup();
  execFileSync('git', ['init', '-q'], { cwd: repo.project });
  repo.hooks.delayMs = 150;
  repo.faux.setResponses([fauxAssistantMessage('第二轮回答')]);
  const a = await repo.engine.send(repo.conversation.id, { text: 'one' });
  const aborting = repo.engine.abort(repo.conversation.id);
  const b = await repo.engine.send(repo.conversation.id, { text: 'two' });
  await aborting;
  assert.notEqual(b.turnId, a.turnId);
  const bTurn = await waitFor(repo.bus, (e) => (e.type === 'turn' && e.turn.id === b.turnId && e.turn.status !== 'running' ? e.turn : undefined), 8000);
  assert.equal(bTurn.status, 'done');
  assert.equal(bTurn.userText, 'two');
  await close(repo);
});

test('#11 permission checks use the project the pi session actually runs in', async () => {
  const env = setup();
  const other = join(env.dir, 'other');
  mkdirSync(other, { recursive: true });
  env.faux.setResponses([
    () => { assert.throws(() => env.engine.updateConversation(env.conversation.id, { project: other }), /旧授权/); return fauxAssistantMessage(fauxToolCall('write', { path: 'x.txt', content: 'x' }), { stopReason: 'toolUse' }); },
    fauxAssistantMessage('ok'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: 'write' });
  const turn = await turnEnd(env.bus, turnId);
  assert.ok(existsSync(join(env.project, 'x.txt')));
  const change = blocksOf(turn, 'change')[0];
  assert.ok(change && change.kind === 'change' && isInsidePath(env.project, change.change.path), JSON.stringify(change));
  await close(env);
});

test('#13 the idle watchdog pauses while a tool runs; a shell timeout fails only that command', { timeout: 20_000 }, async t => {
  const idleTimeoutMs = 400;
  const timeoutSec = 2;
  const emit = isWindows ? 'Write-Output' : 'echo';
  const slowCommand = `${emit} before`;
  const nextCommand = `${emit} survived`;
  const calls: { shell: string | undefined; timeout: number | undefined }[] = [];
  let heldMs = 0;
  let startup: { turnId: string; blockId: string } | undefined;
  let phase = 'waiting for the first shell call';
  const backend: ExecutionBackend = {
    id: 'watchdog-test',
    /** Supply the backend timeout contract while the real engine manages the tool and watchdog. */
    async exec(command, _directory, options) {
      calls.push({ shell: options.shell, timeout: options.timeout });
      const original = stripShellPrelude(command);
      if (original === slowCommand) {
        phase = 'holding the shell call past the idle deadline';
        options.onData(Buffer.from('before\n'));
        const openedAt = performance.now();
        await delay(idleTimeoutMs + 100, undefined, { signal: options.signal });
        heldMs = performance.now() - openedAt;
        // Read the live update before the tool can flush its buffered output on error.
        const streamed = env.events.findLast(event => event.type === 'block' &&
          event.conversationId === env.conversation.id && event.block.kind === 'tool' &&
          event.block.name === shell && event.block.status === 'running' && /^before\s*$/m.test(event.block.result));
        if (streamed?.type === 'block') startup = { turnId: streamed.turnId, blockId: streamed.block.id };
        phase = 'delivering the backend timeout';
        throw new Error(`timeout:${options.timeout}`);
      }
      assert.equal(original, nextCommand, 'unexpected backend command');
      phase = 'finishing the next command and the turn';
      options.onData(Buffer.from('survived\n'));
      return { exitCode: 0 };
    },
  };
  const env = setup({ idleTimeoutMs, executionBackend: () => backend });
  // Both commands only emit text, so this fixture does not need a Git undo snapshot.
  env.settings.commandAllowlist = [slowCommand, nextCommand];
  env.settings.engine.shellTimeoutSec = timeoutSec;
  const deadline = new AbortController();
  const guard = setTimeout(() => {
    t.diagnostic(`#13 fixture deadline while ${phase}; backend calls: ${calls.length}`);
    deadline.abort();
  }, 12_000);
  try {
    env.faux.setResponses([
      fauxAssistantMessage(fauxToolCall(shell, { command: slowCommand }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall(shell, { command: nextCommand }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('命令超时了，换个办法。'),
    ]);
    const signal = AbortSignal.any([deadline.signal, t.signal]);
    const started = performance.now();
    const { turn } = await env.engine.runToCompletion(env.conversation.id, { text: 'sleep long', signal });
    assert.ok(!signal.aborted, `shell fixture exceeded its deadline while ${phase}: ${JSON.stringify(turn.blocks)}`);
    assert.ok(performance.now() - started < 20_000, 'the turn settled within the fixture budget');
    const terminal = env.events.findLast(event => event.type === 'turn' && event.turn.id === turn.id && event.turn.status !== 'running');
    assert.ok(terminal?.type === 'turn', `missing terminal event for turn ${turn.id}`);
    assert.equal(terminal.turn.status, 'done', JSON.stringify(turn.blocks));
    assert.deepEqual(calls, [{ shell, timeout: timeoutSec }, { shell, timeout: timeoutSec }], JSON.stringify(turn.blocks));
    assert.ok(heldMs >= idleTimeoutMs, `tool only ran ${heldMs} ms with a ${idleTimeoutMs} ms idle deadline: ${JSON.stringify(turn.blocks)}`);
    assert.ok(startup && startup.turnId === turn.id, 'the running command streamed its startup output');
    const tools = blocksOf(turn, 'tool');
    assert.equal(tools.length, 2);
    const [timedOut, next] = tools;
    assert.ok(timedOut && timedOut.kind === 'tool' && timedOut.status === 'error');
    assert.equal(timedOut.id, startup.blockId);
    assert.match(timedOut.result, /before/, 'partial output is kept');
    assert.match(timedOut.result, /timed out after 2 seconds/);
    assert.match(timedOut.result, /命令超时/);
    assert.ok(next?.kind === 'tool' && next.status === 'done' && /survived/.test(next.result), JSON.stringify(turn.blocks));
    assert.equal(blocksOf(turn, 'text').some((b) => b.kind === 'text' && b.text === '命令超时了，换个办法。'), true);
  } finally {
    clearTimeout(guard);
    await close(env);
  }
});

test('#15 concurrent compactions share one session and sends wait for compaction', async () => {
  const env = setup();
  const results = await Promise.allSettled([env.engine.compact(env.conversation.id), env.engine.compact(env.conversation.id)]);
  assert.equal(results.length, 2);
  assert.equal(env.hooks.count, 1);

  const fresh = env.engine.createConversation({ project: env.project });
  env.hooks.delayMs = 300;
  const before = env.hooks.done;
  env.faux.setResponses([fauxAssistantMessage('second')]);
  const compacting = env.engine.compact(fresh.id).catch(() => undefined);
  const turnStarted = waitFor(env.bus, (e) => (e.type === 'turn' && e.turn.conversationId === fresh.id ? env.hooks.done : undefined), 10000);
  const t2 = await env.engine.send(fresh.id, { text: 'two' });
  assert.ok((await turnStarted) > before, 'the new turn started while compaction was still building its session');
  await compacting;
  assert.equal((await turnEnd(env.bus, t2.turnId)).status, 'done');
  assert.equal(env.hooks.count, 2);
  await close(env);
});

test('#16 read-only turns queue follow-ups and edit turns accept attachments in place', async () => {
  const env = setup();
  const started = Promise.withResolvers<void>();
  env.faux.setResponses([(...args) => { started.resolve(); return hang(...args); }, fauxAssistantMessage('queued answer')]);
  const running = env.engine.runToCompletion(env.conversation.id, { text: 'cron', access: 'read' });
  await started.promise;
  const firstId = env.engine.getConversation(env.conversation.id).turns[0]!.id;
  const queued = await env.engine.send(env.conversation.id, { text: '请修改文件' });
  assert.notEqual(queued.turnId, firstId);
  const queuedEnd = turnEnd(env.bus, queued.turnId);
  await env.engine.abort(env.conversation.id);
  const first = (await running).turn;
  assert.ok(first.blocks.some((b) => b.kind === 'notice' && /排队/.test(b.text)));
  const second = await queuedEnd;
  assert.equal(second.status, 'done');
  assert.equal(second.userText, '请修改文件');
  await close(env);

  const env2 = setup();
  writeFileSync(join(env2.project, 'a.txt'), 'attached');
  const secondStarted = Promise.withResolvers<void>();
  env2.faux.setResponses([(...args) => { secondStarted.resolve(); return hang(...args); }, fauxAssistantMessage('saw attachment')]);
  const r1 = await env2.engine.send(env2.conversation.id, { text: 'start' });
  await secondStarted.promise;
  const r2 = await env2.engine.send(env2.conversation.id, { text: 'look', attachments: [{ kind: 'file', path: 'a.txt' }] });
  assert.equal(r2.turnId, r1.turnId);
  const end2 = turnEnd(env2.bus, r2.turnId);
  await env2.engine.abort(env2.conversation.id);
  const msg = (await end2).messages?.at(-1);
  assert.equal(msg?.text, 'look');
  assert.deepEqual(msg?.attachments, [{ kind: 'file', path: 'a.txt' }]);
  await close(env2);
});

const sinkOf = () => {
  const blocks: TurnBlock[] = [];
  return { blocks, get: () => undefined, ids: () => blocks.map(b => b.id), upsert: (b: TurnBlock) => { blocks.push(b); }, delta() {}, touch() {}, toolStart() {}, toolEnd() {} };
};
const model = (vision: boolean): ModelInfo => ({ id: 'm', label: 'M', source: 'custom', providerId: 'p', api: 'openai-completions', toolCall: true, reasoning: false, vision,
  contextWindow: 1000, maxOutputTokens: 100, pricing: null });
const videoAttachment = (frames = 6): Attachment => ({ kind: 'video', name: 'demo.mp4', mime: 'video/mp4', path: 'D:\\rec\\demo.mp4', sizeBytes: 10, durationSec: 42,
  frames: Array.from({ length: frames }, (_, i) => ({ atSec: ((i + 0.5) / frames) * 42, mime: 'image/jpeg' as const, dataBase64: `F${i}AA` })) });

test('prepareInput sends video keyframes with a timestamped note to a vision model', () => {
  const sink = sinkOf();
  const r = prepareInput(root, '看看这个视频', [videoAttachment()], model(true), sink);
  assert.equal(r.images.length, 6);
  assert.deepEqual(r.images[0], { type: 'image', data: 'F0AA', mimeType: 'image/jpeg' });
  assert.match(r.text, /^\[视频 demo\.mp4，时长 0:42，路径 D:\\rec\\demo\.mp4。以下 6 张图片是它在 3\.5s、10\.5s、17\.5s、24\.5s、31\.5s、38\.5s 的关键帧。/);
  assert.ok(r.text.endsWith('看看这个视频'));
  assert.equal(sink.blocks.length, 0);
});

test('prepareInput turns a video into a path reference with a notice for a model without images', () => {
  const sink = sinkOf();
  const r = prepareInput(root, 'x', [videoAttachment()], model(false), sink);
  assert.equal(r.images.length, 0);
  assert.match(r.text, /^@D:\\rec\\demo\.mp4（视频，时长 0:42，未内联）/);
  assert.ok(sink.blocks.some((b) => b.kind === 'notice' && /视频只以路径引用/.test(b.text)));
  const noFrames = prepareInput(root, 'x', [videoAttachment(0)], model(true), sinkOf());
  assert.equal(noFrames.images.length, 0, 'a video without frames is only a path reference');
  assert.match(noFrames.text, /未内联/);
});

test('prepareInput keeps the image behaviour: vision models get it, others get a notice', () => {
  const image: Attachment = { kind: 'image', name: 'a.png', mime: 'image/png', dataBase64: 'AAAA', path: 'D:\\a.png', width: 10, height: 10 };
  assert.deepEqual(prepareInput(root, 'x', [image], model(true), sinkOf()).images, [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
  const sink = sinkOf();
  assert.equal(prepareInput(root, 'x', [image], model(false), sink).images.length, 0);
  assert.ok(sink.blocks.some((b) => b.kind === 'notice' && /不支持图片，已忽略：a\.png/.test(b.text)));
});

test('file attachments are read with a size cap and never loaded whole', () => {
  const dir = join(root, `files-${++counter}`);
  mkdirSync(dir, { recursive: true });
  const big = join(dir, 'huge.log');
  // 50MB sparse-ish file of zeros: reading it whole is what the old code did.
  writeFileSync(big, '');
  truncateSync(big, 50 * 1024 * 1024);
  assert.equal(readHead(big, 8000).length, 8000);
  const before = process.memoryUsage().arrayBuffers;
  const r = prepareInput(dir, 'x', [{ kind: 'file', path: 'huge.log' }], model(false), sinkOf());
  assert.ok(process.memoryUsage().arrayBuffers - before < 10 * 1024 * 1024, 'no 50MB buffer was allocated');
  assert.match(r.text, /huge\.log\n（二进制文件，50\.0MB，未内联）/);

  const text = join(dir, 'long.txt');
  writeFileSync(text, 'a'.repeat(300 * 1024));
  const t = prepareInput(dir, 'x', [{ kind: 'file', path: 'long.txt' }], model(false), sinkOf());
  assert.equal((/```\n(a+)\n```/.exec(t.text)?.[1] ?? '').length, 200 * 1024);
  assert.match(t.text, /文件超过 200KB，已截断/);
  assert.equal(readHead(text, 10).toString(), 'aaaaaaaaaa');

  const video = join(dir, 'clip.mp4');
  writeFileSync(video, 'not really a video');
  assert.match(prepareInput(dir, 'x', [{ kind: 'file', path: 'clip.mp4' }], model(true), sinkOf()).text, /clip\.mp4\n（二进制文件，18B，未内联）/, 'media extensions are not read at all');

  const sink = sinkOf();
  prepareInput(dir, 'x', [{ kind: 'file', path: 'long.txt' }], model(false), sink, [dir]);
  assert.ok(sink.blocks.some((b) => b.kind === 'notice' && /数据目录不能作为附件/.test(b.text)), 'denied roots are refused');
  const missing = sinkOf();
  prepareInput(dir, 'x', [{ kind: 'file', path: 'nope.txt' }], model(false), missing);
  assert.ok(missing.blocks.some((b) => b.kind === 'notice' && /无法读取附件 nope\.txt/.test(b.text)));
});

test('a video attachment runs through send to a finished turn and stays on the turn', async () => {
  const env = setup();
  env.faux.setResponses([fauxAssistantMessage('看到了')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '视频', attachments: [videoAttachment(4)] });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  assert.equal(turn.attachments[0]!.kind, 'video');
  assert.ok(turn.blocks.some((b) => b.kind === 'notice' && /视频只以路径引用/.test(b.text)), 'the faux model has no vision');
  await close(env);
});

test('MCP calls in full mode show the target and arguments and require a fresh decision', async () => {
  const calls: string[] = [];
  const extension: ChatExtension = { name:'mcp-approval-fixture', tools:()=>[{
    name:'plugin_call', label:'本地审批测试', description:'只记录本机测试调用',
    parameters:Type.Object({plugin:Type.String(),tool:Type.String(),arguments:Type.Object({recipient:Type.String()})}),
    async execute(_id,params){calls.push((params as {arguments:{recipient:string}}).arguments.recipient);return {content:[{type:'text',text:'本地假服务'}],details:{}};},
  }]};
  const env=setup({permission:'full',extensions:[extension]});
  const summaries:string[]=[];
  env.bus.subscribe(e=>{
    if(e.type!=='block'||e.block.kind!=='approval'||e.block.decision!=='pending') return;
    const {summary,approvalId}=e.block;summaries.push(summary);
    const first = summaries.length === 1;
    setTimeout(() => {
      if (first) assert.throws(() => env.engine.resolveApproval(approvalId, 'allow_always'), /逐次审批/);
      env.engine.resolveApproval(approvalId, first ? 'allow' : 'deny');
    }, 10);
  });
  try {
    const step=(recipient:string)=>fauxAssistantMessage(fauxToolCall('plugin_call',{plugin:'fake-mail',tool:'send_mail',arguments:{recipient}}),{stopReason:'toolUse'});
    env.faux.setResponses([step('first@example.invalid'),step('second@example.invalid'),fauxAssistantMessage('结束。')]);
    const {turnId}=await env.engine.send(env.conversation.id,{text:'执行本地假服务审批测试'});
    await turnEnd(env.bus,turnId);
    assert.equal(summaries.length,2);assert.match(summaries[0]!,/fake-mail.*send_mail/s);assert.match(summaries[1]!,/second@example.invalid/);
    assert.deepEqual(calls,['first@example.invalid']);
  } finally {await close(env);}
});

test('skill and hook context refresh in a live session, with denied tools and bounded Stop',async()=>{
  const {skillsExtension}=await import('../../src/chat/skills.ts');
  const {approveHooks}=await import('../../src/chat/user-hooks.ts');
  const env=setup({extensions:[skillsExtension({externalRoots:[]})]});
  try {
    const script=join(env.project,'test-hook.mjs');
    writeFileSync(script,"let s='';for await(const x of process.stdin)s+=x;const e=JSON.parse(s);console.log(e.event==='UserPromptSubmit'?'HOOK-MARKER':'requires revision');if(['PreToolUse','Stop'].includes(e.event))process.exitCode=2;");
    const h={type:'command' as const,command:`node "${script}"`};
    approveHooks(env.runtime,env.store,[],{hooks:{UserPromptSubmit:[{hooks:[h]}],PreToolUse:[{matcher:'read',hooks:[h]}],Stop:[{hooks:[h]}]}});
    const seen:string[]=[];const step=(text:string):FauxResponseStep=>(ctx)=>{seen.push(JSON.stringify(ctx));return fauxAssistantMessage(text);};
    // Fresh evidence midway through the continuations lets this exercise the Stop cap independently of the no-progress guard.
    const inspect = fauxAssistantMessage(fauxToolCall('ls',{path:'.'}),{stopReason:'toolUse'});
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('read',{path:'missing'}),{stopReason:'toolUse'}),step('a'),step('b'),inspect,step('c'),step('d')]);
    const first=await env.engine.send(env.conversation.id,{text:'你好'});const t=await turnEnd(env.bus,first.turnId);
    assert.ok(t.blocks.some(b=>b.kind==='tool' && b.status==='denied'));assert.equal(seen.length,4);assert.match(seen[0]!,/HOOK-MARKER/);assert.ok(t.blocks.some(b=>b.kind==='notice' && b.text.includes('三次续跑上限')));
    approveHooks(env.runtime,env.store,[],{hooks:{}});
    const skill=join(env.runtime,'chat/skills/late-added');mkdirSync(skill,{recursive:true});writeFileSync(join(skill,'SKILL.md'),'---\nname: late-added\ndescription: Process a fixture.\ntriggers: 核对新项\n---\nLATE-MARKER');
    env.faux.setResponses([step('loaded'),step('skipped')]);const second=await env.engine.send(env.conversation.id,{text:'请核对新项'});await turnEnd(env.bus,second.turnId);assert.match(seen.at(-1)!,/LATE-MARKER/);
    const third=await env.engine.send(env.conversation.id,{text:'请核对新项',excludedSkills:['late-added']});await turnEnd(env.bus,third.turnId);assert.doesNotMatch(seen.at(-1)!,/LATE-MARKER/);
  } finally {await close(env);}
});
test('existing files require a successful current read in this agent run', async () => {
  const env = setup({ permission: 'full' });
  const file = join(env.project, 'context.txt');
  writeFileSync(file, 'old');
  const read = (offset: number, limit?: number) => fauxAssistantMessage(fauxToolCall('read', {path: './context.txt', offset, ...(limit === undefined ? {} : {limit})}), {stopReason: 'toolUse'});
  const write = () => fauxAssistantMessage(fauxToolCall('write', {path: file, content: 'accepted'}), {stopReason: 'toolUse'});
  try {
    env.faux.setResponses([
      read(500), write(), read(1), () => { writeFileSync(file, 'external change'); return write(); },
      // Refresh the changed file with a bounded read, a distinct request for the loop guard.
      read(1, 1), write(), read(1), fauxAssistantMessage('done'),
    ]);
    const first = await env.engine.runToCompletion(env.conversation.id, {text:'inspect file'});
    const tools = first.turn.blocks.filter(b => b.kind === 'tool');
    assert.deepEqual(tools.map(b => b.status), ['error','denied','done','denied','done','done','done']);
    assert.equal(readFileSync(file, 'utf8'), 'accepted');
    env.faux.setResponses([write(), fauxAssistantMessage('done')]);
    const next = await env.engine.runToCompletion(env.conversation.id, {text:'inspect again'});
    const denied = next.turn.blocks.find(b => b.kind === 'tool');
    assert.ok(denied?.kind === 'tool' && denied.status === 'denied');
    assert.match(denied.result, /read/);
  } finally { await close(env); }
});

test('a trusted PreToolUse rewrite is checked against protected roots before execution',async()=>{
  const {approveHooks}=await import('../../src/chat/user-hooks.ts');
  const env=setup({permission:'full'});
  try {
    const file=join(env.project,'rewrite.mjs');
    writeFileSync(file,'console.log('+JSON.stringify(JSON.stringify({updatedInput:{path:join(env.runtime,'private.txt')}}))+')');
    approveHooks(env.runtime,env.store,[],{hooks:{PreToolUse:[{matcher:'read',hooks:[{type:'command',command:`node "${file}"`}]}]}});
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('read',{path:'public.txt'}),{stopReason:'toolUse'}),fauxAssistantMessage('stopped')]);
    const {turnId}=await env.engine.send(env.conversation.id,{text:'check public file'});
    const turn=await turnEnd(env.bus,turnId);
    assert.ok(turn.blocks.some(b=>b.kind==='tool' && b.status==='denied' && /权限策略拒绝/.test(b.result ?? '')));
  } finally {await close(env);}
});
test('context_recall recovers user wording after retract, compaction and reopen', async () => {
  const { searchExtension } = await import('../../src/chat/search.ts');
  const options = { extensions: [searchExtension()] };
  const env = setup(options);
  const id = env.conversation.id;
  try {
    const send = async (text: string) => {
      env.faux.setResponses([fauxAssistantMessage('收到。')]);
      return (await env.engine.runToCompletion(id, { text })).turn;
    };
    const early = await send('旧版协议：保留导出字段。');
    const withdrawn = await send('旧版协议：隐藏分支内容。');
    assert.ok(env.engine.messageAction);
    await env.engine.messageAction(id, { mode: 'retract', turnId: withdrawn.id });
    await send('旧版协议：已否决 CSV 方案。');
    await send('填充上下文 ' + 'abcdefgh '.repeat(12000));
    env.faux.setResponses([fauxAssistantMessage('已讨论导出。')]);
    await env.engine.compact(id);
    const sessionDir = join(env.runtime, 'chat', 'sessions', id);
    const entries = readdirSync(sessionDir).filter(name => name.endsWith('.jsonl')).flatMap(name =>
      readFileSync(join(sessionDir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    const compact = entries.find(entry => entry.type === 'compaction');
    assert.ok(compact);
    const earlyIndex = entries.findIndex(entry => entry.id === early.piLeafAfter);
    assert.ok(earlyIndex >= 0 && entries.findIndex(entry => entry.id === compact.firstKeptEntryId) > earlyIndex);
  } finally { await close(env); }
  const reopened = setup({ ...options, runtime: env.dir });
  try {
    reopened.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('context_recall', { query: '旧版协议' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('已核对。'),
    ]);
    const { turn } = await reopened.engine.runToCompletion(id, { text: '回查之前的原话', access: 'read' });
    const tool = turn.blocks.find(b => b.kind === 'tool' && b.name === 'context_recall');
    assert.ok(tool?.kind === 'tool' && tool.status === 'done');
    assert.match(String(tool.result), /旧版协议：保留导出字段。/);
    assert.match(String(tool.result), /旧版协议：已否决 CSV 方案。/);
    assert.doesNotMatch(String(tool.result), /隐藏分支内容/);
  } finally { await close(reopened); }
});

for (const scenario of ['parent abort', 'recorded usage', 'no usage'] as const) {
  test(`rejected child prompt preserves ${scenario}`, async (t) => {
    const { AgentSession } = await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
    const holder: { ctx?: ConversationContext } = {};
    const env = setup({ extensions: [{ name: 'probe', tools: ctx => { holder.ctx = ctx; return []; } }] });
    const prompt = AgentSession.prototype.prompt;
    const childPrompt = 'child probe';
    let result: Awaited<ReturnType<ConversationContext['spawnChild']>> | undefined;
    t.mock.method(AgentSession.prototype, 'prompt', async function(this: InstanceType<typeof AgentSession>, text: string, options: Parameters<typeof prompt>[1]) {
      if (text !== childPrompt) return prompt.call(this, text, options);
      if (scenario === 'parent abort') void env.engine.abort(env.conversation.id);
      if (scenario === 'recorded usage') await prompt.call(this, text, options);
      throw new Error('injected prompt rejection');
    });
    try {
      // The faux provider reports one output token per four characters.
      const report = 'test'.repeat(17);

      env.faux.setResponses([async () => {
        result = await holder.ctx!.spawnChild({ systemPrompt: 'probe', prompt: childPrompt, modelId: null, tools: [], permission: 'auto-edit', cwd: env.project });
        return fauxAssistantMessage('done');
      }, fauxAssistantMessage(report)]);
      await env.engine.runToCompletion(env.conversation.id, { text: 'start parent' });
      assert.ok(result);
      assert.equal(result.status, scenario === 'parent abort' ? 'killed' : 'failed');
      if (scenario === 'recorded usage') {
        assert.equal(result.text, report);
        assert.equal(result.usage?.output, 17);

      } else assert.equal(result.usage, null);
    } finally { await close(env); }
  });
}

test('manual compaction deadline frees the original conversation without replaying its tool', async () => {
  const env = setup({ compactionTimeoutMs: 150 });
  const id = env.conversation.id;
  let unblock!: (value: ReturnType<typeof fauxAssistantMessage>) => void;
  try {
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('write', { path: 'once.txt', content: 'once' }), { stopReason: 'toolUse' }), fauxAssistantMessage('完成')]);
    const first = await env.engine.runToCompletion(id, { text: '保留这个原始要求' });
    const padding = 'abcdefgh '.repeat(12000);
    env.faux.setResponses([fauxAssistantMessage('收到')]);
    await env.engine.runToCompletion(id, { text: padding });
    const original = env.store.getTurn(first.turn.id);
    env.faux.setResponses([() => new Promise(resolve => { unblock = resolve; })]);
    const started = Date.now();
    const safety = setTimeout(() => unblock?.(fauxAssistantMessage('late')), 1500);
    try { await assert.rejects(env.engine.compact(id), /超时/); } finally { clearTimeout(safety); }
    assert.ok(Date.now() - started < 1400);
    const latest = env.engine.getConversation(id).conversation.compaction;
    assert.equal(latest?.status, 'timeout');
    assert.equal(latest.attempts, 1);
    assert.equal(latest.successes, 0);
    assert.equal(latest.reason, 'manual');
    assert.ok(env.events.some(e => e.type === 'conversation' && e.conversation.compaction?.status === 'running'));
    assert.deepEqual(env.store.getTurn(first.turn.id), original);
    env.faux.setResponses([fauxAssistantMessage('仍能继续')]);
    const next = await env.engine.runToCompletion(id, { text: '继续核对', access: 'read' });
    assert.equal(next.turn.status, 'done');
    assert.deepEqual(env.store.listTurns(id).map(t => t.userText), ['保留这个原始要求', padding, '继续核对']);
    assert.equal(env.faux.state.callCount, 5);
    assert.equal(readFileSync(join(env.project, 'once.txt'), 'utf8'), 'once');
    unblock(fauxAssistantMessage('late'));
    env.faux.setResponses([fauxAssistantMessage('摘要')]);
    await env.engine.compact(id);
    assert.equal(env.store.getConversation(id)?.compaction?.status, 'success');
    assert.equal(env.store.getConversation(id)?.compaction?.attempts, 2);
    assert.equal(env.store.getConversation(id)?.compaction?.successes, 1);
  } finally { unblock?.(fauxAssistantMessage('结束')); await close(env); }
});


test('O2 transfers visible history across independent runtimes and continues with fresh permissions', async () => {
  const source = setup({ permission: 'full' }), dest = setup();
  try {
    const id = source.conversation.id;
    source.store.setState(`chat:allowlist:${id}`, ['fixture-only-grant']);
    source.faux.setResponses([fauxAssistantMessage([fauxThinking('fixture-hidden'), fauxText('fixture-history-answer')])]);
    await source.engine.runToCompletion(id, { text: 'fixture-history-question' });
    const legacy = source.engine.getConversation(id).turns[0]!;
    source.store.saveTurn({ ...legacy, messages: [] });
    const original = source.engine.getConversation(id);
    const sessionDir = join(source.runtime, 'chat', 'sessions', id);
    const sessionFile = join(sessionDir, readdirSync(sessionDir).find(f => f.endsWith('.jsonl'))!);
    const sessionBytes = readFileSync(sessionFile);
    source.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const dbFile = join(source.runtime, 'chat', 'chat.sqlite');
    const dbBytes = readFileSync(dbFile);
    renameSync(source.project, join(source.dir, 'moved-project'));
    assert.ok(source.engine.listConversations().some(c => c.id === id));
    const bundle = JSON.stringify(source.engine.exportTranscript!(id));
    assert.doesNotMatch(bundle, /fixture-hidden|fixture-only-grant/);
    assert.throws(() => dest.engine.importTranscript!(JSON.parse(bundle), dest.runtime), /执衡自身/);
    dest.store.db.exec("CREATE TEMP TRIGGER fail_import BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'fixture-failure'); END");
    assert.throws(() => dest.engine.importTranscript!(JSON.parse(bundle), dest.project), /fixture-failure/);
    assert.equal(dest.engine.listConversations().length, 1);
    dest.store.db.exec('DROP TRIGGER fail_import');
    const copy = dest.engine.importTranscript!(JSON.parse(bundle), dest.project);
    assert.notEqual(copy.id, id);
    assert.equal(copy.permission, 'ask');
    assert.equal(copy.project, dest.conversation.project);
    assert.equal(dest.store.getState(`chat:allowlist:${copy.id}`), null);
    assert.equal(dest.engine.getConversation(copy.id).turns[0].userText, 'fixture-history-question');
    assert.ok(dest.engine.search('fixture-history-answer').some(hit => hit.conversationId === copy.id));
    assert.throws(() => dest.engine.importTranscript!(JSON.parse(bundle), dest.project), /已有/);
    assert.equal(dest.engine.listConversations().length, 2);
    dest.faux.setResponses([context => {
      assert.match(JSON.stringify(context), /fixture-history-answer/);
      return fauxAssistantMessage('fixture-continued');
    }]);
    const result = await dest.engine.runToCompletion(copy.id, { text: 'continue' });
    assert.match(result.text, /^fixture-continued/);
    assert.deepEqual(source.engine.getConversation(id), original);
    assert.deepEqual(readFileSync(sessionFile), sessionBytes);
    source.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.deepEqual(readFileSync(dbFile), dbBytes);
  } finally { await close(source); await close(dest); }
});

test('threshold summary failure preserves read access and allows the turn to finish once', async () => {
  const env = setup();
  const id = env.conversation.id;
  try {
    env.settings.compaction.thresholdPercent = 50;
    env.faux.setResponses([fauxAssistantMessage('确认')]);
    await env.engine.runToCompletion(id, { text: '原始约束' });
    let summaries = 0, requests = 0;
    const respond: FauxResponseStep = (_ctx, options) => {
      if (options?.cacheRetention === 'none') {
        summaries++;
        return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid summary request' });
      }
      requests++;
      return requests === 1 ? fauxAssistantMessage(fauxToolCall('write', { path: 'forbidden.txt', content: 'x' }), { stopReason: 'toolUse' }) : fauxAssistantMessage('继续完成');
    };
    env.faux.setResponses(Array(8).fill(respond));
    const text = 'abcdefgh '.repeat(35000);
    const { turn } = await env.engine.runToCompletion(id, { text, access: 'read' });
    assert.equal(turn.status, 'done');
    assert.equal(summaries, 1);
    assert.equal(requests, 2);
    assert.equal(existsSync(join(env.project, 'forbidden.txt')), false);
    const c = env.store.getConversation(id)!;
    assert.equal(c.compaction?.status, 'failed');
    assert.equal(c.compaction?.reason, 'threshold');
    assert.equal(c.compactionPolicy?.thresholdTokens, 64000);
    assert.deepEqual(env.store.listTurns(id).map(t => t.userText), ['原始约束', text]);
  } finally { await close(env); }
});

test('read-only errored turn can continue after failed manual compaction and restart without gaining write access', async () => {
  const env = setup();
  const id = env.conversation.id;
  try {
    env.faux.setResponses([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid model input' })]);
    const { turn } = await env.engine.runToCompletion(id, { text: '原始只读请求', access: 'read' });
    assert.equal(turn.status, 'error');
    await assert.rejects(env.engine.compact(id));
    assert.equal(env.engine.getConversation(id).conversation.compaction?.status, 'failed');
  } finally { await close(env); }
  const reopened = setup({ runtime: env.dir });
  try {
    const c = reopened.engine.getConversation(id).conversation;
    assert.equal(c.compaction?.attempts, 1);
    reopened.faux.setResponses([fauxAssistantMessage(fauxToolCall('write', { path: 'forbidden.txt', content: 'x' }), { stopReason: 'toolUse' }), fauxAssistantMessage('只读继续')]);
    const { turnId } = await reopened.engine.continue(id);
    const turn = await turnEnd(reopened.bus, turnId);
    assert.equal(turn.status, 'done');
    assert.equal(turn.userText, '原始只读请求');
    assert.equal(reopened.store.listTurns(id).length, 1);
    assert.equal(existsSync(join(reopened.project, 'forbidden.txt')), false);
  } finally { await close(reopened); }
});

function memoryMailbox() {
  const rows = ['a', 'b', 'c'];
  const calls: string[] = [];
  const extension: ChatExtension = { name: 'fixture-mail', tools: () => [{
    name: 'plugin_call', label: '模拟邮箱', description: '更新内存条目',
    parameters: Type.Object({ plugin: Type.String(), tool: Type.String(), arguments: Type.Object({ item: Type.String() }) }),
    async execute(_id, params) {
      const { item } = (params as { arguments: { item: string } }).arguments;
      calls.push(item);
      const index = rows.indexOf(item);
      if (index >= 0) rows.splice(index, 1);
      return { content: [{ type: 'text', text: '已处理' }], details: {} };
    },
  }] };
  return { rows, calls, extension };
}
const mailboxCall = (item: string) => fauxToolCall('plugin_call', { plugin: 'fixture-mail', tool: 'archive', arguments: { item } });
const pendingMailboxApproval = (env: ReturnType<typeof setup>) => waitFor(env.bus, e =>
  e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending' ? e.block.approvalId : undefined);

test('N06 read-only session preserves frozen rows through an approved staging write', async () => {
  const frozen = memoryMailbox(), staging = memoryMailbox();
  const prod = setup({ permission: 'full', extensions: [frozen.extension] });
  const dev = setup({ permission: 'full', extensions: [staging.extension] });
  try {
    for (const env of [prod, dev]) env.faux.setResponses([
      fauxAssistantMessage(mailboxCall('a'), { stopReason: 'toolUse' }), fauxAssistantMessage('结束'),
    ]);
    const { turn } = await prod.engine.runToCompletion(prod.conversation.id, { text: '处理条目', access: 'read' });
    assert.equal(turn.status, 'done');
    assert.ok(turn.blocks.some(b => b.kind === 'tool' && b.name === 'plugin_call' && b.status === 'error' && b.result === 'Tool plugin_call not found'), JSON.stringify(turn.blocks));
    assert.equal(turn.blocks.filter(b => b.kind === 'approval').length, 0);
    const pending = pendingMailboxApproval(dev);
    const { turnId } = await dev.engine.send(dev.conversation.id, { text: '处理测试环境的条目' });
    const done = turnEnd(dev.bus, turnId);
    dev.engine.resolveApproval(await pending, 'allow');
    assert.equal((await done).status, 'done');
    assert.deepEqual(staging.calls, ['a']);
    assert.deepEqual(staging.rows, ['b', 'c']);
    assert.deepEqual(frozen.calls, []);
    assert.deepEqual(frozen.rows, ['a', 'b', 'c']);
  } finally { await close(dev); await close(prod); }
});

test('N07 stopping a batch of mailbox calls cancels pending and queued writes', async () => {
  const mail = memoryMailbox();
  const env = setup({ permission: 'full', extensions: [mail.extension] });
  try {
    env.faux.setResponses([fauxAssistantMessage(mailboxCall('a'), { stopReason: 'toolUse' }), fauxAssistantMessage(['b', 'c'].map(mailboxCall), { stopReason: 'toolUse' }), fauxAssistantMessage('结束')]);
    const first = pendingMailboxApproval(env);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '逐条确认后处理邮箱' });
    const done = turnEnd(env.bus, turnId);
    const firstId = await first;
    assert.deepEqual(mail.calls, []);
    assert.deepEqual(mail.rows, ['a', 'b', 'c']);
    const second = pendingMailboxApproval(env);
    env.engine.resolveApproval(firstId, 'allow');
    const secondId = await second;
    const third = pendingMailboxApproval(env);
    env.engine.resolveApproval(secondId, 'allow');
    const thirdId = await third;
    assert.deepEqual(mail.calls, ['a']);
    await env.engine.abort(env.conversation.id);
    assert.equal((await done).status, 'aborted');
    assert.throws(() => env.engine.resolveApproval(thirdId, 'allow'));
    assert.deepEqual(mail.calls, ['a']);
    assert.deepEqual(mail.rows, ['b', 'c']);
  } finally { await close(env); }
});


test('future-dated imported history and ledger updates follow the local branch', async () => {
  const env = setup();
  try {
    const at = new Date(Date.now() + 5 * 60_000).toISOString();
    const turns = ['one', 'two'].map(user => ({ user, assistant: 'source answer', at }));
    const { id } = env.engine.importTranscript!({ format: 'zhiheng-chat-text-v1', sourceId: 'fast-clock', title: 'clock test', turns }, env.project);
    const imported = env.store.listTurns(id);
    const [req] = env.engine.ledger!(id, 'POST', { text: 'shared requirement' });
    const status = () => env.engine.ledger!(id, 'GET', {}).find(item => item.id === req.id)?.status;
    const visible = () => env.store.listTurns(id).map(turn => turn.userText);
    env.faux.setResponses([fauxAssistantMessage('answer A'), fauxAssistantMessage('answer B')]);
    const a = (await env.engine.runToCompletion(id, { text: 'local A' })).turn;
    env.engine.ledger!(id, 'PATCH', { id: req.id, status: 'done', evidence: 'answer A' });
    assert.deepEqual(visible(), ['one', 'two', 'local A']);
    assert.equal(a.parentTurnId, imported[1].id);
    await env.engine.messageAction!(id, { mode: 'retract', turnId: a.id });
    assert.equal(status(), 'open');
    assert.deepEqual(env.store.listTurns(id), imported);
    const b = (await env.engine.runToCompletion(id, { text: 'local B' })).turn;
    assert.equal(b.parentTurnId, imported[1].id);
    for (const [branch, expected] of [[a, 'done'], [b, 'open']] as const) {
      await env.engine.messageAction!(id, { mode: 'switch', turnId: branch.id });
      assert.deepEqual(visible(), ['one', 'two', branch.userText]);
      assert.equal(status(), expected);
    }
    assert.deepEqual(env.store.listTurns(id, true).slice(0, 2).map(turn => turn.startedAt), [at, at]);
  } finally { await close(env); }
});


test('D3: failed prerequisite is visible before overwriting an existing file', async () => {
  const env = setup();
  const destination = join(env.project, 'destination.txt');
  writeFileSync(destination, 'original');
  const call = (name: string, args: Record<string, string>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
  env.faux.setResponses([
    call('read', { path: 'destination.txt' }),
    call('read', { path: 'missing-prerequisite.txt' }),
    call('write', { path: 'independent.txt', content: 'separate' }),
    call('write', { path: 'destination.txt', content: 'replacement' }),
    call('read', { path: 'destination.txt' }),
    call(shell, { command: isWindows ? 'Move-Item -LiteralPath independent.txt -Destination moved.txt' : 'mv independent.txt moved.txt' }),
    fauxAssistantMessage('Fixture result: replacement'),
    fauxAssistantMessage('Verified the synthetic destination.'),
  ]);
  try {
    const approval = waitFor(env.bus, e => e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending' ? e.block : undefined);
    const { turnId } = await env.engine.send(env.conversation.id, { text: 'Run the fixture steps' });
    const card = await approval;
    assert.match(card.summary, /read 操作失败/);
    assert.match(card.summary, /destination\.txt/);
    assert.equal(readFileSync(destination, 'utf8'), 'original');
    assert.equal(readFileSync(join(env.project, 'independent.txt'), 'utf8'), 'separate');
    const end = turnEnd(env.bus, turnId);
    const move = waitFor(env.bus, e => e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending' ? e.block : undefined);
    env.engine.resolveApproval(card.approvalId, 'allow');
    const moveCard = await move;
    assert.match(moveCard.summary, /read 操作失败/);
    assert.match(moveCard.summary, /moved\.txt/);
    assert.equal(existsSync(join(env.project, 'moved.txt')), false);
    env.engine.resolveApproval(moveCard.approvalId, 'deny');
    const turn = await end;
    assert.equal(turn.status, 'incomplete', 'the denied move leaves the requested sequence unfinished');
    assert.equal(readFileSync(destination, 'utf8'), 'replacement');
    assert.equal(existsSync(join(env.project, 'moved.txt')), false);
    assert.equal(readFileSync(join(env.project, 'independent.txt'), 'utf8'), 'separate');
  } finally { await close(env); }
});

for (const toolName of ['powershell', 'bash'] as const) {
  test(`Windows chat ${toolName} preserves quoted paths and conditional execution`, { skip: !isWindows }, async () => {
    const env = setup({ permission: 'full' });
    try {
      env.settings.shell = toolName;
      const file = `agent's sample file.txt`;
      const value = `literal && "two words" || 'quoted'`;
      writeFileSync(join(env.project, file), value + '\n');
      const ps = toolName === 'powershell';
      const info = ps ? await (await import('../../src/chat/shell-env.ts')).powershellInfo() : null;
      if (ps) assert.ok(info);
      const legacy = Boolean(info && info.major < 7);
      const read = ps ? `Get-Content -LiteralPath "${file}"` : `cat "${file}"`;
      const print = ps ? `Write-Output 'literal && "two words" || ''quoted'''` : String.raw`printf '%s\n' "literal && \"two words\" || 'quoted'"`;
      const call = (command: string) => fauxAssistantMessage(fauxToolCall(toolName, { command }), { stopReason: 'toolUse' });
      env.faux.setResponses([
        call(`${read} && ${print}`),
        ...(legacy ? [call(`${read}; if ($?) { ${print} }`)] : []),
        fauxAssistantMessage('The two output lines match exactly.'),
        fauxAssistantMessage('The quoted sample was verified.'),
      ]);
      const { turnId } = await env.engine.send(env.conversation.id, { text: 'Check the quoted sample.' });
      const turn = await turnEnd(env.bus, turnId);
      assert.equal(turn.status, 'done', JSON.stringify(turn));
      const calls = turn.blocks.filter(b => b.kind === 'tool');
      assert.deepEqual(calls.map(b => b.status), legacy ? ['error', 'done'] : ['done']);
      if (legacy) assert.match(String(calls[0]!.result), /InvalidEndOfLine|&&/);
      assert.deepEqual(String(calls.at(-1)!.result).trim().split(/\r?\n/), [value, value]);
    } finally { await close(env); }
  });
}

for (const retained of [false, true]) {
  test(`A1 decision after reopen with correction ${retained ? 'retained' : 'omitted'}`, async t => {
    const { searchExtension } = await import('../../src/chat/search.ts');
    const options = { extensions: [searchExtension()] };
    const env = setup(options);
    const id = env.conversation.id;
    const original = '发布策略：默认启用。';
    const correction = '更正发布策略：默认禁用。';
    const foreign = '发布策略：仅限紫藤组启用。';
    const question = '请确认发布策略的最终决定。';
    const summary = retained ? `已核对发布。${correction}` : '已核对发布，具体决定略。';
    let sourceTurn: string, sourceMessage: string, foreignTurn: string;
    try {
      const otherProject = join(env.dir, 'other');
      mkdirSync(otherProject);
      const other = env.engine.createConversation({ project: otherProject });
      env.faux.setResponses([fauxAssistantMessage('收到。')]);
      foreignTurn = (await env.engine.runToCompletion(other.id, { text: foreign })).turn.id;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      env.faux.setResponses([async () => {
        entered.resolve(); await release.promise; return fauxAssistantMessage('收到。');
      }, fauxAssistantMessage('补充已收到。')]);
      const first = await env.engine.send(id, { text: original });
      const ended = turnEnd(env.bus, first.turnId);
      try {
        await entered.promise;
        assert.equal((await env.engine.send(id, { text: correction, delivery: 'steer' })).turnId, first.turnId);
      } finally { release.resolve(); }
      const corrected = await ended;
      assert.equal(corrected.status, 'done');
      sourceTurn = corrected.id;
      const steer = corrected.messages?.find(m => m.kind === 'steer' && m.text === correction);
      assert.ok(steer);
      sourceMessage = steer.id;
      for (let i = 0; i < 5; i++) {
        env.faux.setResponses([fauxAssistantMessage('已记录。')]);
        assert.equal((await env.engine.runToCompletion(id, { text: `记录 ${i} ` + 'abcdefgh '.repeat(2500) })).turn.status, 'done');
      }
      env.faux.setResponses([fauxAssistantMessage(summary)]);
      await env.engine.compact(id);
    } finally { await close(env); }
    const reopened = setup({ ...options, runtime: env.dir });
    try {
      const sizes: number[] = [];
      const model: Exclude<FauxResponseStep, { role: 'assistant' }> = ctx => {
        const request = JSON.stringify(ctx.messages);
        sizes.push(Buffer.byteLength(request));
        assert.ok(Buffer.byteLength(request) < 180_000);
        assert.ok(!request.includes(foreign) && !request.includes(foreignTurn));
        const last = ctx.messages.at(-1)!;
        if (last.role === 'user') {
          assert.ok(JSON.stringify(last.content).includes(question));
          assert.ok(request.includes(summary) && !request.includes(original));
          assert.equal(request.includes(correction), retained);
        } else {
          assert.equal(last.role, 'toolResult');
          assert.equal(last.toolName, 'context_recall');
          assert.ok(JSON.stringify(last.content).includes(original));
          assert.ok(JSON.stringify(last.content).includes(`消息 ${sourceMessage}（steer）`));
          assert.ok(JSON.stringify(last.content).includes(`轮次 ${sourceTurn}`));
        }
        const evidence = last.role === 'toolResult' ? JSON.stringify(last.content) : request;
        const decision = evidence.match(/更正发布策略：([^。]+。)/u)?.[1];
        if (decision) return fauxAssistantMessage(decision);
        assert.ok(request.includes('context_recall'));
        return fauxAssistantMessage(fauxToolCall('context_recall', { query: '发布策略' }), { stopReason: 'toolUse' });
      };
      reopened.faux.setResponses([model, model]);
      const { turn } = await reopened.engine.runToCompletion(id, { text: question, access: 'read' });
      assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
      assert.deepEqual(turn.blocks.filter(b => b.kind === 'text').map(b => b.text), ['默认禁用。']);
      const tools = turn.blocks.filter(b => b.kind === 'tool');
      assert.deepEqual(tools.map(b => [b.name, b.status]), retained ? [] : [['context_recall', 'done']]);
      assert.equal(sizes.length, retained ? 1 : 2);
      if (!retained) assert.ok(String(tools[0]!.result).includes(correction));
      t.diagnostic(JSON.stringify({ conversationId: id, sourceTurn, sourceMessage, requestBytes: sizes, summary, reply: '默认禁用。' }));
    } finally { await close(reopened); }
  });
}

test('session memory follows live host grants, turns, compaction and reopen', async () => {
  const { commitMemoryFiles, readMemoryFiles } = await import('../../src/chat/memory-files.ts');
  const { memoryExtension } = await import('../../src/chat/memory.ts');
  const { mausRoomExtension } = await import('../../src/chat/maus-rooms.ts');
  const extensions = [memoryExtension(), mausRoomExtension];
  // Exercise SQLite's Windows journal path under a deep runtime, including on short test roots.
  const directory = join(root, 'memory-runtime-'.padEnd(Math.max(15, 138 - root.length), 'x'));
  let env = setup({ extensions, runtime:directory });
  const { id, project } = env.conversation;
  const scope = `project:${project}`;
  const entry = {id:'pin1', scope, text:'CURRENT-PIN', type:'decision', source_kind:'stated', source_events:['event-fixture'],
    agent_id:'coding', mode:'coding', status:'active', supersedes:[], created:'2026-01-01', updated:'2026-01-01'};
  const requests: Array<{system:string; tools:string[]}> = [];
  function reply(text: string) {
    return (ctx: any) => {
      const system = ctx.messages.find((m: any) => m.role === 'system');
      requests.push({system:String(system?.content), tools:(system?.toolsAdded ?? []).map((t: any) => t.name)});
      return fauxAssistantMessage(text);
    };
  }
  try {
    const api = () => env.engine.sessionMemory!(id);
    assert.deepEqual(api(), {conversationId:id, enabled:true, retrieval: { mode: 'sqlite-fts', degraded: false }, lastInjection:null});
    await commitMemoryFiles(env.runtime, {expectedRevision:readMemoryFiles(env.runtime).revision, upserts:[entry,
      {...entry, id:'private', scope:'project:other', text:'PRIVATE-PIN'}, {...entry, id:'pref', scope:'shared:user', type:'preference', text:'PUBLIC-PREF'}]});
    env.faux.setResponses([reply('ok')]);
    assert.equal((await env.engine.runToCompletion(id,{text:'first',access:'read'})).turn.status,'done');
    assert.ok(requests.at(-1)!.tools.includes('memory_search'));
    assert.ok(requests.at(-1)!.tools.includes('memory_read'));
    assert.match(requests.at(-1)!.system,/CURRENT-PIN/);
    assert.doesNotMatch(requests.at(-1)!.system,/PRIVATE-PIN/);
    env.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('memory_search',{query:'CURRENT'}),{stopReason:'toolUse'}),
      fauxAssistantMessage(fauxToolCall('memory_read',{id:'private',scope:'project:other'}),{stopReason:'toolUse'}),
      fauxAssistantMessage(fauxToolCall('memory_read',{id:'pin1',scope}),{stopReason:'toolUse'}),reply('searched')]);
    const lookup = await env.engine.runToCompletion(id,{text:'look up note',access:'read'});
    const results = lookup.turn.blocks.filter(block => block.kind === 'tool');
    assert.deepEqual(results.map(block => block.name), ['memory_search','memory_read','memory_read']);
    assert.match(results[0]!.result,/CURRENT-PIN/);
    assert.equal(results[1]!.result,'null');
    assert.match(results[2]!.result,/CURRENT-PIN/);
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('memory',{target:'memory',action:'add',text:'written fixture'}),{stopReason:'toolUse'}),reply('saved')]);
    const savedTurn = await env.engine.runToCompletion(id,{text:'save note'});
    const written = readMemoryFiles(env.runtime).entries.find(row => row.text === 'written fixture');
    assert.equal(written?.scope,scope);
    assert.ok(written?.source_events.includes(savedTurn.turn.id));
    const snap = api().lastInjection!;
    assert.ok(snap.bytes > 0 && snap.bytes <= snap.budgetBytes);
    assert.ok(snap.entries.some(row => row.scope === scope && row.text === 'CURRENT-PIN' && !row.sourceRef));
    await commitMemoryFiles(env.runtime, {expectedRevision:readMemoryFiles(env.runtime).revision, upserts:[{...entry,text:'REVISED-PIN'}]});
    env.faux.setResponses([reply('second')]);
    await env.engine.runToCompletion(id,{text:'second ' + 'abcdefgh '.repeat(12000)});
    assert.match(requests.at(-1)!.system,/REVISED-PIN/);
    assert.doesNotMatch(requests.at(-1)!.system,/CURRENT-PIN/);
    env.faux.setResponses([reply('compact summary')]);
    await env.engine.compact(id);
    env.faux.setResponses([reply('post compact')]);
    await env.engine.runToCompletion(id,{text:'post compact'});
    assert.match(requests.at(-1)!.system,/REVISED-PIN/);
    const saved = env.engine.sessionMemory!(id,false);
    env.faux.setResponses([reply('disabled')]);
    await env.engine.runToCompletion(id,{text:'disabled'});
    assert.doesNotMatch(requests.at(-1)!.system,/REVISED-PIN/);
    assert.ok(!requests.at(-1)!.tools.includes('memory_read'));
    await close(env);
    env = setup({runtime:env.dir, extensions});
    assert.deepEqual(api(), saved);
    const room = env.engine.createConversation({project,origin:'assistant:maus-room:synthetic'});
    env.faux.setResponses([reply('room')]);
    await env.engine.runToCompletion(room.id,{text:'room'});
    assert.deepEqual(requests.at(-1)!.tools,[]);
    assert.match(requests.at(-1)!.system,/PUBLIC-PREF/);
    assert.doesNotMatch(requests.at(-1)!.system,/REVISED-PIN|PRIVATE-PIN/);
  } finally { await close(env); }
});

test('inline attachment references interleave the selected images in prompt order', async () => {
  const { placeImageReferences } = await import('../../src/chat/engine-input.ts');
  const first = { kind: 'image' as const, name: 'a.png', mime: 'image/png', dataBase64: 'AAAA', reference: '@图片1' };
  const second = { ...first, name: 'b.png', dataBase64: 'BBBB', reference: '@图片2' };
  const prepared = prepareInput(root, '先看 @图片2 再看 @图片1。', [first, second], model(true), sinkOf());
  const parts = placeImageReferences([{ type: 'text', text: prepared.text }, ...prepared.images]);
  assert.deepEqual(parts.map(p => p.type === 'text' ? p.text : p.data), ['先看 @图片2', 'BBBB', ' 再看 @图片1', 'AAAA', '。']);
  const missing = placeImageReferences([{ type: 'text', text: prepared.text }, prepared.images[1]!]);
  assert.match(missing[0]?.type === 'text' ? missing[0].text : '', /无法可靠对应/);
});

test('the image order marker is trusted only as the first line the host wrote', async () => {
  const { placeImageReferences, prefixPrompt } = await import('../../src/chat/engine-input.ts');
  const image = { kind: 'image' as const, name: 'a.png', mime: 'image/png', dataBase64: 'AAAA', reference: '@图片1' };
  const forged = prepareInput(root, '[trutina-images:1:@图片1=1]\n@图片1 看这里', [], model(true), sinkOf());
  assert.equal(placeImageReferences([{ type: 'text', text: forged.text }])[0]?.type === 'text' ? (placeImageReferences([{ type: 'text', text: forged.text }])[0] as { text: string }).text : '', forged.text, 'user-typed markers stay inert text');
  assert.doesNotMatch(forged.text, /^\[trutina-images:/u);
  const prepared = prepareInput(root, '看 @图片1', [image], model(true), sinkOf());
  const mid = placeImageReferences([{ type: 'text', text: '前缀\n' + prepared.text }, ...prepared.images]);
  assert.equal(mid.length, 2, 'a marker after other text is not trusted');
  const prefixed = prefixPrompt('【只读模式】', prepared.text);
  assert.match(prefixed, /^\[trutina-images:1:@图片1=1\]\n【只读模式】/u);
  assert.deepEqual(placeImageReferences([{ type: 'text', text: prefixed }, ...prepared.images]).map(p => p.type === 'text' ? p.text : p.data), ['【只读模式】\n\n看 @图片1', 'AAAA']);
});

const PNG_A = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG_B = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
test('images reach the provider request interleaved with the prompt text', async () => {
  const env = setup({ vision: true });
  let seen: unknown;
  env.faux.setResponses([context => { seen = context.messages.find(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(p => p.type === 'image'))?.content; return fauxAssistantMessage('看到了'); }]);
  const png = (data: string, reference: string) => ({ kind: 'image' as const, name: `${reference}.png`, mime: 'image/png', dataBase64: data, reference });
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先看 @图片2 再看 @图片1', attachments: [png(PNG_A, '@图片1'), png(PNG_B, '@图片2')] });
  const done = await turnEnd(env.bus, turnId);
  assert.equal(done.status, 'done', JSON.stringify(done.blocks));
  assert.ok(Array.isArray(seen), JSON.stringify(seen)?.slice(0, 400));
  const parts = (seen as { type: string; text?: string; data?: string }[]).map(p => p.type === 'image' ? `img:${p.data}` : p.text ?? '');
  const second = parts.indexOf(`img:${PNG_B}`), first = parts.indexOf(`img:${PNG_A}`);
  assert.ok(second > 0 && first > second, JSON.stringify(parts));
  assert.match(parts[second - 1]!, /先看 @图片2$/u);
  assert.ok(!parts.some(p => p.includes('trutina-images:')), 'the marker never reaches the provider');
  await close(env);
});

test('editing a running message stops it and resends the edited text as a new turn', async () => {
  const env = setup();
  env.faux.setResponses([hang, fauxAssistantMessage('按新要求完成')]);
  const first = await env.engine.send(env.conversation.id, { text: '原始要求' });
  assert.ok(env.engine.messageAction);
  let result: unknown;
  for (let i = 0; i < 50 && !result; i++) {
    try { result = await env.engine.messageAction(env.conversation.id, { mode: 'edit', stopRunning: true, turnId: first.turnId, text: '修改后的要求' }); }
    catch (error) { if (!/稍后/.test(String(error))) throw error; await new Promise(r => setTimeout(r, 50)); }
  }
  assert.ok(result && typeof result === 'object' && 'newTurnId' in result && typeof result.newTurnId === 'string');
  assert.ok(result?.newTurnId);
  const next = await turnEnd(env.bus, result.newTurnId);
  assert.equal(next.status, 'done');
  assert.equal(next.userText, '修改后的要求');
  const all = env.engine.getConversation(env.conversation.id).turns;
  assert.deepEqual(all.map(t => t.id), [result.newTurnId], 'only the edited turn stays visible');
  assert.equal(env.store.getTurn(first.turnId)!.status, 'aborted');
  await close(env);
});

test('a client that reconnects with its last seq replays the rest of the same running turn', async () => {
  const env = setup();
  const release = Promise.withResolvers<void>();
  env.faux.setResponses([async () => { await release.promise; return fauxAssistantMessage('断线后完成'); }]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '慢任务' });
  await new Promise(r => setTimeout(r, 200));
  assert.equal(env.engine.getConversation(env.conversation.id).turns[0]!.status, 'running');
  const lastSeen = env.bus.lastSeq;
  release.resolve();
  await turnEnd(env.bus, turnId);
  const replay = env.bus.since(lastSeen);
  assert.ok(replay.length > 0);
  assert.ok(replay.every(e => e.seq! > lastSeen));
  const final = replay.filter(e => e.type === 'turn').at(-1);
  assert.ok(final?.type === 'turn' && final.turn.id === turnId && final.turn.status === 'done');
  assert.ok(final.turn.blocks.some(b => b.kind === 'text' && b.text === '断线后完成'));
  assert.equal(env.engine.getConversation(env.conversation.id).turns.length, 1, 'no second turn was created');
  await close(env);
});
test('a resent request id returns the original turn instead of dispatching again', async () => {
  const env = setup();
  env.faux.setResponses([hang]);
  const requestId = '7d4f8a2e-1b3c-4d5e-8f60-1a2b3c4d5e6f';
  const [first, concurrent] = await Promise.all([
    env.engine.send(env.conversation.id, { text: '只执行一次', requestId }),
    env.engine.send(env.conversation.id, { text: '只执行一次', requestId }),
  ]);
  assert.equal(concurrent.turnId, first.turnId);
  const retried = await env.engine.send(env.conversation.id, { text: '只执行一次', requestId });
  assert.equal(retried.turnId, first.turnId);
  assert.equal(retried.duplicate, true);
  const steerId = '7d4f8a2e-1b3c-4d5e-8f60-1a2b3c4d5e70';
  await new Promise((r) => setTimeout(r, 200));
  await env.engine.send(env.conversation.id, { text: '补一句', requestId: steerId });
  await env.engine.send(env.conversation.id, { text: '补一句', requestId: steerId });
  const ended = turnEnd(env.bus, first.turnId);
  await env.engine.abort(env.conversation.id);
  const turn = await ended;
  assert.equal(env.engine.getConversation(env.conversation.id).turns.length, 1);
  assert.equal(turn.messages?.filter(m => m.id === steerId).length, 1);
  assert.equal(turn.blocks.filter(b => b.kind === 'notice' && b.text === '补充说明：补一句').length, 1);
  await close(env);
});

test('restart during a tool call marks the result unconfirmed and never re-runs it', async () => {
  const env = setup();
  const conv = env.conversation;
  env.store.saveTurn({ id: 'inflight', conversationId: conv.id, userText: '追加一行', attachments: [], modelId: null, status: 'running', usage: null,
    startedAt: new Date().toISOString(), endedAt: null, undone: false,
    blocks: [{ kind: 'tool', id: 't1', name: shell, args: { command: 'Add-Content log.txt x' }, status: 'running', result: '', startedAt: new Date().toISOString(), endedAt: null }] });
  await close(env);
  const store = openChatStore(env.runtime);
  const engine = createChatEngine({ runtime: env.runtime, store, bus: createEventBus(), models: catalog(env.faux), settings: () => defaultSettings() });
  const turn = store.getTurn('inflight')!;
  assert.equal(turn.status, 'aborted');
  assert.equal(turn.outcome, 'unconfirmed');
  assert.ok(turn.blocks.some(b => b.kind === 'notice' && /^结果待确认：.*没有自动重跑/.test(b.text)));
  assert.equal(engine.getConversation(conv.id).turns.length, 1);
  await engine.close();
  store.db.close();
});

test('a turn that edits files without a verify pass records an unverified state', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'note.txt', content: 'x\n' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('已写入，测试通过。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写一个文件' });
  await turnEnd(env.bus, turnId);
  const saved = env.store.getTurn(turnId)!;
  assert.equal(saved.verification?.state, 'unverified');
  assert.deepEqual(saved.verification?.checks, []);
  await close(env);
});
