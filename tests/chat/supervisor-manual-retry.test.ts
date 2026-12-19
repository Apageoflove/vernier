import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { wrapToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js';
import { defaultSettings, createEventBus, openChatStore } from '../../src/chat/store.ts';
import { defaultSupervisorPolicy, readSupervisorPolicy, replaceSupervisorPolicy } from '../../src/chat/supervisor-config.ts';
import { createSupervisor } from '../../src/chat/supervisor.ts';
import type { ChatEngine, ConversationContext, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import { createWorktrees } from '../../src/chat/worktrees.ts';
import { findGit, gitDirectoryArgs } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';

const modelIds = ['fixture/t1', 'fixture/t2', 'fixture/t3'];
const failure = 'Original evidence failure.';
const turnId = 'original-turn';

async function fixture(t: TestContext, mode: 'locked' | 'auto', role: 'explorer' | 'writer' = 'explorer') {
  const scratch = mkdtempSync(join(tmpRoot, 'manual-retry-'));
  const project = join(scratch, 'project');
  const runtime = join(scratch, 'runtime');
  mkdirSync(project);
  const git = findGit();
  assert.ok(git);
  let previous: string | undefined;
  const runGit = (...args: string[]) => execFileSync(git, [...gitDirectoryArgs(project), ...args], { cwd: project, encoding: 'utf8' }).trim();
  const changeHead = () => {
    const from = previous ? `from ${previous}\n` : '';
    execFileSync(git, [...gitDirectoryArgs(project), 'fast-import', '--quiet'], {
      cwd: project, input: `commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1000000000 +0000\ndata 7\nchanged\n${from}done\n`,
    });
    const current = runGit('rev-parse', 'HEAD');
    assert.notEqual(current, previous);
    previous = current;
  };
  execFileSync(git, ['init', '-q', '-b', 'main'], { cwd: project });
  changeHead();
  const store = openChatStore(runtime);
  const bus = createEventBus();
  const now = new Date().toISOString();
  for (const id of ['owner', 'other', 'worker']) store.saveConversation({ id, project, title: id, modelId: null, mode: 'chat',
    permission: 'ask', thinking: 'medium', pinned: false, archived: false, origin: id === 'worker' ? 'cron' : 'user',
    createdAt: now, updatedAt: now, lastStatus: 'idle', unread: false });
  const turn: Turn = { id: turnId, conversationId: 'owner', userText: 'Inspect', attachments: [], modelId: null, status: 'running',
    access: 'edit', blocks: [], usage: null, startedAt: now, endedAt: null, undone: false };
  store.saveTurn(turn);
  const patchTurn = (patch: Partial<Turn>) => store.saveTurn({ ...store.getTurn(turnId)!, ...patch });
  const upsertBlock = (block: TurnBlock) => patchTurn({ blocks: [...store.getTurn(turnId)!.blocks.filter(item => item.id !== block.id), block] });
  const entries = modelIds.map((id): ModelInfo => ({ id, source: 'custom', label: id, providerId: 'fixture', api: 'openai-completions',
    toolCall: true, reasoning: false, vision: false, contextWindow: 4096, maxOutputTokens: 1000,
    pricing: { prompt: 0.000001, completion: 0.000001 } }));
  const models = { get: id => entries.find(model => model.id === id) ?? null } as ModelCatalog;
  const workspaceEngine: Pick<ChatEngine, 'createConversation' | 'listConversations'> = {
    createConversation(input) {
      const conversation = { ...store.getConversation('owner')!, id: randomUUID(), project: input.project, title: input.title ?? 'Writer checkout' };
      store.saveConversation(conversation);
      return conversation;
    },
    listConversations: () => store.listConversations(),
  };
  const worktrees = createWorktrees(store.db, workspaceEngine, runtime, () => []);
  let writerPath: string | undefined;
  const calls: { model: string | null; prompt: string; tools: string[] }[] = [];
  const ctx: ConversationContext = { conversation: store.getConversation('owner')!, store, runtime, settings: defaultSettings(), bus, models,
    turnId: () => turnId, access: () => 'edit', upsertBlock, updateChildBlock: (_, block) => upsertBlock(block),
    async spawnChild(options) {
      calls.push({ model: options.modelId, prompt: options.prompt, tools: options.tools });
      assert.equal(options.execution?.ownerTurnId, turnId);
      assert.equal(options.execution?.tokenLimit, 100);
      if (role === 'writer') {
        assert.ok(options.cwd);
        assert.equal(options.writeGuard?.('partial.txt'), null);
        assert.ok(options.writeGuard?.('outside.txt'));
        writerPath = join(options.cwd, 'partial.txt');
        writeFileSync(writerPath, 'partial writer result');
      }
      for (const round of [0, 1] as const) assert.match(options.execution?.checkStop?.({ text: failure, blocks: [], round }) ?? '', /SubagentStop/);
      return { modelId: options.modelId!, status: 'failed', text: failure, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, costUSD: 0.00025,
        contextTokens: null, contextWindow: null }, blocks: [] };
    },
  };
  const supervisor = createSupervisor({ store, bus, runtime, retryContext: () => ctx,
    workspace: input => role === 'writer' ? worktrees.createManagedChild(input) : assert.fail('read-only retry must never open a writer workspace') });
  t.after(async () => {
    await supervisor.close();
    store.db.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const policy = { ...defaultSupervisorPolicy(), mode, modelAllowlist: modelIds,
    tierModels: { T1: modelIds[0]!, T2: modelIds[1]!, T3: modelIds[2]! } };
  const updatePolicy = (patch: Partial<typeof policy>) => replaceSupervisorPolicy(store, readSupervisorPolicy(store).revision!, { ...policy, ...patch });
  updatePolicy({});
  supervisor.mode('owner', true);
  if (role === 'writer') supervisor.writerGrant('owner', { expectedRevision: 0, paths: ['partial.txt'] });
  const tools = supervisor.extension.tools!(ctx);
  const runList = () => supervisor.list('owner').runs;
  // Direct calls have no pi session context. Both tools capture the conversation above.
  const spawn = async (requestId: string) => (await wrapToolDefinition(tools.find(tool => tool.name === 'spawn_bot')!).execute('spawn', {
    requestId, tier: role === 'writer' ? 'default' : 'T1', role, task: 'Inspect.', acceptance: 'Report evidence.', tokenLimit: 100,
    ...(role === 'writer' ? { allowedPaths: ['partial.txt'] } : {}),
  })).details as { runId: string };
  const wait = async (runId: string) => wrapToolDefinition(tools.find(tool => tool.name === 'await')!).execute('wait', { runId, timeoutMs: role === 'writer' ? 20_000 : 1000 });
  const { runId } = await spawn('original');
  await wait(runId);
  patchTurn({ status: 'done', endedAt: now });
  const request = { runId, tier: role === 'writer' ? 'T3' as const : 'T2' as const };
  return { supervisor, store, calls, request, entries, runList, spawn, wait, patchTurn, changeHead, updatePolicy, writerPath, project };
}

test('Locked waits for an owner action, then admits one bounded retry across concurrent requests', async t => {
  const { supervisor, store, calls, request, runList, wait, spawn } = await fixture(t, 'locked');
  assert.deepEqual(calls.map(call => call.model), [modelIds[0]]);
  assert.ok(store.getTurn(turnId)?.blocks.some(block => block.id === `supervisor-route:${request.runId}`));
  const original = runList()[0];
  assert.equal(original?.settlement?.result, failure);
  assert.equal(original?.settlement?.actualCostMicros, 250);
  await assert.rejects(supervisor.retry('other', request), { status: 404 });
  await assert.rejects(supervisor.retry('worker', request), { status: 404 });
  await assert.rejects(supervisor.retry('owner', { ...request, tier: 'T3' }), /当前策略/);
  await assert.rejects(spawn(`retry:${request.runId}`), /派发参数/);
  assert.equal(calls.length, 1);
  const [first, second] = await Promise.all([supervisor.retry('owner', request), supervisor.retry('owner', request)]);
  assert.equal(first.runId, second.runId);
  assert.equal(first.sourceRunId, request.runId);
  assert.equal(Number(first.replayed) + Number(second.replayed), 1);
  await wait(first.runId);
  assert.deepEqual(calls.map(call => call.model), modelIds.slice(0, 2));
  assert.deepEqual(calls[1]!.tools, ['read', 'grep', 'find', 'ls']);
  assert.deepEqual(JSON.parse(calls[1]!.prompt).previousRun, { runId: request.runId, result: failure,
    resultDigest: createHash('sha256').update(JSON.stringify(failure)).digest('hex') });
  assert.deepEqual(runList()[0], original);
  assert.equal(runList()[1]?.requestId, `retry:${request.runId}`);
  assert.equal(runList()[1]?.settlement?.outcome, 'failed');
  assert.ok(store.getTurn(turnId)?.blocks.some(block => block.kind === 'subagent' && block.id === `supervisor:${first.runId}` && block.status === 'failed'));
  await assert.rejects(supervisor.retry('owner', { runId: first.runId, tier: 'T3' }), /原始只读探索运行/);
  assert.equal((await supervisor.retry('owner', request)).status, 'settled');
  assert.equal(calls.length, 2);
});

test('Manual retry replays the exact Auto allocation without invoking T2 again', async t => {
  const { supervisor, calls, request, runList, wait } = await fixture(t, 'auto');
  const auto = runList().find(run => run.requestId === `retry:${request.runId}`);
  assert.ok(auto);
  await wait(auto.runId);
  const replay = await supervisor.retry('owner', request);
  assert.equal(replay.runId, auto.runId);
  assert.equal(replay.replayed, true);
  assert.deepEqual(calls.map(call => call.model), modelIds.slice(0, 2));
});

test('Manual retry checks current turn, token and monetary budgets, model availability and Git baseline', async t => {
  const { supervisor, calls, request, entries, runList, patchTurn, updatePolicy, changeHead } = await fixture(t, 'locked');
  const retry = () => supervisor.retry('owner', request);
  patchTurn({ access: 'read' });
  await assert.rejects(retry(), { status: 404 });
  patchTurn({ access: 'edit', undone: true });
  await assert.rejects(retry(), { status: 404 });
  patchTurn({ undone: false, status: 'running' });
  await assert.rejects(retry(), /父轮次/);
  patchTurn({ status: 'done' });
  updatePolicy({ sessionTokenLimit: 99 });
  await assert.rejects(retry(), /token budget/);
  updatePolicy({ costCeilingUSD: 0 });
  await assert.rejects(retry(), /预算/);
  updatePolicy({});
  entries[1]!.toolCall = false;
  await assert.rejects(retry(), /模型/);
  entries[1]!.toolCall = true;
  changeHead();
  await assert.rejects(retry(), /HEAD/);
  assert.equal(runList().length, 1);
  assert.equal(calls.length, 1);
});

test('Auto preserves a failed writer checkout without allocating or admitting a replay', async t => {
  const { supervisor, calls, request, project, writerPath } = await fixture(t, 'auto', 'writer');
  assert.ok(writerPath, JSON.stringify(supervisor.list('owner').runs));
  assert.equal(readFileSync(writerPath, 'utf8'), 'partial writer result');
  assert.equal(existsSync(join(project, 'partial.txt')), false);
  const listing = supervisor.list('owner');
  assert.equal(listing.runs.length, 1);
  assert.equal(listing.runs[0]?.tier, 'T2');
  assert.equal(listing.runs[0]?.settlement?.outcome, 'failed');
  assert.deepEqual(listing.preservedWriters, [request.runId]);
  assert.deepEqual(listing.retryActions, {});
  await assert.rejects(supervisor.retry('owner', request), /原始只读探索运行/);
  assert.deepEqual(calls.map(call => call.model), [modelIds[1]]);
  assert.equal(readFileSync(writerPath, 'utf8'), 'partial writer result');
});
