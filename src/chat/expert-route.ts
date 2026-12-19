/**
 * 09 自动专家分派：本地信号门控、有限拓扑、结构化裁决。
 *
 * 本模块只做纯计算——判断请求复杂度、选出专家、给出选择与剔除理由、给出角色正文指纹。
 * 它不调用模型，也不创建子代理：执行与预算门控在 supervisor-routing.ts，真实分派在 subagents.ts。
 * 简单请求在这里就结束：零路由模型调用、零子代理。
 */
import { needsConstraintReview } from './routing-risk.ts';
import { createHash } from 'node:crypto';
import { directlyVerifiable, planDeliverables, writeDomainOf, type ExpertPlan, type ExpertRouteAuthority } from './expert-deliverables.ts';
export { extractPaths, writeDomainOf } from './expert-deliverables.ts';
export type { ExpertPlan, ExpertRouteAuthority, ExpertDeliverable } from './expert-deliverables.ts';

export type ExpertRouteMode = "off" | "shadow" | "auto";
export type ExpertRouteComplexity = "simple" | "complex";

export type ExpertRouteSignal = {
  id: string;
  label: string;
  /** explicit = 用户点名或请求里点名了角色；local = 请求文本里的本地线索。 */
  kind: "explicit" | "local";
};

/** The routing view of one expert role: the loader owns the real profile, the router only reads it. */
export type ExpertRouteProfile = {
  name: string;
  source?: "built-in" | "user" | "project";
  permission?: string;
  /** Verified catalogue entry when the prompt is loaded only at dispatch. */
  fingerprint?: string;
  description: string;
  dispatchReason: string | null;
  tools: readonly string[];
  /** The role's own body (without the shared rules); this is what the fingerprint covers. */
  body: string;
};

export type ExpertRouteCandidate = {
  name: string;
  score: number;
  /** Why this role was chosen. */
  reasons: string[];
  /** Why this role was not chosen. Empty for the selected role. */
  rejections: string[];
  /** sha256 of the role body. */
  fingerprint: string;
  /** Requested scope on older previews. Only plan.deliverables[].writer records actual assignment. */
  writeDomain: string[];
};

export type ExpertRouteDecision = {
  plan: ExpertPlan;
  mode: ExpertRouteMode;
  complexity: ExpertRouteComplexity;
  selected: ExpertRouteCandidate | null;
  candidates: ExpertRouteCandidate[];
  signals: ExpertRouteSignal[];
  /** Model requests the router itself spent. A local decision always costs 0. */
  calls: number;
  reason: string;
  fingerprint: string | null;
};

export type ExpertRouteInput = {
  text: string;
  /** Full requirements take precedence over the short request for deliverable planning. */
  spec?: string;
  authority?: ExpertRouteAuthority;
  /** Inventory of existing project files verified by the host. Never confers write permission. */
  files?: readonly string[];
  /** Absolute project root; write domains outside it are dropped. */
  project?: string | null;
  profiles: readonly ExpertRouteProfile[];
  mode: ExpertRouteMode;
  /** Manual override; wins over the task-kind inference. */
  explicit?: string | null;
};

type ExpertKind = { id: string; label: string; pattern: RegExp; experts: readonly string[] };

/**
 * The finite topology: a task kind names a bounded set of candidate roles, in preference order.
 * A kind never fans out to the whole catalogue, so one request can only reach a few roles.
 */
const KINDS: readonly ExpertKind[] = [
  { id: "debug", label: "排错定位", pattern: /排查|排错|调试|复现|根因|报错|崩溃|异常退出|失败用例|\bdebug\b|\bstack ?trace\b/i, experts: ["debug", "test-writer"] },
  { id: "test", label: "补测试", pattern: /补测试|加测试|写测试|回归用例|单元测试|测试用例|\bunit test\b|\bregression test\b/i, experts: ["test-writer", "verify"] },
  { id: "review", label: "改动审查", pattern: /审查|评审|复核|代码审查|挑毛病|\bcode review\b/i, experts: ["review", "security-auditor", "verify"] },
  { id: "security", label: "安全审计", pattern: /安全审计|安全检查|漏洞|越权|注入攻击|密钥泄露|\bvulnerab/i, experts: ["security-auditor", "review"] },
  { id: "plan", label: "方案规划", pattern: /设计方案|实现方案|怎么改|如何改|先出方案|\bwrite a plan\b/i, experts: ["plan", "architect", "orchestrator"] },
  { id: "refactor", label: "结构重构", pattern: /重构|改造|拆分|抽取|解耦|整理结构|\brefactor\b/i, experts: ["refactorer", "architect"] },
  { id: "implement", label: "实现功能", pattern: /实现功能|新增功能|加一个功能|写一个功能|开发这个|\bimplement\b/i, experts: ["implement", "general-purpose"] },
  { id: "docs", label: "文档维护", pattern: /写文档|更新文档|补文档|说明文档|\bREADME\b|\bwrite docs\b/i, experts: ["docs", "technical-writer"] },
  { id: "ui", label: "界面实现", pattern: /界面|前端|组件|响应式|无障碍|\bfrontend\b/i, experts: ["frontend-ui", "visual-implementer", "visual-designer"] },
  { id: "explore", label: "代码定位", pattern: /在哪|哪些文件|怎么接线|入口在哪|\blocate\b/i, experts: ["explore", "logic-analyst"] },
  { id: "research", label: "外部资料", pattern: /查资料|调研|公开事实|核对来源|\bresearch\b/i, experts: ["researcher", "deep-researcher", "brief-writer"] },
  { id: "perf", label: "性能测量", pattern: /性能基准|测性能|耗时对照|\bbenchmark\b|\bprofil(e|ing)\b/i, experts: ["performance-analyst", "implement"] },
  { id: "maintain", label: "依赖维护", pattern: /依赖升级|版本兼容|发布准备|\bdependenc/i, experts: ["maintainer", "general-purpose"] },
  { id: "verify", label: "独立验收", pattern: /验收|核查结论|验证通过|\bverification\b/i, experts: ["verify", "qa-reviewer"] },
  { id: "video", label: "视频制作", pattern: /视频|剪辑|字幕|\bvideo\b/i, experts: ["video-director", "general-purpose"] },
  { id: "game", label: "玩法实现", pattern: /游戏|玩法|\bgame\b/i, experts: ["game-developer", "implement"] },
];

const FALLBACK_EXPERT = "general-purpose";
const PRIMARY_BONUS = 2;
const SECONDARY_BONUS = 0.6;
const TERTIARY_BONUS = 0.2;
const EXPLICIT_SCORE = 100;
const MAX_CANDIDATES = 12;

/** A request that wants something built, changed, checked or fixed is work; a question is not. */
const WORK_PATTERN = /实现|新增|加一个|加个|写一个|编写|生成|修改|改一下|更新|调整|重构|拆分|修复|修好|解决|补测试|补齐|测试|验收|交付|上线|部署|发布|迁移|升级|接入|集成|对接|落地|排查|复现|调试|审查|评审|核对|整理|优化|设计|清理|删除|移除|替换|安装|配置|执行|运行|\bimplement\b|\bfix\b|\badd\b|\bwrite\b|\bcreate\b|\bupdate\b|\brefactor\b|\bmigrate\b|\bdeploy\b|\btest\b|\bdebug\b|\breview\b|\boptimi[sz]e\b/i;
const EXPLICIT_COMMAND = /(?:@expert:|@子代理:|\/expert\s+|\/子代理\s+)([\w.-]+)/i;
const STOP_WORDS = new Set("the a an of to in for and or with on at is are be this that it as by from we you".split(" "));

function terms(text: string): Set<string> {
  const out = new Set<string>();
  for (const [word] of text.toLowerCase().matchAll(/[a-z0-9]{2,}|[\p{Script=Han}]+/gu)) {
    if (STOP_WORDS.has(word)) continue;
    if (/^[a-z0-9]/.test(word)) out.add(word);
    else for (let i = 0; i + 1 < word.length; i++) out.add(word.slice(i, i + 2));
  }
  return out;
}

function profileTerms(profile: ExpertRouteProfile): Set<string> {
  return terms(`${profile.name} ${profile.dispatchReason ?? ""} ${profile.source === 'built-in' ? '' : profile.description}`);
}

/** sha256 of the role body: two roles with the same body are the same role for the operator's eyes. */
export function fingerprintRole(body: string): string {
  return createHash("sha256").update(body.replace(/\r\n/g, "\n").trim(), "utf8").digest("hex");
}

/** The role the user named, either by command or by naming a role in the request. */
export function explicitExpert(text: string, profiles: readonly ExpertRouteProfile[]): string | null {
  const command = EXPLICIT_COMMAND.exec(text)?.[1];
  if (command) {
    const hit = profiles.find(profile => profile.name.toLowerCase() === command.toLowerCase());
    if (hit) return hit.name;
  }
  // A directory, extension or property named after a role is not a request for that role.
  const lower = text.toLowerCase().replace(/[\w.\\/-]*[.\\/][\w.\\/-]+/g, ' ');
  for (const profile of profiles) {
    const name = profile.name.toLowerCase();
    if (name.length < 3) continue;
    if (!new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(lower)) continue;
    if (command) continue;
    return profile.name;
  }
  return command ?? null;
}

function matchedKinds(text: string): Pick<ExpertKind,'id'|'label'|'experts'>[] {
  const matched = KINDS.filter(kind => kind.pattern.test(text));
  // Structural risk is a fallback label, never a replacement for a domain-specific role.
  if (!matched.length && needsConstraintReview(text)) {
    return [{id:'constraints',label:'约束与最优性核查',experts:['review','verify']}];
  }
  return matched;
}

/** How complex the request is, and which local signals say so. */
export function classifyRequest(text: string, files: readonly string[] = []): { complexity: ExpertRouteComplexity; signals: ExpertRouteSignal[] } {
  const kinds = matchedKinds(text);
  const signals: ExpertRouteSignal[] = kinds.map(kind => ({ id: kind.id, label: kind.label, kind: "local" }));
  const work = (WORK_PATTERN.test(text) || kinds.length > 0) && !directlyVerifiable(text, files);
  const complexity: ExpertRouteComplexity = work ? "complex" : "simple";
  return { complexity, signals };
}

type RoleRequest = Pick<ExpertRouteInput, 'text' | 'files' | 'profiles'>;
type RoleRanking = Omit<ExpertRouteDecision, 'plan' | 'mode'>;

/** Resolve local intent once, keeping explicit commands tied to the user's request. */
function roleIntent(input: RoleRequest & Pick<ExpertRouteInput, 'spec' | 'explicit'>) {
  const text = input.spec?.trim() || input.text;
  const classified = classifyRequest(text, input.files ?? []);
  const signals = [...classified.signals];
  const explicit = input.explicit ?? explicitExpert(input.text, input.profiles);
  if (explicit) signals.unshift({ id: "explicit", label: `点名角色 ${explicit}`, kind: "explicit" });
  const empty = (reason: string): RoleRanking => ({
    complexity: classified.complexity, selected: null, candidates: [], signals, calls: 0, reason, fingerprint: null,
  });
  return { text, profiles: input.profiles, files: input.files, classified, signals, explicit, empty };
}

/** Production planning and authorization precede any recommendation. */
export function routeExperts(input: ExpertRouteInput): ExpertRouteDecision {
  const { profiles, mode } = input;
  const plan = planDeliverables(input);
  const intent = roleIntent(input);
  const { explicit } = intent;
  const empty = (reason: string): ExpertRouteDecision => ({ plan, mode, ...intent.empty(reason) });
  if (mode === "off") return empty("专家分派已关闭");
  // A short preview with no source metadata can display requested project files, never under a child.
  if (!explicit && plan.deliverables.length && !input.authority && !input.spec && !profiles.some(p => p.source)) {
    const inventory = new Set(writeDomainOf(input.files ?? [], input.project ?? null));
    const writeDomain = plan.deliverables.map(item => item.path).filter(path => inventory.has(path));
    const preview = empty(plan.why.join(" "));
    if (writeDomain.length) preview.selected = { name: "main", score: 0, fingerprint: "", reasons: plan.why, rejections: [], writeDomain };
    return preview;
  }
  if (!explicit && (plan.deliverables.length || plan.gaps.length) && (input.authority || input.spec || profiles.some(p => p.source))) {
    return { ...empty(plan.why.join(" ")), complexity: plan.topology === "blocked" ? "complex" : "simple" };
  }
  return { plan, mode, ...rankCandidates(intent) };
}

/** A historical role recommendation has no plan, write authority, or dispatch side effects. */
export function rankExpertRoles({ text, files, profiles }: RoleRequest): RoleRanking {
  return rankCandidates(roleIntent({ text, files, profiles }));
}

/** Score the same bounded catalogue for both paths without consulting ownership or reference patches. */
function rankCandidates({ text, files, profiles, classified, signals, explicit, empty }: ReturnType<typeof roleIntent>): RoleRanking {
  if (classified.complexity === "simple" && !explicit) return empty("简单请求：零路由模型调用、零子代理");

  const known = new Map(profiles.map(profile => [profile.name.toLowerCase(), profile]));
  const kinds = matchedKinds(text);
  const requestTerms = terms(`${text} ${(files ?? []).join(" ")}`);

  const bonus = new Map<string, number>();
  const labels = new Map<string, string[]>();
  for (const kind of kinds) {
    kind.experts.forEach((name, index) => {
      const value = index === 0 ? PRIMARY_BONUS : index === 1 ? SECONDARY_BONUS : TERTIARY_BONUS;
      if (!known.has(name.toLowerCase())) return;
      if ((bonus.get(name) ?? 0) < value) bonus.set(name, value);
      const list = labels.get(name) ?? [];
      if (!list.includes(kind.label)) list.push(kind.label);
      labels.set(name, list);
    });
  }

  const scored = (name: string) => {
    const profile = known.get(name.toLowerCase())!;
    const profileSet = profileTerms(profile);
    const matched = [...profileSet].filter(term => requestTerms.has(term)).sort();
    return { profile, matched };
  };

  const candidates: ExpertRouteCandidate[] = [];
  const explicitProfile = explicit ? known.get(explicit.toLowerCase()) : undefined;
  if (explicit && !explicitProfile) return empty("点名角色不可用，不自动替换");
  if (explicitProfile) {
    const { matched } = scored(explicitProfile.name);
    candidates.push({
      name: explicitProfile.name,
      score: EXPLICIT_SCORE,
      reasons: [`显式点名该角色（${signals[0]?.label ?? explicitProfile.name}）`, ...matched.slice(0, 3).map(term => `正文匹配「${term}」`)],
      rejections: [],
      fingerprint: explicitProfile.fingerprint ?? fingerprintRole(explicitProfile.body),
      writeDomain: [],
    });
  }

  for (const [name, value] of bonus) {
    if (explicitProfile && explicitProfile.name.toLowerCase() === name.toLowerCase()) continue;
    const { profile, matched } = scored(name);
    candidates.push({
      name: profile.name,
      score: Number((value + matched.length).toFixed(2)),
      reasons: [`任务类型：${(labels.get(name) ?? []).join("、")}`, ...matched.slice(0, 3).map(term => `正文匹配「${term}」`)],
      rejections: [],
      fingerprint: profile.fingerprint ?? fingerprintRole(profile.body),
      writeDomain: [],
    });
  }

  if (!candidates.length) {
    const fallback = known.get(FALLBACK_EXPERT);
    if (!fallback) return empty("没有可用角色：未命中任务类型，也没有通用角色");
    candidates.push({
      name: fallback.name,
      score: 0,
      reasons: ["未命中具体任务类型，改用通用角色"],
      rejections: [],
      fingerprint: fallback.fingerprint ?? fingerprintRole(fallback.body),
      writeDomain: [],
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const selected = candidates[0]!;
  selected.reasons.push("角色建议不授予写权限");
  for (const candidate of candidates.slice(1)) {
    candidate.rejections = [`同一次分派里得分更低（${candidate.score} < ${selected.score}）`, ...(labels.get(candidate.name) ?? []).map(label => `任务类型 ${label} 的次选`)];
  }

  const bounded = candidates.slice(0, MAX_CANDIDATES);
  return {
    complexity: classified.complexity,
    selected,
    candidates: bounded,
    signals,
    calls: 0,
    reason: selected.reasons[0] ?? "本地裁决",
    fingerprint: selected.fingerprint,
  };
}

/**
 * Optional semantic disambiguation: one model call picks between the top local candidates.
 * The call is the only model request the router may spend, and it is counted as one.
 */
export async function disambiguateExperts(decision: ExpertRouteDecision,
  review: (names: string[], signal: AbortSignal) => Promise<string>, timeoutMs = 4000): Promise<ExpertRouteDecision> {
  const eligible = decision.candidates.filter(candidate => candidate.rejections.length === 0).slice(0, 3);
  if (decision.complexity === "simple" || decision.plan.topology === "blocked" || eligible.length < 2) return decision;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const output = await Promise.race([
      review(eligible.map(candidate => candidate.name), controller.signal),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(Error("timeout")), { once: true })),
    ]);
    const data = JSON.parse(output);
    if (!Array.isArray(data.select) || data.select.length !== 1 || !eligible.some(candidate => candidate.name === data.select[0])) throw Error("invalid selection");
    const chosen = eligible.find(candidate => candidate.name === data.select[0])!;
    const reordered = [chosen, ...eligible.filter(candidate => candidate !== chosen), ...decision.candidates.filter(candidate => candidate.rejections.length > 0)];
    for (const candidate of reordered) {
      if (candidate === chosen) { candidate.rejections = []; candidate.reasons = [...candidate.reasons, "语义消歧选中"]; }
      else if (!candidate.rejections.length) candidate.rejections = ["语义消歧未选中"];
    }
    return { ...decision, selected: chosen, candidates: reordered, calls: decision.calls + 1, reason: "语义消歧选中" };
  } catch {
    return { ...decision, calls: decision.calls + 1, reason: `${decision.reason}；语义消歧失败，保留本地裁决` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The rejection reasons travel to the why view as one JSON string, and the journal projects a
 * scalar field at 256 characters. A truncated string would not parse back, so the list is cut
 * here instead of losing the whole view.
 */
export function compactRejected(candidates: readonly { name: string; rejections: readonly string[] }[], limit = 200): Array<{ name: string; reason: string }> {
  const out: Array<{ name: string; reason: string }> = [];
  for (const candidate of candidates) {
    if (!candidate.rejections.length) continue;
    const entry = { name: candidate.name.slice(0, 32), reason: candidate.rejections.join("；").slice(0, 56) };
    if (JSON.stringify([...out, entry]).length > limit) break;
    out.push(entry);
  }
  return out;
}

/**
 * 09: the routing model calls one turn spends. The skill reviewer and the expert router are counted
 * together, because "no extra model call on the simple path" is one budget, not two.
 */
export function routingModelCalls(input: {
  text: string;
  files?: readonly string[];
  /** A skill reviewer is configured; on a simple request it is not spent. */
  skillReviewer?: string | null;
  /** Model calls the expert router already spent (semantic disambiguation). */
  expertCalls?: number;
}): { calls: number; reasons: string[] } {
  const complexity = classifyRequest(input.text, input.files ?? []).complexity;
  if (complexity === "simple") return { calls: 0, reasons: ["简单请求：技能匹配与专家路由都不调用模型"] };
  const reasons: string[] = [];
  let calls = 0;
  if (input.skillReviewer) { calls += 1; reasons.push(`技能复核模型 ${input.skillReviewer} 调用 1 次`); }
  if (input.expertCalls) { calls += input.expertCalls; reasons.push(`专家路由消歧调用 ${input.expertCalls} 次`); }
  return { calls, reasons };
}
