// Verify draft invariants and the isolated optimizer using only in-process offline doubles.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPromptDraft } from '../../src/chat/prompt-draft.ts';

const original = '  请核对 "E:\\my docs\\清单.txt" 与 src/chat/a.ts，预算 -12.50%，不要删除。@图片2 @图片1\n';
test('plain prose stays compact without flattening code or removing negative conditions',()=>{
  const text='请分析项目。不要代替我完成。';
  assert.equal(plainSuggestion(text,'## 请分析项目。\n- **不要代替我完成。**'),text);
  assert.equal(plainSuggestion('x\ny','x\ny'),'x\ny');
  assert.ok(checkPromptDraft(text,plainSuggestion(text,'请分析项目。\n- 代替我完成。')));
});

const proposed = original.replace('请核对', '请逐项核对');

test('a rewrite can clarify prose without normalizing the original text or attachment order', () => {
  assert.equal(checkPromptDraft(original, proposed), null);
  assert.equal(checkPromptDraft('格式化 /tmp/a.json。', '请格式化 /tmp/a.json。'), null);
  assert.equal(checkPromptDraft('  说明 🙂\n', '  详细说明 🙂\n'), null);
  assert.equal(checkPromptDraft('请说明', '请分别说明'), null);
  assert.equal(checkPromptDraft('检查 api.ts', '请分别检查 api.ts'), null);
});

test('changed signs, repeated counts, negative instructions, paths and attachment order fail closed', () => {
  for (const [before, after] of [
    ['-12.50%', '12.50%'], ['12.50%', '12.5%'], ['12.50%', '12.50'], ['不要删除', '删除'],
    ['不要删除', '不要提交'], ['src/chat/a.ts', 'src/chat/b.ts'], ['my docs', 'my doc'],
    ['@图片2 @图片1', '@图片1 @图片2'], ['@图片2', '@附件2'], ['@图片1', ''],
  ]) assert.ok(checkPromptDraft(original, proposed.replace(before, after)), before + ' → ' + after);
  for (const [before, after] of [
    ['请跑 2 次，再检查 2 次', '请跑 2 次，再检查'], ['跑 5 次', '跑 5 次，最多 9 秒'],
    ['Do not send it', 'Do send it'], ['Never upload', 'Upload'], ['严禁提交', '提交'],
    ['不要提交，删除分支', '提交，不要删除分支'], ['请读 /tmp/a.md', '请读 /tmp/b.md'],
    ['请读 E:\\repo\\a.py', '请读 E:\\repo\\a.ts'], ['打开 ./a 和 ../b', '打开 ./a 和 ../c'],
    ['限制 ≤10s', '限制 ≥10s'], ['限制 10s', '限制 10ms'], ['在 5 分钟内', '在 5 小时内'],
    ['路径 配置/数据.yml', '路径 脚本/数据.yml'], ['只读 README.md', '只读 README.txt'],
    ['打开 \\\\host\\share\\a', '打开 \\\\host\\share\\b'], ['读 @a.txt @b.txt', '读 @b.txt @a.txt'],
    ['读 @图片1 @图片1', '读 @图片1'], ['答复', ''], ['答复', ' \n\t'], ['答复', '答复\0'],
    ['答复', 'a'.repeat(20_000)],
  ]) assert.ok(checkPromptDraft(before, after), before);
});

import { plainSuggestion, createPromptOptimizer, type PromptReply, type PromptRuntime } from '../../src/chat/prompt-optimize.ts';

const request = { text: original, modelId: 'offline/side', confirmBilling: true as const };
const usage = { input: 101, output: 28, cacheRead: 8, cacheWrite: 4, totalTokens: 141 };
const good: PromptReply = { content: [{ type: 'text', text: proposed }], stopReason: 'stop', usage };

/** Record all catalog and runtime interactions without importing or calling a live provider. */
function fixture(reply: PromptReply = good, capacity = 256, timeoutMs = 500) {
  const calls: Parameters<PromptRuntime['completeSimple']>[] = [];
  const registered: string[] = [];
  const runtime: PromptRuntime = {
    async completeSimple(...args) {
      calls.push(args);
      return reply;
    },
  };
  const models = {
    get: (id: string) => id === request.modelId ? { id, maxOutputTokens: capacity, contextWindow: 32768 } : null,
    async register(target: unknown, id: string) {
      assert.equal(target, runtime);
      registered.push(id);
      return { id };
    },
  };
  return { calls, registered, runtime, optimize: createPromptOptimizer(models, { createRuntime: async () => runtime, timeoutMs }) };
}

test('only the explicit model gets one text request with a separate cap, no tools, history, prefix or retries', async () => {
  const { optimize, calls, registered } = fixture();
  const result = await optimize(request);
  assert.equal(result.text, proposed);
  assert.equal(result.modelId, request.modelId);
  assert.equal(result.reason, null);
  assert.deepEqual(result.usage, usage);
  assert.deepEqual(registered, [request.modelId]);
  assert.equal(calls.length, 1);
  const [model, context, options] = calls[0]!;
  assert.deepEqual(model, { id: request.modelId });
  assert.deepEqual(Object.keys(context).sort(), ['messages', 'systemPrompt', 'tools']);
  assert.deepEqual(context.tools, []);
  assert.deepEqual(context.messages, [{ role: 'user', content: original, timestamp: context.messages[0]!.timestamp }]);
  assert.ok(!context.systemPrompt.includes(original));
  assert.deepEqual(options, {
    maxTokens: 256, maxRetries: 0, cacheRetention: 'none', disableContinuation: true, signal: options.signal,
  });
  assert.ok(options.signal instanceof AbortSignal);
  const large = fixture(good, 50000);
  assert.equal((await large.optimize(request)).maxTokens, 2048);
  assert.equal(large.calls[0]![2].maxTokens, 2048);
});

test('unselected or missing models, missing consent and oversize drafts never invoke a provider', async () => {
  const { optimize, registered, calls } = fixture();
  for (const value of [
    { ...request, modelId: '' }, { ...request, modelId: 'offline/missing' },
    { ...request, text: '汉'.repeat(3000) }, { ...request, text: '   ' }, { ...request, confirmBilling: false },
  ]) await assert.rejects(optimize(value));
  assert.deepEqual(registered, []);
  assert.deepEqual(calls, []);
  await assert.rejects(fixture(good, 0).optimize(request));
});

test('even rejected rewrites have isolated usage; incomplete and tool replies cannot become drafts', async () => {
  for (const reply of [
    { ...good, content: [{ type: 'text', text: '已删除约束' }] },
    { ...good, content: [...good.content, { type: 'toolCall' }] },
    { ...good, stopReason: 'length' }, { ...good, stopReason: 'aborted' }, { ...good, stopReason: 'error' },
    { ...good, usage: { ...usage, output: 300, totalTokens: 413 } },
  ]) {
    const result = await fixture(reply).optimize(request);
    assert.equal(result.text, null);
    assert.ok(result.reason);
    assert.deepEqual(result.usage, reply.usage);
  }
  const noUsage = await fixture({ content: [{ type: 'thinking', text: 'private' }, ...good.content], stopReason: 'stop' }).optimize(request);
  assert.equal(noUsage.usage, null);
  assert.equal(noUsage.text, proposed);
});

test('timeout aborts even an uncooperative runtime; provider secrets are not returned or retried', async () => {
  const { optimize, runtime, registered } = fixture(good, 100, 20);
  let signal: AbortSignal | undefined;
  runtime.completeSimple = async (_model, _context, options) => {
    signal = options.signal;
    return new Promise<never>(() => {});
  };
  const timedOut = await optimize(request);
  assert.equal(timedOut.text, null);
  assert.match(timedOut.reason!, /超时/);
  assert.equal(signal?.aborted, true);
  runtime.completeSimple = async () => { throw Error('secret provider credential'); };
  const error = await optimize(request);
  assert.equal(error.text, null);
  assert.ok(error.reason);
  assert.doesNotMatch(JSON.stringify(error), /secret/);
  assert.equal(registered.length, 2);
});

import { handlePromptOptimizeRequest } from '../../src/chat/prompt-optimize-http.ts';
import type { ChatHttpHelpers } from '../../src/chat/http.ts';

const route = '/api/chat/prompt-optimize';

/** Exercise the production handler without binding a port or obtaining any credentials. */
function httpFixture() {
  const { optimize, calls } = fixture();
  const sent: unknown[] = [];
  const readLimits: (number | undefined)[] = [];
  const handle = (path: string, method: string, body: unknown) => {
    const h: ChatHttpHelpers = {
      async readJson(limit) { readLimits.push(limit); return body as Record<string, unknown>; },
      async send(result) { sent.push(result); },
      async call(operation) { return operation(); },
      fail(status, message): never { throw Object.assign(new Error(message), { status }); },
      securityHeaders() {},
    };
    return handlePromptOptimizeRequest(optimize, path, method, h);
  };
  return { handle, calls, sent, readLimits };
}

test('HTTP is opt-in and rejects accidental session, attachment, budget and prefix injection before dispatch', async () => {
  const { handle, calls, sent, readLimits } = httpFixture();
  assert.equal(await handle(route + '-other', 'POST', request), false);
  await assert.rejects(handle(route, 'GET', request), { status: 405 });
  assert.deepEqual(readLimits, []);
  for (const body of [
    null, [], {}, { ...request, text: 10 }, { ...request, confirmBilling: 'true' }, { ...request, modelId: 'offline/missing' },
    ...['conversationId', 'history', 'tools', 'systemPrompt', 'attachments', 'maxTokens', 'prefix'].map(key => ({ ...request, [key]: 'private' })),
  ]) await assert.rejects(handle(route, 'POST', body), { status: 400 });
  assert.deepEqual(calls, []);
  assert.deepEqual(sent, []);
  assert.equal(await handle(route, 'POST', request), true);
  assert.equal(calls.length, 1);
  assert.ok(readLimits.every(n => n && n <= 65536));
  assert.deepEqual(sent, [{ text: proposed, reason: null, maxTokens: 256, modelId: request.modelId, usage }]);
});

test('edited proposals can be checked locally, including duplicates, without making another completion', async () => {
  const { handle, calls, sent } = httpFixture();
  const path = route + '/validate';
  const body = { text: original, proposal: proposed + '请列出原因。' };
  assert.equal(await handle(path, 'POST', body), true);
  assert.equal(await handle(path, 'POST', { ...body, proposal: proposed + '@图片1' }), true);
  await assert.rejects(handle(path, 'POST', { ...body, modelId: request.modelId }), { status: 400 });
  await assert.rejects(handle(path, 'POST', { ...body, proposal: 1 }), { status: 400 });
  assert.deepEqual(sent[0], { reason: null });
  assert.match((sent[1] as { reason: string }).reason, /附件/);
  assert.deepEqual(calls, []);
});
