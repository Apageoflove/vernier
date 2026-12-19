/** Local deliverable planning. Text finds possible work, never authority to modify the project. */
import { posix, win32 } from 'node:path';
import { findOwnershipOverlap, parseOwnedPatterns, sharedHotPatterns } from './ownership.ts';

const PATH_TOKEN = /(?<![\w.\\/:@-])(?:[A-Za-z]:)?[\\/]?[\w.\-]+(?:[\\/][\w.\-]+)*\.[a-zA-Z][a-zA-Z0-9]{0,12}(?![\w\\/:@-]|\.(?!\s|$))/g;
const FILE_SUFFIX = /\.(?:[cm]?[jt]sx?|jsonc?|mdx?|rst|txt|toml|ya?ml|xml|html?|s?css|less|vue|svelte|sql|pyi?|go|rs|java|kt|rb|php|sh|ps1|bat|cmd|c|cpp|cc|cs|h|hpp|swift|dart|lua|tsx|svg|png|jpe?g|webp|csv|log|ini|conf|lock)$/i;

/** Keep UTF-16 offsets intact. A masked name must also stop a preceding read/create verb from spilling over. */
function pathText(text: string) {
  const paths: { raw: string; index: number }[] = [];
  const mask = (s: string) => '\uFFFC'.repeat(s.length);
  const words = text.replace(/(?:[a-z][a-z0-9+.-]*:\/\/|[\w.+-]+@)[^\s，。；、`"'“”‘’]+/gi, mask)
    .replace(/`([^`\n]{1,240})`/g, (match, inner: string, start: number) => {
      const raw = inner.trim();
      if (!FILE_SUFFIX.test(raw) || /\s/.test(raw)) return match;
      paths.push({ raw, index: start + 1 + inner.indexOf(raw) });
      return match.replace(raw, mask(raw));
    })
    .replace(PATH_TOKEN, (raw, index: number) => {
      if (FILE_SUFFIX.test(raw)) paths.push({ raw, index });
      return mask(raw);
    })
    // A directory or unknown file may contain verbs but cannot establish a deliverable.
    .replace(/(?<![\w.\\/-])(?:[a-z]:)?[\\/]?(?:[\w.-]+[\\/])+[\w.-]*/gi, mask);
  return { words, paths };
}

/** Collect discovery hints only, giving quoted filenames priority over prose. */
export function extractPaths(text: string): string[] {
  return [...new Set(pathText(text).paths.map(p => p.raw))];
}

/** Compare portable project-relative file names, conservatively excluding Windows aliases on every host. */
function projectPath(raw: string, project: string): string | null {
  const api = /^[a-z]:[\\/]/i.test(project) ? win32 : posix;
  const path = raw.replaceAll('\\', '/');
  if (!api.isAbsolute(project) || !path || path.startsWith('//') || path.split('/').includes('..')) return null;
  if (/^[a-z]:/i.test(path) && (api !== win32 || !api.isAbsolute(path))) return null;
  const relative = api.relative(project, api.resolve(project, path)).replaceAll('\\', '/');
  if (!relative || api.isAbsolute(relative) || relative.startsWith('../')) return null;
  if (relative.split('/').some(part => /[<>:"|?*\x00-\x1f]|[ .]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) return null;
  return relative;
}

/** Collapse equivalent paths before comparing scopes. Missing roots grant nothing. */
export function writeDomainOf(paths: readonly string[], project: string | null): string[] {
  if (!project) return [];
  const domain = new Map<string, string>();
  for (const raw of paths) {
    const path = projectPath(raw, project);
    if (path && !domain.has(path.toLowerCase())) domain.set(path.toLowerCase(), path);
  }
  return [...domain.values()];
}

/** Host-owned, exact per-file scopes. An omitted scope is never implicit consent. */
export type ExpertRouteAuthority = {
  writePaths: readonly string[];
  dataPaths: readonly string[];
  leasedPaths: readonly string[];
  tools: readonly string[];
};

export type ExpertDeliverable = {
  path: string;
  kind: 'code' | 'test' | 'docs';
  operation: 'edit' | 'create';
  behavior: string;
  dependsOn: string[];
  writer: 'main' | null;
  /** Duty match only. No child receives a write lease from a recommendation. */
  specialist: string | null;
};

export type ExpertPlan = {
  deliverables: ExpertDeliverable[];
  readPaths: string[];
  checks: string[];
  topology: 'single' | 'blocked';
  recommendation: 'single' | 'serial' | 'parallel' | 'read-only-review';
  gaps: string[];
  why: string[];
};

const CREATE = /(?:存入新文件|保存到新文件|新建|创建|新增(?:文件)?|\bcreate\b|\badd (?:a )?new (?:file )?)\s*[`"'“‘]?$/i;
const CHANGE = /修改|改成|改为|更新|替换|修复|调整|重构|实现|补充|补测试|写入|写明|正文必须|必须返回|\b(?:fix|change|update|edit|refactor|implement|replace|write)\b/i;
const NO_WRITE = /(?:不要|不许|不可|禁止|不得|无需|不用|切勿|勿|不)\s*(?:再|去)?(?:改|动|修|创建|新建|写|新增)|\b(?:do not|don't|never)\s+(?:modify|edit|update|change|write|create)\b/i;
const READ = /(?:参考|只读|读取?|查看|基于|参照|对照|审查|评审|\b(?:read|inspect|review|see)\b)\s*[`"'“‘]?$/i;
const TEST_REQUEST = /补(?:回归)?测试|(?:新建|新增|编写|添加|写|加)(?:一条|一个)?(?:回归|单元)?测试|\b(?:add|write) (?:a )?(?:regression |unit )?tests?\b/i;

/** Limit the skill-review fast path to a small concrete change with an explicit check. */
export function directlyVerifiable(text: string, files: readonly string[]): boolean {
  const { words, paths } = pathText(text);
  if (files.length > 2 || /高风险|安全|部署|迁移|鉴权|支付|并行|评审|审查|\b(?:deploy|security|migrate|review)\b/i.test(words)) return false;
  if (!/(?:运行|执行|验收命令|\brun\b)\s*[:：]?\s*`?(?:node\s+--test|pytest\b|npm\s+test|go\s+test|cargo\s+test)/i.test(words)) return false;
  return paths.length > 0 && new Set(paths.map(p => p.raw)).size <= 2 && /修改|改成|新建|修复|更新|\b(?:change|update|edit|create|fix)\b/i.test(words);
}

/** Keep test files out of the implementation and documentation responsibilities. */
function kindOf(path: string): ExpertDeliverable['kind'] {
  if (/(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.|(?:^|\/)test_[^/]+\.py$/i.test(path)) return 'test';
  return /\.(?:mdx?|rst|txt)$/i.test(path) ? 'docs' : 'code';
}

/** Produce a conservative, deterministic plan. No commands are executed and no child writes are enabled. */
export function planDeliverables(input: {
  text: string; spec?: string; files?: readonly string[]; project?: string | null;
  authority?: ExpertRouteAuthority;
  profiles: readonly { name: string; tools: readonly string[]; source?: string; permission?: string }[];
}): ExpertPlan {
  const spec = input.spec?.trim() || input.text;
  const project = input.project ?? null;
  const authority = input.authority;
  const inventory = new Set(writeDomainOf(input.files ?? [], project));
  const fences = [authority?.writePaths, authority?.dataPaths, authority?.leasedPaths]
    .map(paths => new Set(writeDomainOf(paths ?? [], project)));
  const targets = new Map<string, ExpertDeliverable>();
  const reads = new Set<string>();
  const denied = new Set<string>();
  const checks = new Set<string>();
  const gaps = new Set<string>();
  let overlap = false;
  let unspecified = false;

  // Discovery prefers quoted names, but duties and list connectors follow the original order.
  const { words, paths } = pathText(spec);
  paths.sort((a, b) => a.index - b.index);
  let offset = 0, nextPath = 0;
  for (const sentence of words.split(/[。\n；;]|(?<=[a-zA-Z\uFFFC`"'”’])\.(?=\s|$)/)) {
    const original = spec.slice(offset, offset + sentence.length).trim();
    const subject = /正文必须|必须返回/.test(sentence) && /[，,]/.test(sentence);
    let listed: ExpertDeliverable['operation'] | undefined;
    let first = true;
    for (const clause of sentence.split(/[，,]/)) {
      // Each separator consumes one UTF-16 unit. Read the command and its arguments from the original.
      const start = offset;
      offset += clause.length + 1;
      const command = /(?:运行|执行|验收命令|\brun\b)\s*[:：]?\s*`?/i.exec(clause);
      const check = command && spec.slice(start + command.index + command[0].length, offset - 1).split('`')[0]!.trim();
      if (check) checks.add(check);
      if (!check && !NO_WRITE.test(clause) && /修复|修改|新建|创建|\b(?:fix|edit|create|modify)\b/i.test(clause)) unspecified = true;
      let previousCreateEnd = -1;
      const continuation = /^\s*[`"'“‘]?\uFFFC+[`"'”’]?\s*$/.test(clause) ? listed : undefined;
      listed = undefined;
      const behavior = first && subject;
      first = false;
      while (nextPath < paths.length && paths[nextPath]!.index < offset) {
        const { raw, index } = paths[nextPath++]!;
        const path = project && projectPath(raw, project);
        const before = clause.slice(0, index - start);
        const create = continuation === 'create' || CREATE.test(before) || (previousCreateEnd >= 0 && /^\s*[`"'”’]?\s*(?:和|及|、|与|and)\s*[`"'“‘]?\s*$/i.test(before.slice(previousCreateEnd)));
        previousCreateEnd = create ? before.length + raw.length : -1;
        const forbidden = NO_WRITE.test(clause);
        const change = !check && !forbidden && !READ.test(before) && (continuation || create || CHANGE.test(clause) || behavior);
        if (!path) {
          if (change) gaps.add('目标路径无法安全定位');
          continue;
        }
        const key = path.toLowerCase();
        if (forbidden) denied.add(key);
        if (!change) {
          if (inventory.has(path) && fences[1]!.has(path) && authority?.tools?.includes('read')) reads.add(path);
          else if (!forbidden && READ.test(before)) gaps.add(`${path} 缺少已验证的只读输入或数据权限`);
          continue;
        }
        const prior = targets.get(key);
        if (prior) {
          overlap = true;
          if (prior.path !== path && inventory.has(path)) gaps.add(`${path} 存在别名冲突`);
          continue;
        }
        const known = inventory.has(path);
        const operation = create ? 'create' : 'edit';
        listed = operation;
        if (known && create) {
          denied.add(key);
          gaps.add(`${path} 已存在，不能按新建覆盖`);
        }
        const kind = kindOf(path);
        targets.set(key, { path, operation, kind, behavior: original, dependsOn: [], writer: null, specialist: null });
        if (!known && !create) gaps.add(`${path} 不在可信清单且未明示新建`);
      }
    }
  }

  const deliverables = [...targets.values()];
  if (!deliverables.length && unspecified) gaps.add('尚未确定修改或新建的目标路径');
  const ordered = /先.+再|(?<!不)依赖|串行|\b(?:after|then|sequential)\b/is.test(words);
  for (const [index, item] of deliverables.entries()) {
    const { path, kind, operation } = item;
    item.dependsOn = deliverables.filter((other, i) => (ordered && i < index) ||
      (!ordered && kind === 'test' && other.kind !== 'test')).map(other => other.path);
    const tool = operation === 'edit' ? 'edit' : 'write';
    if (denied.has(path.toLowerCase()) || !fences.every(paths => paths.has(path)) || !authority?.tools?.includes(tool)) {
      gaps.add(`${path} 缺少主线写权限、工具、数据范围或有效租约`);
      continue;
    }
    if (operation === 'edit' && !inventory.has(path)) continue;
    item.writer = 'main';
    const name = { code: 'implement', test: 'test-writer', docs: 'docs' }[kind];
    const profile = input.profiles.find(p => p.name === name && p.source === 'built-in');
    if (profile?.permission !== 'ask' && profile?.tools.includes(tool)) item.specialist = name;
  }
  if (TEST_REQUEST.test(words) && !deliverables.some(d => d.kind === 'test')) gaps.add('尚未确定测试产物路径');
  const review = /高风险|独立评审|安全审计|\bhigh[- ]risk\b/i.test(words);
  const independent = /独立|并行|互不依赖|\b(?:independent|parallel)\b/i.test(words);
  const owned = project ? parseOwnedPatterns(deliverables.map(item => item.path), project) : [];
  const shared = sharedHotPatterns(owned).length > 0 || (owned.length === 2 && findOwnershipOverlap(owned.slice(0, 1), owned.slice(1)).length > 0);
  const serial = overlap || shared || ordered || deliverables.some(item => item.dependsOn.length > 0);
  const recommendation = review ? 'read-only-review' : serial ? 'serial'
    : independent && deliverables.length === 2 && deliverables.every(item => item.specialist) ? 'parallel' : 'single';
  const why = [gaps.size ? '交付范围或权限有缺口，挂起待确认' : '主线负责交付和验证，自动写者关闭'];
  if (recommendation !== 'single') why.push({
    serial: '共享写域或前后依赖，建议串行',
    parallel: '两个独立写域，建议隔离并行',
    'read-only-review': '风险或复核要求，建议独立只读评审',
  }[recommendation] + '。配对样本不足，仅记录建议');
  return { deliverables, readPaths: [...reads], checks: [...checks], topology: gaps.size ? 'blocked' : 'single',
    recommendation, gaps: [...gaps], why };
}
