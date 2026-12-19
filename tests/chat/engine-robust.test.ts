/** Engine robustness: shell timeouts, background processes, destructive approvals, shell undo, error resume, encoding, type checks, rules, recovery. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { classifyModelError, retryAfterMs } from '../../src/chat/errors.ts';
import { decide, destructiveImpact, destructiveReason } from '../../src/chat/permissions.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import { usageLedger } from '../../src/chat/usage.ts';
import { gitDirectoryArgs } from '../../src/platform.ts';
import { verificationEvidence } from '../../src/chat/discipline.ts';
import { assessVerifyGate } from '../../src/chat/verify-gate.ts';
import type { ChatEvent, ChatExtension, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall, type FauxProviderHandle, type FauxResponseStep } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { transformMessages } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js';
import { isWindows, separateApprovalTemp, tmpRoot } from '../helpers/platform.ts';

const shell = isWindows ? 'powershell' : 'bash';
const root = `${tmpRoot}/harness-chat-robust-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* a killed process may still hold a handle for a moment */ } });
let counter = 0;

type Faux = { id: string; faux: FauxProviderHandle; info: ModelInfo };

function fauxModel(provider: string, overrides: Partial<ModelInfo> = {}): Faux {
  const faux = fauxProvider({ provider, api: 'faux', tokensPerSecond: 5000, models: [{ id: 'm', reasoning: true, input: ['text'] }] });
  const info: ModelInfo = { id: `${provider}/m`, label: provider, source: 'custom', providerId: provider, api: 'openai-completions', toolCall: true,
    reasoning: true, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null, ...overrides };
  return { id: info.id, faux, info };
}

function catalog(models: Faux[]): ModelCatalog {
  const byId = new Map(models.map((m) => [m.id, m]));
  return {
    list: () => models.map((m) => m.info), get: (id) => byId.get(id)?.info ?? null, refresh: async () => models.map((m) => m.info),
    pick: (...preferred) => (preferred.map((p) => (p ? byId.get(p) : undefined)).find(Boolean) ?? models[0]!).info,
    register: async (runtime, id) => {
      const m = byId.get(id);
      if (!m) return undefined;
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(m.faux.provider);
      return r.getModel(m.info.providerId, 'm');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

type SetupOptions = { permission?: 'ask' | 'auto-edit' | 'full'; extensions?: ChatExtension[]; models?: Faux[]; runtime?: string; project?: string;
  engine?: Partial<Parameters<typeof createChatEngine>[0]> };

function setup(options: SetupOptions = {}) {
  const dir = join(root, `case-${++counter}`);
  const project = options.project ?? join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = options.runtime ?? join(dir, 'runtime');
  const models = options.models ?? [fauxModel('faux')];
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  const engine = createChatEngine({ runtime, store, bus, models: catalog(models), settings: () => settings, extensions: options.extensions ?? [],
    piRetryBaseMs: 5, backgroundReadyMs: 4000, ...options.engine });
  const conversation = engine.createConversation({ project, permission: options.permission ?? 'full' });
  return { dir, project, runtime, models, faux: models[0]!.faux, bus, store, engine, conversation, settings };
}
type Env = ReturnType<typeof setup>;

function waitFor<T>(bus: Env['bus'], pick: (e: ChatEvent) => T | undefined, ms = 30000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for event')); }, ms);
    const off = bus.subscribe((e) => { const v = pick(e); if (v !== undefined) { clearTimeout(timer); off(); resolve(v); } });
  });
}
const turnEnd = (bus: Env['bus'], turnId: string, ms?: number) =>
  waitFor(bus, (e) => (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running' ? e.turn : undefined), ms);
const blocksOf = <K extends TurnBlock['kind']>(turn: Turn, kind: K) => turn.blocks.filter((b): b is Extract<TurnBlock, { kind: K }> => b.kind === kind);
const notice = (turn: Turn, id: string) => turn.blocks.find((b): b is Extract<TurnBlock, { kind: 'notice' }> => b.kind === 'notice' && b.id === id);
const autoApprove = (env: Env, decision: 'allow' | 'deny' = 'allow', seen: Array<Extract<TurnBlock, { kind: 'approval' }>> = []) => env.bus.subscribe((e) => {
  if (e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending') {
    seen.push(e.block);
    const id = e.block.approvalId;
    setTimeout(() => { try { env.engine.resolveApproval(id, decision); } catch { /* already resolved */ } }, 10);
  }
});
async function close(env: Env) { await env.engine.close(); env.store.db.close(); }
const textOf = (messages: unknown) => JSON.stringify(messages);
const userTexts = (context: { messages: Array<{ role: string; content: unknown }> }) => context.messages.filter((m) => m.role === 'user')
  .map((m) => (typeof m.content === 'string' ? m.content : (m.content as Array<{ type: string; text?: string }>).map((p) => p.text ?? '').join(''))).filter(t => !t.startsWith('<requirements>'));
const node = (script: string) => (isWindows ? `& '${process.execPath}' ${script}` : `'${process.execPath}' ${script}`);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean, ms = 10000) { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 100)); return check(); }

// ---- #24 shell ----

test('T-H1 shell commands run non-interactive: env prelude set, git commit without -m does not hang, exit codes kept', async () => {
  const env = setup();
  execFileSync('git', ['init', '-q'], { cwd: env.project });
  writeFileSync(join(env.project, 'f.txt'), 'x');
  const safe = gitDirectoryArgs(env.project)[3]!.replace(/'/g, "''");
  const probe = isWindows ? 'Write-Output "$env:GIT_TERMINAL_PROMPT|$env:GCM_INTERACTIVE|$env:GIT_EDITOR|$env:PAGER|$env:PYTHONUTF8"' : 'echo "$GIT_TERMINAL_PROMPT|$GCM_INTERACTIVE|$GIT_EDITOR|$PAGER|$PYTHONUTF8"';
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall(shell, { command: probe }), fauxToolCall(shell, { command: `git -c '${safe}' add f.txt; git -c '${safe}' commit` }), fauxToolCall(shell, { command: 'exit 3' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('好'),
  ]);
  const started = Date.now();
  const { turnId } = await env.engine.send(env.conversation.id, { text: 'run' });
  const turn = await turnEnd(env.bus, turnId);
  assert.ok(Date.now() - started < 25000);
  const [envTool, commit, exit] = blocksOf(turn, 'tool');
  assert.match(envTool!.result, /0\|never\|true\|cat\|1/);
  assert.equal(commit!.status, 'error', 'git commit fails fast instead of waiting for an editor');
  assert.equal(exit!.status, 'error');
  assert.match(exit!.result, /exited with code 3/);
  assert.doesNotMatch(JSON.stringify(envTool!.args), /harness:prelude/, 'the tool block shows the command as the model wrote it');
  await close(env);
});

test('T-I2 PowerShell writes UTF-8: redirect files and console output keep Chinese', { skip: isWindows ? false : 'Windows 专用' }, async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('powershell', { command: "'中文' > out.txt; Set-Content -Path sc.txt -Value '中文'; Write-Output '输出中文'" })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('好'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: 'utf8' });
  const turn = await turnEnd(env.bus, turnId);
  const tool = blocksOf(turn, 'tool')[0]!;
  assert.equal(tool.status, 'done', tool.result);
  assert.match(tool.result, /输出中文/);
  const shellInfo = await (await import('../../src/chat/shell-env.ts')).powershellInfo();
  assert.ok(shellInfo);
  const expected = (shellInfo.major === 5 ? 'efbbbf' : '') + 'e4b8ade696870d0a';
  for (const name of ['out.txt', 'sc.txt']) {
    const hex = readFileSync(join(env.project, name)).toString('hex');
    assert.equal(hex, expected, `${name} under ${shellInfo.label}`);
  }
  await close(env);
});

test('the system prompt names the real shell, and the non-interactive rule is general guidance for every model', async () => {
  const env = setup();
  let system = '';
  env.faux.setResponses([(context) => { system = textOf(context.messages); return fauxAssistantMessage('好'); }]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: 'hi' });
  await turnEnd(env.bus, turnId);
  assert.match(system, /# 命令行/);
  assert.match(system, /background_shell/);
  if (isWindows) assert.match(system, /命令行：(Windows )?PowerShell \d+\.\d+/);
  await close(env);
});

test('T-H2 background_shell starts a server, reads logs, returns at once and the process dies with the conversation', async () => {
  const env = setup();
  writeFileSync(join(env.project, 'server.js'), "console.log('listening on http://localhost:0'); setInterval(() => console.log('tick'), 200);\n");
  let pid = 0;
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('background_shell', { action: 'start', command: node('server.js') }), { stopReason: 'toolUse' }),
    async (context) => {
      await new Promise((r) => setTimeout(r, 800));
      const text = textOf(context.messages);
      pid = Number(/pid (\d+)/.exec(text)?.[1] ?? 0);
      const id = /(bg\d+)/.exec(text)?.[1] ?? 'bg1';
      return fauxAssistantMessage(fauxToolCall('background_shell', { action: 'logs', id, lines: 5 }), { stopReason: 'toolUse' });
    },
    fauxAssistantMessage(fauxToolCall('background_shell', { action: 'list' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('服务已启动'),
  ]);
  const started = Date.now();
  const { turnId } = await env.engine.send(env.conversation.id, { text: '启动服务' });
  const turn = await turnEnd(env.bus, turnId);
  assert.ok(Date.now() - started < 20000, 'the turn does not wait for the server');
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  const [start, logs, list] = blocksOf(turn, 'tool');
  assert.equal(start!.status, 'done', start!.result);
  assert.match(start!.result, /已在后台启动 bg\d+/);
  assert.match(logs!.result, /tick/);
  assert.match(list!.result, /运行中/);
  assert.ok(pid > 0 && alive(pid));
  await env.engine.deleteConversation(env.conversation.id);
  assert.ok(await until(() => !alive(pid)), 'deleting the conversation kills the process tree');
  await close(env);
});

test('background_shell caps running processes, keeps cwd inside the project and asks like shell outside full mode', async () => {
  const env = setup();
  writeFileSync(join(env.project, 'idle.js'), "console.log('ready', process.argv[2]); setInterval(() => {}, 1000);\n");
  const starts = Array.from({ length: 6 }, (_, index) => fauxToolCall('background_shell', { action: 'start', command: node(`idle.js worker-${index}`) }));
  env.faux.setResponses([
    fauxAssistantMessage(starts, { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('background_shell', { action: 'start', command: node('idle.js'), cwd: '..' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('好'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '多个' });
  const turn = await turnEnd(env.bus, turnId, 60000);
  const tools = blocksOf(turn, 'tool');
  assert.equal(tools.slice(0, 6).filter((t) => t.status === 'done').length, 5, JSON.stringify(turn.blocks));
  assert.match(tools.slice(0, 6).find((t) => t.status === 'error')!.result, /最多同时运行 5 个/);
  assert.match(tools[6]!.result, /cwd 必须在项目目录内/);
  await close(env);

  const asked = setup({ permission: 'auto-edit' });
  const approvals: Array<Extract<TurnBlock, { kind: 'approval' }>> = [];
  autoApprove(asked, 'deny', approvals);
  asked.faux.setResponses([fauxAssistantMessage(fauxToolCall('background_shell', { action: 'start', command: node('x.js') }), { stopReason: 'toolUse' }), fauxAssistantMessage('好')]);
  const second = await asked.engine.send(asked.conversation.id, { text: 'start' });
  const deniedTurn = await turnEnd(asked.bus, second.turnId);
  assert.equal(approvals.length, 1);
  assert.equal(blocksOf(deniedTurn, 'tool')[0]!.status, 'denied');
  await close(asked);
});

// ---- #25 destructive ----

test('-Encoding on a file cmdlet is not mistaken for -EncodedCommand', () => {
  const project = join(root, `enc-${++counter}`);
  mkdirSync(project, { recursive: true });
  const verdict = (command: string) => decide({ tool: shell, args: { command }, mode: 'full', project });
  assert.equal(verdict("Set-Content -LiteralPath new.txt -Value 'x' -Encoding ASCII").decision, 'allow');
  for (const command of ['powershell -enc ZQBjAGgAbwA=', 'pwsh -EncodedCommand ZQBjAGgAbwA=', 'powershell -ec ZQBjAGgAbwA=']) {
    const v = verdict(command);
    assert.equal(v.decision, 'ask', command);
    assert.match(v.reason ?? '', /编码命令/, command);
  }
});

test('T-D1/T-D2 destructive git, pipe, recursive and overwrite commands ask even in full mode; harmless ones do not', (t) => {
  separateApprovalTemp(t);
  const project = join(root, `table-${++counter}`);
  mkdirSync(join(project, 'src', 'deep'), { recursive: true });
  for (const f of ['a.ts', 'b.ts', 'deep/c.ts']) writeFileSync(join(project, 'src', f), 'x');
  writeFileSync(join(project, 'README.md'), 'readme');
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync('git', [...gitDirectoryArgs(project), 'add', 'README.md'], { cwd: project });
  const verdict = (command: string) => decide({ tool: shell, args: { command }, mode: 'full', project }).decision;
  for (const command of ['git checkout -- .', 'git checkout .', 'git checkout -- src/a.ts', 'git restore .', 'git restore --staged --worktree .',
    'git stash drop', 'git stash clear', 'git branch -D main', 'git push --force', 'Get-ChildItem -Recurse *.ts | Remove-Item',
    'ls *.ts | xargs rm', 'Get-ChildItem *.log | ForEach-Object { Remove-Item $_ }', 'find . -name "*.tmp" -delete', 'Remove-Item -Recurse -Force src',
    'Remove-Item src/a.ts', 'rm -r src', 'rm -rf src/deep', 'Set-Content README.md ""', 'echo hi > README.md', 'Out-File -FilePath README.md']) {
    assert.equal(verdict(command), 'ask', command);
    assert.ok(destructiveReason(command, project), command);
  }
  for (const command of ['git status', 'git checkout -b feat', 'git checkout main', 'git restore --staged a.txt', 'git branch -d merged', 'git stash list',
    'echo hi > new-file.txt', 'echo hi >> README.md', 'Set-Content -Path fresh.txt -Value x']) {
    assert.equal(verdict(command), 'allow', command);
  }
  const impact = destructiveImpact('Remove-Item -Recurse -Force src', project);
  assert.deepEqual(impact && { files: impact.files, capped: impact.capped }, { files: 3, capped: false });
  assert.equal(destructiveImpact('rm -r src', project, 2)?.capped, true);
  assert.equal(destructiveImpact('echo hi > README.md', project)?.files, 1);
});

test('impact handles unreadable files, unreadable subdirectories and exact caps', (t) => {
  const project = join(root, 'counts');
  mkdirSync(join(project, 'tree', 'hidden'), { recursive: true });
  writeFileSync(join(project, 'tree', 'visible'), 'v');
  const estimate = (target: string, cap = 10) => destructiveImpact('rm -r ' + target, project, cap);
  assert.equal(estimate('missing')?.files, 0);
  for (const method of ['lstatSync', 'readdirSync'] as const) {
    const original = fs[method];
    const blocked = join(project, method === 'lstatSync' ? 'missing' : 'tree/hidden');
    const mock = t.mock.method(fs, method, (...args: unknown[]) => {
      if (args[0] === blocked) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return Reflect.apply(original, fs, args);
    });
    syncBuiltinESMExports();
    try { assert.equal(estimate(method === 'lstatSync' ? 'missing' : 'tree')?.files, null); }
    finally { mock.mock.restore(); syncBuiltinESMExports(); }
  }
  assert.equal(estimate('tree', 1)?.capped, false);
});

test('overwrite detection protects existing tracked and untracked files inside a git work tree', (t) => {
  separateApprovalTemp(t);
  const project = join(root, `git-table-${++counter}`);
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  writeFileSync(join(project, 'tracked.txt'), 't');
  writeFileSync(join(project, 'untracked.log'), 'u');
  execFileSync('git', [...gitDirectoryArgs(project), 'add', 'tracked.txt'], { cwd: project });
  writeFileSync(join(project, 'dirty.txt'), 'd');
  execFileSync('git', [...gitDirectoryArgs(project), 'add', 'dirty.txt'], { cwd: project });
  writeFileSync(join(project, 'dirty.txt'), 'changed after staging');
  assert.ok(destructiveReason('echo x > tracked.txt', project));
  assert.ok(destructiveReason('echo x > untracked.log', project));
  const nested = join(project, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, 'local.log'), 'u');
  assert.ok(destructiveReason('echo x > local.log', nested));
  assert.equal(destructiveImpact('git checkout -- .', nested)?.files, null);
  const impact = destructiveImpact('git checkout -- .', project);
  assert.equal(impact?.files, 1, 'checkout from the index discards unstaged changes');
  for (const command of ['git clean -fdx', 'git clean -fX', 'git clean -f -- untracked.log', 'git reset --hard HEAD~1']) {
    assert.equal(destructiveImpact(command, project)?.files, null, command);
  }
});

test('the approval card for a recursive delete shows the affected file count', async () => {
  const env = setup();
  mkdirSync(join(env.project, 'big'), { recursive: true });
  for (let i = 0; i < 7; i++) writeFileSync(join(env.project, 'big', `${i}.txt`), String(i));
  const approvals: Array<Extract<TurnBlock, { kind: 'approval' }>> = [];
  autoApprove(env, 'deny', approvals);
  env.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell, { command: isWindows ? 'Remove-Item -Recurse -Force big' : 'rm -rf big' }), { stopReason: 'toolUse' }), fauxAssistantMessage('没删')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '删目录' });
  await turnEnd(env.bus, turnId);
  assert.equal(approvals.length, 1, 'full mode still asks');
  assert.equal(approvals[0]!.impact?.files, 7);
  assert.match(approvals[0]!.summary, /约 7 个文件/);
  assert.equal(readdirSync(join(env.project, 'big')).length, 7);
  await close(env);
});

// ---- #26 shell undo ----

test('R26 completion becomes visible only when undo is legal, and a new run blocks it again', async (t) => {
  const env = setup();
  const id = env.conversation.id;
  assert.ok(env.engine.ledger);
  env.engine.ledger(id, 'POST', { text: 'pending fixture requirement' });
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'fixture.txt', content: 'test' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('ok'),
  ]);
  let duringFinish: string[] = [];
  let undoAtCompletion: ReturnType<typeof env.engine.undo> | undefined;
  let undoDuringFinish: Promise<void> | undefined;
  const off = env.bus.subscribe(event => {
    if (event.type === 'block' && event.block.id === 'notice:requirements') {
      duringFinish = [env.engine.getConversation(id).turns.at(-1)!.status, env.store.getTurn(event.turnId)!.status];
      undoDuringFinish = assert.rejects(env.engine.undo(id, event.turnId), /会话正在运行/);
    }
    if (event.type === 'turn' && event.turn.status === 'done' && !event.turn.undone) {
      undoAtCompletion = env.engine.undo(id, event.turn.id);
    }
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const first = await env.engine.send(id, { text: 'fixture' });
    const finished = await turnEnd(env.bus, first.turnId);
    off();
    assert.ok(undoAtCompletion && undoDuringFinish);
    await Promise.all([undoAtCompletion, undoDuringFinish]);
    assert.equal(existsSync(join(env.project, 'fixture.txt')), false);
    assert.deepEqual(duringFinish, ['running', 'running']);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(finished.endedAt!) });
    env.faux.setResponses([async () => { await gate; return fauxAssistantMessage('ok'); }]);
    const second = await env.engine.send(id, { text: 'next' });
    const end = turnEnd(env.bus, second.turnId);
    assert.equal(env.store.getTurn(second.turnId)!.startedAt, finished.endedAt);
    await assert.rejects(env.engine.undo(id, first.turnId), /会话正在运行/);
    t.mock.timers.reset();
    release();
    await end;
  } finally { off(); release(); await close(env); }
});

for (const git of [false, true]) {
  test(`T-J2 undo restores files changed by shell commands (${git ? 'git' : 'non-git'} project)`, async () => {
    const env = setup();
    if (git) { execFileSync('git', ['init', '-q'], { cwd: env.project }); }
    writeFileSync(join(env.project, 'a.txt'), 'old');
    writeFileSync(join(env.project, 'c.txt'), 'gone');
    mkdirSync(join(env.project, 'node_modules'), { recursive: true });
    autoApprove(env);
    const command = isWindows
      ? "Set-Content -Path a.txt -Value new -NoNewline; New-Item -ItemType File b.txt | Out-Null; Remove-Item c.txt; Set-Content -Path node_modules/x.js -Value 1"
      : 'printf new > a.txt; touch b.txt; rm c.txt; echo 1 > node_modules/x.js';
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell, { command }), { stopReason: 'toolUse' }), fauxAssistantMessage('改好了')]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '用命令改文件' });
    const turn = await turnEnd(env.bus, turnId);
    assert.equal(blocksOf(turn, 'tool')[0]!.status, 'done', blocksOf(turn, 'tool')[0]!.result);
    const changes = blocksOf(turn, 'change');
    assert.deepEqual(changes.map((c) => c.change.path.split(/[\\/]/).pop()).sort(), ['a.txt', 'b.txt', 'c.txt']);
    assert.ok(changes.every((c) => c.via === 'shell'));
    assert.equal(notice(turn, 'notice:git'), undefined);
    const result = await env.engine.undo(env.conversation.id, turnId);
    assert.deepEqual(result.conflicts, []);
    assert.equal(readFileSync(join(env.project, 'a.txt'), 'utf8'), 'old');
    assert.equal(existsSync(join(env.project, 'b.txt')), false);
    assert.equal(readFileSync(join(env.project, 'c.txt'), 'utf8'), 'gone');
    assert.equal(existsSync(join(env.project, 'node_modules', 'x.js')), true, 'ignored directories are not snapshotted or undone');
    if (git) assert.ok(!existsSync(join(env.project, '.git', 'harness')), 'the project repository is untouched');
    await close(env);
  });
}

test('shell change cards keep the order of checks across both gate rounds', async () => {
  const evidence: Array<boolean | undefined> = [];
  const env = setup({ extensions: [{ name: 'observe', beforeTurnEnd(ctx, turn, round) {
    const result = verificationEvidence(turn.blocks, ctx.conversation.project);
    assert.equal(result.changedFiles.length, 1);
    evidence.push(result.check?.passed);
    return round === 0 ? 'Update the file again' : null;
  } }] });
  autoApprove(env);
  const write = (value: number) => isWindows ? `Set-Content demo.js ${value}` : `echo ${value} > demo.js`;
  const call = (command: string) => fauxAssistantMessage(fauxToolCall(shell, { command }), { stopReason: 'toolUse' });
  try {
    env.faux.setResponses([call(write(1)), call('node demo.js'), fauxAssistantMessage('Checked'), call(write(2)), fauxAssistantMessage('Updated')]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: 'Update and run demo.js' });
    const turn = await turnEnd(env.bus, turnId);
    assert.deepEqual(evidence, [true, undefined]);
    assert.equal(blocksOf(turn, 'change').length, 1);
    assert.equal(verificationEvidence(turn.blocks, env.project).check, null);
  } finally { await close(env); }
});

test('shell undo leaves files edited after the turn alone, and skips oversized projects with a notice', async () => {
  const env = setup();
  writeFileSync(join(env.project, 'a.txt'), 'old');
  autoApprove(env);
  const write = isWindows ? 'Set-Content -Path a.txt -Value new' : 'echo new > a.txt';
  env.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell, { command: write }), { stopReason: 'toolUse' }), fauxAssistantMessage('好')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '改' });
  await turnEnd(env.bus, turnId);
  writeFileSync(join(env.project, 'a.txt'), 'user');
  const result = await env.engine.undo(env.conversation.id, turnId);
  assert.equal(result.conflicts.length, 1);
  assert.equal(readFileSync(join(env.project, 'a.txt'), 'utf8'), 'user');
  await close(env);

  const big = setup({ engine: { shadowMaxFiles: 3 } });
  for (let i = 0; i < 5; i++) writeFileSync(join(big.project, `${i}.txt`), String(i));
  big.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell, { command: isWindows ? 'New-Item -ItemType File z.txt | Out-Null' : 'touch z.txt' }), { stopReason: 'toolUse' }), fauxAssistantMessage('好')]);
  const second = await big.engine.send(big.conversation.id, { text: '改' });
  const bigTurn = await turnEnd(big.bus, second.turnId);
  assert.match(notice(bigTurn, 'notice:shadow')?.text ?? '', /项目文件太多/);
  assert.equal(blocksOf(bigTurn, 'change').length, 0);
  await close(big);
});

test('a writer subagent that writes outside its files through the shell fails with an ownership violation', async () => {
  const env = setup({ extensions: [subagentExtension({ throttleMs: 0 })] });
  const outside = isWindows ? "Set-Content -Path outside.txt -Value x; Set-Content -Path owned.txt -Value ok" : 'echo x > outside.txt; echo ok > owned.txt';
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('Agent', { description: '写文件', subagent_type: 'implement', task: '写 owned.txt', done_means: 'owned.txt 内容为 ok', files: ['owned.txt'] }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall(shell, { command: outside }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('RESULT: PASS'),
    fauxAssistantMessage('子代理越权了。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写文件' });
  const turn = await turnEnd(env.bus, turnId);
  const card = blocksOf(turn, 'subagent')[0]!;
  assert.equal(card.status, 'failed', JSON.stringify(card));
  assert.match(card.summary, /文件归属违规.*outside\.txt/);
  assert.doesNotMatch(card.summary, /owned\.txt/);
  await close(env);
});

// ---- verify gate order ----

test('the verify gate needs a verify PASS after the last change', () => {
  const change = (path: string): TurnBlock => ({ kind: 'change', id: `change:${path}`, change: { path, line: 1, before: '', after: 'x' } as never });
  const pass: TurnBlock = { kind: 'subagent', id: 'sa', agentId: 'a', agentType: 'verify', description: '', status: 'completed', summary: '', modelId: null, childTurns: [], verdict: 'PASS' };
  assert.equal(assessVerifyGate([change('a.ts'), change('b.ts'), change('c.ts'), pass]).open, false);
  assert.equal(assessVerifyGate([change('a.ts'), change('b.ts'), pass, change('c.ts')]).open, true);
});

test('re-editing a file moves its change block last, so a verify before the edit no longer counts', async () => {
  // The verifier signs only the original three file contents. A second edit invalidates that receipt.
  let target = '';
  const env = setup({ permission: 'auto-edit', extensions: [subagentExtension({ throttleMs: 0 })], engine: {
    childChecks: (_task, role) => {
      if (role !== 'verify') return;
      const names = ['a', 'b', 'c'];
      const values = () => names.map(n => readFileSync(join(target, n + '.txt'), 'utf8'));
      return {
        scope: target, revision: 1, runner: 'verify-original-writes', required: names,
        snapshot: () => JSON.stringify(values()),
        run: async () => ({ exit: 0, skipped: 0, checks: values().map((v, i) => ({ id: names[i]!, ok: v === names[i] })) }),
      };
    },
  } });
  target = env.project;
  env.faux.setResponses([
    fauxAssistantMessage(['a', 'b', 'c'].map((n) => fauxToolCall('write', { path: `${n}.txt`, content: n })), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('Agent', { description: '验证', subagent_type: 'verify', goal: 'g', task: 't', done_means: 'd' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('请检查三个文本文件的初始内容。'),
    fauxAssistantMessage(fauxToolCall('read', { path: 'a.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('write', { path: 'a.txt', content: 'A2' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('完成。'),
    fauxAssistantMessage('我没有重新验证。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写三个文件' });
  const turn = await turnEnd(env.bus, turnId);
  const kinds = turn.blocks.filter((b) => b.kind === 'change' || b.kind === 'subagent').map((b) => (b.kind === 'change' ? b.change.path.split(/[\\/]/).pop() : 'verify'));
  const prior = blocksOf(turn, 'subagent')[0]!;
  assert.equal(prior.verdict, 'PASS');
  assert.ok(prior.hostReceipt);
  assert.equal(readFileSync(join(env.project, 'a.txt'), 'utf8'), 'A2');
  assert.deepEqual(kinds.slice(2), ['verify', 'a.txt'], kinds.join(','));
  assert.deepEqual(kinds.slice(0, 2).sort(), ['b.txt', 'c.txt']);
  assert.match(notice(turn, 'notice:verify-gate')?.text ?? '', /^未验证/);
  await close(env);
});

// ---- #27 error resume ----

test('error classification and Retry-After parsing', () => {
  assert.equal(classifyModelError('429 Too Many Requests'), 'rate_limit');
  assert.equal(classifyModelError('Error: insufficient_quota'), 'quota');
  assert.equal(classifyModelError('529 overloaded_error'), 'overloaded');
  assert.equal(classifyModelError('503 Service Unavailable'), 'overloaded');
  assert.equal(classifyModelError('fetch failed: ECONNRESET'), 'network');
  assert.equal(classifyModelError('401 invalid api key'), 'auth');
  assert.equal(classifyModelError("This model's maximum context length is 8192 tokens"), 'context_length');
  assert.equal(classifyModelError('400 invalid_request_error: bad field'), 'invalid_request');
  assert.equal(retryAfterMs('429, retry-after: 12'), 12000);
  assert.equal(retryAfterMs('please try again in 2m'), 120000);
  assert.equal(retryAfterMs('retry-after-ms: 250'), 250);
  assert.equal(retryAfterMs('nothing'), null);
});

const rateLimited = (seen?: string[][]): FauxResponseStep => (context) => {
  seen?.push(userTexts(context as never));
  return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 Too Many Requests, retry-after: 1' });
};

test('T-G1 a rate-limited turn waits with a countdown and resumes the same session without repeating the request', async () => {
  const env = setup();
  const seen: string[][] = [];
  env.faux.setResponses([rateLimited(seen), rateLimited(seen), rateLimited(seen),
    (context) => { seen.push(userTexts(context as never)); return fauxAssistantMessage('恢复成功'); }]);
  const countdowns: string[] = [];
  env.bus.subscribe((e) => { if (e.type === 'block' && e.block.kind === 'notice' && e.block.id.startsWith('notice:wait:')) countdowns.push(e.block.text); });
  const { turnId } = await env.engine.send(env.conversation.id, { text: '原始请求' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.ok(countdowns.some((t) => /秒后自动继续/.test(t)), countdowns.join('|'));
  const last = seen[seen.length - 1]!;
  assert.equal(last.filter((t) => t.includes('原始请求')).length, 1, 'the user request is in the context once');
  assert.match(last[last.length - 1]!, /从中断处继续/);
  assert.equal(blocksOf(turn, 'text').at(-1)?.text, '恢复成功');
  await close(env);
});

test('when automatic waiting gives up, continue resumes the errored turn in place', async () => {
  const env = setup({ engine: { retryMaxWaitMs: 500 } });
  env.faux.setResponses([rateLimited(), rateLimited(), rateLimited()]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '原始请求' });
  const failed = await turnEnd(env.bus, turnId);
  assert.equal(failed.status, 'error');
  assert.ok(notice(failed, 'notice:wait:giveup'));
  const seen: string[][] = [];
  env.faux.setResponses([(context) => { seen.push(userTexts(context as never)); return fauxAssistantMessage('接着做完了'); }]);
  const resumed = await env.engine.continue(env.conversation.id);
  assert.equal(resumed.turnId, turnId, 'the same turn continues');
  const done = await turnEnd(env.bus, turnId);
  assert.equal(done.status, 'done');
  assert.equal(blocksOf(done, 'error').length, 0);
  assert.equal(seen[0]!.filter((t) => t.includes('原始请求')).length, 1);
  assert.equal(env.store.listTurns(env.conversation.id).length, 1);
  await assert.rejects(env.engine.continue(env.conversation.id), /只有出错、中断或未完成的最后一轮可以继续/);
  await close(env);
});

test('the fallback model takes over after the configured number of failures', async () => {
  const primary = fauxModel('prim');
  const backup = fauxModel('back', { contextWindow: 64000 });
  const env = setup({ models: [primary, backup] });
  env.settings.engine.fallbackModelId = backup.id;
  env.settings.engine.fallbackAfter = 1;
  primary.faux.setResponses([rateLimited(), rateLimited(), rateLimited()]);
  backup.faux.setResponses([fauxAssistantMessage('备用模型完成')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: 'go' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.equal(turn.modelId, backup.id);
  const ledger = usageLedger(env.store.db);
  const steps = ledger.steps(env.conversation.id);
  assert.equal(steps[0]?.modelId, primary.id);
  assert.equal(steps.at(-1)?.modelId, backup.id);
  assert.equal(turn.usage?.contextWindow, 64000);
  assert.equal(ledger.summary(env.conversation.id, primary.info).context?.contextWindow, 64000);
  assert.match(notice(turn, 'notice:fallback')?.text ?? '', /备用模型 back\/m/);
  await close(env);
});

// ---- #28 encoding ----

test('T-I2 GBK attachments and read receipts preserve Chinese and edit preserves source bytes', async () => {
  const env = setup({ permission: 'auto-edit' });
  try {
    const bytes = Buffer.from('d6d0cec40a', 'hex');
    const path = join(env.project, 'gbk.c');
    writeFileSync(path, bytes);
    let attachment = '';
    env.faux.setResponses([
      context => {
        attachment = userTexts(context as never).join('\n');
        return fauxAssistantMessage(fauxToolCall('read', { path: 'gbk.c' }), { stopReason: 'toolUse' });
      },
      fauxAssistantMessage(fauxToolCall('edit', { path: 'gbk.c', edits: [{ oldText: '中文', newText: '测试' }] }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('已读取'),
    ]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '读取并编辑附件', attachments: [{ kind: 'file', path: 'gbk.c' }] });
    const [read, edit] = blocksOf(await turnEnd(env.bus, turnId), 'tool');
    assert.match(attachment, /【文件编码：GBK\/GB18030】\n```\n中文/);
    assert.equal(read?.result, '【文件编码：GBK/GB18030】\n中文\n');
    assert.equal(edit?.status, 'denied');
    assert.match(edit.result, /GBK\/GB18030/);
    assert.deepEqual(readFileSync(path), bytes);
  } finally { await close(env); }
});

test('read and write report an EOF scan failure on an existing regular file', async t => {
  const env = setup({ permission: 'auto-edit' });
  const path = join(env.project, 'notes.txt');
  writeFileSync(path, 'original');
  const original = fs.createReadStream;
  const mock = t.mock.method(fs, 'createReadStream', (...args: unknown[]) => {
    if (args[0] === path) throw Object.assign(new Error('fixture read failure'), { code: 'EIO' });
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  try {
    env.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('read', { path: 'notes.txt' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('write', { path: 'notes.txt', content: 'replacement' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('已停止'),
    ]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '读取并更新笔记' });
    const [read, write] = blocksOf(await turnEnd(env.bus, turnId), 'tool');
    assert.match(read.result, /无法检查文件.*notes\.txt.*读取失败/);
    assert.equal(write.status, 'denied');
    assert.match(write.result, /无法检查文件.*notes\.txt.*读取失败/);
    assert.equal(readFileSync(path, 'utf8'), 'original');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    await close(env);
  }
});

test('edit and write refuse non-UTF-8 files unless the setting allows it', async () => {
  const env = setup({ permission: 'auto-edit' });
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]); // "中文\n" in GBK
  writeFileSync(join(env.project, 'gbk.c'), gbk);
  writeFileSync(join(env.project, 'u16.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi', 'utf16le')]));
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('write', { path: 'gbk.c', content: 'x' }), fauxToolCall('edit', { path: 'u16.txt', edits: [{ oldText: 'hi', newText: 'ho' }] })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('需要确认编码'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '改' });
  const turn = await turnEnd(env.bus, turnId);
  const [w, e] = blocksOf(turn, 'tool');
  assert.equal(w!.status, 'denied');
  assert.match(w!.result, /GBK\/GB18030/);
  assert.match(e!.result, /UTF-16/);
  assert.deepEqual(readFileSync(join(env.project, 'gbk.c')), gbk);
  env.settings.engine.allowNonUtf8Edits = true;
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path: 'gbk.c' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('write', { path: 'gbk.c', content: 'x' }), { stopReason: 'toolUse' }), fauxAssistantMessage('好')]);
  const second = await env.engine.send(env.conversation.id, { text: '确认转换' });
  await turnEnd(env.bus, second.turnId);
  assert.equal(readFileSync(join(env.project, 'gbk.c'), 'utf8'), 'x');
  await close(env);
});

// ---- #29 type check ----

function fakeTsc(project: string) {
  writeFileSync(join(project, 'tsconfig.json'), '{}');
  mkdirSync(join(project, 'node_modules', 'typescript', 'bin'), { recursive: true });
  writeFileSync(join(project, 'node_modules', 'typescript', 'bin', 'tsc'),
    "const fs = require('fs');\nif (fs.readFileSync('a.ts', 'utf8').includes('notExist')) { console.log(\"a.ts(1,5): error TS2339: Property 'notExist' does not exist on type 'Foo'.\"); console.log(\"other.ts(2,1): error TS1005: ';' expected.\"); process.exit(2); }\n");
}

test('T-M1 a post-edit type check feeds new errors in changed files back once', async () => {
  const env = setup({ permission: 'auto-edit' });
  fakeTsc(env.project);
  let followUp = '';
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'a.ts', content: 'foo.notExist();' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('写好了'),
    (context) => { const texts = userTexts(context as never); followUp = texts[texts.length - 1]!; return fauxAssistantMessage(fauxToolCall('read', { path: 'a.ts' }), { stopReason: 'toolUse' }); },
    fauxAssistantMessage(fauxToolCall('write', { path: 'a.ts', content: 'foo.exists();' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('修好了'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写代码' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  assert.match(followUp, /TS2339/);
  assert.doesNotMatch(followUp, /TS1005/, 'errors in files this turn did not change are left out');
  assert.match(notice(turn, 'notice:typecheck')?.text ?? '', /发现 1 个错误/);
  assert.equal(env.faux.getPendingResponseCount(), 0);
  await close(env);

  const off = setup({ permission: 'auto-edit' });
  fakeTsc(off.project);
  off.settings.engine.postEditTypeCheck = false;
  off.faux.setResponses([fauxAssistantMessage(fauxToolCall('write', { path: 'a.ts', content: 'foo.notExist();' }), { stopReason: 'toolUse' }), fauxAssistantMessage('写好了')]);
  const second = await off.engine.send(off.conversation.id, { text: '写代码' });
  const offTurn = await turnEnd(off.bus, second.turnId);
  assert.equal(notice(offTurn, 'notice:typecheck'), undefined);
  await close(off);
});

// ---- #30 rules, recovery and provider switch ----

test('native rules reload on change, ignore ambient rules, and add nested scope once', async () => {
  const env = setup({ permission: 'auto-edit' });
  mkdirSync(join(env.project, '.harness'), { recursive: true });
  writeFileSync(join(env.project, '.harness', 'rules.md'), 'rule-one');
  mkdirSync(join(env.project, 'sub', '.harness'), { recursive: true });
  writeFileSync(join(env.project, 'sub', '.harness', 'rules.md'), '本目录禁止使用 any');
  writeFileSync(join(env.project, 'sub', 'x.ts'), 'let a = 1;');
  const systems: string[] = [];
  const results: string[] = [];
  const capture = (reply: Parameters<typeof fauxAssistantMessage>[0], stop?: 'toolUse'): FauxResponseStep => (context) => {
    systems.push(textOf(context.messages.filter((m) => m.role === 'system')));
    results.push(textOf(context.messages.filter((m) => m.role === 'toolResult')));
    return fauxAssistantMessage(reply, stop ? { stopReason: stop } : {});
  };
  env.faux.setResponses([capture(fauxToolCall('read', { path: 'sub/x.ts' }), 'toolUse'), capture(fauxToolCall('read', { path: 'sub/x.ts' }), 'toolUse'), capture('一')]);
  const first = await env.engine.send(env.conversation.id, { text: '一' });
  const t1 = await turnEnd(env.bus, first.turnId);
  assert.match(systems[0]!, /rule-one/);
  assert.match(notice(t1, 'notice:rules')?.text ?? '', /\.harness[/\\]rules\.md/);
  assert.equal((results[2]!.match(/本目录禁止使用 any/g) ?? []).length, 1, 'the nested rule is appended to the first read only');
  await new Promise((r) => setTimeout(r, 20));
  writeFileSync(join(env.project, '.harness', 'rules.md'), 'rule-two');
  env.faux.setResponses([capture('二')]);
  const second = await env.engine.send(env.conversation.id, { text: '二' });
  const t2 = await turnEnd(env.bus, second.turnId);
  assert.match(systems.at(-1)!, /rule-two/);
  assert.match(notice(t2, 'notice:rules')?.text ?? '', /内容有更新/);
  rmSync(join(env.project, '.harness', 'rules.md'));
  writeFileSync(join(env.project, 'CLAUDE.md'), 'claude-rule');
  env.faux.setResponses([capture('三')]);
  const third = await env.engine.send(env.conversation.id, { text: '三' });
  await turnEnd(env.bus, third.turnId);
  assert.doesNotMatch(systems.at(-1)!, /claude-rule/);
  await close(env);
});

test('T-O1 a tool call left dangling by a crash is answered before the next request, and continue resumes it', async () => {
  const env = setup();
  const sleep = isWindows ? 'Start-Sleep -Seconds 30' : 'sleep 30';
  env.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell, { command: sleep }), { stopReason: 'toolUse' })]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '原始请求' });
  await waitFor(env.bus, (e) => (e.type === 'block' && e.block.kind === 'tool' && e.block.status === 'running' ? true : undefined));
  await new Promise((r) => setTimeout(r, 300));
  const sessionDir = join(env.runtime, 'chat', 'sessions', env.conversation.id);
  const file = readdirSync(sessionDir).find((f) => f.endsWith('.jsonl'))!;
  const crashed = join(env.dir, 'crashed.jsonl');
  copyFileSync(join(sessionDir, file), crashed);
  assert.match(readFileSync(crashed, 'utf8'), /toolCall/);
  assert.doesNotMatch(readFileSync(crashed, 'utf8'), /"role":"toolResult"/, 'the copy is the state a killed process leaves behind');
  await close(env);
  copyFileSync(crashed, join(sessionDir, file));
  const store = openChatStore(env.runtime);
  const turn = store.getTurn(turnId)!;
  store.saveTurn({ ...turn, status: 'running', endedAt: null, blocks: turn.blocks.map((b) => (b.kind === 'tool' ? { ...b, status: 'running' as const } : b)) });
  const bus = createEventBus();
  const settings = defaultSettings();
  const engine = createChatEngine({ runtime: env.runtime, store, bus, models: catalog(env.models), settings: () => settings, piRetryBaseMs: 5 });
  assert.equal(store.getTurn(turnId)!.status, 'aborted');
  let paired = false;
  let requests = 0;
  env.faux.setResponses([(context, _options, _state, model) => {
    // Real provider adapters send transformMessages(context) to the API; the faux provider gets the raw context.
    const sent = transformMessages(context.messages as never, model as never) as Array<{ role: string; content?: unknown; toolCallId?: string }>;
    const calls = sent.flatMap((m) => (m.role === 'assistant' ? (m.content as Array<{ type: string; id?: string }>).filter((c) => c.type === 'toolCall').map((c) => c.id!) : []));
    const answered = new Set(sent.flatMap((m) => (m.role === 'toolResult' ? [m.toolCallId!] : [])));
    paired = calls.length > 0 && calls.every((id) => answered.has(id));
    requests = userTexts(context as never).filter((t) => t.includes('原始请求')).length;
    return fauxAssistantMessage('从中断处继续完成');
  }]);
  await engine.continue(env.conversation.id);
  const done = await turnEnd(bus, turnId);
  assert.equal(done.status, 'done', JSON.stringify(done.blocks));
  assert.ok(paired, 'every tool call has a result in the request');
  assert.equal(requests, 1);
  await engine.close();
  store.db.close();
});

test('T-S1 switching provider mid-conversation drops foreign thinking blocks and keeps the history', async () => {
  const anthropic = fauxModel('fa', { api: 'anthropic-messages' });
  const openai = fauxModel('fo', { api: 'openai-completions' });
  const env = setup({ models: [anthropic, openai] });
  env.engine.updateConversation(env.conversation.id, { modelId: anthropic.id });
  anthropic.faux.setResponses([fauxAssistantMessage([{ ...fauxThinking('私下推理'), thinkingSignature: 'sig-abc' } as never, fauxText('第一轮回答')])]);
  const first = await env.engine.send(env.conversation.id, { text: '第一问' });
  assert.equal((await turnEnd(env.bus, first.turnId)).status, 'done');
  env.engine.updateConversation(env.conversation.id, { modelId: openai.id });
  let context = '';
  let raw = '';
  openai.faux.setResponses([(ctx, _options, _state, model) => {
    raw = textOf(ctx.messages);
    context = textOf(transformMessages(ctx.messages as never, model as never));
    return fauxAssistantMessage('第二轮回答');
  }]);
  const second = await env.engine.send(env.conversation.id, { text: '第二问' });
  const turn = await turnEnd(env.bus, second.turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.equal(turn.modelId, openai.id);
  assert.match(context, /第一问/);
  assert.match(context, /第一轮回答/);
  assert.match(raw, /sig-abc/, 'the session keeps the signed block for the model that made it');
  assert.doesNotMatch(context, /sig-abc/);
  assert.doesNotMatch(context, /私下推理/);
  await close(env);
});

test('a command longer than a terminal line completes and the next command still runs', async () => {
  const env = setup();
  const payload = '0123456789'.repeat(120) + '-end';
  const print = isWindows ? 'Write-Output' : 'echo';
  try {
    env.faux.setResponses([
      fauxAssistantMessage([fauxToolCall(shell, { command: `${print} '${payload}'` })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall(shell, { command: `${print} 'second-command-ok'` })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('好'),
    ]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: 'run' });
    const turn = await turnEnd(env.bus, turnId);
    assert.equal(turn.status, 'done');
    const tools = blocksOf(turn, 'tool');
    assert.deepEqual(tools.map(tool => tool.status), ['done', 'done']);
    assert.ok(tools[0]!.result.includes(payload), 'the first command must return the entire line');
    assert.ok(tools[1]!.result.includes('second-command-ok'));
  } finally { await close(env); }
});
const fileCall = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });

test('T-I3 preserves bytes across legacy edits, ambiguous batches and undo', async () => {
  const env = setup({ permission: 'auto-edit' });
  const path = 'mixed.ts';
  const original = '\uFEFFhead\r\n\tvalue\r\n    marker\n\tend\r\n\trepeat\n\trepeat';
  const file = join(env.project, path);
  writeFileSync(file, original);
  try {
    env.faux.setResponses([
      fileCall('read', { path }),
      fileCall('edit', { path, oldText: '\tvalue\n    marker\n\tend', newText: '\tchanged\n    marker\n\tend' }),
      fileCall('read', { path }),
      fileCall('edit', { path, edits: [{ oldText: 'head', newText: 'bad' }, { oldText: '\trepeat', newText: 'bad' }] }),
      fileCall('edit', { path, edits: [{ oldText: '    end', newText: 'bad' }] }),
      fileCall('edit', { path, edits: [{ oldText: 'changed\n    marker\n\tend', newText: 'changed\n\tend' }] }),
      fauxAssistantMessage('结束'),
    ]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '逐项编辑' });
    const tools = blocksOf(await turnEnd(env.bus, turnId), 'tool');
    assert.deepEqual(tools.map(t => t.status), ['done', 'done', 'done', 'error', 'error', 'error']);
    assert.match(tools[5]!.result, /多种换行符/);
    assert.deepEqual(readFileSync(file), Buffer.from(original.replace('value', 'changed')));
    await env.engine.undo(env.conversation.id, turnId);
    assert.deepEqual(readFileSync(file), Buffer.from(original));
  } finally { await close(env); }
});

test('T-I3 multiline LF edits preserve CRLF and Tab bytes including new lines', async () => {
  const env = setup({ permission: 'auto-edit' });
  const path = 'windows.ts';
  const file = join(env.project, path);
  writeFileSync(file, '\tfirst\r\n\tsecond\r\n');
  try {
    env.faux.setResponses([
      fileCall('read', { path }),
      fileCall('edit', { path, edits: [{ oldText: '\tfirst\n\tsecond', newText: '\tfirst\n\tadded\n\tsecond' }] }),
      fauxAssistantMessage('结束'),
    ]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '添加一行' });
    const tools = blocksOf(await turnEnd(env.bus, turnId), 'tool');
    assert.deepEqual(tools.map(t => t.status), ['done', 'done']);
    assert.deepEqual(readFileSync(file), Buffer.from('\tfirst\r\n\tadded\r\n\tsecond\r\n'));
  } finally { await close(env); }
});

test('T-M2 sibling files require a successful read of the actual edit target', async () => {
  const env = setup({ permission: 'auto-edit' });
  const left = 'left/config.ts';
  const right = 'right/config.ts';
  const leftBytes = Buffer.from('marker alpha\r\n\tshared\r\n');
  const rightBytes = Buffer.from('marker bravo\r\n\tshared\r\n');
  const rightFile = join(env.project, right);
  mkdirSync(join(env.project, 'left'));
  mkdirSync(join(env.project, 'right'));
  writeFileSync(join(env.project, left), leftBytes);
  writeFileSync(rightFile, rightBytes);
  const edit = { path: right, edits: [{ oldText: '\tshared', newText: '\tupdated' }] };
  try {
    env.faux.setResponses([
      fileCall('read', { path: left }), fileCall('read', { path: 'config.ts' }),
      fileCall('edit', edit), fauxAssistantMessage('先核对目标'),
    ]);
    const denied = await env.engine.send(env.conversation.id, { text: '核对相邻目录下的同名文件' });
    const first = blocksOf(await turnEnd(env.bus, denied.turnId), 'tool');
    assert.deepEqual(first.map(t => t.status), ['done', 'error', 'denied']);
    assert.match(first[0]!.result, /marker alpha/);
    assert.match(first[2]!.result, /先用 read.*right[\\/]config\.ts/);
    assert.equal(existsSync(join(env.project, 'config.ts')), false);
    assert.deepEqual(readFileSync(rightFile), rightBytes);
    env.faux.setResponses([fileCall('read', { path: right }), fileCall('edit', edit), fauxAssistantMessage('完成')]);
    const allowed = await env.engine.send(env.conversation.id, { text: '读取右侧文件再修改' });
    const second = blocksOf(await turnEnd(env.bus, allowed.turnId), 'tool');
    assert.deepEqual(second.map(t => t.status), ['done', 'done']);
    assert.match(second[0]!.result, /marker bravo/);
    assert.deepEqual(readFileSync(rightFile), Buffer.from('marker bravo\r\n\tupdated\r\n'));
    assert.deepEqual(readFileSync(join(env.project, left)), leftBytes);
  } finally { await close(env); }
});
