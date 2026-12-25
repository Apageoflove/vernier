/** Verification gate: decides from a turn's change blocks whether verify (and review) must run before the turn may end. */
import type { TurnBlock } from "./types.ts";

import { testReviewFindings, type TestFinding } from "./test-review.ts";

export function claimsChecksPassed(text: string): boolean {
  const affirmative = text.replace(/\b(?:no|zero|not\s+all(?:\s+of)?(?:\s+the)?)\s+(?:tests?|checks?)\s+(?:have\s+)?(?:all\s+)?passed\b/giu, '');
  return /(?:测试|检查|验收)(?:现已|已经|已|全部|均已|均|都已|都)*通过|\b(?:tests?|checks?)\s+(?:have\s+)?(?:all\s+)?passed\b/iu.test(affirmative);
}

export function claimsCompletion(text: string, answeringQuestions = false): boolean {
  const affirmative = text.replace(/(?:尚未|还没|并未|没有|未能|未|待)(?:全部)?(?:完成|做完)|\b(?:not(?: yet)?|never|almost|once|when)\s+(?:done|completed|finished)\b/giu, '');
  if (claimsChecksPassed(affirmative)) return true;
  // A term being defined or listed as a legal status is not a report of execution.
  // Check independently asserted clauses, so a definition cannot hide a later claim.
  const clauses=affirmative.split(/[。！？；，,;\n]/u);
  return clauses.some(clause=>{
    const value=clause.replace(/(?:枚举(?:值)?|合法状态|状态选项|status values?)\s*[:：]?\s*[`'"]?(?:done|completed)\b/giu,'');
    if (/已(?:经)?完成|完成了|^\s*完成[！.!\s]*$|\b(?:done|completed|all set|finished)\b/iu.test(value)) return true;
    if (!/都做完|全部完成/u.test(value)) return false;
    const definition=answeringQuestions && /[”」』"']的(?:意思|含义|范围|定义|条件)|题(?:中|目).{0,12}(?:指|要求|规定)/u.test(value);
    return !definition || /本轮|我们?已|任务|代码|交付|部署|测试|验收|执行|修复|修改/u.test(value);
  });
}

export function hasExecutionEvidence(blocks: readonly TurnBlock[], checksClaimed = false): boolean {
  return blocks.some(block => {
    if (block.kind === 'subagent') return block.agentType === 'verify' && block.status === 'completed' && block.verdict === 'PASS';
    if (checksClaimed && block.kind === 'tool' && !/^(?:bash|powershell|shell)$/iu.test(block.name)) return false;
    return block.kind === 'tool' && block.status === 'done' && Boolean(block.endedAt) &&
      /^(?:bash|shell|powershell|read|grep|find|ls|write|edit|apply_patch)$/iu.test(block.name);
  });
}

export type SubagentVerdict = "PASS" | "ISSUES" | "BLOCKED" | "FAIL";

export type GateAssessment = {
  testFindings: TestFinding[];
  changedFiles: string[];
  changedLines: number;
  /** Changed paths that look like a public interface, persisted data format, or permission/security logic. */
  sensitive: Array<{ path: string; kind: "interface" | "persisted" | "security" }>;
  required: boolean;
  reviewRequired: boolean;
  verified: boolean;
  reviewed: boolean;
  /** True when the gate holds and its subagent requirements are not met yet. */
  open: boolean;
};

export const GATE_FILE_THRESHOLD = 3;
export const GATE_REVIEW_LINE_THRESHOLD = 100;
export const VERIFY_GATE_NOTICE_ID = "notice:verify-gate";

const INTERFACE = /(^|\/)(types?|index|api|public|contracts?)\.(ts|tsx|mts|js|mjs|cjs)$|\.d\.ts$|(^|\/)(api|interfaces?|contracts?)\/|(^|\/)(openapi|swagger)[\w.-]*\.(json|ya?ml)$|\.proto$|\.graphql$/iu;
const PERSISTED = /(^|\/)(migrations?|schemas?)(\/|\.)|\.sql$|(^|\/)(store|storage|db|database|persist(ence)?|settings)[\w-]*\.(ts|js|mjs|py|go|rs)$/iu;
const SECURITY = /(^|\/)[^/]*(permission|security|auth|policy|sandbox|secret|credential|crypto|acl)[^/]*$/iu;

/** First RESULT: or VERDICT: line of a subagent report. */
export function parseVerdict(report: string): SubagentVerdict | undefined {
  for (const line of report.split(/\r?\n/u).slice(0, 40)) {
    const match = /^\s*[*_`#>-]*\s*(RESULT|VERDICT)\s*[:：]\s*[*_`]*\s*(PASS|ISSUES|BLOCKED|FAIL)\b/iu.exec(line);
    if (match) return match[2]!.toUpperCase() as SubagentVerdict;
  }
  return undefined;
}

function countPatchLines(patch: string | undefined, before: string, after: string): number {
  if (patch) {
    return patch.split("\n").filter((line) => (line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))).length;
  }
  const lines = (text: string) => (text ? text.split("\n").length : 0);
  return lines(before) + lines(after);
}

function sensitiveKind(path: string): GateAssessment["sensitive"][number]["kind"] | null {
  const normalized = path.replace(/\\/gu, "/");
  if (SECURITY.test(normalized)) return "security";
  if (PERSISTED.test(normalized)) return "persisted";
  if (INTERFACE.test(normalized)) return "interface";
  return null;
}

/** Evaluate the gate for one turn's blocks (change blocks include writes made by subagents). */
export function assessVerifyGate(blocks: readonly TurnBlock[]): GateAssessment {
  const testFindings: TestFinding[] = [];
  const files = new Map<string, number>();
  for (const block of blocks) {
    if (block.kind !== "change" || block.change.reverted) continue;
    testFindings.push(...testReviewFindings(block.change));
    files.set(block.change.path, countPatchLines(block.change.patch, block.change.before, block.change.after));
  }
  const changedFiles = [...files.keys()];
  const changedLines = [...files.values()].reduce((sum, value) => sum + value, 0);
  const sensitive = changedFiles.flatMap((path) => {
    const kind = sensitiveKind(path);
    return kind ? [{ path, kind }] : [];
  });
  const required = changedFiles.length >= GATE_FILE_THRESHOLD || sensitive.length > 0 || testFindings.length > 0;
  const reviewRequired = required && (testFindings.length > 0 || changedLines >= GATE_REVIEW_LINE_THRESHOLD || sensitive.some((item) => item.kind === "security"));
  // A verify run only counts when it started after the last change; the engine moves a re-edited file's change block to the end.
  let lastChange = -1;
  blocks.forEach((block, index) => { if (block.kind === "change" && !block.change.reverted) lastChange = index; });
  const cards = blocks.flatMap((block, index) => (block.kind === "subagent" && block.status === "completed" ? [{ card: block, index }] : []));
  const verified = cards.some(({ card, index }) => index > lastChange && card.agentType.toLowerCase() === "verify" && card.verdict === "PASS");
  const reviewed = cards.some(({ card, index }) => card.agentType.toLowerCase() === "review" && (!testFindings.length || (index > lastChange && card.verdict === "PASS")));
  return { testFindings, changedFiles, changedLines, sensitive, required, reviewRequired, verified, reviewed, open: required && (!verified || (reviewRequired && !reviewed)) };
}

const KIND_LABEL = { interface: "公共接口", persisted: "持久化数据", security: "权限/安全逻辑" } as const;

function describe(assessment: GateAssessment): string {
  const parts = [`改动了 ${assessment.changedFiles.length} 个文件、约 ${assessment.changedLines} 行`];
  const kinds = [...new Set(assessment.sensitive.map((item) => item.kind))];
  if (kinds.length) parts.push(`涉及${kinds.map((kind) => KIND_LABEL[kind]).join("、")}`);
  for (const finding of assessment.testFindings.slice(0, 12)) parts.push(`${finding.path}:${finding.line} ${finding.reason}`);
  if (assessment.testFindings.length > 12) parts.push(`另有 ${assessment.testFindings.length - 12} 处需要复核`);
  return parts.join("，");
}

/** The single follow-up instruction injected when the gate is open at turn end. */
export function verifyGateInstruction(assessment: GateAssessment): string {
  const files = assessment.changedFiles.slice(0, 12).map((path) => `- ${path}`).join("\n");
  const lines = [
    `【系统检查：未验证】本轮${describe(assessment)}：`,
    files,
    "",
    "按验证规则，宣布完成前必须独立验证：",
  ];
  if (!assessment.verified) {
    lines.push('- 用 Agent 调用 verify 子代理（subagent_type: "verify"）。goal 写用户的目标，task 写需求和验收标准，done_means 写能判定通过或失败的检查（要运行的测试命令和期望结果），inputs 列出改动的文件。不要附上实现过程或你自己的结论。');
  }
  if (assessment.reviewRequired && !assessment.reviewed) {
    if (assessment.testFindings.length) lines.push("- 逐文件核对上述测试变更与用户授权、原验收标准及替代覆盖，确认后由 review 返回 PASS。");
    lines.push('- 同时用 Agent 调用 review 子代理（subagent_type: "review"），可以和 verify 放在同一条消息里并行。');
  }
  lines.push(
    "- verify 返回 PASS、review 的 P0/P1 问题处理完后，自己重跑最小相关测试，再给用户最终答复。",
    "- 如果 verify 无法运行或没有通过，如实告诉用户结果是“未验证”，不要声称已完成。",
    "这条提示每轮只出现一次。",
  );
  return lines.join("\n");
}

/** Text of the gate notice block shown in the turn. */
export function verifyGateNotice(assessment: GateAssessment, phase: "requested" | "final"): string {
  if (!assessment.open) return `已验证：verify 返回 PASS（本轮${describe(assessment)}）`;
  if (phase === "requested") return `未验证：本轮${describe(assessment)}，已要求模型运行 verify`;
  if (assessment.verified) return `未验证：本轮${describe(assessment)}，verify 已 PASS，但 review 尚未通过复核`;
  return `未验证：本轮${describe(assessment)}，verify 没有返回 PASS`;
}

export type TurnCheck = { toolId: string; command: string; exitCode: number | null };
export type TurnVerification = { state: "none" | "passed" | "failed" | "unverified"; checks: TurnCheck[] };

/** Host-derived verification state: only a verify PASS after the last change counts, and commands are recorded with their exit codes. */
export function turnVerification(blocks: readonly TurnBlock[]): TurnVerification {
  let lastChange = -1;
  blocks.forEach((block, index) => { if (block.kind === "change" && !block.change.reverted) lastChange = index; });
  const checks: TurnCheck[] = [];
  blocks.forEach((block, index) => {
    if (index <= lastChange || block.kind !== "tool" || !["bash", "powershell"].includes(block.name) || block.status === "running" || block.status === "denied") return;
    const args = block.args as { command?: unknown } | null;
    const command = typeof args?.command === "string" ? args.command.slice(0, 500) : "";
    if (!command) return;
    const code = /Command exited with code (\d+)/.exec(block.result ?? "");
    checks.push({ toolId: block.id, command, exitCode: block.status === "done" ? 0 : code ? Number(code[1]) : null });
  });
  if (lastChange < 0) return { state: "none", checks };
  const verdicts = blocks.flatMap((block, index) => (index > lastChange && block.kind === "subagent" && block.status === "completed" && block.agentType.toLowerCase() === "verify" ? [block.verdict] : []));
  const state = verdicts.includes("PASS") ? "passed" : verdicts.includes("FAIL") ? "failed" : "unverified";
  return { state, checks };
}
