/** Real engine and store, with only the provider replaced by an offline scripted one. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fauxAssistantMessage as answer, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { createChatEngine, type ChatEngineOptions } from '../../src/chat/engine.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import { safeDeliveryHistory, type ContinuationReservation } from '../../src/chat/delivery-checkpoint.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Keep every run in its own non-system temp directory and support a genuine engine restart. */
function fixture(t: TestContext, options: Partial<ChatEngineOptions> = {}, permission: 'auto-edit' | 'full' = 'auto-edit') {
  const root = mkdtempSync(join(tmpRoot, 'delivery-'));
  const project = join(root, 'project'), runtime = join(root, 'runtime');
  mkdirSync(project);
  const faux = fauxProvider({ provider: 'local', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'main', contextWindow: 128000, input: ['text'] }] });
  const info: ModelInfo = { id: 'local/main', label: 'Offline', providerId: 'local', source: 'custom',
    api: 'openai-completions', toolCall: true, reasoning: false, vision: false, contextWindow: 128000,
    maxOutputTokens: 4800, pricing: { prompt: 0, completion: 0 } };
  const models: ModelCatalog = {
    list: () => [info], get: id => id === info.id ? info : null, pick: () => info, refresh: async () => [info],
    register: async target => {
      const rt = target as ModelRuntime;
      rt.registerNativeProvider(faux.provider);
      return rt.getModel('local', 'main');
    }, listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  const settings = defaultSettings();
  settings.engine.postEditTypeCheck = false;
  let store = openChatStore(runtime);
  const open = () => createChatEngine({ runtime, store, bus: createEventBus(), settings: () => settings, models, extensions: [], ...options });
  let engine = open();
  const { id } = engine.createConversation({ project, modelId: info.id, permission });
  const close = async () => { await engine.close(); store.db.close(); };
  t.after(close);
  return { id, project, faux, settings, get engine() { return engine; }, get store() { return store; },
    async restart() { await close(); store = openChatStore(runtime); engine = open(); },
    run: async (text: string, access: 'edit' | 'read' = 'edit') =>
      (await engine.runToCompletion(id, { text, access, launch: { triggerKind: 'manual' } })).turn,
    checkpoint: (turn: Turn) => store.getState<any>(`delivery:${id}:${turn.id}`),
  };
}

/** A simulated response still enters the real Pi write tool and the real file tracker. */
const write = (path: string, content: string) => answer(fauxToolCall('write', { path, content }), { stopReason: 'toolUse' });
/** An edit to an existing file needs a real read in the same tool session. */
const read = (path: string) => answer(fauxToolCall('read', { path }), { stopReason: 'toolUse' });
const notices = (turn: Turn) => turn.blocks.flatMap(b => b.kind === 'notice' ? [b.text] : []).join('\n');
const both = '新建 result.mjs 和 result.test.mjs';

test('共享额度和显式续写许可取交，预检不扣款，主线与工具回合各只留一笔', async t => {
  for (const mode of ['budget-only', 'other-model', 'callback-denied', 'exhausted', 'mismatch', 'race', 'allow']) {
    const scope = randomUUID();
    const grant = { id: randomUUID(), scope, until: Date.now()+60000, requests: mode === 'exhausted' ? 1 : 3,
      tokens: 600000, microUSD: 0, main: { requests: 0, tokens: 0, microUSD: 0 }, models: ['local/main'],
      terms: [{ provider: 'local', id: 'main', served: 'host/main', nanoUSDPerToken: 0 }],
      continuationModel: mode === 'budget-only' ? undefined : mode === 'other-model' ? 'local/other' : 'local/main' };
    let callbacks = 0;
    const f = fixture(t, { requestGrant: grant, reserveContinuation: () => {
      callbacks++;
      if (mode === 'race') f.store.db.prepare('UPDATE request_limits SET frozen=1 WHERE id=?').run(grant.id);
      return mode !== 'callback-denied';
    } });
    const replies = [answer('已阅读', { stopReason: 'length' }), write('result.mjs','export {};'), answer('文件已写入')];
    f.faux.setResponses(replies.map(msg => ({ ...msg, responseModel: mode === 'mismatch' ? 'host/wrong' : 'host/main' })));
    const {turnId} = await f.engine.send(f.id, { text: '新建 result.mjs。备注 requestGrant 允许续写', requestId: scope });
    assert.ok(f.engine.isBusy);
    for(let i=0;i<500 && f.engine.isBusy(f.id);i++) await delay(10);
    assert.equal(f.engine.isBusy(f.id),false,mode);
    const turn = f.store.getTurn(turnId)!;
    const allowed = mode === 'allow';
    assert.equal(f.faux.state.callCount, allowed ? 3 : 1, mode);
    assert.equal(turn.status === 'done', allowed, mode + ' ' + notices(turn));
    assert.equal(callbacks, ['allow','callback-denied','race'].includes(mode) ? 1 : 0, mode);
    assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM request_charges').get()!.n, f.faux.state.callCount);
    if (allowed) {
      assert.equal(f.checkpoint(turn).attempts, 1);
      assert.equal(readFileSync(join(f.project,'result.mjs'),'utf8'), 'export {};');
    }
  }
});

test('未交付不能签收，未授权不追问，检查点跨重启保留修订且不写需求正文', async t => {
  const f = fixture(t);
  f.faux.setResponses([answer('已完成'), answer('意外重复')]);
  const turn = await f.run(both + '。备注 SECRET-SENTINEL');
  assert.equal(turn.status, 'incomplete');
  assert.equal(f.faux.state.callCount, 1);
  assert.match(notices(turn), /result\.mjs/);
  assert.match(notices(turn), /result\.test\.mjs/);
  const saved = f.checkpoint(turn);
  assert.equal(saved.revision, 1);
  assert.equal(saved.attempts, 0);
  assert.match(saved.inputDigest, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(saved), /SECRET-SENTINEL/);
  await f.restart();
  assert.deepEqual(f.checkpoint(turn), saved);
  assert.equal(f.store.getTurn(turn.id)?.status, 'incomplete');
});

test('已有文件不改或改回原文均为未完成，实际改动才能交付', async t => {
  const f = fixture(t);
  const path = join(f.project, 'a.txt');
  writeFileSync(path, 'old');
  f.faux.setResponses([answer('OK'), read('a.txt'), write('a.txt', 'old'), answer('OK'), read('a.txt'), write('a.txt', 'new'), answer('OK')]);
  const turn = await f.run('修改 a.txt');
  assert.equal(turn.status, 'incomplete');
  assert.match(notices(turn), /未修改/);
  assert.equal((await f.run('修改 a.txt')).status, 'incomplete');
  assert.equal((await f.run('修改 a.txt')).status, 'done');
  assert.equal(readFileSync(path, 'utf8'), 'new');
});

test('询问、只读说明、源文件引用不生成虚假交付项，明确写入遇只读权限则挂起', async t => {
  const f = fixture(t);
  f.faux.setResponses([answer('说明'), answer('原理'), answer('无法修改')]);
  for (const text of ['如何修改 src/a.ts？', '只读分析 src/a.ts，解释新建 b.ts 的做法']) {
    const turn = await f.run(text);
    assert.equal(turn.status, 'done');
    assert.equal(f.checkpoint(turn), null);
  }
  const blocked = await f.run('新建 result.mjs', 'read');
  assert.equal(blocked.status, 'incomplete');
  assert.match(notices(blocked), /权限|只读/);
});

test('产物存在但只口头声称通过指定检查不得签收', async t => {
  const f = fixture(t);
  f.faux.setResponses([write('a.test.mjs', 'export {};'), answer('node --test a.test.mjs 通过')]);
  const turn = await f.run('新建 a.test.mjs。运行 node --test a.test.mjs');
  assert.equal(turn.status, 'incomplete');
  assert.match(notices(turn), /检查.*未验证/);
});

test('乙项目：只读 explore 结束后主轮 4800 截断，按剩余清单两次预留并交付，不再派发专家', async t => {
  const reservations: ContinuationReservation[] = [];
  const f = fixture(t, { extensions: [subagentExtension()], reserveContinuation: request => {
    reservations.push(request);
    return true;
  } });
  f.settings.engine.turnBudgetTokens = 200000;
  f.store.setState('chat:expert-route-mode', 'auto');
  f.store.setState('chat:expert-token-limit', 8192);
  const tool = fauxToolCall('Agent', { subagent_type: 'explore', description: '只读探索', prompt: '只读定位源文件' });
  f.faux.setResponses([answer(tool, { stopReason: 'toolUse' }), answer('只读结束'), answer('已探索', { stopReason: 'length' }),
    write('result.mjs', 'export const a = 1;'), answer('第一步', { stopReason: 'length' }),
    write('result.test.mjs', "import './result.mjs';"), answer('两个文件已写入')]);
  const turn = await f.run(both);
  assert.equal(turn.status, 'done', notices(turn));
  assert.equal(turn.blocks.filter(b => b.kind === 'subagent' && b.agentType === 'explore' && b.status === 'completed').length, 1);
  assert.deepEqual(reservations.map(r => [r.attempt, r.conversationId, r.turnId, r.modelId, r.maxOutputTokens]),
    [[1, f.id, turn.id, 'local/main', 4800], [2, f.id, turn.id, 'local/main', 4800]]);
  assert.equal(f.checkpoint(turn).attempts, 2);
  assert.deepEqual(f.checkpoint(turn).pending, []);
  assert.equal(f.store.listTurns(f.id).length, 1);
  assert.equal(f.faux.state.callCount, 7);
  assert.equal(readFileSync(join(f.project, 'result.mjs'), 'utf8'), 'export const a = 1;');
  assert.equal(readFileSync(join(f.project, 'result.test.mjs'), 'utf8'), "import './result.mjs';");
});

test('缺交付的正常结束也只可有界追补，第二次截断无进展立刻停下', async t => {
  const f = fixture(t, { reserveContinuation: () => true });
  f.settings.engine.turnBudgetTokens = 200000;
  f.faux.setResponses([answer('OK'), answer('无新进展', { stopReason: 'length' }), answer('意外请求')]);
  const turn = await f.run(both);
  assert.equal(turn.status, 'incomplete');
  assert.equal(f.faux.state.callCount, 2);
  assert.match(notices(turn), /无进展/);
  assert.equal(f.checkpoint(turn).attempts, 1);
});

test('预留失败、回调错误、无宿主授权和剩余额度不足均不重发', async t => {
  for (const kind of ['deny', 'throw', 'absent', 'low'] as const) {
    let calls = 0;
    const f = fixture(t, { reserveContinuation: kind === 'absent' ? undefined : () => {
      calls++;
      if (kind === 'throw') throw Error('SECRET-CALLBACK');
      return kind === 'low';
    } });
    f.settings.engine.turnBudgetTokens = kind === 'low' ? 100 : 200000;
    f.faux.setResponses([answer('截断', { stopReason: 'length' }), answer('意外请求')]);
    const turn = await f.run(both);
    assert.equal(turn.status, 'incomplete');
    assert.equal(f.faux.state.callCount, 1);
    assert.equal(calls, ['deny', 'throw'].includes(kind) ? 1 : 0);
    assert.doesNotMatch(notices(turn), /SECRET-CALLBACK/);
    assert.equal(f.checkpoint(turn).attempts, 0);
  }
});

test('工具拒绝后禁止自动接力', async t => {
  let calls = 0;
  const f = fixture(t, { reserveContinuation: () => { calls++; return true; } });
  f.settings.engine.turnBudgetTokens = 200000;
  writeFileSync(join(f.project, 'a.txt'), 'protected');
  f.faux.setResponses([write('a.txt', 'refused'), answer('不能写', { stopReason: 'length' }), answer('意外请求')]);
  const turn = await f.run('修改 a.txt');
  assert.equal(turn.status, 'incomplete');
  assert.equal(calls, 0);
  assert.equal(f.faux.state.callCount, 2);
  assert.equal(readFileSync(join(f.project, 'a.txt'), 'utf8'), 'protected');
});

test('拒绝重复、乱序、孤立、缺失、错误及含图的工具回执', () => {
  const call = { role: 'assistant', content: [{ type: 'toolCall', id: '1', name: 'write' }] };
  const receipt = { role: 'toolResult', toolCallId: '1', toolName: 'write' };
  assert.equal(safeDeliveryHistory([call, receipt]), true);
  for (const messages of [[call], [receipt], [receipt, call], [call, call, receipt], [call, receipt, receipt],
    [call, { ...receipt, isError: true }], [call, { ...receipt, content: [{ type: 'image' }] }]]) {
    assert.equal(safeDeliveryHistory(messages), false);
  }
});

test('续写阶段拒绝覆盖已交付结果，不能仅靠提示词去重', async t => {
  const f = fixture(t, { reserveContinuation: () => true });
  f.settings.engine.turnBudgetTokens = 200000;
  f.faux.setResponses([write('result.mjs', 'keep'), answer('截断', { stopReason: 'length' }),
    read('result.mjs'), write('result.mjs', 'wrong'), answer('结束')]);
  const turn = await f.run(both);
  assert.equal(turn.status, 'incomplete');
  assert.equal(readFileSync(join(f.project, 'result.mjs'), 'utf8'), 'keep');
  assert.equal(f.checkpoint(turn).attempts, 1);
});

test('重启后在同一轮手动恢复只补缺件，已交付文件保留原始基线', async t => {
  const f = fixture(t);
  f.faux.setResponses([write('result.mjs', 'one'), answer('截断', { stopReason: 'length' })]);
  const first = await f.run(both);
  assert.deepEqual(f.checkpoint(first).pending, [1]);
  await f.restart();
  f.faux.setResponses([write('result.test.mjs', 'two'), answer('OK')]);
  await f.engine.continue(f.id, first.id);
  assert.ok(f.engine.isBusy);
  for (let i = 0; i < 300 && f.engine.isBusy(f.id); i++) await delay(20);
  const final = f.store.getTurn(first.id)!;
  assert.equal(final.status, 'done', notices(final));
  assert.deepEqual(f.checkpoint(final).pending, []);
  assert.equal(f.checkpoint(final).attempts, 0);
  assert.equal(readFileSync(join(f.project, 'result.mjs'), 'utf8'), 'one');
  assert.doesNotMatch(notices(final), /交付未完成|模型输出因长度限制被截断/);
});

test('实跑指定命令能签收，实跑后改写文件会使回执失效', async t => {
  const f = fixture(t, {}, 'full');
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  f.settings.shell = shell;
  const check = (file: string) => answer(fauxToolCall(shell, { command: 'node --test ' + file }), { stopReason: 'toolUse' });
  for (const changed of [false, true]) {
    const file = changed ? 'stale.test.mjs' : 'fresh.test.mjs';
    f.faux.setResponses([write(file, "import test from 'node:test'; test('works',()=>{});"), check(file),
      ...(changed ? [read(file), write(file, 'throw Error()')] : []), answer('OK')]);
    const turn = await f.run(`新建 ${file}。运行 node --test ${file}`);
    assert.ok(turn.blocks.some(b => b.kind === 'tool' && b.name === shell && b.status === 'done'), notices(turn));
    assert.equal(turn.status, changed ? 'incomplete' : 'done', notices(turn));
    if (changed) assert.match(notices(turn), /检查.*过期/);
  }
});

test('保留编号任务规格，不能把必交文件当稿件截掉，源文件只作输入', async t => {
  const f = fixture(t);
  writeFileSync(join(f.project, 'base.mjs'), 'original');
  f.faux.setResponses([answer('OK')]);
  const turn = await f.run('任务规格：\n1. 只读 base.mjs。\n2. 新建 result.mjs。\n3. 新建 result.test.mjs。\n4. 运行 node --test result.test.mjs。');
  assert.equal(turn.status, 'incomplete');
  assert.equal(f.checkpoint(turn).files.length, 2);
  assert.equal(f.checkpoint(turn).checks.length, 1);
  assert.doesNotMatch(notices(turn).split('交付未完成：').at(-1)!, /base\.mjs/);
});

test('受管 B2 也须同时满足两份许可，拒绝时挂起，通过时最多追问一次', async t => {
  for (const mode of ['no-grant-permit','no-host-permit','approved']) {
    const scope = randomUUID();
    const f = fixture(t, { requestGrant: { id: randomUUID(), scope, until: Date.now()+60000,
      requests: 4, tokens: 600000, microUSD: 0, main:{requests:0,tokens:0,microUSD:0}, models:['local/main'],
      terms:[{provider:'local',id:'main',served:'host/main',nanoUSDPerToken:0}],
      continuationModel: mode === 'no-grant-permit' ? undefined : 'local/main' },
      reserveContinuation: () => mode !== 'no-host-permit' });
    const handoff = {...answer('下一步可以创建 a.txt。'),responseModel:'host/main'};
    f.faux.setResponses([handoff,handoff,handoff]);
    const {turnId} = await f.engine.send(f.id,{text:'创建 a.txt',requestId:scope});
    assert.ok(f.engine.isBusy);
    for(let i=0;i<500 && f.engine.isBusy(f.id);i++) await delay(10);
    const turn = f.store.getTurn(turnId)!;
    assert.equal(turn.status,'incomplete',mode);
    assert.equal(f.faux.state.callCount, mode === 'approved' ? 2 : 1,mode);
    assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM request_charges').get()!.n, f.faux.state.callCount);
    if (mode==='approved') assert.equal(f.checkpoint(turn).legacyFollowUp,true);
  }
});

test('B2 正常推诿保留一次旧追问，即使已配置预留也不叠加新续写', async t => {
  let reserved = 0;
  const f = fixture(t, { reserveContinuation: () => { reserved++; return true; } });
  f.faux.setResponses([answer('下一步可以创建 a.txt。'), answer('下一步可以创建 a.txt。'), answer('意外续写')]);
  const turn = await f.run('创建 a.txt');
  assert.equal(turn.status, 'incomplete');
  assert.equal(f.faux.state.callCount, 2);
  assert.equal(reserved, 0);
  assert.equal(f.checkpoint(turn).attempts, 0);
});

test('需求被撤销或修订不能触发原任务的续写或 B2，旧版本不能签收', async t => {
  for (const dropped of [true, false]) {
    let reserved = 0;
    const f = fixture(t, { reserveContinuation: () => { reserved++; return true; } });
    f.faux.setResponses([() => {
      const item = f.engine.ledger!(f.id, 'GET', {})[0]!;
      f.engine.ledger!(f.id, 'PATCH', { id: item.id, ...(dropped ? { status: 'dropped-by-user' } : { text: '创建 b.txt' }) });
      return answer('下一步可以创建 a.txt。');
    }, answer('意外续写')]);
    const turn = await f.run('创建 a.txt');
    assert.equal(turn.status, 'incomplete');
    assert.equal(f.faux.state.callCount, 1);
    assert.equal(reserved, 0);
    assert.match(notices(turn), /修订|撤销/);
  }
});

test('旧追问不能重发已拒绝的写入、权限不足请求或长度截断', async t => {
  const f = fixture(t);
  f.faux.setResponses([answer('下一步可以创建 a.txt。', { stopReason: 'length' }), answer('意外续写')]);
  const turn = await f.run('创建 a.txt');
  assert.equal(turn.status, 'incomplete');
  assert.equal(f.faux.state.callCount, 1);
  f.engine.updateConversation(f.id, { permission: 'ask' });
  f.faux.setResponses([answer('下一步可以创建 a.txt。'), answer('意外续写')]);
  const count = f.faux.state.callCount;
  assert.equal((await f.run('创建 a.txt')).status, 'incomplete');
  assert.equal(f.faux.state.callCount - count, 1);
});

test('每次续写均有进展也只允许两次，余下缺项仍需明示', async t => {
  const f = fixture(t, { reserveContinuation: () => true });
  f.settings.engine.turnBudgetTokens = 200000;
  f.faux.setResponses([answer('第一段', { stopReason: 'length' }), write('a.txt', 'a'), answer('第二段', { stopReason: 'length' }),
    write('b.txt', 'b'), answer('第三段', { stopReason: 'length' }), answer('意外续写')]);
  const turn = await f.run('新建 a.txt 和 b.txt 和 c.txt');
  assert.equal(turn.status, 'incomplete');
  assert.equal(f.checkpoint(turn).attempts, 2);
  assert.deepEqual(f.checkpoint(turn).pending, [2]);
  assert.equal(f.faux.state.callCount, 5);
  assert.match(notices(turn), /c\.txt/);
});

test('恢复后已交付文件被外部修改或检查点损坏时，不得签收或新起基线', async t => {
  for (const damaged of [false, true]) {
    const f = fixture(t);
    f.faux.setResponses([write('result.mjs', 'one'), answer('截断', { stopReason: 'length' })]);
    const turn = await f.run(both);
    const saved = f.checkpoint(turn);
    if (damaged) f.store.setState(`delivery:${f.id}:${turn.id}`, { inputDigest: saved.inputDigest, revision: 1 });
    else writeFileSync(join(f.project, 'result.mjs'), 'manual');
    await f.restart();
    f.faux.setResponses([answer('OK')]);
    await f.engine.continue(f.id, turn.id);
    assert.ok(f.engine.isBusy);
    for (let i = 0; i < 300 && f.engine.isBusy(f.id); i++) await delay(20);
    const final = f.store.getTurn(turn.id)!;
    assert.equal(final.status, 'incomplete', notices(final));
    assert.match(notices(final), /检查点|已变化/);
    assert.equal(f.checkpoint(final).inputDigest, saved.inputDigest);
  }
});

test('合法读文件引用不作改动要求，真实已写入时不因口头完成再追问', async t => {
  const f = fixture(t);
  writeFileSync(join(f.project, 'base.mjs'), 'source');
  f.faux.setResponses([write('result.mjs', 'target'), answer('已完成'), answer('不应再请求')]);
  const turn = await f.run('根据 base.mjs 新建 result.mjs');
  assert.equal(turn.status, 'done', notices(turn));
  assert.equal(f.faux.state.callCount, 2);
  assert.equal(f.checkpoint(turn).files.length, 1);
});

test('只读探索的来源不承担交付，明确要求写入文件时仍须核实', async t => {
  const f = fixture(t);
  f.faux.setResponses([answer('OK')]);
  const turn = await f.run('只读分析 base.mjs，然后创建 result.mjs 和 result.test.mjs。');
  assert.equal(turn.status, 'incomplete');
  assert.equal(f.checkpoint(turn).files.length, 2);
});

test('standalone file delivery accepts only a matching host receipt for a plain request', async t => {
  for (const text of ['Write one sample file output.txt.', '请新建 output.txt', 'Create output.txt', '写入 output.txt']) {
    const f = fixture(t, {intentPolicy: 'versioned'});
    f.faux.setResponses([write('output.txt','example'), answer('File saved.')]);
    const turn = await f.run(text);
    assert.equal(readFileSync(join(f.project,'output.txt'),'utf8'),'example');
    assert.equal(turn.status,'done',text+' '+turn.error+' '+notices(turn));
    assert.equal(turn.assessment?.verification,'verified');
    assert.match(f.engine.ledger!(f.id,'GET',{})[0]!.evidence,/文件写入回执/);
  }
});

test('a file receipt cannot close a wrong file, missing write, extra step or content constraint', async t => {
  for (const [text,file] of [
    ['新建 output.txt','other.txt'], ['新建 output.txt',''],
    ['新建 output.txt 并测试','output.txt'], ['写入 output.txt，必须包含 orange','output.txt'],
    ['Write output.txt and run a test.','output.txt'],
  ] as const) {
    const f = fixture(t, {intentPolicy: 'versioned'});
    f.faux.setResponses([...(file ? [write(file,'example')] : []),answer('File saved.'),answer('File saved.')]);
    const turn = await f.run(text);
    assert.notEqual(turn.assessment?.verification,'verified',text);
    assert.ok(!f.engine.ledger!(f.id,'GET',{}).some(r=>r.status==='done'),text);
  }
});
