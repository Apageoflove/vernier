/** Verify the plan gate through the real turn engine, HTTP send route and an in-process model. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage as answer, fauxProvider, fauxText, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { defaultFeatureFlags, type Attachment, type ModelCatalog, type ModelInfo, type PermissionMode } from '../../src/chat/types.ts';
import { startWorkbench } from '../../src/workbench/server.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Poll observable turns and blocks, including events emitted before a request completes. */
async function waitFor<T>(probe: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== undefined) return value;
    await delay(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Open a local model fixture that can restart on the same SQLite and transcript files. */
function fixture(t: TestContext, permission: PermissionMode = 'ask', vision = false) {
  const root = mkdtempSync(join(tmpRoot, 'plan-review-'));
  const runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'fixture.txt'), 'local read evidence');
  const settings = defaultSettings();
  const features = { ...defaultFeatureFlags(), planGate: true };
  settings.features = features;
  const faux = fauxProvider({ provider: 'fake', api: 'faux', tokensPerSecond: 100000,
    models: [{ id: 'plan', contextWindow: 128000, input: vision ? ['text', 'image'] : ['text'] }] });
  const info: ModelInfo = { id: 'fake/plan', label: 'Offline plan', source: 'custom', providerId: 'fake', api: 'openai-completions',
    toolCall: true, reasoning: false, vision, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  const models: ModelCatalog = {
    list: () => [info], get: () => info, pick: () => info, refresh: async () => [info],
    register: async (rt) => { assert.ok(rt instanceof ModelRuntime); rt.registerNativeProvider(faux.provider); return rt.getModel('fake', 'plan'); },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
  const open = () => {
    const store = openChatStore(runtime), bus = createEventBus();
    return { store, bus, engine: createChatEngine({ runtime, store, bus, models, settings: () => settings, extensions: [] }) };
  };
  let session = open();
  const { id } = session.engine.createConversation({ project, permission });
  const servers: Awaited<ReturnType<typeof startWorkbench>>[] = [];
  t.after(async () => {
    await Promise.all(servers.map(server => server.close()));
    await session.engine.close();
    session.store.db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** Bind the same authenticated send endpoint as the workbench. */
  async function http() {
    const server = await startWorkbench({ list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) }, {
      port: 0, chat: { ...session, models, settings: { get: () => settings, update: () => settings },
        memory: { read: () => ({ memory: '', user: '', revision: '' }), write: () => ({ memory: '', user: '', revision: '' }) },
        skills: { list: () => [] } },
    });
    servers.push(server);
    const url = new URL(server.url), token = new URLSearchParams(url.hash.slice(1)).get('key');
    assert.ok(token);
    const headers = { authorization: `Bearer ${token}`, origin: url.origin, 'content-type': 'application/json' };
    return {
      send: (body: unknown, conversationId = id) => fetch(`${url.origin}/api/chat/conversations/${conversationId}/send`, {
        method: 'POST', headers, body: JSON.stringify(body),
      }),
    };
  }

  return {
    id, project, faux, features, http, model: info,
    get store() { return session.store; },
    get engine() { return session.engine; },
    async reopen() {
      await session.engine.close();
      session.store.db.close();
      session = open();
    },
    ended: (turnId: string) => waitFor(() => {
      const turn = session.store.getTurn(turnId);
      return turn?.endedAt && turn.status !== 'running' ? turn : undefined;
    }, `turn ${turnId} to end`),
  };
}

/** Construct the exact operator request without any model-authored decision fields. */
function decide(kind: 'approve' | 'dismiss', turnId: string) {
  return { text: '', planAction: { kind, turnId } };
}

/** Assert a readable rejection from the real HTTP boundary. */
async function rejectsResponse(result: Promise<Response>, status: number, reason?: RegExp) {
  const response = await result, text = await response.text();
  assert.equal(response.status, status, text);
  if (reason) assert.match(JSON.parse(text).error, reason);
}

test('a running plan is read-only even when the user normally grants full write access', async t => {
  const f = fixture(t, 'full'), http = await f.http();
  const release = Promise.withResolvers<void>();
  let started = false;
  const target = join(f.project, 'must-not-write.txt');
  f.faux.setResponses([
    async () => {
      started = true;
      await release.promise;
      return answer(fauxToolCall('write', { path: target, content: 'unexpected write' }), { stopReason: 'toolUse' });
    },
    answer('计划正文：先检查位置，再修改目标文件。'),
  ]);
  const { turnId } = await f.engine.send(f.id, { text: '/plan 调整目标文件' });
  try {
    const running = f.engine.getConversation(f.id).turns[0];
    assert.equal(running?.access, 'read');
    assert.deepEqual(running?.planReview, { kind: 'draft', project: f.project });
    await waitFor(() => started ? true : undefined, 'plan provider to start');
    for (const body of [{ text: '直接写' }, { text: '排队写', mode: 'queue' }, { text: '/plan 修订' }, decide('approve', turnId)]) {
      await rejectsResponse(http.send(body), 409, /计划|运行/u);
    }
    assert.deepEqual(f.engine.steerQueue!(f.id), []);
  } finally {
    release.resolve();
  }
  const draft = await f.ended(turnId);
  assert.equal(draft.status, 'done', JSON.stringify(draft.blocks));
  assert.ok(draft.blocks.some(block => block.kind === 'tool' && block.name === 'write' && block.status !== 'done'));
  assert.equal(existsSync(target), false);
  await assert.rejects(f.engine.send(f.id, { text: '直接执行', delivery: 'followUp' }), /计划/u);
  await assert.rejects(f.engine.messageAction!(f.id, { turnId, mode: 'regenerate' }), /计划/u);
  await assert.rejects(f.engine.continue(f.id, turnId), /计划/u);
  await assert.rejects(f.engine.runToCompletion(f.id, { text: '绕过发送入口' }), /计划/u);
  assert.equal(f.store.listTurns(f.id).length, 1);
});

test('an exact approval starts one execution after reopening and still requires an ordinary write approval', async t => {
  const f = fixture(t);
  f.faux.setResponses([answer([fauxText('计划第一部分'), fauxText('计划第二部分')])]);
  const { turnId } = await f.engine.send(f.id, { text: '/plan 记录本地结果' });
  assert.equal((await f.ended(turnId)).status, 'done');
  const calls = f.faux.state.callCount;
  await f.reopen();
  assert.equal(f.faux.state.callCount, calls);
  assert.equal(f.engine.getConversation(f.id).turns[0]?.planReview?.kind, 'draft');
  assert.ok(f.engine.isBusy);
  assert.equal(f.engine.isBusy(f.id), false);

  const http = await f.http();
  const target = join(f.project, 'result.txt'), prompts: string[] = [];
  f.faux.setResponses([
    context => {
      const prompt = context.messages.findLast(message =>
        message.role === 'user' && JSON.stringify(message.content).includes('【用户批准的计划】'));
      prompts.push(JSON.stringify(prompt));
      return answer(fauxToolCall('write', { path: target, content: 'approved' }), { stopReason: 'toolUse' });
    },
    answer('已记录。'), answer('已记录。'),
  ]);
  const responses = await Promise.all([http.send(decide('approve', turnId)), http.send(decide('approve', turnId))]);
  assert.deepEqual(responses.map(item => item.status).sort(), [200, 409]);
  const { turnId: executionId } = await responses.find(item => item.ok)!.json();
  const execution = f.store.getTurn(executionId);
  assert.equal(execution?.access, 'edit');
  assert.deepEqual(execution?.planReview, { kind: 'execution', draftTurnId: turnId });
  const approval = await waitFor(() => f.store.getTurn(executionId)?.blocks.find(b => b.kind === 'approval' && b.decision === 'pending'), 'normal write approval');
  assert.equal(approval.kind, 'approval');
  assert.equal(existsSync(target), false);
  assert.match(prompts[0]!, /计划第一部分/u);
  assert.match(prompts[0]!, /计划第二部分/u);
  f.engine.resolveApproval(approval.approvalId, 'allow');
  await f.ended(executionId);
  assert.equal(readFileSync(target, 'utf8'), 'approved');
  await f.reopen();
  await assert.rejects(f.engine.send(f.id, decide('approve', turnId)), /计划|最新/u);
  f.store.saveTurn({ ...(await f.ended(executionId)), hidden: true });
  await assert.rejects(f.engine.send(f.id, decide('approve', turnId)), /计划|最新/u);
  assert.deepEqual(f.store.listTurns(f.id, true).map(turn => turn.id), [turnId, executionId]);
});

test('revisions and dismissals are bound to the latest visible draft in the same conversation and project', async t => {
  const f = fixture(t), http = await f.http();
  f.faux.setResponses([answer('初版计划'), answer('修订计划'), answer('普通响应')]);
  const first = await f.engine.send(f.id, { text: '/plan 初版' });
  await f.ended(first.turnId);
  const second = await f.engine.send(f.id, { text: '/plan 修订' });
  const revised = await f.ended(second.turnId);
  assert.equal(revised.access, 'read');
  await rejectsResponse(http.send(decide('approve', first.turnId)), 409, /计划|最新/u);
  const other = f.engine.createConversation({ project: f.project });
  await rejectsResponse(http.send(decide('approve', second.turnId), other.id), 409, /计划|最新/u);
  const current = f.store.getConversation(f.id)!;
  const elsewhere = join(f.project, 'other-project');
  mkdirSync(elsewhere);
  f.store.saveConversation({ ...current, project: elsewhere });
  await rejectsResponse(http.send(decide('approve', second.turnId)), 409, /项目/u);
  f.store.saveConversation(current);

  f.store.saveTurn({ ...revised, hidden: true });
  await rejectsResponse(http.send(decide('approve', second.turnId)), 409, /计划|最新/u);
  await rejectsResponse(http.send(decide('approve', first.turnId)), 409, /计划|最新/u);
  f.store.saveTurn(revised);
  const dismissed = await http.send(decide('dismiss', second.turnId));
  assert.equal(dismissed.status, 200, await dismissed.clone().text());
  assert.deepEqual(await dismissed.json(), { turnId: second.turnId });
  assert.deepEqual(f.store.getTurn(second.turnId)?.planReview, { kind: 'draft', project: f.project, dismissed: true });
  await rejectsResponse(http.send(decide('approve', second.turnId)), 409, /计划|最新/u);
  await assert.rejects(f.engine.messageAction!(f.id, { turnId: second.turnId, mode: 'regenerate' }), /计划/u);
  const plain = await f.engine.send(f.id, { text: '普通消息' });
  assert.equal((await f.ended(plain.turnId)).planReview, undefined);
});

test('an interrupted draft or a tool preamble without final text cannot be approved', async t => {
  const f = fixture(t), http = await f.http();
  f.faux.setResponses([
    answer([fauxText('先读取现状'), fauxToolCall('read', { path: 'fixture.txt' })], { stopReason: 'toolUse' }), answer('   '),
  ]);
  const { turnId } = await f.engine.send(f.id, { text: '/plan 检查文件' });
  assert.ok((await f.ended(turnId)).blocks.some(block => block.kind === 'text' && block.text.trim()));
  await rejectsResponse(http.send(decide('approve', turnId)), 409, /计划|正文/u);
  const release = Promise.withResolvers<void>();
  f.faux.setResponses([async () => { await release.promise; return answer('中断后晚到的正文'); }]);
  const next = await f.engine.send(f.id, { text: '/plan 再次检查' });
  const aborting = f.engine.abort(f.id);
  release.resolve();
  await aborting;
  const stopped = await f.ended(next.turnId);
  assert.equal(stopped.status, 'aborted');
  await rejectsResponse(http.send(decide('approve', next.turnId)), 409, /计划|正文/u);
  assert.equal((await http.send(decide('dismiss', next.turnId))).status, 200);
});

test('a length-truncated plan stays incomplete even when it has visible text', async t => {
  const f = fixture(t), http = await f.http();
  f.faux.setResponses([answer('计划只写到这里', { stopReason: 'length' })]);
  const response = await http.send({ text: '/plan 检查截断' });
  assert.equal(response.status, 200, await response.clone().text());
  const { turnId } = await response.json();
  const draft = await f.ended(turnId);
  assert.ok(draft.blocks.some(block => block.kind === 'text' && block.text.includes('计划只写到这里')));
  assert.equal(draft.status, 'incomplete');
  await f.reopen();
  await rejectsResponse((await f.http()).send(decide('approve', turnId)), 409, /计划|正文/u);
  assert.equal(f.store.listTurns(f.id, true).length, 1);
});

test('ordinary send with the gate enabled reserves the new turn without loading all historical turns', async t => {
  const f = fixture(t);
  f.faux.setResponses([answer('旧轮正文'), answer('新轮正文')]);
  const first = await f.engine.send(f.id, { text: '已有历史' });
  await f.ended(first.turnId);
  const history = t.mock.method(f.store, 'listTurns');
  const requestId = randomUUID();
  const second = await f.engine.send(f.id, { text: '普通发送', requestId });
  assert.equal(history.mock.callCount(), 0, 'accepting the send must not deserialize all stored turns');
  assert.equal(f.store.getTurn(second.turnId)?.parentTurnId, first.turnId);
  await f.ended(second.turnId);
  await f.reopen();
  assert.deepEqual(await f.engine.send(f.id, { text: '普通发送', requestId }), { ...second, duplicate: true });
});

const planImage = {
  kind: 'image', name: 'one.png', mime: 'image/png', reference: '@图片1',
  dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAPSURBVBhXY2BoYPjPgAwAFgQBgKD8osYAAAAASUVORK5CYII=',
} satisfies Attachment;

test('approval after a revision and restart carries the original constraints, revision and attachments into the actual model input', async t => {
  const f = fixture(t, 'ask', true), http = await f.http();
  const original = '只允许改 A，不准改 B。参考 @图片1。';
  const revision = '修改测试顺序，先跑回归再总结。';
  const attachments = [{ kind: 'file', path: 'fixture.txt' }, planImage] satisfies Attachment[];
  f.faux.setResponses([answer('初版计划'), answer('修订后的计划只写出执行次序')]);
  const first = await http.send({ text: `/plan ${original}`, attachments });
  assert.equal(first.status, 200, await first.clone().text());
  await f.ended((await first.json()).turnId);
  const second = await http.send({ text: `/plan ${revision}` });
  assert.equal(second.status, 200, await second.clone().text());
  const draft = await f.ended((await second.json()).turnId);
  await f.reopen();

  let sent: unknown;
  f.faux.setResponses([context => {
    sent = context.messages.findLast(part =>
      part.role === 'user' && JSON.stringify(part.content).includes('【用户批准的计划】'))?.content;
    return answer('已按计划执行。');
  }]);
  const approval = await (await f.http()).send(decide('approve', draft.id));
  assert.equal(approval.status, 200, await approval.clone().text());
  const execution = await f.ended((await approval.json()).turnId);
  assert.equal(execution.status, 'done', JSON.stringify(execution.blocks));
  assert.deepEqual(execution.attachments, attachments);
  assert.ok(execution.userText.includes(original));
  assert.ok(execution.userText.includes(revision));
  assert.ok(Array.isArray(sent), JSON.stringify({ sent, calls: f.faux.state.callCount }));
  const text = sent.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
  for (const expected of [original, revision, '修订后的计划只写出执行次序', 'local read evidence']) {
    assert.ok(text.includes(expected), expected);
  }
  assert.ok(sent.some(part => part.type === 'image' && part.mimeType === planImage.mime && part.data === planImage.dataBase64),
    'the approved prompt must reach the model with the original image bytes');
});

test('approval refuses a changed image model before reserving an execution', async t => {
  const f = fixture(t, 'ask', true), http = await f.http();
  f.faux.setResponses([answer('保留图片的计划')]);
  const { turnId } = await f.engine.send(f.id, { text: '/plan 参考 @图片1', attachments: [planImage] });
  await f.ended(turnId);
  f.model.id = 'fake/different-model';
  await rejectsResponse(http.send(decide('approve', turnId)), 409, /图片.*模型|模型.*图片/u);
  assert.deepEqual(f.store.listTurns(f.id, true).map(turn => turn.id), [turnId]);
});

test('a removed workspace file blocks approval before a new turn is reserved', async t => {
  const f = fixture(t), http = await f.http();
  f.faux.setResponses([answer('附有工作区文件的计划')]);
  const { turnId } = await f.engine.send(f.id, { text: '/plan 参考文件', attachments: [{ kind: 'file', path: 'fixture.txt' }] });
  assert.equal((await f.ended(turnId)).status, 'done');
  rmSync(join(f.project, 'fixture.txt'));
  await rejectsResponse(http.send(decide('approve', turnId)), 409, /计划附件.*fixture\.txt/u);
  assert.deepEqual(f.store.listTurns(f.id, true).map(turn => turn.id), [turnId]);
});

test('a plan with an original video is refused before recording a draft', async t => {
  const f = fixture(t), http = await f.http();
  await rejectsResponse(http.send({ text: '/plan 分析视频', attachments: [{ kind: 'video', name: 'clip.mp4', mime: 'video/mp4',
    path: 'clip.mp4', sizeBytes: 3, durationSec: 1, frames: [], original: { scope: 'a'.repeat(64), dataBase64: 'AAAA' } }] }), 409, /计划.*视频|视频.*计划/u);
  assert.deepEqual(f.store.listTurns(f.id, true), []);
  assert.equal(f.faux.state.callCount, 0);
});

test('the disabled flag preserves ordinary sends and plan decisions reject mixed or unknown input', async t => {
  const f = fixture(t), http = await f.http();
  f.features.planGate = false;
  f.faux.setResponses([answer('旧入口的响应')]);
  const { turnId } = await f.engine.send(f.id, { text: '/plan 原样发送' });
  const plain = await f.ended(turnId);
  assert.equal(plain.planReview, undefined);
  assert.equal(plain.access, 'edit');
  await rejectsResponse(http.send(decide('approve', turnId)), 409, /计划/u);
  f.features.planGate = true;
  const nonCoding = f.engine.createConversation({ project: f.project, origin: 'assistant' });
  await rejectsResponse(http.send({ text: '/plan 在助手中运行' }, nonCoding.id), 409, /会话/u);
  await rejectsResponse(http.send({ text: '/plan ' }), 409, /计划|任务/u);
  const request = decide('approve', turnId);
  for (const bad of [
    { ...request, text: '多余文本' },
    { ...request, attachments: [{ kind: 'file', path: 'fixture.txt' }] },
    { ...request, planAction: { ...request.planAction, force: true } },
    { ...request, planAction: { ...request.planAction, kind: 'execute' } },
    { ...request, planAction: { kind: 'approve' } },
  ]) await rejectsResponse(http.send(bad), 400);
  assert.equal(f.store.listTurns(f.id).length, 1);
});
