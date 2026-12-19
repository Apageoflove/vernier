/** Scheduled prompts for v2 chat: schedule math, a SQLite-backed tick with catch-up, and the cron_manage tool. */
import { mausRole, mausRoutine } from "../../workbench/maus-routine.mjs";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { Type } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs";
import type { ChatEngine, ChatSettings, ChatStore, CronJob, CronSchedule, EventBus, ToolDefinition, Turn } from "./types.ts";
import { isQuietReply, QUIET_REPLY } from "./discipline.ts";
import { webWatch, webBrief } from './web-watch.ts';
import { RELEASE_WATCH_ORIGIN, releaseWatchText, validateReleaseSourceId } from "./assistant-release-watch.ts";

const MINUTE = 60_000;
/** A missed occurrence still runs late when it is the newest one and no older than this. */
export const CATCH_UP_MS = 12 * 60 * MINUTE;
const MAX_TICK_MS = 60_000;
/** Floor for the timer so an overdue row that keeps failing cannot turn the tick into a busy loop. */
const MIN_TICK_MS = 1_000;
const SEARCH_LIMIT_MS = 366 * 24 * 60 * MINUTE;
const WALK_LIMIT = 5_000;

// ---------------------------------------------------------------- cron expressions

/** Parsed 5-field cron expression (minute hour day-of-month month day-of-week). */
export type CronSpec = {
  minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>;
  minutes: number[]; domRestricted: boolean; dowRestricted: boolean;
};

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function fieldValue(text: string, min: number, max: number, names: string[] | null, offset: number, label: string): number {
  let value: number;
  if (/^\d+$/.test(text)) value = Number(text);
  else {
    const index = names ? names.indexOf(text.toLowerCase()) : -1;
    if (index < 0) throw new Error(`cron ${label} 字段无法识别：${text}`);
    value = index + offset;
  }
  if (value < min || value > max) throw new Error(`cron ${label} 字段超出范围 ${min}-${max}：${text}`);
  return value;
}

function parseField(text: string, min: number, max: number, label: string, names: string[] | null = null, offset = 0): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) throw new Error(`cron ${label} 字段有空项`);
    const pieces = part.split("/");
    if (pieces.length > 2) throw new Error(`cron ${label} 字段步长写法错误：${part}`);
    const [rangeText, stepText] = pieces as [string, string | undefined];
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new Error(`cron ${label} 字段步长必须是正整数：${part}`);
      step = Number(stepText);
    }
    let lo: number;
    let hi: number;
    if (rangeText === "*") { lo = min; hi = max; }
    else {
      const bounds = rangeText.split("-");
      if (bounds.length > 2 || bounds.some((b) => b === "")) throw new Error(`cron ${label} 字段范围写法错误：${part}`);
      lo = fieldValue(bounds[0]!, min, max, names, offset, label);
      // Vixie cron reads "a/n" as "a-max/n".
      hi = bounds.length === 2 ? fieldValue(bounds[1]!, min, max, names, offset, label) : stepText !== undefined ? max : lo;
      if (lo > hi) throw new Error(`cron ${label} 字段范围起点大于终点：${part}`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parse a 5-field cron expression; supports *, lists, ranges, steps and month/day names. No seconds, no @macros. */
export function parseCron(expression: string): CronSpec {
  const text = expression.trim();
  if (text.startsWith("@")) throw new Error("不支持 @ 宏，请写成 5 段 cron 表达式");
  const fields = text.split(/\s+/);
  if (fields.length !== 5) throw new Error("cron 表达式必须正好 5 段：分 时 日 月 周");
  const [m, h, dom, mon, dow] = fields as [string, string, string, string, string];
  const dowSet = parseField(dow, 0, 7, "周", DAY_NAMES, 0);
  if (dowSet.has(7)) { dowSet.delete(7); dowSet.add(0); }
  const minute = parseField(m, 0, 59, "分");
  return {
    minute, hour: parseField(h, 0, 23, "时"), dom: parseField(dom, 1, 31, "日"),
    month: parseField(mon, 1, 12, "月", MONTH_NAMES, 1), dow: dowSet,
    minutes: [...minute].sort((a, b) => a - b),
    domRestricted: !dom.startsWith("*"), dowRestricted: !dow.startsWith("*"),
  };
}

// ---------------------------------------------------------------- wall clock

type Wall = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Throws RangeError for an unknown IANA zone. */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
    formatters.set(timeZone, f);
  }
  return f;
}

function wallClock(ms: number, timeZone: string): Wall {
  const parts = formatterFor(timeZone).formatToParts(ms);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const year = get("year"), month = get("month"), day = get("day");
  return { year, month, day, hour: get("hour") % 24, minute: get("minute"), weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay() };
}

const sameWall = (a: Wall, b: Wall) => a.year === b.year && a.month === b.month && a.day === b.day && a.hour === b.hour && a.minute === b.minute;

/** "YYYY-MM-DD HH:mm" in the given zone. */
export function formatLocal(ms: number, timeZone: string): string {
  const w = wallClock(ms, timeZone);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${w.year}-${p(w.month)}-${p(w.day)} ${p(w.hour)}:${p(w.minute)}`;
}

export function isValidTimeZone(timeZone: string): boolean {
  try { formatterFor(timeZone); return true; } catch { return false; }
}

function dayMatches(spec: CronSpec, w: Wall): boolean {
  const dom = spec.dom.has(w.day), dow = spec.dow.has(w.weekday);
  if (spec.domRestricted && spec.dowRestricted) return dom || dow;
  return dom && dow;
}

/** First minute strictly after `afterMs` that matches `spec` in `timeZone`, searching at most 366 days. */
export function nextCronAfter(spec: CronSpec, timeZone: string, afterMs: number): number | null {
  let t = Math.floor(afterMs / MINUTE) * MINUTE + MINUTE;
  const end = afterMs + SEARCH_LIMIT_MS;
  while (t <= end) {
    const w = wallClock(t, timeZone);
    if (!spec.month.has(w.month) || !dayMatches(spec, w)) {
      // Stop two hours short of midnight so a DST shift cannot carry the jump past the start of the next day.
      const left = 1440 - (w.hour * 60 + w.minute);
      t += (left > 120 ? left - 120 : 60 - w.minute) * MINUTE;
      continue;
    }
    if (!spec.hour.has(w.hour)) { t += (60 - w.minute) * MINUTE; continue; }
    if (!spec.minute.has(w.minute)) {
      const next = spec.minutes.find((m) => m > w.minute);
      t += ((next ?? 60) - w.minute) * MINUTE;
      continue;
    }
    // A wall time repeated by a DST fall-back runs only the first time.
    if (sameWall(wallClock(t - 60 * MINUTE, timeZone), w) || sameWall(wallClock(t - 30 * MINUTE, timeZone), w)) { t += MINUTE; continue; }
    return t;
  }
  return null;
}

// ---------------------------------------------------------------- schedules

const specCache = new Map<string, CronSpec>();
function specOf(schedule: CronSchedule): CronSpec | null {
  let expr: string;
  if (schedule.type === "daily") { const [h, m] = schedule.time.split(":"); expr = `${Number(m)} ${Number(h)} * * *`; }
  else if (schedule.type === "weekly") { const [h, m] = schedule.time.split(":"); expr = `${Number(m)} ${Number(h)} * * ${schedule.weekdays.join(",")}`; }
  else if (schedule.type === "cron") expr = schedule.expression;
  else return null;
  let spec = specCache.get(expr);
  if (!spec) { spec = parseCron(expr); specCache.set(expr, spec); }
  return spec;
}

/** Next occurrence strictly after `afterMs`. Interval schedules are anchored at the job's createdAt. */
export function nextOccurrence(job: Pick<CronJob, "schedule" | "timeZone" | "createdAt" | "maus">, afterMs: number): number | null {
  const s = job.schedule;
  if (s.type === "once") { const at = Date.parse(s.at); return at > afterMs ? at : null; }
  if (s.type === "interval") {
    const every = s.everyMinutes * MINUTE, anchor = job.maus?.anchorAt ?? Date.parse(job.createdAt);
    if (job.maus?.anchorAt !== undefined && afterMs < anchor) return anchor;
    if (afterMs < anchor + every) return anchor + every;
    return anchor + (Math.floor((afterMs - anchor) / every) + 1) * every;
  }
  return nextCronAfter(specOf(s)!, job.timeZone, afterMs);
}

/** Validate and normalize a schedule; throws a readable error. */
export function validateSchedule(input: unknown): CronSchedule {
  if (!input || typeof input !== "object") throw new Error("缺少 schedule");
  const s = input as Record<string, unknown>;
  const time = (value: unknown) => {
    const match = typeof value === "string" ? /^(\d{1,2}):(\d{2})$/.exec(value.trim()) : null;
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) throw new Error("time 必须是 HH:MM（24 小时制）");
    return `${match[1]!.padStart(2, "0")}:${match[2]}`;
  };
  switch (s.type) {
    case "once": {
      if (typeof s.at !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/i.test(s.at.trim()) || Number.isNaN(Date.parse(s.at))) {
        throw new Error("once.at 必须是带时区偏移的 ISO 时间，例如 2026-01-02T09:00:00+08:00");
      }
      return { type: "once", at: s.at.trim() };
    }
    case "interval": {
      const n = s.everyMinutes;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 5 || n > 1440) throw new Error("interval.everyMinutes 必须是 5 到 1440 的整数");
      return { type: "interval", everyMinutes: n };
    }
    case "daily": return { type: "daily", time: time(s.time) };
    case "weekly": {
      const days = s.weekdays;
      if (!Array.isArray(days) || days.length === 0 || days.some((d) => typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 6)) {
        throw new Error("weekly.weekdays 必须是非空的 0-6 整数数组（0 是周日）");
      }
      return { type: "weekly", time: time(s.time), weekdays: [...new Set(days as number[])].sort((a, b) => a - b) };
    }
    case "cron": {
      if (typeof s.expression !== "string") throw new Error("cron.expression 必须是字符串");
      parseCron(s.expression);
      return { type: "cron", expression: s.expression.trim().replace(/\s+/g, " ") };
    }
    default: throw new Error("schedule.type 必须是 once、interval、daily、weekly 或 cron");
  }
}

/** Human-readable schedule text in Chinese. */
export function describeSchedule(s: CronSchedule): string {
  const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  switch (s.type) {
    case "once": return `一次 ${s.at}`;
    case "interval": return `每 ${s.everyMinutes} 分钟`;
    case "daily": return `每天 ${s.time}`;
    case "weekly": return `每${s.weekdays.map((d) => names[d]).join("、")} ${s.time}`;
    case "cron": return `cron ${s.expression}`;
  }
}

/** Occurrences from `first` up to `now`: the newest one and how many there are (capped walk). */
export function passedOccurrences(job: Pick<CronJob, "schedule" | "timeZone" | "createdAt" | "maus">, first: number, now: number): { latest: number; count: number } {
  if (now <= first || job.schedule.type === "once") return { latest: first, count: 1 };
  if (job.schedule.type === "interval") {
    const every = job.schedule.everyMinutes * MINUTE, steps = Math.floor((now - first) / every);
    return { latest: first + steps * every, count: steps + 1 };
  }
  let latest = first, count = 1;
  while (count < WALK_LIMIT) {
    const next = nextOccurrence(job, latest);
    if (next === null || next > now) return { latest, count };
    latest = next;
    count += 1;
  }
  // Too many to walk: find the newest from shortly before the catch-up window; the count stays a lower bound.
  let at = nextOccurrence(job, now - CATCH_UP_MS - MINUTE);
  if (at === null || at > now) return { latest, count };
  for (;;) { const next = nextOccurrence(job, at); if (next === null || next > now) break; at = next; count += 1; }
  return { latest: at, count };
}

// ---------------------------------------------------------------- scheduler

export type CronRun = {
  id: string; jobId: string; scheduledFor: number; status: string; startedAt: number | null; finishedAt: number | null;
  error: string | null; skippedCount: number; conversationId: string | null; turnId: string | null;
};

export type CronDeliverHook = (text: string, job: CronJob) => Promise<void> | void;

export type CronSchedulerOptions = {
  engine: Pick<ChatEngine, "createConversation" | "runToCompletion" | "updateConversation">;
  store: Pick<ChatStore, "db" | "getConversation" | "saveTurn">;
  /** Defaults to fetch. Tests can supply a public release response fixture. */
  releaseFetch?: typeof fetch;
  bus: EventBus;
  settings: () => ChatSettings;
  now?: () => Date;
  /** Called for deliver==="bot" jobs after a completed run (normally bot.broadcast). */
  deliver?: CronDeliverHook;
};

export interface CronScheduler {
  start(): void;
  stop(): Promise<void>;
  mausRoles(): { id: string; name: string; soul: string }[];
  importMaus(role: unknown, routine?: unknown): { roleId: string; jobId?: string };
  list(): CronJob[];
  get(id: string): CronJob | null;
  saveAssistantWatch(turnId: string, blockId: string, fields: Pick<CronJob, 'name' | 'prompt' | 'schedule' | 'timeZone' | 'project' | 'modelId' | 'releaseSourceId' | 'webWatch'>): CronJob;
  /** Create (no id) or update (existing id); returns the stored job with nextRunAt computed. */
  save(partial: Partial<CronJob>): CronJob;
  remove(id: string): void;
  /** Start a manual run now; resolves once it is accepted, not when it finishes. */
  runNow(id: string): Promise<{ runId: string | null }>;
  runs(jobId: string, limit?: number): CronRun[];
  /** One scheduler pass (exposed for tests and the timer). */
  tick(): Promise<void>;
  /** Resolves when no run is active. */
  whenIdle(): Promise<void>;
  setDeliver(hook: CronDeliverHook | null): void;
}

type JobRow = { payload: string; next_run_at: number | null };
type RunRow = {
  id: string; job_id: string; scheduled_for: number; status: string; started_at: number | null; finished_at: number | null;
  error: string | null; skipped_count: number; conversation_id: string | null; turn_id: string | null;
};

const ACCESS = ["read", "edit"] as const;
const OVERLAP = ["skip", "queue"] as const;
const DELIVER = ["conversation", "bot"] as const;

function defaultTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"; } catch { return "Asia/Shanghai"; }
}

function turnError(turn: Turn): string | null {
  for (let i = turn.blocks.length - 1; i >= 0; i -= 1) { const b = turn.blocks[i]!; if (b.kind === "error") return b.message; }
  return null;
}

/** Create the scheduler. Tables are created immediately; timers start with start(). */
export function createCronScheduler(options: CronSchedulerOptions): CronScheduler {
  const { engine, store, bus } = options;
  const db = store.db;
  const nowMs = () => (options.now ? options.now() : new Date()).getTime();
  let deliver: CronDeliverHook | null = options.deliver ?? null;
  let started = false;
  let ticking = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const active = new Map<string, AbortController>();
  const queued = new Map<string, { runId: string; scheduledFor: number }>();
  const pending = new Set<Promise<void>>();
  const tickErrors = new Map<string, string>();

  db.exec(`
    CREATE TABLE IF NOT EXISTS maus_roles (id TEXT PRIMARY KEY, definition TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS maus_imports (id TEXT PRIMARY KEY, definition TEXT NOT NULL, job_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cron_jobs (id TEXT PRIMARY KEY, payload TEXT NOT NULL, next_run_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS cron_runs (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, scheduled_for INTEGER NOT NULL, status TEXT NOT NULL,
      started_at INTEGER, finished_at INTEGER, error TEXT, skipped_count INTEGER NOT NULL DEFAULT 0,
      conversation_id TEXT, turn_id TEXT, UNIQUE(job_id, scheduled_for));
    CREATE INDEX IF NOT EXISTS cron_runs_job ON cron_runs(job_id, scheduled_for);
  `);

  const enabledSetting = () => options.settings().cron?.enabled !== false;

  function get(id: string): CronJob | null {
    const row = db.prepare("SELECT payload, next_run_at FROM cron_jobs WHERE id = ?").get(id) as JobRow | undefined;
    return row ? (JSON.parse(row.payload) as CronJob) : null;
  }

  function write(job: CronJob): void {
    const next = job.nextRunAt ? Date.parse(job.nextRunAt) : null;
    db.prepare(`INSERT INTO cron_jobs (id, payload, next_run_at, enabled) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, next_run_at = excluded.next_run_at, enabled = excluded.enabled`)
      .run(job.id, JSON.stringify(job), next, job.enabled ? 1 : 0);
  }

  /** Re-read, patch and store, so a run finishing never clobbers an edit made meanwhile. */
  function patch(id: string, fields: Partial<CronJob>): CronJob | null {
    const job = get(id);
    if (!job) return null;
    const next = { ...job, ...fields, updatedAt: new Date(nowMs()).toISOString() };
    write(next);
    bus.emit({ type: "cron", job: next });
    return next;
  }

  function insertRun(jobId: string, scheduledFor: number, status: string, fields: { error?: string; skippedCount?: number; startedAt?: number; finishedAt?: number } = {}): string | null {
    const id = randomUUID();
    const result = db.prepare(`INSERT OR IGNORE INTO cron_runs (id, job_id, scheduled_for, status, started_at, finished_at, error, skipped_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, jobId, scheduledFor, status, fields.startedAt ?? null, fields.finishedAt ?? null,
      fields.error ?? null, fields.skippedCount ?? 0);
    return Number(result.changes) > 0 ? id : null;
  }

  function updateRun(id: string, fields: { status: string; startedAt?: number; finishedAt?: number; error?: string | null; conversationId?: string; turnId?: string }): void {
    db.prepare(`UPDATE cron_runs SET status = ?, started_at = COALESCE(?, started_at), finished_at = COALESCE(?, finished_at),
      error = COALESCE(?, error), conversation_id = COALESCE(?, conversation_id), turn_id = COALESCE(?, turn_id) WHERE id = ?`)
      .run(fields.status, fields.startedAt ?? null, fields.finishedAt ?? null, fields.error ?? null, fields.conversationId ?? null, fields.turnId ?? null, id);
  }

  function notify(level: "info" | "success" | "warning" | "error", job: CronJob, body: string): void {
    bus.emit({ type: "notification", level, title: `定时任务 ${job.name}`, body, ...(job.conversationId ? { conversationId: job.conversationId } : {}) });
  }

  function arm(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!started) return;
    const row = db.prepare("SELECT MIN(next_run_at) AS at FROM cron_jobs WHERE enabled = 1 AND next_run_at IS NOT NULL").get() as { at: number | null } | undefined;
    const at = row?.at ?? null;
    const delay = at === null || !enabledSetting() ? MAX_TICK_MS : Math.min(MAX_TICK_MS, Math.max(MIN_TICK_MS, Number(at) - nowMs()));
    timer = setTimeout(() => { tick().catch(() => {}); }, delay);
    timer.unref?.();
  }

  function track(promise: Promise<void>): void {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
  }

  type Reservation = { runId: string; scheduledFor: number; status: "queued" | "running" };

  function reserve(job: CronJob, scheduledFor: number): Reservation | null {
    const now = nowMs();
    if (active.has(job.id)) {
      if (job.overlap === "queue" && !queued.has(job.id)) {
        const runId = insertRun(job.id, scheduledFor, "queued");
        return runId ? { runId, scheduledFor, status: "queued" } : null;
      }
      insertRun(job.id, scheduledFor, "skipped", { finishedAt: now, skippedCount: 1, error: job.overlap === "queue" ? "已有一次排队，跳过" : "上一次运行还没结束，跳过" });
      return null;
    }
    const runId = insertRun(job.id, scheduledFor, "running", { startedAt: now });
    return runId ? { runId, scheduledFor, status: "running" } : null;
  }

  function dispatch(jobId: string, reservation: Reservation | null): void {
    if (!reservation) return;
    if (reservation.status === "queued") queued.set(jobId, reservation);
    else track(execute(jobId, reservation.runId, reservation.scheduledFor));
  }

  async function execute(jobId: string, runId: string, scheduledFor: number): Promise<void> {
    const controller = new AbortController();
    active.set(jobId, controller);
    const startedAt = nowMs();
    let timedOut = false;
    try {
      let job = get(jobId);
      if (!job) throw new Error("定时任务已被删除");
      let roleContext = "";
      if (job.maus) {
        const roleRow = db.prepare("SELECT definition FROM maus_roles WHERE id=?").get(job.maus.roleId);
        if (!roleRow) throw Error("绑定的 MausBot 角色不存在");
        const role = mausRole(JSON.parse(String(roleRow.definition)));
        roleContext = `\n[本机角色 ${role.name} · ${role.id} · 预计 ${job.maus.durationMinutes} 分钟]\n${role.soul}\n`;
      }
      const previous = job.conversationId ? store.getConversation(job.conversationId) : null;
      const releaseSourceId = job.assistantWatch ? job.releaseSourceId : undefined;
      const origin = releaseSourceId !== undefined ? `${RELEASE_WATCH_ORIGIN}${job.id}`
        : job.assistantWatch ? `assistant:watch:${job.id}` : `cron:${job.id}`;
      let conversationId = !job.maus && previous && (!job.assistantWatch || previous.origin === origin) ? previous.id : null;
      if (!conversationId) {
        const conversation = engine.createConversation({ project: job.project, title: `定时 · ${job.name}`, modelId: job.modelId, origin });
        conversationId = conversation.id;
        job = patch(job.id, { conversationId }) ?? job;
      }
      updateRun(runId, { status: "running", startedAt, conversationId });
      const header = `[定时任务 ${job.name} · ${formatLocal(scheduledFor, job.timeZone)} ${job.timeZone}]`;
      const limit = setTimeout(() => { timedOut = true; controller.abort(new Error("timeout")); }, job.timeoutMinutes * MINUTE);
      limit.unref?.();
      let result: { turn: Turn; text: string };
      try {
        if (releaseSourceId !== undefined || job.webWatch) {
          const text = job.webWatch ? await webBrief(job.webWatch,controller.signal) : await releaseWatchText(releaseSourceId!, controller.signal, options.releaseFetch);
          controller.signal.throwIfAborted();
          const turn: Turn = {
            id: runId, conversationId, userText: header, attachments: [], modelId: null,
            status: 'done', blocks: [{ kind: 'text', id: `release:${runId}`, text }], usage: null,
            startedAt: new Date(startedAt).toISOString(), endedAt: new Date(nowMs()).toISOString(), undone: false,
          };
          store.saveTurn(turn);
          bus.emit({ type: 'turn', turn });
          engine.updateConversation(conversationId, { unread: true });
          result = { turn, text };
        } else {
          result = await engine.runToCompletion(conversationId, { text: `${header}${roleContext}\n${job.prompt}`, access: job.assistantWatch ? 'read' : job.access, signal: controller.signal, launch: { triggerKind: 'cron', runId } });
        }
      } finally { clearTimeout(limit); }
      const { turn, text } = result;
      const status = turn.status === "done" ? "completed" : turn.status === "aborted" ? (timedOut ? "timeout" : "aborted") : "failed";
      const error = status === "completed" ? null : status === "timeout" ? `超过 ${job.timeoutMinutes} 分钟未完成` : turnError(turn) ?? `轮次状态 ${turn.status}`;
      updateRun(runId, { status, finishedAt: nowMs(), error, turnId: turn.id });
      const saved = patch(jobId, { lastRunAt: new Date(startedAt).toISOString(), lastStatus: status }) ?? job;
      notify(status === "completed" ? "success" : "error", saved, status === "completed" ? (text.trim().slice(0, 200) || "已完成") : error ?? status);
      if (status === "completed" && !job.assistantWatch && saved.deliver === "bot" && deliver && !isQuietReply(text)) {
        try { await deliver(`【${saved.name}】\n${text}`, saved); }
        catch (e) { notify("warning", saved, `bot 推送失败：${e instanceof Error ? e.message : String(e)}`); }
      }
    } catch (e) {
      const message = timedOut ? "超时" : e instanceof Error ? e.message : String(e);
      updateRun(runId, { status: timedOut ? "timeout" : controller.signal.aborted ? "aborted" : "failed", finishedAt: nowMs(), error: message });
      const saved = patch(jobId, { lastRunAt: new Date(startedAt).toISOString(), lastStatus: timedOut ? "timeout" : "failed" });
      if (saved) notify("error", saved, message);
    } finally {
      active.delete(jobId);
      const next = queued.get(jobId);
      if (next && started) {
        queued.delete(jobId);
        updateRun(next.runId, { status: "running", startedAt: nowMs() });
        track(execute(jobId, next.runId, next.scheduledFor));
      }
    }
  }

  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      if (!enabledSetting()) return;
      const now = nowMs();
      const rows = db.prepare("SELECT payload, next_run_at FROM cron_jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at")
        .all(now) as JobRow[];
      for (const row of rows) {
        const job = JSON.parse(row.payload) as CronJob;
        try { runDue(job, row, now); tickErrors.delete(job.id); }
        catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          // The row stays overdue and is retried every tick; report each distinct failure once.
          if (tickErrors.get(job.id) !== message) { tickErrors.set(job.id, message); notify("error", job, `调度出错：${message}`); }
        }
      }
    } finally {
      ticking = false;
      arm();
    }
  }

  /** Plan and start one overdue job; throws when the store cannot be updated. */
  function runDue(job: CronJob, row: JobRow, now: number): void {
    const first = Number(row.next_run_at);
    let plan: { latest: number; count: number };
    let next: number | null;
    try {
      plan = passedOccurrences(job, first, now);
      next = nextOccurrence(job, Math.max(now, plan.latest));
    } catch (e) {
      patch(job.id, { enabled: false, nextRunAt: null, lastStatus: "failed" });
      notify("error", job, `计划无法计算，已停用：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const expired = now - plan.latest > CATCH_UP_MS;
    const saved = { ...job, nextRunAt: next === null ? null : new Date(next).toISOString(), updatedAt: new Date(now).toISOString() };
    if (expired) saved.lastStatus = "missed";
    let reservation: Reservation | null = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const claim = db.prepare(`UPDATE cron_jobs SET payload = ?, next_run_at = ?
        WHERE id = ? AND enabled = 1 AND next_run_at = ? AND payload = ?`).run(JSON.stringify(saved), next, job.id, first, row.payload);
      if (!claim.changes) {
        db.exec("COMMIT");
        return;
      }
      if (expired) {
        insertRun(job.id, first, "missed", { finishedAt: now, skippedCount: plan.count, error: `错过 ${plan.count} 次：超过 12 小时没有运行` });
      } else {
        if (plan.count > 1) {
          insertRun(job.id, first, "missed", { finishedAt: now, skippedCount: plan.count - 1, error: `错过 ${plan.count - 1} 次，只补跑最近一次` });
        }
        reservation = reserve(job, plan.latest);
      }
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    bus.emit({ type: "cron", job: saved });
    dispatch(job.id, reservation);
    if (expired) notify("warning", saved, `错过 ${plan.count} 次运行（离线超过 12 小时）`);
  }

  function save(partial: Partial<CronJob>, imported?: CronJob["maus"], watchId?: string): CronJob {
    const now = nowMs();
    const nowIso = new Date(now).toISOString();
    const existing = partial.id ? get(partial.id) : null;
    if (partial.id && !existing) throw new Error("定时任务不存在");
    const base: Partial<CronJob> = existing ?? {
      id: watchId ?? randomUUID(), timeZone: defaultTimeZone(), enabled: true, modelId: null, access: "read", overlap: "skip",
      timeoutMinutes: 30, deliver: "conversation", conversationId: null, nextRunAt: null, lastRunAt: null, lastStatus: null,
      createdAt: nowIso,
    };
    const { nextRunAt: _n, lastRunAt: _l, lastStatus: _s, createdAt: _c, updatedAt: _u, id: _i, ...editable } = partial;
    const merged = { ...base, ...editable } as Partial<CronJob>;
    const name = typeof merged.name === "string" ? merged.name.trim() : "";
    if (!name || name.length > 80) throw new Error("name 必须是 1-80 个字符");
    const prompt = typeof merged.prompt === "string" ? merged.prompt.trim() : "";
    if (!prompt || prompt.length > 20_000) throw new Error("prompt 不能为空，且不超过 20000 字符");
    const schedule = validateSchedule(merged.schedule);
    const timeZone = typeof merged.timeZone === "string" && merged.timeZone ? merged.timeZone : defaultTimeZone();
    if (!isValidTimeZone(timeZone)) throw new Error(`未知时区：${timeZone}`);
    if (typeof merged.project !== "string" || !isAbsolute(merged.project)) throw new Error("project 必须是绝对路径");
    const pick = <T extends string>(value: unknown, allowed: readonly T[], label: string): T => {
      if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new Error(`${label} 只能是 ${allowed.join(" / ")}`);
      return value as T;
    };
    const timeoutMinutes = merged.timeoutMinutes;
    if (typeof timeoutMinutes !== "number" || !Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 1440) throw new Error("timeoutMinutes 必须是 1-1440 的整数");
    const binding = imported ?? existing?.maus;
    if (binding && (merged.deliver !== "conversation" || merged.access !== "read" || schedule.type !== (binding.anchorAt === undefined ? "once" : "interval"))) throw Error("绑定角色仅支持原调度类型、只读和对话内投递");
    const assistantWatch = !!watchId || existing?.assistantWatch === true;
    const releaseSourceId = watchId && partial.releaseSourceId !== undefined ? validateReleaseSourceId(partial.releaseSourceId) : existing?.releaseSourceId;
    if (!watchId && partial.releaseSourceId !== undefined && partial.releaseSourceId !== releaseSourceId) throw Error('发布来源只能通过确认助手草案设置');
    if(partial.webWatch && (!assistantWatch || releaseSourceId || (!watchId&&!existing?.webWatch))) throw Error('需要用户确认网页关注任务');
    const watch=merged.webWatch&&webWatch(merged.webWatch.sources,merged.webWatch.keywords);
    const job: CronJob = {
      ...(watch?{webWatch:watch}:{}),
      ...(binding ? { maus: binding } : {}),
      ...(assistantWatch ? { assistantWatch: true } : {}),
      ...(releaseSourceId !== undefined ? { releaseSourceId } : {}),
      id: base.id!, name, prompt, schedule, timeZone, enabled: merged.enabled !== false,
      project: releaseSourceId !== undefined && existing ? existing.project : merged.project,
      modelId: releaseSourceId === undefined && typeof merged.modelId === "string" && merged.modelId ? merged.modelId : null,
      access: assistantWatch ? "read" : pick(merged.access, ACCESS, "access"), overlap: pick(merged.overlap, OVERLAP, "overlap"), timeoutMinutes,
      deliver: assistantWatch ? "conversation" : pick(merged.deliver, DELIVER, "deliver"),
      conversationId: typeof merged.conversationId === "string" && merged.conversationId ? merged.conversationId : null,
      nextRunAt: base.nextRunAt ?? null, lastRunAt: base.lastRunAt ?? null, lastStatus: base.lastStatus ?? null,
      createdAt: base.createdAt ?? nowIso, updatedAt: nowIso,
    };
    const timingChanged = !existing || JSON.stringify(existing.schedule) !== JSON.stringify(schedule) || existing.timeZone !== timeZone ||
      existing.enabled !== job.enabled || existing.nextRunAt === null;
    if (timingChanged) {
      if (!job.enabled) job.nextRunAt = null;
      else {
        const next = nextOccurrence(job, now);
        if (next === null) throw new Error(schedule.type === "once" ? "一次性任务的时间已经过去" : "366 天内没有符合这个计划的时间");
        job.nextRunAt = new Date(next).toISOString();
      }
    }
    write(job);
    if (imported) return job;
    bus.emit({ type: "cron", job });
    arm();
    return job;
  }

  return {
    start() {
      if (started) return;
      started = true;
      const now = nowMs();
      db.prepare("UPDATE cron_runs SET status = 'failed', finished_at = ?, error = '上次运行被中断' WHERE status IN ('running', 'queued')").run(now);
      tick().catch(() => {});
    },
    async stop() {
      started = false;
      if (timer) clearTimeout(timer);
      timer = null;
      for (const [jobId, entry] of queued) { updateRun(entry.runId, { status: "skipped", finishedAt: nowMs(), error: "调度器已停止" }); queued.delete(jobId); }
      for (const controller of active.values()) controller.abort(new Error("scheduler stopped"));
      await Promise.allSettled([...pending]);
    },
    saveAssistantWatch(turnId, blockId, fields) {
      const id = `watch-${createHash('sha256').update(JSON.stringify([turnId, blockId])).digest('hex').slice(0, 32)}`;
      return get(id) ?? save({ ...fields, access: 'read', deliver: 'conversation', timeoutMinutes: 10 }, undefined, id);
    },
    mausRoles() {
      return db.prepare('SELECT definition FROM maus_roles ORDER BY id').all().map(row => mausRole(JSON.parse(String(row.definition))));
    },
    importMaus(rawRole, rawRoutine) {
      const role = mausRole(rawRole);
      const routine = rawRoutine === undefined ? undefined : mausRoutine(rawRoutine, role.id);
      let job: CronJob | null = null;
      db.exec('BEGIN IMMEDIATE');
      try {
        const definition = JSON.stringify(role);
        const existing = db.prepare('SELECT definition FROM maus_roles WHERE id=?').get(role.id);
        if (existing && existing.definition !== definition) throw Error('同一角色 UUID 已存在且定义不同');
        db.prepare('INSERT OR IGNORE INTO maus_roles VALUES (?,?)').run(role.id, definition);
        if (routine) {
          const source = createHash('sha256').update(JSON.stringify(routine)).digest('hex');
          const prior = db.prepare('SELECT definition, job_id FROM maus_imports WHERE id=?').get(routine.id);
          if (prior && prior.definition !== source) throw Error('同一任务 UUID 已存在且定义或绑定不同');
          if (prior) job = get(String(prior.job_id));
          if (!job) {
            job = save({name:routine.name, prompt:routine.prompt, schedule:routine.schedule.type === 'once' ? {type:'once',at:new Date(routine.schedule.at).toISOString()} : {type:'interval',everyMinutes:routine.schedule.everyMinutes},
              project:options.settings().bot.project, enabled:false, timeoutMinutes:routine.timeoutMinutes, overlap:routine.overlap,
              deliver:'conversation', access:'read'}, {roleId:role.id,routineId:routine.id,runOn:'maus',durationMinutes:routine.durationMinutes, ...(routine.schedule.type === 'interval' ? {anchorAt:routine.schedule.anchorAt} : {})});
            db.prepare('INSERT OR REPLACE INTO maus_imports VALUES (?,?,?)').run(routine.id, source, job.id);
          }
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      if (job) bus.emit({type:'cron',job});
      return {roleId:role.id, ...(job ? {jobId:job.id} : {})};
    },
    list() {
      return (db.prepare("SELECT payload, next_run_at FROM cron_jobs").all() as JobRow[])
        .map((row) => JSON.parse(row.payload) as CronJob).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    get,
    save,
    remove(id) {
      active.get(id)?.abort(new Error("job removed"));
      queued.delete(id);
      db.prepare("DELETE FROM cron_runs WHERE job_id = ?").run(id);
      db.prepare("DELETE FROM cron_jobs WHERE id = ?").run(id);
      arm();
    },
    async runNow(id) {
      if (!enabledSetting()) throw new Error("定时任务已在设置中关闭");
      const job = get(id);
      if (!job) throw new Error("定时任务不存在");
      let at = nowMs();
      // Manual runs share the (job, scheduled_for) key space; nudge past an exact collision.
      while (db.prepare("SELECT 1 FROM cron_runs WHERE job_id = ? AND scheduled_for = ?").get(id, at)) at += 1;
      const reservation = reserve(job, at);
      dispatch(id, reservation);
      return { runId: reservation?.runId ?? null };
    },
    runs(jobId, limit = 50) {
      return (db.prepare("SELECT * FROM cron_runs WHERE job_id = ? ORDER BY scheduled_for DESC LIMIT ?").all(jobId, limit) as RunRow[]).map((r) => ({
        id: r.id, jobId: r.job_id, scheduledFor: Number(r.scheduled_for), status: r.status, startedAt: r.started_at === null ? null : Number(r.started_at),
        finishedAt: r.finished_at === null ? null : Number(r.finished_at), error: r.error, skippedCount: Number(r.skipped_count),
        conversationId: r.conversation_id, turnId: r.turn_id,
      }));
    },
    tick,
    async whenIdle() { while (pending.size) await Promise.allSettled([...pending]); },
    setDeliver(hook) { deliver = hook; },
  };
}

// ---------------------------------------------------------------- agent tool

const toolParameters = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("create"), Type.Literal("update"), Type.Literal("delete"), Type.Literal("run")]),
  id: Type.Optional(Type.String({ description: "update/delete/run 时必填" })),
  name: Type.Optional(Type.String()),
  prompt: Type.Optional(Type.String({ description: "到点后发给模型的完整指令，需自包含" })),
  schedule: Type.Optional(Type.Object({
    type: Type.Union([Type.Literal("once"), Type.Literal("interval"), Type.Literal("daily"), Type.Literal("weekly"), Type.Literal("cron")]),
    at: Type.Optional(Type.String({ description: "once：带偏移的 ISO 时间，如 2026-01-02T09:00:00+08:00" })),
    everyMinutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 1440 })),
    time: Type.Optional(Type.String({ description: "daily/weekly：HH:MM" })),
    weekdays: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 6 }), { description: "weekly：0=周日" })),
    expression: Type.Optional(Type.String({ description: "cron：5 段表达式" })),
  })),
  timeZone: Type.Optional(Type.String({ description: "IANA 时区，如 Asia/Shanghai" })),
  enabled: Type.Optional(Type.Boolean()),
  project: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
  overlap: Type.Optional(Type.Union([Type.Literal("skip"), Type.Literal("queue")])),
  timeoutMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1440 })),
  deliver: Type.Optional(Type.Union([Type.Literal("conversation"), Type.Literal("bot")])),
});

function jobLine(job: CronJob): string {
  const next = job.nextRunAt ? `${formatLocal(Date.parse(job.nextRunAt), job.timeZone)} (${job.timeZone})` : "无";
  return `- ${job.name} [${job.id}] ${describeSchedule(job.schedule)}，${job.enabled ? "启用" : "停用"}，下次 ${next}，上次 ${job.lastStatus ?? "未运行"}`;
}

export type CronToolOptions = {
  project?: string; modelId?: string | null; timeZone?: string;
  /** True while the calling turn is read-only (cron/bot); such turns may only list. */
  isReadTurn?: () => boolean;
};

/**
 * The cron_manage tool. It only ever touches access "read" jobs and creates only those: jobs with write access are
 * managed in the settings UI, so a chat can neither schedule nor steer unattended writes.
 */
export function cronTool(scheduler: CronScheduler, defaults: CronToolOptions = {}): ToolDefinition {
  return {
    name: "cron_manage",
    label: "定时任务",
    description: "管理定时任务：list 列出；create 新建（name、prompt、schedule 必填）；update 修改；delete 删除；run 立即运行。" +
      "schedule 类型：once{at 带偏移 ISO}、interval{everyMinutes 5-1440}、daily{time HH:MM}、weekly{time, weekdays 0-6}、cron{expression 5 段}。" +
      "时间按 timeZone 计算（缺省为用户所在时区）。创建或修改后，必须在回复里告诉用户使用的时区和首次运行时间。" +
      `一个任务只做一件事；先用 run 跑一次确认结果再启用；用户没要求时频率不高于每小时。推送给 bot 的任务在 prompt 里写明：没有新内容时只回复 ${QUIET_REPLY}，这样的结果不会推送。`,
    parameters: toolParameters,
    execute: async (_toolCallId, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const reply = (text: string, details: Record<string, unknown> = {}) => ({ content: [{ type: "text" as const, text }], details });
      const needId = () => { if (typeof p.id !== "string" || !p.id) throw new Error("需要 id"); return p.id; };
      const readOnlyJob = (): CronJob => {
        const job = scheduler.get(needId());
        if (!job) throw new Error("定时任务不存在");
        if (job.assistantWatch) throw new Error('助手关注任务只能在设置页修改');
        if (job.access !== "read") throw new Error("这个任务有写权限，只能在设置页修改");
        return job;
      };
      if (p.action !== "list" && defaults.isReadTurn?.()) throw new Error("当前是只读轮次，只能列出定时任务，不能创建、修改、删除或运行");
      const fields = (): Partial<CronJob> => {
        const out: Record<string, unknown> = {};
        for (const key of ["name", "prompt", "schedule", "timeZone", "enabled", "project", "modelId", "overlap", "timeoutMinutes", "deliver"]) {
          if (p[key] !== undefined) out[key] = p[key];
        }
        return out as Partial<CronJob>;
      };
      switch (p.action) {
        case "list": {
          const jobs = scheduler.list();
          return reply(jobs.length ? jobs.map(jobLine).join("\n") : "还没有定时任务。", { count: jobs.length });
        }
        case "create": {
          const job = scheduler.save({
            project: defaults.project, modelId: defaults.modelId ?? null, ...(defaults.timeZone ? { timeZone: defaults.timeZone } : {}),
            ...fields(), access: "read",
          });
          const first = job.nextRunAt ? formatLocal(Date.parse(job.nextRunAt), job.timeZone) : "无";
          return reply(`已创建定时任务「${job.name}」(id ${job.id})：${describeSchedule(job.schedule)}，时区 ${job.timeZone}，首次运行 ${first}（${job.nextRunAt ?? "无"}）。` +
            "请在回复中告诉用户时区和首次运行时间。", { job });
        }
        case "update": {
          const job = scheduler.save({ ...fields(), id: readOnlyJob().id });
          const next = job.nextRunAt ? formatLocal(Date.parse(job.nextRunAt), job.timeZone) : "无";
          return reply(`已更新「${job.name}」：${describeSchedule(job.schedule)}，时区 ${job.timeZone}，下次运行 ${next}。请告诉用户时区和下次运行时间。`, { job });
        }
        case "delete": {
          const job = readOnlyJob();
          scheduler.remove(job.id);
          return reply(`已删除定时任务「${job.name}」。`);
        }
        case "run": {
          const { runId } = await scheduler.runNow(readOnlyJob().id);
          return reply(runId ? "已开始运行，结果会写进该任务的会话。" : "上一次运行还没结束，这次已按重叠规则处理。", { runId });
        }
        default: throw new Error("action 必须是 list/create/update/delete/run");
      }
    },
  };
}
