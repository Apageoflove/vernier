/** session_search tool over the chat FTS index, excluding the current conversation. */
import { Type } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs";
import { sessionSearchGuidance } from "./prompts/guidance.ts";
import type { ChatExtension, ChatStore, ToolDefinition } from "./types.ts";

export const SEARCH_DEFAULT_LIMIT = 5;
export const SEARCH_MAX_LIMIT = 10;

const searchSchema = Type.Object({
  query: Type.String({ minLength: 1, description: "关键词或短语，匹配历史会话的用户消息、助手回复和标题。" }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: SEARCH_MAX_LIMIT, description: `最多返回几条，默认 ${SEARCH_DEFAULT_LIMIT}，最多 ${SEARCH_MAX_LIMIT}。` })),
});

/**
 * `session_search` bound to a store; drops the current conversation. A coding conversation searches coding
 * conversations only; any other source (IM chat, cron job, assistant, room) searches earlier conversations of the
 * same origin only, so private channel and assistant history is never pulled in automatically.
 */
export function createSessionSearchTool(store: ChatStore, currentConversationId: string, origin = "user"): ToolDefinition {
  // Cron runs can be broadcast to IM, and IM chats are reachable by outside users: neither may read desktop history.
  const coding = origin === "user";
  return {
    name: "session_search",
    label: "搜索历史会话",
    description: `全文搜索以前的会话（不含当前会话），返回标题、片段和时间。${coding ? "只搜编程模式的会话，不含消息渠道、助手和定时任务。" : "只搜同一来源（同一聊天或同一定时任务）以前的会话。"}用于“上次我们怎么处理 X 的”“Y 做到哪了”这类问题。只搜对话历史，用户给了文件或链接时先查来源。`,
    parameters: searchSchema,
    annotations: { readOnlyHint: true },
    execute: async (_id, params) => {
      const p = (params ?? {}) as { query?: unknown; limit?: unknown };
      const query = typeof p.query === "string" ? p.query.trim() : "";
      if (!query) return { content: [{ type: "text", text: "需要 query。" }], details: { ok: false }, isError: true };
      const limit = Math.min(SEARCH_MAX_LIMIT, Math.max(1, typeof p.limit === "number" && Number.isFinite(p.limit) ? Math.floor(p.limit) : SEARCH_DEFAULT_LIMIT));
      let hits;
      try {
        hits = store.search(query, limit, coding ? { excludeConversationId: currentConversationId, coding: true } : { excludeConversationId: currentConversationId, origin });
      } catch (error) {
        return { content: [{ type: "text", text: `搜索失败：${(error as Error).message}。可以换成更简单的关键词再试。` }], details: { ok: false }, isError: true };
      }
      if (!hits.length) return { content: [{ type: "text", text: `没有找到和“${query}”相关的历史会话。` }], details: { ok: true, count: 0 } };
      const text = hits.map((h, i) => `${i + 1}. ${h.title || "（无标题）"}  ${h.at}\n   ${h.snippet.replace(/\s+/g, " ").trim()}\n   会话 ${h.conversationId} / 轮次 ${h.turnId}`).join("\n");
      return { content: [{ type: "text", text }], details: { ok: true, count: hits.length, hits } };
    },
  };
}

function createContextRecallTool(store: ChatStore, conversationId: string): ToolDefinition {
  return {
    name: 'context_recall', label: '回查本分支用户原话',
    description: '按字面短语回查当前分支的用户消息，包括压缩前的要求、中途补充和已否决方案。按时间顺序返回原文片段和来源。',
    parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 200 }), limit: searchSchema.properties.limit }),
    annotations: { readOnlyHint: true },
    execute: async (_id, params) => {
      const p = (params ?? {}) as { query?: unknown; limit?: unknown };
      const query = typeof p.query === 'string' ? p.query.trim() : '';
      if (!query || query.length > 200) return { content: [{ type: 'text', text: '请输入 1 至 200 字的回查短语。' }], details: { ok: false }, isError: true };
      const limit = Math.min(SEARCH_MAX_LIMIT, Math.max(1, typeof p.limit === 'number' && Number.isFinite(p.limit) ? Math.floor(p.limit) : SEARCH_DEFAULT_LIMIT));
      const hits: { turnId: string; messageId: string; kind: string; startedAt: string; quote: string }[] = [];
      turns: for (const turn of store.listTurns(conversationId)) {
        const messages = turn.messages?.length ? turn.messages : [{ id: turn.id, kind: 'initial', text: turn.userText }];
        for (const message of messages) {
          const index = message.text.indexOf(query);
          if (index < 0) continue;
          const quote = message.text.slice(Math.max(0, index - 100), index + query.length + 200);
          hits.push({ turnId: turn.id, messageId: message.id, kind: message.kind, startedAt: turn.startedAt, quote });
          if (hits.length === limit) break turns;
        }
      }
      const text = hits.map(h => `轮次 ${h.turnId}（${h.startedAt}）/ 消息 ${h.messageId}（${h.kind}）\n${h.quote}`).join('\n\n');
      return { content: [{ type: 'text', text: text || '当前分支的用户消息中没有找到该短语。' }], details: { ok: true, conversationId, count: hits.length, hits } };
    },
  };
}

/** Register both conversation search scopes. */
export function searchExtension(): ChatExtension {
  return {
    name: "search",
    promptSections: () => [sessionSearchGuidance(), '需要核对本分支的原始要求、补充或取消决定时，用 context_recall 按关键词回查用户原话。'],
    tools: (ctx) => [createSessionSearchTool(ctx.store, ctx.conversation.id, ctx.conversation.origin), createContextRecallTool(ctx.store, ctx.conversation.id)],
  };
}
