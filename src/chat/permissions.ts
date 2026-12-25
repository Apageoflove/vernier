/** Permission decisions for chat tool calls (read, write and shell) under each permission mode. */
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { agentDeniedRoots, dataRoot, findGit, gitDirectoryArgs, inWorkZone, isInsidePath, isWindows, pathApi, samePath, withProtectedFloor } from '../platform.ts';
import { SYSTEM_DRIVE_ROOT, isSystemDrivePath, systemDriveWriteRefusal } from '../security/write-roots.ts';
import { childEnv } from './child-env.ts';
import type { PermissionMode } from './types.ts';
import { outwardActionReason } from './discipline.ts';
import { splitShellSegmentsConservative, tokenizeShellSegmentConservative } from './shell-lex.ts';

import { resolveReadPath, resolveToCwd } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js';

export type PermissionVerdict = 'allow' | 'ask' | 'deny';
export type PermissionInput = {
  confirmExternalWrites?: boolean;
  tool: string;
  args: unknown;
  mode: PermissionMode;
  /** Absolute project directory; relative tool paths resolve against it. */
  project: string;
  sessionAllowlist?: readonly string[];
  settingsAllowlist?: readonly string[];
  /** "read" turns (cron, bot) may only use read tools. */
  access?: 'read' | 'edit';
  /** Writes inside these roots are refused; the platform defaults always apply as well. */
  protectedRoots?: readonly string[];
  /** The engine's runtime directory; like <dataRoot>/runtime it is never read or written by the agent. */
  runtime?: string;
};
export type PermissionDecision = {
  decision: PermissionVerdict;
  reason: string;
  category: 'read' | 'write' | 'shell' | 'other';
  /** Resolved absolute path for file tools (the path pi will actually touch). */
  path?: string;
  /** The command was allowed by the allowlist and runs git, so it must run with withIsolatedGitConfig. */
  isolateGitConfig?: boolean;
  /** A guarded operation that can destroy or expose data and cannot receive standing approval. */
  destructive?: boolean;
};

export const readToolNames = ['read', 'grep', 'find', 'ls'] as const;
export const writeToolNames = ['edit', 'write'] as const;
export const shellToolNames = ['powershell', 'bash'] as const;
type ShellTool = typeof shellToolNames[number];
/** The only tools a read-only (cron/bot) turn may call. */
export const readOnlyToolNames: readonly string[] = [...readToolNames, 'observation_read', 'todo_write', 'skill_view', 'memory_search', 'memory_read', 'memory_audiences', 'session_search', 'context_recall', 'public_research_search', 'knowledge_search', 'knowledge_read', 'Agent', 'code_graph', 'read_document'];

const twoWordCommands = new Set(['git', 'npm', 'node', 'pnpm', 'yarn', 'npx', 'python', 'python3', 'py', 'pip', 'cargo', 'go', 'dotnet', 'uv', 'bun', 'deno']);
const removeCommands = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri']);
const diskCommands = new Set(['format', 'format-volume', 'clear-disk', 'initialize-disk', 'diskpart', 'mkfs']);
const launcherCommands = new Set(['cmd', 'powershell', 'pwsh', 'bash', 'sh', 'zsh', 'wsl', 'iex', 'invoke-expression', 'start-process', 'saps', 'start',
  'invoke-command', 'icm', 'runas', 'mshta', 'rundll32', 'regsvr32', 'wscript', 'cscript']);
const wrapperTokens = new Set(['{', '(', '!', '&', '.', 'sudo', 'env', 'command', 'time', 'nohup', 'exec', 'then', 'do', 'else']);
const dangerousApis: Array<[RegExp, string]> = [
  [/(^|\s)-(ec|enc(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)(?=[\s:]|$)/i, '编码命令'], [/\[(system\.)?io\./i, '.NET 文件系统 API'], [/::\s*(delete|move)\b/i, '.NET 删除或移动'],
  [/\[scriptblock\]/i, '动态脚本块'], [/\badd-type\b/i, '动态编译'], [/\bset-executionpolicy\b/i, '修改执行策略'],
  [/\breg(\.exe)?\s+delete\b/i, '删除注册表'], [/\bschtasks\b/i, '计划任务'], [/\bicacls\b/i, '修改文件权限'], [/\btakeown\b/i, '夺取文件所有权'],
];
const outputFlag = /^(--output|--out-dir|--outdir|--outfile|--out-file|--out|--declarationdir|--junitxml|--junit-xml|--log-file|--resultlog|--report-log)([=:]|$)/i;
const gitGlobalFlags = new Set(['-c', '-C', '--git-dir', '--work-tree', '--exec-path', '--config-env', '--namespace']);
const dangerousGitSection = /^\s*\[\s*(alias|include|includeif|pager|filter|credential|difftool|mergetool|gpg)\b/im;
const dangerousGitKey = /^\s*(fsmonitor|hookspath|pager|sshcommand|editor|askpass|gitproxy|external|textconv|command|driver|clean|smudge|process|helper|worktree|program|cmd|tool|uploadpack|receivepack|attributesfile)\s*=/im;
const findActions = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
/**
 * Options that make an allowlisted command run another program or write a file. Long names also match their
 * abbreviations because GNU getopt and git accept unique prefixes; `short` is a letter refused anywhere in a cluster.
 */
const forbiddenOptions: Record<string, { long: string[]; short?: string }> = {
  rg: { long: ['--pre', '--pre-glob', '--search-zip', '--hostname-bin'], short: 'z' },
  sort: { long: ['--compress-program', '--output'], short: 'o' },
  git: { long: ['--ext-diff', '--textconv', '--output'] },
};
const gitBranchListOptions = new Set(['--list', '-l', '-a', '-r', '-v', '-vv', '--show-current', '--all', '--remotes', '--verbose']);
const cdCommands = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd']);
const modeRank: Record<PermissionMode, number> = { ask: 0, 'auto-edit': 1, full: 2, all: 3 };

/** Decide whether a tool call runs, needs approval, or is refused. */
export function decide(input: PermissionInput): PermissionDecision {
  const project = physicalPath(pathApi.resolve(input.project)) ?? pathApi.resolve(input.project);
  const roots = withProtectedFloor(input.protectedRoots);
  const denied = deniedRoots(input.runtime);
  const args = record(input.args) ? input.args : {};
  const tool = input.tool;
  const readOnly = input.access === 'read';
  if (readOnly && !readOnlyToolNames.includes(tool)) {
    const category = (writeToolNames as readonly string[]).includes(tool) ? 'write' : (shellToolNames as readonly string[]).includes(tool) ? 'shell' : 'other';
    return { decision: 'deny', reason: `只读轮次不能使用 ${tool}`, category };
  }
  if ((readToolNames as readonly string[]).includes(tool)) {
    const raw = typeof args.path === 'string' ? args.path : '';
    const target = fileTarget(project, raw, tool === 'read' ? resolveReadPath : undefined);
    if ('error' in target) return { decision: 'deny', reason: target.error, category: 'read', path: target.path };
    const path = target.path;
    if (credentialPath(path, target.physical)) return { decision: 'deny', reason: '禁止访问凭据目录', category: 'read', path, destructive: true };
    if (insideAny(denied.read, path, target.physical)) return { decision: 'deny', reason: '禁止读取执衡自身的运行数据', category: 'read', path };
    // grep reads every file below its path, so a path containing the runtime is treated like a protected one.
    const reachesDenied = tool === 'grep' && denied.read.some((root) => isInside(path, root) || isInside(target.physical, root));
    if (inWorkZone(target.physical, roots) && !reachesDenied) return { decision: 'allow', reason: '读取受保护目录以外的本机路径', category: 'read', path };
    if (readOnly) return { decision: 'deny', reason: '只读轮次不能读取受保护目录或网络路径', category: 'read', path };
    return modeRank[input.mode] >= modeRank.full
      ? { decision: 'allow', reason: '完全权限', category: 'read', path }
      : { decision: 'ask', reason: '读取受保护目录或网络路径', category: 'read', path };
  }
  if (tool === 'public_research_search') return { decision: 'ask', category: 'other', reason: '本次公开查询将发往 Exa，服务不可用或配额不足时可能由已配置的 Brave 接收' };
  if (tool === 'video_media_dispatch') return { decision: 'ask', category: 'other', reason: '本次媒体请求须单独确认' };
  if (tool === 'plugin_call') {
    const inspect = (key: string, value: unknown): boolean => {
      if (value !== null && typeof value === 'object') return Object.entries(value).some(([k,v]) => inspect(Array.isArray(value) ? key : k,v));
      if (typeof value !== 'string' || !(/path|file|directory|output|^dir$/i.test(key) || pathApi.isAbsolute(value))) return false;
      const cwd = pathApi.join(dataRoot(), 'plugin-data', String(args.plugin ?? ''));
      return [project, cwd].some(base => {
        const target = fileTarget(base, value);
        return 'error' in target || !inWorkZone(target.physical, roots) || !inWorkZone(target.path, roots)
          || credentialPath(target.path, target.physical) || insideAny(denied.write, target.path, target.physical) || foreignWorktree(project, target.physical);
      });
    };
    if (inspect('',args.arguments)) return { decision:'deny', category:'other', reason:'插件参数涉及受保护路径' };
    return { decision:'ask',category:'other',reason:`插件 ${String(args.plugin)} / ${String(args.tool)} 请求执行，须逐次批准` };
  }
  if ((writeToolNames as readonly string[]).includes(tool)) {
    const raw = typeof args.path === 'string' ? args.path : '';
    const target = fileTarget(project, raw);
    if ('error' in target) return { decision: 'deny', reason: target.error, category: 'write', path: target.path };
    const path = target.path;
    if (credentialPath(path, target.physical)) return { decision: 'deny', reason: '禁止访问凭据目录', category: 'write', path, destructive: true };
    // Unconditional: the system drive stays read-only in every mode, whatever the protectedRoots setting says.
    const systemDrive = systemDriveWriteRefusal(path, project);
    if (systemDrive) return { decision: 'deny', reason: systemDrive.reason, category: 'write', path, destructive: true };
    if (!inWorkZone(target.physical, roots) || !inWorkZone(path, roots)) return { decision: 'deny', reason: '禁止写入受保护目录或网络路径', category: 'write', path };
    if (insideAny(denied.write, path, target.physical)) return { decision: 'deny', reason: '禁止修改执衡自身的设置、数据或程序文件', category: 'write', path };
    if ([path, target.physical].some(p => foreignWorktree(project, p))) return { decision: 'deny', reason: '工作树由执衡管理', category: 'write', path };
    if (inGitDir(path) || inGitDir(target.physical)) return { decision: 'ask', reason: '修改 .git 目录（可能被用来执行代码）', category: 'write', path };
    if (tool === 'write' && needsOverwriteApproval(project, target.physical)) return { decision: 'ask', reason: '整文件覆盖前须确认工作区改动', category: 'write', path, destructive: true };
    if (!isWindows && !inLinuxWriteZone(project, target.physical)) return { decision: 'ask', reason: '写入家目录以外的位置', category: 'write', path };
    if (input.confirmExternalWrites && !isInside(project,target.physical)) {
      return {decision:'ask',reason:'修改当前项目范围外的文件',category:'write',path};
    }
    if (modeRank[input.mode] >= modeRank.full) return { decision: 'allow', reason: '完全权限', category: 'write', path };
    if (isInside(project, target.physical)) {
      return input.mode === 'auto-edit'
        ? { decision: 'allow', reason: '项目内修改', category: 'write', path }
        : { decision: 'ask', reason: '修改项目文件', category: 'write', path };
    }
    return { decision: 'ask', reason: '修改项目以外的文件', category: 'write', path };
  }
  if (tool === 'powershell' || tool === 'bash') {
    const command = typeof args.command === 'string' ? args.command : '';
    if (isWindows && tool === 'bash' && redirectsBashToNul(command)) {
      return { decision: 'deny', reason: 'Windows 的 Git Bash 请用 /dev/null 丢弃输出，避免写入保留名 nul。', category: 'shell' };
    }
    const refusal = fixedShellRefusal(command, tool, project, denied.write);
    if (refusal) return { decision: 'deny', reason: refusal, category: 'shell', destructive: true };
    const check = destructiveCheck(command, project);
    // `all` (全部权限) bypasses ORDINARY confirmations only. Two classes stay guarded in every mode:
    //   hard red lines — A1 system-drive writes, credential directories, disk-destroying commands and recursive
    //     deletion of a root/home/project directory are already refused as `deny` by fixedShellRefusal above;
    //   irreversible-data operations — anything that destroys work or publishes it (see isIrreversibleCheck).
    // What `all` does skip is the ordinary confirmation: a launcher, a plain single-file removal, an overwrite.
    // `full` is unchanged: it keeps every prompt.
    if (check && !(modeRank[input.mode] >= modeRank.all && !isIrreversibleCheck(check))) {
      return { decision: 'ask', reason: check.reason, category: 'shell', destructive: true };
    }
    const outward = outwardActionReason(command, project, tool);
    if (outward) return { decision: 'ask', reason: outward, category: 'shell', destructive: true };
    if (modeRank[input.mode] >= modeRank.full) {
      return { decision: 'allow', reason: modeRank[input.mode] >= modeRank.all ? '全部权限' : '完全权限', category: 'shell' };
    }
    const list = [...(input.settingsAllowlist ?? []), ...(input.sessionAllowlist ?? [])];
    if (matchesAllowlist(command, list, { project, protectedRoots: roots, runtime: input.runtime, tool })) {
      return { decision: 'allow', reason: '命令在白名单中', category: 'shell', ...(runsGit(command) ? { isolateGitConfig: true } : {}) };
    }
    return { decision: 'ask', reason: '命令不在白名单中', category: 'shell' };
  }
  return { decision: 'allow', reason: '非文件或命令工具', category: 'other' };
}

/** Resolve a tool path exactly as pi's built-in tools do (~, file: URLs, MSYS drives, leading @). */
export function resolveToolPath(project: string, path: string): string {
  return pathApi.resolve(resolveToCwd(path, project));
}

/** Physical location of a path: realpath of its nearest existing ancestor plus the missing tail; null when a link cannot be resolved. */
export function physicalPath(path: string): string | null {
  let current = pathApi.resolve(path);
  const tail: string[] = [];
  for (;;) {
    let exists = false;
    try { lstatSync(current); exists = true; } catch { /* missing, try the parent */ }
    if (exists) {
      try { return pathApi.join(realpathSync.native(current), ...tail.reverse()); } catch { return null; }
    }
    const parent = pathApi.dirname(current);
    if (parent === current) return pathApi.resolve(path);
    tail.push(pathApi.basename(current));
    current = parent;
  }
}

/** True when `path` equals `root` or lies below it (case-insensitive on Windows only). */
export function isInside(root: string, path: string): boolean {
  return isInsidePath(root, path);
}

/** On Linux, writes without approval stay inside the home directory, the data root or the project. */
function inLinuxWriteZone(project: string, path: string): boolean {
  return [homedir(), dataRoot(), project].some((root) => !!root && isInsidePath(root, path));
}

function fileTarget(project: string, raw: string, resolve = resolveToCwd): { path: string; physical: string } | { error: string; path?: string } {
  const cleaned = raw.trim().replace(/^@/, '');
  if (cleaned.startsWith('~') || /file:/i.test(cleaned) || (isWindows && /^\/(mnt\/|cygdrive\/)?[a-z](\/|$)/i.test(cleaned))) {
    return { error: '路径不能以 ~ 开头、使用 file: 或 /c/ 形式的盘符' };
  }
  const path = pathApi.resolve(resolve(raw, project));
  const physical = physicalPath(path);
  if (!physical) return { error: '无法解析路径中的链接', path };
  return { path, physical };
}

function inGitDir(path: string): boolean {
  return pathApi.resolve(path).split(pathApi.sep).some((segment) => {
    const name = isWindows ? segment.toLowerCase().replace(/[. ]+$/, '') : segment;
    return name === '.git' || /^git~\d+$/.test(name);
  });
}

/** Command prefix stored by "allow always": the first word, or two for git/npm/node-style tools. */
export function commandPrefix(command: string): string {
  const segment = splitSegments(stripHarmlessRedirects(command))[0] ?? '';
  const tokens = tokenize(segment);
  if (tokens.length === 0) return '';
  const name = commandName(tokens[0]!);
  return twoWordCommands.has(name) && tokens[1] ? `${tokens[0]} ${tokens[1]}` : tokens[0]!;
}

/**
 * Every segment must start with an allowlisted prefix using a bare command name, contain no expansion syntax,
 * write no output files, use no option that runs another program and reference no path inside a protected root.
 * Relative paths resolve against the directory left by earlier cd/Set-Location/pushd/popd segments. Git commands
 * also need a repository config without code-executing entries and may only list branches. Recursive searches may
 * not cover the harness runtime. On Linux the check is case-sensitive and also refuses backslash escapes and find
 * actions that run or delete.
 */
export function matchesAllowlist(command: string, allowlist: readonly string[], options: { project?: string; protectedRoots?: readonly string[]; runtime?: string; tool?: string } = {}): boolean {
  const project = options.project ?? process.cwd();
  const roots = withProtectedFloor(options.protectedRoots);
  const deniedRead = deniedRoots(options.runtime).read;
  const stripped = stripHarmlessRedirects(command, options.tool);
  if (!stripped.trim() || /[<>`(){}@$]|%[^%\s]+%|(^|[^&])&(?!&)/.test(stripped)) return false;
  // Bash escapes and quotes can hide separators from this tokenizer, and "!" can negate or recall history.
  if (!isWindows && /[\\!\[\]]/.test(stripped)) return false;
  const fold = (text: string) => isWindows ? text.toLowerCase() : text;
  const prefixes = allowlist.map((p) => fold(tokenize(p).join(' '))).filter(Boolean);
  const segments = splitSegments(stripped);
  if (segments.length === 0) return false;
  let cwd = project;
  const stack: string[] = [];
  for (const segment of segments) {
    const tokens = tokenize(segment);
    if (tokens.length === 0) continue;
    const first = tokens[0]!;
    if (/[\\/]/.test(first) || /\.(cmd|bat|ps1|exe|com)$/i.test(first) || !/^[A-Za-z][\w.-]*$/.test(first)) return false;
    const line = fold(tokens.join(' '));
    if (!prefixes.some((p) => line === p || line.startsWith(p + ' '))) return false;
    const name = first.toLowerCase();
    const rest = tokens.slice(1);
    for (const token of rest) {
      if (outputFlag.test(token) || /^-o/i.test(token)) return false;
      if (!argumentOutsideProtected(cwd, token, roots)) return false;
    }
    if (forbiddenOption(name, rest)) return false;
    // A glob could expand to a planted file named like an action, so find arguments must be literal.
    if (first === 'find' && rest.some((t) => findActions.has(t) || /[*?]/.test(t))) return false;
    if (name === 'git') {
      if (rest.some((t) => gitGlobalFlags.has(t) || /^--(git-dir|work-tree|exec-path|config-env)=/.test(t))) return false;
      if (!repoConfigSafe(cwd) || !gitBranchListsOnly(rest)) return false;
    }
    const scopes = recursiveSearchScopes(name, rest, cwd);
    if (scopes && scopes.some((scope) => deniedRead.some((root) => isInside(scope, root)))) return false;
    const next = changeDirectory(name, rest, cwd, stack);
    if (next === null) return false;
    if (next !== undefined) cwd = next;
  }
  return true;
}

/** Wrap a shell command so the git it runs ignores global and system config, which repoConfigSafe cannot vet. */
export function withIsolatedGitConfig(tool: string, command: string): string {
  return tool === 'powershell'
    ? `$env:GIT_CONFIG_GLOBAL='NUL'; $env:GIT_CONFIG_NOSYSTEM='1'\n${command}`
    : `export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1\n${command}`;
}

function runsGit(command: string): boolean {
  return splitSegments(stripHarmlessRedirects(command)).some((segment) => (tokenize(segment)[0] ?? '').toLowerCase() === 'git');
}

function forbiddenOption(name: string, args: readonly string[]): boolean {
  const rule = forbiddenOptions[name];
  if (!rule) return false;
  return args.some((arg) => {
    if (arg.startsWith('--')) {
      const flag = arg.split('=')[0]!.toLowerCase();
      return flag.length > 2 && rule.long.some((option) => option.startsWith(flag));
    }
    return !!rule.short && /^-[A-Za-z]/.test(arg) && arg.slice(1).includes(rule.short);
  });
}

/** git branch may only list: no arguments, listing options, and patterns only together with --list. */
function gitBranchListsOnly(args: readonly string[]): boolean {
  const sub = gitSubcommand([...args]);
  if (!sub || sub.name !== 'branch') return true;
  const rest = args.slice(sub.index + 1);
  const listing = rest.includes('--list') || rest.includes('-l');
  return rest.every((arg) => arg.startsWith('-') ? gitBranchListOptions.has(arg) || /^-[arv]+$/.test(arg) : listing);
}

/** Directories a recursive content search would read, or null for commands that do not search recursively. */
function recursiveSearchScopes(name: string, args: readonly string[], cwd: string): string[] | null {
  const searcher = name === 'rg' || name === 'grep';
  let recursive = name === 'rg';
  if (name === 'grep') recursive = args.some((a) => /^-[A-Za-z]*[rR]/.test(a) || /^--(dereference-)?recursive$/.test(a) || /recurse/.test(a));
  // Recursive listings feed Get-Content or Select-String through the pipeline.
  if (isWindows && ['get-childitem', 'gci', 'dir', 'ls'].includes(name)) recursive = args.some((a) => /^-(r|rec|recu|recur|recurs|recurse|depth)\b/i.test(a));
  if (!recursive) return null;
  const positional = args.filter((a) => !a.startsWith('-'));
  const patternByFlag = searcher && args.some((a) => /^(-[ef]|--regexp|--file)/.test(a));
  const paths = searcher && !patternByFlag ? positional.slice(1) : positional;
  return (paths.length ? paths : ['.']).map((p) => { try { return resolveToolPath(cwd, p); } catch { return cwd; } });
}

/**
 * Working directory after a cd-style segment: undefined when the segment does not change directory, null when the
 * target cannot be known statically (no or several targets, -, ~, wildcards, an empty pushd stack).
 */
function changeDirectory(name: string, args: readonly string[], cwd: string, stack: string[]): string | null | undefined {
  if (name === 'popd') return args.length === 0 ? stack.pop() ?? null : null;
  if (!cdCommands.has(name)) return undefined;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const inline = /^-(path|literalpath|lp):(.+)$/i.exec(arg);
    if (inline) { targets.push(inline[2]!); continue; }
    if (/^-(path|literalpath|lp)$/i.test(arg)) { if (args[i + 1] === undefined) return null; targets.push(args[++i]!); continue; }
    if (/^-(p|l|e|passthru)$/i.test(arg)) continue;
    targets.push(arg);
  }
  if (targets.length !== 1) return null;
  const target = targets[0]!;
  if (target === '-' || target === '+' || target.startsWith('~') || /[*?$%]/.test(target)) return null;
  let next: string;
  try { next = resolveToolPath(cwd, target); } catch { return null; }
  if (name === 'pushd') stack.push(cwd);
  return next;
}

function deniedRoots(runtime?: string): { read: string[]; write: string[] } {
  const roots = agentDeniedRoots(runtime);
  const both = (list: string[]) => [...new Set(list.flatMap((root) => [root, physicalPath(root) ?? root]))];
  return { read: both(roots.read), write: both(roots.write) };
}

const credentialDirectories = new Set(['.ssh', '.aws', '.gnupg', '.kube']);

function credentialPath(...paths: string[]): boolean {
  return paths.some(path => path.split(pathApi.sep).some(part => credentialDirectories.has(isWindows ? part.toLowerCase() : part)));
}

function insideAny(roots: readonly string[], ...paths: string[]): boolean {
  return roots.some((root) => paths.some((path) => isInside(root, path)));
}

/**
 * Commands that create or replace a file at a path the caller names. Anything else (reads, listings, git queries)
 * is left to the ordinary permission ladder so an existing approval flow keeps working.
 */
const systemDriveWriters = new Set(['set-content', 'sc', 'out-file', 'add-content', 'ac', 'copy-item', 'cp', 'copy', 'move-item', 'mv', 'move',
  'new-item', 'ni', 'mkdir', 'md', 'touch', 'tee', 'install', 'expand-archive', 'tar', 'unzip', 'curl', 'wget', 'invoke-webrequest', 'iwr', 'irm',
  'invoke-restmethod', 'start-bitstransfer', 'certutil', 'bitsadmin', 'robocopy', 'xcopy', 'compact', 'fsutil', 'attrib']);

/** Flags that take a value, so the next token is not a path. */
const valueFlags = /^-(?:path|literalpath|lp|destination|to|output|out|outfile|o|of|encoding|enc|filter|f|include|i|exclude|e|name|value|type|t|force|recurse|r|confirm|ea|wa|wr|wi|ws|wt|count|c|speedlimit|maximum|minimum|user|pass|credential)$/i;

/**
 * True when the command's own arguments name a file on the system drive as a write target. Redirection targets are
 * checked separately by the caller, which knows how each shell spells them.
 */
function writesToSystemDrive(name: string, args: readonly string[], base: string): boolean {
  if (!systemDriveWriters.has(name)) return false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token.startsWith('-')) {
      const eq = token.indexOf('=');
      if (eq > 0) { if (isSystemDrivePath(token.slice(eq + 1), base)) return true; continue; }
      if (valueFlags.test(token)) { i++; const value = args[i]; if (value !== undefined && isSystemDrivePath(value, base)) return true; }
      continue;
    }
    if (/^https?:/i.test(token)) continue;
    if (isSystemDrivePath(token, base)) return true;
  }
  return false;
}

/** Mask only unambiguous single-quoted data passed to the two literal-output commands. */
function literalRedirectionText(command: string, tool: ShellTool): string {
  const powershell = tool === 'powershell';
  if (powershell) {
    if (!/^[ \t]*write-output[ \t]+/i.test(command)) return command;
  } else {
    const format = /^[ \t]*printf[ \t]+(?:'([^']*)'|([^\s'"]+))(?=[ \t]|$)/.exec(command);
    const value = format?.[1] ?? format?.[2];
    if (value === undefined || value.startsWith('-') || /%(?!s)/.test(value)) return command;
  }
  if (/[\r\n]/.test(command)) return command;

  const text = command.split('');
  let quote = '';
  let closing = '';
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    const single = char === "'" || (powershell && /[‘’]/.test(char));
    const double = char === '"' || (powershell && /[“”]/.test(char));
    if (quote === "'") {
      if (powershell && single && command[index + 1] === char) {
        text[index] = '_';
        text[++index] = '_';
      } else if (single) {
        if (char !== closing) return command;
        text[index] = "'";
        quote = '';
      } else if (char === '>') {
        text[index] = '_';
      }
    } else if (quote === '"') {
      if (double) {
        if (char !== closing || command[index + 1] === char) return command;
        text[index] = '"';
        quote = '';
      } else if (/[$`>]/.test(char) || (!powershell && char === '\\')) {
        return command;
      }
    } else if (single || double) {
      quote = single ? "'" : '"';
      closing = char === '‘' ? '’' : char === '“' ? '”' : char;
      text[index] = quote;
    } else if (/[#$`@%;|&<(){}]/.test(char) && !(char === '%' && !powershell)) {
      return command;
    } else if (!powershell && char === '\\') {
      return command;
    }
  }
  return quote ? command : text.join('');
}

/** Scan operators in the masked text and recover whole targets from their original positions. */
function redirectionTargets(command: string, tool: ShellTool): string[] {
  const pattern = /(?:^|[\s;&|(])(\d?>>?|&>>?|&1>>?|2>>?|>)\s*("[^"]*"|'[^']*'|[^\s;&|)]+)/dg;
  const legacy = () => [...command.matchAll(pattern)].map(match => match[2]!.replace(/^['"]|['"]$/g, '')).filter(Boolean);
  const text = literalRedirectionText(command, tool);
  if (text === command) return legacy();
  const matches = [...text.matchAll(pattern)];
  // Keep the original check when the restricted scanner cannot account for every outside operator.
  const operatorCount = matches.reduce((count, match) => count + match[1]!.replace(/[^>]/g, '').length, 0);
  if ((text.match(/>/g)?.length ?? 0) !== operatorCount) return legacy();
  if (!matches.length) return [];
  // Real redirection keeps the old checks as well, including for targets that need shell expansion.
  const targets = matches.map((match) => {
    const [start, end] = match.indices![2]!;
    const target = command.slice(start, end);
    if (!/^['"]/.test(match[2]!)) return /['"]/.test(match[2]!) ? '' : target;
    if (end < text.length && !/\s/.test(text[end]!)) return '';
    const value = target.slice(1, -1);
    return tool === 'powershell' && match[2]![0] === "'" ? value.replace(/(['‘’])\1/g, '$1') : value;
  }).filter(Boolean);
  return [...targets, ...legacy()];
}

/** True when any word of the command, resolved like a path from the directory it runs in, lies in a denied root. */
function foreignWorktree(project: string, target: string): boolean {
  const root = pathApi.join(dataRoot(), 'worktrees');
  if (!isInside(root, target)) return false;
  const parts = pathApi.relative(root, project).split(pathApi.sep);
  if (parts.length < 2 || !isInside(root, project)) return true;
  return !isInside(project, target);
}

function fixedShellRefusal(command: string, tool: ShellTool, project: string, denied: readonly string[]): string | null {
  // Redirection targets are not command arguments, so they are checked against the whole command text first.
  if (isWindows) {
    for (const target of redirectionTargets(command, tool)) {
      if (isSystemDrivePath(target, project)) return `禁止写入系统盘 ${SYSTEM_DRIVE_ROOT}：重定向到 ${target}`;
    }
  }
  let cwd: string | null = project;
  const stack: string[] = [];
  for (const segment of splitSegments(command.replace(/[(){}]/g, ';'))) {
    const tokens = tokenize(segment);
    while (tokens.length && wrapperTokens.has(tokens[0]!.toLowerCase())) tokens.shift();
    if (tokens.length === 0) continue;
    const base = cwd ?? project;
    const name = commandName(tokens[0]!);
    const args = tokens.slice(1);
    if (diskCommands.has(name) || /^mkfs\./.test(name)) return `禁止执行磁盘破坏操作：${name}`;
    // Unconditional: no shell command may write to the system drive, whatever the permission mode is.
    if (isWindows && writesToSystemDrive(name, args, base)) return `禁止写入系统盘 ${SYSTEM_DRIVE_ROOT}：${name} ${args.join(' ')}`.trim();
    if (removeCommands.has(name) && isRecursiveRemove(name, args)) {
      for (const target of removeTargets(name, args)) {
        if (/^(~|[\\/]\*?|[a-z]:[\\/]\*?)$/i.test(target)) return '禁止递归删除根目录或主目录';
        let dir: string;
        try { dir = resolveToolPath(base, target.replace(/[\\/]\*$/, '') || pathApi.sep); } catch { return '不能解析递归删除目标'; }
        if ([dir, physicalPath(dir) ?? dir].some(p => samePath(p, homedir()) || isInside(p, project) || samePath(p, pathApi.parse(p).root))) return '禁止递归删除根目录、主目录或项目目录';
      }
    }
    for (const token of tokens) {
      for (const piece of token.split(/[<>|]/)) {
        const values = [piece];
        const eq = piece.indexOf('=');
        if (eq >= 0) values.push(piece.slice(eq + 1));
        const colon = piece.indexOf(':', isWindows && /^[a-z]:/i.test(piece) ? 2 : 0);
        if (colon >= 0) values.push(piece.slice(colon + 1));
        for (const value of values) {
          const word = value.replace(/^['"]|['"]$/g, '');
          if (!word || word.startsWith('-')) continue;
          let resolved: string;
          try { resolved = resolveToolPath(base, word); } catch { continue; }
          const physical = physicalPath(resolved) ?? resolved;
          if (credentialPath(resolved, physical)) return '禁止访问凭据目录';
          if ([resolved, physical].some(p => foreignWorktree(project, p)) || insideAny(denied, resolved, physical)) return '命令涉及执衡保护的路径';
        }
      }
    }
    const next = changeDirectory(name, args, base, stack);
    if (next !== undefined) cwd = next;
  }
  return null;
}

function argumentOutsideProtected(project: string, token: string, roots: readonly string[]): boolean {
  const values = [token];
  const eq = token.indexOf('=');
  if (eq >= 0) values.push(token.slice(eq + 1));
  const colon = token.indexOf(':', isWindows && /^[a-z]:/i.test(token) ? 2 : 0);
  if (colon >= 0) values.push(token.slice(colon + 1));
  for (const value of values) {
    if (!value || value.startsWith('-')) continue;
    if (value.startsWith('~') || /file:/i.test(value)) return false;
    let physical: string | null;
    try { physical = physicalPath(resolveToolPath(project, value)); } catch { return false; }
    if (!physical || !inWorkZone(physical, roots)) return false;
  }
  return true;
}

/** False when one of git's config files in `dir` can run a program. */
function gitConfigSafe(dir: string): boolean {
  for (const name of ['config', 'config.worktree']) {
    let text = '';
    try { text = readFileSync(pathApi.join(dir, name), 'utf8'); } catch { continue; }
    if (dangerousGitSection.test(text) || dangerousGitKey.test(text)) return false;
  }
  return true;
}

/** The one-line pointer git writes in a `.git` file (`gitdir: <path>`); null when it is missing, redirected, oversized or not exactly that line. */
function gitDirPointer(file: string): string | null {
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(file); } catch { return null; }
  if (!stat.isFile() || stat.size > 4096) return null;
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const pointer = /^gitdir:[ \t]*([^\r\n]+?)[ \t]*\r?\n?$/.exec(text);
  return pointer ? pointer[1]! : null;
}

/** The bare relative path git writes in a worktree's `commondir` file; null when it is missing, redirected, oversized or not exactly that line. */
function commonDirPointer(file: string): string | null {
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(file); } catch { return null; }
  if (!stat.isFile() || stat.size > 4096) return null;
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const pointer = /^([^\r\n]+?)[ \t]*\r?\n?$/.exec(text);
  return pointer ? pointer[1]! : null;
}

/**
 * Directories git reads config from when `.git` is a file, or null when the layout is not a linked worktree.
 * A bare gitdir pointer (no `commondir`) stays refused: only git's own worktree layout is vettable.
 */
function linkedWorktreeConfigDirs(dir: string): string[] | null {
  const pointer = gitDirPointer(pathApi.join(dir, '.git'));
  if (!pointer) return null;
  const gitDir = pathApi.resolve(dir, pointer);
  const common = commonDirPointer(pathApi.join(gitDir, 'commondir'));
  if (!common) return null;
  const commonDir = pathApi.resolve(gitDir, common);
  for (const candidate of [gitDir, commonDir]) {
    try { if (!statSync(candidate).isDirectory()) return null; } catch { return null; }
  }
  return [gitDir, commonDir];
}

/** False when the repository that git would use from `project` has config able to run commands, or is an unvetted gitdir indirection. */
export function repoConfigSafe(project: string): boolean {
  let dir = physicalPath(project) ?? pathApi.resolve(project);
  for (;;) {
    const gitPath = pathApi.join(dir, '.git');
    let stat: ReturnType<typeof lstatSync> | null = null;
    try { stat = lstatSync(gitPath); } catch { /* keep walking up */ }
    if (stat) {
      if (stat.isDirectory()) return gitConfigSafe(gitPath);
      // A linked worktree keeps its own .git file; both directories git reads config from must be vetted.
      const dirs = linkedWorktreeConfigDirs(dir);
      return !!dirs && dirs.every(gitConfigSafe);
    }
    const parent = pathApi.dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
}

export type DestructiveCheck = {
  reason: string;
  kind: 'remove' | 'git-worktree' | 'git-clean' | 'git-other' | 'pipe' | 'overwrite' | 'other';
  /** Absolute paths the command would delete or overwrite, when they can be known statically. */
  targets: string[];
  /** Directory git would run in, for git kinds. */
  cwd?: string;
};

const pipeDelete = /\|\s*(?:xargs\b[^|;]*\b(?:rm|del)\b|(?:remove-item|ri|rm|del|erase|rd|rmdir)\b|(?:foreach-object|foreach|%)\s*\{[^}]*\b(?:remove-item|ri|rm|del|erase|rd|rmdir)\b)/i;
const findDelete = /\bfind\b[^|;]*\s-(?:delete\b|exec(?:dir)?\s+(?:rm|del)\b)/i;
const overwriteCmdlets = new Set(['set-content', 'sc', 'out-file']);

/**
 * Whether a destructive check destroys work irreversibly or can execute arbitrary code, so that even
 * `all` (全部权限) must still ask.
 *
 * Phase A (#8): `all` skips the ORDINARY confirmation — launching an interpreter, deleting one named file,
 * overwriting a file — but never the operations whose damage cannot be undone by re-running a command:
 * a batch/pipe delete, a git history rewrite or worktree discard, a git branch force-delete, and the
 * dangerous-API family (encoded commands, .NET filesystem calls, registry/scheduled-task/ACL changes).
 * `fixedShellRefusal` has already turned the four hard red lines into `deny` before this is consulted.
 */
function isIrreversibleCheck(check: DestructiveCheck): boolean {
  if (check.kind === 'pipe' || check.kind === 'git-worktree' || check.kind === 'git-clean' || check.kind === 'git-other') return true;
  if (check.kind === 'other') {
    // A launcher is an ordinary confirmation (`all` skips it); every other `other` kind is a dangerous API.
    return !/^调用解释器或启动进程：/.test(check.reason);
  }
  return false;
}

/** Describe why a shell command looks destructive or can run arbitrary code; such commands need approval in every mode. */
export function destructiveReason(command: string, project: string): string | null {
  return destructiveCheck(command, project)?.reason ?? null;
}

/** destructiveReason with the kind of damage and its targets, for the approval card's impact estimate. */
export function destructiveCheck(command: string, project: string): DestructiveCheck | null {
  for (const [pattern, label] of dangerousApis) if (pattern.test(command)) return { reason: `危险操作：${label}`, kind: 'other', targets: [] };
  if (pipeDelete.test(command) || findDelete.test(command)) return { reason: '管道或 find 批量删除文件', kind: 'pipe', targets: [] };
  const flattened = stripHarmlessRedirects(command).replace(/[(){}]/g, ';');
  // Relative removal targets resolve from the directory earlier cd segments moved to; null once it is unknown.
  let cwd: string | null = project;
  const stack: string[] = [];
  for (const segment of splitSegments(flattened)) {
    const tokens = tokenize(segment);
    while (tokens.length && wrapperTokens.has(tokens[0]!.toLowerCase())) tokens.shift();
    if (tokens.length === 0) continue;
    const name = commandName(tokens[0]!);
    const rest = tokens.slice(1);
    const next: string | null | undefined = cwd === null ? undefined : changeDirectory(name, rest, cwd, stack);
    if (next !== undefined) { cwd = next; continue; }
    if (diskCommands.has(name)) return { reason: `破坏性命令：${name}`, kind: 'other', targets: [] };
    if (launcherCommands.has(name)) return { reason: `调用解释器或启动进程：${name}`, kind: 'other', targets: [] };
    if (removeCommands.has(name) && isRecursiveRemove(name, rest)) {
      const targets = removeTargets(name, rest);
      if (targets.length === 0) return { reason: '递归删除的目标不明确', kind: 'remove', targets: [] };
      const resolvedTargets: string[] = [];
      for (const target of targets) {
        if (/[$`%]/.test(target)) return { reason: `递归删除的目标包含变量：${target}`, kind: 'remove', targets: [] };
        if (/^(~|\/|\\|\/\*|\\\*|\*|[a-z]:[\\/]?\*?)$/i.test(target)) return { reason: `递归删除盘根或主目录：${target}`, kind: 'remove', targets: [] };
        if (cwd === null && !pathApi.isAbsolute(target)) return { reason: `递归删除的目标所在目录不明确：${target}`, kind: 'remove', targets: [] };
        const resolved = pathApi.resolve(cwd ?? project, target.replace(/[*?]+$/, '') || '.');
        if (!isInside(project, resolved) || samePath(resolved, project)) {
          return { reason: `递归删除项目以外或项目根目录：${target}`, kind: 'remove', targets: [resolved] };
        }
        resolvedTargets.push(resolved);
      }
      return { reason: `递归删除：${targets.join(' ')}`, kind: 'remove', targets: resolvedTargets };
    }
    if (removeCommands.has(name)) return { reason: '删除文件或目录', kind: 'remove', targets: [] };
    if (name === 'git') {
      const sub = gitSubcommand(rest);
      if (!sub) continue;
      const raw = rest.slice(sub.index + 1);
      const after = raw.map((t) => t.toLowerCase());
      const where = cwd ?? project;
      if (sub.name === 'push' && after.some((t) => t === '--force' || t === '-f' || t.startsWith('--force-with-lease') || t === '--mirror' || /^\+/.test(t) || /^-[a-z]*f/.test(t))) return { reason: 'git push --force', kind: 'git-other', targets: [] };
      if (['merge', 'worktree'].includes(sub.name)) return { reason: `git ${sub.name} 需要确认`, kind: 'git-other', targets: [] };
      if (sub.name === 'reset' && after.includes('--hard')) return { reason: 'git reset --hard 会丢弃未提交的改动', kind: 'git-worktree', targets: [], cwd: where };
      if (sub.name === 'clean' && after.some((t) => /^-[a-z]*f/.test(t) || t === '--force')) return { reason: 'git clean -f 会删除未跟踪的文件', kind: 'git-clean', targets: [], cwd: where };
      const dashDash = after.indexOf('--');
      if (sub.name === 'checkout' && ((dashDash >= 0 && dashDash < after.length - 1) || after.includes('.') || after.some((t) => t === '-f' || t === '--force'))) {
        return { reason: 'git checkout 会丢弃未提交的改动', kind: 'git-worktree', targets: [], cwd: where };
      }
      if (sub.name === 'restore') {
        const staged = raw.some((t) => t === '--staged' || /^-[a-zA-Z]*S/.test(t));
        const worktree = raw.some((t) => t === '--worktree' || /^-[a-zA-Z]*W/.test(t));
        if (!staged || worktree) return { reason: 'git restore 会丢弃工作区的改动', kind: 'git-worktree', targets: [], cwd: where };
      }
      if (sub.name === 'stash' && (after[0] === 'drop' || after[0] === 'clear')) return { reason: `git stash ${after[0]} 会丢弃暂存的改动`, kind: 'git-other', targets: [] };
      if (sub.name === 'branch') {
        const forceDelete = raw.some((t) => /^-[a-zA-Z]*D/.test(t))
          || (raw.some((t) => t === '--delete' || /^-[a-zA-Z]*d/.test(t)) && raw.some((t) => t === '--force' || /^-[a-zA-Z]*f/.test(t)));
        if (forceDelete) return { reason: 'git branch -D 强制删除分支', kind: 'git-other', targets: [] };
      }
    }
    const overwritten = overwriteTarget(name, rest, segment, cwd ?? project, project);
    if (overwritten) return { reason: `覆盖已有文件：${overwritten}`, kind: 'overwrite', targets: [overwritten] };
  }
  return null;
}

/** An existing tracked file (outside temp directories) that this segment truncates with > or Set-Content/Out-File. */
/** Approval snapshots include missing destinations, not just tracked files.
 * This parser only narrows authority. It never grants permission to run a shell. */
export function approvalTargets(command:string,project:string){
  const paths=new Set<string>();
  let dynamic=false;
  let cwd:string|null=project;
  const stack:string[]=[];
  const add=(value?:string)=>{
    if(value && /^(?:nul|\$null|\/dev\/null)$/iu.test(value))return;
    if(!value || /[$*?%~\x60()[\]{},]/u.test(value) || !cwd || paths.size>=32){dynamic=true;return;}
    try{paths.add(resolveToolPath(cwd,value));}catch{dynamic=true;}
  };
  for(const part of splitShellSegments(command)){
    const [raw,...args]=tokenizeShellSegment(part);
    if(!raw)continue;
    const name=commandName(raw);
    const next:string|null|undefined=cwd===null?undefined:changeDirectory(name,args,cwd,stack);
    if(next!==undefined)cwd=next;
    for(const m of part.matchAll(/(?:^|[^>])>>?(?![>&])\s*("[^"]+"|'[^']+'|[^\s;|&<>]+)/gu)){
      add(m[1].replace(/^['"]|['"]$/g,''));
    }
    if(!overwriteCmdlets.has(name) && !removeCommands.has(name) && !['add-content','ac','clear-content','new-item'].includes(name))continue;
    const named=args.findIndex(arg=>/^-(?:path|filepath|literalpath|lp|pspath)(?::|$)/iu.test(arg));
    if(named>=0){
      const flag=args[named]!;
      add(flag.includes(':')?flag.slice(flag.indexOf(':')+1):args[named+1]);
      continue;
    }
    for(let i=0;i<args.length;i++){
      const arg=args[i]!;
      if(/^-(?:value|encoding|inputobject|width|delimiter|stream|itemtype)$/iu.test(arg)){i++;continue;}
      if(arg.startsWith('-'))continue;
      add(arg);
      if(!removeCommands.has(name))break;
    }
  }
  return {paths:[...paths],dynamic};
}

function overwriteTarget(name: string, args: string[], segment: string, cwd: string, project: string): string | null {
  const candidates: string[] = [];
  for (const match of segment.matchAll(/(?:^|[^>&\d=-])\d?>(?![>&])\s*("[^"]+"|'[^']+'|[^\s;|&<>]+)/g)) candidates.push(match[1]!.replace(/^['"]|['"]$/g, ''));
  if (overwriteCmdlets.has(name) && !args.some((a) => /^-(append|ap)/i.test(a))) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const inline = /^-(path|filepath|literalpath|lp|pspath):(.+)$/i.exec(arg);
      if (inline) { candidates.push(inline[2]!); break; }
      if (/^-(path|filepath|literalpath|lp|pspath)$/i.test(arg)) { if (args[i + 1]) candidates.push(args[i + 1]!); break; }
      if (/^-(value|encoding|inputobject|width|delimiter|stream)$/i.test(arg)) { i++; continue; }
      if (arg.startsWith('-')) continue;
      candidates.push(arg);
      break;
    }
  }
  for (const candidate of candidates) {
    if (!candidate || /[$`*?]/.test(candidate) || /^(nul|\$null|\/dev\/null)$/i.test(candidate)) continue;
    let resolved: string;
    try { resolved = resolveToolPath(cwd, candidate); } catch { continue; }
    if (isTrackedFile(resolved, project) || needsOverwriteApproval(project, resolved)) return resolved;
  }
  return null;
}

/** Ask before replacing an existing uncommitted file in the selected repository. */
function needsOverwriteApproval(project: string, path: string): boolean {
  if (!isInside(project, path)) return false;
  try {
    if (!statSync(path).isFile()) return false;
    lstatSync(pathApi.join(project, '.git'));
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  const git = findGit();
  if (!git || !selectedWorkTree(project, pathApi.dirname(path))) return true;
  try {
    const status = execFileSync(git, [...gitDirectoryArgs(project), '-c', 'core.fsmonitor=false', '--literal-pathspecs', 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=all', '--', pathApi.relative(project, path)], {
      cwd: project, timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv(process.env, { GIT_CONFIG_GLOBAL: isWindows ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }),
    });
    return status.length > 0;
  } catch { return true; }
}

function tempRoots(): string[] {
  return [tmpdir(), process.env.TEMP, process.env.TMP, isWindows ? null : '/tmp'].filter((p): p is string => !!p && pathApi.isAbsolute(p));
}

/** Existing file outside temp directories; inside a git work tree it must also be tracked. */
function isTrackedFile(path: string, project: string): boolean {
  try { if (!statSync(path).isFile()) return false; } catch { return false; }
  if (tempRoots().some((root) => isInside(root, path))) return false;
  const dir = pathApi.dirname(path);
  const git = findGit();
  if (!git || !selectedWorkTree(project, dir)) return true;
  try {
    const out = execFileSync(git, [...gitDirectoryArgs(project), '-c', 'core.fsmonitor=false', '--literal-pathspecs', 'ls-files', '-z', '--', pathApi.basename(path)], {
      cwd: dir, timeout: 5000, windowsHide: true, env: childEnv(process.env, { GIT_CEILING_DIRECTORIES: pathApi.dirname(project), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }),
    });
    return out.length > 0;
  } catch {
    return true;
  }
}

/** Only the explicitly selected project may supply repository configuration. */
function selectedWorkTree(project: string, dir: string): boolean {
  try {
    const root = realpathSync.native(project);
    let current = realpathSync.native(dir);
    if (!isInsidePath(root, current)) return false;
    while (!samePath(root, current)) {
      try { lstatSync(pathApi.join(current, '.git')); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
      current = pathApi.dirname(current);
    }
    return lstatSync(pathApi.join(root, '.git')).isDirectory() && repoConfigSafe(root);
  } catch { return false; }
}

export type DestructiveImpact = { files: number | null; capped: boolean; targets: string[] };

/** Cheap estimate of how many files a destructive command touches: a bounded target walk or an index-to-worktree comparison. */
export function destructiveImpact(command: string, project: string, cap = 10_000): DestructiveImpact | null {
  const check = destructiveCheck(command, project);
  if (!check) return null;
  const unknown = { files: null, capped: false, targets: check.targets };
  if (/[;&|(){}\r\n]/.test(command)) return unknown;
  if (check.kind === 'remove' && check.targets.length) {
    if (/[*?\[\]$%~]/.test(command) || check.targets.some(target => !isInside(project, target))) return unknown;
    const flags = tokenize(command).slice(1).filter(arg => arg.startsWith('-') || /^\/[a-z]$/i.test(arg));
    if (!flags.every(arg => /^(?:-[rf]+|--recursive|--force|-recurse|-force|-path|-literalpath|-lp|\/[sq])$/i.test(arg))) return unknown;
    let files = 0;
    const visited: string[] = [];
    for (const target of check.targets) {
      if (visited.some(other => isInside(other, target) || isInside(target, other))) return unknown;
      visited.push(target);
      const count = countFiles(target, cap + 1 - files);
      if (count === null) return unknown;
      files += count;
      if (files > cap) return { files: cap, capped: true, targets: check.targets };
    }
    return { files, capped: false, targets: check.targets };
  }
  if (check.kind === 'overwrite') return { files: check.targets.length, capped: false, targets: check.targets };
  if (check.kind === 'git-worktree' && check.cwd && /^git\s+(?:checkout|restore)\s+(?:--\s+)?\.\s*$/.test(command.trim())) {
    const git = findGit();
    if (!git || !selectedWorkTree(project, check.cwd)) return { files: null, capped: false, targets: [] };
    try {
      const out = execFileSync(git, ['-c', 'core.fsmonitor=false', ...gitDirectoryArgs(project), 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', '--', '.'], {
        cwd: check.cwd, encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
        env: childEnv(process.env, { GIT_CEILING_DIRECTORIES: pathApi.dirname(project), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }),
      });
      const files = out.split('\0').length - 1;
      return { files: Math.min(files, cap), capped: files > cap, targets: [check.cwd] };
    } catch {
      return { files: null, capped: false, targets: [] };
    }
  }
  return { files: null, capped: false, targets: check.targets };
}

/** Files below `root` (1 for a file, 0 when missing), stopping at `cap`; links are counted, never followed. */
function countFiles(root: string, cap: number): number | null {
  let stat;
  try { stat = lstatSync(root); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : null;
  }
  if (!stat.isDirectory()) return 1;
  let count = 0;
  const stack = [root];
  while (stack.length && count < cap) {
    const dir = stack.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(pathApi.join(dir, entry.name));
      else if (++count >= cap) break;
    }
  }
  return count;
}
/** The child's mode never exceeds the parent's. */
export function clampPermission(requested: PermissionMode, parent: PermissionMode): PermissionMode {
  return modeRank[requested] <= modeRank[parent] ? requested : parent;
}

function isRecursiveRemove(name: string, args: string[]): boolean {
  const lower = args.map((a) => a.toLowerCase());
  if (name === 'rm') return lower.some((a) => a === '--recursive' || /^-[a-z]*r/i.test(a)) || lower.some((a) => /^-rec/.test(a));
  if (name === 'rd' || name === 'rmdir' || name === 'del' || name === 'erase') return lower.some((a) => a === '/s' || /^-r/.test(a));
  return lower.some((a) => /^-r(e(c(u(r(s(e)?)?)?)?)?)?(:\$?\w+)?$/.test(a));
}

function removeTargets(name: string, args: string[]): string[] {
  const targets: string[] = [];
  const valueFlags = new Set(['-path', '-literalpath', '-filter', '-include', '-exclude', '-lp']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const lower = arg.toLowerCase();
    if (name === 'remove-item' || name === 'ri') {
      const inline = /^-(path|literalpath|lp):(.+)$/i.exec(arg);
      if (inline) { targets.push(...inline[2]!.split(',')); continue; }
      if (lower === '-path' || lower === '-literalpath' || lower === '-lp') { if (args[i + 1]) targets.push(...args[i + 1]!.split(',')); i++; continue; }
      if (valueFlags.has(lower)) { i++; continue; }
      if (arg.startsWith('-')) continue;
      targets.push(...arg.split(','));
      continue;
    }
    if (arg.startsWith('-') || /^\/[a-z]$/i.test(arg)) continue;
    targets.push(arg);
  }
  return targets.map((t) => t.trim()).filter(Boolean);
}

function gitSubcommand(args: string[]): { name: string; index: number } | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree') { i++; continue; }
    if (arg.startsWith('-')) continue;
    return { name: arg.toLowerCase(), index: i };
  }
  return null;
}

/** Strip only these exact redirections, each followed by whitespace or the end. */
function stripHarmlessRedirects(command: string, tool?: string): string {
  // In bash "> nul" and ">$null" create or truncate files, so only /dev/null and 2>&1 are harmless there.
  if (!isWindows || tool === 'bash') return command.replace(/(^|\s)(2>&1|[12]?>\s?\/dev\/null)(?=\s|$)/g, '$1');
  return command.replace(/(^|\s)(2>&1|[12]?>\s?\$null|[12]?>\s?nul|\|\s?Out-Null)(?=\s|$)/gi, '$1');
}

/** Match literal output targets in ordinary Bash commands, skipping quoted text and escapes. */
function redirectsBashToNul(command: string): boolean {
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === '\\' && quote !== "'") { i++; continue; }
    if (quote) { if (c === quote) quote = ''; continue; }
    if (["'", '"'].includes(c)) { quote = c; continue; }
    if (c === '>' && /^[>|]?[ \t]*(?:nul|'nul'|"nul")(?=$|[\s;&|<>])/i.test(command.slice(i + 1))) return true;
  }
  return false;
}

/**
 * Split a command into segments on shell separators that are NOT inside a quoted span.
 *
 * Phase A (#8): the previous implementation was `command.split(/&&|\|\||[;|&\r\n]/)`, which is blind to
 * quotes. That made a harmless `python -c "x=1; start notepad"` split into `python -c "x=1` and
 * `start notepad"`, so the second segment's first token hit `launcherCommands` and the command was
 * reported as launching a process. Separators inside a quoted span are argument text, not command
 * syntax, so they must not split.
 *
 * A backslash is deliberately NOT an escape character here. Windows paths are full of them
 * (`C:\x`, `\\server\share`, `%USERPROFILE%\x`) and treating them as escapes silently rewrites the
 * path, which previously turned a refused `deny` into an `ask` or even an `allow`. Not honouring
 * escapes is also the conservative direction: an escaped quote closes the span early, so more of the
 * command is parsed as separate segments and more of it is subject to the checks.
 *
 * Exported so the tokenizer can be asserted directly (tests/chat/permissions-phase-a.test.ts A1-17).
 */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      current += c;
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; current += c; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { segments.push(current); current = ''; i++; continue; }
    if (/[;|&\r\n]/.test(c)) { segments.push(current); current = ''; continue; }
    current += c;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter(Boolean);
}

/**
 * Split one segment into tokens, keeping a quoted span as a single token whose inner spaces survive
 * and whose surrounding quote characters are removed.
 *
 * Phase A (#8): the previous implementation used `/"([^"]*)"|'([^']*)'|(\S+)/g`, which shredded an
 * unquoted token containing a quote and lost the distinction between `a b` (one quoted argument) and
 * two bare arguments. Allowlist matching and destructive detection both read these tokens, so a quoted
 * path with spaces has to survive as one token.
 *
 * A backslash stays literal for the same reason as in splitShellSegments. Exported for the same
 * direct-assertion reason.
 */
export function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote = '';
  let started = false;
  const push = () => { if (started && current.length > 0) tokens.push(current); current = ''; started = false; };
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (quote) {
      if (c === quote) { quote = ''; continue; }
      current += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; started = true; continue; }
    if (/\s/.test(c)) { push(); continue; }
    current += c;
    started = true;
  }
  push();
  return tokens;
}

function splitSegments(command: string): string[] {
  return splitShellSegments(command);
}

function tokenize(segment: string): string[] {
  return tokenizeShellSegment(segment);
}

/** Lenient name used for destructive detection; allowlist matching requires a bare name instead. */
function commandName(token: string): string {
  const base = token.replace(/^[&.]$/, '').split(/[\\/]/).pop() ?? token;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/, '');
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
