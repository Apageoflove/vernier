/** File ownership for writer subagents: owned path patterns, overlap checks between parallel writers, and shared hot files. */
import { isAbsolute, resolve } from "node:path";

export type OwnedPattern = { raw: string; normalized: string; regex: RegExp; prefix: string; glob: boolean };

const caseInsensitive = process.platform === "win32";
const WILDCARD = /[*?[{]/u;

/** Basenames several slices tend to touch; only one writer may own them at a time. */
const SHARED_HOT_NAMES = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", "bun.lockb", "bun.lock",
  "cargo.toml", "cargo.lock", "go.mod", "go.sum", "pyproject.toml", "poetry.lock", "uv.lock", "pipfile", "pipfile.lock", "requirements.txt",
  "gemfile", "gemfile.lock", "composer.json", "composer.lock", "pom.xml", "build.gradle", "build.gradle.kts", "tsconfig.json",
]);
const SHARED_HOT_DIRS = /(^|\/)(migrations?|db\/migrate)(\/|$)/u;

function normalizePath(value: string): string {
  const slashed = value.replace(/\\/gu, "/").replace(/\/+/gu, "/").replace(/\/$/u, "");
  return caseInsensitive ? slashed.toLowerCase() : slashed;
}

function escapeRegex(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
}

function globToRegex(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") { index += 1; source += "(?:.*/)?"; } else source += ".*";
      } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else source += escapeRegex(char);
  }
  return new RegExp(`^${source}$`, "u");
}

/** Resolve one owned path or glob against the working directory. A plain directory path owns everything below it. */
export function parseOwnedPattern(raw: string, cwd: string): OwnedPattern {
  const trimmed = raw.trim();
  const absolute = isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/u.test(trimmed) ? trimmed : resolve(cwd, trimmed);
  const slashed = absolute.replace(/\\/gu, "/");
  const wild = slashed.search(WILDCARD);
  if (wild < 0) {
    const normalized = normalizePath(resolve(absolute));
    return { raw: trimmed, normalized, regex: new RegExp(`^${escapeRegex(normalized)}(?:/.*)?$`, "u"), prefix: normalized, glob: false };
  }
  const cut = slashed.lastIndexOf("/", wild);
  const prefix = normalizePath(resolve(slashed.slice(0, cut) || "/"));
  const rest = slashed.slice(cut + 1);
  const normalized = `${prefix}/${caseInsensitive ? rest.toLowerCase() : rest}`;
  return { raw: trimmed, normalized, regex: globToRegex(normalized), prefix, glob: true };
}

export function parseOwnedPatterns(raw: readonly string[], cwd: string): OwnedPattern[] {
  return raw.map((item) => item.trim()).filter(Boolean).map((item) => parseOwnedPattern(item, cwd));
}

/** Whether an absolute path falls inside any owned pattern. */
export function ownsPath(patterns: readonly OwnedPattern[], path: string): boolean {
  const target = normalizePath(resolve(path));
  return patterns.some((pattern) => pattern.regex.test(target));
}

function within(parent: string, child: string): boolean {
  return parent === "" || child === parent || child.startsWith(`${parent}/`);
}

/** A plain claim includes descendants. Check whether it can be a directory on the way to a glob match. */
function overlapsTree(glob: OwnedPattern, tree: string): boolean {
  if (within(tree, glob.prefix) || glob.regex.test(tree)) return true;
  if (!within(glob.prefix, tree)) return false;
  const pattern = glob.normalized;
  for (let i = glob.prefix.length + 1; i < pattern.length; i++) {
    if (pattern[i] === '/' && globToRegex(pattern.slice(0, i)).test(tree)) return true;
    // A globstar can consume a directory boundary even inside a segment.
    if (pattern.startsWith('**', i) && globToRegex(pattern.slice(0, i + 2)).test(tree)) return true;
  }
  return false;
}

/** Conservative overlap test: two globs overlap when one static prefix contains the other. */
function overlaps(a: OwnedPattern, b: OwnedPattern): boolean {
  if (!a.glob && !b.glob) return within(a.normalized, b.normalized) || within(b.normalized, a.normalized);
  if (!a.glob) return overlapsTree(b, a.normalized);
  if (!b.glob) return overlapsTree(a, b.normalized);
  return within(a.prefix, b.prefix) || within(b.prefix, a.prefix);
}

/** Pairs of patterns from two ownership lists that may name the same file. */
export function findOwnershipOverlap(a: readonly OwnedPattern[], b: readonly OwnedPattern[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const left of a) for (const right of b) if (overlaps(left, right)) pairs.push([left.raw, right.raw]);
  return pairs;
}

/** Owned patterns that name or can match a shared hot file (manifests, lockfiles, migrations). */
export function sharedHotPatterns(patterns: readonly OwnedPattern[]): string[] {
  return patterns.filter((pattern) => {
    if (SHARED_HOT_DIRS.test(pattern.normalized)) return true;
    const base = pattern.normalized.slice(pattern.normalized.lastIndexOf("/") + 1);
    if (!pattern.glob) return SHARED_HOT_NAMES.has(base.toLowerCase());
    if (pattern.normalized.endsWith("/**")) return false;
    return [...SHARED_HOT_NAMES].some((name) => pattern.regex.test(`${pattern.prefix}/${name}`));
  }).map((pattern) => pattern.raw);
}
