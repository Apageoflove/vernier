/** Locate the media toolchain of the video suite: HyperFrames, ffmpeg/ffprobe, the media Python venv and the Whisper model. */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { dataRoot, isWindows } from '../platform.ts';

export type MediaToolSource = 'env' | 'data-root' | 'path' | 'known';
export type FoundTool = { path: string; source: MediaToolSource };

export type MediaTools = {
  /** bin/hyperframes.mjs, run with `node`. */
  hyperframes: FoundTool | null;
  /** Directory that holds node_modules/hyperframes (and usually node_modules/gsap). */
  hyperframesHome: string | null;
  /** Node that runs the CLI: the backend's own executable. */
  node: string;
  ffmpeg: FoundTool | null;
  ffprobe: FoundTool | null;
  /** Python of the media venv (faster-whisper, RapidOCR, auto-editor, scenedetect). */
  python: FoundTool | null;
  /** faster-whisper model directory (contains model.bin). */
  whisperModel: FoundTool | null;
  /** gsap.min.js to copy into compositions so renders never fetch from a CDN. */
  gsap: string | null;
  /** Root for npm, pip, HF, Chrome and HyperFrames caches; null when none exists. */
  cacheRoot: string | null;
  /** Chinese description of every missing tool and how to provide it. */
  missing: string[];
};

export type DiscoverOptions = {
  env?: NodeJS.ProcessEnv;
  /** Data root; defaults to platform dataRoot(). */
  dataRoot?: string;
  /** Machine-specific fallbacks checked last; defaults to this machine's known install locations. */
  known?: Partial<Record<'hyperframes' | 'ffmpeg' | 'python' | 'whisperModel' | 'cache', string[]>>;
  exists?: (path: string) => boolean;
  node?: string;
};

const exe = (name: string) => (isWindows ? `${name}.exe` : name);
const WHISPER_NAMES = ['faster-whisper-large-v3', 'faster-whisper-large-v3-turbo'];

/** Install locations on the original development machine; other machines rely on env vars, the data root or PATH. */
export const KNOWN_MEDIA_PATHS = {
  hyperframes: ['F:/harness/tools/hyperframes', 'E:/agent/OpenMontage'],
  ffmpeg: ['E:/Tools/ffmpeg/ffmpeg-9.0.2-essentials_build/bin', 'E:/Tools/ffmpeg/bin'],
  python: ['F:/harness/tools/venv-media'],
  whisperModel: WHISPER_NAMES.map((name) => `F:/harness/cache/models/${name}`),
  cache: ['F:/harness/cache'],
};

function isFile(path: string, exists: (p: string) => boolean): boolean {
  if (!exists(path)) return false;
  // An injected exists() (tests) may name paths that are not on disk; trust it when stat cannot answer.
  try { return statSync(path).isFile(); } catch { return true; }
}

/** bin/hyperframes.mjs below an install dir, a package dir, a .bin shim or the mjs itself. */
function hyperframesEntry(candidate: string, exists: (p: string) => boolean): string | null {
  const path = resolve(candidate);
  if (/hyperframes\.mjs$/i.test(path)) return exists(path) ? path : null;
  const shim = /[\\/]node_modules[\\/]\.bin[\\/]hyperframes(\.cmd|\.ps1)?$/i.exec(path);
  const tries = shim
    ? [join(dirname(path), '..', 'hyperframes', 'bin', 'hyperframes.mjs')]
    : [join(path, 'node_modules', 'hyperframes', 'bin', 'hyperframes.mjs'), join(path, 'bin', 'hyperframes.mjs')];
  return tries.map((p) => resolve(p)).find((p) => exists(p)) ?? null;
}

function ffmpegEntry(candidate: string, exists: (p: string) => boolean): string | null {
  const path = resolve(candidate);
  if (/ffmpeg(\.exe)?$/i.test(path) && isFile(path, exists)) return path;
  const inDir = join(path, exe('ffmpeg'));
  if (exists(inDir)) return inDir;
  const inBin = join(path, 'bin', exe('ffmpeg'));
  return exists(inBin) ? inBin : null;
}

function pythonEntry(candidate: string, exists: (p: string) => boolean): string | null {
  const path = resolve(candidate);
  if (/python(3)?(\.exe)?$/i.test(path) && isFile(path, exists)) return path;
  const tries = isWindows ? [join(path, 'Scripts', 'python.exe'), join(path, 'python.exe')] : [join(path, 'bin', 'python'), join(path, 'bin', 'python3')];
  return tries.find((p) => exists(p)) ?? null;
}

function whisperEntry(candidate: string, exists: (p: string) => boolean): string | null {
  const path = resolve(candidate);
  if (exists(join(path, 'model.bin'))) return path;
  for (const name of WHISPER_NAMES) if (exists(join(path, name, 'model.bin'))) return join(path, name);
  return null;
}

/** A venv python on PATH counts only when faster-whisper is installed next to it, so a bare system Python never shadows the media venv. */
function venvHasWhisper(python: string, exists: (p: string) => boolean): boolean {
  const root = dirname(dirname(python));
  if (isWindows) return exists(join(root, 'Lib', 'site-packages', 'faster_whisper'));
  try {
    const lib = join(root, 'lib');
    return readdirSync(lib).some((dir) => exists(join(lib, dir, 'site-packages', 'faster_whisper')));
  } catch { return false; }
}

function onPath(names: string[], env: NodeJS.ProcessEnv, exists: (p: string) => boolean): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) for (const name of names) {
    const path = join(dir, name);
    if (exists(path)) return path;
  }
  return null;
}

/** Find each tool by env var, then the data root's tools/ (and the folder next to the data root), then PATH, then known local paths. */
export function discoverMediaTools(options: DiscoverOptions = {}): MediaTools {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const root = resolve(options.dataRoot ?? dataRoot(env));
  const known = { ...KNOWN_MEDIA_PATHS, ...(options.known ?? {}) };
  const toolDirs = [join(root, 'tools'), join(dirname(root), 'tools')];
  const cacheDirs = [join(root, 'cache'), join(dirname(root), 'cache')];

  const pick = (
    envName: string,
    entry: (candidate: string, exists: (p: string) => boolean) => string | null,
    rootCandidates: string[],
    pathLookup: () => string | null,
    knownCandidates: string[],
  ): FoundTool | null => {
    const fromEnv = env[envName]?.trim();
    if (fromEnv) { const hit = entry(fromEnv, exists); if (hit) return { path: hit, source: 'env' }; }
    for (const c of rootCandidates) { const hit = entry(c, exists); if (hit) return { path: hit, source: 'data-root' }; }
    const viaPath = pathLookup();
    if (viaPath) { const hit = entry(viaPath, exists); if (hit) return { path: hit, source: 'path' }; }
    for (const c of knownCandidates) { const hit = entry(c, exists); if (hit) return { path: hit, source: 'known' }; }
    return null;
  };

  const hyperframes = pick('HARNESS_HYPERFRAMES', hyperframesEntry, toolDirs.map((d) => join(d, 'hyperframes')),
    () => onPath(isWindows ? ['hyperframes.cmd', 'hyperframes'] : ['hyperframes'], env, exists), known.hyperframes ?? []);
  const ffmpeg = pick('HARNESS_FFMPEG', ffmpegEntry, toolDirs.flatMap((d) => [join(d, 'ffmpeg', 'bin'), join(d, 'ffmpeg')]),
    () => { const hit = onPath([exe('ffmpeg')], env, exists); return hit; }, known.ffmpeg ?? []);
  const python = pick('HARNESS_MEDIA_PYTHON', pythonEntry, toolDirs.map((d) => join(d, 'venv-media')),
    () => { const hit = onPath(isWindows ? ['python.exe'] : ['python3', 'python'], env, exists); return hit && venvHasWhisper(hit, exists) ? hit : null; },
    known.python ?? []);
  const whisperModel = pick('HARNESS_WHISPER_MODEL', whisperEntry, cacheDirs.map((d) => join(d, 'models')), () => null, known.whisperModel ?? []);

  let ffprobe: FoundTool | null = null;
  if (ffmpeg) {
    const sibling = join(dirname(ffmpeg.path), exe('ffprobe'));
    if (exists(sibling)) ffprobe = { path: sibling, source: ffmpeg.source };
  }
  if (!ffprobe) { const hit = onPath([exe('ffprobe')], env, exists); if (hit) ffprobe = { path: hit, source: 'path' }; }

  // .../<home>/node_modules/hyperframes/bin/hyperframes.mjs
  const hyperframesHome = hyperframes ? resolve(dirname(hyperframes.path), '..', '..', '..') : null;
  const gsapCandidates = hyperframesHome
    ? [join(hyperframesHome, 'node_modules', 'gsap', 'dist', 'gsap.min.js'), resolve(dirname(hyperframes!.path), '..', 'node_modules', 'gsap', 'dist', 'gsap.min.js')]
    : [];
  const gsap = gsapCandidates.find((p) => exists(p)) ?? null;
  const cacheEnv = env.HARNESS_MEDIA_CACHE?.trim();
  const cacheRoot = [...(cacheEnv ? [cacheEnv] : []), ...cacheDirs, ...(known.cache ?? [])].map((p) => resolve(p)).find((p) => exists(p)) ?? null;

  const missing: string[] = [];
  const toolsDir = join(dirname(root), 'tools');
  if (!hyperframes) missing.push(`缺少 HyperFrames：设置 HARNESS_HYPERFRAMES 指向安装目录，或在 ${join(toolsDir, 'hyperframes')} 里运行 npm i hyperframes gsap --registry=https://registry.npmmirror.com`);
  else if (!gsap) missing.push(`缺少 gsap：在 ${hyperframesHome} 里运行 npm i gsap --registry=https://registry.npmmirror.com（渲染时不能从 CDN 加载）`);
  if (!ffmpeg) missing.push('缺少 ffmpeg：设置 HARNESS_FFMPEG 指向 ffmpeg 可执行文件或其 bin 目录，或把它加入 PATH');
  else if (!ffprobe) missing.push(`缺少 ffprobe：应与 ffmpeg 放在同一目录（${dirname(ffmpeg.path)}）`);
  if (!python) missing.push(`缺少媒体 Python 环境：设置 HARNESS_MEDIA_PYTHON 指向装有 faster-whisper 的 venv，或在 ${join(toolsDir, 'venv-media')} 创建它`);
  if (!whisperModel) missing.push('缺少 Whisper 模型：设置 HARNESS_WHISPER_MODEL 指向 faster-whisper-large-v3 目录（内含 model.bin）；没有语音的视频可以不装');
  return { hyperframes, hyperframesHome, node: options.node ?? process.execPath, ffmpeg, ffprobe, python, whisperModel, gsap, cacheRoot, missing };
}

const SOURCE_LABEL: Record<MediaToolSource, string> = { env: '环境变量', 'data-root': '数据目录', path: 'PATH', known: '本机已知路径' };

/** Chinese status lines for the settings page, diagnostics and the agents' environment section. */
export function describeMediaTools(tools: MediaTools): string[] {
  const line = (label: string, tool: FoundTool | null) => (tool ? `${label}：${tool.path}（来源：${SOURCE_LABEL[tool.source]}）` : null);
  return [
    line('HyperFrames CLI', tools.hyperframes), line('ffmpeg', tools.ffmpeg), line('ffprobe', tools.ffprobe),
    line('媒体 Python', tools.python), line('Whisper 模型', tools.whisperModel),
    ...(tools.gsap ? [`gsap：${tools.gsap}`] : []),
    ...tools.missing,
  ].filter((item): item is string => Boolean(item));
}

/** Cache and temp variables every media command needs so nothing lands on the system drive. */
export function mediaEnv(tools: MediaTools): Record<string, string> {
  if (!tools.cacheRoot) return {};
  const c = tools.cacheRoot;
  const tmp = join(dirname(c), 'tmp');
  return {
    TEMP: tmp, TMP: tmp, PIP_CACHE_DIR: join(c, 'pip'), HF_HOME: join(c, 'hf'), XDG_CACHE_HOME: join(c, 'xdg'), TORCH_HOME: join(c, 'torch'),
    npm_config_cache: join(c, 'npm'), PUPPETEER_CACHE_DIR: join(c, 'puppeteer'), UV_CACHE_DIR: join(c, 'uv'),
    HYPERFRAMES_CACHE_DIR: join(c, 'hyperframes'), HYPERFRAMES_EXTRACT_CACHE_DIR: join(c, 'hyperframes', 'extract'),
    HYPERFRAMES_FONT_CACHE_DIR: join(c, 'hyperframes', 'fonts'), HYPERFRAMES_SKIP_SKILLS: '1', DO_NOT_TRACK: '1',
  };
}

/** Fill unset cache variables of this process so shells started by agents inherit them; returns the names it set. */
export function applyMediaEnv(tools: MediaTools, env: NodeJS.ProcessEnv = process.env): string[] {
  const set: string[] = [];
  for (const [name, value] of Object.entries(mediaEnv(tools))) {
    // TEMP/TMP stay as the host configured them; only tool caches are filled in.
    if (name === 'TEMP' || name === 'TMP') continue;
    if (!env[name]?.trim()) { env[name] = value; set.push(name); }
  }
  // HyperFrames looks for ffmpeg on PATH when it encodes.
  if (tools.ffmpeg) {
    const bin = dirname(tools.ffmpeg.path);
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const parts = (env[key] ?? '').split(delimiter);
    if (!parts.some((p) => resolve(p || '.') === bin)) { env[key] = [bin, ...parts.filter(Boolean)].join(delimiter); set.push(key); }
  }
  return set;
}

/** PowerShell prefix that sets the media environment for one command. */
export function powershellEnvPrefix(tools: MediaTools): string {
  const vars = Object.entries(mediaEnv(tools)).map(([name, value]) => `$env:${name}='${value.replace(/'/g, "''")}'`);
  if (tools.ffmpeg) vars.push(`$env:PATH='${dirname(tools.ffmpeg.path).replace(/'/g, "''")};'+$env:PATH`);
  return vars.length ? `${vars.join('; ')};` : '';
}

/** How to invoke the HyperFrames CLI from PowerShell, or null when it is missing. */
export function hyperframesCommand(tools: MediaTools): string | null {
  return tools.hyperframes ? `& '${tools.node}' '${tools.hyperframes.path}'` : null;
}
