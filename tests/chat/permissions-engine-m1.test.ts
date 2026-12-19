import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatEngine } from '../../src/chat/engine.ts';
import { replaySession } from '../../src/chat/journal.ts';
import { decide } from '../../src/chat/permissions.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, ModelCatalog, ModelInfo, Turn } from '../../src/chat/types.ts';
import { gitDirectoryArgs } from '../../src/platform.ts';
import type { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

// Materialize HEAD, the index and working bytes from two synthetic trees.
function trackedFiles(project: string) {
  const git = (args: string[], input?: string) => execFileSync('git', [...gitDirectoryArgs(project), '-c', 'core.autocrlf=false', ...args], {
    cwd: project, input, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
  git(['init', '--quiet', '--template=']);
  const blob = (text: string) => git(['hash-object', '-w', '--stdin'], text).trim();
  const original = blob('baseline');
  const filenames = ['clean.txt', 'modified.txt', 'staged.txt'];
  const tree = (staged: string) => git(['mktree'], filenames.map(name => `100644 blob ${name === 'staged.txt' ? staged : original}\t${name}\n`).join('')).trim();
  const author = 'Fixture <fixture@example.invalid> 1000000000 +0000';
  const head = git(['hash-object', '-t', 'commit', '-w', '--stdin'], `tree ${tree(original)}\nauthor ${author}\ncommitter ${author}\n\nfixture\n`).trim();
  writeFileSync(join(project, '.git/HEAD'), head + '\n');
  git(['read-tree', tree(blob('staged bytes'))]);
  for (const [name, text] of [['clean.txt', 'baseline'], ['modified.txt', 'working bytes'], ['staged.txt', 'staged bytes']]) writeFileSync(join(project, name), text);
  assert.equal(git(['status', '--porcelain=v1']), ' M modified.txt\nM  staged.txt\n');
}

test('whole-file writes distinguish tracked clean, index-only and worktree-only changes', t => {
  const project = mkdtempSync(join(tmpRoot, 'm1-index-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  trackedFiles(project);
  for (const mode of ['ask', 'auto-edit', 'full', 'all'] as const) {
    for (const path of ['clean.txt', 'modified.txt', 'staged.txt']) {
      const verdict = decide({ project, mode, tool: 'write', args: { path } });
      const clean = path === 'clean.txt';
      assert.equal(verdict.decision, clean && mode !== 'ask' ? 'allow' : 'ask', `${mode} ${path}`);
      assert.equal(Boolean(verdict.destructive), !clean);
    }
  }
});

test('engine.send gates tool calls before fake execution and replays each decision', {timeout: 60000}, async t => {
  const root = mkdtempSync(join(tmpRoot, 'm1-engine-permission-'));
  const project = join(root, 'project'), runtime = join(root, 'runtime');
  mkdirSync(project); mkdirSync(runtime);
  trackedFiles(project);
  const shell = process.platform === 'win32' ? 'powershell' : 'bash';
  const executed: string[] = [];
  const settings = defaultSettings();
  settings.shell = shell;
  const model = fauxProvider({ provider: 'permission-fixture', api: 'faux', tokensPerSecond: 50000, models: [{id:'m'}] });
  const info: ModelInfo = { id: 'permission-fixture/m', label: 'Fixture', source: 'custom', providerId: 'permission-fixture', api:'openai-completions', toolCall:true, reasoning:false, vision:false, contextWindow:128000, maxOutputTokens:4096, pricing:null };
  const models: ModelCatalog = { list:()=>[info], refresh:async()=>[info], get:id=>id===info.id ? info : null, pick:()=>info,
    register:async (runtime,id)=>{ assert.equal(id, info.id); const r = runtime as ModelRuntime; r.registerNativeProvider(model.provider); return r.getModel(info.providerId,'m'); },
    listProviders:()=>[], saveProvider:async()=>{}, deleteProvider:async()=>{}, testProvider:async()=>({ok:true,detail:'',models:[]}), start(){}, stop(){} };
  const bus = createEventBus({runtime}), store = openChatStore(runtime);
  const engine = createChatEngine({ runtime, store, bus, models, settings:()=>settings, extensions:[{name:'inert-tools', tools:()=>[shell,'read','write'].map(name=>({
    name, label:name, description:'Count calls without touching the target', parameters: Type.Object({ command:Type.Optional(Type.String()), path:Type.Optional(Type.String()), content:Type.Optional(Type.String()) }),
    async execute(id: string) { executed.push(id); if (id.startsWith('fail-before-write-')) throw new Error('Fixture command failed'); return {content:[{type:'text' as const,text:'fixture response'}], details:{}}; },
  }))}] });
  t.after(async()=>{ await engine.close(); store.db.close(); rmSync(root,{recursive:true,force:true}); });
  const conversation = engine.createConversation({project, permission:'full', modelId:info.id});
  type Hook = Extract<ChatEvent, {type:'hook_fired'}>;
  const live: Hook[] = [];
  const recordedNotices: string[] = [];
  const expected: Hook['payload'][] = [];
  const off = bus.subscribe(e=>{ if(e.type==='hook_fired' && e.payload.hook==='destructive-operation-gate') live.push(e); });
  t.after(off);
  async function send(id: string, name: string, args: Record<string,string>, decision: 'allow'|'deny'|'ask', answer: 'allow'|'deny' = 'allow') {
    const done = Promise.withResolvers<Turn>();
    const approvals = new Set<string>();
    let executedBeforeApproval = false;
    const before = executed.length;
    const stop = bus.subscribe(e=>{
      if(e.type==='turn' && e.turn.conversationId===conversation.id && e.turn.status!=='running') done.resolve(e.turn);
      if(e.type==='block' && e.block.kind==='approval' && e.block.decision==='pending' && !approvals.has(e.block.approvalId)) {
        const approval = e.block.approvalId;
        approvals.add(approval);
        executedBeforeApproval = executed.includes(id);
        queueMicrotask(()=>engine.resolveApproval(approval, decision==='ask' ? answer : 'deny'));
      }
    });
    try {
      const readId = id.startsWith('write-') ? `read-${id}` : undefined;
      const prerequisite = readId ? [fauxAssistantMessage(fauxToolCall('read', {path:args.path}, {id:readId}), {stopReason:'toolUse'})] : [];
      model.setResponses([...prerequisite, fauxAssistantMessage(fauxToolCall(name,args,{id}),{stopReason:'toolUse'}),fauxAssistantMessage('Fixture response.')]);
      const {turnId} = await engine.send(conversation.id,{text:`Fixture ${id}`});
      const turn = await done.promise;
      assert.equal(turn.id, turnId);
      assert.equal(turn.status,'done');
      assert.equal(executedBeforeApproval, false, id);
      assert.equal(approvals.size, decision==='ask' ? 1 : 0, id);
      const runs = decision==='allow' || (decision==='ask' && answer==='allow');
      assert.deepEqual(executed.slice(before), [...(readId ? [readId] : []), ...(runs ? [id] : [])], id);
      const block = turn.blocks.find(b=>b.kind==='tool' && b.id===`tool:${id}`);
      assert.ok(block?.kind==='tool',id);
      assert.equal(block.status, runs ? 'done' : 'denied', id);
      const notice = turn.blocks.find(b => b.id === `hook:permission:${id}`);
      if (notice) recordedNotices.push(id);
      if(decision!=='allow') expected.push({hook:'destructive-operation-gate',toolCallId:id,toolName:name,turnId,outcome:decision});
    } finally {stop();}
  }
  // Prove all three executors are inert before sending restricted requests.
  await send('probe-shell',shell,{command:'echo fixture'},'allow');
  await send('probe-read','read',{path:'clean.txt'},'allow');
  await send('probe-write','write',{path:'new.txt',content:'fixture'},'allow');
  await send('fixed-root',shell,{command:'Remove-Item -Recurse .'},'deny');
  await send('credential','read',{path:'.ssh/fixture'},'deny');
  await send('delete',shell,{command:'rm draft.txt'},'ask');
  await send('force-push',shell,{command:'git push --force'},'ask','deny');
  await send('discard',shell,{command:'git restore -- modified.txt'},'ask');
  for (const path of ['modified.txt','staged.txt']) {
    await send(`write-${path}`,'write',{path,content:'private fixture marker'},'ask');
  }
  assert.equal(readFileSync(join(project,'modified.txt'),'utf8'),'working bytes');
  assert.equal(readFileSync(join(project,'staged.txt'),'utf8'),'staged bytes');
  assert.deepEqual(live.map(e=>e.payload),expected);
  assert.deepEqual(recordedNotices, expected.map(e => e.toolCallId));
  const replay = replaySession(runtime,conversation.id).filter(e=>e.type==='hook_fired' && e.payload.hook==='destructive-operation-gate');
  assert.deepEqual(replay.map(e=>e.payload),expected);
  assert.deepEqual(replay.map(e=>e.seq),live.map(e=>e.seq));
  assert.ok(replay.every(e=>e.agent_id==='main' && e.visibility==='session'));

  await t.test('a running turn uses the saved mode for new calls and keeps its pending approval', async () => {
    settings.commandAllowlist = [];
    engine.updateConversation(conversation.id, {permission: 'ask'});
    const done = Promise.withResolvers<Turn>();
    const firstApproval = Promise.withResolvers<string>();
    const approvals: string[] = [];
    const before = executed.length;
    const stop = bus.subscribe(e => {
      if (e.type === 'turn' && e.turn.conversationId === conversation.id && e.turn.status !== 'running') done.resolve(e.turn);
      if (e.type !== 'block' || e.block.kind !== 'approval' || e.block.decision !== 'pending') return;
      approvals.push(e.block.summary);
      const {approvalId} = e.block;
      if (approvals.length === 1) firstApproval.resolve(approvalId);
      else queueMicrotask(() => engine.resolveApproval(approvalId, 'allow'));
    });
    const step = (command: string, id: string) => fauxAssistantMessage(fauxToolCall(shell, {command}, {id}), {stopReason:'toolUse'});
    try {
      model.setResponses([
        step('echo before-switch', 'before-switch'),
        step('echo after-switch', 'after-switch'),
        step('git push origin fixture', 'outward-after-switch'),
        fauxAssistantMessage('Fixture response.'),
      ]);
      const {turnId} = await engine.send(conversation.id, {text:'Fixture mode switch'});
      const approvalId = await firstApproval.promise;
      assert.equal(engine.updateConversation(conversation.id, {permission:'full'}).permission, 'full');
      assert.equal(store.getConversation(conversation.id)?.lastStatus, 'awaiting-approval');
      assert.deepEqual(executed.slice(before), []);
      engine.resolveApproval(approvalId, 'allow');
      const turn = await done.promise;
      assert.equal(turn.id, turnId);
      assert.equal(turn.status, 'done');
      assert.deepEqual(executed.slice(before), ['before-switch', 'after-switch'], 'A3: an ordinary approval no longer lets a push through');
      assert.equal(approvals.length, 2);
      assert.match(approvals[0]!, /^审批原因：命令不在白名单中\n运行命令：echo before-switch/);
      assert.match(approvals[1]!, /^审批原因：对外或不可逆的操作.*git push/);
      const pushBlock = turn.blocks.find(b => b.kind === 'tool' && b.id === 'tool:outward-after-switch');
      assert.equal(pushBlock?.kind === 'tool' ? pushBlock.status : null, 'denied');
      assert.match(pushBlock?.kind === 'tool' ? String(pushBlock.result) : '', /MERGE_GUARD/);
    } finally { stop(); }
  });
  await t.test('all skips a failure-only prompt for a reread clean file and preserves guarded approval', async () => {
    for (const mode of ['full', 'all'] as const) {
      engine.updateConversation(conversation.id, { permission: mode });
      const done = Promise.withResolvers<Turn>();
      const approvals: string[] = [];
      const stop = bus.subscribe(event => {
        if (event.type === 'turn' && event.turn.conversationId === conversation.id && event.turn.status !== 'running') done.resolve(event.turn);
        if (event.type !== 'block' || event.block.kind !== 'approval' || event.block.decision !== 'pending') return;
        const { approvalId, summary } = event.block;
        approvals.push(summary);
        queueMicrotask(() => engine.resolveApproval(approvalId, 'allow'));
      });
      const step = (name: string, args: Record<string, string>, id: string) => fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: 'toolUse' });
      try {
        model.setResponses([
          step(shell, { command: 'echo fixture' }, `fail-before-write-${mode}`),
          step('read', { path: 'clean.txt' }, `reread-${mode}`),
          step('write', { path: 'clean.txt', content: 'fixture' }, `after-failure-${mode}`),
          step(shell, { command: 'git push origin fixture' }, `guarded-${mode}`),
          fauxAssistantMessage('Fixture response.'),
        ]);
        await engine.send(conversation.id, { text: `Fixture failure ${mode}` });
        assert.equal(engine.setDesktopUpdatePending?.(true), false);
        const turn = await done.promise;
        assert.equal(turn.status, 'done');
        assert.equal(approvals.length, mode === 'full' ? 2 : 1);
        assert.match(approvals.at(-1)!, /^审批原因：对外或不可逆的操作/);
        if (mode === 'full') assert.match(approvals[0]!, /^本轮先前的 .+ 操作失败/);
      } finally { stop(); }
    }
    assert.equal(engine.setDesktopUpdatePending?.(true), true);
    await assert.rejects(engine.send(conversation.id, { text: 'Blocked while updating' }), /正在更新/);
    await assert.rejects(engine.runToCompletion(conversation.id, { text: 'Scheduled run while updating' }), /正在更新/);
    assert.equal(engine.setDesktopUpdatePending?.(false), true);
  });
});
