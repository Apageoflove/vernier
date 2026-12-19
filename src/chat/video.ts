/** Video suite: project folders, the director's tools, the preview and acceptance cards, and the gate on paid generation and final renders. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { dataRoot, inWorkZone, isInsidePath, isPlatformAbsolute, isWindows } from '../platform.ts';
import { discoverMediaTools, hyperframesCommand, mediaEnv, type MediaTools } from './media-tools.ts';
import { childEnv } from './child-env.ts';
import {
  buildChildPrompt, buildChildSystemPrompt, formatCompletedForModel, formatFailureForModel, isProfileEnabled, loadAgentProfiles,
  resolveChildModel, resolveChildPermission, resolveChildTools, type AgentGroupHooks, type AgentProfile,
} from './subagents.ts';
import { finalAudit, finalFile, fingerprint, verifyDelivery, reviewReport, verifyReviewer, type VideoFormat } from './video-acceptance.ts';
import { atomicVideo, reserveMedia, settledSpend, type MediaPricing } from './video-controls.ts';
import { candidateText } from './independent-check.ts';
import type {
  ChatEngine, ChatExtension, ChatSettings, ChatStore, ChildResult, ConversationContext, ToolDefinition, TurnBlock, VideoPreviewBlock,
} from './types.ts';

const run = promisify(execFile);

export const VIDEO_GROUP = 'video';
export const VIDEO_LEAD = 'video-director';
export const VIDEO_WORKERS = ['script-writer', 'asset-generator', 'motion-coder', 'editor', 'qa-reviewer'] as const;
/** Marker the /video kickoff starts with; any turn carrying it switches the suite on for the conversation. */
export const VIDEO_KICKOFF_MARK = '【视频任务】';
export const VIDEO_AGENT_NOTE = `- 视频套件：用 /video 或 subagent_type="${VIDEO_LEAD}" 启动；导演自己调度脚本、素材、动效、剪辑和质检子代理，制作前先给用户看预览卡。`;

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VIDEO_REQUEST = /【视频任务】|video-director|(做|制作|生成|剪|出|渲染)[^。\n]{0,16}(视频|动画|短片|片头|口播)|(视频|口播)[^。\n]{0,12}(动画|开头|片头|剪辑|字幕)/i;
const PROJECT_DIRS = ['preview', 'preview/frames', 'assets', 'comp', 'renders', 'qa', 'final', 'input', 'work'];
const PAID_TOOL = /(^|[_.:-])((?:generate|create)_(?:image|video|audio|music)|image_to_video|text_to_video|text_to_image|image_edit|edit_image|text_to_audio|voice_clone|voice_design|music_generation|generate_music|music_generate|creation_quick_generate|creation_generate)($|[_.:-])/i;
const MEDIA_VENDOR = /(minimax|flova|hailuo|seedance|kling|vidu)/i;
const FILE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.srt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const SUMMARY_LIMIT = 8000;

type GateState = {
  status: VideoPreviewBlock['decision']; at: string; note?: string; style?: string | null;
  format?: VideoFormat; cycle?: string; mediaDigest?: string; reviewId?: string; costEstimate?: number; budgetCap?: number; spent?: number | null;
};
export type VideoProjectRecord = {
  slug: string; dir: string; conversationId: string; createdAt: string; repairCycle?: string;
  preview: GateState | null; final: GateState | null;
  cards: Partial<Record<'preview' | 'final', { turnId: string | null; block: VideoPreviewBlock }>>;
};
type ToolResult = { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown>; isError?: boolean };
type Store = Pick<ChatStore, 'getState' | 'setState'>;

const now = () => new Date().toISOString();
const ok = (text: string, details: Record<string, unknown> = {}): ToolResult => ({ content: [{ type: 'text', text }], details });
const fail = (text: string, details: Record<string, unknown> = {}): ToolResult => ({ content: [{ type: 'text', text }], details, isError: true });
const httpError = (status: 400 | 404 | 409, message: string) => Object.assign(new Error(message), { status });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---------- project root and records ----------

/** Media projects root: settings.media.projectsRoot, else <data root parent>/projects/video. */
export function mediaProjectsRoot(settings: Pick<ChatSettings, 'media'>, env: NodeJS.ProcessEnv = process.env): string {
  const configured = settings.media?.projectsRoot?.trim();
  return resolve(configured || join(dirname(dataRoot(env)), 'projects', 'video'));
}

/** Why the root cannot hold video projects (not absolute, or inside a protected root), or null. */
export function mediaRootProblem(root: string, protectedRoots: readonly string[]): string | null {
  if (!isPlatformAbsolute(root)) return `视频项目根目录必须是绝对路径：${root}`;
  if (!inWorkZone(root, protectedRoots)) return `视频项目根目录在受保护目录里，换一个位置：${root}`;
  return null;
}

const recordKey = (slug: string) => `video:project:${slug}`;
const conversationKey = (conversationId: string) => `video:conversation:${conversationId}`;

export function readProjectRecord(store: Store, slug: string): VideoProjectRecord | null {
  return SLUG.test(slug) ? store.getState<VideoProjectRecord>(recordKey(slug)) : null;
}

function saveRecord(store: Store, record: VideoProjectRecord): void {
  store.setState(recordKey(record.slug), record);
  const list = store.getState<string[]>(conversationKey(record.conversationId)) ?? [];
  if (!list.includes(record.slug)) store.setState(conversationKey(record.conversationId), [...list, record.slug]);
}

export function conversationProjects(store: Store, conversationId: string): string[] {
  return store.getState<string[]>(conversationKey(conversationId)) ?? [];
}

/** True when the user approved this project's preview in this conversation (the store, not state.json, is authoritative). */
export function previewApproved(record: VideoProjectRecord | null, conversationId: string): boolean {
  return Boolean(record && record.conversationId === conversationId && record.preview?.status === 'approved');
}

function readJson(path: string): Record<string, unknown> {
  try { const value: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; } catch { return {}; }
}

/** Mirror the gate decisions into <project>/state.json so the agents can read them; agents may edit the file, the gate never trusts it. */
function updateStateJson(dir: string, record: VideoProjectRecord | null, patch: Record<string, unknown> = {}): void {
  const file = join(dir, 'state.json');
  const state = readJson(file);
  Object.assign(state, patch);
  if (record) {
    const approvals = (state.approvals && typeof state.approvals === 'object' ? state.approvals : {}) as Record<string, unknown>;
    approvals.preview = record.preview;
    approvals.final = record.final;
    state.approvals = approvals;
    const budget = (state.budget && typeof state.budget === 'object' ? state.budget : {}) as Record<string, unknown>;
    if (record.preview?.status === 'approved') budget.approved = record.preview.budgetCap ?? 0;
    state.budget = { spent: 0, ...budget };
  }
  state.updated_at = now();
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, file);
}

// ---------- detection ----------

export function isVideoRequest(text: string): boolean {
  return VIDEO_REQUEST.test(text);
}

/** The suite is active once the conversation asked for a video or already owns a video project. */
export function videoActive(ctx: Pick<ConversationContext, 'conversation' | 'store'>): boolean {
  if (conversationProjects(ctx.store, ctx.conversation.id).length > 0) return true;
  try {
    return ctx.store.listTurns(ctx.conversation.id).some((turn) => isVideoRequest(turn.userText)
      || (turn.attachments.some((a) => a.kind === 'video') && /动画|视频|剪/.test(turn.userText)));
  } catch { return false; }
}

// ---------- the gate ----------

/** Tools that spend money at a media provider (MiniMax, Flova, Seedance, Kling ...); queries, listings and uploads are free. */
export function isPaidMediaTool(name: string): boolean {
  if (PAID_TOOL.test(name)) return true;
  return MEDIA_VENDOR.test(name) && /(generat|create|edit|synth|clone|design|tts|music|image|video|audio)/i.test(name)
    && !/(query|status|list|get_|_get|model|upload|download|account|balance|info|voices)/i.test(name);
}

/** Why a shell command is a final render (a full HyperFrames render, or a write into final/), or null. */
export function finalRenderReason(command: string): string | null {
  for (const segment of command.split(/\r?\n|;|&&|\|\||\|/)) {
    const part = segment.trim();
    if (!part) continue;
    // Any "render" subcommand counts, so a CLI path hidden in a variable ($hf render ...) is still caught.
    if (/(^|\s)['"]?render['"]?(\s|$)/i.test(part)) {
      const outputs = [...part.matchAll(/(?:^|\s)(?:-o|--output)(?:\s+|=)(?:"([^"]*)"|'([^']*)'|([^\s'";]+))/gi)];
      const output = outputs[0]?.slice(1).find(Boolean) ?? '';
      const components = output.toLowerCase().split(/[\\/]/);
      const toPreview = outputs.length === 1 && components.includes('preview') && !components.includes('..') && !components.includes('final') && !/[$%`]/.test(output);
      const qualities = [...part.matchAll(/(?:^|\s)(?:-q|--quality)(?:\s+|=)['"]?([^\s'"]+)/gi)];
      const draft = qualities.length === 1 && qualities[0]?.[1]?.toLowerCase() === 'draft';
      if (!(toPreview && draft)) return 'HyperFrames 完整渲染（确认前只允许 --quality draft 输出到 preview\\ 的动画预览）';
      continue;
    }
    if (/\b(npm|pnpm|yarn)(\.cmd)?\s+(run\s+)?render\b/i.test(part)) return 'HyperFrames 完整渲染';
    const executable = /^(?:&\s*)?(?:"([^"]+)"|'([^']+)'|([^\s]+))/.exec(part);
    const first = executable?.slice(1).find(Boolean)?.split(/[\\/]/).pop() ?? '';
    if (/^ffmpeg(?:\.exe)?$/i.test(first)) {
      // QA extracts frames from final/; only output arguments indicate a production write.
      const outputs = part.replace(/\s-i\s+(?:"[^"]*"|'[^']*'|[^\s]+)/gi, '');
      if (/(^|[\s'"=\\/])(?:final|renders)[\\/]/i.test(outputs)) return 'FFmpeg 正式渲染（写入 final/ 或 renders/）';
      continue;
    }
    if (/(^|[\s'"=\\/])final[\\/]/i.test(part)) {
      if (/^(ffprobe(?:\.exe)?|ls|dir|gci|get-childitem|test-path|get-item|resolve-path)$/i.test(first)) continue;
      return '生成成片（写入 final\\）';
    }
  }
  return null;
}

/** Project slugs named in a command or path through the media root. */
export function slugsIn(text: string, root: string): string[] {
  const escaped = resolve(root).split(/[\\/]+/).filter(Boolean).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]+');
  const prefix = isWindows ? '' : '[\\\\/]';
  const pattern = new RegExp(`${prefix}${escaped}[\\\\/]+([a-z0-9][a-z0-9-]{0,62})(?=$|[\\\\/\\s'"])`, 'gi');
  return [...new Set([...text.matchAll(pattern)].map((match) => (match[1] ?? '').toLowerCase()))];
}

export type VideoGateInput = {
  role?: string; pricing?: MediaPricing;
  store: Store; conversationId: string; root: string;
  /** Project of the current video child (director after video_project, or a worker); null in the main session. */
  bound: string | null;
  /** True for video suite children: their unattributed final renders are refused instead of ignored. */
  videoChild: boolean;
  /** Conversation asked for a video; paid calls without a project are then gated too. Evaluated only for paid calls. */
  active: boolean | (() => boolean);
};

/** Reason to refuse a tool call, or null: paid generation and final renders need the user's preview approval for the project. */
export function videoGate(input: VideoGateInput, toolName: string, args: Record<string, unknown>): string | null {
  const record = (slug: string) => readProjectRecord(input.store, slug);
  if (isPaidMediaTool(toolName)) {
    const slug = input.bound;
    if (slug) return atomicVideo(input.store, () => {
      const rec = record(slug);
      if (!previewApproved(rec, input.conversationId)) return `付费生成（${toolName}）要等用户确认项目 ${slug} 的预览之后才能调用。`;
      const preview = rec!.preview!;
      const cap = preview.budgetCap ?? 0;
      if (!(cap > 0)) return `项目 ${slug} 批准的预算为 0，不能调用付费生成工具。`;
      if (input.role !== 'asset-generator') return '只有本项目的 asset-generator 可以调用付费生成工具';
      return reserveMedia(input.store, slug, preview.cycle ?? preview.at, cap, rec!.cards.preview?.block.currency ?? 'CNY', toolName, input.pricing?.(toolName, args, slug));
    });
    const active = typeof input.active === 'function' ? input.active() : input.active;
    if (!active && !input.videoChild) return null;
    return '付费生成须由已批准项目的 asset-generator 执行';
  }
  let reason: string | null = null;
  let target = '';
  if (toolName === 'powershell' || toolName === 'bash') {
    target = typeof args.command === 'string' ? args.command : '';
    reason = finalRenderReason(target);
  } else if (toolName === 'write' || toolName === 'edit') {
    target = String(args.path ?? args.file_path ?? '');
    if (/(^|[\\/])final[\\/]/i.test(target)) reason = '写入成片目录 final\\';
  }
  if (!reason) return null;
  const slugs = slugsIn(target, input.root);
  if (slugs.length === 0 && input.bound) slugs.push(input.bound);
  if (slugs.length === 0) return input.videoChild || (typeof input.active === 'function' ? input.active() : input.active) ? `${reason}：无法确定是哪个视频项目。先调用 video_project，或在命令里写出项目的绝对路径。` : null;
  const blocked = slugs.filter((slug) => !previewApproved(record(slug), input.conversationId));
  if (blocked.length) return `${reason}要等用户确认预览之后才能做（项目 ${blocked.join('、')}）。先用 video_preview 展示预览并结束本次运行。`;
  return slugs.every(slug => slug === input.bound) && ['editor', 'motion-coder'].includes(input.role ?? '') ? null : '只有本项目的 motion-coder 或 editor 可以正式渲染或写成片';
}

// ---------- helpers ----------

async function probeDuration(tools: MediaTools, file: string): Promise<number | null> {
  if (!tools.ffprobe) return null;
  try {
    const { stdout } = await run(tools.ffprobe.path, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeout: 30_000, windowsHide: true, env: childEnv(process.env, mediaEnv(tools)) });
    const value = Number.parseFloat(String(stdout).trim());
    return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
  } catch { return null; }
}

/** Absolute path of a file inside the project; relative paths resolve from the project folder. */
function projectFile(dir: string, value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`);
  const path = resolve(dir, value.trim());
  if (!isInsidePath(dir, path)) throw new Error(`${label} 必须在项目目录 ${dir} 里：${value}`);
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`${label} 不存在：${path}`);
  return path;
}

/** Local CJK font files that work in @font-face (TTC collections do not); HyperFrames refuses undeclared system fonts. */
const CJK_FONTS = isWindows
  ? ['C:/Windows/Fonts/NotoSansSC-VF.ttf', 'C:/Windows/Fonts/simhei.ttf', 'C:/Windows/Fonts/Deng.ttf']
  : ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc'];

function compTemplate(width: number, height: number, duration: number, font: string | null): string {
  const face = font ? `@font-face { font-family: "Harness Sans"; src: url("fonts/${font}"); font-weight: 100 900; }\n      ` : '';
  const family = font ? '"Harness Sans", sans-serif' : 'sans-serif';
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${width}, height=${height}" />
    <script src="gsap.min.js"></script>
    <style>
      ${face}:root { --ground: #0b1020; --ink: #f5f7ff; --accent: #4cc9f0; --font: ${family}; }
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: var(--ground); }
      #root { position: relative; width: 100%; height: 100%; font-family: var(--font); color: var(--ink); }
      .clip { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
      #title { font-size: ${Math.round(Math.min(width, height) / 12)}px; font-weight: 700; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="${width}" data-height="${height}">
      <div id="title" class="clip" data-start="0" data-duration="${duration}" data-track-index="0">标题（替换成镜头内容）</div>
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
      tl.from("#title", { opacity: 0, y: 40, duration: 0.6, ease: "power3.out" }, 0.2);
      window.__timelines["main"] = tl;
    </script>
  </body>
</html>
`;
}

/** Scaffold comp/ with the HyperFrames CLI when present, then a composition that uses the local gsap copy. */
async function scaffoldComposition(tools: MediaTools, dir: string, format: { width: number; height: number; duration: number }): Promise<string[]> {
  const notes: string[] = [];
  const comp = join(dir, 'comp');
  if (existsSync(join(comp, 'index.html'))) return notes;
  if (tools.hyperframes) {
    try {
      await run(tools.node, [tools.hyperframes.path, 'init', 'comp', '--example', 'blank', '--non-interactive', '--skip-skills'], {
        cwd: dir, timeout: 120_000, windowsHide: true, env: childEnv(process.env, mediaEnv(tools)),
      });
    } catch (error) { notes.push(`hyperframes init 失败，已写入最小工程：${errorText(error).slice(0, 300)}`); }
  } else notes.push('没有找到 HyperFrames CLI，只写入了 comp/index.html');
  mkdirSync(comp, { recursive: true });
  const fontSource = (process.env.HARNESS_CJK_FONT?.trim() ? [process.env.HARNESS_CJK_FONT.trim()] : CJK_FONTS).find((p) => existsSync(p)) ?? null;
  let font: string | null = null;
  if (fontSource) {
    mkdirSync(join(comp, 'fonts'), { recursive: true });
    font = fontSource.split(/[\\/]/).pop()!;
    copyFileSync(fontSource, join(comp, 'fonts', font));
  } else notes.push('没有找到可嵌入的中文字体文件（设置 HARNESS_CJK_FONT 指向 .ttf/.otf），中文会回退到无衬线字体');
  writeFileSync(join(comp, 'index.html'), compTemplate(format.width, format.height, format.duration, font), 'utf8');
  if (tools.gsap) copyFileSync(tools.gsap, join(comp, 'gsap.min.js'));
  else notes.push('没有找到 gsap.min.js，渲染前要放一份到 comp/');
  return notes;
}

/** Environment section appended to every video agent's system prompt. */
export function videoEnvironmentSection(tools: MediaTools, root: string, project: string | null, providers: readonly string[]): string {
  const hf = hyperframesCommand(tools);
  const lines = [
    '## 本机媒体环境（执衡自动生成）',
    `- 视频项目根目录：${root}${project ? `；当前项目：${project}` : ''}`,
    `- HyperFrames 命令（文中写作 <HF>）：${hf ?? '未安装'}`,
    `- ffmpeg：${tools.ffmpeg?.path ?? '未找到'}；ffprobe：${tools.ffprobe?.path ?? '未找到'}`,
    `- 媒体 Python：${tools.python?.path ?? '未找到'}（auto-editor、scenedetect 在同一目录）`,
    `- Whisper 模型：${tools.whisperModel?.path ?? '未找到'}`,
    '- 缓存和临时目录的环境变量已由执衡设置，命令里不用再设，也不要写到 C 盘。PowerShell 调用带空格的可执行文件时用 & \'路径\'。',
    providers.length
      ? `- 已发现媒体工具的服务：${providers.join('、')}`
      : '- 没有连接付费媒体服务（MiniMax MCP、Flova MCP）：预算按 0 处理，全部用代码、图片加代码完成。',
    '- 执衡会拒绝：用户确认预览前的付费生成和完整渲染（只允许 --quality draft 输出到 preview\\ 的动画预览），以及写入 final\\。',
    '- 视频迭代只保存当前需要的关键帧和低清预览。替换版本检查通过后，按明确文件路径删除自己生成、可重建且没有运行中任务或审批卡片引用的临时转码、抽帧和试渲染。保留源视频、合成工程、在用及付费生成素材、已展示的审批证据和有效交付。用途不明的文件交由项目负责人核对。',
    ...tools.missing.map((item) => `- ${item}`),
  ];
  return lines.join('\n');
}

function reportOf(result: ChildResult): string {
  if (result.text.trim()) return result.text;
  for (let i = result.blocks.length - 1; i >= 0; i -= 1) {
    const block = result.blocks[i];
    if (block?.kind === 'text' && block.text.trim()) return block.text;
  }
  return '';
}

function firstLine(text: string, limit = 120): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? '';
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback);
const strList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : []);

// ---------- the extension ----------

export type VideoSuiteOptions = {
  pricing?: MediaPricing;
  getSettings: (ctx?: ConversationContext) => ChatSettings;
  /** Media tool discovery; defaults to discoverMediaTools() cached for the process. */
  media?: () => MediaTools;
  /** Enabled registrations with confirmed media tools. */
  providers?: () => string[];
  mediaChannel?: ReturnType<typeof import('./video-media.ts').createVideoMedia>;
  builtinDir?: string;
  newId?: () => string;
};

export type VideoSuite = { extension: ChatExtension; group: AgentGroupHooks };

const projectParams = Type.Object({
  slug: Type.String({ description: 'Project id: lowercase letters, digits and hyphens, e.g. "zhiheng-verify-12s".' }),
  title: Type.Optional(Type.String({ description: 'Human title in the user\'s language.' })),
  width: Type.Optional(Type.Number()), height: Type.Optional(Type.Number()), fps: Type.Optional(Type.Number()),
  duration: Type.Optional(Type.Number({ description: 'Target duration in seconds.' })),
  source_video: Type.Optional(Type.String({ description: 'Absolute path of an input video to copy into input/source.mp4.' })),
  trim_seconds: Type.Optional(Type.Number({ description: 'Keep only the first N seconds of source_video.' })),
  audio: Type.Optional(Type.Boolean({ description: 'Whether the delivered video has a sound track; false only when the preview promises no sound. Acceptance checks it.' })),
});
const workerParams = Type.Object({
  agent: Type.String({ description: `One of ${VIDEO_WORKERS.join(', ')}.` }),
  project: Type.String({ description: 'Project slug from video_project.' }),
  description: Type.String({ description: 'Short label (3-8 words) in the user\'s language for the card.' }),
  task: Type.String({ description: 'The exact task with every decision the worker needs; it cannot see this conversation.' }),
  inputs: Type.Optional(Type.Array(Type.String(), { description: 'Files the worker must read (absolute or project-relative).' })),
  done_means: Type.Optional(Type.String({ description: 'A pass/fail check, e.g. "preview/animatic_480p.mp4 exists and lasts 12.0 s ±0.1".' })),
});
const previewParams = Type.Object({
  project: Type.String(),
  style_frames: Type.Array(Type.String(), { description: 'Style frame stills (project-relative or absolute), at most 6.' }),
  contact_sheet: Type.String(), animatic: Type.String(),
  cost_estimate: Type.Number({ description: 'Estimated paid cost of production; 0 for code-only.' }),
  budget_cap: Type.Number({ description: 'Spending cap requested from the user; 0 for code-only.' }),
  currency: Type.Optional(Type.String({ description: 'Unit of cost, e.g. CNY or credits.' })),
  styles: Type.Optional(Type.Array(Type.Object({ id: Type.String(), label: Type.String(), frame: Type.Optional(Type.String()) }))),
  recommended_style: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String({ description: 'Markdown for preview/preview.md when the file does not exist yet.' })),
});
const finalParams = Type.Object({
  project: Type.String(),
  video: Type.Optional(Type.String({ description: 'Defaults to final/<slug>.mp4.' })),
  srt: Type.Optional(Type.String()), contact_sheet: Type.Optional(Type.String()), qa_report: Type.Optional(Type.String()),
  spent: Type.Optional(Type.Number()), summary: Type.Optional(Type.String()),
});

/** Build the video suite: the subagent group hooks for video-director and a chat extension that gates the main session. */
export function videoSuite(options: VideoSuiteOptions): VideoSuite {
  let cached: MediaTools | null = null;
  const media = options.media ?? (() => (cached ??= discoverMediaTools()));
  const providers = options.providers ?? (() => []);
  const newId = options.newId ?? (() => `agent_${randomUUID().replace(/-/g, '').slice(0, 16)}`);
  const loadOptions = options.builtinDir ? { builtinDir: options.builtinDir } : {};

  const rootFor = (ctx: ConversationContext) => {
    const settings = options.getSettings(ctx);
    const root = mediaProjectsRoot(settings);
    const problem = mediaRootProblem(root, settings.protectedRoots ?? []);
    if (problem) throw new Error(problem);
    return root;
  };
  const gateFor = (ctx: ConversationContext, bound: () => string | null, videoChild: boolean, role?: string) =>
    (toolName: string, args: Record<string, unknown>) => videoGate({
      store: ctx.store, conversationId: ctx.conversation.id, root: mediaProjectsRoot(options.getSettings(ctx)),
      bound: bound(), videoChild, role, pricing: options.pricing, active: () => videoChild || videoActive(ctx),
    }, toolName, args);

  function requireProject(ctx: ConversationContext, root: string, slug: unknown): VideoProjectRecord {
    if (typeof slug !== 'string' || !SLUG.test(slug.trim())) throw new Error('project 必须是 video_project 创建的项目 slug');
    const record = readProjectRecord(ctx.store, slug.trim());
    if (!record || record.conversationId !== ctx.conversation.id) throw new Error(`项目 ${slug} 不属于这个对话；先调用 video_project`);
    if (!isInsidePath(root, record.dir) || !isInsidePath(realpathSync(root), realpathSync(record.dir))) throw new Error(`项目 ${slug} 不在当前的视频项目根目录 ${root} 里`);
    return record;
  }

  function showCard(ctx: ConversationContext, record: VideoProjectRecord, block: VideoPreviewBlock): void {
    ctx.upsertBlock(block);
    record.cards[block.stage] = { turnId: ctx.turnId(), block };
  }

  function directorTools(ctx: ConversationContext, session: { slug: string | null }): ToolDefinition[] {
    const project: ToolDefinition = {
      name: 'video_project', label: '视频项目',
      description: 'Create or reopen a video project folder under the media projects root and return its paths, state and the available media tools. Call it first in every run.',
      parameters: projectParams,
      execute: async (_id, raw) => {
        try {
          const p = raw as Record<string, unknown>;
          const slug = String(p.slug ?? '').trim().toLowerCase();
          if (!SLUG.test(slug)) return fail('slug 只能用小写字母、数字和连字符，最长 63 个字符');
          const root = rootFor(ctx);
          const dir = join(root, slug);
          const existing = readProjectRecord(ctx.store, slug);
          if (existing && existing.conversationId !== ctx.conversation.id) return fail(`项目 ${slug} 已属于另一个对话，换一个 slug`);
          for (const sub of PROJECT_DIRS) mkdirSync(join(dir, sub), { recursive: true });
          const record: VideoProjectRecord = existing ?? { slug, dir, conversationId: ctx.conversation.id, createdAt: now(), preview: null, final: null, cards: {} };
          saveRecord(ctx.store, record);
          session.slug = slug;
          const tools = media();
          const state = readJson(join(dir, 'state.json'));
          const format = {
            width: Math.round(num(p.width, Number((state.format as Record<string, unknown> | undefined)?.width) || 1920)),
            height: Math.round(num(p.height, Number((state.format as Record<string, unknown> | undefined)?.height) || 1080)),
            fps: Math.round(num(p.fps, num((state.format as Record<string, unknown> | undefined)?.fps, 30))),
            duration: num(p.duration, Number((state.format as Record<string, unknown> | undefined)?.duration) || 10),
            audio: typeof p.audio === 'boolean' ? p.audio : (state.format as Record<string, unknown> | undefined)?.audio !== false,
          };
          const notes = await scaffoldComposition(tools, dir, format);
          if (typeof p.source_video === 'string' && p.source_video.trim()) {
            const source = resolve(p.source_video.trim());
            const target = join(dir, 'input', 'source.mp4');
            if (!existsSync(source)) notes.push(`输入视频不存在：${source}`);
            else if (!tools.ffmpeg) notes.push('没有 ffmpeg，无法导入输入视频');
            else {
              const trim = num(p.trim_seconds, 0);
              await run(tools.ffmpeg.path, ['-y', ...(trim > 0 ? ['-t', String(trim)] : []), '-i', source, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
                '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', target], { timeout: 600_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: childEnv(process.env, mediaEnv(tools)) });
              notes.push(`已导入输入视频：${target}（${await probeDuration(tools, target) ?? '?'} 秒）`);
            }
          }
          updateStateJson(dir, record, {
            slug, ...(typeof p.title === 'string' ? { title: p.title } : {}), format,
            stage: typeof state.stage === 'string' ? state.stage : 'intake', attempts: state.attempts ?? {},
          });
          const fresh = readJson(join(dir, 'state.json'));
          return ok([
            `项目目录：${dir}`,
            `子目录：${PROJECT_DIRS.join(', ')}；合成工程：${join(dir, 'comp', 'index.html')}`,
            `state.json：${JSON.stringify(fresh)}`,
            `预览确认状态（以执衡记录为准）：${record.preview?.status ?? '尚未展示预览'}`,
            ...notes,
          ].join('\n'), { slug, dir });
        } catch (error) { return fail(`video_project 失败：${errorText(error)}`); }
      },
    };

    const worker: ToolDefinition = {
      name: 'video_worker', label: '视频子代理', executionMode: 'parallel',
      description: `Run one video worker (${VIDEO_WORKERS.join(', ')}) on one project and return its report. The worker works in the project folder, sees only your task and the files you name, and cannot ask the user anything. Independent workers may run in parallel.`,
      parameters: workerParams,
      execute: async (toolCallId, raw, signal) => {
        const p = raw as Record<string, unknown>;
        let record: VideoProjectRecord;
        let profile: AgentProfile | undefined;
        const settings = options.getSettings(ctx);
        try {
          record = requireProject(ctx, rootFor(ctx), p.project);
          const name = String(p.agent ?? '').trim().toLowerCase();
          profile = loadAgentProfiles(ctx.runtime, ctx.conversation.project, loadOptions).profiles
            .find((item) => item.group === VIDEO_GROUP && item.name.toLowerCase() === name && name !== VIDEO_LEAD);
          if (!profile) return fail(`未知的视频子代理 "${name}"。可用：${VIDEO_WORKERS.join(', ')}`);
          if (!isProfileEnabled(profile, settings)) return fail(`子代理 ${profile.name} 已在设置中关闭。`);
          if (typeof p.task !== 'string' || !p.task.trim()) return fail('task 不能为空');
        } catch (error) { return fail(errorText(error)); }
        session.slug = record.slug;
        const dir = record.dir;
        const permission = resolveChildPermission(profile, ctx.conversation.permission);
        const readOnly = ctx.access() === 'read';
        const tools = resolveChildTools(profile, readOnly ? 'ask' : permission, settings.shell, readOnly);
        const modelId = resolveChildModel(profile, settings, ctx.conversation.modelId);
        const agentId = newId();
        const inputs = strList(p.inputs).map((item) => resolve(dir, item));
        const card: Extract<TurnBlock, { kind: 'subagent' }> = {
          kind: 'subagent', id: `video-agent:${toolCallId}`, agentId, agentType: profile.name,
          description: `视频 · ${typeof p.description === 'string' && p.description.trim() ? p.description.trim() : profile.name}`,
          status: 'running', summary: '运行中', modelId, childTurns: [],
          delegation: { reason: `由 ${VIDEO_LEAD} 调度（项目 ${record.slug}）`, parallel: 1, writer: tools.includes('write') || tools.includes('edit'), files: [dir] },
        };
        const publish = (patch: Partial<typeof card>) => { Object.assign(card, patch); ctx.upsertBlock({ ...card, childTurns: [...card.childTurns] }); };
        publish({});
        const blocks = new Map<string, TurnBlock>();
        let last = 0;
        const qa = profile.name === 'qa-reviewer';
        const audit = finalAudit(ctx.store, record.slug, record.repairCycle ?? (record.preview?.status === 'approved' ? record.preview.cycle ?? record.preview.at : ''));
        const finals = inputs.filter(path => isInsidePath(join(dir, 'final'), path) && extname(path).toLowerCase() === '.mp4');
        const stage = ({ 'script-writer': 'storyboard', 'asset-generator': 'assets', 'motion-coder': 'motion', editor: 'edit', 'qa-reviewer': 'qa' } as const)[profile.name as typeof VIDEO_WORKERS[number]];
        let attempt: ReturnType<typeof audit.begin> | undefined;
        let review: ReturnType<typeof audit.start> | undefined;
        const startedAt = Date.now();
        try {
          let reviewPrompt = '';
          if (previewApproved(record, ctx.conversation.id)) audit.ready();
          attempt = audit.begin(stage);
          if (qa && finals.length) {
            if (finals.length !== 1 || !previewApproved(record, ctx.conversation.id)) throw new Error('请在预览确认后每次检查一部成片');
            review = audit.start(finalFile(dir, finals[0]!));
            review.digest = await fingerprint(review.video);
            reviewPrompt = `检查 ${review.video}。全部通过时，在 qa/report.md 的 RESULT 和 VERDICT 两行后原样追加以下三行，再列出检查证据。最终回复的第一行必须是 RESULT: PASS，开头五行与报告开头五行逐字相同，后面可以附摘要。通过的报告正文里不要再写 RESULT/VERDICT/CRITICAL 行，也不要出现 FAIL 或 NOT RUN 字样（包括“不判 FAIL”这类否定句），每项检查写 PASS 加实测值。\nREVIEW: ${review.id}\nSHA256: ${review.digest}\nCRITICAL: 0`;
          }
          const result = await ctx.spawnChild({
            systemPrompt: [buildChildSystemPrompt(profile, { permission: readOnly ? 'ask' : permission, cwd: dir, tools }), videoEnvironmentSection(media(), dirname(dir), dir, providers())].join('\n\n'),
            prompt: [reviewPrompt, `PROJECT: ${dir}（项目 ${record.slug}）`, buildChildPrompt({
              task: String(p.task), inputs, files: [],
              ...(typeof p.done_means === 'string' && p.done_means.trim() ? { done_means: p.done_means.trim() } : {}),
            })].join('\n\n'),
            ...(profile.name === 'asset-generator' && options.mediaChannel ? { customTools: options.mediaChannel.childTools(ctx, profile.name, () => record.slug) } : {}),
            modelId, tools, permission: readOnly ? 'ask' : permission, cwd: dir,
            ...(signal ? { signal } : {}),
            writeGuard: (path) => {
              if (!isInsidePath(dir, path)) return `视频子代理只能写入项目目录 ${dir}`;
              if (qa && !isInsidePath(join(dir, 'qa'), path) && !isInsidePath(join(dir, 'preview'), path)) return 'qa-reviewer 只能写入 qa\\ 和 preview\\';
              return null;
            },
            toolGuard: gateFor(ctx, () => record.slug, true, profile.name),
            onBlock: (block) => {
              blocks.set(block.id, block);
              if (Date.now() - last < 400) return;
              last = Date.now();
              publish({ childTurns: [...blocks.values()], summary: block.kind === 'tool' ? firstLine(`${block.name} ${String((block.args as Record<string, unknown> | null)?.command ?? (block.args as Record<string, unknown> | null)?.path ?? '')}`) : card.summary });
            },
          });
          const childTurns = result.blocks.length ? result.blocks : [...blocks.values()];
          const report = reportOf({ ...result, blocks: childTurns });
          const usage = { ...(result.usage ? { totalTokens: result.usage.totalTokens } : {}), totalToolUseCount: childTurns.filter((b) => b.kind === 'tool').length, totalDurationMs: Date.now() - startedAt };
          if (result.status !== 'completed') {
            publish({ status: result.status === 'killed' ? 'killed' : 'failed', summary: result.status === 'killed' ? '已停止' : '执行失败', childTurns });
            if (result.status === 'killed') attempt.release();
            const reason = formatFailureForModel(result.status === 'killed' ? 'Subagent was stopped by user.' : '子代理执行失败', report, agentId, usage);
            return fail(result.status === 'killed' ? reason : attempt.failure(reason));
          }
          // A worker may decline an assignment. Its prose cannot authorize acceptance.
          const candidate = candidateText(report);
          if (/^\s*(?:RESULT|VERDICT):\s*(?:ISSUES|BLOCKED|FAIL)\b/im.test(report)) throw new Error(candidate || '子任务报告阻塞');
          if (!candidate) throw new Error('缺少可见交付正文');
          if (review) {
            const written = await reviewReport(dir);
            verifyReviewer(review, report, written.text);
            if (await fingerprint(finalFile(dir, review.video)) !== review.digest) throw new Error('成片在质检期间已变更');
            audit.pass(review, written.digest);
          }
          attempt.release();
          // review binds a report to the bytes. verifyDelivery probes the film and the user still decides.
          publish({ status: 'completed', summary: '候选待核 · ' + firstLine(candidate), childTurns });
          return ok(formatCompletedForModel(candidate, agentId, usage), { agentId, agentType: profile.name });
        } catch (error) {
          publish({ status: signal?.aborted ? 'killed' : 'failed', summary: firstLine(errorText(error)) || '执行失败', childTurns: [...blocks.values()] });
          const reason = errorText(error) || '子代理执行失败';
          if (signal?.aborted) attempt?.release();
          return fail(attempt && !signal?.aborted ? attempt.failure(reason) : reason);
        }
      },
    };

    const preview: ToolDefinition = {
      name: 'video_preview', label: '视频预览',
      description: 'Show the preview card (style frames, contact sheet, animatic, shot plan from preview/preview.md, cost and budget) and ask the user to approve, request changes or cancel. Paid generation and the full render stay blocked until the user approves. After this call, end your run.',
      parameters: previewParams,
      execute: async (toolCallId, raw) => {
        try {
          const p = raw as Record<string, unknown>;
          const record = requireProject(ctx, rootFor(ctx), p.project);
          const dir = record.dir;
          session.slug = record.slug;
          const previewMd = join(dir, 'preview', 'preview.md');
          if (!existsSync(previewMd)) {
            if (typeof p.summary !== 'string' || !p.summary.trim()) return fail(`缺少 ${previewMd}：先写预览说明（想法、格式、风格、镜头表、版式规则、预算）`);
            writeFileSync(previewMd, p.summary, 'utf8');
          }
          const frames = strList(p.style_frames).slice(0, 6).map((item, i) => projectFile(dir, item, `style_frames[${i}]`));
          if (frames.length === 0) return fail('至少给一张风格帧（style_frames）');
          const contactSheet = projectFile(dir, p.contact_sheet, 'contact_sheet');
          const animatic = projectFile(dir, p.animatic, 'animatic');
          const costEstimate = num(p.cost_estimate, -1);
          const budgetCap = num(p.budget_cap, -1);
          if (costEstimate < 0 || budgetCap < 0) return fail('cost_estimate 和 budget_cap 必须是不小于 0 的数字（纯代码制作填 0）');
          if (costEstimate > budgetCap) return fail(`预估花费 ${costEstimate} 超过申请的预算上限 ${budgetCap}`);
          const styles = (Array.isArray(p.styles) ? p.styles : []).slice(0, 3).flatMap((item) => {
            const s = item as Record<string, unknown>;
            if (typeof s.id !== 'string' || typeof s.label !== 'string') return [];
            let frame: string | null = null;
            try { frame = typeof s.frame === 'string' ? projectFile(dir, s.frame, 'styles.frame') : null; } catch { frame = null; }
            return [{ id: s.id.slice(0, 8), label: s.label.slice(0, 120), frame }];
          });
          const state = readJson(join(dir, 'state.json'));
          const block: VideoPreviewBlock = {
            kind: 'video_preview', id: `video:${record.slug}:preview:${toolCallId}`, stage: 'preview', slug: record.slug, dir,
            title: typeof state.title === 'string' ? state.title : record.slug,
            summary: readFileSync(previewMd, 'utf8').slice(0, SUMMARY_LIMIT),
            frames, contactSheet, video: animatic, durationSec: await probeDuration(media(), animatic),
            styles, recommendedStyle: typeof p.recommended_style === 'string' ? p.recommended_style.slice(0, 8) : null,
            costEstimate, budgetCap, spent: null, currency: typeof p.currency === 'string' && p.currency.trim() ? p.currency.trim().slice(0, 16) : 'CNY',
            decision: 'pending', note: '', style: null, decidedAt: null,
          };
          record.preview = { status: 'pending', at: now(), costEstimate, budgetCap, cycle: randomUUID(), format: state.format as VideoFormat };
          record.final = null;
          showCard(ctx, record, block);
          saveRecord(ctx.store, record);
          updateStateJson(dir, record, { stage: 'preview', status: 'awaiting_preview_approval' });
          return ok(`预览卡已展示给用户（项目 ${record.slug}，预估 ${costEstimate} ${block.currency}，预算上限 ${budgetCap}）。现在结束本次运行：最终报告第一行写 RESULT: BLOCKED，说明在等用户确认预览。用户确认或提出修改后会重新启动你。`, { slug: record.slug });
        } catch (error) { return fail(`video_preview 失败：${errorText(error)}`); }
      },
    };

    const final: ToolDefinition = {
      name: 'video_final', label: '成片验收',
      description: 'Show the acceptance card with the final video, subtitles, QA contact sheet, QA report and money spent, and ask the user to accept it or request changes. Dispatch qa-reviewer with the final MP4 in video_worker.inputs first. It must return PASS for those exact bytes.',
      parameters: finalParams,
      execute: async (toolCallId, raw) => {
        try {
          const p = raw as Record<string, unknown>;
          const record = requireProject(ctx, rootFor(ctx), p.project);
          const dir = record.dir;
          if (!previewApproved(record, ctx.conversation.id)) return fail(`项目 ${record.slug} 的预览还没有被用户确认，不能交付成片`);
          const audit = finalAudit(ctx.store, record.slug, record.repairCycle ?? record.preview!.cycle ?? record.preview!.at);
          const { evidence, video, qaText, durationSec } = await verifyDelivery(audit, dir,
            String(p.video ?? join('final', `${record.slug}.mp4`)), typeof p.qa_report === 'string' ? p.qa_report : undefined,
            media().ffprobe?.path, record.preview!.format);
          const latest = requireProject(ctx, rootFor(ctx), p.project);
          if (!previewApproved(latest, ctx.conversation.id) || latest.preview?.cycle !== record.preview!.cycle || latest.cards.final?.block.id !== record.cards.final?.block.id || audit.current()?.id !== evidence.id) return fail('项目或质检已更新，请重新送验');
          const contactSheet = typeof p.contact_sheet === 'string' ? projectFile(dir, p.contact_sheet, 'contact_sheet') : null;
          if (typeof p.srt === 'string') projectFile(dir, p.srt, 'srt');
          let shots: string[] = [];
          try { shots = readdirSync(join(dir, 'qa')).filter((name) => /^shot_.*\.(jpe?g|png)$/i.test(name)).sort().slice(0, 6).map((name) => join(dir, 'qa', name)); } catch { shots = []; }
          const summary = [qaText, typeof p.summary === 'string' ? p.summary : ''].filter(Boolean).join('\n\n').slice(0, SUMMARY_LIMIT);
          const state = readJson(join(dir, 'state.json'));
          const previewCard = record.cards.preview?.block;
          const spent = settledSpend(ctx.store, record.slug);
          const block: VideoPreviewBlock = {
            kind: 'video_preview', id: `video:${record.slug}:final:${toolCallId}`, stage: 'final', slug: record.slug, dir,
            title: typeof state.title === 'string' ? state.title : record.slug, summary,
            frames: shots, contactSheet, video, durationSec, styles: [], recommendedStyle: null,
            costEstimate: previewCard?.costEstimate ?? 0, budgetCap: record.preview?.budgetCap ?? 0, spent, currency: previewCard?.currency ?? 'CNY',
            decision: 'pending', note: '', style: record.preview?.style ?? null, decidedAt: null,
          };
          record.final = { status: 'pending', at: now(), spent, mediaDigest: evidence.digest, reviewId: evidence.id };
          showCard(ctx, record, block);
          saveRecord(ctx.store, record);
          updateStateJson(dir, record, { stage: 'acceptance', status: 'awaiting_final_acceptance' });
          return ok(`验收卡已展示给用户（${video}，${block.durationSec ?? '?'} 秒）。结束本次运行并报告成片路径。`, { slug: record.slug, video });
        } catch (error) { return fail(`video_final 失败：${errorText(error)}`); }
      },
    };
    return [project, worker, preview, final];
  }

  const group: AgentGroupHooks = {
    lead: VIDEO_LEAD,
    note: VIDEO_AGENT_NOTE,
    active: (ctx) => videoActive(ctx),
    verifyExempt: (ctx, path) => isInsidePath(mediaProjectsRoot(options.getSettings(ctx)), resolve(path)),
    child: (_profile, ctx) => {
      const root = rootFor(ctx);
      mkdirSync(root, { recursive: true });
      const session = { slug: null as string | null };
      return {
        cwd: root,
        customTools: [...directorTools(ctx, session), ...(options.mediaChannel?.childTools(ctx, VIDEO_LEAD, () => session.slug) ?? [])],
        toolGuard: gateFor(ctx, () => session.slug, true),
        writeGuard: (path) => (isInsidePath(root, path) ? null : `${VIDEO_LEAD} 只能写入视频项目目录 ${root}`),
        prompt: [videoEnvironmentSection(media(), root, null, providers()), options.mediaChannel ? '先用 video_media_discover 查询当前注册的媒体工具；列表为空时走零预算路线。素材角色准备的外发清单交主会话逐次审批。' : ''].join('\n'),
      };
    },
  };

  const extension: ChatExtension = {
    name: 'video',
    tools: ctx => options.mediaChannel?.mainTools(ctx) ?? [],
    toolGuard: (ctx, toolName, args) => {
      if (options.mediaChannel?.guardGeneric(ctx, toolName, args)) return '视频媒体请求须由素材角色准备并经主会话逐次批准。';
      return gateFor(ctx, () => null, false)(toolName, args);
    },
  };
  return { extension, group };
}

// ---------- user decisions and files (HTTP) ----------

export type VideoDecisionInput = {
  conversationId: string; slug: string; stage: 'preview' | 'final';
  decision: 'approve' | 'revise' | 'cancel'; note?: string; style?: string;
};

export type VideoService = {
  decide(input: VideoDecisionInput): Promise<{ ok: true; decision: VideoPreviewBlock['decision']; turnId: string | null }>;
  /** A file under the media projects root that the workbench may show (images, videos, subtitles, Markdown). */
  file(path: string): { path: string; mime: string; size: number };
};

/** Record the user's decision on a preview or final card, mirror it to state.json and the card, and hand the next step to the agent. */
export function createVideoService(deps: { store: ChatStore; engine: ChatEngine; settings: () => ChatSettings }): VideoService {
  const root = () => mediaProjectsRoot(deps.settings());
  return {
    async decide(input) {
      const record = readProjectRecord(deps.store, input.slug);
      if (!record || record.conversationId !== input.conversationId) throw httpError(404, '找不到这个视频项目');
      const card = record.cards[input.stage];
      const gate = record[input.stage];
      if (!card || !gate) throw httpError(409, input.stage === 'preview' ? '这个项目还没有预览' : '这个项目还没有成片');
      if (gate.status !== 'pending') throw httpError(409, '这张卡已经处理过了');
      const note = (input.note ?? '').trim().slice(0, 4000);
      if (input.decision === 'revise' && !note) throw httpError(400, '请写下修改意见');
      if (input.stage === 'final' && input.decision === 'cancel') throw httpError(400, '成片只能验收或提修改意见');
      if (input.stage === 'final' && input.decision === 'approve') {
        const audit = finalAudit(deps.store, record.slug, record.repairCycle ?? (record.preview?.status === 'approved' ? record.preview.cycle ?? record.preview.at : ''));
        try {
          if (!isInsidePath(realpathSync(root()), realpathSync(record.dir))) throw new Error('成片目录不属于项目根目录');
          const digest = await fingerprint(finalFile(record.dir, card.block.video ?? ''));
          const report = await reviewReport(record.dir);
          const current = readProjectRecord(deps.store, input.slug);
          const evidence = audit.current();
          if (!gate.mediaDigest || digest !== gate.mediaDigest || !evidence || gate.reviewId !== evidence.id || report.digest !== evidence.reportDigest
            || current?.final?.status !== 'pending' || current.cards.final?.block.id !== card.block.id) throw new Error('成片或质检已变更，请重新送验');
        } catch (error) { throw httpError(409, errorText(error)); }
      }
      const style = input.style && /^[\w-]{1,8}$/.test(input.style) ? input.style : card.block.recommendedStyle;
      const status: VideoPreviewBlock['decision'] = input.decision === 'approve' ? 'approved' : input.decision === 'revise' ? 'revise' : 'cancelled';
      const at = now();
      if (input.stage === 'preview' || status === 'revise') record.repairCycle = status === 'approved' ? gate.cycle ?? at : randomUUID();
      record[input.stage] = { ...gate, status, at, ...(note ? { note } : {}), ...(input.stage === 'preview' ? { style } : {}) };
      const block: VideoPreviewBlock = { ...card.block, decision: status, note, style: input.stage === 'preview' ? style : card.block.style, decidedAt: at };
      record.cards[input.stage] = { ...card, block };
      deps.store.setState(recordKey(record.slug), record);
      updateStateJson(record.dir, record, input.stage === 'preview'
        ? { stage: status === 'approved' ? 'production' : status === 'revise' ? 'storyboard' : 'cancelled', status: status === 'cancelled' ? 'cancelled' : 'in_progress' }
        : { stage: status === 'approved' ? 'delivered' : 'repair', status: status === 'approved' ? 'done' : 'in_progress' });
      if (card.turnId && deps.engine.extensionContext) {
        try { deps.engine.extensionContext(record.conversationId, card.turnId).upsertBlock(block); } catch { /* the conversation still gets the message below */ }
      }
      const label = input.stage === 'preview' ? '预览' : '成片';
      let text: string | null = null;
      if (input.stage === 'preview' && status === 'approved') {
        text = `确认制作：视频项目 ${record.slug} 的预览已确认${style ? `，选用风格 ${style}` : ''}，预算上限 ${card.block.budgetCap} ${card.block.currency}。请启动 ${VIDEO_LEAD} 继续制作项目 ${record.slug}（预览已确认，按 ${join(record.dir, 'state.json')} 继续）。`;
      } else if (status === 'revise') {
        text = `修改意见：视频项目 ${record.slug} 的${label}需要修改：${note}\n请启动 ${VIDEO_LEAD} 按意见修改项目 ${record.slug}，改完重新给我看${label}。`;
      }
      let turnId: string | null = null;
      if (text) turnId = (await deps.engine.send(record.conversationId, { text, delivery: 'followUp' })).turnId;
      return { ok: true, decision: status, turnId };
    },
    file(path) {
      if (typeof path !== 'string' || !isPlatformAbsolute(path) || path.split(/[\\/]/).includes('..')) throw httpError(400, 'path 必须是绝对路径');
      const base = root();
      const resolved = resolve(path);
      if (!isInsidePath(base, resolved)) throw httpError(404, '只能读取视频项目目录里的文件');
      const mime = FILE_TYPES[extname(resolved).toLowerCase()];
      if (!mime) throw httpError(400, '不支持的文件类型');
      let physical: string;
      try { physical = realpathSync(resolved); } catch { throw httpError(404, '文件不存在'); }
      let physicalBase = base;
      try { physicalBase = realpathSync(base); } catch { /* root missing: the check below fails */ }
      if (!isInsidePath(physicalBase, physical)) throw httpError(404, '只能读取视频项目目录里的文件');
      const stat = statSync(physical);
      if (!stat.isFile()) throw httpError(404, '文件不存在');
      if (stat.size > MAX_FILE_BYTES) throw httpError(400, '文件太大');
      return { path: physical, mime, size: stat.size };
    },
  };
}
