import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall, type FauxResponseFactory, type JsonObject } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { commitMemoryFiles, readActiveMemoryEntry, readMemoryFiles } from '../../src/chat/memory-files.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { defaultSupervisorPolicy, readSupervisorPolicy, replaceSupervisorPolicy } from '../../src/chat/supervisor-config.ts';
import { createSupervisor } from '../../src/chat/supervisor.ts';
import type { ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import { createWorktrees } from '../../src/chat/worktrees.ts';
import { findGit, samePath } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';

const providerId = 's13-faux';
const verifierProviderId = 's13-verifier';
const providerFor = (name: string) => name === 'verifier' ? verifierProviderId : providerId;
const modelId = (name: string) => `${providerFor(name)}/${name}`;
const call = (name: string, args: JsonObject) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });
const report = (summary: string, ...evidence: string[]) => call('report', { summary, evidence });
const edit = (path: string, oldText: string, newText: string) => call('edit', { path, edits: [{ oldText, newText }] });

function supervisorFixture(t: TestContext) {
  const gitBin = findGit();
  assert.ok(gitBin, 'The supervisor fixture requires Git');
  const dir = mkdtempSync(join(tmpRoot, 'harness-supervisor-s13-'));
  const project = join(dir, 'repo with spaces');
  const data = join(dir, 'data');
  const runtime = join(data, 'runtime');
  mkdirSync(project);
  mkdirSync(runtime, { recursive: true });
  const slot = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const env = { HARNESS_DATA_ROOT: data, GIT_CONFIG_COUNT: String(slot + 1),
    [`GIT_CONFIG_KEY_${slot}`]: 'safe.directory', [`GIT_CONFIG_VALUE_${slot}`]: `${dir.replaceAll('\\', '/')}/*` };
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, maxRetries: 10, retryDelay: 100 });
  });

  const git = (cwd: string, ...args: string[]) => execFileSync(gitBin, args, { cwd, encoding: 'utf8' }).trim();
  git(project, 'init', '-q', '-b', 'fixture-start');
  git(project, 'config', '--local', 'core.autocrlf', 'false');
  const identity = spawnSync(gitBin, ['var', 'GIT_COMMITTER_IDENT'], { cwd: project, encoding: 'utf8' });
  if (identity.error) throw identity.error;
  const committer = identity.status === 0 ? identity.stdout.trim() : 'Fixture <fixture@example.invalid> 1000000000 +0000';
  const files = [['coding.txt', 'coding-before\n'], ['owned.txt', 'writer-before\n'], ['outside.txt', 'protected-before\n']];
  const seed = files.map(([path, content]) => `M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\n`).join('');
  execFileSync(gitBin, ['fast-import', '--quiet'], {
    cwd: project, input: `commit refs/heads/main\ncommitter ${committer}\ndata 4\nbase\n${seed}done\n`,
  });
  git(project, 'checkout', '-q', 'main');
  const head = git(project, 'rev-parse', 'HEAD');

  const names = ['root', 'explorer', 'writer', 'verifier'];
  const faux = fauxProvider({ provider: providerId, api: providerId, models: names.slice(0, 3).map(id => ({ id, input: ['text'] })) });
  const verifierFaux = fauxProvider({ provider: verifierProviderId, api: verifierProviderId,
    models: [{ id: 'verifier', input: ['text'] }] });
  const entries = names.map((name): ModelInfo => ({
    id: modelId(name), label: name, source: 'custom', providerId: providerFor(name), api: 'openai-completions', toolCall: true,
    reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null,
  }));
  const models: ModelCatalog = {
    list: () => entries, get: id => entries.find(info => info.id === id) ?? null, refresh: async () => entries,
    pick: (...ids) => ids.map(id => entries.find(info => info.id === id)).find(Boolean) ?? entries[0]!,
    async register(target, id) {
      assert.ok(target instanceof ModelRuntime);
      assert.ok(models.get(id), `unexpected model: ${id}`);
      const [provider, name] = id.split('/');
      target.registerNativeProvider(provider === verifierProviderId ? verifierFaux.provider : faux.provider);
      return target.getModel(provider!, name!);
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  const store = openChatStore(runtime);
  const bus = createEventBus({ runtime });
  let worktrees: ReturnType<typeof createWorktrees>;
  const settings = defaultSettings();
  const supervisor = createSupervisor({ store, bus, runtime, memoryEnabled: () => settings.learning.memory,
    workspace: input => worktrees.createManagedChild(input),
    workspaceDiff: (runId, paths) => worktrees.managedDiff(runId, paths),
  });
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: [supervisor.extension] });
  worktrees = createWorktrees(store.db, engine, runtime, () => settings.protectedRoots);
  const { id } = engine.createConversation({ project, modelId: modelId('root'), permission: 'auto-edit' });
  return { bus, engine, entries, faux, git, head, id, project, runtime, settings, store, supervisor, verifierFaux, worktrees };
}

test('S13 M3 overlaps T1 exploration and T2 writing after a coding edit, then runs a read-only T3 verifier', { timeout: 90_000 }, async t => {
  const { bus, engine, entries, faux, git, head, id, project, runtime, settings, store, supervisor, verifierFaux, worktrees } = supervisorFixture(t);
  const { promise: writerEntered, resolve: releaseExplorer } = Promise.withResolvers<void>();

  try {
    replaceSupervisorPolicy(store, 0, {
      ...defaultSupervisorPolicy(), modelAllowlist: entries.map(info => info.id),
      modelFamilies: { [modelId('writer')]: 'fixture-writer', [modelId('verifier')]: 'fixture-verifier' },
      tierModels: { T1: modelId('explorer'), T2: modelId('writer'), T3: modelId('verifier') },
    });

    const sharedScope = 'shared:user';
    const privateScope = 'bot:im-m3-fixture';
    const projectScope = `project:${project}`;
    const sharedId = 'm3-visible-fixture-id';
    const privateId = 'm3-private-fixture-id';
    const privateText = 'm3-private-fixture-body';
    const now = new Date().toISOString();
    const memory = { type: 'preference', source_kind: 'stated', source_events: [], agent_id: 'coding',
      mode: 'coding', status: 'active', supersedes: [], created: now, updated: now };
    await commitMemoryFiles(runtime, { expectedRevision: readMemoryFiles(runtime, () => false).revision, upserts: [
      { ...memory, id: sharedId, scope: sharedScope, text: 'm3-visible-fixture-body' },
      { ...memory, id: privateId, scope: privateScope, agent_id: 'im-m3-fixture', mode: 'bot', text: privateText },
      { ...memory, id: 'm3-parent-project-id', scope: projectScope, text: 'm3-parent-project-body' },
    ] });
    assert.equal(readActiveMemoryEntry(runtime, privateScope, privateId, new Set([privateScope]))?.entry.text, privateText);

    faux.setResponses([
      call('read', { path: 'coding.txt' }), edit('coding.txt', 'coding-before', 'coding-after'),
      call('read', { path: 'coding.txt' }), reply('coding.txt now contains coding-after.'),
    ]);
    const coding = await engine.runToCompletion(id, { text: 'Edit coding.txt.' });
    assert.equal(coding.turn.status, 'done', JSON.stringify(coding.turn.blocks));
    const planItems = [{ text: 'Verify the owned file', status: 'in_progress' as const }];
    store.saveTurn({ ...coding.turn, blocks: [...coding.turn.blocks, { kind: 'todo', id: 'todo', items: planItems }] });
    assert.equal(readFileSync(join(project, 'coding.txt'), 'utf8'), 'coding-after\n');
    assert.equal(git(project, 'rev-parse', 'HEAD'), head);
    assert.equal(supervisor.mode(id).enabled, false);
    assert.equal(supervisor.mode(id, true).enabled, true);
    supervisor.writerGrant(id, { expectedRevision: 0, paths: ['owned.txt'] });
    const run = (requestId: string) => {
      const child = supervisor.list(id).runs.find(item => item.requestId === requestId);
      assert.ok(child, `missing run ${requestId}`);
      return child;
    };
    const spawn = (requestId: string, tier: string, role: string, task: string, allowedPaths?: string[]) =>
      call('spawn_bot', { requestId, tier, role, task, acceptance: 'Return observed file evidence.', tokenLimit: role === 'writer' ? 32_000 : 10_000,
        ...(allowedPaths ? { allowedPaths } : {}) });
    const wait = (requestId: string) => call('await', { runId: run(requestId).runId, timeoutMs: 30_000 });
    const writerTask = 'Edit the owned file and check the ownership boundary. ' + '\u{1F680}"\n'.repeat(470);
    const steps = new Map<string, number>();
    let repeatedWriterWait = false;
    const script: Extract<Parameters<typeof faux.setResponses>[0][number], Function> = async (context, _options, _state, model) => {
      const tools = context.messages.flatMap(message => message.role === 'system' ? message.toolsAdded ?? [] : [])
        .map(tool => tool.name).sort();
      const step = (steps.get(model.id) ?? 0) + 1;
      steps.set(model.id, step);
      if (model.id === 'root') {
        for (const tool of ['spawn_bot', 'send', 'await', 'read_transcript']) assert.ok(tools.includes(tool), tool);
        assert.ok(!tools.includes('report'));
        assert.ok(!tools.includes('edit'));
        assert.ok(!tools.includes('write'));
        switch (step) {
          case 1: return spawn('explore', 'T1', 'explorer', 'Inspect the coding change.');
          case 2: return spawn('write', 'T2', 'writer', writerTask, ['owned.txt']);
          case 3: return wait('write');
          case 4:
            if (!repeatedWriterWait && run('write').status === 'running') {
              // An await can time out without cancelling the writer, including cold RPC startup.
              repeatedWriterWait = true;
              steps.set(model.id, step - 1);
              return wait('write');
            }
            assert.equal(run('write').settlement?.outcome, 'succeeded', 'the writer must settle before verification');
            releaseExplorer();
            return wait('explore');
          case 5: return call('spawn_bot', { requestId: 'verify', tier: 'T3', role: 'verifier',
            task: 'Independently inspect the writer diff and compare it with the parent checkout.',
            acceptance: 'Return observed diff and file evidence.', tokenLimit: 10_000, verifyRunId: run('write').runId });
          case 6: return wait('verify');
          case 7: return call('read_transcript', { runId: run('write').runId });
          case 8: return reply('Received the independent reports.');
          default: assert.fail(`unexpected root step ${step}`);
        }
      }

      assert.ok(!JSON.stringify(context.messages).includes(privateId));
      assert.ok(!JSON.stringify(context.messages).includes(privateText));
      const readOnly = ['find', 'grep', 'ls', 'read', 'report'];
      const childTools = model.id === 'writer' ? ['edit', ...readOnly, 'write'] : [...readOnly];
      if (model.id === 'verifier') childTools.push('read_verification');
      assert.deepEqual(tools, childTools.sort());
      const seen = (text: string) => context.messages.some(message => {
        if (message.role !== 'toolResult') return false;
        return message.content.some(part => part.type === 'text' ? part.text.includes(text) : false);
      });
      if (model.id === 'explorer') {
        switch (step) {
          case 1: return call('grep', { path: join(runtime, 'chat', 'memory'), pattern: 'status' });
          case 2:
            assert.ok(seen('禁止读取执衡自身的运行数据'), 'T1 must be denied before grep opens the memory ledger');
            return call('read', { path: 'coding.txt' });
          case 3:
            assert.ok(seen('coding-after'), 'T1 must read the actual coding edit');
            await writerEntered;
            return reply('Inspection complete, awaiting stop check.');
          case 4: return report('T1 observed the coding edit', 'coding.txt contains coding-after');
          case 5: return reply('T1 evidence filed.');
        }
      }
      if (model.id === 'writer') {
        switch (step) {
          case 1:
            assert.equal(run('explore').status, 'running', 'T1 must still be active when T2 starts');
            releaseExplorer();
            return call('read', { path: 'coding.txt' });
          case 2:
            assert.ok(seen('coding-after'), 'T2 must see the parent coding edit in its worktree');
            return call('read', { path: 'owned.txt' });
          case 3: return edit('owned.txt', 'writer-before', 'writer-after');
          case 4: return call('write', { path: 'outside.txt', content: 'forbidden\n' });
          case 5:
            assert.ok(seen('文件归属限制'), 'T2 must receive an explicit ownership denial');
            supervisor.writerGrant(id, { expectedRevision: 1, paths: [] });
            return call('write', { path: 'owned.txt', content: 'lease-revoked-write\n' });
          case 6:
            assert.ok(seen('租约'), 'T2 must receive the lease revocation denial');
            return call('read', { path: 'owned.txt' });
          case 7:
            assert.ok(seen('writer-after'), 'T2 must read back the actual edit');
            return reply('T2 write complete, awaiting stop check.');
          case 8:
            assert.match(JSON.stringify(context.messages), /SubagentStop/);
            return report('T2 edited the owned file', 'owned.txt contains writer-after', 'outside.txt write was denied');
          case 9: return reply('T2 evidence filed.');
        }
      }
      if (model.id === 'verifier') {
        switch (step) {
          case 1:
            assert.ok(!JSON.stringify(context.messages).includes('T2 edited the owned file'), 'T3 must have independent context');
            assert.ok(JSON.stringify(context.messages).includes('+writer-after'), 'T3 must receive the host-provided writer diff');
            return call('read', { path: 'coding.txt' });
          case 2: return call('read', { path: 'owned.txt' });
          case 3:
            assert.ok(seen('coding-after'));
            assert.ok(seen('writer-before'));
            assert.ok(!seen('writer-after'));
            return call('report', { verdict: 'pass', summary: 'T3 independently verified the writer diff',
              evidence: ['The writer diff adds writer-after', 'The parent still contains writer-before'] });
          case 4: return reply('T3 evidence filed.');
        }
      }
      assert.fail(`unexpected ${model.id} step ${step}`);
    };

    faux.setResponses(Array.from({ length: 25 }, () => script));
    verifierFaux.setResponses(Array.from({ length: 5 }, () => script));
    const { turn } = await engine.runToCompletion(id, { text: 'Coordinate and verify the changes.' });
    assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
    const { root, runs } = supervisor.list(id);
    assert.ok(root);
    assert.equal(runs.length, 3);
    const explorer = run('explore'), writer = run('write'), verifier = run('verify');
    assert.deepEqual([explorer, writer, verifier].map(child => [child.tier, child.model, child.settlement?.outcome]), [
      ['T1', modelId('explorer'), 'succeeded'], ['T2', modelId('writer'), 'succeeded'], ['T3', modelId('verifier'), 'succeeded'],
    ], JSON.stringify(turn.blocks));
    for (const child of runs) {
      assert.equal(child.rootRunId, explorer.rootRunId);
      assert.equal(child.parentRunId, explorer.rootRunId);
    }

    const { workspaces } = await worktrees.list();
    assert.equal(workspaces.length, 1);
    const workspace = workspaces[0]!;
    assert.equal(workspace.id, writer.runId);
    assert.ok(!samePath(workspace.path, project));
    assert.equal(readFileSync(join(workspace.path, 'owned.txt'), 'utf8'), 'writer-after\n');
    assert.equal(readFileSync(join(workspace.path, 'outside.txt'), 'utf8'), 'protected-before\n');
    assert.equal(readFileSync(join(project, 'owned.txt'), 'utf8'), 'writer-before\n');
    assert.equal(readFileSync(join(project, 'outside.txt'), 'utf8'), 'protected-before\n');
    assert.equal(git(workspace.path, 'status', '--porcelain'), 'M owned.txt');
    assert.equal(git(project, 'status', '--porcelain'), 'M coding.txt');
    assert.equal(git(project, 'rev-parse', 'HEAD'), head);
    const transcript = turn.blocks.find(block => block.kind === 'tool' ? block.name === 'read_transcript' : false);
    assert.equal(transcript?.kind, 'tool');
    assert.match(transcript.result, /owned.txt contains writer-after/);
    assert.match(transcript.result, /outside.txt write was denied/);

    const savedPolicy = readSupervisorPolicy(store);
    replaceSupervisorPolicy(store, savedPolicy.revision!, { ...savedPolicy.policy,
      modelFamilies: { [writer.model]: 'fixture-family', [verifier.model]: 'fixture-family' } });
    await assert.rejects(supervisor.handoff(id, writer.runId), { status: 409 });
    replaceSupervisorPolicy(store, savedPolicy.revision! + 1, savedPolicy.policy);
    const handoff = await supervisor.handoff(id, writer.runId);
    assert.equal(handoff.conversationId, workspace.conversationId);
    assert.equal(handoff.rootRunId, explorer.rootRunId);
    assert.equal(handoff.runId, writer.runId);
    assert.equal(writer.task, writerTask);
    assert.ok(handoff.task.startsWith('Edit the owned file'));
    assert.ok(handoff.task.length < writerTask.length, 'the full verified handoff requires truncation');
    assert.ok(Buffer.byteLength(JSON.stringify(handoff)) <= 4096);
    assert.match(handoff.files, /owned\.txt/);
    assert.match(handoff.diffFingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(handoff.goal, { turnId: turn.id, text: 'Coordinate and verify the changes.' });
    assert.deepEqual(handoff.plan, { turnId: coding.turn.id, items: planItems });
    assert.ok(store.getConversation(id)?.memoryUsage?.ids.includes('m3-parent-project-id'));
    assert.deepEqual(handoff.memoryIds, [sharedId]);
    assert.equal(handoff.openDecisions, undefined);
    assert.doesNotMatch(JSON.stringify(handoff), new RegExp([privateId, privateText, 'm3-visible-fixture-body', 'm3-parent-project-id'].join('|')));

    const takeover: FauxResponseFactory = context => {
      assert.ok(!JSON.stringify(context.messages).includes(privateId));
      assert.ok(!JSON.stringify(context.messages).includes(privateText));
      const tools = context.messages.flatMap(message => message.role === 'system' ? message.toolsAdded ?? [] : []).map(tool => tool.name);
      assert.ok(tools.includes('edit'));
      assert.ok(!tools.includes('spawn_bot'));
      const readBack = context.messages.some(message => message.role === 'toolResult'
        && message.content.some(part => part.type === 'text' && part.text.includes('writer-after')));
      return readBack ? reply('Reviewed verified content in coding mode.') : call('read', { path: 'owned.txt' });
    };
    faux.setResponses([takeover, takeover]);
    const accepted = await engine.runToCompletion(handoff.conversationId, { text: JSON.stringify(handoff) });
    assert.equal(accepted.turn.status, 'done', JSON.stringify(accepted.turn.blocks));
    assert.match(accepted.text, /verified content in coding mode/);

    const events = bus.replay(id);
    const lifecycle = events.filter(event => event.type === 'supervisor_run');
    const index = (runId: string, operation: string) => {
      const found = lifecycle.findIndex(event => event.payload.runId === runId ? event.payload.operation === operation : false);
      assert.ok(found >= 0, `missing ${operation} for ${runId}`);
      return found;
    };
    assert.ok(index(explorer.runId, 'dispatch') < index(writer.runId, 'dispatch'));
    assert.ok(index(writer.runId, 'dispatch') < index(explorer.runId, 'settle'));
    const ready = lifecycle[index(writer.runId, 'writer-ready')]!.payload;
    assert.ok(Number.isSafeInteger(ready.processId));
    assert.notEqual(ready.processId, process.pid);
    assert.ok(ready.sessionId);
    const persisted = readFileSync(join(runtime, 'chat', 'supervisor-sessions', writer.runId, 'writer.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    assert.equal(persisted[0].id, ready.sessionId);
    assert.ok(persisted.some(entry => entry.type === 'message' && entry.message.role === 'user' && JSON.stringify(entry.message.content).includes('SubagentStop')));
    assert.ok(persisted.some(entry => entry.type === 'message' && entry.message.role === 'assistant' && JSON.stringify(entry.message.content).includes('T2 evidence filed.')));
    assert.ok(index(writer.runId, 'settle') < index(verifier.runId, 'dispatch'));
    assert.ok(index(verifier.runId, 'settle') < index(writer.runId, 'handoff'));
    for (const event of lifecycle) {
      assert.equal(event.payload.rootRunId, explorer.rootRunId);
      assert.equal(event.payload.turnId, turn.id);
    }
    const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
    const replay: typeof events = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, '--runtime', runtime,
      'replay', JSON.stringify({ session_id: id })], { encoding: 'utf8' }));
    assert.ok(replay.some(event => event.type === 'supervisor_run' ? event.payload.operation === 'handoff' : false));
    assert.ok(replay.every(event => event.session_id === id));
    assert.ok(!JSON.stringify(replay).includes('The writer diff adds writer-after'));
    const stopHooks = events.filter(event => event.type === 'hook_fired' ? event.payload.hook === 'SubagentStop' : false);
    assert.ok(stopHooks.some(event => event.agent_id === explorer.runId));
    assert.equal(stopHooks.filter(event => event.agent_id === writer.runId).length, 1);

    const pendingTurn = { ...turn, id: 'fixture-pending', status: 'running' as const, userText: '待确认🚀\n"'.repeat(200),
      blocks: [
        { kind: 'todo' as const, id: 'todo', items: [{ status: 'pending' as const, text: '测试🚀\n"'.repeat(200) }] },
        { kind: 'approval' as const, id: 'ask', approvalId: 'fixture-approval', toolName: 'edit', decision: 'pending' as const,
          summary: 'Confirm the fixture edit' },
      ] };
    store.saveTurn(pendingTurn);
    store.saveTurn({ ...pendingTurn, id: 'fixture-hidden', hidden: true, userText: 'HIDDEN-GOAL' });
    store.saveTurn({ ...pendingTurn, id: 'fixture-undone', undone: true, userText: 'UNDONE-GOAL' });
    const next = await supervisor.handoff(id, writer.runId);
    assert.equal(next.goal?.turnId, pendingTurn.id);
    assert.equal(next.plan?.turnId, pendingTurn.id);
    assert.deepEqual(next.openDecisions, [{ turnId: pendingTurn.id, approvalId: 'fixture-approval', toolName: 'edit', summary: 'Confirm the fixture edit' }]);
    assert.equal(next.memoryIds, undefined, 'a receipt from an older goal cannot carry forward');
    assert.ok(Buffer.byteLength(JSON.stringify(next)) <= 4096);
    assert.doesNotMatch(JSON.stringify(next), /HIDDEN-GOAL|UNDONE-GOAL|\uFFFD/u);
  } finally {
    releaseExplorer();
    await supervisor.close();
    await engine.close();
    store.db.close();
  }
});

test('Writer shutdown aborts its shared approval wait and settles zero before the first dispatch', { timeout: 90_000 }, async t => {
  const { engine, faux, id, settings, store, supervisor, entries } = supervisorFixture(t);

  try {
    replaceSupervisorPolicy(store, 0, { ...defaultSupervisorPolicy(), modelAllowlist: entries.map(info => info.id),
      tierModels: { T1: modelId('explorer'), T2: modelId('writer'), T3: modelId('verifier') } });
    assert.equal(supervisor.mode(id, true).enabled, true);
    supervisor.writerGrant(id, { expectedRevision: 0, paths: ['owned.txt'] });
    let rootCalls = 0;
    let writerCalls = 0;
    const respond: Extract<Parameters<typeof faux.setResponses>[0][number], Function> = async (_context, _options, _state, model) => {
      if (model.id === 'writer') {
        writerCalls++;
        return reply('The approval should prevent this response.');
      }
      assert.equal(model.id, 'root');
      if (++rootCalls !== 1) return reply('Root finished.');
      settings.engine.turnBudgetTokens = 1;
      return call('spawn_bot', { requestId: 'one', tier: 'T2', role: 'writer', task: 'Read the owned fixture',
        acceptance: 'Return file evidence.', tokenLimit: 20_000, allowedPaths: ['owned.txt'] });
    };
    faux.setResponses(Array(8).fill(respond));
    const waiting = Promise.withResolvers<void>();
    const addEventListener = AbortSignal.prototype.addEventListener;
    // Observe the writer's actual join of the shared approval promise after its abort listener is armed.
    const listener = t.mock.method(AbortSignal.prototype, 'addEventListener', function (this: AbortSignal, ...args: Parameters<typeof addEventListener>) {
      addEventListener.apply(this, args);
      if (args[0] !== 'abort') return;
      const stack = new Error().stack ?? '';
      if (stack.includes('at awaitWithAbort ') && stack.includes('at Object.modelRequest ')) waiting.resolve();
    });
    const running = engine.runToCompletion(id, { text: 'Start the scoped writer.' });
    let waitTimer;
    try {
      await Promise.race([waiting.promise, new Promise((_, reject) => {
        waitTimer = setTimeout(() => reject(new Error('Writer did not join the shared budget approval wait')), 45_000);
      })]);
    } finally { clearTimeout(waitTimer); listener.mock.restore(); }
    assert.ok(store.listTurns(id).some(turn => turn.blocks.some(block => block.kind === 'approval' && block.toolName === 'turn_budget' && block.decision === 'pending')));
    let timer;
    try {
      await Promise.race([supervisor.close(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Supervisor close blocked on approval')), 4000);
      })]);
    } finally { clearTimeout(timer); }
    const child = supervisor.list(id).runs[0];
    assert.ok(child);
    assert.equal(child.settlement?.outcome, 'cancelled');
    assert.equal(child.settlement.actualTokens, 0);
    assert.equal(child.settlement.actualCostMicros, 0);
    assert.equal(writerCalls, 0);
    await engine.abort(id);
    await running;
  } finally { await engine.close(); await supervisor.close(); store.db.close(); }
});
