/** Verify the conversation status view over persisted turns and an offline engine stream. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type TranscriptContext } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, loadSettings, openChatStore } from '../../src/chat/store.ts';
import type { Conversation, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const stamp = '2026-12-10T08:00:00.000Z';

/** Use an isolated runtime and Pi's in-process provider without network access. */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpRoot, 'conversation-status-'));
  const project = join(dir, 'project');
  const runtime = join(dir, 'runtime');
  mkdirSync(project);
  writeFileSync(join(project, 'fixture.txt'), 'offline tool evidence');
  const store = openChatStore(runtime);
  const bus = createEventBus();
  const settings = loadSettings(runtime, bus);
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000, models: [{ id: 'status', contextWindow: 128000 }] });
  const info: ModelInfo = { id: 'fake/status', label: 'Status', source: 'custom', providerId: 'fake', api: 'openai-completions',
    toolCall: true, reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const models: ModelCatalog = {
    list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async (rt) => { assert.ok(rt instanceof ModelRuntime); rt.registerNativeProvider(faux.provider); return rt.getModel('fake', 'status'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  let engine: ReturnType<typeof createChatEngine> | undefined;
  t.after(async () => {
    await engine?.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    bus, faux, project, settings, store,
    start: (options: Partial<Parameters<typeof createChatEngine>[0]> = {}) =>
      engine = createChatEngine({ runtime, store, bus, models, settings: settings.get, ...options }),
  };
}

/** Seed the stored shape from before the feature existed. */
function seedConversation(f: ReturnType<typeof fixture>, id: string, lastStatus: Conversation['lastStatus'] = 'idle') {
  f.store.saveConversation({ id, lastStatus, project: f.project, title: id, modelId: null, mode: 'chat',
    permission: 'ask', thinking: 'medium', origin: 'user', pinned: false, archived: false, unread: true, createdAt: stamp, updatedAt: stamp });
}

/** Save visible and hidden history in transcript order, which can differ from timestamp order. */
function seedTurn(f: ReturnType<typeof fixture>, conversationId: string, suffix: string, patch: Partial<Turn> = {}) {
  f.store.saveTurn({ id: `${conversationId}-${suffix}`, conversationId, userText: 'fixture', status: 'done',
    attachments: [], modelId: null, blocks: [], usage: null, startedAt: stamp, endedAt: stamp, undone: false, ...patch });
}

test('bootstrap derives status from the newest visible stored turn, including recovered history', t => {
  const f = fixture(t);
  const expectIdle: Array<[string, Partial<Turn>]> = [
    ['incomplete', { status: 'incomplete' }],
    ['aborted', { status: 'aborted' }],
    ['unconfirmed', { outcome: 'unconfirmed' }],
    ['unverified', { verification: { state: 'unverified', checks: [] } }],
    ['failed-check', { verification: { state: 'failed', checks: [] } }],
    ['undone', { undone: true }],
  ];
  for (const [id, patch] of expectIdle) {
    seedConversation(f, id);
    seedTurn(f, id, 'older');
    seedTurn(f, id, 'latest', { startedAt: '2026-12-09T08:00:00.000Z', ...patch });
    seedTurn(f, id, 'hidden', { hidden: true });
  }
  seedConversation(f, 'completed');
  seedTurn(f, 'completed', 'visible');
  seedTurn(f, 'completed', 'hidden', { status: 'incomplete', hidden: true });
  seedConversation(f, 'empty');
  seedConversation(f, 'errored', 'error');
  seedTurn(f, 'errored', 'visible', { status: 'error' });
  seedConversation(f, 'recovered', 'awaiting-answer');
  seedTurn(f, 'recovered', 'older');
  seedTurn(f, 'recovered', 'running', { status: 'running', endedAt: null, blocks: [
    { kind: 'question', id: 'q', questionId: 'old-question', question: 'still here?' },
  ] });
  f.settings.update({ features: { conversationStatus: true } });
  const engine = f.start();

  const byId = new Map(engine.listConversations().map(c => [c.id, c]));
  for (const id of [...expectIdle.map(([id]) => id), 'recovered', 'empty']) {
    assert.deepEqual(byId.get(id)?.statusView, { kind: 'idle' }, id);
  }
  assert.deepEqual(byId.get('completed')?.statusView, { kind: 'done' });
  assert.deepEqual(byId.get('errored')?.statusView, { kind: 'error' });
  assert.equal(f.store.getConversation('recovered')?.lastStatus, 'idle');
  assert.equal(f.store.getTurn('recovered-running')?.status, 'aborted');
  assert.equal(f.store.getConversation('completed')?.statusView, undefined);
  for (const [id, c] of byId) assert.deepEqual(engine.getConversation(id).conversation.statusView, c.statusView, id);
});

test('reading and renaming a finished conversation return and stream the same opt-in status', t => {
  const f = fixture(t);
  seedConversation(f, 'legacy');
  seedTurn(f, 'legacy', 'done');
  const engine = f.start();
  assert.equal(engine.listConversations()[0]?.statusView, undefined);
  assert.equal(engine.getConversation('legacy').conversation.statusView, undefined);

  f.settings.update({ features: { conversationStatus: true } });
  const marked = engine.updateConversation('legacy', { unread: false });
  const renamed = engine.updateConversation('legacy', { title: '已改名' });
  assert.equal(marked.unread, false);
  assert.equal(renamed.title, '已改名');
  for (const c of [marked, renamed, engine.listConversations()[0], engine.getConversation('legacy').conversation]) {
    assert.deepEqual(c?.statusView, { kind: 'done' });
    assert.equal(c?.lastStatus, 'idle');
  }
  const enabledEvents = f.bus.since(0).flatMap(e => e.type === 'conversation' ? [e.conversation] : []);
  assert.deepEqual(enabledEvents, [marked, renamed]);
  assert.equal(f.store.getConversation('legacy')?.statusView, undefined);

  f.settings.update({ features: { conversationStatus: false } });
  const final = engine.updateConversation('legacy', { title: '关闭后' });
  assert.equal(final.statusView, undefined);
  assert.equal(engine.listConversations()[0]?.statusView, undefined);
  assert.deepEqual(engine.getConversation('legacy').conversation, final);
  const event = f.bus.since(0).at(-1);
  assert.equal(event?.type, 'conversation');
  assert.deepEqual(event.conversation, final);
});

test('stream projects running, approvals, questions and completion without changing legacy fields', async t => {
  const f = fixture(t);
  f.settings.update({ features: { conversationStatus: true } });
  const engine = f.start();
  const c = engine.createConversation({ project: f.project, modelId: 'fake/status', permission: 'ask' });
  assert.deepEqual(c.statusView, { kind: 'idle' });
  f.faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('write', { path: 'pending.txt', content: 'requires approval' }),
      fauxToolCall('ask_user', { question: '继续吗？' }),
    ], { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('read', { path: 'fixture.txt' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('已读取。'), fauxAssistantMessage('已读取。'),
  ]);
  const { turnId } = await engine.send(c.id, { text: '检查 fixture.txt' });
  const views = () => f.bus.since(0).flatMap(e => e.type === 'conversation' && e.conversation.id === c.id ? [e.conversation] : []);
  // Pi prepares guarded tool calls before executing the question from the same batch.
  await t.waitFor(() => assert.equal(views().at(-1)?.statusView?.kind, 'awaiting-approval'), { timeout: 25000 });
  assert.ok(views().some(view => view.statusView?.kind === 'running'));
  const approvalView = views().at(-1)?.statusView;
  assert.ok(approvalView?.kind === 'awaiting-approval');
  const [approval] = approvalView.decisions;
  assert.deepEqual(approval, { kind: 'approval', turnId, requestId: approval?.requestId });
  assert.ok(approval.requestId);
  engine.resolveApproval(approval.requestId, 'deny');
  await t.waitFor(() => assert.equal(views().at(-1)?.statusView?.kind, 'awaiting-answer'), { timeout: 8000 });
  const questionView = views().at(-1)?.statusView;
  assert.ok(questionView?.kind === 'awaiting-answer');
  const [question] = questionView.decisions;
  assert.deepEqual(question, { kind: 'question', turnId, requestId: question?.requestId });
  assert.ok(question.requestId);
  assert.deepEqual(engine.listConversations()[0]?.statusView, questionView);
  assert.deepEqual(engine.getConversation(c.id).conversation.statusView, questionView);
  assert.equal(f.store.getConversation(c.id)?.lastStatus, 'awaiting-answer');
  await engine.send(c.id, { text: '继续' });
  await t.waitFor(() => assert.deepEqual(views().at(-1)?.statusView, { kind: 'done' }), { timeout: 10000 });
  assert.equal(engine.getConversation(c.id).turns.at(-1)?.status, 'done');
  assert.equal(f.store.getConversation(c.id)?.lastStatus, 'idle');
});

test('visible blockers override a legacy done result and follow revisions on the active branch',t=>{
  const f=fixture(t);
  seedConversation(f,'legacy');
  seedTurn(f,'legacy','done');
  f.settings.update({features:{conversationStatus:true}});
  const engine=f.start();
  for(const text of ['E','F']) {
    const rows=engine.ledger!('legacy','POST',{text});
    engine.ledger!('legacy','PATCH',{id:rows.at(-1)!.id,status:'blocked',evidence:text+' 等待批准'});
  }
  const current=()=>engine.getConversation('legacy').conversation;
  assert.equal(current().assessment?.blocked,2);
  assert.deepEqual(current().assessment?.reasons,['E 等待批准','F 等待批准']);
  assert.equal(engine.listConversations()[0].statusView?.kind,'idle');
  const before=current().revision ?? 0;
  const changed=engine.updateConversation('legacy',{permission:'all',expectedRevision:before});
  assert.throws(()=>engine.updateConversation('legacy',{permission:'ask',expectedRevision:before}),/会话版本/);
  assert.ok(changed.revision!>before);
  assert.equal(current().permission,'all');
  const turn=f.store.getTurn('legacy-done')!;
  f.store.saveTurn({...turn,hidden:true});
  assert.equal(current().assessment,undefined);
  f.store.saveTurn(turn);
  assert.equal(current().assessment?.blocked,2);
});

test('typed continue resumes the original turn once and preserves its checklist',async t=>{
  const f=fixture(t);
  const engine=f.start();
  const {id}=engine.createConversation({project:f.project,modelId:'fake/status'});
  f.faux.setResponses([fauxAssistantMessage('部分',{stopReason:'length'}),fauxAssistantMessage('部分剩余答复')]);
  const first=await engine.send(id,{text:'分析两个方案'});
  await t.waitFor(()=>assert.equal(f.store.getTurn(first.turnId)?.status,'incomplete'),{timeout:8000});
  const rows=engine.ledger!(id,'GET',{}).map(r=>r.id);
  const result=await engine.send(id,{text:'continue',requestId:'resume-test'});
  assert.equal(result.turnId,first.turnId);
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(first.turnId)?.status,'running'),{timeout:8000});
  const resumed=f.store.getTurn(first.turnId)!;
  assert.equal(resumed.status,'done');
  assert.deepEqual(resumed.blocks.filter(b=>b.kind==='text').map(b=>b.text),['部分剩余答复']);
  assert.equal((await engine.send(id,{text:'continue',requestId:'resume-test'})).duplicate,true);
  assert.equal(f.store.listTurns(id).length,1);
  assert.deepEqual(engine.ledger!(id,'GET',{}).map(r=>r.id),rows);
});

for (const backend of [true,false]) {
  test('desktop permission matrix · '+(backend?'controlled backend':'no Windows isolation'),{timeout:60000},async t=>{
    const f=fixture(t);
    const shell=process.platform==='win32'?'powershell':'bash';
    f.settings.update({shell,commandAllowlist:[]});
    let executions=0;
    const engine=f.start({interactiveShellApproval:true,executionBackend:()=>backend ? {
      id:'test-controlled',async exec(_,__,options){executions++;options.onReady?.();return {exitCode:0};}
    } : undefined});
    for (const mode of ['ask','auto-edit','full','all'] as const)
      for (const existing of [true,false])
        for (const phase of ['idle','running','pending'] as const)
          await t.test([mode,existing?'existing':'new',phase].join('/'),async()=>{
            const initial=mode==='ask'?'auto-edit':'ask';
            const conv=engine.createConversation({project:f.project,permission:existing||phase!=='idle'?initial:mode,modelId:'fake/status'});
            const id=conv.id;
            if (existing) seedTurn(f,id,'prior');
            const select=()=>engine.updateConversation(id,{permission:mode});
            if (phase==='idle') select();
            const calls:Extract<Turn['blocks'][number],{kind:'approval'}>[]=[];
            const done=Promise.withResolvers<Turn>();
            const before=executions;
            const stop=f.bus.subscribe(event=>{
              if(event.type==='turn' && event.turn.conversationId===id && event.turn.status!=='running') done.resolve(event.turn);
              if(event.type!=='block'||event.conversationId!==id||event.block.kind!=='approval'||event.block.decision!=='pending') return;
              const card=event.block;
              calls.push(card);
              queueMicrotask(()=>{
                if(card.context?.toolCallId==='old') select();
                else engine.resolveApproval(card.approvalId,'deny');
              });
            });
            const command="node -e 'console.log(1)' "+' '.repeat(510)+'--token fake-test-secret --tail';
            const action=()=>fauxAssistantMessage(fauxToolCall(shell,{command},{id:'probe'}),{stopReason:'toolUse'});
            f.faux.setResponses([
              ...(phase==='pending'?[fauxAssistantMessage(fauxToolCall(shell,{command},{id:'old'}),{stopReason:'toolUse'})]:[]),
              ()=>{if (phase==='running') select();return action();},fauxAssistantMessage('回执已记录。'),
            ]);
            try{
              await engine.send(id,{text:'检查本轮权限'});
              const result=await done.promise;
              assert.equal(f.store.getConversation(id)?.permission,mode);
              assert.equal(engine.getConversation(id).conversation.permission,mode);
              if(phase==='pending'){
                assert.equal(calls[0]?.context?.toolCallId,'old');
                assert.throws(()=>engine.resolveApproval(calls[0].approvalId,'allow'),/审批/);
                assert.ok(result.blocks.some(b=>b.kind==='approval'&&b.decision==='interrupted'));
              }
              const card=calls.find(b=>b.context?.toolCallId==='probe');
              const guarded=!backend && process.platform==='win32';
              const shouldAsk=guarded||phase==='pending'||mode==='ask'||mode==='auto-edit';
              assert.equal(!!card,shouldAsk);
              if (card) {
                assert.equal(card.context!.mode,mode);
                assert.match(card.context!.command!,/--tail$/);
                assert.doesNotMatch(JSON.stringify(card),/fake-test-secret/);
                if(guarded) assert.equal(card.context!.isolation,'one-shot');
                assert.ok(result.blocks.some(b=>b.kind==='approval' && b.approvalId===card.approvalId && b.requestedAt && b.decidedAt));
              }
              if(backend) assert.equal(executions-before,shouldAsk?0:1);
            }finally{stop();}
          });
  });
}

test('declined command does not prevent an independent allowed operation after a permission change', async t=>{
  const f=fixture(t);
  const shell=process.platform==='win32'?'powershell':'bash';
  f.settings.update({shell,commandAllowlist:[]});
  const executed:string[]=[];
  const engine=f.start({interactiveShellApproval:true,executionBackend:()=>({
    id:'controlled',async exec(cmd,_,options){executed.push(cmd);options.onReady?.();return {exitCode:0};}
  })});
  const {id}=engine.createConversation({project:f.project,permission:'ask',modelId:'fake/status'});
  const done=Promise.withResolvers<Turn>();
  const stop=f.bus.subscribe(event=>{
    if(event.type==='turn'&&event.turn.conversationId===id&&event.turn.status!=='running') done.resolve(event.turn);
    if(event.type==='block'&&event.block.kind==='approval'&&event.block.decision==='pending'){
      const approval=event.block;
      queueMicrotask(()=>{
        engine.resolveApproval(approval.approvalId,'deny');
        engine.updateConversation(id,{permission:'full'});
      });
    }
  });
  f.faux.setResponses(['first','independent'].map(label=>fauxAssistantMessage(
    fauxToolCall(shell,{command:"node -p '"+label+"'"},{id:label}),{stopReason:'toolUse'}
  )).concat(fauxAssistantMessage('已记录。')));
  try {
    await engine.send(id,{text:'检查两个独立步骤'});
    const turn=await done.promise;
    assert.equal(turn.blocks.filter(b=>b.kind==='approval').length,1);
    assert.equal(executed.length,1);
    assert.match(executed[0],/independent/);
  }finally{stop();}
});

const bridge=['23:38 出发，1、2、5、10 分钟，最多两人带灯。烧水8分钟，洗漱6分钟，装水2分钟。','请回答下列问题：',
  '1. 最早几点睡？','2. 过桥明细？','3. 证明最优','4. 最快者回送？','5. 最慢者改为20分钟呢？','6. 16分钟够吗？','7. 规则检查','格式要求：逐项回答'].join('\n');
for(const file of [null,'other.md','answer.md']){
  test('mixed answers require a matching host write receipt: '+file,async t=>{
    const f=fixture(t);
    const engine=f.start({intentPolicy:'versioned'});
    const {id}=engine.createConversation({project:f.project,permission:'full',modelId:'fake/status'});
    const reply=fauxAssistantMessage('1. 北京。\n2. 巴黎。\n3. 好的。');
    f.faux.setResponses([...(file?[fauxAssistantMessage(fauxToolCall('write',{path:file,content:'北京。巴黎。'}),{stopReason:'toolUse'})]:[]),reply,reply]);
    const {turnId}=await engine.send(id,{text:'请回答以下问题\n1. 中国首都？\n2. 法国首都？\n3. 请把结果保存到 answer.md。'});
    await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:8000});
    const turn=f.store.getTurn(turnId)!;
    const matched=file==='answer.md';
    assert.deepEqual(engine.ledger!(id,'GET',{}).map(row=>row.status),['done','done',matched?'done':'open']);
    assert.equal(turn.status,matched?'done':'incomplete');
    assert.equal(turn.assessment?.verification,'unverified');
    if(matched) assert.equal(readFileSync(join(f.project,file),'utf8'),'北京。巴黎。');
  });
}
for(const change of [false,true])test('remote approval checks the original target version '+change,async t=>{
  const f=fixture(t);
  let version='absent';
  const writes:string[]=[];
  const engine=f.start({interactiveShellApproval:true,executionBackend:()=>({
    id:'ssh:controlled',async exec(){throw Error('unexpected shell');},files:{
      async version(){return version;},async readFile(){throw Error('unexpected read');},
      async writeFile(_,__,expected){writes.push(expected!);}
    }
  })});
  const {id}=engine.createConversation({project:f.project,permission:'ask',modelId:'fake/status'});
  let count=0;
  t.after(f.bus.subscribe(e=>{
    if(e.type==='block'&&e.block.kind==='approval'&&e.block.decision==='pending'){
      const card=e.block;
      count++;
      if(change)version='1:1:1:1:1';
      queueMicrotask(()=>engine.resolveApproval(card.approvalId,'allow'));
    }
  }));
  f.faux.setResponses([fauxAssistantMessage(fauxToolCall('write',{path:'remote.txt',content:'sample'}),{stopReason:'toolUse'}),fauxAssistantMessage('已收到结果。')]);
  const {turnId}=await engine.send(id,{text:'远端文件操作'});
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:8000});
  assert.equal(count,1);
  assert.deepEqual(writes,change?[]:['absent']);
});
test('explicit no-tool Q&A has no ledger calls and restores the next turn registry',async t=>{
  const f=fixture(t);
  const engine=f.start({intentPolicy:'versioned'});
  const {id}=engine.createConversation({project:f.project,modelId:'fake/status'});
  const exposed:string[][]=[];
  const answer=(text:string)=>(ctx:TranscriptContext)=>{
    exposed.push(getCurrentTools(ctx.messages).map(t=>t.name));
    return fauxAssistantMessage(text);
  };
  f.faux.setResponses([answer('1. 北京。\n2. 巴黎。'),answer('收到。')]);
  for(const text of ['请在对话中回答，这是纯文字题，禁止调用任何工具、运行命令、读写文件。\n请回答以下问题\n1. 中国首都？\n2. 法国首都？','你好']){
    const {turnId}=await engine.send(id,{text});
    await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:8000});
    assert.equal(f.store.getTurn(turnId)?.status,'done');
  }
  assert.deepEqual(exposed[0],[]);
  assert.ok(exposed[1].includes('ledger_read'));
});
test('seven answers constitute delivery, separate from independent verification',async t=>{
  const f=fixture(t);
  const engine=f.start({intentPolicy:'versioned'});
  const {id}=engine.createConversation({project:f.project,modelId:'fake/status'});
  f.faux.setResponses([fauxAssistantMessage('1. 次日 00:05\n2. 12去、1回、5和10去、2回、12去\n3. 17 分钟\n4. 19 分钟\n5. 27 分钟\n6. 不够\n7. 每次带灯，最多两人')]);
  const result=await engine.send(id,{text:bridge});
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(result.turnId)?.status,'running'),{timeout:8000});
  const turn=f.store.getTurn(result.turnId)!;
  assert.equal(engine.ledger!(id,'GET',{}).length,7);
  assert.ok(engine.ledger!(id,'GET',{}).every(row=>row.status==='done'&&row.evidence.includes('待独立核验')));
  assert.ok(!turn.blocks.some(b=>b.id==='notice:requirements'));
  assert.equal(turn.status,'done');
  assert.deepEqual(turn.assessment,{delivered:true,verification:'unverified',blocked:0,reasons:[]});
  assert.deepEqual(engine.getConversation(id).conversation.assessment,turn.assessment);
  assert.deepEqual(engine.listConversations().find(c=>c.id===id)?.assessment,turn.assessment);
  const first=engine.ledger!(id,'GET',{})[0]!;
  engine.ledger!(id,'PATCH',{id:first.id,status:'blocked',evidence:'缺证据'});
  assert.deepEqual(engine.getConversation(id).conversation.assessment,{delivered:true,verification:'unverified',blocked:1,reasons:['缺证据']});
  f.store.saveTurn({...turn,undone:true});
  assert.equal(engine.getConversation(id).conversation.assessment,undefined);
});
test('one reply to seven questions cannot close the other six',async t=>{
  const f=fixture(t);
  const engine=f.start({intentPolicy:'versioned'});
  const {id}=engine.createConversation({project:f.project,modelId:'fake/status'});
  f.faux.setResponses([fauxAssistantMessage('1. 次日 00:05'),fauxAssistantMessage('1. 次日 00:05')]);
  const result=await engine.send(id,{text:bridge});
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(result.turnId)?.status,'running'),{timeout:8000});
  const turn=f.store.getTurn(result.turnId)!;
  assert.equal(turn.status,'incomplete');
  assert.equal(turn.assessment?.delivered,false);
});

test('ledger-only repetitions stop despite changing wording and preserve unrelated future input',async t=>{
  const f=fixture(t);
  const engine=f.start({intentPolicy:'versioned'});
  const {id}=engine.createConversation({project:f.project,modelId:'fake/status'});
  const blocked=(evidence:string)=>()=>{
    const updates=engine.ledger!(id,'GET',{}).map(r=>({id:r.id,status:'blocked',evidence}));
    return fauxAssistantMessage(fauxToolCall('ledger_update',{updates}),{stopReason:'toolUse'});
  };
  f.faux.setResponses([blocked('等待授权'),blocked('仍然等待授权'),blocked('第三次重复'),fauxAssistantMessage('completed')]);
  const {turnId}=await engine.send(id,{text:'整理证据；导出结果'});
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:8000});
  const turn=f.store.getTurn(turnId)!;
  assert.ok(turn.blocks.some(b=>b.kind==='notice'&&b.text.includes('剩余需求均受阻')));
  assert.equal(turn.blocks.filter(b=>b.kind==='tool').length,2);
  assert.equal(engine.getConversation(id).conversation.assessment?.blocked,2);
  f.faux.setResponses([fauxAssistantMessage('收到新输入。')]);
  const follow=await engine.send(id,{text:'换一个话题'});
  assert.notEqual(follow.turnId,turnId);
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(follow.turnId)?.status,'running'));
  assert.equal(f.store.getTurn(follow.turnId)?.status,'done');
  assert.equal(engine.getConversation(id).conversation.assessment?.blocked,2);
});

test('resuming after a successful effect requires a new decision even with full authority',async t=>{
  const f=fixture(t);
  const shell=process.platform==='win32'?'powershell':'bash';
  f.settings.update({shell,commandAllowlist:[]});
  let count=0;
  const engine=f.start({interactiveShellApproval:true,executionBackend:()=>({
    id:'controlled',async exec(_,__,options){count++;options.onReady?.();return {exitCode:0};}
  })});
  const {id}=engine.createConversation({project:f.project,permission:'full',modelId:'fake/status'});
  const command=()=>fauxAssistantMessage(fauxToolCall(shell,{command:"node -p '1'"}),{stopReason:'toolUse'});
  f.faux.setResponses([command(),fauxAssistantMessage('',{stopReason:'error',errorMessage:'fixture'})]);
  const {turnId}=await engine.send(id,{text:'执行一次检查'});
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:8000});
  assert.equal(count,1);
  f.faux.setResponses([command(),fauxAssistantMessage('使用原回执')]);
  const requests:string[]=[];
  const stop=f.bus.subscribe(e=>{
    if(e.type==='block'&&e.block.kind==='approval'&&e.block.decision==='pending'){
      const card=e.block;
      requests.push(card.summary);
      queueMicrotask(()=>engine.resolveApproval(card.approvalId,'deny'));
    }
  });
  try{
    const resumed=await engine.send(id,{text:'继续'});
    assert.equal(resumed.turnId,turnId);
    await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:8000});
    assert.match(requests.join(''),/重复产生副作用/);
    assert.equal(count,1);
  }finally{stop();}
});

for (const expired of [false,true]) test('a late write approval is invalid after '+(expired?'expiry':'an external file change'),async t=>{
  const f=fixture(t);
  const engine=f.start({interactiveShellApproval:true});
  const {id}=engine.createConversation({project:f.project,permission:'ask',modelId:'fake/status'});
  const file=join(f.project,'fixture.txt');
  const pending=Promise.withResolvers<Extract<Turn['blocks'][number],{kind:'approval'}>>();
  const stop=f.bus.subscribe(event=>{
    if(event.type==='block' && event.block.kind==='approval' && event.block.decision==='pending') pending.resolve(event.block);
  });
  t.after(stop);
  f.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read',{path:file}),{stopReason:'toolUse'}),
    fauxAssistantMessage(fauxToolCall('write',{path:file,content:'replacement'}),{stopReason:'toolUse'}),
    fauxAssistantMessage('已记录。')
  ]);
  const {turnId}=await engine.send(id,{text:'更新文件'});
  const card=await pending.promise;
  assert.equal(card.toolName,'write');
  assert.equal(Date.parse(card.expiresAt!)-Date.parse(card.requestedAt!),900000);
  if(expired){
    const clock=t.mock.method(Date,'now',()=>Date.parse(card.expiresAt!));
    try {assert.throws(()=>engine.resolveApproval(card.approvalId,'allow'),/过期/);}
    finally {clock.mock.restore();}
  }else{
    writeFileSync(file,'external edit');
    engine.resolveApproval(card.approvalId,'allow');
  }
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:6000});
  assert.equal(readFileSync(file,'utf8'),expired?'offline tool evidence':'external edit');
  const write=f.store.getTurn(turnId)!.blocks.find(b=>b.kind==='tool'&&b.name==='write');
  assert.ok(write?.kind==='tool'&&write.status==='denied');
  assert.match(write.result,expired?/过期/:/文件版本|已更新/);
});

test('foreground command plans use the Pi tool gate per node and stop dependents on refusal',async t=>{
  const f=fixture(t);
  const shell=process.platform==='win32'?'powershell':'bash';
  f.settings.update({shell,commandAllowlist:[]});
  const ran:string[]=[];
  const engine=f.start({interactiveShellApproval:true,executionBackend:()=>({
    id:'controlled',async exec(command,_,options){
      ran.push(command);
      options.onReady?.();
      options.onData(Buffer.from('7\n'));
      return {exitCode:0};
    }
  })});
  const {id}=engine.createConversation({project:f.project,permission:'ask',modelId:'fake/status'});
  const requests:string[]=[];
  const stop=f.bus.subscribe(event=>{
    if(event.type==='block'&&event.block.kind==='approval'&&event.block.decision==='pending'){
      const card=event.block;
      const command=card.context?.command??'';
      requests.push(command);
      queueMicrotask(()=>engine.resolveApproval(card.approvalId,command==='echo denied'?'deny':'allow'));
    }
  });
  t.after(stop);
  const plan=(nodes:unknown[])=>fauxAssistantMessage(fauxToolCall('run_commands',{nodes}),{stopReason:'toolUse'});
  f.faux.setResponses([
    plan([{id:'A',command:'echo invalid'},{id:'B',command:'echo x',after:['C']}]),
    plan([{id:'A',command:'echo 7'},{id:'B',command:'echo denied'},
      {id:'C',after:['A'],command:'echo {{A}}+1'},{id:'D',after:['B'],command:'echo blocked'}]),
    fauxAssistantMessage('已汇报各项结果。')
  ]);
  const {turnId}=await engine.send(id,{text:'按依赖执行前台命令'});
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:7000});
  const turn=f.store.getTurn(turnId)!;
  const children=turn.blocks.filter(b=>b.kind==='tool' && b.parentToolCallId);
  assert.deepEqual(requests.sort(),['echo 7','echo 7+1','echo denied'],JSON.stringify(turn.blocks).slice(-2600));
  assert.equal(ran.length,2);
  assert.equal(children.length,3);
  assert.equal(children.filter(b=>b.kind==='tool'&&b.status==='denied').length,1);
  assert.ok(turn.blocks.some(b=>b.kind==='tool'&&b.name==='run_commands'&&b.result.includes('"state":"blocked"')));
});

test('answer receipts accumulate across a follow-up and a repeated heading alone stays open',async t=>{
  const f=fixture(t);
  const engine=f.start({intentPolicy:'versioned'});
  const {id}=engine.createConversation({project:f.project,modelId:'fake/status'});
  f.faux.setResponses([
    fauxAssistantMessage('**1.** 次日 00:05\n## 2. 过桥明细？\n3. 证明最优'),
    fauxAssistantMessage('2、按五趟过桥\n第3问：穷举可知最短17分\n4. 19分钟\n5. 27分钟\n6. 不够\n7. 每次有灯')
  ]);
  const {turnId}=await engine.send(id,{text:bridge});
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:8000});
  const turn=f.store.getTurn(turnId)!;
  assert.equal(turn.status,'done',JSON.stringify(turn.blocks));
  assert.equal(Object.keys(turn.answers!).length,7);
  assert.equal(turn.assessment?.verification,'unverified');
});

test('a numbered explanation of a quoted condition does not trigger the execution gate',async t=>{
  const f=fixture(t);
  const engine=f.start({intentPolicy:'versioned'});
  const {id}=engine.createConversation({project:f.project,modelId:'fake/status'});
  const definition='**"全部做完"的范围**取的是四件事（过桥、烧水、洗漱、灌热水袋）全部完成，热水袋灌好即睡。';
  f.faux.setResponses([fauxAssistantMessage('1. 次日 00:05\n2. 17分钟\n3. 穷举\n4. 19 分钟\n5. 27 分钟\n6. 不够\n7. '+definition)]);
  const {turnId}=await engine.send(id,{text:bridge});
  await t.waitFor(()=>assert.notEqual(f.store.getTurn(turnId)?.status,'running'),{timeout:8000});
  const turn=f.store.getTurn(turnId)!;
  assert.equal(turn.status,'done');
  assert.equal(turn.assessment?.verification,'unverified');
  assert.equal(f.faux.state.callCount,1);
});

test('sidebar summarizes the visible discussion locally and respects manual labels', t=>{
  const f=fixture(t);
  const first='查看此项目了解此项目的所有细节和来龙去脉';
  seedConversation(f,'summary');
  f.store.saveConversation({...f.store.getConversation('summary')!,title:first});
  seedTurn(f,'summary','1',{userText:first});
  seedTurn(f,'summary','2',{userText:'现在是晚上 23:38，请帮我优化知识库分块，token=private'});
  seedTurn(f,'summary','private',{hidden:true,userText:'不应出现在标题'});
  const engine=f.start();
  const summary=()=>engine.listConversations()[0]?.sidebarTitle;
  assert.equal(summary(),'梳理项目结构 · 优化知识库分块');
  assert.equal(engine.getConversation('summary').conversation.sidebarTitle,summary());
  assert.equal(f.store.getConversation('summary')?.title,first);
  assert.equal(f.store.getConversation('summary')?.sidebarTitle,undefined);
  seedTurn(f,'summary','follow',{userText:'所以此项目接下来可以怎么优化？参考 example/parser'});
  assert.equal(summary(),'梳理项目结构 · 优化项目 example/parser');
  seedTurn(f,'summary','focus',{userText:'所以此项目接下来可以怎么优化？数据处理也很关键'});
  assert.equal(summary(),'梳理项目结构 · 优化数据处理');
  seedTurn(f,'summary','3',{userText:'继续'});
  assert.equal(summary(),'梳理项目结构');
  engine.updateConversation('summary',{title:'手工命名'});
  assert.equal(summary(),undefined);
  engine.updateConversation('summary',{title:first});
  assert.equal(summary(),undefined);
});
