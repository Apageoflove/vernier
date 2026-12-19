import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { wrapToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js';
import { benchmarkIteration, observeBenchmarkShell, type BenchmarkReceipt } from '../../src/chat/benchmark-iteration.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { Conversation, ConversationContext, Turn, TurnBlock } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const command = 'node eval/evaluate.mjs';
const passingOutput = (metric: number) => `metric: ${metric}\r\nguardrails: PASS`;

async function benchmarkFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpRoot, 'benchmark-iteration-'));
  const project = join(root, 'project');
  await mkdir(join(project, 'eval'), {recursive:true});
  const runtime = join(root, 'runtime');
  const lockedFile = join('eval', 'evaluate.mjs');
  const evalFile = join(project, lockedFile);
  await writeFile(evalFile, 'locked evaluation');
  const store = openChatStore(runtime);
  t.after(async () => { store.db.close(); await rm(root, {recursive:true, force:true}); });
  const stamp = () => new Date().toISOString();
  const owner: Conversation = {id:'bench', project, origin:'user', title:'bench', modelId:null, mode:'chat', permission:'ask',
    thinking:'medium', pinned:false, archived:false, unread:false, lastStatus:'idle', createdAt:stamp(), updatedAt:stamp()};
  store.saveConversation(owner);
  const turn: Turn = {id:'turn-a', conversationId:owner.id, userText:'evaluate benchmark', modelId:null,
    status:'running', startedAt:stamp(), endedAt:null, undone:false, usage:null, blocks:[], attachments:[]};
  const settings = defaultSettings();
  settings.protectedRoots = [];
  let receipt: BenchmarkReceipt | undefined;
  const fixture: Pick<ConversationContext, 'conversation' | 'store' | 'runtime' | 'settings' | 'access' | 'turnId' | 'currentBlocks' | 'benchmarkReceipt'> =
    {conversation:owner, store, runtime, settings, access:()=> 'edit', turnId:()=>turn.id,
      currentBlocks:()=>turn.blocks, benchmarkReceipt:()=>receipt};
  const context = fixture as ConversationContext;
  const scope = {store, conversationId:owner.id, project, runtime, protectedRoots:settings.protectedRoots};
  const tools = benchmarkIteration().tools!;
  const tool = tools(context)[0]!;
  const invoke = async (action: string, extra = {}) => {
    const [part] = (await wrapToolDefinition(tool).execute('record', {action,name:'latency',...extra})).content;
    assert.equal(part.type, 'text');
    return JSON.parse(part.text);
  };
  const start = (extra = {}) => invoke('start',{goal:'lower latency',command,lockedFiles:[lockedFile],direction:'min',rounds:4,patience:2,minDelta:0.5,...extra});
  const record = () => invoke('record',{hypothesis:'one variable'});
  function shell(shellCommand = command, cwd = project) {
    const callId = `shell-${turn.blocks.length}`;
    const finish = observeBenchmarkShell(scope, callId, shellCommand, cwd);
    return (output: string, {status = 'done', display = output}:
      {status?: Extract<TurnBlock,{kind:'tool'}>['status']; display?: string} = {}) => {
      if (finish) receipt = finish(output, status === 'done');
      turn.blocks.push({kind:'tool',id:`tool:${callId}`,name:'powershell',args:{command:shellCommand},status,result:display,startedAt:stamp(),endedAt:stamp()});
    };
  }
  return {project, lockedFile, evalFile, context, tools, invoke, start, record, shell};
}

test('benchmark requires an eligible live shell receipt and stable evaluation files and cwd', async t => {
  const {project, evalFile, context, tools, start, record, shell} = await benchmarkFixture(t);
  await start();
  await assert.rejects(record(), /运行原评估命令/);
  shell('echo fake')(passingOutput(1));
  await assert.rejects(record(), /运行原评估命令/);

  shell(command, join(project, 'eval'))(passingOutput(2));
  await assert.rejects(record(), /工作目录/);

  await writeFile(evalFile, 'changed evaluation');
  const restoreBeforeEnd = shell();
  await writeFile(evalFile, 'locked evaluation');
  restoreBeforeEnd(passingOutput(3));
  await assert.rejects(record(), /文件已改变/);

  const editDuringExecution = shell();
  await writeFile(evalFile, 'changed evaluation');
  await writeFile(evalFile, 'locked evaluation');
  const changedTime = new Date(Date.now() - 60_000);
  await utimes(evalFile, changedTime, changedTime);
  editDuringExecution(passingOutput(4));
  await assert.rejects(record(), /文件已改变/);

  shell()(passingOutput(5));
  await writeFile(evalFile, 'changed after execution');
  await assert.rejects(record(), /文件已改变/);
  await writeFile(evalFile, 'locked evaluation');
  shell()(passingOutput(6), {status:'denied'});
  await assert.rejects(record(), /运行原评估命令/);
  shell()(passingOutput(7));
  shell('echo unrelated')(passingOutput(1));
  await assert.rejects(record(), /运行原评估命令/);
  shell()(passingOutput(9), {display:'[... output omitted ...]'});
  const baseline = await record();
  assert.equal(baseline.attempts[0].verdict,'baseline');
  assert.equal(baseline.best,9);
  assert.equal(tools({...context,access:()=> 'read'}).length,0);
  assert.equal(tools({...context,conversation:{...context.conversation,origin:'assistant:local'}}).length,0);
});

test('benchmark parses the captured output, retains the best, and stops after consecutive misses', async t => {
  const {lockedFile, invoke, start, record, shell} = await benchmarkFixture(t);
  const started = await start();
  assert.deepEqual(started.lockedFiles, [lockedFile]);
  assert.doesNotMatch(JSON.stringify(started), /[a-f0-9]{64}/i);
  await assert.rejects(start({name:'throughput'}), /活动试跑/);

  shell()(passingOutput(9));
  assert.equal((await record()).attempts[0].verdict,'baseline');
  assert.equal((await record()).attempts.length,1);
  shell()(passingOutput(8));
  assert.equal((await record()).best,8);
  const preview = `${passingOutput(6)}\n[... output omitted ...]`;
  shell()(`${passingOutput(6)}\nmetric: 5`, {display:preview});
  assert.equal((await record()).attempts[2].verdict,'crash');
  shell()(passingOutput(7.75));
  const stopped = await record();
  assert.equal(stopped.stop,'plateau');
  assert.equal(stopped.best,8);
  assert.equal(stopped.attempts[3].verdict,'discard');
  assert.deepEqual(await invoke('status'),stopped);
  assert.doesNotMatch(JSON.stringify(stopped), /[a-f0-9]{64}/i);
  assert.deepEqual(await record(),stopped);
  assert.equal((await start({name:'throughput'})).best,null);
  await assert.rejects(invoke('record',{name:'throughput',hypothesis:'try the prior receipt'}), /运行原评估命令/);
});

test('failed baseline attempts count toward both the total budget and the consecutive miss limit', async t => {
  const {invoke, start, record, shell} = await benchmarkFixture(t);
  await start({rounds:2,patience:2});
  shell()('metric: 6\nguardrails: FAIL');
  const failedBaseline = await record();
  assert.equal(failedBaseline.attempts[0].verdict,'discard');
  assert.equal(failedBaseline.best,null);
  assert.equal(failedBaseline.stale,1);
  shell()(passingOutput(9));
  const baseline = await record();
  assert.equal(baseline.attempts[1].verdict,'baseline');
  assert.equal(baseline.stale,0);
  assert.equal(baseline.stop,undefined);
  shell()(passingOutput(8));
  const budget = await record();
  assert.equal(budget.attempts.length,3);
  assert.equal(budget.best,8);
  assert.equal(budget.stop,'budget');

  await start({name:'retry',rounds:4,patience:2});
  const retry = () => invoke('record',{name:'retry',hypothesis:'establish a baseline'});
  shell()(passingOutput(9), {status:'error'});
  assert.equal((await retry()).attempts[0].verdict,'crash');
  shell()('metric: 9\nguardrails: FAIL');
  const plateau = await retry();
  assert.equal(plateau.attempts.length,2);
  assert.equal(plateau.best,null);
  assert.equal(plateau.stop,'plateau');
});
