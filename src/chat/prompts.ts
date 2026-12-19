/** System prompt assembly for chat sessions: SOUL, engine rules, the project's .harness/rules.md and extension sections. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlainDirectory, readPlainFile, realDirectoryUnder } from './safe-paths.ts';
import type { ChatSettings, Conversation } from './types.ts';
import { coreGuidance, modelGuidance, toolGuidance } from './prompts/guidance.ts';
import { limits } from './limits.ts';

const rulesLimit = limits.rulesBytes;
const defaultSoul = '你是Trutina，一名可靠、务实的中文软件工程助手。';

/** Built-in engine rules; kept short because every request pays for them. */
export const engineRules = [
  '用简体中文回复，先给结论，再给必要的细节。',
  'pip 和 npm 使用国内镜像（如 https://pypi.tuna.tsinghua.edu.cn/simple 、https://registry.npmmirror.com）。',
  '每完成一个模块就运行最小相关测试，通过后再继续。',
  '只有确实无法继续时才向用户提问，否则按合理假设推进并说明假设。',
];

/** SOUL from <runtime>/chat/SOUL.md, else the bundled prompts/SOUL.md, else a one-line default. */
export function loadSoul(runtime: string): string {
  const bundled = fileURLToPath(new URL('./prompts/SOUL.md', import.meta.url));
  for (const file of [join(runtime, 'chat', 'SOUL.md'), bundled]) {
    try {
      const text = readFileSync(file, 'utf8').trim();
      if (text) return text;
    } catch { /* try the next source */ }
  }
  return defaultSoul;
}

/**
 * The one active rule path, relative to a project root or any of its subdirectories. Trutina owns it:
 * there is deliberately no ambient AGENTS.md / CLAUDE.md fallback, so a file another client writes can
 * never enter a live prompt by itself.
 */
export const RULE_DIR = '.harness';
export const RULE_FILE = 'rules.md';
/** Relative path of the active rule file, shown in headings, receipts and the Insights scope view. */
export const ruleFileName = `${RULE_DIR}/${RULE_FILE}` as const;
/** Paths tried in order. A single Trutina-owned entry, so nothing outside it is ever selected. */
export const ruleFileNames = [ruleFileName] as const;

export type ProjectRules = { file: string; name: string; text: string; bytes: number; mtimeMs: number; truncated: boolean };

/** Project rules a session actually loads: the chosen file plus a digest of the exact text that was injected. */
export type ProjectRulesSelection = ProjectRules & {
  /** `sha256:` digest of the injected text, so a truncated file is identified by what the model really saw. */
  digest: `sha256:${string}`;
  /** Bytes of the chosen file; above `limit` only the head was loaded. */
  loadedBytes: number;
  limit: number;
};

const ruleDigest = (text: string): `sha256:${string}` => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/**
 * Fail closed: the rule directory and the rule file must be plain entries reached from `root` without
 * crossing a link, never a symbolic link, junction or other reparse point. A link, an unsupported type or
 * a read race yields "no rules" instead of content from somewhere else.
 */
function readRuleBytes(dir: string, root = dir): { file: string; buffer: Buffer; mtimeMs: number } | null {
  const base = realDirectoryUnder(root, dir);
  if (base === null || !isPlainDirectory(join(base, RULE_DIR))) return null;
  const file = join(base, RULE_DIR, RULE_FILE);
  const read = readPlainFile(file);
  return read ? { file, ...read } : null;
}

/**
 * The Trutina rule file of `dir` truncated to `limit` bytes, or null when absent or not safely readable.
 * `root` is the trusted boundary `dir` must be reached from without crossing a link; it defaults to `dir`.
 */
export function loadRuleFile(dir: string, limit = rulesLimit, root = dir): ProjectRules | null {
  let read: ReturnType<typeof readRuleBytes>;
  try { read = readRuleBytes(dir, root); } catch { return null; }
  if (!read) return null;
  const { file, buffer, mtimeMs } = read;
  const truncated = buffer.length > limit;
  const head = buffer.subarray(0, limit).toString('utf8');
  return { file, name: ruleFileName, bytes: buffer.length, mtimeMs, truncated, text: truncated ? `${head}\n…（${ruleFileName} 已截断到 ${Math.round(limit / 1024)}KB）` : head };
}

/**
 * The rule file `loadRuleFile` selects, with the digest and truncation state of the very same read.
 * Callers that show rules must use this instead of re-reading, so the displayed selection cannot drift
 * from the loaded one between the two reads.
 */
export function loadRuleSelection(dir: string, limit = rulesLimit, root = dir): ProjectRulesSelection | null {
  const rules = loadRuleFile(dir, limit, root);
  if (!rules) return null;
  return { ...rules, digest: ruleDigest(rules.text), loadedBytes: Buffer.byteLength(rules.text), limit };
}

/** Signature that changes whenever the project's rule file is added, removed or edited. */
export function rulesSignature(project: string): string {
  let read: ReturnType<typeof readRuleBytes>;
  try { read = readRuleBytes(project); } catch { return 'none'; }
  if (!read) return 'none';
  // Hash, not mtime: FAT/exFAT timestamps are coarse enough that a same-size edit can keep the old mtime.
  return `${ruleFileName}:${createHash('sha256').update(read.buffer).digest('hex')}`;
}

/** Project .harness/rules.md truncated to 20KB, or null when absent. */
export function loadAgentsMd(project: string): string | null {
  return loadRuleFile(project)?.text ?? null;
}

export type SystemPromptInput = {
  conversation: Conversation;
  soul: string;
  sections: string[];
  agentsMd: string | null;
  /** The live engine supplies the root rule body in its request-local task state. */
  rulesInState?: boolean;
  settings: ChatSettings;
  toolNames: string[];
  /** "read" turns get an extra rule that no edits are possible. */
  access?: 'read' | 'edit';
  /** Rule file name shown in the section title; the Trutina rule path when omitted. */
  rulesName?: string;
  /** Detected shell, e.g. "Windows PowerShell 5.1.26100（Desktop）". */
  shellLabel?: string | null;
  /** PowerShell major version, so the tool rules match its syntax. */
  powershellMajor?: number | null;
};

/** Build the shared static sections around the legacy environment position. */
function systemPromptParts(input: SystemPromptInput): { core: string[]; tail: string[] } {
  const rules = [...engineRules];
  const roots = input.settings.protectedRoots ?? [];
  if (roots.length) rules.splice(2, 0, `绝不写入这些受保护目录：${roots.join('、')}；临时文件和产物放在项目目录或数据目录下。`);
  const core = [
    input.soul.trim(),
    coreGuidance(),
    toolGuidance(input.toolNames, { powershellMajor: input.powershellMajor ?? null }),
    modelGuidance(input.conversation.modelId, input.toolNames),
    '## 工作规则\n' + rules.map((r) => '- ' + r).join('\n'),
  ];
  const tail: string[] = [];
  if (input.access === 'read') tail.push('## 只读模式\n本轮只能读取和分析，不能修改文件或运行命令；需要改动时给出方案即可。');
  if (!input.rulesInState && input.agentsMd?.trim()) tail.push(`## 项目说明（${input.rulesName ?? ruleFileName}）\n` + input.agentsMd.trim());
  if (input.agentsMd?.trim() && input.sections.some(s=>s.trim())) tail.push('项目说明与扩展工作流程同时适用时，先遵守权限、只读模式和受保护目录边界；在这些边界内，按项目说明约束扩展的通用建议。');
  for (const section of input.sections) if (section.trim()) tail.push(section.trim());
  return { core, tail };
}

/** Join sections with the same trimming and whole-section deduplication on both paths. */
function joinSystemPrompt(parts: readonly string[]): string {
  return [...new Set(parts.map(part=>part.trim()).filter(Boolean))].join('\n\n');
}

type SystemEnvironment = Pick<Conversation, 'project' | 'permission'> & {
  toolNames: readonly string[];
  shellLabel?: string | null;
};

/** Render current environment facts from host fields for the system message. */
export function renderSystemEnvironment({ project, permission, toolNames, shellLabel }: SystemEnvironment): string {
  return [
    '## 环境',
    `- 项目目录：${project}（工具的相对路径以此为准）`,
    `- 可用工具：${toolNames.join(', ')}`,
    ...(shellLabel ? [`- 命令行：${shellLabel}`] : []),
    `- 权限模式：${permissionLabel(permission)}`,
    `- 今天：${new Date().toISOString().slice(0, 10)}`,
  ].join('\n');
}

/** Build the stable system prompt from its original sections. */
export function buildFrozenSystemPrompt(input: SystemPromptInput): string {
  const { core, tail } = systemPromptParts(input);
  return joinSystemPrompt([...core, ...tail]);
}

/** Keep the legacy system prompt order for callers using the whole prompt. */
export function buildSystemPrompt(input: SystemPromptInput): string {
  const { core, tail } = systemPromptParts(input);
  const environment = renderSystemEnvironment({
    project: input.conversation.project, permission: input.conversation.permission, toolNames: input.toolNames, shellLabel: input.shellLabel,
  });
  return joinSystemPrompt([...core, environment, ...tail]);
}

/** Describe the saved conversation permission using the host's wording. */
function permissionLabel(mode: Conversation['permission']): string {
  if (mode === 'ask') return '每次修改前请求审批';
  if (mode === 'all') return '全部权限（宿主强制审批仍有效）';
  if (mode === 'full') return '减少确认（高风险操作仍须审批）';
  return '项目内可直接修改，项目外需审批';
}
