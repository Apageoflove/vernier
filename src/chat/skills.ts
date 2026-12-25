/** Skill library: index for the prompt, skill_view and skill_manage tools, ported from Hermes skill_manager_tool. */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, writeFile, rename } from "node:fs/promises";
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs";
import { READ_ONLY_REFUSAL, scanForThreats, withLock, type AccessFn } from "./memory.ts";
import { skillsGuidance } from "./prompts/guidance.ts";
import type { ChatExtension, ToolDefinition } from "./types.ts";

const BUNDLED_SKILLS_ROOT = fileURLToPath(new URL("./bundled-skills", import.meta.url));

export const MAX_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1024;
export const MAX_SKILL_CONTENT_CHARS = 100_000;
export const MAX_SKILL_FILE_BYTES = 1_048_576;
export const SKILL_VIEW_CAP = 40 * 1024;
const VALID_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const ALLOWED_SUBDIRS = new Set(["references", "templates", "scripts", "assets"]);
const SKIPPED_DIRS = new Set(["node_modules", ".git", ".archive"]);

export type SkillInfo = { name: string; description: string; source: "runtime" | "external" | "bundled"; dir: string; path: string; triggers?: string[]; category?: string; when?: string; autoRoute?: boolean };
export type SkillsOptions = { externalRoots?: string[] };
type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

/** Writable root for model-authored skills. */
export function skillsRoot(runtime: string): string {
  return join(runtime, "chat", "skills");
}

/** Minimal YAML frontmatter reader for top-level scalar keys (plain, quoted, or `>`/`|` blocks). */
export function parseFrontmatter(text: string): { data: Record<string, string>; body: string } | null {
  const src = text.replace(/^\uFEFF/, "");
  if (!src.startsWith("---")) return null;
  const end = src.slice(3).search(/\r?\n---[ \t]*(\r?\n|$)/);
  if (end < 0) return null;
  const head = src.slice(3, end + 3);
  const after = src.slice(end + 3).replace(/^\r?\n---[ \t]*/, "");
  const data: Record<string, string> = {};
  const lines = head.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    let value = m[2]!.trim();
    if (/^[>|][+-]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) block.push(lines[++i]!.trim());
      value = value.startsWith(">") ? block.filter(Boolean).join(" ") : block.join("\n").trim();
    } else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    data[m[1]!] = value;
  }
  return { data, body: after.replace(/^\r?\n/, "") };
}

function readSkill(path: string, source: SkillInfo["source"]): SkillInfo | null {
  let text: string;
  try { if (!lstatSync(path).isFile()) return null; text = readFileSync(path, "utf8"); } catch { return null; }
  const dir = dirname(path);
  const fm = parseFrontmatter(text);
  const name = (fm?.data.name || dir.split(/[\\/]/).pop() || "").trim();
  if (!name) return null;
  return { name, description: (fm?.data.description ?? "").replace(/\s+/g, " ").trim(), source, dir, path, category: fm?.data.category || '通用', when: fm?.data.when_to_use, autoRoute: fm?.data.auto_route === 'false' ? false : undefined, triggers: (fm?.data.triggers || fm?.data.description?.match(/(?:触发词|triggers?)\s*[:：]\s*([^。；;\n]+)/i)?.[1] || '').replace(/^\s*\[|\]\s*$/g,'').split(/[,，、]/).map(x => x.trim().replace(/^["']|["']$/g,'')).filter(Boolean) };
}

function isDir(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

// Skills may sit at <root>/<name>/SKILL.md or one group deeper at <root>/<group>/<name>/SKILL.md.
function scanRoot(root: string, source: SkillInfo["source"]): SkillInfo[] {
  if (!isDir(root)) return [];
  const out: SkillInfo[] = [];
  const children = (dir: string) => {
    try { return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !SKIPPED_DIRS.has(d.name)).map((d) => join(dir, d.name)).sort(); } catch { return []; }
  };
  for (const child of children(root)) {
    const direct = join(child, "SKILL.md");
    if (existsSync(direct)) { const s = readSkill(direct, source); if (s) out.push(s); continue; }
    for (const grand of children(child)) {
      const nested = join(grand, "SKILL.md");
      if (existsSync(nested)) { const s = readSkill(nested, source); if (s) out.push(s); }
    }
  }
  return out;
}

let bundledSkills: SkillInfo[] | undefined;

/** Keep runtime and external precedence; package skills fill in unused names. */
export function allSkills(runtime: string, options?: SkillsOptions): SkillInfo[] {
  const roots = options?.externalRoots ?? [];
  const seen = new Set<string>();
  const out: SkillInfo[] = [];
  const owned = scanRoot(skillsRoot(runtime), "runtime");
  const external = roots.flatMap((r) => scanRoot(r, "external"));
  bundledSkills ??= scanRoot(BUNDLED_SKILLS_ROOT, "bundled");
  const bundled = bundledSkills.map(s => ({ ...s, triggers: s.triggers?.slice() }));
  for (const skill of [...owned, ...external, ...bundled]) {
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    out.push(skill);
  }
  return out;
}

export type SkillPreferences = Record<string, {enabled?: boolean; autoRoute?: boolean; triggers?: string[]; pendingReview?:string}>;
export function skillPreferences(runtime: string): SkillPreferences {
  const file = join(runtime, 'chat', 'skills-state.json');
  return existsSync(file) ? Object.assign(Object.create(null), JSON.parse(readFileSync(file, 'utf8'))) : Object.create(null);
}
export function listSkills(runtime: string, options?: SkillsOptions): SkillInfo[] {
  const prefs = skillPreferences(runtime);
  return allSkills(runtime, options).filter(s => prefs[s.name]?.enabled !== false);
}

/** Look a skill up by frontmatter name or directory name. */
export function findSkill(runtime: string, name: string, options?: SkillsOptions): SkillInfo | null {
  const skills = listSkills(runtime, options);
  return skills.find((s) => s.name === name) ?? skills.find((s) => s.dir.split(/[\\/]/).pop() === name) ?? null;
}

/** Shrink descriptions uniformly, preserving the entire vocabulary. */
export function skillIndex(skills: readonly SkillInfo[], budget = 24000): string {
  for (const cap of [Infinity, 60, 0]) {
    const index = skills.map(s => `- ${s.name}${cap && s.description ? ': ' + s.description.slice(0,cap) : ''}`).join('\n');
    if (!cap || index.length <= budget) return index;
  }
  return '';
}
function ok(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text }], details: { ok: true, ...details } };
}
function fail(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text }], details: { ok: false, ...details }, isError: true };
}

/** Reason the skill name is unusable, or null. */
export function validateName(name: unknown): string | null {
  if (typeof name !== "string" || !name) return "需要技能名称 name。";
  if (name.length > MAX_NAME_LENGTH) return `技能名称超过 ${MAX_NAME_LENGTH} 个字符。`;
  if (!VALID_NAME_RE.test(name) || name.includes("..")) return `技能名称“${name}”无效：只能用小写字母、数字、连字符、点和下划线，并以字母或数字开头。`;
  return null;
}

/** Reason SKILL.md content is invalid (frontmatter, body, size), or null. */
export function validateSkillContent(content: string, name?: string): string | null {
  if (!content.trim()) return "内容不能为空。";
  if (content.length > MAX_SKILL_CONTENT_CHARS) return `SKILL.md 有 ${content.length} 字符，超过上限 ${MAX_SKILL_CONTENT_CHARS}。请拆成较短的 SKILL.md 加 references/ 下的支持文件。`;
  if (!content.replace(/^\uFEFF/, "").startsWith("---")) return "SKILL.md 必须以 YAML frontmatter（---）开头，包含 name 和 description。";
  const fm = parseFrontmatter(content);
  if (!fm) return "SKILL.md 的 frontmatter 没有闭合，缺少结尾的 --- 行。";
  for (const field of ["name", "description"]) if (!fm.data[field]) return `frontmatter 必须包含 ${field} 字段。`;
  if (name && fm.data.name !== name) return `frontmatter 里的 name（${fm.data.name}）必须和技能名称 ${name} 一致。`;
  if (fm.data.description!.length > MAX_DESCRIPTION_LENGTH) return `description 超过 ${MAX_DESCRIPTION_LENGTH} 个字符。`;
  if (!fm.body.trim()) return "frontmatter 之后必须有正文（步骤、做法等）。";
  return null;
}

function threatError(text: string): string | null {
  const threat = scanForThreats(text);
  return threat ? `内容疑似包含${threat}，拒绝写入技能。` : null;
}

/** Resolve a supporting-file path inside skillDir, or explain why it is refused. */
export function resolveSkillFile(skillDir: string, filePath: unknown): { path: string } | { error: string } {
  if (typeof filePath !== "string" || !filePath.trim()) return { error: "需要 file_path。" };
  const normalized = filePath.replace(/\\/g, "/");
  if (isAbsolute(filePath) || /^[A-Za-z]:/.test(normalized) || normalized.startsWith("/")) return { error: "file_path 必须是技能目录内的相对路径。" };
  const parts = normalized.split("/").filter((p) => p && p !== ".");
  if (parts.includes("..")) return { error: "不允许路径穿越（..）。" };
  const isSkillMd = parts.length === 1 && parts[0] === "SKILL.md";
  if (!isSkillMd) {
    if (!parts.length || !ALLOWED_SUBDIRS.has(parts[0]!)) return { error: `文件必须位于 ${[...ALLOWED_SUBDIRS].join("、")} 之一下，收到“${filePath}”。` };
    if (parts.length < 2) return { error: `请给出文件路径而不是目录，例如 ${parts[0]}/notes.md。` };
  }
  const base = resolve(skillDir);
  const target = resolve(base, ...parts);
  if (!target.startsWith(base + sep)) return { error: "目标路径超出了技能目录。" };
  return { path: target };
}

// Refuse when any existing component between root and target is a link: a junction would redirect writes outside the root.
export async function assertNoRedirect(root: string, target: string): Promise<string | null> {
  const realRoot = await realpath(root).catch(() => resolve(root));
  let current = resolve(root);
  for (const part of relative(resolve(root), target).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current).catch(() => null);
    if (!info) break;
    if (info.isSymbolicLink()) return `拒绝操作：${current} 是符号链接或目录联接。`;
  }
  const realTarget = await realpath(target).catch(() => null);
  if (realTarget && realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) return "目标路径解析到了技能根目录之外。";
  return null;
}

export async function atomicWrite(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 3 || out.length >= 100) return;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIPPED_DIRS.has(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && !(d === dir && e.name === "SKILL.md")) out.push(p);
    }
  };
  walk(dir, 0);
  return out.sort();
}

const viewSchema = Type.Object({
  name: Type.String({ minLength: 1, description: "技能名称。" }),
  file_path: Type.Optional(Type.String({ description: "仅用于内嵌技能，填写返回的参考文件相对路径。" })),
});

/** `skill_view`: full SKILL.md (capped) plus sibling files to open with read. */
export function createSkillViewTool(runtime: string, options?: SkillsOptions): ToolDefinition {
  return {
    name: "skill_view",
    label: "查看技能",
    description: "加载技能的 SKILL.md 并列出支持文件。内嵌参考文件用 file_path 加载，其他技能的支持文件可用 read 打开。按技能做事前先加载正文。",
    parameters: viewSchema,
    annotations: { readOnlyHint: true },
    execute: async (_id, params) => {
      const { name, file_path } = (params ?? {}) as { name?: unknown; file_path?: unknown };
      if (typeof name !== "string" || !name.trim()) return fail("需要技能名称 name。");
      const skill = findSkill(runtime, name.trim(), options);
      if (!skill) return fail(`找不到技能“${name}”。可用技能见系统提示里的技能索引。`);
      if (file_path !== undefined) {
        if (!(skill.source === "bundled" && typeof file_path === "string" && /^references\/[a-z0-9-]+\.md$/u.test(file_path))) {
          return fail("file_path 仅支持内嵌技能列出的 Markdown 参考文件。");
        }
        const path = join(skill.dir, file_path);
        const redirect = await assertNoRedirect(BUNDLED_SKILLS_ROOT, path);
        if (redirect) return fail(redirect);
        try {
          const info = await lstat(path);
          if (!(info.isFile() && info.size <= MAX_SKILL_FILE_BYTES)) return fail("参考文件类型无效或超出大小上限。");
          const text = await readFile(path, "utf8");
          return ok(text.slice(0, SKILL_VIEW_CAP), { name: skill.name, source: skill.source, path, truncated: text.length > SKILL_VIEW_CAP });
        } catch {
          return fail("无法读取内嵌技能参考文件。");
        }
      }
      let text: string;
      try { text = await readFile(skill.path, "utf8"); } catch (error) { return fail(`读取 ${skill.path} 失败：${(error as Error).message}`); }
      const truncated = text.length > SKILL_VIEW_CAP;
      if (truncated) text = `${text.slice(0, SKILL_VIEW_CAP)}\n\n[……SKILL.md 超过 ${SKILL_VIEW_CAP} 字符，后面的内容已截断，可用 read 读取 ${skill.path}]`;
      const files = listFiles(skill.dir);
      const sourceLabel = { runtime: "用户，可写", external: "外部，只读", bundled: "内嵌，只读" }[skill.source];
      const footer = [`\n\n---\n技能目录：${skill.dir}（${sourceLabel}）`];
      if (files.length) footer.push("支持文件：", ...files.map((file) => {
        const path = relative(skill.dir, file).replace(/\\/g, "/");
        return skill.source === "bundled" ? `- ${path}` : `- ${path}（${file}）`;
      }));
      return ok(text + footer.join("\n"), { name: skill.name, source: skill.source, path: skill.path, files: files.length, truncated });
    },
  };
}

const manageSchema = Type.Object({
  action: Type.Union([Type.Literal("create"), Type.Literal("patch"), Type.Literal("delete"), Type.Literal("write_file")]),
  name: Type.String({ minLength: 1, description: "技能名称：小写字母、数字、-、.、_，按任务类别命名。" }),
  content: Type.Optional(Type.String({ description: "create：完整 SKILL.md（以 --- frontmatter 开头，含 name、description）；write_file：文件内容。" })),
  old_text: Type.Optional(Type.String({ description: "patch：要替换的原文，必须在文件中只出现一次。" })),
  new_text: Type.Optional(Type.String({ description: "patch：替换后的文本。" })),
  file_path: Type.Optional(Type.String({ description: "write_file 必填、patch 可选：技能目录内的相对路径，位于 references/、templates/、scripts/、assets/ 下；patch 默认 SKILL.md。" })),
});

export type SkillManageOptions = SkillsOptions & { allowDelete?: boolean; access?: AccessFn };

/** `skill_manage`: create/patch/delete/write_file, writing only under <runtime>/chat/skills. */
export function createSkillManageTool(runtime: string, options?: SkillManageOptions): ToolDefinition {
  const root = resolve(skillsRoot(runtime));
  const allowDelete = options?.allowDelete ?? true;
  return {
    name: "skill_manage",
    label: "管理技能",
    description: [
      "创建或修改你自己的技能（位于执衡运行目录下的 chat/skills）。外部和内嵌技能目录只读。",
      "create：新建技能，content 是完整 SKILL.md，frontmatter 的 name 必须等于 name，description 一句话说清用途。",
      "patch：把 old_text 替换为 new_text（old_text 必须只出现一次）；改 SKILL.md 之外的文件时给 file_path。先用 skill_view 看当前内容再改。",
      "write_file：在 references/、templates/、scripts/、assets/ 下写支持文件，并在 SKILL.md 里加一行指向它。",
      allowDelete ? "delete：删除整个技能目录，只在用户要求时使用。" : "本会话不允许 delete。",
    ].join("\n"),
    parameters: manageSchema,
    executionMode: "sequential",
    execute: async (_id, params) => {
      if (options?.access?.() === "read") return fail(READ_ONLY_REFUSAL, { readOnly: true });
      const p = (params ?? {}) as Record<string, unknown>;
      const action = String(p.action ?? "");
      const nameError = validateName(p.name);
      if (nameError) return fail(nameError);
      const name = p.name as string;
      const skillDir = join(root, name);
      return withLock(`skill:${skillDir}`, async (): Promise<ToolResult> => {
        try {
          if (action === "create") {
            const content = typeof p.content === "string" ? p.content : "";
            const err = validateSkillContent(content, name) ?? threatError(content);
            if (err) return fail(err);
            const existing = allSkills(runtime, options).find(s => s.name === name && s.source !== "bundled");
            if (existing || existsSync(skillDir)) return fail(`技能“${name}”已存在（${existing?.dir ?? skillDir}），请改用 patch 或换一个名字。`);
            await mkdir(root, { recursive: true });
            const target = join(skillDir, "SKILL.md");
            const redirect = await assertNoRedirect(root, target);
            if (redirect) return fail(redirect);
            await atomicWrite(target, content);
            return ok(`已创建技能 ${name}：${target}`, { action, name, path: target, changed: true });
          }
          const existing = allSkills(runtime, options).find(s => s.name === name);
          if (!existing) return fail(`找不到技能“${name}”。`);
          if (existing.source !== "runtime" || !resolve(existing.dir).startsWith(root + sep)) return fail(`技能“${name}”位于只读目录 ${existing.dir}，不能修改。需要改动时请新建一个自己的技能。`);
          const dir = resolve(existing.dir);
          if (action === "delete") {
            if (!allowDelete) return fail("这个会话不允许删除技能。");
            const info = lstatSync(dir);
            if (info.isSymbolicLink()) return fail(`拒绝删除：${dir} 是符号链接或目录联接。`);
            if (dir === root || !dir.startsWith(root + sep)) return fail("拒绝删除：目标不在技能根目录之内。");
            const redirect = await assertNoRedirect(root, dir);
            if (redirect) return fail(redirect);
            const archive = join(root, '.archive', `${randomUUID()}_${name}`);
            const unsafe = await assertNoRedirect(root, archive);
            if (unsafe) return fail(unsafe);
            await mkdir(dirname(archive), { recursive: true });
            await rename(dir, archive);
            return ok(`已删除技能 ${name}。`, { action, name, changed: true });
          }
          if (action === "patch") {
            const oldText = typeof p.old_text === "string" ? p.old_text : "";
            const newText = typeof p.new_text === "string" ? p.new_text : null;
            if (!oldText || newText === null) return fail("patch 需要 old_text 和 new_text。");
            const resolved = resolveSkillFile(dir, p.file_path ?? "SKILL.md");
            if ("error" in resolved) return fail(resolved.error);
            const redirect = await assertNoRedirect(root, resolved.path);
            if (redirect) return fail(redirect);
            let current: string;
            try { current = await readFile(resolved.path, "utf8"); } catch { return fail(`文件 ${relative(dir, resolved.path)} 不存在。`); }
            const count = current.split(oldText).length - 1;
            if (count === 0) return fail("old_text 在文件中没有找到。请先用 skill_view 查看当前内容，再原样复制要替换的文字。");
            if (count > 1) return fail(`old_text 在文件中出现了 ${count} 次，请带上更多上下文让它只出现一次。`);
            const next = current.replace(oldText, () => newText);
            const isSkillMd = resolve(resolved.path) === resolve(dir, "SKILL.md");
            const err = (isSkillMd ? validateSkillContent(next, basename(dir)) : null) ?? threatError(newText);
            if (err) return fail(err);
            await atomicWrite(resolved.path, next);
            return ok(`已修改技能 ${name} 的 ${relative(dir, resolved.path).replace(/\\/g, "/")}。`, { action, name, path: resolved.path, changed: true });
          }
          if (action === "write_file") {
            const content = typeof p.content === "string" ? p.content : null;
            if (content === null) return fail("write_file 需要 content。");
            const resolved = resolveSkillFile(dir, p.file_path);
            if ("error" in resolved) return fail(resolved.error);
            if (resolve(resolved.path) === resolve(dir, "SKILL.md")) return fail("SKILL.md 请用 patch 修改。");
            const bytes = Buffer.byteLength(content, "utf8");
            if (bytes > MAX_SKILL_FILE_BYTES) return fail(`文件有 ${bytes} 字节，超过上限 ${MAX_SKILL_FILE_BYTES}（1 MiB）。`);
            if (content.length > MAX_SKILL_CONTENT_CHARS) return fail(`文件有 ${content.length} 字符，超过上限 ${MAX_SKILL_CONTENT_CHARS}。`);
            const err = threatError(content);
            if (err) return fail(err);
            const redirect = await assertNoRedirect(root, resolved.path);
            if (redirect) return fail(redirect);
            await atomicWrite(resolved.path, content);
            return ok(`已写入 ${resolved.path}。`, { action, name, path: resolved.path, changed: true });
          }
          return fail(`未知操作 ${action}，只支持 create、patch、delete、write_file。`);
        } catch (error) {
          return fail(`技能操作失败：${(error as Error).message}`);
        }
      });
    },
  };
}

/** Skills extension: index section, skill_view always, skill_manage only when learning.skills is on. */
export function skillsExtension(options?: SkillsOptions): ChatExtension {
  return {
    skillLibrary: options ?? {},
    name: "skills",
    promptSections(ctx) {
      const manage = ctx.settings.learning.skills;
      const skills = listSkills(ctx.runtime, options);
      if (!skills.length && !manage) return [];
      return [skillsGuidance(manage)];
    },
    tools(ctx) {
      const tools = [createSkillViewTool(ctx.runtime, options)];
      if (ctx.settings.learning.skills) tools.push(createSkillManageTool(ctx.runtime, { ...options, access: ctx.access }));
      return tools;
    },
  };
}
