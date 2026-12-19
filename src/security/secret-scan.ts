/**
 * A4: secret scanning. Writing a credential into a file, staging one for commit, or echoing a `.env` back into the
 * transcript are the three ways a key leaves the machine, so each is refused or masked by code rather than by
 * prompting.
 *
 * Detection is deliberately narrow: only unambiguous credential formats count, so ordinary code that merely names a
 * token, a password or a test fixture keeps working. A project can opt a path out with `.harness/secret-scan.json`,
 * which is itself read-only for the agent's trust model: it can silence a path, never widen what counts as a secret.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findGit, gitDirectoryArgs, pathApi } from '../platform.ts';
import { childEnv } from '../chat/child-env.ts';
import { looksLikeSecret, redact } from './policy.ts';

/** Where a project declares the paths it knows contain credentials and does not want scanned. */
export const SECRET_SCAN_CONFIG = '.harness/secret-scan.json';

export type SecretKind =
  | 'openai-key' | 'github-token' | 'aws-access-key' | 'private-key' | 'slack-token'
  | 'google-api-key' | 'stripe-key' | 'npm-token' | 'jwt' | 'basic-auth-url' | 'assigned-credential';

export type SecretFinding = {
  kind: SecretKind;
  /** 1-based line number where the credential starts. */
  line: number;
  /** A short label for the report; never the credential itself. */
  preview: string;
};

/**
 * Unambiguous credential formats. Each entry carries a preview builder that masks everything after the first few
 * characters, so a finding can be reported without ever reproducing the secret in a log, a toast or a transcript.
 */
const DETECTORS: Array<{ kind: SecretKind; pattern: RegExp; label: string }> = [
  { kind: 'openai-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}/, label: 'OpenAI 风格密钥' },
  { kind: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/, label: 'GitHub 令牌' },
  { kind: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS 访问密钥' },
  { kind: 'private-key', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/, label: '私钥' },
  { kind: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/, label: 'Slack 令牌' },
  { kind: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/, label: 'Google API 密钥' },
  { kind: 'stripe-key', pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/, label: 'Stripe 密钥' },
  { kind: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{30,}\b/, label: 'npm 令牌' },
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, label: 'JWT' },
  { kind: 'basic-auth-url', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s:@]{6,}@/, label: 'URL 内嵌口令' },
];

/** `KEY=value` assignments whose name says credential and whose value is long enough to be a real one. */
const ASSIGNED = /\b([A-Za-z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY)[A-Za-z0-9_]*)\s*[:=]\s*["']?([^\s"'#,;]{12,})/gi;
/** Values that are obviously placeholders, so a template or a doc example is not treated as a live credential. */
const PLACEHOLDER = /^(?:x{4,}|\*{4,}|\.{3,}|<[^>]*>|\$\{[^}]*\}|your[_-]?\w*|changeme|placeholder|example|redacted|redact|todo|none|null|undefined|false|true|\d+)$/i;
/**
 * An assigned value that is a property access or a call is a reference, not a credential: `config.token` and
 * `store.get()` must stay editable. A bare identifier is ambiguous, so it counts as a reference only when it reads as
 * a variable name (no digits mixed in); `API_KEY=a1b2c3d4e5f6g7h8i9j0` is a value and stays refused.
 */
const REFERENCE = /^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+|[A-Za-z_$][\w$]*\s*\(.*\)|[A-Za-z_$][A-Za-z_$]*)$/;

function preview(value: string): string {
  const head = value.slice(0, 4);
  return `${head}${'*'.repeat(Math.min(8, Math.max(4, value.length - 4)))}`;
}

/** Every credential found in `text`, one finding per line per kind. */
export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    const seen = new Set<SecretKind>();
    for (const detector of DETECTORS) {
      const match = detector.pattern.exec(line);
      if (!match || seen.has(detector.kind)) continue;
      seen.add(detector.kind);
      findings.push({ kind: detector.kind, line: index + 1, preview: `${detector.label} ${preview(match[0])}` });
    }
    ASSIGNED.lastIndex = 0;
    for (const match of line.matchAll(ASSIGNED)) {
      const value = match[2] ?? '';
      if (PLACEHOLDER.test(value) || value.includes('${') || value.startsWith('process.env') || value.startsWith('env.')) continue;
      // A bare identifier, a property access or a call is a reference to a value held elsewhere, not the value itself.
      if (REFERENCE.test(value)) continue;
      if (seen.has('assigned-credential')) continue;
      seen.add('assigned-credential');
      findings.push({ kind: 'assigned-credential', line: index + 1, preview: `${match[1]} = ${preview(value)}` });
    }
  });
  // looksLikeSecret covers the formats policy.ts already treats as credentials; keep the two in agreement.
  if (findings.length === 0 && looksLikeSecret(text)) {
    const line = lines.findIndex((row) => looksLikeSecret(row)) + 1;
    findings.push({ kind: 'assigned-credential', line: line || 1, preview: '疑似密钥' });
  }
  return findings;
}

export type SecretScanConfig = { allow: string[] };

/** The project's opt-out list; a malformed or absent file means no exceptions. */
export function secretScanConfig(project: string): SecretScanConfig {
  const file = join(project, SECRET_SCAN_CONFIG);
  try {
    if (!existsSync(file)) return { allow: [] };
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    const allow = (parsed as { allow?: unknown })?.allow;
    if (!Array.isArray(allow)) return { allow: [] };
    return { allow: allow.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length < 400) };
  } catch { return { allow: [] }; }
}

/** A path the project explicitly exempted, matched on the project-relative path so `..` cannot escape the project. */
export function isAllowedPath(project: string, target: string, config: SecretScanConfig = secretScanConfig(project)): boolean {
  const relative = pathApi.relative(project, target);
  if (!relative || relative.startsWith('..') || pathApi.isAbsolute(relative)) return false;
  const normalized = relative.split(pathApi.sep).join('/');
  return config.allow.some((entry) => {
    const pattern = entry.replace(/\\/g, '/').replace(/^\.\//, '');
    if (pattern.endsWith('/')) return normalized.startsWith(pattern);
    if (pattern.includes('*')) {
      // `**` spans directories, a single `*` stays inside one segment.
      const source = pattern.split('**').map((chunk) => chunk.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
      return new RegExp(`^${source}$`).test(normalized);
    }
    return normalized === pattern;
  });
}

export type SecretScanResult = { findings: SecretFinding[]; allowed: boolean };

/** Scan content destined for `target`; an exempted path is never scanned. */
export function scanForWrite(project: string, target: string, text: string): SecretScanResult {
  if (isAllowedPath(project, target)) return { findings: [], allowed: true };
  return { findings: scanSecrets(text), allowed: false };
}

/** A refusal message for a write, naming the kind and line but never the credential. */
export function writeRefusal(target: string, findings: readonly SecretFinding[]): string {
  const detail = findings.slice(0, 3).map((finding) => `第 ${finding.line} 行 ${finding.preview}`).join('；');
  const more = findings.length > 3 ? `（另有 ${findings.length - 3} 处）` : '';
  return `拒绝写入 ${target}：检测到疑似密钥（${detail}${more}）。`
    + `请改用环境变量或密钥管理服务；确需保留时由人工加入 ${SECRET_SCAN_CONFIG} 的 allow 列表。`;
}

/** True when the file is an environment file whose values must never be echoed back verbatim. */
export function isEnvFile(target: string): boolean {
  const name = pathApi.basename(target).toLowerCase();
  return name === '.env' || name.startsWith('.env.') || name.endsWith('.env');
}

/**
 * The files a `git add` / `git commit` command would stage, or null when the command does not stage anything.
 * Returns `[]` for `git commit -a` / `git add -A`, where the staged set has to be read from the index instead.
 */
export function stagedPathsFor(command: string): string[] | null {
  for (const segment of command.split(/\r?\n|;|&&|\|\||\||&/).map((part) => part.trim()).filter(Boolean)) {
    const list = [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
    while (list.length && (/^[A-Za-z_]\w*=/.test(list[0]!) || ['sudo', 'env', 'command', 'time', 'nohup', 'exec'].includes(list[0]!.toLowerCase()))) list.shift();
    if (!list.length || list[0]!.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '') !== 'git') continue;
    const rest = list.slice(1);
    let index = 0;
    while (index < rest.length && rest[index]!.startsWith('-')) {
      if (['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'].includes(rest[index]!)) index++;
      index++;
    }
    const sub = rest[index]?.toLowerCase();
    const args = rest.slice(index + 1);
    if (sub === 'add') {
      const paths = args.filter((arg) => !arg.startsWith('-'));
      return paths.length ? paths : [];
    }
    if (sub === 'commit') {
      const all = args.some((arg) => /^-[a-zA-Z]*a/.test(arg) || arg === '--all');
      return all ? [] : ['.'];
    }
  }
  return null;
}

export type StagedSecretReport = {
  /** Files in the index that carry a credential, with the findings for each. */
  files: Array<{ path: string; findings: SecretFinding[] }>;
};

/**
 * Scan what a `git add` / `git commit` would stage. With explicit paths the working bytes are scanned; with no paths
 * (or `-a` / `-A`) the index itself is read, so a file staged by an earlier command is still caught.
 */
export function scanStagedForCommit(project: string, command: string): StagedSecretReport | null {
  const paths = stagedPathsFor(command);
  if (paths === null) return null;
  const git = findGit();
  if (!git) return null;
  const run = (args: string[]) => execFileSync(git, [...gitDirectoryArgs(project), '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args], {
    cwd: project, encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }),
  });
  const files: StagedSecretReport['files'] = [];
  const consider = (relative: string, text: string) => {
    if (isAllowedPath(project, join(project, relative))) return;
    const findings = scanSecrets(text);
    if (findings.length) files.push({ path: relative, findings });
  };
  try {
    if (paths.length) {
      for (const raw of paths) {
        const target = pathApi.resolve(project, raw);
        const relative = pathApi.relative(project, target);
        if (!relative || relative.startsWith('..') || pathApi.isAbsolute(relative)) continue;
        if (existsSync(target) && existsSync(join(target, '.git')) === false) {
          try {
            const stat = readFileSync(target, 'utf8');
            consider(relative, stat);
            continue;
          } catch { /* a directory or an unreadable path falls through to the index listing */ }
        }
      }
      if (files.length) return { files };
    }
    // The index is the source of truth for what a commit would contain.
    const listing = run(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR', '--', '.']);
    for (const relative of listing.split('\0').filter(Boolean)) {
      let text = '';
      try { text = run(['show', `:${relative}`]); } catch { continue; }
      consider(relative, text);
    }
  } catch { return files.length ? { files } : null; }
  return files.length ? { files } : { files: [] };
}

/** A refusal message for a commit, naming files and lines but never the credentials. */
export function commitRefusal(report: StagedSecretReport): string {
  const detail = report.files.slice(0, 3).map((file) => `${file.path}（${file.findings.slice(0, 2).map((f) => `第 ${f.line} 行 ${f.preview}`).join('、')}）`).join('；');
  const more = report.files.length > 3 ? `（另有 ${report.files.length - 3} 个文件）` : '';
  return `拒绝提交：暂存区含疑似密钥（${detail}${more}）。请先 git reset 取消暂存并改用环境变量；`
    + `确需保留时由人工加入 ${SECRET_SCAN_CONFIG} 的 allow 列表。`;
}

/**
 * What a read of an environment file may show. Keys stay visible so the model can see which variables exist; every
 * value is replaced, so no credential enters the transcript even when the file already holds a real one.
 */
export function maskEnvValues(text: string): string {
  return text.split(/\r?\n/).map((line) => {
    if (/^\s*#/.test(line) || !line.includes('=')) return redact(line);
    const index = line.indexOf('=');
    const key = line.slice(0, index);
    const value = line.slice(index + 1).trim();
    if (value === '' || /^(?:["']?)(?:\$\{[^}]*\}|(?:%[A-Za-z_]+%))(?:["']?)$/.test(value)) return line;
    return `${key}=[已隐藏：环境变量值]`;
  }).join('\n');
}
