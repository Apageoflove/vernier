/** Edge probes for mid-stream drops (G2), cancel and steer input (N14), shell completion (N15) and small-window model switches (S1). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { transformMessages } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

const shell = isWindows ? 'powershell' : 'bash';
const root = `${tmpRoot}/harness-chat-edges-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* a killed process may still hold a handle */ } });
let counter = 0;

type Faux = { id: string; faux: FauxProviderHandle; info: ModelInfo };
function fauxModel(provider: string, contextWindow = 128000): Faux {
  const faux = fauxProvider({ provider, api: 'faux', tokensPerSecond: 20000, models: [{ id: 'm', input: ['text'], contextWindow }] });
  const info: ModelInfo = { id: `${provider}/m`, label: provider, source: 'custom', providerId: provider, api: 'openai-completions', toolCall: true,
    reasoning: false, vision: false, contextWindow, maxOutputTokens: 4096, pricing: null };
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
      (runtime as ModelRuntime).registerNativeProvider(m.faux.provider);
      return (runtime as ModelRuntime).getModel(m.info.providerId, 'm');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}
function setup(models: Faux[] = [fauxModel('faux')], engine: Partial<Parameters<typeof createChatEngine>[0]> = {}) {
  const dir = join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  const chat = createChatEngine({ runtime, store, bus, models: catalog(models), settings: () => settings, extensions: [], piRetryBaseMs: 5, ...engine });
  const conversation = chat.createConversation({ project, permission: 'full' });
  const events: ChatEvent[] = [];
  bus.subscribe((e) => { events.push(e); });
  return { dir, project, runtime, models, faux: models[0]!.faux, bus, store, engine: chat, conversation, settings, events };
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
async function close(env: Env) { await env.engine.close(); env.store.db.close(); }
type Msg = { role: string; content: unknown; toolCallId?: string };
const userTexts = (messages: Msg[]) => messages.filter((m) => m.role === 'user')
  .map((m) => (typeof m.content === 'string' ? m.content : (m.content as Array<{ text?: string }>).map((p) => p.text ?? '').join(''))).filter((t) => !t.startsWith('<requirements>'));
const assistantTexts = (messages: Msg[]) => messages.filter((m) => m.role === 'assistant')
  .map((m) => (m.content as Array<{ type: string; text?: string }>).filter((p) => p.type === 'text').map((p) => p.text ?? '').join(''));
const toolCallIds = (messages: Msg[]) => messages.flatMap((m) => (m.role === 'assistant' ? (m.content as Array<{ type: string; id?: string }>).filter((c) => c.type === 'toolCall').map((c) => c.id!) : []));
const toolResultIds = (messages: Msg[]) => messages.flatMap((m) => (m.role === 'toolResult' ? [m.toolCallId!] : []));
const appendLine = (file: string, line: string) => (isWindows ? `Add-Content -LiteralPath '${file}' -Value '${line}'` : `echo '${line}' >> '${file}'`);
// Windows PowerShell 5.1 Add-Content with utf8 starts a new file with a BOM.
const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean) : []);
const dropped = (content: Parameters<typeof fauxAssistantMessage>[0]) => fauxAssistantMessage(content, { stopReason: 'error', errorMessage: 'stream disconnected before completion: stream closed before response.completed' });

// ---- G2 ----

test('G2 a stream that drops after partial text is retried; the partial attempt leaves the model context and the visible answer is not doubled', async () => {
  const env = setup();
  const seen: Msg[][] = [];
  env.faux.setResponses([
    dropped(fauxText('前半段回答，')),
    (context) => { seen.push(context.messages as Msg[]); return fauxAssistantMessage('前半段回答，后半段也写完了。'); },
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写一段话' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.ok(env.events.some((e) => e.type === 'block' && e.block.kind === 'text' && e.block.text === '前半段回答，'), 'the partial text was streamed to the UI');
  assert.equal(assistantTexts(seen[0]!).filter((t) => t.includes('前半段回答')).length, 0, 'the retry request does not contain the dropped attempt');
  assert.equal(userTexts(seen[0]!).filter((t) => t.includes('写一段话')).length, 1);
  const visible = blocksOf(turn, 'text').map((b) => b.text).join('\n');
  assert.equal(visible.split('前半段回答').length - 1, 1, `the saved turn shows the answer once: ${JSON.stringify(blocksOf(turn, 'text'))}`);
  await close(env);
});

test('G2 a tool call inside a dropped stream is not executed; the retried call runs exactly once', async () => {
  const env = setup();
  const marker = join(env.project, 'runs.txt');
  env.faux.setResponses([
    dropped([fauxText('开始执行'), fauxToolCall(shell, { command: appendLine(marker, 'run') })]),
    fauxAssistantMessage(fauxToolCall(shell, { command: appendLine(marker, 'run') }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('执行完了'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '跑一次' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  // The tool output is part of the message: a full disk once made Add-Content fail while the turn still finished.
  assert.deepEqual(lines(marker), ['run'], JSON.stringify(blocksOf(turn, 'tool')));
  assert.equal(blocksOf(turn, 'tool').filter((b) => b.status === 'done').length, 1, JSON.stringify(blocksOf(turn, 'tool')));
  await close(env);
});

test('G2 when every retry drops, the turn keeps its partial text and completed tool results; continue resumes without rerunning the tool', async () => {
  const env = setup();
  const marker = join(env.project, 'runs.txt');
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shell, { command: appendLine(marker, 'run') }), { stopReason: 'toolUse' }),
    dropped(fauxText('工具跑完了，正在总')), dropped(fauxText('工具跑完了，正在总')), dropped(fauxText('工具跑完了，正在总')),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '跑一次再总结' });
  const failed = await turnEnd(env.bus, turnId);
  assert.equal(failed.status, 'error', JSON.stringify(failed.blocks));
  assert.ok(blocksOf(failed, 'text').some((b) => b.text.includes('工具跑完了')), 'partial text is kept on the errored turn');
  assert.ok(blocksOf(failed, 'tool').some((b) => b.status === 'done'));
  const seen: Msg[][] = [];
  const raw: Msg[][] = [];
  // Provider adapters send transformMessages(context); the faux provider receives the raw session context.
  env.faux.setResponses([(context, _o, _s, model) => {
    raw.push(context.messages as Msg[]);
    seen.push(transformMessages(context.messages as never, model as never) as Msg[]);
    return fauxAssistantMessage('总结：跑了一次。');
  }]);
  const resumed = await env.engine.continue(env.conversation.id);
  assert.equal(resumed.turnId, turnId);
  const done = await turnEnd(env.bus, turnId);
  assert.equal(done.status, 'done', JSON.stringify(done.blocks));
  assert.deepEqual(lines(marker), ['run'], 'the tool is not run again');
  const sent = seen[0]!;
  assert.equal(toolCallIds(sent).length, 1);
  assert.deepEqual(toolResultIds(sent), toolCallIds(sent), 'the tool result reaches the model');
  assert.equal(userTexts(sent).filter((t) => t.includes('跑一次再总结')).length, 1);
  assert.ok(assistantTexts(raw[0]!).filter((t) => t.includes('正在总')).length <= 1, 'only the last dropped attempt stays in the session');
  assert.equal(assistantTexts(sent).filter((t) => t.includes('正在总')).length, 0, 'dropped attempts are not sent to the model');
  await close(env);
});

// ---- N14 ----

test('N14 cancel during a running command stops it, skips queued tool calls and makes no further model request', async () => {
  const env = setup();
  const marker = join(env.project, 'after.txt');
  const sleep = isWindows ? 'Start-Sleep -Seconds 20' : 'sleep 20';
  let requests = 0;
  env.faux.setResponses([
    () => { requests++; return fauxAssistantMessage([fauxToolCall(shell, { command: sleep }), fauxToolCall(shell, { command: appendLine(marker, 'ran') })], { stopReason: 'toolUse' }); },
    () => { requests++; return fauxAssistantMessage('不该出现'); },
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '慢命令' });
  await waitFor(env.bus, (e) => (e.type === 'block' && e.block.kind === 'tool' && e.block.status === 'running' ? true : undefined));
  const started = Date.now();
  await env.engine.abort(env.conversation.id);
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'aborted', JSON.stringify(turn.blocks));
  assert.ok(Date.now() - started < 8000, `cancel took ${Date.now() - started} ms`);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(requests, 1);
  assert.deepEqual(lines(marker), [], 'the second tool call did not run');
  assert.ok(blocksOf(turn, 'tool').every((b) => b.status !== 'running'), JSON.stringify(blocksOf(turn, 'tool')));
  // The input works again after a cancel.
  env.faux.setResponses([fauxAssistantMessage('好了')]);
  const next = await env.engine.send(env.conversation.id, { text: '下一句' });
  assert.equal((await turnEnd(env.bus, next.turnId)).status, 'done');
  await close(env);
});

test('N14 input typed during a running command reaches the same turn once; the command is not rerun', async () => {
  const env = setup();
  const marker = join(env.project, 'runs.txt');
  const slow = isWindows ? `Start-Sleep -Milliseconds 1500; ${appendLine(marker, 'run')}` : `sleep 1.5; ${appendLine(marker, 'run')}`;
  const seen: Msg[][] = [];
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shell, { command: slow }), { stopReason: 'toolUse' }),
    (context) => { seen.push(context.messages as Msg[]); return fauxAssistantMessage('收到补充'); },
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '先跑命令' });
  await waitFor(env.bus, (e) => (e.type === 'block' && e.block.kind === 'tool' && e.block.status === 'running' ? true : undefined));
  const steered = await env.engine.send(env.conversation.id, { text: '补充：顺便说下结果' });
  assert.equal(steered.turnId, turnId);
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.deepEqual(lines(marker), ['run']);
  assert.equal(userTexts(seen[0]!).filter((t) => t.includes('补充：顺便说下结果')).length, 1);
  assert.deepEqual(toolResultIds(seen[0]!), toolCallIds(seen[0]!));
  await close(env);
});

test('N14 cancel while an approval is pending denies it and never runs the command', async () => {
  const env = setup();
  env.engine.updateConversation(env.conversation.id, { permission: 'ask' });
  const marker = join(env.project, 'approved.txt');
  env.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell, { command: appendLine(marker, 'ran') }), { stopReason: 'toolUse' }), fauxAssistantMessage('不该出现')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写文件' });
  await waitFor(env.bus, (e) => (e.type === 'block' && e.block.kind === 'approval' && e.block.decision === 'pending' ? true : undefined));
  await env.engine.abort(env.conversation.id);
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'aborted');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(lines(marker), []);
  assert.ok(blocksOf(turn, 'approval').every((b) => b.decision !== 'pending'));
  await close(env);
});

// ---- N15 ----

test('N15 a command whose child keeps the output pipe open still returns its output and exit code, and the next tool runs', async () => {
  const env = setup();
  const node = isWindows ? `& '${process.execPath}'` : `'${process.execPath}'`;
  const linger = `${node} -e "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'inherit',detached:true}).unref(); console.log('parent done'); process.exit(4)"`;
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall(shell, { command: linger }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall(shell, { command: 'echo second' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('完成'),
  ]);
  env.settings.engine.shellTimeoutSec = 12;
  const started = Date.now();
  const { turnId } = await env.engine.send(env.conversation.id, { text: '跑' });
  const turn = await turnEnd(env.bus, turnId, 40000);
  const tools = blocksOf(turn, 'tool');
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.match(String(tools[0]!.result), /parent done/);
  assert.match(String(tools[0]!.result), /code 4\b/, `the program's own exit code is reported: ${tools[0]!.result}`);
  assert.equal(tools[0]!.status, 'error');
  assert.match(String(tools[1]!.result), /second/);
  assert.ok(Date.now() - started < 10000, `returned after ${Date.now() - started} ms instead of waiting for the lingering child`);
  await close(env);
});

test('N15 long output keeps its tail and the real exit status', async () => {
  const env = setup();
  const loud = isWindows ? '1..6000 | ForEach-Object { "line $_" }; exit 7' : 'for i in $(seq 1 6000); do echo "line $i"; done; exit 7';
  env.faux.setResponses([fauxAssistantMessage(fauxToolCall(shell, { command: loud }), { stopReason: 'toolUse' }), fauxAssistantMessage('看完了')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '跑' });
  const turn = await turnEnd(env.bus, turnId);
  const tool = blocksOf(turn, 'tool')[0]!;
  assert.equal(tool.status, 'error');
  assert.match(String(tool.result), /line 6000/);
  assert.match(String(tool.result), /code 7\b/);
  await close(env);
});

// ---- S1 ----

test('S1 switching to a model whose window the history exceeds compacts before the request, and the request fits', async () => {
  const big = fauxModel('big', 400000);
  const small = fauxModel('small', 64000);
  const env = setup([big, small]);
  env.engine.updateConversation(env.conversation.id, { modelId: big.id });
  for (let i = 0; i < 6; i++) {
    big.faux.setResponses([fauxAssistantMessage(`回答 ${i}`)]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: `第 ${i} 段资料：` + `资料${i}`.repeat(30000 / 3) + 'x'.repeat(30000) });
    assert.equal((await turnEnd(env.bus, turnId)).status, 'done');
  }
  env.engine.updateConversation(env.conversation.id, { modelId: small.id });
  const sizes: Array<{ summary: boolean; tokens: number; history: number }> = [];
  const respond = (context: { messages: unknown[]; systemPrompt?: string }) => {
    const tokens = Math.ceil((JSON.stringify(context.messages).length + (context.systemPrompt?.length ?? 0)) / 4);
    const summary = /<conversation>/.test(JSON.stringify(context.messages.at(-1)));
    const history = Math.ceil(JSON.stringify(context.messages.filter((m) => !/^"?<requirements>/.test(JSON.stringify((m as Msg).content).replace(/^\[\{"type":"text","text":/, '')))).length / 4);
    sizes.push({ summary, tokens, history });
    return fauxAssistantMessage(summary ? '## 摘要\n前面给了六段资料。' : '收到最后一问');
  };
  small.faux.setResponses([respond, respond, respond, respond]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '最后一问' });
  const turn = await turnEnd(env.bus, turnId, 60000);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks));
  assert.ok(turn.blocks.some((b) => b.kind === 'notice' && /压缩/.test(b.text)), `a compaction notice is shown: ${JSON.stringify(turn.blocks.filter((b) => b.kind === 'notice'))}`);
  assert.ok(sizes[0]!.summary, 'the summary request runs before the answer');
  const answer = sizes.at(-1)!;
  assert.ok(!answer.summary);
  assert.ok(answer.history < 64000 * 0.8, `the compacted history has ${answer.history} tokens: ${JSON.stringify(sizes)}`);
  assert.ok(answer.tokens < 64000, `the complete request has ${answer.tokens} estimated tokens`);
  const card = turn.blocks.find(b => b.kind === 'notice' && b.id === 'notice:requirements');
  assert.ok(card?.kind === 'notice');
  assert.ok(Buffer.byteLength(card.text) < 4096, 'the outstanding-items card must not duplicate long source documents');
  assert.match(card.text, /需求清单/);
  await close(env);
});




test('M1 repeated ls pauses before dispatch and publishes the reason', async () => {
  const env = setup();
  try {
    env.faux.setResponses([...Array.from({length:3}, () => fauxAssistantMessage(fauxToolCall('ls',{path:'.'}),{stopReason:'toolUse'})), fauxAssistantMessage('unexpected')]);
    const {turn} = await env.engine.runToCompletion(env.conversation.id,{text:'inspect',access:'read'});
    assert.equal(turn.status,'aborted');
    assert.ok(env.events.some(e => e.type === 'hook_fired' && e.payload.hook === 'ToolLoop'));
    assert.ok(blocksOf(turn,'notice').some(b => b.text.includes('暂停')));
    assert.equal(blocksOf(turn,'tool').filter(b => b.status === 'done').length,2);
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('ls',{path:'.'}),{stopReason:'toolUse'}),fauxAssistantMessage('unexpected')]);
    const finished = turnEnd(env.bus,turn.id);
    await env.engine.continue(env.conversation.id,turn.id);
    const resumed = await finished;
    assert.equal(resumed.status,'aborted');
    assert.equal(blocksOf(resumed,'tool').filter(b => b.status === 'done').length,2);
  } finally { await close(env); }
});

test('M1 unknown and malformed calls retain arguments and individual results after two reopens', async () => {
  const env = setup();
  const id = env.conversation.id;
  let engine = env.engine;
  const args = {label:'  😀\n\\"  ', nested:{b:2,a:1}};
  try {
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('missing_fixture',args),{stopReason:'toolUse'}),
      fauxAssistantMessage(fauxToolCall('ls',{path:[]}),{stopReason:'toolUse'}),
      fauxAssistantMessage(fauxToolCall('ls',{path:'.'}),{stopReason:'toolUse'}),fauxAssistantMessage('ok')]);
    assert.equal((await engine.runToCompletion(id,{text:'inspect',access:'read'})).turn.status,'done');
    for(let i=0;i<2;i++) {
      await engine.close();
      engine = createChatEngine({runtime:env.runtime,store:env.store,bus:env.bus,models:catalog(env.models),settings:()=>env.settings});
      let snapshot: any[] = [];
      env.faux.setResponses([ctx=>{ snapshot=ctx.messages; return fauxAssistantMessage('ok'); }]);
      await engine.runToCompletion(id,{text:'continue',access:'read'});
      const calls = snapshot.filter(m=>m.role==='assistant').flatMap(m=>m.content.filter((c:any)=>c.type==='toolCall'));
      assert.deepEqual(calls.map(c=>c.arguments),[args,{path:[]},{path:'.'}]);
      const results=snapshot.filter(m=>m.role==='toolResult');
      assert.deepEqual(results.map(m=>m.toolCallId),calls.map(c=>c.id));
      assert.deepEqual(results.map(m=>m.isError),[true,true,false]);
      assert.match(results[0].content[0].text,/missing_fixture.*not found/);
    }
  } finally { await engine.close(); env.store.db.close(); }
});


test('M1 identical unknown calls stop requesting another correction', async () => {
  const env=setup();
  try {
    let extra=0;
    env.faux.setResponses([...Array.from({length:3},()=>fauxAssistantMessage(fauxToolCall('missing_fixture',{path:'a'}),{stopReason:'toolUse'})),()=>{extra++;return fauxAssistantMessage('unexpected');}]);
    const {turn}=await env.engine.runToCompletion(env.conversation.id,{text:'inspect',access:'read'});
    assert.equal(extra,0);
    assert.equal(turn.status,'aborted');
  } finally {await close(env);}
});


for (const failed of [true,false]) test(`K11 repeated timestamped ${failed?'failure':'tool log'} stops before third dispatch`, async () => {
  const {Type}=await import('../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs');
  let executed=0, requests=0;
  const env=setup(undefined,{extensions:[{name:'counter',tools:()=>[{
    name:'fixture_check',label:'fixture',description:'fixture',parameters:Type.Object({attempt:Type.Number()}),
    execute:async()=>{
      const text=`2026-12-03T10:01:0${++executed}Z fixture assertion: expected 12, got 13`;
      if (failed) throw Error(text);
      return {content:[{type:'text',text}],details:{}};
    },
  }]}]});
  try {
    env.faux.setResponses([...([1,2,3].map(attempt=>()=>{requests++;return fauxAssistantMessage(fauxToolCall('fixture_check',{attempt}),{stopReason:'toolUse'});})),()=>fauxAssistantMessage('ok')]);
    const {turn}=await env.engine.runToCompletion(env.conversation.id,{text:'check',access:'edit'});
    assert.deepEqual([requests,executed,turn.status],[2,2,'aborted']);
    assert.ok(env.events.some(e=>e.type==='hook_fired' && e.payload.hook==='NoProgress'));
  } finally {await close(env);}
});

test('community-3 three replans stop before inference four while fresh read-only evidence continues',async()=>{
  for (const evidence of [false,true]) {
    const env=setup();
    let requests=0;
    try {
      const {writeFileSync}=await import('node:fs');
      const turns=[];
      for (const n of [1,2,3]) {
        turns.push(()=>{requests++;return fauxAssistantMessage(fauxToolCall('todo_write',{items:[{text:'inspect '+n,status:'in_progress'}]}),{stopReason:'toolUse'});});
        if(evidence){writeFileSync(join(env.project,n+'.txt'),'fact '+n);turns.push(()=>{requests++;return fauxAssistantMessage(fauxToolCall('read',{path:n+'.txt'}),{stopReason:'toolUse'});});}
      }
      turns.push(()=>{requests++;return fauxAssistantMessage('complete');});
      env.faux.setResponses(turns);
      const {turn}=await env.engine.runToCompletion(env.conversation.id,{text:'inspect',access:'read'});
      assert.deepEqual([requests,turn.status],evidence?[7,'done']:[3,'aborted']);
    } finally {await close(env);}
  }
});


test('community-3 consecutive prose replans requested by Stop do not dispatch a fourth inference', async ()=>{
  const env=setup();
  let requests=0;
  try {
    const {approveHooks}=await import('../../src/chat/user-hooks.ts');
    const {writeFileSync}=await import('node:fs');
    const file=join(env.project,'request-evidence.cjs');
    writeFileSync(file,"process.stderr.write('provide evidence'); process.exitCode=2;");
    approveHooks(env.runtime,env.store,[],{hooks:{Stop:[{hooks:[{type:'command',command:`node "${file}"`}]}]}});
    env.faux.setResponses([1,2,3,4].map(n=>()=>{requests++;return fauxAssistantMessage('I will inspect material '+n);}));
    const {turn}=await env.engine.runToCompletion(env.conversation.id,{text:'plan',access:'edit'});
    assert.deepEqual([requests,turn.status],[3,'aborted']);
  } finally {await close(env);}
});

test('send rejects critically low disk before persisting input and reports capacity once writes can resume', async t => {
  const env = setup();
  const original = fs.statfsSync;
  let available = 4 * 1024 ** 2;
  const probe = t.mock.method(fs, 'statfsSync', (...args: Parameters<typeof fs.statfsSync>) => {
    if (args[0] === env.runtime) return { bavail: available, bsize: 1 };
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(env.engine.send(env.conversation.id, { text: '空间不足时不保存' }), /仅剩 4 MB.*释放空间/);
    assert.deepEqual(env.store.listTurns(env.conversation.id), []);
    assert.ok(env.events.some(event => event.type === 'disk_space' && event.payload.level === 'error'));
    available = 512 * 1024 ** 2;
    env.faux.setResponses([fauxAssistantMessage('已恢复。')]);
    const { turnId } = await env.engine.send(env.conversation.id, { text: '释放空间后重试' });
    const turn = await turnEnd(env.bus, turnId);
    assert.equal(turn.status, 'done');
    assert.equal(env.store.listTurns(env.conversation.id).length, 1);
    assert.ok(env.events.some(event => event.type === 'disk_space' && event.payload.level === 'warn'));
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
    await close(env);
  }
});

test('overnight continuation tolerates a first empty search without reusing the previous pause',async t=>{
  const env=setup(),clock=Date.now;
  let wait=0;
  t.mock.method(Date,'now',()=>clock()+wait);
  try{
    env.faux.setResponses(Array.from({length:3},()=>fauxAssistantMessage(fauxToolCall('ls',{path:'.'}),{stopReason:'toolUse'})));
    const {turn}=await env.engine.runToCompletion(env.conversation.id,{text:'inspect',access:'read'});
    assert.equal(turn.status,'aborted');
    wait=1619*60_000;
    env.faux.setResponses([fauxAssistantMessage(fauxToolCall('read',{path:'not-a-file-here'}),{stopReason:'toolUse'}),
      fauxAssistantMessage('The requested file is missing.')]);
    const finished=turnEnd(env.bus,turn.id,10000);
    await env.engine.continue(env.conversation.id,turn.id);
    const resumed=await finished;
    assert.equal(resumed.status,'done');
    assert.ok(blocksOf(resumed,'notice').some(b=>b.id.startsWith('notice:past-pause:')));
    assert.ok(!blocksOf(resumed,'notice').some(b=>b.id.startsWith('hook:loop:')));
  }finally{await close(env);}
});

test('handoff rejects stale previews, starts with ask permission, and keeps background outside the ledger',async()=>{
  const env=setup();
  try{
    const {engine,conversation,faux}=env;
    faux.setResponses([fauxAssistantMessage('Here is the first answer.')]);
    await engine.runToCompletion(conversation.id,{text:'Which version?',access:'read'});
    const previous=engine.handoff!(conversation.id);
    const initialCount=engine.listConversations().length;
    engine.updateConversation(conversation.id,{title:'updated'});
    assert.throws(()=>engine.continueInNew!(conversation.id,previous.stamp,previous.brief,null),/变化/);
    assert.equal(engine.listConversations().length,initialCount);
    const latest=engine.handoff!(conversation.id);
    const next=engine.continueInNew!(conversation.id,latest.stamp,latest.brief,null);
    assert.equal(next.project,conversation.project);
    assert.notEqual(next.id,conversation.id);
    assert.equal(next.permission,'ask');
    const snapshot=engine.getConversation(next.id);
    assert.deepEqual(snapshot.turns,[]);
    assert.ok(snapshot.handoffContext?.includes('Which version?'));
    assert.ok(!snapshot.handoffContext?.includes(conversation.id));
    assert.deepEqual(engine.ledger!(next.id,'GET',{}),[]);
    assert.equal(engine.getConversation(conversation.id).turns.length,1);
  }finally{await close(env);}
});
