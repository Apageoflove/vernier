/** Tests for session_search: current conversation excluded, limits, errors. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpRoot } from "../helpers/platform.ts";
import { openChatStore } from "../../src/chat/store.ts";
import { test } from "node:test";
import { createSessionSearchTool, searchExtension } from "../../src/chat/search.ts";
import type { ChatStore, Conversation, ConversationContext, SearchHit, SearchScope, ToolDefinition, Turn } from "../../src/chat/types.ts";

function fakeStore(hits: SearchHit[], calls: Array<{ query: string; limit?: number }> = []): ChatStore {
  return {
    search(query: string, limit?: number, scope?: SearchScope) {
      calls.push({ query, limit });
      if (query === "boom") throw new Error("fts5: syntax error");
      return hits.filter(h => h.conversationId !== scope?.excludeConversationId).slice(0, limit ?? hits.length);
    },
  } as unknown as ChatStore;
}
const hit = (conversationId: string, n: number): SearchHit => ({ conversationId, turnId: `t${n}`, title: `会话${conversationId}`, snippet: `片段 ${n}`, at: `2025-01-0${n}T00:00:00Z` });
async function run(tool: ToolDefinition, args: Record<string, unknown>) {
  const r = await tool.execute("t1", args as never, undefined, undefined, undefined as never);
  const first = r.content[0];
  return { text: first && first.type === "text" ? first.text : "", isError: r.isError === true, details: r.details as { count?: number } };
}

test("results exclude the current conversation and respect limit", async () => {
  const calls: Array<{ query: string; limit?: number }> = [];
  const store = fakeStore([hit("cur", 1), hit("a", 2), hit("cur", 3), hit("b", 4), hit("c", 5)], calls);
  const tool = createSessionSearchTool(store, "cur");
  const r = await run(tool, { query: "部署", limit: 2 });
  assert.equal(r.isError, false);
  assert.equal(r.details.count, 2);
  assert.doesNotMatch(r.text, /会话cur/);
  assert.match(r.text, /会话a/);
  assert.match(r.text, /会话b/);
  assert.equal(calls[0]!.query, "部署");
  assert.equal(calls[0]!.limit, 2);
});

test("empty query, no hits and store errors are reported without throwing", async () => {
  const tool = createSessionSearchTool(fakeStore([hit("cur", 1)]), "cur");
  assert.equal((await run(tool, { query: " " })).isError, true);
  const none = await run(tool, { query: "x" });
  assert.equal(none.isError, false);
  assert.match(none.text, /没有找到/);
  const err = await run(tool, { query: "boom" });
  assert.equal(err.isError, true);
  assert.match(err.text, /搜索失败/);
});

test("extension binds the conversation id and adds guidance", async () => {
  const ext = searchExtension();
  const ctx = { conversation: { id: "cur" }, store: fakeStore([hit("cur", 1), hit("z", 2)]) } as unknown as ConversationContext;
  const [tool] = ext.tools!(ctx);
  assert.equal(tool!.name, "session_search");
  const r = await run(tool!, { query: "q" });
  assert.equal(r.details.count, 1);
  assert.match((await ext.promptSections!(ctx))[0]!, /session_search/);
});


test("bot chats only see hits from the same origin, coding chats only coding hits", async () => {
  const origins: Record<string, string> = { cur: "bot:feishu:chat1", same: "bot:feishu:chat1", other: "bot:feishu:chat2", desk: "user" };
  const store = {
    search: (_q: string, limit?: number, scope?: SearchScope) => [hit("desk", 1), hit("cur", 2), hit("other", 3), hit("same", 4), hit("gone", 5)].filter(h => h.conversationId !== scope?.excludeConversationId)
      .filter(h => scope?.origin ? origins[h.conversationId] === scope.origin : true).filter(h => scope?.coding ? origins[h.conversationId] === "user" : true).slice(0, limit),
    getConversation: (id: string) => (origins[id] ? { id, origin: origins[id] } : null),
  } as unknown as ChatStore;
  const tool = searchExtension().tools!({ conversation: { id: "cur", origin: "bot:feishu:chat1" }, store } as unknown as ConversationContext)[0]!;
  const r = await run(tool, { query: "q" });
  assert.equal(r.details.count, 1);
  assert.match(r.text, /会话same/);
  assert.doesNotMatch(r.text, /会话desk|会话other|会话gone/);
  const desktop = createSessionSearchTool(store, "cur", "user");
  const own = await run(desktop, { query: "q" });
  assert.equal(own.details.count, 1);
  assert.match(own.text, /会话desk/);
});

test('context_recall quotes every user input with source and bounds, confined to the bound conversation', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'recall-'));
  const store = openChatStore(dir);
  try {
    const at = '2026-01-01T00:00:00Z';
    const conversation: Conversation = { id: 'current', project: join(dir, 'project'), origin: 'bot:test:a', title: '标题',
      modelId: null, mode: 'chat', permission: 'ask', thinking: 'off', pinned: false, archived: false,
      createdAt: at, updatedAt: at, lastStatus: 'idle', unread: false };
    store.saveConversation(conversation);
    const legacy: Turn = { id: 'legacy', conversationId: conversation.id, startedAt: at, endedAt: at, userText: '共同约定：早期原话',
      modelId: null, usage: null, undone: false, status: 'done', attachments: [], blocks: [] };
    store.saveTurn(legacy);
    for (const other of [{ id: 'bot-b', origin: 'bot:test:b' }, { id: 'project-b', project: join(dir, 'other') }]) {
      store.saveConversation({ ...conversation, ...other });
      store.saveTurn({ ...legacy, id: `turn-${other.id}`, conversationId: other.id, userText: '共同约定：隔离内容' });
    }
    const kinds = ['initial', 'steer', 'followUp'] as const;
    store.saveTurn({ ...legacy, id: 'multi', userText: '共同约定：重复摘要',
      messages: kinds.map(kind => ({ id: `msg-${kind}`, kind, attachments: [], text: `共同约定：${kind}原话` })),
      blocks: [{ kind: 'tool', id: 'call', name: 'example', status: 'done', startedAt: at, endedAt: at,
        args: { text: '共同约定：私密参数' }, result: '共同约定：私密输出' }, { kind: 'text', id: 'assistant', text: '共同约定：助手回复' }] });
    const tool = searchExtension().tools!({ conversation, store } as ConversationContext).find(t => t.name === 'context_recall')!;
    const all = await run(tool, { query: '共同约定', conversationId: 'bot-b' });
    assert.equal(all.details.count, 4);
    assert.match(all.text, /legacy.*\n共同约定：早期原话/);
    for (const kind of kinds) assert.ok(all.text.includes(`msg-${kind}（${kind}）\n共同约定：${kind}原话`));
    assert.doesNotMatch(JSON.stringify(all), /隔离内容|重复摘要|私密参数|私密输出|助手回复/);
    for (let i = 0; i < 12; i++) store.saveTurn({ ...legacy, id: `long-${i}`, userText: 'a'.repeat(5000) + '查长文' + 'b'.repeat(5000) });
    assert.equal((await run(tool, { query: '查长文' })).details.count, 5);
    const bounded = await run(tool, { query: '查长文', limit: 99 });
    assert.equal(bounded.details.count, 10);
    assert.doesNotMatch(JSON.stringify(bounded), /a{101}|b{201}/);
    assert.equal((await run(tool, { query: ' ' })).isError, true);
  } finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('historical commands and paths survive reopen within the bot origin', async () => {
  const dir = mkdtempSync(join(tmpRoot, 'historical-search-'));
  let store = openChatStore(dir);
  try {
    const at = '2026-01-01T00:00:00Z';
    const current: Conversation = { id: 'current', project: dir, origin: 'bot:test:a', title: '当前', modelId: null,
      mode: 'chat', permission: 'ask', thinking: 'off', pinned: false, archived: false, createdAt: at, updatedAt: at, lastStatus: 'idle', unread: false };
    const queries = ['git diff --check', '核验发布清单', 'docs/发布 记录/pre-flight.md', String.raw`Get-Content "F:\Release Notes\pre-flight.md"`];
    const turn: Turn = { id: 'reference', conversationId: 'old', startedAt: at, endedAt: at, userText: queries.join('\n'),
      modelId: null, usage: null, undone: false, status: 'done', attachments: [], blocks: [] };
    for (const conv of [current, { ...current, id: 'old' }, { ...current, id: 'other', origin: 'bot:test:b' }, { ...current, id: 'desktop', origin: 'user' }]) store.saveConversation(conv);
    for (let i = 0; i < 110; i++) store.saveTurn({ ...turn, id: `noise-${i}`, conversationId: ['current', 'other', 'desktop'][i % 3]! });
    store.saveTurn(turn);
    store.saveTurn({ ...turn, id: 'hidden', hidden: true, userText: '隐藏私有路径' });
    store.saveTurn({ ...turn, id: 'tools', userText: 'invoke', blocks: [{ kind: 'tool', id: 'call', name: 'test', status: 'done', startedAt: at, endedAt: at, args: { path: '工具私有路径' }, result: '工具私有输出' }] });
    async function check() {
      const tool = searchExtension().tools!({ conversation: current, store } as ConversationContext)[0]!;
      for (const query of [...queries, '核验']) {
        const result = await run(tool, { query, limit: 5 });
        assert.equal(result.details.count, 1, query);
        assert.match(result.text, /会话 old \/ 轮次 reference/);
      }
      for (const query of ['隐藏私有路径', '工具私有路径', '工具私有输出']) assert.equal((await run(tool, { query })).details.count, 0);
    }
    await check();
    store.db.close();
    store = openChatStore(dir);
    await check();
  } finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
