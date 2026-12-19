/**
 * Read-only views of coding work for assistant mode: settings, redaction, and the coding_* / project_* / usage_summary
 * tools plus the open_in_coding handoff. Nothing here writes coding data; access levels and exclusions are checked
 * again on every call, so a settings change applies without rebuilding the session.
 */
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { Type } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs";
import { findGit, isInsidePath, isPlatformAbsolute, pathApi, pathKey } from "../platform.ts";
import { looksLikeSecret, redact } from "../security/policy.ts";
import { repoConfigSafe } from "./permissions.ts";
import { childEnv } from "./child-env.ts";
import { projectStore } from "./projects.ts";
import { assistantSettings } from "./assistant-settings.ts";
import { openRequirements, requirementLedger } from "./requirements-ledger.ts";
import { usageLedger } from "./usage.ts";
import type { AssistantSettings, ChatSettings, ChatStore, Conversation, ToolDefinition, Turn } from "./types.ts";

const run$ = promisify(execFile);

/** Origin of conversations started in the app's assistant mode. */
export const ASSISTANT_ORIGIN = "assistant:app";
/** Origin of the conversation that holds the daily digest. */
export const DIGEST_ORIGIN = "assistant:digest";

export type ConversationKind = "coding" | "assistant";

/** Assistant mode lists app assistant chats, the digest and IM bot chats; everything else belongs to coding mode. */
export function conversationKind(conversation: Pick<Conversation, "origin">): ConversationKind {
  const origin = conversation.origin ?? "user";
  return origin.startsWith("assistant") || origin.startsWith("bot:") ? "assistant" : "coding";
}

/** Coding data the assistant may read: chats the user started in coding mode. */
export function isCodingConversation(conversation: Pick<Conversation, "origin">): boolean {
  return (conversation.origin ?? "user") === "user";
}

export { assistantSettings, defaultAssistantSettings, patchAssistantSettings } from "./assistant-settings.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** True when the folder is one of the excluded projects or lies below one. */
export function isExcluded(project: string, excluded: readonly string[]): boolean {
  return !!project && excluded.some((root) => isInsidePath(root, project));
}

/** Redact known secret formats, then drop any line that still looks like one. */
export function safeText(text: string): string {
  return redact(text).split(/\r?\n/).map((line) => (looksLikeSecret(line) ? "[已隐藏：疑似密钥]" : line)).join("\n");
}

function clip(text: string, max: number): string {
  const flat = text.trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
const oneLine = (text: string, max: number) => clip(text.replace(/\s+/g, " "), max);

/** Last non-empty text block: the model's final answer for the turn. */
export function finalText(turn: Turn): string {
  for (let i = turn.blocks.length - 1; i >= 0; i--) { const b = turn.blocks[i]!; if (b.kind === "text" && b.text.trim()) return b.text; }
  return "";
}

export type TurnFacts = {
  id: string; at: string; status: Turn["status"]; request: string; files: string[]; verdicts: string[];
  todos: { done: number; total: number; open: string[] }; error: string | null;
};

/** What a turn did, without tool output or thinking. */
export function turnFacts(turn: Turn): TurnFacts {
  const files = [...new Set(turn.blocks.flatMap((b) => (b.kind === "change" && !b.change.reverted ? [b.change.path] : [])))];
  const verdicts = turn.blocks.flatMap((b) => (b.kind === "subagent" && b.verdict ? [`${b.agentType}: ${b.verdict}`] : []));
  const todo = [...turn.blocks].reverse().find((b) => b.kind === "todo");
  const items = todo && todo.kind === "todo" ? todo.items : [];
  const error = [...turn.blocks].reverse().find((b) => b.kind === "error");
  return {
    id: turn.id, at: turn.startedAt, status: turn.status, request: turn.userText, files, verdicts,
    todos: { done: items.filter((i) => i.status === "completed").length, total: items.length, open: items.filter((i) => i.status !== "completed").map((i) => i.text) },
    error: error && error.kind === "error" ? error.message : null,
  };
}

export type OpenRequirement = { text: string; status: string };

/** Open items of the requirement ledger (the engine's view, including later status updates); [] when it cannot be read. */
export function openRequirementsOf(store: Pick<ChatStore, "db">, conversationId: string): OpenRequirement[] {
  try {
    return openRequirements(requirementLedger(store.db).list(conversationId)).map((item) => ({ text: item.text, status: item.status }));
  } catch { return []; }
}

export type ContextToolOptions = {
  store: ChatStore;
  settings: () => ChatSettings;
  /** Defaults to findGit(); tests may point it elsewhere. */
  git?: string | null;
};

export const CODING_TOOL_NAMES = ["coding_history_search", "coding_conversation_get", "project_list", "project_status", "usage_summary"] as const;
export const HANDOFF_TOOL = "open_in_coding";
const OUTPUT_CAP = 12_000;

type ToolResult = { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean };
const ok = (text: string, details: Record<string, unknown> = {}): ToolResult => {
  const safe = safeText(text);
  return { content: [{ type: "text", text: safe.length > OUTPUT_CAP ? `${safe.slice(0, OUTPUT_CAP)}\n…（已截断）` : safe }], details };
};
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], details: { ok: false }, isError: true });

const dayMs = 24 * 60 * 60 * 1000;

/** The assistant's read-only coding tools for the current access level ([] when access is off). */
export function createContextTools(options: ContextToolOptions): ToolDefinition[] {
  const level = assistantSettings(options.settings()).codingAccess;
  const tools = level === "off" ? [] : contextTools(options);
  return [...tools, handoffTool(options)];
}

function contextTools(options: ContextToolOptions): ToolDefinition[] {
  const { store } = options;
  const current = () => assistantSettings(options.settings());
  /** Runs `body` with the live access level; refuses when access was turned off after the session was built. */
  const guarded = (body: (level: "summary" | "full", excluded: string[], params: Record<string, unknown>) => ToolResult | Promise<ToolResult>) =>
    async (_id: string, params: unknown): Promise<ToolResult> => {
      const s = current();
      if (s.codingAccess === "off") return fail("用户已在设置里关闭助手读取编程数据。");
      try { return await body(s.codingAccess, s.excludedProjects, isRecord(params) ? params : {}); }
      catch (error) { return fail(`读取失败：${error instanceof Error ? error.message : String(error)}`); }
    };
  const visible = (excluded: string[]) => (c: Conversation) => isCodingConversation(c) && !c.archived && !isExcluded(c.project, excluded);

  const searchTool: ToolDefinition = {
    name: "coding_history_search",
    label: "搜索编程记录",
    description: "查找编程模式的对话。给 query 时全文搜索消息和标题；不给 query 时按最近更新列出。since 是 ISO 时间或天数（如 1 表示最近一天），project 按项目路径或名称过滤。返回对话 id、标题、项目、时间和状态，用 coding_conversation_get 看细节。",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "关键词；留空则按时间列出。" })),
      since: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: "只看此后更新的对话：ISO 时间或最近几天。" })),
      project: Type.Optional(Type.String({ description: "项目路径或名称。" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
    }),
    annotations: { readOnlyHint: true },
    execute: guarded((level, excluded, p) => {
      const limit = Math.min(30, Math.max(1, typeof p.limit === "number" ? Math.floor(p.limit) : 10));
      const since = sinceOf(p.since);
      const projectFilter = typeof p.project === "string" ? p.project.trim() : "";
      const matches = projectFilter ? matchingProjects(store, excluded, projectFilter) : [];
      if (matches.length > 1) return ambiguousProject(matches);
      const projectKey = matches[0] && pathKey(matches[0].path);
      const matchesProject = (c: Conversation) => !projectFilter || pathKey(c.project) === projectKey;
      const pass = (c: Conversation | null): c is Conversation => !!c && visible(excluded)(c) && matchesProject(c) && (!since || c.updatedAt >= since);
      const query = typeof p.query === "string" ? p.query.trim() : "";
      const lines: string[] = [];
      if (query) {
        const seen = new Set<string>();
        for (const hit of store.search(query, 200)) {
          if (seen.has(hit.conversationId)) continue;
          const c = store.getConversation(hit.conversationId);
          if (!pass(c)) continue;
          seen.add(c.id);
          lines.push(`- ${c.title || "（无标题）"} · ${c.project} · ${c.updatedAt} · ${statusLabel(c.lastStatus)} · id ${c.id}` + (level === "full" ? `\n  片段：${oneLine(hit.snippet, 160)}` : ""));
          if (lines.length >= limit) break;
        }
      } else {
        for (const c of store.listConversations().filter(pass).slice(0, limit)) {
          const turns = store.listTurns(c.id);
          lines.push(`- ${c.title || "（无标题）"} · ${c.project} · ${c.updatedAt} · ${turns.length} 轮 · ${statusLabel(c.lastStatus)} · id ${c.id}`);
        }
      }
      if (!lines.length) return ok(query ? `编程记录里没有找到“${query}”。` : "这段时间没有编程对话。", { count: 0 });
      return ok(lines.join("\n"), { count: lines.length });
    }),
  };

  const getTool: ToolDefinition = {
    name: "coding_conversation_get",
    label: "查看编程对话",
    description: "查看一个编程对话：标题、项目、状态、每轮的请求、改动文件、子代理结论、待办和未完成的需求。完整只读权限下还返回最近几轮的请求和回答原文。不含工具输出和思考过程。",
    parameters: Type.Object({
      conversationId: Type.String({ minLength: 1 }),
      lastN: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "返回最近几轮的详情，默认 3。" })),
    }),
    annotations: { readOnlyHint: true },
    execute: guarded((level, excluded, p) => {
      const id = typeof p.conversationId === "string" ? p.conversationId.trim() : "";
      const c = id ? store.getConversation(id) : null;
      if (!c || !isCodingConversation(c)) return fail("找不到这个编程对话。");
      if (isExcluded(c.project, excluded)) return fail("这个对话所在的项目已被用户排除，助手不能查看。");
      const turns = store.listTurns(c.id).filter((t) => !t.hidden);
      const lastN = Math.min(10, Math.max(1, typeof p.lastN === "number" ? Math.floor(p.lastN) : 3));
      const facts = turns.map(turnFacts);
      const files = [...new Set(facts.flatMap((f) => f.files))];
      const open = openRequirementsOf(store, c.id);
      const out = [
        `标题：${c.title || "（无标题）"}`, `项目：${c.project}`, `状态：${statusLabel(c.lastStatus)} · ${turns.length} 轮 · 创建 ${c.createdAt} · 更新 ${c.updatedAt}`,
        `改动文件（${files.length}）：${files.slice(0, 30).map((f) => relative(c.project, f)).join("、") || "无"}${files.length > 30 ? " 等" : ""}`,
        `未完成需求（${open.length}）：${open.slice(0, 10).map((r) => `[${r.status}] ${oneLine(r.text, 120)}`).join("；") || "无"}`,
      ];
      const shown = turns.slice(-lastN);
      out.push(`最近 ${shown.length} 轮：`);
      for (const turn of shown) {
        const f = turnFacts(turn);
        out.push(`- ${f.at} · ${f.status}${turn.undone ? " · 已撤销" : ""} · 请求：${level === "full" ? clip(f.request, 1500) : oneLine(f.request, 120)}`);
        if (f.files.length) out.push(`  改动：${f.files.slice(0, 15).map((x) => relative(c.project, x)).join("、")}`);
        if (f.verdicts.length) out.push(`  结论：${f.verdicts.join("；")}`);
        if (f.todos.total) out.push(`  待办：${f.todos.done}/${f.todos.total} 完成${f.todos.open.length ? `，未完成：${f.todos.open.slice(0, 5).map((t) => oneLine(t, 60)).join("；")}` : ""}`);
        if (f.error) out.push(`  错误：${oneLine(f.error, 200)}`);
        if (level === "full") { const answer = finalText(turn); if (answer) out.push(`  回答：${clip(answer, 2500)}`); }
      }
      return ok(out.join("\n"), { turns: turns.length });
    }),
  };

  const listTool: ToolDefinition = {
    name: "project_list",
    label: "项目列表",
    description: "列出编程模式的项目：名称、路径、对话数、最近活动时间。",
    parameters: Type.Object({}),
    annotations: { readOnlyHint: true },
    execute: guarded((_level, excluded) => {
      const rows = knownProjects(store).filter((p) => !isExcluded(p.path, excluded));
      if (!rows.length) return ok("还没有编程项目。", { count: 0 });
      return ok(rows.map((p) => `- ${p.name} · ${p.path} · ${p.conversations} 个对话 · 最近 ${p.lastAt ?? "无"}`).join("\n"), { count: rows.length });
    }),
  };

  const statusTool: ToolDefinition = {
    name: "project_status",
    label: "项目状态",
    description: "只读查看一个项目的 git 状态：分支、未提交的改动和最近 5 次提交。project 用 project_list 返回的路径或名称。",
    parameters: Type.Object({ project: Type.String({ minLength: 1 }) }),
    annotations: { readOnlyHint: true },
    execute: guarded(async (level, excluded, p) => {
      const wanted = typeof p.project === "string" ? p.project.trim() : "";
      const matches = matchingProjects(store, excluded, wanted);
      if (matches.length > 1) return ambiguousProject(matches);
      const project = matches[0];
      if (!project) return fail("只能查看编程模式里已有的项目，请先用 project_list。");
      return ok(await gitSummary(project.path, level, options.git === undefined ? findGit() : options.git));
    }),
  };

  const usageTool: ToolDefinition = {
    name: "usage_summary",
    label: "用量统计",
    description: "编程对话在最近几天的模型用量：按项目统计轮次、输入输出 tokens 和费用。days 默认 1，最多 30。",
    parameters: Type.Object({ days: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })) }),
    annotations: { readOnlyHint: true },
    execute: guarded((_level, excluded, p) => {
      const days = Math.min(30, Math.max(1, typeof p.days === "number" ? Math.floor(p.days) : 1));
      const since = new Date(Date.now() - days * dayMs).toISOString();
      const summary = usageSince(store, since, excluded);
      if (!summary.byProject.length) return ok(`最近 ${days} 天没有编程用量记录。`, { days });
      const lines = [`最近 ${days} 天（自 ${since}）编程用量：`, ...summary.byProject.map((r) => `- ${r.name}：${r.turns} 轮，输入 ${r.input} / 缓存 ${r.cacheRead} / 输出 ${r.output} tokens${r.costs.length ? `，${r.costs.map(costText).join(" + ")}` : ""}`),
        `合计：${summary.total.turns} 轮，输入 ${summary.total.input} / 输出 ${summary.total.output} tokens${summary.total.costs.length ? `，${summary.total.costs.map(costText).join(" + ")}` : ""}`];
      return ok(lines.join("\n"), { days });
    }),
  };

  return [searchTool, getTool, listTool, statusTool, usageTool];
}

function handoffTool(options: ContextToolOptions): ToolDefinition {
  const { store } = options;
  return {
    name: HANDOFF_TOOL,
    label: "在编程模式打开",
    description: "需要改代码、运行命令或测试时调用：给出写好的编程任务 prompt，以及目标 project（项目路径或名称）或要继续的 conversationId。不会自动执行；界面上会出现“在编程模式打开”按钮，用户确认后才发送。",
    parameters: Type.Object({
      prompt: Type.String({ minLength: 1, description: "完整、自包含的编程任务说明。" }),
      project: Type.Optional(Type.String()),
      conversationId: Type.Optional(Type.String()),
    }),
    execute: async (_id, params) => {
      const p = isRecord(params) ? params : {};
      const prompt = typeof p.prompt === "string" ? p.prompt.trim() : "";
      if (!prompt) return fail("需要 prompt。");
      if (looksLikeSecret(prompt)) return fail("prompt 里疑似有密钥，请去掉后重试。");
      const excluded = assistantSettings(options.settings()).excludedProjects;
      let project: string | null = null;
      let conversationId: string | null = null;
      if (typeof p.conversationId === "string" && p.conversationId.trim()) {
        const c = store.getConversation(p.conversationId.trim());
        if (!c || !isCodingConversation(c)) return fail("找不到这个编程对话。");
        conversationId = c.id;
        project = c.project;
      } else if (typeof p.project === "string" && p.project.trim()) {
        const wanted = p.project.trim();
        const matches = matchingProjects(store, excluded, wanted);
        if (matches.length > 1) return ambiguousProject(matches);
        project = matches[0]?.path ?? (isPlatformAbsolute(wanted) && !isExcluded(wanted, excluded) && isDirectory(wanted) ? wanted : null);
        if (!project) return fail("找不到这个项目，请用编程模式里已有的项目路径。");
      }
      if (project && isExcluded(project, excluded)) return fail("这个项目已被用户排除。");
      const lines = ["交接草稿已准备好。界面上会显示“在编程模式打开”按钮，用户确认后才会发送，现在什么都没有执行。", `项目：${project ?? "（由用户选择）"}`];
      if (conversationId) lines.push(`会话：${conversationId}`);
      return ok(lines.join("\n"), { handoff: { project, conversationId, prompt } });
    },
  };
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function statusLabel(status: Conversation["lastStatus"]): string {
  return status === "running" ? "运行中" : status === "error" ? "出错" : status === "awaiting-approval" ? "等待确认" : status === "awaiting-answer" ? "等待回答" : "空闲";
}

function relative(project: string, file: string): string {
  return isInsidePath(project, file) ? pathApi.relative(project, file).replaceAll("\\", "/") : file;
}

function sinceOf(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return new Date(Date.now() - value * dayMs).toISOString();
  if (typeof value === "string" && value.trim()) {
    const days = Number(value);
    if (Number.isFinite(days) && days > 0) return new Date(Date.now() - days * dayMs).toISOString();
    const at = Date.parse(value);
    if (!Number.isNaN(at)) return new Date(at).toISOString();
  }
  return null;
}

export type KnownProject = { name: string; path: string; conversations: number; lastAt: string | null };

function matchingProjects(store: ChatStore, excluded: string[], wanted: string): KnownProject[] {
  const visible = knownProjects(store).filter((p) => !isExcluded(p.path, excluded));
  if (pathApi.isAbsolute(wanted)) {
    const key = pathKey(wanted);
    return visible.filter((p) => pathKey(p.path) === key);
  }
  const name = wanted.toLowerCase();
  return visible.filter((p) => p.name.toLowerCase() === name || pathApi.basename(p.path).toLowerCase() === name);
}

function ambiguousProject(matches: KnownProject[]): ToolResult {
  return fail(safeText(`有多个同名项目，请让用户选择完整路径后再继续：\n${matches.map((p) => `- ${p.path}`).join("\n")}`));
}

/** Projects from the project list plus folders of coding conversations, most recent first. */
export function knownProjects(store: ChatStore): KnownProject[] {
  const byKey = new Map<string, KnownProject>();
  try {
    for (const p of projectStore(store.db).list()) byKey.set(pathKey(p.path), { name: p.name, path: p.path, conversations: 0, lastAt: p.lastUsedAt });
  } catch { /* no project table yet */ }
  for (const c of store.listConversations()) {
    if (!isCodingConversation(c) || !c.project) continue;
    const key = pathKey(c.project);
    const entry = byKey.get(key) ?? { name: pathApi.basename(c.project.replace(/[\\/]+$/, "")) || c.project, path: c.project, conversations: 0, lastAt: null };
    entry.conversations += 1;
    if (!entry.lastAt || entry.lastAt < c.updatedAt) entry.lastAt = c.updatedAt;
    byKey.set(key, entry);
  }
  return [...byKey.values()].sort((a, b) => String(b.lastAt ?? "").localeCompare(String(a.lastAt ?? "")));
}

const hardenedGit = ["-c", "safe.directory=*", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=NUL", "-c", "core.pager=cat", "-c", "core.untrackedCache=false"];

async function git(binary: string, cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run$(binary, [...hardenedGit, ...args], {
    cwd, timeout: 10_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    env: childEnv(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }),
  });
  return stdout;
}

/** Branch, uncommitted changes and the last five commits, with the same hardened flags the engine uses. */
export async function gitSummary(project: string, level: "summary" | "full", binary: string | null): Promise<string> {
  if (!existsSync(project)) return `项目目录不存在：${project}`;
  if (!binary) return "未找到 git。";
  if (!existsSync(pathApi.join(project, ".git"))) return `${project} 不是 git 仓库（或仓库根在上层目录）。`;
  if (!repoConfigSafe(project)) return "这个仓库的 git 配置含有可执行设置，为安全起见不读取。";
  try {
    const status = (await git(binary, project, ["status", "--porcelain=v1", "--branch", "--untracked-files=normal"])).split(/\r?\n/).filter(Boolean);
    const branch = status[0]?.startsWith("##") ? status.shift()!.slice(3) : "未知";
    const modified = status.filter((l) => !l.startsWith("??"));
    const untracked = status.filter((l) => l.startsWith("??"));
    let log = "";
    try { log = (await git(binary, project, ["log", "-5", "--date=short", "--format=%h %ad %s"])).trim(); } catch { log = "（还没有提交）"; }
    const out = [`项目：${project}`, `分支：${branch}`, `未提交：${modified.length} 个改动，${untracked.length} 个未跟踪文件`];
    if (level === "full" && status.length) out.push("文件：", ...status.slice(0, 50).map((l) => `  ${l}`), ...(status.length > 50 ? [`  …共 ${status.length} 项`] : []));
    out.push("最近提交：", ...(log ? log.split(/\r?\n/).map((l) => `  ${l}`) : ["  （无）"]));
    return out.join("\n");
  } catch (error) {
    return `git 读取失败：${oneLine(error instanceof Error ? error.message : String(error), 200)}`;
  }
}

type Cost = { currency: string; amount: number; estimated?: boolean };
export type UsageRow = { name: string; project: string; turns: number; input: number; cacheRead: number; output: number; costs: Cost[] };
export type UsageSince = { byProject: UsageRow[]; total: { turns: number; input: number; output: number; costs: Cost[] } };

const costText = (c: Cost) => `${c.estimated ? "≈" : ""}${c.currency === "CNY" ? "¥" : c.currency === "USD" ? "$" : `${c.currency} `}${c.amount.toFixed(c.amount < 1 ? 4 : 2)}`;
export { costText };

/** Usage of coding conversations since `since`, grouped by project; excluded projects are left out. */
export function usageSince(store: ChatStore, since: string, excluded: readonly string[]): UsageSince {
  usageLedger(store.db);
  const rows = store.db.prepare(`SELECT conversation_id AS c, COUNT(DISTINCT turn_id) AS turns, SUM(input) AS input, SUM(cache_read) AS cache_read, SUM(output) AS output,
    currency, SUM(cost) AS cost, MAX(cost_source = 'catalog') AS estimated FROM usage_steps WHERE at >= ? GROUP BY conversation_id, currency`).all(since) as Array<{ c: string; turns: number; input: number; cache_read: number; output: number; currency: string | null; cost: number | null; estimated: number }>;
  const byProject = new Map<string, UsageRow>();
  const total = { turns: 0, input: 0, output: 0, costs: [] as Cost[] };
  const addCost = (list: Cost[], currency: string | null, amount: number | null, estimated: number) => {
    if (!currency || amount === null || !Number.isFinite(Number(amount))) return;
    const hit = list.find((x) => x.currency === currency);
    if (hit) { hit.amount += Number(amount); if (estimated) hit.estimated = true; }
    else list.push({ currency, amount: Number(amount), ...(estimated ? { estimated: true } : {}) });
  };
  const counted = new Set<string>();
  for (const row of rows) {
    const c = store.getConversation(row.c);
    if (!c || !isCodingConversation(c) || isExcluded(c.project, excluded)) continue;
    const key = pathKey(c.project);
    const entry = byProject.get(key) ?? { name: pathApi.basename(c.project.replace(/[\\/]+$/, "")) || c.project, project: c.project, turns: 0, input: 0, cacheRead: 0, output: 0, costs: [] };
    // Rows split by currency repeat the turn count; count each conversation's turns once.
    if (!counted.has(row.c)) { entry.turns += Number(row.turns); total.turns += Number(row.turns); counted.add(row.c); }
    entry.input += Number(row.input); entry.cacheRead += Number(row.cache_read); entry.output += Number(row.output);
    total.input += Number(row.input); total.output += Number(row.output);
    addCost(entry.costs, row.currency, row.cost, row.estimated); addCost(total.costs, row.currency, row.cost, row.estimated);
    byProject.set(key, entry);
  }
  return { byProject: [...byProject.values()].sort((a, b) => b.turns - a.turns), total };
}

/** Prompt guidance for the tools above; short because it is sent with every request. */
export function contextToolGuidance(level: AssistantSettings["codingAccess"], excludedCount: number): string {
  const access = level === "off" ? "用户关闭了编程数据访问：你看不到编程模式的任何内容，被问到时直接说明，并建议在设置 → 助手里打开。"
    : level === "summary" ? "访问级别：仅摘要。你能看到项目、对话标题、每轮请求的开头、改动的文件、结论和未完成项，看不到回答原文。"
    : "访问级别：完整只读。你还能看到最近几轮的请求和回答原文。";
  return [
    "## 编程数据（只读）",
    access,
    ...(level === "off" ? [] : [
      "- 问“今天/最近做了什么”：coding_history_search（不填 query，since 填 1）→ 对重要的对话用 coding_conversation_get → 需要时 project_status、usage_summary。",
      "- 只根据工具返回的内容回答，注明对话标题或项目；工具没返回的就说不知道，不要编。",
    ]),
    `- 你不能改文件、运行命令或操作编程对话。需要动手时调用 ${HANDOFF_TOOL} 写好任务说明，由用户确认后在编程模式发送。`,
    ...(excludedCount ? [`- 用户排除了 ${excludedCount} 个项目，它们对你不可见，不要猜测其内容。`] : []),
  ].join("\n");
}
