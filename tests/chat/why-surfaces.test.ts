import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createChatStack } from '../../src/chat/index.ts';
import { startWorkbench, type WorkbenchController } from '../../src/workbench/server.ts';
import type { ModelInfo } from '../../src/chat/types.ts';
import { ModelRuntime } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { fauxAssistantMessage, fauxProvider } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import { tmpRoot } from '../helpers/platform.ts';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
const digest = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');
const controller: WorkbenchController = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };

test('authenticated product HTTP and the read-only CLI return the same durable explanation', async t => {
  const scratch = mkdtempSync(join(tmpRoot, 'why-surfaces-'));
  const runtime = join(scratch, 'runtime');
  const project = join(scratch, 'project');
  mkdirSync(project);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === '127.0.0.1') return originalFetch(input, init);
    return Promise.reject(new Error('Offline test blocked an external request'));
  };
  let stack: Awaited<ReturnType<typeof createChatStack>> | undefined;
  let server: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  t.after(async () => {
    try { await server?.close(); await stack?.close(); }
    finally {
      stack?.store.db.close();
      globalThis.fetch = originalFetch;
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const chat = stack = await createChatStack(runtime);
  const faux = fauxProvider({ provider: 'faux', api: 'faux', tokensPerSecond: 5000, models: [{ id: 'faux-1', input: ['text'] }] });
  const model: ModelInfo = { id: 'faux/faux-1', label: 'Fixture', source: 'custom', providerId: 'faux', api: 'openai-completions',
    toolCall: true, reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  chat.models.list = () => [model];
  chat.models.pick = () => model;
  chat.models.get = id => id === model.id ? model : null;
  chat.models.register = async (runtime, id) => {
    assert.equal(id, model.id);
    assert.ok(runtime instanceof ModelRuntime);
    runtime.registerNativeProvider(faux.provider);
    return runtime.getModel('faux', 'faux-1');
  };
  const owner = chat.engine.createConversation({ project, modelId: model.id });
  const other = chat.engine.createConversation({ project, modelId: model.id });
  const firstRules = 'private-rule-fixture with trailing whitespace\n';
  mkdirSync(join(project, '.harness'), { recursive: true });
  writeFileSync(join(project, '.harness', 'rules.md'), firstRules);
  faux.setResponses([fauxAssistantMessage('private-answer-fixture'), fauxAssistantMessage('second private answer')]);
  server = await startWorkbench(controller, { port: 0, chat });
  const entry = new URL(server.url);
  const key = new URLSearchParams(entry.hash.slice(1)).get('key');
  assert.ok(key);
  const auth = { authorization: `Bearer ${key}` };
  const endpoint = (id: string, turnId: string) => `${entry.origin}/api/chat/conversations/${id}/turns/${turnId}/why`;
  const get = (id: string, turnId: string, headers: HeadersInit = auth) => fetch(endpoint(id, turnId), { headers });
  const settled = Promise.withResolvers<void>();
  const unsubscribe = chat.bus.subscribe(event => {
    if (event.type === 'turn' && event.turn.conversationId === owner.id && event.turn.status !== 'running') settled.resolve();
  });
  const sent = await fetch(`${entry.origin}/api/chat/conversations/${owner.id}/send`, {
    method: 'POST', headers: { ...auth, origin: entry.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'private-prompt-fixture' }),
  });
  assert.equal(sent.status, 200, await sent.clone().text());
  const { turnId } = await sent.json();
  try { await Promise.race([settled.promise, new Promise((_, reject) => setTimeout(reject, 5000, Error('turn did not settle')).unref())]); }
  finally { unsubscribe(); }
  const secondRules = 'updated private rule';
  writeFileSync(join(project, '.harness', 'rules.md'), secondRules);
  const cronRun = randomUUID();
  const { turn: second } = await chat.engine.runToCompletion(owner.id, { text: 'next private prompt', launch: { triggerKind: 'cron', runId: cronRun } });
  const response = await get(owner.id, turnId);
  assert.equal(response.status, 200);
  const why = await response.json();
  assert.equal(why.launch.trigger, 'manual');
  assert.equal(why.launch.runId, null);
  assert.equal(why.launch.ruleVersion, null);
  assert.ok(why.launch.event.eventId);
  assert.equal(why.projectRules.ruleVersion, digest(firstRules));
  assert.equal(why.result.status, 'done');
  assert.ok(why.result.provenance.journal.eventId);
  assert.ok(why.usage.recordedSteps > 0);
  const cronWhy = await (await get(owner.id, second.id)).json();
  assert.equal(cronWhy.launch.sessionOrigin, 'user');
  assert.equal(cronWhy.launch.trigger, 'cron');
  assert.equal(cronWhy.launch.runId, cronRun);
  assert.equal(cronWhy.projectRules.ruleVersion, digest(secondRules));
  assert.doesNotMatch(JSON.stringify(why), /private-|updated private/);
  assert.equal((await get(owner.id, turnId, {})).status, 401);
  assert.equal((await get(owner.id, turnId, { ...auth, origin: 'http://example.invalid' })).status, 403);
  assert.equal((await get(owner.id, 'invalid')).status, 400);
  assert.equal((await get(owner.id, randomUUID())).status, 404);
  assert.equal((await get(other.id, turnId)).status, 404);
  assert.equal((await fetch(endpoint(owner.id, turnId), { method: 'PATCH', headers: {
    ...auth, origin: entry.origin, 'content-type': 'application/json',
  }, body: '{}' })).status, 405);

  const env = { ...process.env, HARNESS_DATA_ROOT: scratch, HARNESS_DESKTOP: '0' };
  const invoke = (...args: string[]) => run(process.execPath, [cli, '--runtime', runtime, 'why', ...args], { env });
  const runtimeEntries = readdirSync(runtime);
  const { stdout } = await invoke(turnId);
  assert.equal(stdout.trimEnd().split('\n').length, 1);
  assert.deepEqual(JSON.parse(stdout), why);
  assert.deepEqual(readdirSync(runtime), runtimeEntries);
  assert.equal(existsSync(join(runtime, 'operation.sqlite')), false);
  await assert.rejects(invoke('invalid'), /stable turn UUID/);
  await assert.rejects(invoke(turnId, 'extra'), /usage/);
  const missingRuntime = join(scratch, 'missing');
  await assert.rejects(run(process.execPath, [cli, '--runtime', missingRuntime, 'why', turnId], { env }), /No visible turn found/);
  assert.equal(existsSync(missingRuntime), false);
  const protocol = JSON.stringify({ id: 1, action: 'why', args: { turn_id: turnId } }) + '\n';
  const terminal = spawnSync(process.execPath, [cli, '--runtime', runtime, 'interactive'], { env, input: protocol, encoding: 'utf8' });
  assert.equal(terminal.status, 0, terminal.stderr);
  assert.deepEqual(JSON.parse(terminal.stdout.trimEnd().split('\n').at(-1)!), { id: 1, ok: true, result: why });
  const rpc = spawnSync(process.execPath, [cli, '--runtime', runtime, 'rpc'], { env, input: protocol, encoding: 'utf8' });
  assert.equal(rpc.status, 0, rpc.stderr);
  assert.deepEqual(JSON.parse(rpc.stdout), { id: 1, ok: false, error: 'why requires a human operator' });
  const stored = chat.store.getTurn(turnId)!;
  chat.store.saveTurn({ ...stored, hidden: true });
  assert.equal((await get(owner.id, turnId)).status, 404);
  await assert.rejects(invoke(turnId), /No visible turn found/);
  const journal = join(runtime, 'chat-events.jsonl');
  const committedSize = statSync(journal).size;
  appendFileSync(journal, 'private-corrupt-row\n');
  try {
    const failed = await get(owner.id, second.id);
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { error: 'Unable to read turn evidence' });
    await assert.rejects(invoke(second.id), /Unable to read turn evidence/);
  } finally { truncateSync(journal, committedSize); }
});
