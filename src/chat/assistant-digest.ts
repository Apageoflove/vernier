/**
 * Daily digest of coding work for assistant mode. Facts are collected by code (no model call), so an empty day costs
 * nothing and posts nothing; the schedule uses the cron module's daily-time math in the configured time zone.
 */
import { statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { assistantSettings } from "./assistant-settings.ts";
import { DIGEST_ORIGIN, costText, isCodingConversation, isExcluded, safeText, turnFacts, usageSince, type OpenRequirement, type UsageSince } from "./assistant-context.ts";
import { requirementLedger, openRequirements } from "./requirements-ledger.ts";
import { formatLocal, nextOccurrence } from "./cron.ts";
import { isQuietReply, QUIET_REPLY } from "./discipline.ts";
import { pathApi } from "../platform.ts";
import type { ChatEngine, ChatSettings, ChatStore, EventBus, Turn } from "./types.ts";

export type DigestConversation = {
  id: string; title: string; project: string; turns: number; errors: number; lastError: string | null;
  withdrawn: number; unavailableSources: string[];
  files: string[]; verdicts: string[]; openRequirements: OpenRequirement[]; openTodos: string[];
};
export type DigestFacts = { since: string; until: string; conversations: DigestConversation[]; usage: UsageSince };

/** Include work started in the window and withdrawals recorded in the window, including undo of older work. */
export function collectDigestFacts(store: ChatStore, excluded: readonly string[], since: string, until: string): DigestFacts {
  const conversations: DigestConversation[] = [];
  for (const c of store.listConversations()) {
    if (!isCodingConversation(c) || isExcluded(c.project, excluded) || c.updatedAt < since) continue;
    const row: DigestConversation = {
      id: c.id, title: c.title || "（无标题）", project: c.project, turns: 0, errors: 0, lastError: null,
      withdrawn: 0, unavailableSources: [], files: [], verdicts: [], openRequirements: [], openTodos: [],
    };
    let turns: Turn[];
    try {
      turns = store.listTurns(c.id).filter((t) => {
        if (t.hidden || t.status === "running") return false;
        if (t.startedAt >= since && t.startedAt < until) return true;
        return 'withdrawnAt' in t && typeof t.withdrawnAt === 'string' && t.withdrawnAt >= since && t.withdrawnAt < until;
      });
    } catch {
      row.unavailableSources.push("轮次");
      conversations.push(row);
      continue;
    }
    if (!turns.length) continue;
    row.turns = turns.filter(t => t.startedAt >= since && t.startedAt < until).length;
    let projectAvailable = false;
    try { projectAvailable = statSync(c.project).isDirectory(); } catch { /* Source is offline. */ }
    if (!projectAvailable) row.unavailableSources.push("项目");
    const files = new Set<string>(), verdicts = new Set<string>();
    for (const turn of turns) {
      const reverted = turn.blocks.some((b) => b.kind === "change" && b.change.reverted);
      if (turn.undone || reverted) row.withdrawn++;
      if (turn.undone || turn.startedAt < since) continue;
      const facts = turnFacts(turn);
      if (facts.status === "error") row.errors++;
      row.lastError = facts.status === "error" ? facts.error : null;
      row.openTodos = facts.todos.open;
      if (!projectAvailable) continue;
      for (const file of facts.files) if (!isExcluded(pathApi.resolve(c.project, file), excluded)) files.add(file);
      if (!reverted) for (const verdict of facts.verdicts) verdicts.add(verdict);
    }
    row.files = [...files];
    row.verdicts = [...verdicts];
    try {
      row.openRequirements = openRequirements(requirementLedger(store.db).list(c.id)).map(({ text, status }) => ({ text, status }));
    } catch { row.unavailableSources.push("需求"); }
    conversations.push(row);
  }
  return { since, until, conversations, usage: usageSince(store, since, excluded) };
}

const projectName = (path: string) => pathApi.basename(path.replace(/[\\/]+$/, "")) || path;
const clip = (text: string, max: number) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max)}…` : flat; };

/** Markdown digest, or QUIET_REPLY when no coding turn ran in the window. */
export function digestText(facts: DigestFacts, timeZone: string): string {
  if (!facts.conversations.length) return QUIET_REPLY;
  const cs = facts.conversations;
  const turns = cs.reduce((n, c) => n + c.turns, 0);
  const errors = cs.reduce((n, c) => n + c.errors, 0);
  const files = new Set(cs.flatMap((c) => c.files)).size;
  const from = formatLocal(Date.parse(facts.since), timeZone), to = formatLocal(Date.parse(facts.until), timeZone);
  const out = [`**每日简报**（${from} 至 ${to}）`, "", `编程对话 ${cs.length} 个，${turns} 轮${errors ? `，出错 ${errors} 轮` : ""}；改动文件 ${files} 个。`, "", "### 进展"];
  const byProject = new Map<string, DigestConversation[]>();
  for (const c of cs) byProject.set(c.project, [...(byProject.get(c.project) ?? []), c]);
  for (const [project, list] of byProject) {
    out.push(`- **${projectName(project)}**`);
    for (const c of list) {
      const parts = [c.unavailableSources.includes("轮次") ? "轮数待核" : `${c.turns} 轮`];
      if (c.withdrawn) parts.push(`${c.withdrawn} 轮结果已撤回或部分撤回`);
      if (c.unavailableSources.length) parts.push(`${c.unavailableSources.join("、")}来源不可查，当前状态待核`);
      if (c.files.length) parts.push(`改动 ${c.files.length} 个文件（${c.files.slice(0, 3).map((f) => pathApi.basename(f)).join("、")}${c.files.length > 3 ? " 等" : ""}）`);
      if (c.verdicts.length) parts.push(`结论 ${c.verdicts.join("、")}`);
      out.push(`  - 「${clip(c.title, 40)}」：${parts.join("，")}`);
    }
  }
  const attention: string[] = [];
  for (const c of cs) {
    if (c.lastError) attention.push(`「${clip(c.title, 40)}」最后一轮出错：${clip(c.lastError, 120)}`);
    if (c.openRequirements.length) attention.push(`「${clip(c.title, 40)}」有 ${c.openRequirements.length} 项需求未完成：${c.openRequirements.slice(0, 3).map((r) => clip(r.text, 40)).join("；")}`);
    else if (c.openTodos.length) attention.push(`「${clip(c.title, 40)}」还有 ${c.openTodos.length} 项待办：${c.openTodos.slice(0, 3).map((t) => clip(t, 40)).join("；")}`);
  }
  if (attention.length) out.push("", "### 需要你看", ...attention.map((a) => `- ${a}`));
  const u = facts.usage.total;
  if (u.turns) out.push("", "### 用量", `- 输入 ${u.input} / 输出 ${u.output} tokens${u.costs.length ? `，${u.costs.map(costText).join(" + ")}` : ""}`);
  return safeText(out.join("\n"));
}

/** Markdown reduced to plain text for IM channels. */
export function plainDigest(text: string): string {
  return text.replace(/\*\*/g, "").replace(/^### /gm, "").replace(/\n{3,}/g, "\n\n");
}

export type DigestState = {
  lastRunAt: string | null; lastStatus: "posted" | "quiet" | "failed" | null; lastError: string | null;
  coveredUntil: string | null; conversationId: string | null; enabledAt: string | null; sent: number;
};
export type DigestStatus = DigestState & { enabled: boolean; nextRunAt: string | null };
export type DigestRun = { status: "posted" | "quiet" | "failed"; text: string; conversationId: string | null; turnId: string | null; sent: number; error?: string };

export type DigestServiceOptions = {
  store: ChatStore;
  engine: Pick<ChatEngine, "createConversation" | "updateConversation">;
  bus: EventBus;
  settings: () => ChatSettings;
  /** Folder the digest conversation is attached to. */
  home: () => string;
  /** IM broadcast (bot.broadcast); returns how many chats received the text. */
  broadcast?: (text: string) => Promise<number>;
  now?: () => number;
  tickMs?: number;
};

const STATE_KEY = "assistant.digest";
const DAY = 24 * 60 * 60 * 1000;

export function createDigestService(options: DigestServiceOptions) {
  const { store, bus } = options;
  const now = () => (options.now ? options.now() : Date.now());
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<DigestRun> | null = null;
  const empty: DigestState = { lastRunAt: null, lastStatus: null, lastError: null, coveredUntil: null, conversationId: null, enabledAt: null, sent: 0 };
  const state = (): DigestState => ({ ...empty, ...(store.getState<DigestState>(STATE_KEY) ?? {}) });
  const save = (patch: Partial<DigestState>) => store.setState(STATE_KEY, { ...state(), ...patch });

  function nextRunAt(s = state()): string | null {
    const d = assistantSettings(options.settings()).digest;
    const anchor = s.lastRunAt ?? s.enabledAt;
    if (!d.enabled || !anchor) return null;
    const next = nextOccurrence({ schedule: { type: "daily", time: d.time }, timeZone: d.timeZone, createdAt: anchor }, Date.parse(anchor));
    return next === null ? null : new Date(next).toISOString();
  }

  function digestConversation(): string {
    const existing = state().conversationId;
    if (existing && store.getConversation(existing)) return existing;
    const created = options.engine.createConversation({ project: options.home(), title: "每日简报", origin: DIGEST_ORIGIN });
    save({ conversationId: created.id });
    return created.id;
  }

  async function run(): Promise<DigestRun> {
    const s = state();
    const settings = assistantSettings(options.settings());
    const until = new Date(now()).toISOString();
    const since = s.coveredUntil && Date.parse(s.coveredUntil) < Date.parse(until) ? s.coveredUntil : new Date(now() - DAY).toISOString();
    try {
      const text = digestText(collectDigestFacts(store, settings.excludedProjects, since, until), settings.digest.timeZone);
      if (isQuietReply(text)) {
        save({ lastRunAt: until, lastStatus: "quiet", lastError: null, coveredUntil: until, sent: 0 });
        return { status: "quiet", text, conversationId: s.conversationId, turnId: null, sent: 0 };
      }
      const conversationId = digestConversation();
      const at = new Date(now()).toISOString();
      const turn: Turn = {
        id: randomUUID(), conversationId, userText: `每日简报 · ${formatLocal(now(), settings.digest.timeZone)}`, attachments: [], modelId: null,
        status: "done", blocks: [{ kind: "text", id: `digest:${randomUUID()}`, text }], usage: null, startedAt: at, endedAt: at, undone: false,
      };
      store.saveTurn(turn);
      bus.emit({ type: "turn", turn });
      options.engine.updateConversation(conversationId, { unread: true });
      bus.emit({ type: "notification", level: "info", title: "每日简报", body: text.split("\n").find((l) => l && !l.startsWith("**")) ?? "已生成", conversationId });
      let sent = 0;
      if (settings.digest.deliverToBot && options.broadcast) {
        try { sent = await options.broadcast(plainDigest(text)); }
        catch (error) { bus.emit({ type: "notification", level: "warning", title: "每日简报推送失败", body: error instanceof Error ? error.message : String(error) }); }
      }
      save({ lastRunAt: until, lastStatus: "posted", lastError: null, coveredUntil: until, conversationId, sent });
      return { status: "posted", text, conversationId, turnId: turn.id, sent };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      save({ lastRunAt: until, lastStatus: "failed", lastError: message });
      return { status: "failed", text: "", conversationId: s.conversationId, turnId: null, sent: 0, error: message };
    }
  }

  /** One manual or scheduled run at a time. */
  function runNow(): Promise<DigestRun> {
    running ??= run().finally(() => { running = null; });
    return running;
  }

  async function tick(): Promise<DigestRun | null> {
    const d = assistantSettings(options.settings()).digest;
    const s = state();
    if (!d.enabled) { if (s.enabledAt) save({ enabledAt: null }); return null; }
    // Counting starts when the digest is switched on, so enabling it never fires for occurrences that passed before.
    if (!s.enabledAt) { save({ enabledAt: new Date(now()).toISOString() }); return null; }
    const next = nextRunAt(s);
    if (!next || Date.parse(next) > now()) return null;
    return runNow();
  }

  function arm() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void tick().catch(() => null).finally(arm); }, options.tickMs ?? 60_000);
    timer.unref?.();
  }

  return {
    start() { void tick().catch(() => null); arm(); },
    stop() { if (timer) clearTimeout(timer); timer = null; },
    status(): DigestStatus { const s = state(); return { ...s, enabled: assistantSettings(options.settings()).digest.enabled, nextRunAt: nextRunAt(s) }; },
    runNow,
    tick,
  };
}

export type DigestService = ReturnType<typeof createDigestService>;
