/** Read-only scan of memories kept by other tools (Codex, Claude Code, Factory droid, OpenMausBot) and import into MEMORY.md / USER.md. */
import { readdirSync, readFileSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isProtectedPath, isWindows, pathApi } from "../platform.ts";
import { changeEntry, entryHash, entryProblem, MEMORY_CHAR_LIMIT, memoryFileName, parseEntries, USER_CHAR_LIMIT, type MemoryLimits, type MemoryTarget } from "./memory.ts";

import { realDirectoryUnder } from './safe-paths.ts';

export type ImportKind = "codex" | "claude" | "factory" | "openmausbot" | "zcode";
export type ImportRoots = { codexHome?: string | null; claudeHome?: string | null; factoryHomes?: string[]; mausData?: string | null; zcodeHome?: string | null };
export type ImportCandidate = { id: string; text: string; section: string; chars: number; target: MemoryTarget; problem: string | null };
export type ImportSource = {
  id: string; kind: ImportKind; label: string; path: string; bytes: number; modifiedAt: string;
  candidates: ImportCandidate[];
  /** Candidates beyond the per-file cap, not listed. */
  omitted: number;
  error?: string;
};
export type ImportItem = { text: string; target: MemoryTarget; sourcePath?: string };
export type ImportItemResult = ImportItem & { status: "added" | "duplicate" | "rejected" | "overflow"; message: string };

export const MAX_IMPORT_FILE_BYTES = 1_000_000;
export const MAX_CANDIDATES_PER_FILE = 300;
function isDir(path: string): boolean {
  try { return lstatSync(path).isDirectory() && !isProtectedPath(realpathSync(path)); } catch { return false; }
}

function isFile(path: string): boolean {
  try { return lstatSync(path).isFile() && !isProtectedPath(realpathSync(path)); } catch { return false; }
}

export function explicitImportRoots(kind: unknown, directory: unknown): ImportRoots | null {
  if (typeof directory !== 'string' || directory.length > 1000 || !pathApi.isAbsolute(directory.trim())) return null;
  const path = pathApi.resolve(directory.trim());
  if (!isDir(path)) return null;
  switch (kind) {
    case 'codex': return { codexHome: path };
    case 'claude': return { claudeHome: path };
    case 'factory': return { factoryHomes: [path] };
    case 'openmausbot': return { mausData: path };
    case 'zcode': return { zcodeHome: path };
    default: return null;
  }
}

function mdFiles(dir: string): string[] {
  try { if (!isDir(dir)) return []; return readdirSync(dir).filter((n) => n.toLowerCase().endsWith(".md")).sort().map((n) => join(dir, n)).filter(isFile); } catch { return []; }
}

function subdirs(dir: string): string[] {
  try { if (!isDir(dir)) return []; return readdirSync(dir).sort().map((n) => join(dir, n)).filter(isDir); } catch { return []; }
}

function mausBotNames(data: string): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const file = join(data, 'bots.json');
    if (!isFile(file) || lstatSync(file).size > MAX_IMPORT_FILE_BYTES) return names;
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? Object.values(parsed as Record<string, unknown>).flat() : [];
    for (const bot of list) {
      if (bot && typeof bot === "object" && typeof (bot as { id?: unknown }).id === "string") {
        const b = bot as { id: string; name?: unknown };
        names.set(b.id, typeof b.name === "string" && b.name ? b.name : b.id.slice(0, 8));
      }
    }
  } catch { /* names are cosmetic */ }
  return names;
}

/** Candidate files per tool, existing only. */
export function listImportFiles(roots: ImportRoots): Array<{ kind: ImportKind; label: string; path: string }> {
  const out: Array<{ kind: ImportKind; label: string; path: string }> = [];
  const push = (root: string, kind: ImportKind, label: string, path: string) => {
    if (isDir(root) && realDirectoryUnder(root, pathApi.dirname(path)) && isFile(path)) {
      out.push({ kind, label, path: pathApi.resolve(path) });
    }
  };
  if (roots.codexHome) {
    const m = join(roots.codexHome, "memories");
    push(roots.codexHome, "codex", "Codex · MEMORY.md", join(m, "MEMORY.md"));
    push(roots.codexHome, "codex", "Codex · memory_summary.md", join(m, "memory_summary.md"));
    push(roots.codexHome, "codex", "Codex · raw_memories.md", join(m, "raw_memories.md"));
    for (const f of mdFiles(join(m, "notes"))) push(roots.codexHome, "codex", `Codex · notes/${pathApi.basename(f)}`, f);
    push(roots.codexHome, "codex", "Codex · AGENTS.md", join(roots.codexHome, "AGENTS.md"));
  }
  if (roots.claudeHome) {
    push(roots.claudeHome, "claude", "Claude Code · CLAUDE.md", join(roots.claudeHome, "CLAUDE.md"));
    for (const project of subdirs(join(roots.claudeHome, "projects"))) {
      for (const f of mdFiles(join(project, "memory"))) push(roots.claudeHome, "claude", `Claude Code · ${pathApi.basename(project)}/${pathApi.basename(f)}`, f);
    }
  }
  for (const home of roots.factoryHomes ?? []) {
    push(home, "factory", "Factory · AGENTS.md", join(home, "AGENTS.md"));
    push(home, "factory", "Factory · memories.md", join(home, "memories.md"));
    for (const f of mdFiles(join(home, "memory"))) push(home, "factory", `Factory · memory/${pathApi.basename(f)}`, f);
    for (const f of mdFiles(join(home, "memories"))) push(home, "factory", `Factory · memories/${pathApi.basename(f)}`, f);
  }
  if (roots.mausData) {
    const names = mausBotNames(roots.mausData);
    for (const ws of subdirs(join(roots.mausData, "workspaces"))) {
      const bot = names.get(pathApi.basename(ws)) ?? pathApi.basename(ws).slice(0, 8);
      push(roots.mausData, "openmausbot", `OpenMausBot · ${bot} · MEMORY.md`, join(ws, "MEMORY.md"));
      for (const f of mdFiles(join(ws, "memory"))) push(roots.mausData, "openmausbot", `OpenMausBot · ${bot} · memory/${pathApi.basename(f)}`, f);
      for (const f of mdFiles(join(ws, "memory", "log"))) push(roots.mausData, "openmausbot", `OpenMausBot · ${bot} · log/${pathApi.basename(f)}`, f);
    }
  }
  if (roots.zcodeHome) {
    for (const f of mdFiles(join(roots.zcodeHome, 'agent-memory'))) push(roots.zcodeHome, 'zcode', `ZCode · ${pathApi.basename(f)}`, f);
  }
  const seen = new Set<string>();
  return out.filter((f) => { const k = isWindows ? f.path.toLowerCase() : f.path; if (seen.has(k)) return false; seen.add(k); return true; });
}

const userSection = /user|preference|profile|偏好|用户|关于我|习惯/i;
const skipSection = /^(rollout_summary_files|keywords)$/i;
const metaLine = /^(scope|applies_to)\s*:/i;

/** Split a markdown memory file into entry candidates: §-delimited entries, else list items and paragraphs. Text is kept verbatim. */
export function parseCandidates(raw: string): Array<{ text: string; section: string }> {
  const text = raw.replace(/^\uFEFF/, "");
  if (/\r?\n[ \t]*§[ \t]*\r?\n/.test(text)) return parseEntries(text).map((t) => ({ text: t, section: "" }));
  const out: Array<{ text: string; section: string }> = [];
  let section = "";
  let current: string[] = [];
  let fenced = false;
  const flush = () => {
    const joined = current.join(" ").replace(/\s+/g, " ").trim();
    current = [];
    if (joined.length >= 4 && !skipSection.test(section) && !metaLine.test(joined)) out.push({ text: joined, section });
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { flush(); fenced = !fenced; continue; }
    if (fenced) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) { flush(); section = heading[1] ?? ""; continue; }
    if (!line.trim()) { flush(); continue; }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) { flush(); current.push(item[1] ?? ""); continue; }
    current.push(line.trim());
  }
  flush();
  const seen = new Set<string>();
  return out.filter((c) => (seen.has(c.text) ? false : (seen.add(c.text), true)));
}

function suggestTarget(section: string, path: string): MemoryTarget {
  return userSection.test(section) || /(^|[\\/])user[_-][^\\/]*$/i.test(path) ? "user" : "memory";
}

/** Read every source file without modifying it and list its candidates with their problems (threat, structure, too long). */
export function scanImportSources(roots: ImportRoots = {}, limits: MemoryLimits = { memory: MEMORY_CHAR_LIMIT, user: USER_CHAR_LIMIT }, options: { maxFileBytes?: number; maxCandidates?: number } = {}): ImportSource[] {
  const maxBytes = options.maxFileBytes ?? MAX_IMPORT_FILE_BYTES;
  const maxCandidates = options.maxCandidates ?? MAX_CANDIDATES_PER_FILE;
  return listImportFiles(roots).map((file) => {
    const stat = lstatSync(file.path);
    const base: ImportSource = { id: entryHash(file.path), kind: file.kind, label: file.label, path: file.path, bytes: stat.size, modifiedAt: stat.mtime.toISOString(), candidates: [], omitted: 0 };
    if (stat.size > maxBytes) return { ...base, error: `文件有 ${stat.size} 字节，超过 ${maxBytes} 字节，未读取。` };
    let raw: string;
    try { raw = readFileSync(file.path, "utf8"); } catch (error) { return { ...base, error: `读取失败：${error instanceof Error ? error.message : String(error)}` }; }
    const all = parseCandidates(raw);
    const candidates = all.slice(0, maxCandidates).map(({ text, section }): ImportCandidate => {
      const target = suggestTarget(section, file.path);
      const problem = entryProblem(text) ?? (text.length > limits[target] ? `这条有 ${text.length} 字，超过 ${memoryFileName(target)} 的上限 ${limits[target]} 字。` : null);
      return { id: entryHash(`${file.path}\n${text}`), text, section, chars: text.length, target, problem };
    });
    return { ...base, candidates, omitted: Math.max(0, all.length - maxCandidates) };
  });
}

/** Add the chosen items one by one through the normal entry checks; overflow and rejections are reported, never truncated. */
export async function applyImport(runtime: string, items: readonly ImportItem[], limits: MemoryLimits = { memory: MEMORY_CHAR_LIMIT, user: USER_CHAR_LIMIT }): Promise<ImportItemResult[]> {
  const results: ImportItemResult[] = [];
  for (const item of items) {
    const text = item.text.trim();
    const result = await changeEntry(runtime, item.target, { kind: "add", text }, { limits, meta: { source: "import", importedFrom: item.sourcePath } });
    if (result.ok) results.push({ ...item, text, status: "added", message: `已加入 ${memoryFileName(item.target)}。` });
    else results.push({ ...item, text, status: result.code === "duplicate" ? "duplicate" : result.code === "limit" ? "overflow" : "rejected", message: result.message });
  }
  return results;
}
