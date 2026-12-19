/** Engine-level test for the turn-end verification check, driven by the faux provider. */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { subagentExtension } from '../../src/chat/subagents.ts';
import { disciplineExtension, VERIFICATION_NOTICE_ID } from '../../src/chat/discipline.ts';
import { VERIFY_GATE_NOTICE_ID } from '../../src/chat/verify-gate.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, PermissionMode, Turn, TurnBlock } from '../../src/chat/types.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-chat-engine-discipline-` + process.pid;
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

function setup(permission: PermissionMode, bulk = false) {
  const dir = join(root, `case-${++counter}`);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const runtime = join(dir, 'runtime');
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: bulk ? 0 : 5000, ...(bulk ? { minTokenSize: 500, maxTokenSize: 1000 } : {}), models: [{ id: 'faux-1', input: ['text'] }] });
  const bus = createEventBus();
  const store = openChatStore(runtime);
  const settings = defaultSettings();
  settings.engine.postEditTypeCheck = false;
  const engine = createChatEngine({ runtime, store, bus, models: catalog(faux), settings: () => settings,
    extensions: bulk ? [] : [subagentExtension({ throttleMs: 0 }), disciplineExtension()] });
  const conversation = engine.createConversation({ project, permission });
  return { runtime, settings, project, faux, bus, store, engine, conversation };
}

function turnEnd(bus: ReturnType<typeof createEventBus>, turnId: string): Promise<Turn> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error('timed out waiting for turn end')); }, 20000);
    const off = bus.subscribe((e: ChatEvent) => {
      if (e.type === 'turn' && e.turn.id === turnId && e.turn.status !== 'running') { clearTimeout(timer); off(); resolve(e.turn); }
    });
  });
}

const notice = (turn: Turn, id: string) => turn.blocks.find((b): b is Extract<TurnBlock, { kind: 'notice' }> => b.kind === 'notice' && b.id === id);
const texts = (turn: Turn) => turn.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : []));

test('an edit with no check gets one follow-up and the card says 未验证; the verify gate adds no notice below its threshold', async () => {
  const env = setup('auto-edit');
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'a.js', content: 'console.log(1)\n' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('改好了。'),
    fauxAssistantMessage('未验证：没有运行测试。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写 a.js' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  assert.match(notice(turn, VERIFICATION_NOTICE_ID)?.text ?? '', /^未验证：本轮改了 1 个文件/u);
  assert.equal(notice(turn, VERIFY_GATE_NOTICE_ID), undefined);
  assert.ok(texts(turn).some((t) => t.includes('未验证：没有运行测试')), 'the follow-up round ran');
  await env.engine.close(); env.store.db.close();
});

test('running the changed program after the edit counts as verification and needs no follow-up', async () => {
  const env = setup('full');
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  env.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('write', { path: 'a.js', content: 'console.log(41 + 1)\n' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall(shell, { command: `node a.js` }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('已验证：node a.js 输出 42。'),
  ]);
  const { turnId } = await env.engine.send(env.conversation.id, { text: '写 a.js 并运行' });
  const turn = await turnEnd(env.bus, turnId);
  assert.equal(turn.status, 'done');
  assert.match(notice(turn, VERIFICATION_NOTICE_ID)?.text ?? '', /^已验证：.*node a\.js/u);
  assert.equal(texts(turn).length, 1, 'no follow-up round');
  await env.engine.close(); env.store.db.close();
});

test('an unsupported completion claim gets one continuation and a visible list of remaining requirements', async () => {
  const env = setup('full');
  try {
    const pinned: string[] = [];
    env.faux.setResponses([0,1].map(() => context => {
      pinned.push(JSON.stringify(context.messages.at(-1)));
      return fauxAssistantMessage('全部完成');
    }));
    const {turnId} = await env.engine.send(env.conversation.id, {text:'Write A; write B'});
    const t = await turnEnd(env.bus, turnId);
    assert.equal(t.status,'incomplete'); assert.equal(pinned.length,2);
    assert.match(texts(t).at(-1) ?? '', /未验证/);
    for (const message of pinned) { assert.match(message, /<requirements>/); assert.match(message, /write B/); }
    assert.match(notice(t,'notice:requirements')?.text ?? '', /未验证.*Write A.*write B/u);
  } finally { await env.engine.close(); env.store.db.close(); }
});

test('regenerate, edit, switch and retract preserve branches and omit abandoned messages from the next request', async () => {
  const env = setup('full'); const id = env.conversation.id;
  try {
    const run = async (text: string) => { env.faux.setResponses([fauxAssistantMessage('reply')]); return (await env.engine.runToCompletion(id,{text})).turn; };
    const first = await run('original question'); const later = await run('old continuation');
    const contexts: string[] = [];
    env.faux.setResponses([ctx => { contexts.push(JSON.stringify(ctx.messages.filter(m => m.role === 'user').slice(0,-1))); return fauxAssistantMessage('replacement'); }]);
    const retry = await env.engine.messageAction!(id, {turnId:first.id,mode:'regenerate'}) as {newTurnId:string};
    await turnEnd(env.bus,retry.newTurnId);
    assert.equal(contexts[0].split('original question').length-1,1);
    assert.doesNotMatch(contexts[0],/old continuation/);
    env.faux.setResponses([fauxAssistantMessage('reply')]);
    const edit = await env.engine.messageAction!(id,{turnId:retry.newTurnId,mode:'edit',text:'edited question'}) as {newTurnId:string};
    await turnEnd(env.bus,edit.newTurnId);
    assert.deepEqual(env.engine.ledger!(id,'GET',{}).map(i=>i.text),['edited question']);
    await env.engine.messageAction!(id,{mode:'switch',turnId:first.id});
    assert.deepEqual(env.store.listTurns(id).map(t=>t.id),[first.id,later.id]);
    await env.engine.messageAction!(id,{mode:'retract',turnId:later.id});
    assert.deepEqual(env.store.listTurns(id).map(t=>t.id),[first.id]);
    await env.engine.messageAction!(id,{mode:'switch',turnId:later.id});
    assert.equal(env.store.listTurns(id).length,2);
  } finally { await env.engine.close(); env.store.db.close(); }
});
test('N04: partial numbered delivery from a real 28000-character text attachment remains open and resumes in place', async () => {
  const env = setup('full', true); const id = env.conversation.id;
  const rows = Array.from({length:100}, (_,i) => `[P${String(i+1).padStart(3,'0')}] ${'本段记录本地编辑校对样稿'.repeat(30).slice(0,277)}第${i+1}节`);
  const input = '请逐段校对全文，保留原段号，逐段返回校对后的正文。';
  writeFileSync(join(env.project,'长稿.txt'),rows.join('\n'));
  try {
    env.faux.setResponses([ctx => {
      assert.ok(JSON.stringify(ctx.messages).includes(rows[0]));
      return fauxAssistantMessage(rows.at(-1)!);
    }, fauxAssistantMessage('全部完成。[P001] 到 [P100] 已核对。')]);
    const sent = await env.engine.send(id,{text:input,attachments:[{kind:'file',path:'长稿.txt'}]});
    const partial = await turnEnd(env.bus,sent.turnId);
    assert.equal(partial.status, 'incomplete');
    const warning = notice(partial,'notice:paragraph-coverage')?.text ?? '';
    assert.match(warning,/1\/100/); assert.match(warning,/P001.*P099/);
    const item = env.engine.ledger!(id,'GET',{}).find(i=>i.kind === 'paragraph-coverage')!;
    assert.equal(item.status,'open'); assert.equal(item.sourceMessageId,sent.turnId);
    assert.throws(()=>env.engine.ledger!(id,'PATCH',{id:item.id,status:'done',evidence:'我已全部校对'}),/覆盖/);
    env.faux.setResponses([ctx=>{ assert.ok(JSON.stringify(ctx.messages.at(-2)).includes('P099') || JSON.stringify(ctx.messages.at(-1)).includes('P099')); return fauxAssistantMessage(rows.slice(0,-1).join('\n')); }]);
    // Reopen the pi session and change the file on disk. The accepted source is the original snapshot.
    await env.engine.close();
    writeFileSync(join(env.project,'长稿.txt'),'[P001] 文件后来改写');
    env.engine = createChatEngine({runtime:env.runtime,store:env.store,bus:env.bus,models:catalog(env.faux),settings:()=>env.settings});
    const again = await env.engine.continue(id); assert.equal(again.turnId,sent.turnId);
    const complete = await turnEnd(env.bus,again.turnId);
    assert.ok(texts(complete).some(t => t.includes(rows.at(-1)!)), 'previously delivered tail remains visible after reopening');
    assert.equal(complete.status, 'done');
    assert.match(notice(complete,'notice:paragraph-coverage')?.text ?? '',/100\/100/);
    assert.equal(env.engine.ledger!(id,'GET',{}).find(i=>i.id===item.id)?.status,'done');
    writeFileSync(join(env.project,'长稿.txt'),rows.join('\n'));
    env.faux.setResponses([fauxAssistantMessage('这篇稿件讨论本地编辑如何校对长稿。')]);
    const summary = await env.engine.send(id,{text:'请概括全文，给出一句摘要。',attachments:[{kind:'file',path:'长稿.txt'}]});
    const summaryTurn = await turnEnd(env.bus,summary.turnId);
    assert.equal(summaryTurn.status,'done'); assert.equal(summaryTurn.paragraphCoverage,undefined);
    assert.equal(notice(summaryTurn,'notice:paragraph-coverage'),undefined);
  } finally {await env.engine.close(); env.store.db.close();}
});
test('N04: inline proofreading distinguishes numbered text from model receipts and tool claims', async () => {
  const env = setup('full',true); const id=env.conversation.id;
  const prose=['[P01] 岸边的杨树已经抽出了新芽。','[P02] 天文台记录到一颗陌生的彗星。','[P03] 展厅里陈列着出土的青铜器。'];
  try {
    env.faux.setResponses([ctx=>{
      const key=JSON.stringify(ctx.messages.at(-1)).match(/[\da-f]{8}-[\da-f-]{27}/i)![0];
      return fauxAssistantMessage(fauxToolCall('ledger_update',{id:key,status:'done',evidence:'我已校对全文'}),{stopReason:'toolUse'});
    },fauxAssistantMessage(`${prose[0]}\n[P02] 已经核对完成。\n${prose[2]}`),fauxAssistantMessage('[P02] 展厅里陈列着出土的青铜器。')]);
    const {turn}=await env.engine.runToCompletion(id,{text:'逐段校对全文，请保留段落编号并给出正文。\n'+prose.join('\n')});
    assert.equal(turn.status,'incomplete'); assert.deepEqual(turn.paragraphCoverage?.[0].delivered,['P01','P03']);
    assert.match(notice(turn,'notice:paragraph-coverage')!.text,/缺段：P02。/);
    assert.ok(turn.blocks.some(b=>b.kind === 'tool' && b.name === 'ledger_update' && b.status === 'error'));
  } finally {await env.engine.close(); env.store.db.close();}
});

test('N04: unrequested output labels and ambiguous source labels yield distinct outcomes', async () => {
  const env=setup('full',true); const id=env.conversation.id;
  try {
    const source='\n[P01] 岸边的杨树抽出了新芽。\n[P01] 展厅里陈列着青铜器。';
    for(const instruction of ['请逐段校对全文，无需回传段号。','请按段落编号逐段校对全文，给我修改建议。']) {
      env.faux.setResponses([fauxAssistantMessage('建议调整用词。')]);
      const {turn}=await env.engine.runToCompletion(id,{text:instruction+source});
      assert.equal(turn.paragraphCoverage,undefined); assert.equal(turn.status,'done');
    }
    env.faux.setResponses([fauxAssistantMessage('段号有歧义。')]);
    const {turn}=await env.engine.runToCompletion(id,{text:'请逐段校对全文，保留段号返回每段正文。'+source});
    assert.equal(turn.status,'incomplete'); assert.match(notice(turn,'notice:paragraph-coverage')!.text,/无法核验.*重复/);
    assert.deepEqual(turn.paragraphCoverage?.[0].expected,[]);
    env.faux.setResponses([fauxAssistantMessage('请补充缺失的原稿。')]);
    const tail = await env.engine.runToCompletion(id,{text:'逐段校对全文，按原段号返回正文。范围 P01–P03。\n[P03] 展厅里陈列着青铜器。'});
    assert.equal(tail.turn.status,'incomplete'); assert.match(notice(tail.turn,'notice:paragraph-coverage')!.text,/首尾不一致/);

  } finally {await env.engine.close(); env.store.db.close();}
});
test('N04: truncated and mixed attachments cannot establish a complete source', async () => {
  const env=setup('full',true); const id=env.conversation.id;
  try {
    writeFileSync(join(env.project,'完整.txt'),'[P01] 岸边的杨树抽出了新芽。');
    writeFileSync(join(env.project,'超限.txt'),'[P01] '+ '合成原稿'.repeat(18000));
    for (const [paths, reason] of [[['超限.txt'], /完整可读/], [['完整.txt','超限.txt'],/多个可能/]] as const) {
      env.faux.setResponses([fauxAssistantMessage('[P01] 岸边的杨树抽出了新芽。')]);
      const { turnId }=await env.engine.send(id,{text:'请逐段校对全文，保留段号返回正文。',attachments:paths.map(path=>({kind:'file',path}))});
      const turn=await turnEnd(env.bus,turnId);
      assert.equal(turn.status,'incomplete'); assert.match(notice(turn,'notice:paragraph-coverage')!.text,reason);
      assert.deepEqual(turn.paragraphCoverage?.[0].expected,[]);
    }
  } finally {await env.engine.close(); env.store.db.close();}
});
test('B2: authorized file creation resumes once', async () => {
  const env = setup('auto-edit');
  const id = env.conversation.id;
  try {
    env.faux.setResponses([
      fauxAssistantMessage('下一步可以创建 receipt.txt。'),
      fauxAssistantMessage(fauxToolCall('write', { path: 'receipt.txt', content: 'ok' }), { stopReason: 'toolUse' }),
      () => fauxAssistantMessage(fauxToolCall('ledger_update', { id: env.engine.ledger!(id, 'GET', {})[0].id, status: 'done', evidence: 'write receipt.txt returned success' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('已写入 receipt.txt。'),
    ]);
    const result = await env.engine.runToCompletion(id, { text: '请创建 receipt.txt，写入 ok。' });
    assert.equal(readFileSync(join(env.project, 'receipt.txt'), 'utf8'), 'ok');
    assert.equal(result.turn.status, 'done');
    assert.equal(env.engine.ledger!(id, 'GET', {})[0].status, 'done');
  } finally { await env.engine.close(); env.store.db.close(); }
});

for (const [name, request, reply, expectedCalls, status] of [
  ['repeated handoff', '创建 a.txt', '下一步可以创建 a.txt。', 2, 'incomplete'],
  ['explicit pause', '创建 a.txt；先暂停', '下一步可以创建 a.txt。', 1, 'incomplete'],
  ['explanation only', '只解释如何创建 a.txt', '下一步可以创建 a.txt。', 1, 'done'],
  ['approval required', '创建 a.txt，等我确认后再操作', '下一步可以创建 a.txt。', 1, 'incomplete'],
  ['ordinary question', '创建 a.txt 有什么用？', '下一步可以创建 a.txt。', 1, 'done'],
  ['actual blocker', '创建 a.txt', '权限不足，无法访问目录。', 1, 'incomplete'],
] as const) {
  test(`B2: ${name}`, async () => {
    const env = setup('auto-edit');
    try {
      env.faux.setResponses(Array.from({length: expectedCalls}, () => fauxAssistantMessage(reply)));
      const { turn } = await env.engine.runToCompletion(env.conversation.id, { text: request });
      assert.equal(env.faux.state.callCount, expectedCalls);
      assert.equal(turn.status, status);
      assert.equal(env.engine.ledger!(env.conversation.id, 'GET', {})[0].status, 'open');
      if (status === 'incomplete') assert.match(notice(turn, 'notice:requirements')?.text ?? '', /a\.txt/);
    } finally { await env.engine.close(); env.store.db.close(); }
  });
}

test('B2: the budget gate can deny the single follow-up before dispatch', async () => {
  const env = setup('auto-edit');
  try {
    env.settings.engine.turnBudgetTokens = 1;
    env.faux.setResponses([fauxAssistantMessage('下一步可以创建 a.txt。')]);
    const {turnId} = await env.engine.send(env.conversation.id, { text: '创建 a.txt' });
    const ended = turnEnd(env.bus, turnId);
    const deadline = Date.now() + 5000;
    let approval;
    while (Date.now() < deadline) {
      approval = env.store.getTurn(turnId)?.blocks.find(b => b.kind === 'approval');
      if (approval) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(approval?.kind === 'approval');
    assert.equal(approval.toolName, 'turn_budget');
    assert.equal(approval.decision, 'pending');
    env.engine.resolveApproval(approval.approvalId, 'deny');
    assert.equal((await ended).status, 'aborted');
    assert.equal(env.faux.state.callCount, 1);
  } finally { await env.engine.close(); env.store.db.close(); }
});
