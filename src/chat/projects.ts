/**
 * First-class project list: folders the user added, with or without conversations. Stored in the chat database
 * (projects table, created here like learning_runs) and served under /api/chat/projects.
 */
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { agentDeniedRoots, isInsidePath, isPlatformAbsolute, isWindows, pathApi, pathKey, withProtectedFloor } from "../platform.ts";
import type { ChatStore } from "./types.ts";

export type Project = { id: string; name: string; path: string; pinned: boolean; lastUsedAt: string | null; createdAt: string };
export type ProjectCheck =
  | { ok: true; path: string; name: string; warning: string | null }
  | { ok: false; reason: string };

type Row = { id: string; path_key: string; path: string; name: string; pinned: number; last_used_at: string | null; created_at: string };

const MAX_PROJECTS = 500;
const SEEDED_KEY = "projects:seeded";

/** Folder name used as the default project name. */
export function projectName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || trimmed || path;
}

/**
 * Check a folder before it becomes a project: an existing directory outside the protected roots and the harness's own
 * data, with a warning (not a refusal) for a drive root or the home directory.
 */
export function checkProjectPath(input: unknown, options: { protectedRoots?: readonly string[]; runtime?: string; home?: string; retryReadErrors?: boolean } = {}): ProjectCheck {
  if (typeof input !== "string" || !input.trim()) return { ok: false, reason: "请选择一个文件夹" };
  const raw = input.trim();
  if (raw.length > 1000) return { ok: false, reason: "路径太长" };
  if (!isPlatformAbsolute(raw)) return { ok: false, reason: isWindows ? "需要完整路径，例如 E:\\work\\demo" : "需要完整路径，例如 /home/me/demo" };
  if (raw.split(/[\\/]/).includes("..") || (isWindows && /:/.test(raw.slice(2)))) return { ok: false, reason: "路径不能包含 .. 或额外的冒号" };
  let physical: string;
  try {
    physical = realpathSync.native(pathApi.resolve(raw));
    if (!statSync(physical).isDirectory()) return { ok: false, reason: "这是一个文件，不是文件夹" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: `目录不存在：${raw}` };
    if (options.retryReadErrors) throw error;
    return { ok: false, reason: `无法读取：${raw}` };
  }
  const roots = withProtectedFloor(options.protectedRoots);
  const blocking = roots.find((root) => isInsidePath(root, physical));
  if (blocking) return { ok: false, reason: `这个目录在系统保护范围内（${blocking}），不能作为项目` };
  if (agentDeniedRoots(options.runtime).write.some((root) => isInsidePath(root, physical))) return { ok: false, reason: "这是执衡自己的数据或程序目录，不能作为项目" };
  const home = options.home ?? homedir();
  const isRoot = pathApi.parse(physical).root.replace(/[\\/]+$/, "").toLowerCase() === physical.replace(/[\\/]+$/, "").toLowerCase();
  const warning = isRoot ? `${physical} 是整个磁盘的根目录，范围太大：执衡会在整个磁盘里搜索和修改文件。建议选一个具体的项目文件夹。`
    : pathKey(physical) === pathKey(home) ? `${physical} 是用户主目录，范围太大，里面通常有很多与项目无关的个人文件。建议选一个具体的项目文件夹。` : null;
  return { ok: true, path: physical, name: projectName(physical), warning };
}

function toProject(row: Row): Project {
  return { id: row.id, name: row.name, path: row.path, pinned: row.pinned === 1, lastUsedAt: row.last_used_at, createdAt: row.created_at };
}

export type ProjectStore = {
  list(): Project[];
  get(id: string): Project | null;
  byPath(path: string): Project | null;
  insert(input: { path: string; name?: string; pinned?: boolean; lastUsedAt?: string | null }): Project;
  update(id: string, patch: { name?: string; pinned?: boolean; lastUsedAt?: string }): Project | null;
  remove(id: string): boolean;
};

const stores = new WeakMap<DatabaseSync, ProjectStore>();

/** Project rows in the chat database; one instance per database handle. */
export function projectStore(db: DatabaseSync): ProjectStore {
  const cached = stores.get(db);
  if (cached) return cached;
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, path_key TEXT NOT NULL UNIQUE, path TEXT NOT NULL, name TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0, last_used_at TEXT, created_at TEXT NOT NULL
    );
  `);
  const all = db.prepare("SELECT * FROM projects ORDER BY pinned DESC, COALESCE(last_used_at, created_at) DESC, created_at DESC");
  const byId = db.prepare("SELECT * FROM projects WHERE id = ?");
  const byKey = db.prepare("SELECT * FROM projects WHERE path_key = ?");
  const count = db.prepare("SELECT COUNT(*) AS n FROM projects");
  const insert = db.prepare("INSERT INTO projects (id, path_key, path, name, pinned, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const del = db.prepare("DELETE FROM projects WHERE id = ?");
  const store: ProjectStore = {
    list: () => (all.all() as unknown as Row[]).map(toProject),
    get: (id) => { const row = byId.get(id) as Row | undefined; return row ? toProject(row) : null; },
    byPath: (path) => { const row = byKey.get(pathKey(path)) as Row | undefined; return row ? toProject(row) : null; },
    insert(input) {
      const existing = store.byPath(input.path);
      if (existing) return existing;
      if (Number((count.get() as { n: number }).n) >= MAX_PROJECTS) throw Object.assign(new Error(`项目最多 ${MAX_PROJECTS} 个`), { status: 409 });
      const project: Project = { id: randomUUID(), name: (input.name?.trim() || projectName(input.path)).slice(0, 120), path: input.path, pinned: input.pinned === true, lastUsedAt: input.lastUsedAt ?? null, createdAt: new Date().toISOString() };
      insert.run(project.id, pathKey(project.path), project.path, project.name, project.pinned ? 1 : 0, project.lastUsedAt, project.createdAt);
      return project;
    },
    update(id, patch) {
      const current = store.get(id);
      if (!current) return null;
      const next = { ...current };
      if (typeof patch.name === "string" && patch.name.trim()) next.name = patch.name.trim().slice(0, 120);
      if (typeof patch.pinned === "boolean") next.pinned = patch.pinned;
      if (typeof patch.lastUsedAt === "string") next.lastUsedAt = patch.lastUsedAt;
      db.prepare("UPDATE projects SET name = ?, pinned = ?, last_used_at = ? WHERE id = ?").run(next.name, next.pinned ? 1 : 0, next.lastUsedAt, id);
      return next;
    },
    remove: (id) => Number(del.run(id).changes) > 0,
  };
  stores.set(db, store);
  return store;
}

export type ProjectsService = {
  list(): Project[];
  check(path: unknown): ProjectCheck;
  /** Add (or return the existing entry for) a checked folder; a too-broad folder needs allowBroad. */
  add(input: { path: string; name?: string; pinned?: boolean; allowBroad?: boolean }): Project;
  update(id: string, patch: { name?: string; pinned?: boolean }): Project;
  /** Remove from the list only; files and conversations stay. */
  remove(id: string): void;
  /** Record use of a project by a new conversation, adding it when missing. */
  touch(path: string): void;
};

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

/** Project list for one chat store; the first call seeds it from the projects of existing conversations. */
export function createProjectsService(options: { store: ChatStore; runtime: string; protectedRoots: () => readonly string[] }): ProjectsService {
  const rows = projectStore(options.store.db);
  const check = (path: unknown, retryReadErrors = false) => checkProjectPath(path, { protectedRoots: options.protectedRoots(), runtime: options.runtime, retryReadErrors });
  let seeded = false;
  const seed = () => {
    if (seeded) return;
    if (options.store.getState<boolean>(SEEDED_KEY)) { seeded = true; return; }
    const latest = new Map<string, { path: string; at: string }>();
    for (const conversation of options.store.listConversations()) {
      if (!conversation.project || (conversation.origin ?? "user") !== "user") continue;
      const key = pathKey(conversation.project);
      const previous = latest.get(key);
      if (!previous || previous.at < conversation.updatedAt) latest.set(key, { path: conversation.project, at: conversation.updatedAt });
    }
    for (const { path, at } of [...latest.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50)) {
      const result = check(path, true);
      if (!result.ok) continue;
      try { rows.insert({ path: result.path, lastUsedAt: at }); }
      catch (error) {
        // Keep the list usable at capacity so the user can free space before the next retry.
        if ((error as { status?: number })?.status === 409) return;
        throw error;
      }
    }
    options.store.setState(SEEDED_KEY, true);
    seeded = true;
  };
  return {
    list() { seed(); return rows.list(); },
    check,
    add(input) {
      seed();
      const result = check(input.path);
      if (!result.ok) throw httpError(400, result.reason);
      if (result.warning && !input.allowBroad) throw httpError(409, result.warning);
      const existing = rows.byPath(result.path);
      if (existing) return rows.update(existing.id, { lastUsedAt: new Date().toISOString(), ...(input.pinned !== undefined ? { pinned: input.pinned } : {}) }) ?? existing;
      return rows.insert({ path: result.path, ...(input.name !== undefined ? { name: input.name } : {}), ...(input.pinned !== undefined ? { pinned: input.pinned } : {}), lastUsedAt: new Date().toISOString() });
    },
    update(id, patch) {
      seed();
      const next = rows.update(id, patch);
      if (!next) throw httpError(404, "找不到这个项目");
      return next;
    },
    remove(id) {
      seed();
      if (!rows.remove(id)) throw httpError(404, "找不到这个项目");
    },
    touch(path) {
      seed();
      const stamp = new Date().toISOString();
      const existing = rows.byPath(path);
      if (existing) { rows.update(existing.id, { lastUsedAt: stamp }); return; }
      try { rows.insert({ path, lastUsedAt: stamp }); } catch { /* list full: the conversation still works */ }
    },
  };
}

type Body = Record<string, unknown>;
export type ProjectsHelpers = {
  readJson(limit?: number): Promise<Body>;
  send(result: unknown): Promise<void>;
  call<T>(operation: () => T | Promise<T>): Promise<T>;
  fail(status: 400 | 404 | 405 | 409 | 413, message: string): never;
};

export function isProjectsPath(pathname: string): boolean {
  return pathname === "/api/chat/projects" || pathname.startsWith("/api/chat/projects/");
}

/**
 * GET /api/chat/projects, POST /api/chat/projects {path,name?,pinned?,allowBroad?}, POST /api/chat/projects/check {path},
 * PATCH /api/chat/projects/:id {name?,pinned?}, DELETE /api/chat/projects/:id.
 */
export async function handleProjectsRequest(service: ProjectsService, pathname: string, method: string, h: ProjectsHelpers): Promise<boolean> {
  const only = (body: Body, allowed: readonly string[]) => { for (const key of Object.keys(body)) if (!allowed.includes(key)) h.fail(400, `unexpected body field: ${key}`); };
  const str = (value: unknown, name: string, max: number, min = 0): string => {
    if (typeof value !== "string") h.fail(400, `${name} must be a string`);
    if (value.length > max) h.fail(400, `${name} is too long`);
    if (value.trim().length < min) h.fail(400, `${name} must not be empty`);
    return value;
  };
  const bool = (value: unknown, name: string): boolean => { if (typeof value !== "boolean") h.fail(400, `${name} must be a boolean`); return value; };
  const view = async () => ({ projects: await h.call(() => service.list()) });

  if (pathname === "/api/chat/projects") {
    if (method === "GET") { await h.send(await view()); return true; }
    if (method !== "POST") h.fail(405, "method not allowed");
    const body = await h.readJson();
    only(body, ["path", "name", "pinned", "allowBroad"]);
    const input: Parameters<ProjectsService["add"]>[0] = { path: str(body.path, "path", 1000, 1) };
    if (body.name !== undefined) input.name = str(body.name, "name", 120);
    if (body.pinned !== undefined) input.pinned = bool(body.pinned, "pinned");
    if (body.allowBroad !== undefined) input.allowBroad = bool(body.allowBroad, "allowBroad");
    const project = await h.call(() => service.add(input));
    await h.send({ project, ...(await view()) });
    return true;
  }
  if (pathname === "/api/chat/projects/check") {
    if (method !== "POST") h.fail(405, "method not allowed");
    const body = await h.readJson();
    only(body, ["path"]);
    await h.send(service.check(str(body.path, "path", 1000)));
    return true;
  }
  const match = /^\/api\/chat\/projects\/([0-9a-f-]{36})$/.exec(pathname);
  if (!match) { h.fail(404, "unknown project"); }
  const id = match[1]!;
  if (method === "PATCH") {
    const body = await h.readJson();
    only(body, ["name", "pinned"]);
    const patch: { name?: string; pinned?: boolean } = {};
    if (body.name !== undefined) patch.name = str(body.name, "name", 120, 1);
    if (body.pinned !== undefined) patch.pinned = bool(body.pinned, "pinned");
    const project = await h.call(() => service.update(id, patch));
    await h.send({ project, ...(await view()) });
    return true;
  }
  if (method === "DELETE") {
    only(await h.readJson(), []);
    await h.call(() => service.remove(id));
    await h.send({ ok: true, ...(await view()) });
    return true;
  }
  h.fail(405, "method not allowed");
}
