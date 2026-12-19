/** Working discipline the engine enforces instead of trusting the model: verification evidence at turn end, approval for outward or irreversible commands, and repeated-failure signatures for the learning review. */
import { tmpdir } from "node:os";
import pathApi from "node:path";
import { dialectOfTool, lexShell, splitShellSegmentsConservative, tokenizeShellSegmentConservative, type ShellDialect } from "./shell-lex.ts";
import { VERIFY_GATE_NOTICE_ID } from "./verify-gate.ts";
import type { ChatExtension, Turn, TurnBlock } from "./types.ts";

export const VERIFICATION_NOTICE_ID = "notice:verification";
/** Tool calls after which a turn counts as long enough to restate the goal before the final answer. */
export const LONG_TURN_TOOL_CALLS = 20;

const SHELL_TOOLS = new Set(["powershell", "bash"]);
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/iu;
const RUNNABLE_FILE = /\.(py|js|mjs|cjs|ts|mts|tsx|ps1|sh|bat|cmd|rb|go|php|lua|pl)$/iu;
// Exit code 0 can still hide a failing run when output is piped or chained, so obvious failure summaries count as failures.
const FAILURE_TEXT = /(^|\n)\s*#?\s*fail(ed|ures?)?\s*[:=]?\s*[1-9]|\b[1-9]\d*\s+(failed|failing|failures?)\b|\berror\s+TS\d+|Traceback \(most recent call last\)/iu;
const NO_TESTS = /(?:^|\n)\s*(?:(?:#|ℹ)\s*(?:tests|pass)\s+0[ \t]*\r?$|no tests (?:found|ran|collected)\b|skipping running files\.)/imu;
const FAILURE_LINE = /(^|\n)(FAILED|FAIL)\s+\S/u;

type Check = { label: string; passed: boolean };

export type VerificationEvidence = {
  /** Non-reverted files changed by edit/write tools or subagents in this turn. */
  changedFiles: string[];
  /** True when every changed file is prose (Markdown, text), which needs no run to verify. */
  docsOnly: boolean;
  /** The last verification seen after the last change, or null. */
  check: Check | null;
};

function commandOf(block: Extract<TurnBlock, { kind: "tool" }>): string {
  const args = (block.args ?? {}) as Record<string, unknown>;
  return typeof args.command === "string" ? args.command : "";
}

/** True when a shell command runs tests, a build, a type check or a linter, or executes one of the changed files. */
export function isCheckCommand(command: string, changedFiles: readonly string[] = [], project?: string): boolean {
  const line = command.trim();
  // Only a single literal invocation ties the reported exit status to the check.
  if (/[;&|<>`$(){}#!\r\n]/u.test(line) || !/^[^\s"']+(?:\s+(?:[^\s"']+|"[^"\n]*"|'[^'\n]*'))*$/u.test(line)) return false;
  const [exe, ...args] = tokens(line);
  const name = bare(exe!);
  if (args.some(arg => /^(--help|--version|-h|-V|--list[\w-]*|--collect-only|--co|--showConfig|--show-config|--fixtures(?:-per-test)?|--markers|--print-config|--show-settings|--describe-config|--dry-run|--if-present|--passWithNoTests)$/iu.test(arg))) return false;
  const [first = '', second = ''] = args;
  const runner = /^(pytest|vitest|jest|mocha|tsc|eslint|ruff|mypy|pyright|flake8|pylint|phpunit|rspec|ctest)$/u;
  if (['list', 'help', 'version', 'init', 'config', 'rule', 'linter', 'completion', 'server'].includes(first)) return false;
  if (name === 'ruff') return first === 'check';
  if (runner.test(name)) return true;
  if (/^(npm|pnpm|yarn|bun)$/u.test(name)) return /^(test|build|lint|check|typecheck|type-check|tsc|verify)(:[\w-]+)*$/u.test(first === 'run' ? second : first);
  if (/^(npx|bunx)$/u.test(name)) return (runner.test(first) || first === 'playwright') && isCheckCommand(args.join(' '));
  if (name === 'playwright') return first === 'test';
  if (/^(cargo|go|dotnet|mvnw?|gradlew?|make|deno|swift|zig)$/u.test(name)) return /^(test|check|build|vet|clippy|verify|lint)$/u.test(first);
  if (/^python(?:3(?:\.\d+)?)?$/u.test(name) && first === '-m') return /^(pytest|unittest|py_compile|compileall|mypy)$/u.test(second);
  if (name === 'node' && args.find(arg => !arg.startsWith('--disable-warning=')) === '--test') return true;
  const script = /^(python(?:3(?:\.\d+)?)?|node|tsx|bash|sh|ruby|php|perl|lua)$/u.test(name) ? first
    : /^(pwsh|powershell)$/u.test(name) && first.toLowerCase() === '-file' ? second : exe!;
  if (!RUNNABLE_FILE.test(script) || script.startsWith('-')) return false;
  return changedFiles.some(file => project || pathApi.isAbsolute(script)
    ? pathApi.relative(pathApi.resolve(project ?? '.', script), file) === ''
    : !script.includes('..') && file.replace(/\\/gu, '/').endsWith('/' + script.replace(/\\/gu, '/').replace(/^\.\//u, '')));
}

/** What the turn changed and whether a check ran after the last change; a verify subagent PASS counts as a check. */
export function verificationEvidence(blocks: readonly TurnBlock[], project?: string): VerificationEvidence {
  const files = new Set<string>();
  let lastChange = -1;
  blocks.forEach((block, index) => {
    if (block.kind !== "change" || block.change.reverted) return;
    files.add(block.change.path);
    lastChange = index;
  });
  const changedFiles = [...files];
  let check: Check | null = null;
  for (const [index, block] of blocks.entries()) {
    if (index <= lastChange) continue;
    if (block.kind === "subagent" && block.status === "completed" && block.agentType.toLowerCase() === "verify" && block.verdict) {
      check = { label: "verify 子代理", passed: block.verdict === "PASS" };
    } else if (block.kind === "tool" && SHELL_TOOLS.has(block.name) && (block.status === "done" || block.status === "error")) {
      const command = commandOf(block);
      if (!isCheckCommand(command, changedFiles, project)) continue;
      check = { label: command.replace(/\s+/gu, " ").trim().slice(0, 80), passed: block.status === "done" && !FAILURE_TEXT.test(block.result) && !FAILURE_LINE.test(block.result) && !NO_TESTS.test(block.result) };
    }
  }
  return { changedFiles, docsOnly: changedFiles.length > 0 && changedFiles.every((file) => DOC_FILE.test(file)), check };
}

function compacted(blocks: readonly TurnBlock[]): boolean {
  return blocks.some((block) => block.kind === "notice" && block.id.startsWith("notice:compaction:") && block.text === "上下文已压缩");
}

function goalRecap(turn: Turn): string {
  const request = turn.userText.replace(/\s+/gu, " ").trim();
  const clipped = request.length > 400 ? `${request.slice(0, 400)}…` : request;
  return `本轮${compacted(turn.blocks) ? "经过了上下文压缩" : "调用了很多工具"}。最终答复前，先用一两句话复述用户要的结果和能判定通过的完成条件，再逐条对照核实。用户的原始请求：「${clipped}」`;
}

function verificationInstruction(evidence: VerificationEvidence, turn: Turn, long: boolean): string {
  const files = evidence.changedFiles.slice(0, 8).map((path) => `- ${path}`).join("\n");
  const lines = [
    evidence.check
      ? `【系统检查：最后的检查没有通过】本轮改了 ${evidence.changedFiles.length} 个文件，最后一次改动后的检查失败了：${evidence.check.label}`
      : `【系统检查：未看到验证】本轮改了 ${evidence.changedFiles.length} 个文件，最后一次改动之后没有运行过通过的检查（测试、构建、类型检查，或直接运行改动的程序）：`,
    files,
    "",
    "- 现在运行与这次改动直接相关的最小检查，并读它的输出；失败就修，再跑一遍。",
    "- 用户明确说过不要运行检查，或确实无法运行时，不要声称已完成：在最终答复里写明“未验证”和原因。",
    "- 最终答复分开写“已验证”（命令和结果）和“未验证”（原因），总结论用已验证、未验证或无法确定之一。",
  ];
  if (long) lines.push(`- ${goalRecap(turn)}`);
  lines.push("这条提示每轮只出现一次。");
  return lines.join("\n");
}

/** Notice text for the turn card; the engine states the verification result itself instead of trusting the final message. */
export function verificationNotice(evidence: VerificationEvidence): string {
  const count = `本轮改了 ${evidence.changedFiles.length} 个文件`;
  if (evidence.check?.passed) return `已验证：${count}，最后一次改动后的检查通过（${evidence.check.label}）`;
  if (evidence.check) return `未验证：${count}，最后一次改动后的检查没有通过（${evidence.check.label}）`;
  return `未验证：${count}，最后一次改动后没有看到通过的检查`;
}

function gateHandles(turn: Turn): boolean {
  return turn.blocks.some((block) => block.kind === "notice" && block.id === VERIFY_GATE_NOTICE_ID);
}

/**
 * Turn-end discipline. Register after the subagent extension: when its verify gate already put a notice on the turn,
 * the gate owns verification and this extension stays silent.
 */
export function disciplineExtension(options: { longTurnToolCalls?: number } = {}): ChatExtension {
  const longAt = options.longTurnToolCalls ?? LONG_TURN_TOOL_CALLS;
  return {
    name: "discipline",
    beforeTurnEnd(ctx, turn, round) {
      if (ctx.access() !== "edit") return null;
      const long = compacted(turn.blocks) || turn.blocks.filter((block) => block.kind === "tool").length >= longAt;
      const evidence = verificationEvidence(turn.blocks, ctx.conversation?.project);
      const needsCheck = evidence.changedFiles.length > 0 && !evidence.docsOnly && !gateHandles(turn);
      if (needsCheck && (round === 1 || evidence.check?.passed)) {
        ctx.upsertBlock({ kind: "notice", id: VERIFICATION_NOTICE_ID, text: verificationNotice(evidence) });
      }
      if (round === 1) return null;
      if (needsCheck && !evidence.check?.passed) return verificationInstruction(evidence, turn, long);
      if (compacted(turn.blocks) && !gateHandles(turn)) return `【系统检查：目标复述】${goalRecap(turn)}\n这条提示每轮只出现一次。`;
      return null;
    },
  };
}

// ---------- outward and irreversible commands ----------

const WRAPPERS = new Set(["sudo", "env", "command", "time", "nohup", "exec", "&", ".", "npx", "bunx", "{", "(", "!"]);
const REMOVE = new Set(["rm", "rmdir", "rd", "del", "erase", "remove-item", "ri", "unlink"]);
const CD = new Set(["cd", "chdir", "set-location", "sl", "pushd"]);
const GIT_VALUE_FLAGS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
const KUBECTL = new Set(["apply", "delete", "create", "replace", "patch", "scale", "edit", "set", "rollout", "drain", "label", "annotate", "taint", "expose", "run"]);
const PUBLISH = new Set(["publish", "unpublish", "deprecate"]);

function segments(command: string): string[] {
  return command.split(/\r?\n|;|&&|\|\||\||(?<![>&\d])&(?![>&])/u).map((part) => part.trim()).filter(Boolean);
}

function tokens(segment: string): string[] {
  return [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

function bare(token: string): string {
  return pathApi.basename(token.replace(/\\/gu, "/")).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/u, "");
}

function positional(args: readonly string[]): string[] {
  return args.filter((arg) => !arg.startsWith("-")).map((arg) => arg.toLowerCase());
}

function gitSub(args: readonly string[]): { name: string; rest: string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (GIT_VALUE_FLAGS.has(arg)) { i++; continue; }
    if (arg.startsWith("-")) continue;
    return { name: arg.toLowerCase(), rest: args.slice(i + 1) };
  }
  return null;
}

function remoteUrls(args: readonly string[]): string[] {
  return args.filter((arg) => /^https?:\/\//iu.test(arg));
}

function localOnly(urls: readonly string[]): boolean {
  return urls.length > 0 && urls.every((url) => /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/iu.test(url));
}

function flagValue(args: readonly string[], flags: readonly string[], caseSensitive: boolean): string | null {
  const same = (a: string, b: string) => (caseSensitive ? a === b : a.toLowerCase() === b.toLowerCase());
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    for (const flag of flags) {
      if (same(arg, flag)) return (args[i + 1] ?? "").toLowerCase();
      const head = arg.slice(0, flag.length);
      if (same(head, flag) && /^[=:]/u.test(arg.slice(flag.length))) return arg.slice(flag.length + 1).toLowerCase();
      if (flag.length === 2 && same(head, flag) && arg.length > 2) return arg.slice(2).toLowerCase();
    }
  }
  return null;
}

/** True when an HTTP client call sends data or uses a writing method (curl and gh api flags are case-sensitive, PowerShell's are not). */
function httpWrite(name: string, args: readonly string[]): boolean {
  if (name === "curl" || name === "gh") {
    const method = flagValue(args, ["-X", "--request", "--method"], true);
    if (method && !/^(get|head|options)$/u.test(method)) return true;
    const data = name === "gh" ? /^(-f|-F|--field|--raw-field|--input)(=|$)/u : /^(-d|--data(-\w+)?|-F|--form(-string)?|--json|-T|--upload-file)(=|$)|^-d./u;
    return args.some((arg) => data.test(arg));
  }
  const method = flagValue(args, ["-Method"], false);
  if (method && !/^(get|head|options|default)$/u.test(method)) return true;
  return args.some((arg) => /^-(body|infile)(:|$)/iu.test(arg));
}

/** Label of an outward or irreversible action in one command segment (publish, deploy, push, send), or null. */
function outwardAction(name: string, args: string[]): string | null {
  const pos = positional(args);
  const [a, b] = pos;
  const has = (flag: string) => args.some((arg) => arg.toLowerCase() === flag);
  switch (name) {
    case "git": {
      const sub = gitSub(args);
      if (!sub) return null;
      if (sub.name === "push" && !sub.rest.some((t) => t === "--dry-run" || t === "-n")) return "git push";
      if (sub.name === "send-email") return "git send-email";
      return null;
    }
    case "npm": case "pnpm": case "bun": case "yarn":
      if (a && PUBLISH.has(a)) return `${name} ${a}`;
      if (name === "yarn" && a === "npm" && b === "publish") return "yarn npm publish";
      return null;
    case "cargo": return a === "publish" || a === "yank" ? `cargo ${a}` : null;
    case "twine": return a === "upload" ? "twine upload" : null;
    case "poetry": case "uv": case "hatch": case "flit": case "vsce": case "ovsx": case "changeset":
      return a === "publish" ? `${name} publish` : null;
    case "gem": return a === "push" || a === "yank" ? `gem ${a}` : null;
    case "dotnet": return a === "nuget" && (b === "push" || b === "delete") ? `dotnet nuget ${b}` : null;
    case "nuget": return a === "push" || a === "delete" ? `nuget ${a}` : null;
    case "mvn": case "mvnw": return pos.some((t) => t === "deploy" || t.startsWith("release:")) ? `${name} deploy` : null;
    case "gradle": case "gradlew": return pos.some((t) => t.startsWith("publish")) ? `${name} publish` : null;
    case "semantic-release": return "semantic-release";
    case "docker": case "podman":
      if (a === "push" || (a === "image" && b === "push")) return `${name} push`;
      if (a === "buildx" && has("--push")) return `${name} buildx --push`;
      return null;
    case "kubectl": case "oc": return a && KUBECTL.has(a) ? `${name} ${a}` : null;
    case "helm": return a && ["install", "upgrade", "uninstall", "delete", "rollback"].includes(a) ? `helm ${a}` : null;
    case "terraform": case "tofu": return a && ["apply", "destroy", "import"].includes(a) ? `${name} ${a}` : null;
    case "pulumi": return a === "up" || a === "destroy" ? `pulumi ${a}` : null;
    case "vercel":
      if (args.some((arg) => /^(--version|-v|--help|-h)$/u.test(arg))) return null;
      if (!a || has("--prod") || ["deploy", "alias", "rm", "remove", "promote", "rollback", "redeploy"].includes(a)) return a && !a.startsWith("-") ? `vercel ${a}` : "vercel 部署";
      return null;
    case "netlify": case "firebase": return a === "deploy" ? `${name} deploy` : null;
    case "wrangler": return a === "deploy" || a === "publish" || a === "delete" || (a === "pages" && b === "deploy") ? `wrangler ${a}` : null;
    case "fly": case "flyctl": return a === "deploy" || a === "destroy" || (a === "apps" && b === "destroy") ? `${name} ${a}` : null;
    case "railway": return a === "up" || a === "down" ? `railway ${a}` : null;
    case "surge": return "surge 发布";
    case "gcloud": case "az": return pos.includes("deploy") ? `${name} deploy` : null;
    case "aws":
      if (a === "s3" && (b === "rm" || b === "rb" || ((b === "cp" || b === "mv" || b === "sync") && /^s3:\/\//u.test(pos.at(-1) ?? "")))) return `aws s3 ${b}`;
      return b && /^(delete|put|create|update|deploy)-/u.test(b) ? `aws ${a} ${b}` : a === "cloudformation" && b === "deploy" ? "aws cloudformation deploy" : null;
    case "gh": {
      const writes: Record<string, string[]> = {
        pr: ["create", "merge", "close", "comment", "review", "edit", "ready", "reopen"],
        issue: ["create", "comment", "close", "edit", "delete", "reopen", "transfer"],
        release: ["create", "delete", "upload", "edit"],
        repo: ["create", "delete", "edit", "archive", "rename", "fork"],
        gist: ["create", "delete", "edit"],
        workflow: ["run", "enable", "disable"],
        secret: ["set", "delete"],
        variable: ["set", "delete"],
      };
      if (a && b && writes[a]?.includes(b)) return `gh ${a} ${b}`;
      if (a === "api" && httpWrite("gh", args)) return "gh api 写操作";
      return null;
    }
    case "glab": return a && b && ["mr", "issue", "release"].includes(a) && ["create", "merge", "close", "note", "delete", "update"].includes(b) ? `glab ${a} ${b}` : null;
    case "curl": case "invoke-webrequest": case "invoke-restmethod": case "iwr": case "irm": {
      if (!httpWrite(name, args)) return null;
      return localOnly(remoteUrls(args)) ? null : `${name} 向外部地址发送数据`;
    }
    case "send-mailmessage": case "sendmail": case "mail": case "mutt": return "发送邮件";
    case "scp": case "rsync": case "sftp":
      return args.some((arg) => /^([\w.-]+@)?[\w.-]{2,}:/u.test(arg) && !/^[a-z]:[\\/]/iu.test(arg)) ? `${name} 传到远程主机` : null;
    default: return null;
  }
}

function insidePath(root: string, path: string): boolean {
  const rel = pathApi.relative(pathApi.resolve(root), pathApi.resolve(path));
  const norm = process.platform === "win32" ? rel.toLowerCase() : rel;
  return norm === "" || (!norm.startsWith("..") && !pathApi.isAbsolute(norm));
}

/** Parse explicit shell command arguments only up to the script or first operand. */
function commandArgument(name: string, args: string[]): { text: string; dialect: ShellDialect } | null {
  if (name === "bash" || name === "sh" || name === "zsh") {
    for (let index = 0; index < args.length; index++) {
      const flag = args[index]!;
      if (!flag.startsWith("-") || flag === "-" || flag === "--") break;
      if (/^-[a-z]*c[a-z]*$/iu.test(flag)) return { text: args[index + 1] ?? "", dialect: "bash" };
      if (flag === "-o" || flag === "+o" || flag === "--rcfile" || flag === "--init-file") index++;
    }
  }
  if (name === "powershell" || name === "pwsh") {
    for (let index = 0; index < args.length; index++) {
      const flag = args[index]!.toLowerCase();
      if (!flag.startsWith("-") || flag === "--" || flag === "-file" || flag === "-f") break;
      if (flag === "-command" || flag === "-c") return { text: args[index + 1] ?? "", dialect: "powershell" };
      if (["-executionpolicy", "-inputformat", "-outputformat", "-workingdirectory", "-windowstyle"].includes(flag)) index++;
    }
  }
  return null;
}

/** Keep the established conservative scan available for commands with dynamic shell syntax. */
function outwardSegments(command: string, dialect: ShellDialect): string[][] {
  const scan = lexShell(command, dialect);
  if (scan.certain) return scan.segments.map(segment => segment.words.map(word => word.value));
  return splitShellSegmentsConservative(command).map(tokenizeShellSegmentConservative);
}

/**
 * Why a shell command needs the user's approval in every permission mode, beyond the destructive-command rules:
 * publishing, deploying, pushing, sending data or messages outside the machine, or deleting files outside the project.
 */
export function outwardActionReason(command: string, project: string, tool?: string): string | null {
  return findOutwardAction(command, project, project, dialectOfTool(tool ?? (process.platform === "win32" ? "powershell" : "bash")), 0);
}

/** Track directory changes in the current shell and inspect explicitly nested shell text at a bounded depth. */
function findOutwardAction(command: string, project: string, cwd: string, dialect: ShellDialect, depth: number): string | null {
  for (const list of outwardSegments(command, dialect)) {
    while (list.length && (WRAPPERS.has(list[0]!.toLowerCase()) || /^[A-Za-z_]\w*=/u.test(list[0]!))) list.shift();
    if (list.length === 0) continue;
    let name = bare(list[0]!);
    let args = list.slice(1);
    if ((name === "pnpm" || name === "yarn") && args[0] === "dlx") { name = bare(args[1] ?? ""); args = args.slice(2); }
    if (CD.has(name)) {
      const target = args.find((arg) => !arg.startsWith("-"));
      if (target && !/[$%~]/u.test(target)) cwd = pathApi.resolve(cwd, target);
      continue;
    }
    const action = outwardAction(name, args);
    if (action) return `对外或不可逆的操作（${action}），每次都要用户确认`;
    const nested = depth < 3 ? commandArgument(name, args) : null;
    if (nested) {
      const reason = findOutwardAction(nested.text, project, cwd, nested.dialect, depth + 1);
      if (reason) return reason;
    }
    if (REMOVE.has(name)) {
      for (const arg of args) {
        if (arg.startsWith("-") || arg.startsWith("/") && process.platform === "win32" && arg.length <= 3 || /[$%`*?]/u.test(arg)) continue;
        const target = pathApi.resolve(cwd, arg);
        if (!insidePath(project, target) && !insidePath(tmpdir(), target)) return `删除项目以外的文件（${arg}），每次都要用户确认`;
      }
    }
  }
  return null;
}

// ---------- repeated failures ----------

function failureLine(result: string): string {
  const lines = result.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const hit = lines.find((line) => /error|fail|exception|cannot|not found|denied|无法|错误|失败|找不到/iu.test(line)) ?? lines.at(-1) ?? "";
  return hit
    .replace(/[a-z]:[\\/][^\s'"]*/giu, "<path>")
    .replace(/(^|\s)\/[^\s'"]+/gu, "$1<path>")
    .replace(/\d+(\.\d+)*/gu, "#")
    .replace(/\s+/gu, " ")
    .toLowerCase()
    .slice(0, 120);
}

/** Stable signature of each failed shell command in a turn: the first two command words plus the normalized error line. */
export function failureSignatures(blocks: readonly TurnBlock[]): string[] {
  const out = new Set<string>();
  for (const block of blocks) {
    if (block.kind !== "tool" || !SHELL_TOOLS.has(block.name) || block.status !== "error") continue;
    const head = tokens(segments(commandOf(block))[0] ?? "").slice(0, 2).map(bare).join(" ");
    if (!head) continue;
    out.add(`${head} → ${failureLine(block.result)}`);
  }
  return [...out];
}

/** Failure signatures of `current` that also failed in an earlier turn of the same conversation. */
export function repeatedFailures(turns: readonly Turn[], current: Turn): Array<{ signature: string; turns: number }> {
  const counts = new Map<string, number>();
  for (const turn of turns) {
    if (turn.id === current.id) continue;
    for (const signature of failureSignatures(turn.blocks)) counts.set(signature, (counts.get(signature) ?? 0) + 1);
  }
  return failureSignatures(current.blocks).flatMap((signature) => {
    const earlier = counts.get(signature) ?? 0;
    return earlier > 0 ? [{ signature, turns: earlier + 1 }] : [];
  });
}

/** Text that means a scheduled routine has nothing to report; such runs are not pushed to the bot. */
export const QUIET_REPLY = "[无新内容]";

export function isQuietReply(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === "" || trimmed.startsWith(QUIET_REPLY);
}
