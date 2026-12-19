/**
 * Child process environments. Every process this backend starts gets its environment from here, so a tool cannot
 * pick up a temp directory, cache or git home that points at the system drive, and so no provider secret leaks
 * into a child that has no business seeing it.
 *
 * Two shapes:
 *  - `minimalChildEnv` builds a from-scratch environment for a sandboxed child (hook workers, language servers,
 *    MCP servers, rtk). It never copies the parent environment, so it cannot leak anything; callers add what the
 *    child genuinely needs.
 *  - `childEnv` derives from an explicit base environment and then forces the temp and cache locations.
 *
 * The forced values are always F-drive locations under the data root, even when the parent has no TEMP/TMP at all.
 */
import { mkdirSync } from 'node:fs';
import { isWindows, pathApi } from '../platform.ts';
import { cacheRoot, scratchRoot } from '../security/write-roots.ts';

/** Variables that must never reach a child: they carry provider credentials and desktop session state. */
const SECRET_KEY = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|SESSION|COOKIE)(?:_|$)/i;
const SECRET_NAME = /^(?:ANTHROPIC|OPENAI|OPENROUTER|MINIMAX|MAGPIE|DEEPSEEK|QWEN|GLM|KIMI|GEMINI|GOOGLE|AZURE|AWS|GITHUB|GITLAB|SLACK|DISCORD|TELEGRAM)[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)$/;

/** True for variables whose value is a credential rather than configuration. */
export function isSecretEnvKey(key: string): boolean {
  return SECRET_KEY.test(key) || SECRET_NAME.test(key);
}

/** Cache and home locations every child is forced onto, under the harness root. */
function cacheLayout(): Record<string, string> {
  const cache = cacheRoot();
  const tmp = scratchRoot();
  return {
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    npm_config_cache: pathApi.join(cache, 'npm'),
    PIP_CACHE_DIR: pathApi.join(cache, 'pip'),
    UV_CACHE_DIR: pathApi.join(cache, 'uv'),
    XDG_CACHE_HOME: pathApi.join(cache, 'xdg'),
    HF_HOME: pathApi.join(cache, 'huggingface'),
    CARGO_HOME: pathApi.join(cache, 'cargo'),
    GOCACHE: pathApi.join(cache, 'go-build'),
    PLAYWRIGHT_BROWSERS_PATH: pathApi.join(cache, 'ms-playwright'),
    PUPPETEER_CACHE_DIR: pathApi.join(cache, 'puppeteer'),
    COREPACK_HOME: pathApi.join(cache, 'corepack'),
    YARN_CACHE_FOLDER: pathApi.join(cache, 'yarn'),
    ELECTRON_CACHE: pathApi.join(cache, 'electron'),
    ELECTRON_BUILDER_CACHE: pathApi.join(cache, 'electron-builder'),
  };
}

/** Create the directories a child environment points at; best effort, never throws into a spawn path. */
function ensureDirectories(env: Record<string, string>): void {
  const dirs = new Set<string>();
  for (const key of ['TEMP', 'npm_config_cache', 'PIP_CACHE_DIR', 'UV_CACHE_DIR', 'XDG_CACHE_HOME', 'HF_HOME', 'CARGO_HOME', 'GOCACHE',
    'PLAYWRIGHT_BROWSERS_PATH', 'PUPPETEER_CACHE_DIR', 'COREPACK_HOME', 'YARN_CACHE_FOLDER', 'ELECTRON_CACHE', 'ELECTRON_BUILDER_CACHE']) {
    const value = env[key];
    if (value && pathApi.isAbsolute(value)) dirs.add(value);
  }
  for (const dir of dirs) { try { mkdirSync(dir, { recursive: true }); } catch { /* a read-only cache only slows the child down */ } }
}

/**
 * A from-scratch environment for a sandboxed child. It contains the OS variables a process cannot start without
 * and the forced F-drive temp and cache locations, plus `extra`. Nothing else is inherited.
 */
export function minimalChildEnv(extra: Record<string, string | undefined> = {}, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of isWindows ? ['SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'] : ['LANG', 'LC_ALL']) {
    const value = env[key];
    if (value) out[key] = value;
  }
  Object.assign(out, cacheLayout(), filterDefined(extra));
  ensureDirectories(out as Record<string, string>);
  return out;
}

/**
 * The parent environment (or `base`) with every secret removed and the temp and cache locations forced.
 * Use this where a child genuinely needs PATH or tool discovery, such as the model-facing shell.
 */
export function childEnv(base: NodeJS.ProcessEnv = process.env, extra: Record<string, string | undefined> = {}, options: { keepSecrets?: readonly string[] } = {}): NodeJS.ProcessEnv {
  const keep = new Set(options.keepSecrets ?? []);
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (isSecretEnvKey(key) && !keep.has(key)) continue;
    out[key] = value;
  }
  Object.assign(out, cacheLayout(), filterDefined(extra));
  ensureDirectories(out as Record<string, string>);
  return out;
}

/** The forced temp and cache layout on its own, for tests and for `doctor`. */
export function forcedCacheEnv(): Record<string, string> {
  return cacheLayout();
}

function filterDefined(extra: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) out[key] = value;
  return out;
}
