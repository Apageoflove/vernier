/** Offline end-to-end command ingress through the production bot, event bus and SQLite bindings. */
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createBot, type BotFetcher } from '../../src/chat/bot/index.ts';
import { createBunny } from '../../src/chat/bunny.ts';
import { projectMemoryBindings } from '../../src/chat/memory-grants.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEngine, Conversation, Turn } from '../../src/chat/types.ts';
import { createWorkItems } from '../../src/chat/work-items.ts';
import { tmpRoot } from '../helpers/platform.ts';

/** Bound the asynchronous adapter poll and event delivery. */
async function until(ready: () => boolean) {
  for (let i = 0; i < 120 && !ready(); i++) await wait(5);
  assert.ok(ready(), 'offline Telegram response timed out');
}

/** Only the HTTP boundary and model are simulated. No network or model client is constructed. */
async function host(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpRoot, 'bunny-host-')));
  const store = openChatStore(root);
  const bus = createEventBus();
  const settings = defaultSettings();
  settings.bot = { ...settings.bot, project: root, enabled: true, access: 'edit',
    channels: [{ kind: 'telegram', token: '1:offline', proxy: '', enabled: true, allowUsers: ['11', '22', '33'] }] };
  const project = projectStore(store.db).insert({ path: root });
  const scope = { projectId: project.id, conversationId: 'desktop' };
  const out: string[] = [];
  const calls: Parameters<ChatEngine['runToCompletion']>[] = [];
  const gate = Promise.withResolvers<void>();
  let poll = Promise.withResolvers<unknown[]>();
  let sequence = 0;
  const fetcher: BotFetcher = async (url, init) => {
    const ok = (result: unknown) => ({ status: 200, text: async () => JSON.stringify({ ok: true, result }) });
    if (url.endsWith('/getMe')) return ok({ username: 'bunny' });
    if (url.endsWith('/sendMessage')) { out.push(JSON.parse(init.body!).text); return ok({}); }
    if (!url.endsWith('/getUpdates')) throw Error('Unexpected external action');
    const pending = poll;
    const abort = () => pending.resolve([]);
    init.signal?.addEventListener('abort', abort, { once: true });
    try { return ok(await pending.promise); }
    finally { init.signal?.removeEventListener('abort', abort); }
  };
  const engine = {
    createConversation(input) {
      const c = { ...input, id: input.origin === 'user' ? 'desktop' : 'chat-' + sequence, title: 'test',
        createdAt: 'now', updatedAt: 'now', lastStatus: 'idle', archived: false } as Conversation;
      store.saveConversation(c);
      return c;
    },
    async runToCompletion(id, input) {
      calls.push([id, input]);
      const turn: Turn = { id: 'real-' + calls.length, conversationId: id, access: input.access, status: 'running',
        userText: input.text, startedAt: 'now', endedAt: null, modelId: null, usage: null, blocks: [], attachments: [], undone: false };
      store.saveTurn(turn);
      assert.ok(input.launch);
      bus.emit({ type: 'turn_launched', conversationId: id, payload: { ...input.launch, turnId: turn.id } });
      await gate.promise;
      turn.status = 'done';
      turn.blocks.push({ id: 'answer', kind: 'text', text: '公开答复' });
      turn.endedAt = 'later';
      store.saveTurn(turn);
      bus.emit({ type: 'turn', turn });
      return { turn, text: '不要从这里取产物' };
    },
  } satisfies Pick<ChatEngine, 'createConversation' | 'runToCompletion'>;
  engine.createConversation({ project: root, origin: 'user' });
  const bunny = createBunny({ store, bus, engine, canAccessProject: p => p.id === project.id });
  const bot = createBot({ store, engine, bus, rateLimitMs: 0, fetcher, pairedSenders: () => ['11', '22'],
    settings: { get: () => settings, update: () => settings } });
  t.after(async () => { gate.resolve(); await bot.stop(); bunny.close(); store.db.close(); });
  bot.attachBunny(bunny);
  bot.start();
  await bot.applySettings();
  /** Feed exactly one synthetic update and wait for its reply. */
  async function send(text: string, sender = 11, type = 'private') {
    const previous = out.length;
    const pending = poll;
    poll = Promise.withResolvers<unknown[]>();
    pending.resolve([{ update_id: ++sequence, message: { text, chat: { type, id: 7 }, from: { id: sender } } }]);
    await until(() => out.length > previous);
    return out[previous]!;
  }
  /** Bind only the first sender explicitly via the desktop's directed-memory settings. */
  async function prepare() {
    assert.match(await send('/library'), /绑定/);
    const binding = projectMemoryBindings(store, 'desktop');
    const principal = String(binding.list().bots.find(row => row.sender === '11')!.id);
    const audience = String(binding.change(principal, true).bots.find(row => row.id === principal)!.audience);
    const space = bunny.createSpace({ ...scope, name: '定向空间', audience });
    bunny.createSpace({ ...scope, name: '绝密空间' });
    const items = createWorkItems({ db: store.db, canAccessProject: () => true });
    const ids = { projectId: project.id, requestId: 'host' };
    items.proposeRevision({ ...ids, expectedRevision: 0, change: { kind: 'create', title: '确认时间', tasks: [
      { id: 'task', kind: 'task', originalText: '查季度', doneWhen: '附上来源' },
      { id: 'check', kind: 'check', taskId: 'task', originalText: '核对时间', doneWhen: '来源一致' },
    ] } });
    const itemId = items.approveRevision(ids).itemId;
    const targetConversationId = store.listConversations().find(c => c.origin.includes(':private:'))!.id;
    const assignment = bunny.assign({ ...scope, itemId, spaceId: space.id, targetConversationId });
    return { assignment, binding, principal };
  }
  return { bunny, bot, send, prepare, gate, calls, scope };
}

test('help discovers Bunny and /library never falls through to chat, group, unpaired or another sender', async t => {
  const f = await host(t);
  assert.match(await f.send('/help'), /\/library/);
  assert.match(await f.send('/bunny'), /\/handoff/);
  const { assignment, binding, principal } = await f.prepare();
  const library = await f.send('/library@bunny');
  assert.match(library, /定向空间/);
  assert.match(library, /确认时间/);
  assert.ok(library.includes(assignment.id));
  assert.doesNotMatch(library, /绝密空间/);
  assert.match(await f.send('/library', 33), /配对/);
  assert.match(await f.send('/library', 11, 'group'), /私聊/);
  assert.doesNotMatch(await f.send('/library', 22), /定向空间|确认时间/);
  assert.doesNotMatch(await f.send('/bunny run ' + assignment.id, 22), /已提交/);
  binding.change(principal, false);
  assert.doesNotMatch(await f.send('/library'), /定向空间|确认时间/);
  assert.equal(f.calls.length, 0);
});

test('a bot job stays read-only, remains observable during execution and can follow /new by explicit handoff', async t => {
  const f = await host(t);
  const { assignment } = await f.prepare();
  assert.match(await f.send('/bunny run ' + assignment.id), /已提交/);
  assert.match(await f.send('/library'), /运行中/);
  assert.equal(f.calls[0]![1].access, 'read');
  assert.deepEqual(f.calls[0]![1].launch, { triggerKind: 'bot' });
  assert.doesNotMatch(await f.send('/bunny run ' + assignment.id), /已提交/);
  f.gate.resolve();
  await until(() => f.bunny.library(f.scope).artifacts.length === 1);
  assert.match(await f.send('/artifacts'), /real-1/);
  assert.match(await f.send('/new'), /新对话/);
  assert.doesNotMatch(await f.send('/bunny run ' + assignment.id), /已提交/);
  assert.match(await f.send('/handoff ' + assignment.id), /已接续/);
  assert.match(await f.send('/bunny run ' + assignment.id), /已提交/);
  await until(() => f.bunny.library(f.scope).artifacts.length === 2);
  assert.equal(f.calls.length, 2);
  assert.notEqual(f.calls[0]![0], f.calls[1]![0]);
  assert.match(f.calls[1]![1].text, /公开答复/);
});

test('Bunny parser reserves malformed commands, supports addressed Telegram commands and leaves chat alone', async () => {
  const { parseBunnyCommand } = await import('../../src/chat/bot/bunny-commands.ts');
  assert.equal(parseBunnyCommand('/bunny run anything extra')?.kind, 'help');
  assert.equal(parseBunnyCommand('/handoff')?.kind, 'help');
  assert.equal(parseBunnyCommand('/library@mybot')?.kind, 'library');
  assert.equal(parseBunnyCommand('/bunny run id')?.kind, 'run');
  assert.equal(parseBunnyCommand('普通问题 /library'), null);
  assert.equal(parseBunnyCommand('/control'), null);
});
