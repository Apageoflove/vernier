/** Offline dual-project harness: real engine, journal and tools with one independent pi script per project. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as reply, fauxProvider, fauxText, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus } from '../../src/chat/events.ts';
import { createMissionControl } from '../../src/chat/mission-control.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { readWhy } from '../../src/chat/read-why.ts';
import { stripShellPrelude } from '../../src/chat/shell-env.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import type { ChatEvent, ModelCatalog, ModelInfo } from '../../src/chat/types.ts';
import type { ExecutionBackend, ExecResult } from '../../src/execution/backend.ts';

/** Refuse redirected data, executable and profile locations before creating project files. */
export function localPath(value: string | undefined): string {
  assert.ok(value && /^E:[\\/]/i.test(value), 'Expected a managed absolute E: path');
  const resolved = realpathSync.native(value);
  assert.match(resolved, /^E:[\\/]/i);
  return resolved;
}

/** Keep concurrent prompts and the child session on their own offline provider queues. */
function script(providerId: string) {
  const faux = fauxProvider({ provider: providerId, api: 'faux', models: [{ id: 'offline' }], tokensPerSecond: 4000 });
  const info: ModelInfo = { id: providerId + '/offline', label: providerId, providerId, source: 'custom',
    api: 'openai-completions', vision: false, toolCall: true, reasoning: false, contextWindow: 128000,
    maxOutputTokens: 4096, pricing: { prompt: 0, completion: 0 } };
  return { faux, info };
}

/** No discovery, real fallback, network, or provider mutation is available to the workbench. */
function catalog(scripts: ReturnType<typeof script>[]): ModelCatalog {
  const byId = new Map(scripts.map(entry => [entry.info.id, entry]));
  const list = () => scripts.map(entry => entry.info);
  const unavailable = async () => assert.fail('External providers are disabled in the offline bootstrap');
  return {
    list, get: id => byId.get(id)?.info ?? null, refresh: async () => list(),
    pick: (...ids) => (ids.map(id => id && byId.get(id)).find(entry => !!entry) || scripts[0]!).info,
    register: async (target, id) => {
      const entry = byId.get(id);
      assert.ok(entry, 'Unscripted model ' + id);
      const runtime = target as ModelRuntime;
      runtime.registerNativeProvider(entry.faux.provider);
      return runtime.getModel(entry.info.providerId, 'offline');
    },
    listProviders: () => [], saveProvider: unavailable, deleteProvider: unavailable, testProvider: unavailable,
    start() {}, stop() {},
  };
}

const testCommand = 'node --test --test-isolation=none --test-reporter=tap ';

/** Only run the named fixture tests with this E: Node. Keep the shell wrapper's real cancellation signal. */
function runner(files: Map<string, string[]>): ExecutionBackend {
  return {
    id: 'offline-node',
    async exec(command, directory, { signal, onData }) {
      const cwd = localPath(directory);
      const file = files.get(cwd)?.find(name => stripShellPrelude(command) === testCommand + name);
      assert.ok(file, 'Unexpected fixture command or project');
      const env = { ...process.env };
      // A child inheriting NODE_TEST_CONTEXT would silently suppress the nested test runner.
      delete env.NODE_TEST_CONTEXT;
      delete env.NODE_OPTIONS;
      const child = spawn(localPath(process.execPath), ['--test', '--test-isolation=none', '--test-reporter=tap', file],
        { cwd, env, signal, windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      return new Promise<ExecResult>((resolve, reject) => {
        let failure: Error | undefined;
        child.once('error', error => { failure = error; });
        child.once('close', code => failure ? reject(failure) : resolve({ exitCode: code }));
      });
    },
  };
}

/** Use ordinary pi tool requests, including visible streamed progress in the parent transcript. */
function tool(name: string, args: Parameters<typeof fauxToolCall>[1], progress: string) {
  return reply([fauxText(progress), fauxToolCall(name, args)], { stopReason: 'toolUse' });
}

/** Start two manual sessions with a bounded replay window and a barrier before B's first write. */
export async function dualProject(t: TestContext, scenario: 'named' | 'cold' = 'named') {
  const scratch = localPath(process.env.HARNESS_TEST_TMP);
  assert.equal(dirname(scratch), localPath(process.env.HARNESS_DATA_ROOT));
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(localPath(process.env[key]), scratch);
  assert.equal(process.env.HARNESS_PROTECT_SYSTEM_DRIVE, '1');
  assert.equal(process.env.NODE_DISABLE_COMPILE_CACHE, '1');
  const root = mkdtempSync(join(scratch, 'dual-'));
  const runtime = join(root, 'runtime');
  const projectA = join(root, 'alpha');
  const projectB = join(root, 'beta');
  mkdirSync(projectA);
  mkdirSync(projectB);
  writeFileSync(join(projectA, 'clamp.mjs'), 'export const clamp = value => Math.max(0, value);\n');
  writeFileSync(join(projectB, 'contract.txt'), 'DOUBLE-SPEC: multiply a number by two.\n');
  const store = openChatStore(runtime);
  const projects = projectStore(store.db);
  const ids = [projects.insert({ path: projectA }).id, projects.insert({ path: projectB }).id];
  store.setState('chat:expert-route-mode', 'auto');
  store.setState('chat:expert-token-limit', 8192);
  store.setState('chat:expert-dispatch-budget', 0);
  const bus = createEventBus({ runtime, db: store.db, capacity: 8 });
  const events: ChatEvent[] = [];
  bus.subscribe(event => events.push(event));
  const settings = defaultSettings();
  settings.steer = { ...settings.steer!, preempt: 'boundary', pendingApproval: 'keep' };
  const alpha = script('fixture-alpha');
  const beta = script('fixture-beta');
  const models = catalog([alpha, beta]);
  const backend = runner(new Map([[projectA, ['boundary.test.mjs']], [projectB, ['double.test.mjs', 'slow.test.mjs']]]));
  const engine = createChatEngine({ runtime, store, bus, models, settings: () => settings,
    extensions: [subagentExtension({ throttleMs: 0 })], executionBackend: () => backend });
  const missionControl = createMissionControl({ store, bus, engine,
    projectIdFor: owner => projects.byPath(owner.project)?.id ?? null });
  let resumeB!: () => void;
  const gate = new Promise<void>(resolve => { resumeB = resolve; });
  t.after(async () => {
    resumeB();
    missionControl.close();
    try { await engine.close(); }
    finally {
      store.db.close();
      assert.equal(localPath(root), root);
      assert.equal(dirname(root), scratch);
      rmSync(root, { recursive: true, maxRetries: 3 });
    }
  });
  const a = engine.createConversation({ title: '甲项目', project: projectA, modelId: alpha.info.id, permission: 'ask' });
  const b = engine.createConversation({ title: '乙项目', project: projectB, modelId: beta.info.id, permission: 'auto-edit' });
  const testImports = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";
  alpha.faux.setResponses([
    tool('write', { path: 'boundary.test.mjs', content: testImports + "import { clamp } from './clamp.mjs';\ntest('zero boundary', () => assert.equal(clamp(0), 0));\n" }, '甲：补零值断言。'),
    tool(settings.shell, { command: testCommand + 'boundary.test.mjs' }, '甲：跑边界用例。'),
    reply('甲：边界结果已返回。'),
  ]);
  // Only a named read-only child consumes the handback. Cold start reads the contract on the main turn.
  const named = scenario === 'named';
  const request = '依赖入口在哪？按 contract.txt 完成 double.mjs 和 double.test.mjs 并运行。';
  beta.faux.setResponses([
    tool('read', { path: 'contract.txt' }, '只读定位依赖。'),
    ...(named ? [reply('RESULT: PASS\nDOUBLE-SPEC 约定输入的两倍。')] : []),
    async () => {
      await gate;
      return tool('write', { path: 'double.mjs', content: 'export const double = value => value * 2;\n' }, '乙：按约定实现。');
    },
    tool('write', { path: 'double.test.mjs', content: testImports + "import { double } from './double.mjs';\ntest('double seven', () => assert.equal(double(7), 14));\n" }, '乙：覆盖七的两倍。'),
    tool(settings.shell, { command: testCommand + 'double.test.mjs' }, '乙：跑跨文件用例。'),
    tool('read', { path: 'double.mjs' }, '乙：只读核查实现。'),
    reply('乙：已读回实现和用例结果。'),
  ]);
  const start = async () => Promise.all([
    engine.send(a.id, { text: '给 clamp.mjs 补一个零值边界断言并跑通。' }),
    engine.send(b.id, { text: (named ? '@expert:explore\n' : '') + request }),
  ]);
  /** Let the engine's real eight-second slow-tool threshold expire, without inventing a bus event. */
  async function startSlow() {
    writeFileSync(join(projectB, 'slow.test.mjs'), testImports +
      "test('operator interrupt', async () => {\n  console.log('waiting-for-operator');\n" +
      "  await new Promise(resolve => setTimeout(resolve, 18000));\n  assert.fail('not skipped');\n});\n");
    beta.faux.setResponses([
      tool(settings.shell, { command: testCommand + 'slow.test.mjs' }, '乙：启动耗时检查。'),
      reply('乙：保留中断前的输出。'),
    ]);
    return Promise.all([
      engine.send(a.id, { text: '给 clamp.mjs 补一个零值边界断言并跑通。' }),
      engine.send(b.id, { text: '请跑一次耗时检查。' }),
    ]);
  }
  const current = ({ turnId }: { turnId: string }) => {
    const turn = store.getTurn(turnId);
    assert.ok(turn);
    return engine.getConversation(turn.conversationId).turns.find(item => item.id === turnId)!;
  };
  const why = (run: { turnId: string }) => readWhy(runtime, run.turnId, current(run).conversationId)!;
  /** Wait for a host state, reporting the last tool results instead of a blind sleep on failure. */
  async function wait(check: () => boolean, ms = 6500) {
    const until = Date.now() + ms;
    while (!check()) {
      if (Date.now() > until) assert.fail(JSON.stringify([a, b].map(owner =>
        engine.getConversation(owner.id).turns.map(turn => [turn.status, turn.blocks.map(block =>
          block.kind === 'tool' ? [block.name, block.status, block.result.slice(-300)] : block.kind === 'error' ? block : block.kind)]))));
      await delay(25);
    }
  }
  return { root, a, b, ids, events, current, why, start, startSlow, wait, resumeB,
    chat: { engine, bus, missionControl, models, settings: { get: () => settings }, skills: { list: () => [] } } };
}
