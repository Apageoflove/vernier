/**
 * A3: the human merge gate. Merging into a protected branch and rewriting published history are the two operations
 * an agent must never perform on its own authority, so they are refused unless a human issues a one-time token.
 *
 * A token binds three things: the exact command text, the repository HEAD it was approved for, and the project. Change
 * any of them and the token no longer matches. It is single use, it expires, and it is only as good as the secret the
 * process was started with, so a model that can read this file cannot mint one.
 *
 * Reading is never affected: `git status`, `git log`, `git diff` and every other query stay outside this gate.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { findGit, gitDirectoryArgs, pathKey } from '../platform.ts';
import { childEnv } from './child-env.ts';

/** How long an issued token stays usable. */
export const MERGE_TOKEN_TTL_MS = 5 * 60 * 1000;

/** Branches a merge must never land on without a human token. */
const DEFAULT_PROTECTED = ['main', 'master', 'develop', 'trunk', 'release', 'production', 'prod'];

const GIT_VALUE_FLAGS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const WRAPPERS = new Set(['sudo', 'env', 'command', 'time', 'nohup', 'exec', '&', '.', '{', '(', '!']);
const CD = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd']);

/** The secret a human operator starts the process with; without it no token can be issued or verified. */
const startupSecret = process.env.HARNESS_MERGE_APPROVAL_SECRET?.trim() || '';
delete process.env.HARNESS_MERGE_APPROVAL_SECRET;
let secret = startupSecret;

/** Test seam: point the gate at another secret, or clear it to prove the gate stays closed without one. */
export function setApprovalSecretForTests(value: string): void {
  secret = value;
}

/** True when this process can issue and verify tokens at all. */
export function hasApprovalSecret(): boolean {
  return secret !== '';
}

/** Branches treated as protected; HARNESS_PROTECTED_BRANCHES overrides the defaults. */
export function protectedBranchNames(): Set<string> {
  const configured = process.env.HARNESS_PROTECTED_BRANCHES?.split(',').map((name) => name.trim()).filter(Boolean);
  return new Set((configured?.length ? configured : DEFAULT_PROTECTED).map((name) => name.toLowerCase()));
}

/** A bare command name the way git is invoked on this platform. */
function bare(token: string): string {
  const base = token.replace(/\\/g, '/').split('/').pop() ?? token;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|com)$/, '');
}

function segments(command: string): string[] {
  return command.split(/\r?\n|;|&&|\|\||\||(?<![>&\d])&(?![>&])/).map((part) => part.trim()).filter(Boolean);
}

function tokens(segment: string): string[] {
  return [...segment.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
}

/** The git subcommand and the arguments after it, skipping global flags that take a value. */
function gitSubcommand(args: readonly string[]): { name: string; rest: string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (GIT_VALUE_FLAGS.has(arg)) { i++; continue; }
    if (arg.startsWith('-')) continue;
    return { name: arg.toLowerCase(), rest: args.slice(i + 1) };
  }
  return null;
}

/** True when the arguments name a protected branch, including `origin/main` and `refs/heads/main` spellings. */
function namesProtectedBranch(rest: readonly string[]): boolean {
  const protectedNames = protectedBranchNames();
  for (const arg of rest) {
    if (arg.startsWith('-')) continue;
    const tail = arg.replace(/^refs\/heads\//, '').split('/').pop()?.toLowerCase() ?? '';
    if (protectedNames.has(tail)) return true;
  }
  return false;
}

export type MergeActionKind = 'merge' | 'rebase' | 'cherry-pick' | 'pull' | 'push' | 'branch-delete' | 'tag-force';

export type MergeAction = {
  kind: MergeActionKind;
  /** The segment of the command that triggers the gate, for the approval card. */
  segment: string;
  /** Why the gate applies. */
  why: string;
};

function actionFor(name: string, rest: readonly string[], segment: string, currentBranch: string | null): MergeAction | null {
  const protectedNames = protectedBranchNames();
  const onProtected = currentBranch !== null && protectedNames.has(currentBranch.toLowerCase());
  const namesProtected = namesProtectedBranch(rest);
  switch (name) {
    case 'merge':
      return onProtected || namesProtected
        ? { kind: 'merge', segment, why: '合并到受保护分支' } : null;
    case 'rebase':
      return onProtected || namesProtected
        ? { kind: 'rebase', segment, why: '变基到受保护分支' } : null;
    case 'cherry-pick':
      return onProtected || namesProtected
        ? { kind: 'cherry-pick', segment, why: '拣选提交到受保护分支' } : null;
    case 'pull':
      return onProtected || namesProtectedBranch([rest[0] ?? ''])
        ? { kind: 'pull', segment, why: '拉取并合并到受保护分支' } : null;
    case 'push':
      // A dry run reports what would happen and changes nothing, so it is not a rewrite of published history.
      return rest.some((arg) => arg === '--dry-run' || arg === '-n')
        ? null : { kind: 'push', segment, why: '推送已发布的历史' };
    case 'branch':
      return rest.some((arg) => /^-[a-zA-Z]*D/.test(arg))
        || (rest.some((arg) => arg === '--delete' || /^-[a-zA-Z]*d/.test(arg)) && rest.some((arg) => arg === '--force' || /^-[a-zA-Z]*f/.test(arg)))
        ? { kind: 'branch-delete', segment, why: '强制删除分支' } : null;
    case 'tag':
      return rest.some((arg) => arg === '--force' || /^-[a-zA-Z]*f/.test(arg))
        ? { kind: 'tag-force', segment, why: '强制改写标签' } : null;
    default:
      return null;
  }
}

/** The branch HEAD points at, or null when the project is not a repository or HEAD is detached. */
export function currentBranch(project: string): string | null {
  const git = findGit();
  if (!git) return null;
  try {
    const out = execFileSync(git, [...gitDirectoryArgs(project), 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd: project, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }),
    });
    const name = out.trim();
    return name || null;
  } catch { return null; }
}

/** The commit HEAD points at, or null when the project is not a repository or has no commit yet. */
export function currentHead(project: string): string | null {
  const git = findGit();
  if (!git) return null;
  try {
    const out = execFileSync(git, [...gitDirectoryArgs(project), 'rev-parse', '--verify', 'HEAD'], {
      cwd: project, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }),
    });
    const hash = out.trim();
    return /^[a-f0-9]{40,64}$/.test(hash) ? hash : null;
  } catch { return null; }
}

/** The guarded action a command performs, or null when the command is not gated. */
export function guardedMergeAction(command: string, project: string): MergeAction | null {
  let branch: string | null | undefined;
  for (const segment of segments(command)) {
    const list = tokens(segment);
    while (list.length && (WRAPPERS.has(list[0]!.toLowerCase()) || /^[A-Za-z_]\w*=/.test(list[0]!))) list.shift();
    if (list.length === 0) continue;
    const name = bare(list[0]!);
    const rest = list.slice(1);
    if (CD.has(name)) continue;
    if (name !== 'git') continue;
    const sub = gitSubcommand(rest);
    if (!sub) continue;
    // Only undefined means unprobed. A detached HEAD also counts as this scan's one lookup.
    if (branch === undefined) branch = currentBranch(project);
    const action = actionFor(sub.name, sub.rest, segment, branch);
    if (action) return action;
  }
  return null;
}

/** What a token is bound to. Changing any part changes the binding. */
function binding(command: string, head: string, project: string): string {
  return createHash('sha256').update(JSON.stringify([command, head, project])).digest('hex');
}

function sign(payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export type MergeTokenInput = { command: string; head: string; project: string; now?: number };

/**
 * Issue a token for one exact command at one exact HEAD. Requires the operator secret; without it no token exists,
 * which means the gate stays closed rather than opening for everyone.
 */
export function issueMergeToken(input: MergeTokenInput): string {
  if (!secret) throw new Error('未配置 HARNESS_MERGE_APPROVAL_SECRET，无法签发合并批准令牌');
  const now = input.now ?? Date.now();
  const bound = binding(input.command, input.head, input.project);
  const expiresAt = now + MERGE_TOKEN_TTL_MS;
  const nonce = randomBytes(16).toString('hex');
  return `${bound}.${expiresAt}.${nonce}.${sign(`${bound}.${expiresAt}.${nonce}`)}`;
}

export type MergeGuardInput = {
  command: string;
  project: string;
  /** The repository HEAD the command would run against. */
  head: string;
  /** The permission mode in force. Recorded for the reason text only: no mode opens this gate. */
  mode?: string;
  /** The token a human issued for this command. */
  token?: string;
  now?: number;
};

export type MergeGuardVerdict = { decision: 'deny'; reason: string; action: MergeAction };

/** Tokens already spent; a token is single use for the life of the process. */
const spent = new Set<string>();

/**
 * Null when the command may run, otherwise why it is refused. The gate is absolute: no permission mode, no allowlist
 * and no session grant opens it, only a matching one-time token.
 */
export function mergeGuardVerdict(input: MergeGuardInput): MergeGuardVerdict | null {
  const action = guardedMergeAction(input.command, input.project);
  if (!action) return null;
  const now = input.now ?? Date.now();
  const refused = (reason: string): MergeGuardVerdict => ({ decision: 'deny', reason: `${action.why}需要人类批准令牌：${reason}`, action });

  const token = input.token?.trim();
  if (!token) return refused('未提供令牌');
  const parts = token.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^[a-f0-9]+$/.test(part))) return refused('令牌格式无效');
  const [bound, expires, nonce, signature] = parts as [string, string, string, string];
  if (!secret) return refused('本进程没有签发令牌的密钥');
  const expected = sign(`${bound}.${expires}.${nonce}`);
  const given = Buffer.from(signature, 'hex');
  const wanted = Buffer.from(expected, 'hex');
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return refused('令牌签名无效');
  if (!Number.isSafeInteger(Number(expires)) || now > Number(expires)) return refused('令牌已过期');
  if (bound !== binding(input.command, input.head, input.project)) return refused('令牌与本次命令、HEAD 或项目不匹配');
  if (spent.has(token)) return refused('令牌已使用（一次性）');
  spent.add(token);
  return null;
}

export type MergeApprovalRequest = { action: MergeAction; summary: string; token: string; expiresAt: number };

/** What the operator is shown before approving, plus the token to hand back once they do. */
export function approveMerge(input: MergeTokenInput): MergeApprovalRequest {
  const action = guardedMergeAction(input.command, input.project);
  if (!action) throw new Error('这条命令不受合并闸门约束');
  const now = input.now ?? Date.now();
  return {
    action,
    summary: `${action.why}：${action.segment}（HEAD ${input.head.slice(0, 12)}）`,
    token: issueMergeToken({ ...input, now }),
    expiresAt: now + MERGE_TOKEN_TTL_MS,
  };
}

/**
 * The gate as the tool layer calls it: read HEAD from the project itself, then decide. Null when the command may run.
 * A guarded action in a repository with no commit yet has no HEAD to bind a token to, so it stays closed.
 */
export function mergeGuardForToolCall(input: { command: string; project: string; token?: string; mode?: string }): MergeGuardVerdict | null {
  const action = guardedMergeAction(input.command, input.project);
  if (!action) return null;
  const head = currentHead(input.project);
  if (!head) return { decision: 'deny', reason: `${action.why}需要人类批准令牌：无法确认当前 HEAD，闸门保持关闭`, action };
  return mergeGuardVerdict({ command: input.command, project: input.project, head, mode: input.mode ?? 'ask', token: input.token });
}

/** The request an operator needs to approve this exact command: what it does, and the token that unlocks it. */
export function mergeApprovalRequestFor(command: string, project: string): MergeApprovalRequest | null {
  if (!guardedMergeAction(command, project)) return null;
  const head = currentHead(project);
  if (!head) return null;
  return approveMerge({ command, head, project });
}

/** True when the operator presented the secret this process was started with. */
export function approvalSecretMatches(candidate: unknown): boolean {
  if (!secret || typeof candidate !== 'string' || !candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Issue a token for the operator. The presented secret must match the one the process started with, so an endpoint
 * that returns tokens cannot be used by the agent itself: the secret never reaches the agent's environment.
 */
export function issueTokenForOperator(input: { command: string; project: string; secret: unknown }): MergeApprovalRequest | null {
  if (!approvalSecretMatches(input.secret)) throw new Error('合并批准密钥不正确');
  return mergeApprovalRequestFor(input.command, input.project);
}

/** Test helper: forget every spent token and the process secret. */
export function resetMergeGuardForTests(): void {
  spent.clear();
}

/** A constant-time comparison helper kept for callers that compare two bindings themselves. */
export function sameBinding(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A fresh secret for a process that has none, exported so an operator can start one with it. */
export function generateApprovalSecret(): string {
  return randomBytes(32).toString('hex');
}
