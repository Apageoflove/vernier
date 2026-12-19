/** Personal rules reviewed in the workbench and exported with the existing managed-block writer. */
import { createHash } from 'node:crypto';
import { isPlatformAbsolute, pathKey } from '../../platform.ts';
import { applyRuleSync, planRuleSync, readRuleSource, type RuleTarget } from '../../phase2/rules.ts';
import { loadRuleSelection, ruleFileNames } from '../prompts.ts';
import type { InsightsDeps, SectionHandle } from './index.ts';

const stateKey = 'insights.rules';
type Rule = { id: string; text: string; enabled: boolean; source: string | null };
const MAX_RULES = 80;
const MAX_SCOPES = 50;
const normalize = (text: string) => text.normalize('NFKC').trim().replace(/\s+/g, ' ');
const ruleId = (text: string) => createHash('sha256').update(normalize(text)).digest('hex').slice(0, 20);

/** One project scope's loaded rule file. Only selection metadata: the rule text never leaves the loader. */
export type ProjectRulesView = {
  project: string;
  /** Rule file name the loader picked, or null when the project has none. */
  name: string | null;
  /** Paths tried in order; Trutina owns the only entry, so nothing else can be selected. */
  candidates: readonly string[];
  /** Digest of the injected text; null when no file was selected. */
  digest: string | null;
  bytes: number | null;
  loadedBytes: number | null;
  limit: number | null;
  truncated: boolean;
  updatedAt: string | null;
};

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

function required(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) fail(400, `${label}须为 1–${limit} 字符`);
  return value.trim();
}

function targetsOf(value: unknown): RuleTarget[] {
  if (!Array.isArray(value) || !value.length || value.length > 4) fail(400, '请选择 1–4 份规则文件');
  return value.map(target => {
    if (!target || (target.client !== 'codex' && target.client !== 'zcode')) fail(400, '导出客户端必须为 Codex 或 ZCode');
    return { client: target.client, path: required(target.path, '规则文件路径', 1024) };
  });
}

function managedBlock(content: string | null): string {
  return content?.match(/<!-- local-harness managed:start -->[\s\S]*?<!-- local-harness managed:end -->/)?.[0] ?? '';
}

const negative = /(?:禁止|不得|不要|不允许|不能|never\s+|do not\s+)/gi;
const positive = /(?:必须|应当|允许|务必|must\s+|always\s+)/gi;
function opposition(text: string) {
  const isNegative = /(?:禁止|不得|不要|不允许|不能|never\s+|do not\s+)/i.test(text);
  const isPositive = /(?:必须|应当|允许|务必|must\s+|always\s+)/i.test(text);
  if (!isNegative && !isPositive) return null;
  return { isNegative, topic: normalize(text.replace(negative, '').replace(positive, '').replace(/[。，；.!;]+$/, '')) };
}

/**
 * Projects whose rules the host may read for this view: absolute directories that already hold a
 * conversation in this store. A path chosen by the client is never probed, so the view cannot report
 * on files outside the scopes the host already authorizes.
 */
function projectScopes(deps: InsightsDeps): ProjectRulesView[] {
  const known = new Map<string, { project: string; at: string }>();
  for (const conversation of deps.store.listConversations()) {
    const project = typeof conversation.project === 'string' ? conversation.project.trim() : '';
    if (!project || !isPlatformAbsolute(project)) continue;
    const key = pathKey(project);
    const previous = known.get(key);
    if (!previous || previous.at < conversation.updatedAt) known.set(key, { project, at: conversation.updatedAt });
  }
  return [...known.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_SCOPES).map(({ project }) => {
    let rules: ReturnType<typeof loadRuleSelection> = null;
    try { rules = loadRuleSelection(project); } catch { rules = null; }
    return {
      project,
      name: rules?.name ?? null,
      candidates: ruleFileNames,
      digest: rules?.digest ?? null,
      bytes: rules?.bytes ?? null,
      loadedBytes: rules?.loadedBytes ?? null,
      limit: rules?.limit ?? null,
      truncated: rules?.truncated ?? false,
      updatedAt: rules ? new Date(rules.mtimeMs).toISOString() : null,
    };
  });
}

export function createRulesSourceSection(deps: InsightsDeps): SectionHandle {
  const list = () => deps.store.getState<Rule[]>(stateKey) ?? [];
  const save = (rules: Rule[]) => {
    if (rules.length > MAX_RULES) fail(400, `最多保存 ${MAX_RULES} 条规则`);
    deps.store.setState(stateKey, rules);
    return { rules };
  };
  return {
    get: () => ({ rules: list(), projectRules: projectScopes(deps) }),
    async post(action, body) {
      const rules = list();
      if (action === 'scan') {
        if (!Array.isArray(body.paths) || !body.paths.length || body.paths.length > 4) fail(400, '请选择 1–4 份 AGENTS.md');
        return { sources: body.paths.map(value => {
          const path = required(value, '规则文件路径', 1024);
          const content = readRuleSource(path);
          if (content === null) return { path, found: false, candidates: [] };
          const candidates = content.split(/\r?\n/).flatMap((line, index) => {
            const match = /^\s*(?:[-*+] |\d+[.)]\s+)(.+)$/.exec(line);
            if (!match || match[1]!.length > 500) return [];
            const text = normalize(match[1]!);
            const stance = opposition(text);
            return [{ text, line: index + 1, duplicate: rules.some(rule => rule.id === ruleId(text)),
              conflicts: stance ? rules.filter(rule => {
                const saved = opposition(rule.text);
                return rule.enabled && saved && saved.topic === stance.topic && saved.isNegative !== stance.isNegative;
              }).map(rule => rule.text) : [] }];
          }).slice(0, 200);
          return { path, found: true, candidates };
        }) };
      }
      if (action === 'save') {
        const text = normalize(required(body.text, '规则', 500));
        if (/[<>]/.test(text)) fail(400, '结构化规则请使用纯文本');
        const id = ruleId(text);
        const previous = body.id === undefined ? undefined : rules.find(rule => rule.id === body.id);
        if (body.id !== undefined && !previous) fail(409, '规则已变更，请刷新');
        if (rules.some(rule => rule.id === id && rule !== previous)) fail(409, '这条规则已存在');
        const source = typeof body.source === 'string' ? required(body.source, '来源', 1024) : previous?.source ?? null;
        return save([...rules.filter(rule => rule !== previous), { id, text, enabled: body.enabled !== false, source }]);
      }
      if (action === 'delete') {
        if (!rules.some(rule => rule.id === body.id)) fail(404, '规则不存在');
        return save(rules.filter(rule => rule.id !== body.id));
      }
      if (action === 'preview' || action === 'apply') {
        const core = rules.filter(rule => rule.enabled).map(rule => rule.text);
        if (!core.length) fail(400, '请先保存至少一条启用的规则');
        for (const [index, text] of core.entries()) {
          const first = opposition(text);
          if (!first) continue;
          for (const other of core.slice(index + 1)) {
            const second = opposition(other);
            if (second?.topic === first.topic && second.isNegative !== first.isNegative) fail(409, `规则冲突：${text} / ${other}`);
          }
        }
        const request = { runtime: deps.runtime, rules: { core, intent: { kind: 'read' as const } }, targets: targetsOf(body.targets) };
        if (action === 'apply') {
          if (body.confirmed !== true) fail(400, '必须确认导出预览');
          const planHash = required(body.planHash, '预览指纹', 64);
          return applyRuleSync({ ...request, planHash });
        }
        const plan = await planRuleSync(request);
        return { planHash: plan.planHash, files: plan.files.map(file => ({ path: file.path, oldHash: file.oldHash, newHash: file.newHash,
          before: managedBlock(readRuleSource(file.path)), after: managedBlock(file.newContent) })) };
      }
      fail(404, '没有这个操作');
    },
  };
}
