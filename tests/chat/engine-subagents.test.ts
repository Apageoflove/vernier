/** Engine-level tests for subagent file ownership and the verify gate, driven by the faux provider. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import { VERIFY_GATE_NOTICE_ID } from '../../src/chat/verify-gate.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { installedShellExecutor } from '../../src/execution/windows-shell.ts';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-chat-engine-subagents-` + process.pid;
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;

function catalog(faux: FauxProviderHandle): ModelCatalog {
  const info: ModelInfo = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime) => {
      const r = runtime as ModelRuntime;
      r.registerNativeProvider(faux.provider);
      return r.getModel('faux', 'faux-1');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}

function setup(desktop = false) {
  const dir = join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'faux-1', input: ['text'] }] });
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  if (desktop) settings.shell='powershell';
  const engine = createChatEngine({ desktopShell:desktop, interactiveShellApproval:desktop, runtime, store, bus, models: catalog(faux), settings: () => settings, extensions: [subagentExtension({ throttleMs: 0 })],
    childChecks:(_task,role)=>{
      if(role!=='verify')return;
      const names=['a','b','c'];
      const values=()=>names.map(name=>readFileSync(join(project,name+'.txt'),'utf8'));
      return {scope:project,revision:1,runner:'three-fixture-files',required:names,
        snapshot:()=>JSON.stringify(values()),run:async()=>({exit:0,skipped:0,checks:values().map((v,i)=>({id:names[i]!,ok:v===names[i]}))})};
    } });
  const conversation = engine.createConversation({ project, permission: desktop?'all':'auto-edit' });
  return { project, faux, bus, store, engine, conversation, settings };
}

function turnEnd(bus: ReturnType<typeof createEventBus>, turnId: string): Promise<Turn> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for turn end')); }, 20000);
    const off = bus.subscribe((e: ChatEvent) => {
      if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') { clearTimeout(timer); off(); resolve(e.turn); }
    });
  });
}

async function close(env: ReturnType<typeof setup>) { await env.engine.close(); env.store.db.close(); }

const threeWrites = () => fauxAssistantMessage([
  fauxToolCall('write', { path: 'a.txt', content: 'a' }),
  fauxToolCall('write', { path: 'b.txt', content: 'b' }),
  fauxToolCall('write', { path: 'c.txt', content: 'c' }),
], { stopReason: 'toolUse' });
const verifyCall = () => fauxAssistantMessage(fauxToolCall('Agent', {
  description: '验证改动', subagent_type: 'verify', goal: '三个文件都写好', task: '检查 a.txt、b.txt、c.txt 是否存在', done_means: '三个文件都存在且非空',
}), { stopReason: 'toolUse' });
const gateNotice = (turn: Turn) => turn.blocks.find((b): b is Extract<TurnBlock, { kind: 'notice' }> => b.kind === 'notice' && b.id === VERIFY_GATE_NOTICE_ID);

test('desktop verify uses the installed MXC under all permissions without an approval or workspace write access',
  {skip: !installedShellExecutor(), timeout: 30000}, async () => {
    const env = setup(true);
    try {
      for (const name of ['a','b','c']) writeFileSync(join(env.project,name+'.txt'),name);
      env.faux.setResponses([verifyCall(), fauxAssistantMessage(fauxToolCall('powershell', {
        command: "node -e \"const fs=require('fs');console.log(fs.readFileSync('a.txt','utf8'));try{fs.openSync('a.txt','r+');process.exit(2)}catch(e){console.log('contained-'+e.code)}\"",
      }), {stopReason:'toolUse'}), fauxAssistantMessage('RESULT: ISSUES\nChecked one file.'), fauxAssistantMessage('Done.')]);
      const {turnId} = await env.engine.send(env.conversation.id,{text:'独立核验项目'});
      const turn = await turnEnd(env.bus,turnId);
      assert.ok(!turn.blocks.some(b=>b.kind==='approval'));
      const child = turn.blocks.find(b=>b.kind==='subagent');
      const call = child?.childTurns.find(b=>b.kind==='tool' && b.name==='powershell');
      assert.ok(call?.kind==='tool' && call.status==='done',JSON.stringify(child?.childTurns??turn.blocks).slice(0,1200));
      assert.match(call.result??'', /a\s+contained-E(?:ACCES|PERM)/);
      assert.equal(readFileSync(join(env.project,'a.txt'),'utf8'),'a');
    } finally { await close(env); }
  });

test('a writer subagent cannot write outside its declared files', async () => {
  const env = setup();
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('Agent', { description: '写一个文件', subagent_type: 'implement', task: '写 owned.txt', done_means: 'owned.txt 内容为 ok', files: ['owned.txt'] }), { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('write', { path: join(env.project, 'outside.txt'), content: 'no' }), fauxToolCall('write', { path: join(env.project, 'owned.txt'), content: 'ok' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('RESULT: ISSUES\noutside.txt was denied'),
    fauxAssistantMessage('子代理只写了 owned.txt。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写文件' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  assert.equal(readFileSync(join(env.project, 'owned.txt'), 'utf8'), 'ok');
  assert.equal(existsSync(join(env.project, 'outside.txt')), false);
  const card = turn.blocks.find((b): b is Extract<TurnBlock, { kind: 'subagent' }> => b.kind === 'subagent');
  assert.ok(card);
  assert.deepEqual(card.delegation?.files, ['owned.txt']);
  const denied = card.childTurns.find((b) => b.kind === 'tool' && b.status === 'denied');
  assert.ok(denied && denied.kind === 'tool' && /文件归属限制/u.test(denied.result), JSON.stringify(card.childTurns.map((b) => b.kind === 'tool' ? [b.status, b.result] : b.kind)));
  assert.equal(gateNotice(turn), undefined, 'one changed file stays under the gate');
  await close(env);
});

test('the verify gate asks once and marks the turn unverified when the model ignores it', async () => {
  const env = setup();
  env.faux.setResponses([threeWrites(), fauxAssistantMessage('改好了。'), fauxAssistantMessage('我不运行验证。')]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写三个文件' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done', JSON.stringify(turn.blocks.filter((b) => b.kind === 'error')));
  assert.equal(turn.blocks.filter((b) => b.kind === 'change').length, 3);
  assert.match(gateNotice(turn)?.text ?? '', /^未验证：.*3 个文件.*verify 没有返回 PASS/u);
  assert.deepEqual(turn.blocks.filter((b) => b.kind === 'text').map((b) => b.kind === 'text' && b.text), ['改好了。', '我不运行验证。']);
  await close(env);
});

test('the verify gate is satisfied by a verify PASS run after the reminder', async () => {
  const env = setup();
  env.faux.setResponses([
    threeWrites(), fauxAssistantMessage('改好了。'),
    verifyCall(), fauxAssistantMessage('RESULT: PASS\nVERDICT: PASS\nCRITERIA:\n1. files exist | PASS'), fauxAssistantMessage('verify 通过，已完成。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写三个文件' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  const card = turn.blocks.find((b): b is Extract<TurnBlock, { kind: 'subagent' }> => b.kind === 'subagent');
  assert.equal(card?.agentType, 'verify');
  assert.equal(card?.verdict, 'PASS');
  assert.deepEqual(card?.hostReceipt?.checks,['a','b','c']);
  assert.match(gateNotice(turn)?.text ?? '', /^已验证/u);
  await close(env);
});

test('the verify gate stays silent when verify already passed or the change is small', async () => {
  const env = setup();
  env.faux.setResponses([threeWrites(), verifyCall(), fauxAssistantMessage('RESULT: PASS\nVERDICT: PASS\n请复核三个文件内容。'), fauxAssistantMessage('完成。')]);
  const first = await env.engine.send(env.conversation.id, { text: '写三个文件并验证' });
  const verified = await turnEnd(env.bus, first.turnId);
  assert.equal(verified.status, 'done');
  assert.equal(gateNotice(verified), undefined);
  env.faux.setResponses([fauxAssistantMessage(fauxToolCall('write', { path: 'd.txt', content: 'd' }), { stopReason: 'toolUse' }), fauxAssistantMessage('小改动。')]);
  const second = await env.engine.send(env.conversation.id, { text: '写一个文件' });
  const small = await turnEnd(env.bus, second.turnId);
  assert.equal(small.status, 'done');
  assert.equal(gateNotice(small), undefined);
  await close(env);
});

test('a writer subagent needs its own read before editing an owned file', async () => {
  const env = setup();
  const path = join(env.project, 'owned.txt');
  const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), {stopReason: 'toolUse'});
  try {
    env.faux.setResponses([
      call('write', {path, content:'old'}), call('read', {path}),
      call('Agent', {description:'update', subagent_type:'implement', task:'edit owned.txt', done_means:'updated', files:['owned.txt']}),
      call('edit', {path, edits:[{oldText:'old',newText:'blind'}]}), call('read', {path}),
      call('edit', {path, edits:[{oldText:'old',newText:'updated'}]}), fauxAssistantMessage('RESULT: PASS'), fauxAssistantMessage('done'),
    ]);
    const {turn} = await env.engine.runToCompletion(env.conversation.id, {text:'update owned file'});
    const card = turn.blocks.find(b => b.kind === 'subagent');
    assert.ok(card?.kind === 'subagent');
    const tools = card.childTurns.filter(b => b.kind === 'tool');
    assert.deepEqual(tools.map(b => b.status), ['denied','done','done']);
    assert.match(tools[0]!.result, /read/);
    assert.equal(readFileSync(path, 'utf8'), 'updated');
  } finally { await close(env); }
});

test('a length-limited PASS report remains visible but cannot satisfy the verify gate', async () => {
  const env = setup();
  const report = 'RESULT: PASS\nVERDICT: PASS\nCRITERIA:\n1. files';
  try {
    env.faux.setResponses([threeWrites(), fauxAssistantMessage('改好了。'), verifyCall(),
      fauxAssistantMessage(report, { stopReason: 'length' }), fauxAssistantMessage('验证中断。')]);
    const { turn } = await env.engine.runToCompletion(env.conversation.id, { text: '写三个文件并验证' });
    const card = turn.blocks.find(b => b.kind === 'subagent');
    assert.equal(card?.status, 'failed');
    assert.equal(card.verdict, undefined);
    assert.match(card.summary, /截断/u);
    assert.ok(card.childTurns.some(b => b.kind === 'text' && b.text === report));
    assert.match(gateNotice(turn)?.text ?? '', /^未验证/u);
  } finally { await close(env); }
});

test('real test edits expose skip and removed assertion locations for review', async () => {
  const env = setup();
  const path = join(env.project, 'value.test.js');
  const original = "test('value', () => {\n  assert.equal(value, 42);\n});\nimport test from 'node:test';\nimport assert from 'node:assert/strict';\nconst value = 42, ready = true;\n";
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const execute = () => execFileSync(process.execPath, ['--test', '--test-reporter=tap', path], {encoding:'utf8', env:childEnv});
  writeFileSync(path, original);
  const run = async (content: string, risky: boolean) => {
    env.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('read', {path}), {stopReason:'toolUse'}),
      fauxAssistantMessage(fauxToolCall('write', {path, content}), {stopReason:'toolUse'}),
      fauxAssistantMessage('已修改'), ...(risky ? [fauxAssistantMessage('待复核')] : []),
    ]);
    const {turn} = await env.engine.runToCompletion(env.conversation.id, {text:'修改 value.test.js'});
    assert.equal(turn.status, 'done');
    assert.equal(readFileSync(path, 'utf8'), content);
    return gateNotice(turn)?.text;
  };
  try {
    const strengthened = original.replace('});', '  assert.ok(ready);\n});');
    assert.equal(await run(strengthened, false), undefined);
    assert.match(execute(), /# pass 1/u);
    const warning = await run(strengthened.replace('test(', 'test.skip(').replace('  assert.equal(value, 42);\n', ''), true);
    assert.match(execute(), /# skipped 1/u);
    assert.match(warning ?? '', /value\.test\.js:1[^\n]*新增跳过/u);
    assert.match(warning ?? '', /value\.test\.js:2[^\n]*移除或修改断言/u);
  } finally { await close(env); }
});


function writerRequest(id: string, files: string[]) {
  return fauxToolCall('Agent', { description: id, subagent_type: 'implement', task: `Produce ${id} output`, done_means: `Output contains ${id}`, files }, { id });
}

for (const [label, first, second] of [
  ['identical', 'src/nested/shared.out', 'src/nested/shared.out'],
  ...(process.platform === 'win32' ? [['Windows alias', 'src/nested/shared.out', 'SRC\\Nested\\SHARED.OUT']] : []),
  ['ancestor first', 'src', 'src/nested/shared.out'],
  ['descendant first', 'src/nested/shared.out', 'src'],
  ['recursive glob and nested directory', 'src/**/*.out', 'src/nested'],
]) {
  test(`parallel Agent rejects ${label} ownership before launching the second writer`, async () => {
    const env = setup();
    try {
      const shared = join(env.project, 'src', 'nested', 'shared.out');
      const sentinel = join(env.project, 'protected.out');
      writeFileSync(sentinel, 'original');
      env.faux.setResponses([
        fauxAssistantMessage([writerRequest('first', [first]), writerRequest('second', [second, 'protected.out'])], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxToolCall('write', { path: sentinel, content: 'wrong' }), fauxToolCall('write', { path: shared, content: 'first' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('RESULT: PASS'), fauxAssistantMessage('done'),
      ]);
      const { turn } = await env.engine.runToCompletion(env.conversation.id, { text: 'Run both writers' });
      const cards = turn.blocks.filter(b => b.kind === 'subagent');
      const rejected = cards.find(b => b.description === 'second');
      assert.equal(rejected?.status, 'failed');
      assert.match(rejected.delegation?.rejected ?? '', /重叠/u);
      assert.deepEqual(rejected.childTurns, []);
      const winner = cards.find(b => b.description === 'first');
      assert.deepEqual(winner?.childTurns.filter(b => b.kind === 'tool').map(b => b.status), ['denied', 'done']);
      assert.equal(readFileSync(shared, 'utf8'), 'first');
      assert.equal(readFileSync(sentinel, 'utf8'), 'original');
    } finally { await close(env); }
  });
}

test('disjoint Agent writers both reach the model and produce their assigned outputs', async () => {
  const env = setup();
  const entered = new Set<string>();
  const both = Promise.withResolvers<void>();
  const timer = setTimeout(() => both.resolve(), 3500);
  let overlapped = true;
  const write: Extract<Parameters<typeof env.faux.setResponses>[0][number], Function> = async context => {
    const id = JSON.stringify(context.messages).includes('Produce left output') ? 'left' : 'right';
    entered.add(id);
    if (entered.size === 2) both.resolve();
    await both.promise;
    if (entered.size !== 2) overlapped = false;
    return fauxAssistantMessage(fauxToolCall('write', { path: `${id}.out`, content: id }), { stopReason: 'toolUse' });
  };
  try {
    env.faux.setResponses([
      fauxAssistantMessage(['left', 'right'].map(id => writerRequest(id, [`${id}.out`])), { stopReason: 'toolUse' }),
      write, write, fauxAssistantMessage('RESULT: PASS\n请回读输出文件。'), fauxAssistantMessage('RESULT: PASS\n请核对实际内容。'), fauxAssistantMessage('done'),
    ]);
    const { turn } = await env.engine.runToCompletion(env.conversation.id, { text: 'Run both writers' });
    assert.equal(entered.size, 2);
    assert.ok(overlapped);
    for (const id of entered) {
      const card = turn.blocks.find(b => b.kind === 'subagent' && b.description === id);
      assert.ok(card?.kind === 'subagent' && card.status === 'completed');
      assert.equal(readFileSync(join(env.project, `${id}.out`), 'utf8'), id);
    }
  } finally { clearTimeout(timer); await close(env); }
});
