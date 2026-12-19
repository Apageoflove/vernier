import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createEventBus } from '../../src/chat/events.ts';
import { applySettingsPatch, defaultSettings, loadSettings, openChatStore } from '../../src/chat/store.ts';
import type { ChatEvent, Conversation, Turn } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const root = `${tmpRoot}/harness-chat-store-` + process.pid;

test('a damaged settings file is kept once as settings.json.corrupt instead of being overwritten', (t) => {
  const runtime = join(root, 'corrupt-settings');
  mkdirSync(join(runtime, 'chat'), { recursive: true });
  const file = join(runtime, 'chat', 'settings.json');
  const errors: string[] = [];
  t.mock.method(console, 'error', (message: string) => { errors.push(message); });
  for (const damaged of ['fixture-private-settings-value', '{"theme": "dark"']) {
    writeFileSync(file, damaged);
    const settings = loadSettings(runtime);
    assert.deepEqual(settings.get(), defaultSettings());
    assert.equal(readFileSync(file + '.corrupt', 'utf8'), damaged, 'the latest damaged copy is kept under one fixed name');
    settings.update({ fontSize: 18 });
    assert.equal(loadSettings(runtime).get().fontSize, 18);
  }
  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /defaults in use/);
  assert.ok(errors.every(message => !message.includes('fixture-private-settings-value')));
});
mkdirSync(root, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

test('keeps every stored concurrency limit and defaults an unset limit to 8', () => {
  for (const [oldLimit, expected] of [[4, 4], [20, 20], [12, 12]]) {
    const runtime = join(root, `concurrency-${oldLimit}`);
    mkdirSync(join(runtime, 'chat'), { recursive: true });
    writeFileSync(join(runtime, 'chat', 'settings.json'), JSON.stringify({ settingsVersion: 2, subagents: { maxParallel: oldLimit }, learning: { nudgeInterval: 8 } }));
    const settings = loadSettings(runtime);
    assert.equal(settings.get().subagents.maxParallel, expected);
    assert.equal(settings.get().learning.nudgeInterval, 8);
    settings.update({ subagents: { maxParallel: 4 } });
    assert.equal(loadSettings(runtime).get().subagents.maxParallel, 4);
  }
  const unset = join(root, 'concurrency-unset');
  mkdirSync(join(unset, 'chat'), { recursive: true });
  writeFileSync(join(unset, 'chat', 'settings.json'), JSON.stringify({ settingsVersion: 2, subagents: { enabled: true } }));
  assert.equal(loadSettings(unset).get().subagents.maxParallel, 8);
  assert.equal(defaultSettings().subagents.maxParallel, 8);
});

function conversation(id: string, title: string): Conversation {
  const now = new Date().toISOString();
  return { id, title, project: 'E:/agent/harness', modelId: null, mode: 'chat', permission: 'auto-edit', thinking: 'medium', pinned: false,
    archived: false, origin: 'user', createdAt: now, updatedAt: now, lastStatus: 'idle', unread: false };
}
function turn(id: string, conversationId: string, userText: string, answer: string, startedAt: string): Turn {
  return { id, conversationId, userText, attachments: [], modelId: null, status: 'done', blocks: [{ kind: 'text', id: 't', text: answer }],
    usage: null, startedAt, endedAt: startedAt, undone: false };
}

test('conversation and turn CRUD round-trips', () => {
  const store = openChatStore(join(root, 'crud'));
  assert.ok(existsSync(join(root, 'crud', 'chat', 'chat.sqlite')));
  store.saveConversation(conversation('c1', '第一个'));
  store.saveConversation({ ...conversation('c2', '第二个'), updatedAt: '2999-01-01T00:00:00.000Z' });
  assert.deepEqual(store.listConversations().map((c) => c.id), ['c2', 'c1']);
  store.saveTurn(turn('t1', 'c1', 'hello', 'world', '2024-01-01T00:00:00.000Z'));
  store.saveTurn(turn('t2', 'c1', 'second', 'answer', '2024-01-01T00:00:01.000Z'));
  store.saveTurn({ ...turn('t1', 'c1', 'hello', 'world!', '2024-01-01T00:00:00.000Z') });
  assert.deepEqual(store.listTurns('c1').map((t) => t.id), ['t1', 't2']);
  assert.equal(store.getTurn('t1')?.blocks[0]?.kind === 'text' && (store.getTurn('t1')!.blocks[0] as { text: string }).text, 'world!');
  store.setState('k', { a: 1 });
  assert.deepEqual(store.getState('k'), { a: 1 });
  assert.equal(store.getState('missing'), null);
  store.deleteConversation('c1');
  assert.equal(store.getConversation('c1'), null);
  assert.deepEqual(store.listTurns('c1'), []);
  assert.deepEqual(store.search('hello'), []);
  store.db.close();
});

test('full-text search handles Chinese, short queries and title changes', () => {
  const store = openChatStore(join(root, 'fts'));
  store.saveConversation(conversation('c1', '数据库迁移计划'));
  store.saveTurn(turn('t1', 'c1', '帮我设计一下订单表的索引', '建议在用户编号和创建时间上建立联合索引。', '2024-01-01T00:00:00.000Z'));
  store.saveConversation(conversation('c2', 'Other topic'));
  store.saveTurn(turn('t2', 'c2', 'write a parser', 'Use a recursive descent parser.', '2024-01-02T00:00:00.000Z'));

  const chinese = store.search('联合索引');
  assert.equal(chinese.length, 1);
  assert.equal(chinese[0]!.turnId, 't1');
  assert.equal(chinese[0]!.title, '数据库迁移计划');
  assert.match(chinese[0]!.snippet, /联合索引/);

  const short = store.search('索引');
  assert.ok(short.some((h) => h.turnId === 't1'));
  assert.match(short.find((h) => h.turnId === 't1')!.snippet, /索引/);

  assert.ok(store.search('数据库迁移').some((h) => h.conversationId === 'c1'));
  assert.ok(store.search('recursive descent').some((h) => h.turnId === 't2'));
  assert.deepEqual(store.search('   '), []);
  assert.deepEqual(store.search('"; DROP TABLE'), []);

  store.saveConversation({ ...conversation('c2', '解析器讨论'), updatedAt: new Date().toISOString() });
  const renamed = store.search('解析器');
  assert.ok(renamed.some((h) => h.turnId === 't2' && h.title === '解析器讨论'));
  store.db.close();
});

test('reopening uses the tokenizer recorded in the existing FTS schema', () => {
  for (const tokenizer of ['TRIGRAM', 'unicode61']) {
    const runtime = join(root, 'existing-' + tokenizer);
    const initial = openChatStore(runtime);
    initial.db.exec(`DROP TABLE chat_fts;
      CREATE VIRTUAL TABLE chat_fts USING fts5(conversation_id UNINDEXED, turn_id UNINDEXED,
        at UNINDEXED, title, body, tokenize = "${tokenizer}")`);
    initial.db.close();
    const reopened = openChatStore(runtime);
    try {
      reopened.saveTurn(turn('t1', 'c1', 'alphabet', '', '2024-01-01'));
      // Trigram needs LIKE for two characters. Unicode61 MATCH only finds whole tokens.
      assert.equal(reopened.search('ph').length, tokenizer === 'TRIGRAM' ? 1 : 0);
    } finally { reopened.db.close(); }
  }
});

test('settings persist, clamp and emit events', () => {
  const runtime = join(root, 'settings');
  const bus = createEventBus();
  const events: ChatEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const settings = loadSettings(runtime, bus);
  assert.deepEqual(settings.get(), defaultSettings());
  assert.ok(settings.get().commandAllowlist.includes('git status'));
  const next = settings.update({ fontSize: 99, subagents: { maxParallel: 0 }, permission: 'bogus' as never, theme: 'dark', learning: { memory: false } });
  assert.equal(next.fontSize, 20);
  assert.equal(next.subagents.maxParallel, 1);
  assert.equal(next.subagents.enabled, true);
  assert.equal(next.permission, 'auto-edit');
  assert.equal(next.theme, 'dark');
  assert.equal(next.learning.memory, false);
  assert.equal(next.learning.review, true);
  assert.equal(events.at(-1)?.type, 'settings');
  assert.equal(JSON.parse(readFileSync(join(runtime, 'chat', 'settings.json'), 'utf8')).fontSize, 20);
  assert.equal(loadSettings(runtime).get().theme, 'dark');
  assert.equal(defaultSettings().learning.memoryTokenBudget, 1536);
  settings.update({learning: {...next.learning, memoryTokenBudget: 384}});
  assert.equal(loadSettings(runtime).get().learning.memoryTokenBudget, 384);
  assert.equal(applySettingsPatch(defaultSettings(), { fontSize: 3, subagents: { maxParallel: 40 } }).fontSize, 11);
  assert.equal(applySettingsPatch(defaultSettings(), { subagents: { maxParallel: 40 } }).subagents.maxParallel, 40);
});

test('event bus numbers events and replays a bounded window', () => {
  const bus = createEventBus({ capacity: 3 });
  for (let i = 0; i < 5; i++) bus.emit({ type: 'notification', level: 'info', title: String(i), body: '' });
  assert.equal(bus.lastSeq, 5);
  assert.deepEqual(bus.since(0).map((e) => e.seq), [3, 4, 5]);
  assert.deepEqual(bus.since(4).map((e) => e.seq), [5]);
  const seen: number[] = [];
  const off = bus.subscribe((e) => { seen.push(e.seq!); throw new Error('ignored'); });
  bus.emit({ type: 'notification', level: 'info', title: 'x', body: '' });
  off();
  bus.emit({ type: 'notification', level: 'info', title: 'y', body: '' });
  assert.deepEqual(seen, [6]);
});
