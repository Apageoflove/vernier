/** Tests for the video suite: media tool discovery, the video profiles, the preview and acceptance cards, the paid/render gate and /video. */
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { tmpRoot } from "../helpers/platform.ts";
import { createChatHttp, type ChatHttpContext, type ChatHttpHelpers } from "../../src/chat/http.ts";
import { settleMedia, settledSpend } from "../../src/chat/video-controls.ts";
import { VIDEO_KICKOFF } from "../../src/chat/flows.ts";
import { discoverMediaTools, mediaEnv, type MediaTools } from "../../src/chat/media-tools.ts";
import { applySettingsPatch, defaultSettings, openChatStore } from "../../src/chat/store.ts";
import { loadAgentProfiles, subagentExtension } from "../../src/chat/subagents.ts";
import {
  createVideoService, finalRenderReason, isPaidMediaTool, isVideoRequest, mediaProjectsRoot, readProjectRecord, slugsIn, VIDEO_LEAD, videoGate, videoSuite,
} from "../../src/chat/video.ts";
import type {
  ChatEngine, ChatSettings, ChatStore, ChildResult, ChildSessionOptions, Conversation, ConversationContext, EventBus, ModelCatalog, ToolDefinition, Turn, TurnBlock,
  VideoPreviewBlock,
} from "../../src/chat/types.ts";

let root = "";
let runtime = "";
let mediaRoot = "";

before(() => {
  mkdirSync(tmpRoot, { recursive: true });
  root = mkdtempSync(join(tmpRoot, "harness-chat-video-"));
  runtime = join(root, "runtime");
  mediaRoot = join(root, "projects", "video");
  mkdirSync(join(runtime, "chat", "agents"), { recursive: true });
});

after(() => {
  if (root.replace(/\\/gu, "/").startsWith(`${tmpRoot.replace(/\\/gu, "/")}/harness-chat-video-`)) rmSync(root, { recursive: true, force: true });
});

const noMedia: MediaTools = {
  hyperframes: null, hyperframesHome: null, node: process.execPath, ffmpeg: null, ffprobe: null, python: null, whisperModel: null, gsap: null, cacheRoot: null, missing: [],
};

function settingsFor(patch: Partial<ChatSettings> = {}): ChatSettings {
  return { ...defaultSettings(), protectedRoots: [], media: { projectsRoot: mediaRoot }, ...patch };
}

function memoryStore(turns: Array<Pick<Turn, "userText"> & Partial<Turn>> = []) {
  const state = new Map<string, unknown>();
  return {
    turns,
    getState: <T,>(key: string) => (state.has(key) ? structuredClone(state.get(key)) as T : null),
    setState: (key: string, value: unknown) => { state.set(key, structuredClone(value)); },
    listTurns: () => turns.map((t) => ({ attachments: [], ...t }) as Turn),
  };
}

type Harness = { ctx: ConversationContext; blocks: TurnBlock[]; spawns: ChildSessionOptions[]; store: ReturnType<typeof memoryStore> };

function makeCtx(input: { store?: ReturnType<typeof memoryStore>; settings?: ChatSettings; spawn?: (o: ChildSessionOptions) => Promise<ChildResult> } = {}): Harness {
  const blocks: TurnBlock[] = [];
  const spawns: ChildSessionOptions[] = [];
  const store = input.store ?? memoryStore();
  const conversation: Conversation = {
    id: "conv-v", title: "t", project: root, modelId: "auto/deepseek-v4.1-flash", mode: "chat", permission: "full", thinking: "off",
    pinned: false, archived: false, origin: "user", createdAt: "", updatedAt: "", lastStatus: "idle", unread: false,
  };
  const ctx: ConversationContext = {
    conversation, runtime, settings: input.settings ?? settingsFor(), store: store as unknown as ChatStore, bus: {} as EventBus, models: {} as ModelCatalog,
    turnId: () => "turn-1", access: () => "edit",
    upsertBlock: (block) => { const i = blocks.findIndex((b) => b.id === block.id); if (i >= 0) blocks[i] = block; else blocks.push(block); },
    spawnChild: async (options) => {
      spawns.push(options);
      return input.spawn ? input.spawn(options) : { text: "RESULT: PASS\n完成", status: "completed", usage: null, modelId: "m", blocks: [] };
    },
  };
  return { ctx, blocks, spawns, store };
}

function suite(settings: ChatSettings = settingsFor()) {
  return videoSuite({ getSettings: () => settings, media: () => noMedia, newId: () => "agent_test" });
}

type Result = { content: Array<{ type: string; text?: string }>; isError?: boolean; details: unknown };
async function call(tool: ToolDefinition, id: string, params: Record<string, unknown>): Promise<Result> {
  return await tool.execute(id, params as never, undefined, undefined, undefined as never) as unknown as Result;
}
const textOf = (r: Result) => r.content.map((p) => p.text ?? "").join("");

/** Start the director through the Agent tool and return the custom tools and gate it received. */
async function startDirector(h: Harness, s = suite()) {
  const agent = subagentExtension({ getSettings: () => h.ctx.settings, groups: { video: s.group } }).tools!(h.ctx).find((t) => t.name === "Agent")!;
  const result = await call(agent, "call-dir", { description: "做视频", subagent_type: VIDEO_LEAD, task: "做一个 12 秒的动画" });
  assert.equal(result.isError, undefined, textOf(result));
  const options = h.spawns.at(-1)!;
  const byName = new Map((options.customTools ?? []).map((t) => [t.name, t]));
  return { options, byName };
}

it("continues from a failed scaffold without overwriting later project edits", async () => {
  const h = makeCtx();
  const failingCli = join(root, "failed-hyperframes.mjs");
  writeFileSync(failingCli, "console.error('fixture init failure'); process.exitCode = 1;");
  const s = videoSuite({ getSettings: () => h.ctx.settings, media: () => ({ ...noMedia, hyperframes: { path: failingCli, source: "env" } }) });
  const { byName } = await startDirector(h, s);
  const create = byName.get("video_project")!;
  const slug = "scaffold-recovery";
  const result = await call(create, "create", { slug, width: 1280, height: 720, duration: 12 });
  assert.equal(result.isError, undefined, textOf(result));
  assert.match(textOf(result), /hyperframes init 失败/);
  const entry = join(mediaRoot, slug, "comp", "index.html");
  assert.match(readFileSync(entry, "utf8"), /<!doctype html>/i);
  writeFileSync(entry, "<!-- user edit -->");
  const resumed = await call(create, "resume", { slug });
  assert.equal(resumed.isError, undefined, textOf(resumed));
  assert.equal(readFileSync(entry, "utf8"), "<!-- user edit -->");
});

describe("media tool discovery", () => {
  const fake = (paths: string[]) => { const set = new Set(paths.map((p) => p.replace(/\//g, "\\").toLowerCase())); return (p: string) => set.has(p.replace(/\//g, "\\").toLowerCase()); };
  const win = process.platform === "win32";
  const exe = (n: string) => (win ? `${n}.exe` : n);
  const py = (dir: string) => (win ? join(dir, "Scripts", "python.exe") : join(dir, "bin", "python"));

  it("prefers env vars, then the data root's tools, then PATH, then known paths, and reports what is missing in Chinese", () => {
    const data = join(root, "d", "data");
    const toolsDir = join(root, "d", "tools");
    const envHf = join(root, "env-hf");
    const pathBin = join(root, "pathbin");
    const knownFf = join(root, "known-ff");
    const exists = fake([
      join(envHf, "node_modules", "hyperframes", "bin", "hyperframes.mjs"),
      join(toolsDir, "hyperframes", "node_modules", "hyperframes", "bin", "hyperframes.mjs"),
      join(envHf, "node_modules", "gsap", "dist", "gsap.min.js"),
      join(pathBin, exe("ffmpeg")), join(pathBin, exe("ffprobe")), join(knownFf, exe("ffmpeg")),
      py(join(toolsDir, "venv-media")),
      join(root, "d", "cache", "models", "faster-whisper-large-v3", "model.bin"), join(root, "d", "cache"),
    ]);
    const found = discoverMediaTools({ env: { HARNESS_HYPERFRAMES: envHf, PATH: pathBin }, dataRoot: data, exists, known: { ffmpeg: [knownFf], hyperframes: [], python: [], whisperModel: [], cache: [] } });
    assert.equal(found.hyperframes?.source, "env");
    assert.equal(found.hyperframesHome, envHf);
    assert.equal(found.gsap, join(envHf, "node_modules", "gsap", "dist", "gsap.min.js"));
    assert.equal(found.ffmpeg?.source, "path");
    assert.equal(found.ffprobe?.path, join(pathBin, exe("ffprobe")));
    assert.equal(found.python?.source, "data-root");
    assert.equal(found.whisperModel?.path, join(root, "d", "cache", "models", "faster-whisper-large-v3"));
    assert.equal(found.cacheRoot, join(root, "d", "cache"));
    assert.deepEqual(found.missing, []);
    assert.equal(mediaEnv(found).PUPPETEER_CACHE_DIR, join(root, "d", "cache", "puppeteer"));

    const fallback = discoverMediaTools({ env: { PATH: "" }, dataRoot: data, exists, known: { ffmpeg: [knownFf], hyperframes: [], python: [], whisperModel: [], cache: [] } });
    assert.equal(fallback.hyperframes?.source, "data-root");
    assert.equal(fallback.ffmpeg?.source, "known");
    assert.match(fallback.missing.join("\n"), /缺少 gsap/u);
    assert.match(fallback.missing.join("\n"), /缺少 ffprobe/u);

    const none = discoverMediaTools({ env: { PATH: "" }, dataRoot: data, exists: () => false, known: { ffmpeg: [], hyperframes: [], python: [], whisperModel: [], cache: [] } });
    assert.equal(none.missing.length, 4);
    assert.match(none.missing.join("\n"), /缺少 HyperFrames.*HARNESS_HYPERFRAMES/u);
    assert.match(none.missing.join("\n"), /缺少 ffmpeg.*HARNESS_FFMPEG/u);
    assert.match(none.missing.join("\n"), /缺少媒体 Python.*HARNESS_MEDIA_PYTHON/u);
    assert.match(none.missing.join("\n"), /缺少 Whisper 模型.*HARNESS_WHISPER_MODEL/u);
  });

  it("ignores a plain python on PATH that has no faster-whisper", () => {
    const sys = join(root, "sys", win ? "" : "bin");
    const exists = fake([join(sys, win ? "python.exe" : "python3")]);
    const found = discoverMediaTools({ env: { PATH: [sys].join(delimiter) }, dataRoot: join(root, "nodata", "data"), exists, known: { ffmpeg: [], hyperframes: [], python: [], whisperModel: [], cache: [] } });
    assert.equal(found.python, null);
  });
});

describe("video profiles", () => {
  it("loads six video profiles with group video and one lead", () => {
    const video = loadAgentProfiles(join(root, "empty-runtime")).profiles.filter((p) => p.group === "video");
    assert.deepEqual(video.map((p) => p.name).sort(), ["asset-generator", "editor", "motion-coder", "qa-reviewer", "script-writer", "video-director"]);
    assert.deepEqual(video.filter((p) => p.role === "lead").map((p) => p.name), [VIDEO_LEAD]);
    const director = video.find((p) => p.name === VIDEO_LEAD)!;
    for (const rule of [/must be exact, word for word/u, /image\+code/u, /Only acting, emotion/u, /Style frames first, never video first/u, /A\/B\/C/u,
      /Report the budget before anything is spent/u, /Read the whole script before planning/u, /protagonist/u, /opponent/u, /do not pop up one icon per sentence/u]) {
      assert.match(director.body, rule);
    }
    const asset = video.find((p) => p.name === "asset-generator")!;
    for (const rule of [/write the prompt in phases/u, /exactly one change per phase/u, /write emotion as visible action/u, /face and the subtitles stay visible/u,
      /actions land on the spoken words/u, /logos, numbers, text and UI never go into a model prompt/u, /First frame before video/u]) {
      assert.match(asset.body, rule);
    }
    // The original remains the audit source. Test the execution contract separately.
    for (const p of [director, asset]) assert.ok(!p.systemPrompt.includes(p.body));
    for (const rule of [/逐字精确内容用代码/, /静图加代码/, /仅表演、情绪/, /先出 A\/B\/C 首帧/, /再做 480p 草片/,
      /消费前报预算/, /先 video_project 读 state.json 和全稿/, /主角/, /对手/, /不逐句堆图标/]) assert.match(director.systemPrompt, rule);
    for (const rule of [/按时间分段/, /每段一个变化/, /情绪用可见动作/, /脸与字幕保持可见/, /动作对齐触发词/,
      /标志、数字、文字、界面仅用代码/, /先首帧后短片/]) assert.match(asset.systemPrompt, rule);
    assert.doesNotMatch(director.systemPrompt, /Attribution:/u);
  });

  it("keeps the suite out of the general list until a video task appears, but always names it in one line", () => {
    const s = suite();
    const plain = makeCtx({ store: memoryStore([{ userText: "帮我修个 bug" }]) });
    const description = subagentExtension({ getSettings: () => plain.ctx.settings, groups: { video: s.group } }).tools!(plain.ctx)[0]!.description;
    assert.doesNotMatch(description, /- video-director: /u);
    assert.doesNotMatch(description, /- motion-coder: |- script-writer: |- qa-reviewer: /u);
    assert.equal(description.split("\n").filter((line) => line.includes("/video")).length, 1);
    assert.match(description, /视频套件：用 \/video 或 subagent_type="video-director" 启动/u);

    const kicked = makeCtx({ store: memoryStore([{ userText: VIDEO_KICKOFF }]) });
    const listed = subagentExtension({ getSettings: () => kicked.ctx.settings, groups: { video: s.group } }).tools!(kicked.ctx)[0]!.description;
    assert.match(listed, /- video-director: /u);
    assert.doesNotMatch(listed, /- motion-coder: /u, "workers are never listed");
    assert.ok(isVideoRequest("用纯代码做一个12秒的动画，讲‘执衡：每一步都验证’"));
    assert.ok(isVideoRequest("给这个口播视频做一个10秒左右的开头动画"));
    assert.ok(!isVideoRequest("修复登录接口的 bug"));
  });

  it("refuses workers through the Agent tool and refuses the suite without its hooks", async () => {
    const h = makeCtx({ store: memoryStore([{ userText: VIDEO_KICKOFF }]) });
    const agent = subagentExtension({ getSettings: () => h.ctx.settings, groups: { video: suite().group } }).tools!(h.ctx)[0]!;
    const worker = await call(agent, "c1", { description: "x", subagent_type: "motion-coder", task: "render" });
    assert.equal(worker.isError, true);
    assert.match(textOf(worker), /由 video-director 调度/u);
    const bare = subagentExtension({ getSettings: () => h.ctx.settings }).tools!(h.ctx)[0]!;
    const off = await call(bare, "c2", { description: "x", subagent_type: VIDEO_LEAD, task: "做视频" });
    assert.match(textOf(off), /套件当前没有启用/u);
    assert.equal(h.spawns.length, 0);
  });

  it("starts the director in the media root with the video tools, an environment section and the gate", async () => {
    const h = makeCtx();
    const { options, byName } = await startDirector(h);
    assert.equal(options.cwd, mediaRoot);
    assert.deepEqual([...byName.keys()], ["video_project", "video_worker", "video_preview", "video_final"]);
    assert.match(options.systemPrompt, /本机媒体环境/u);
    assert.match(options.systemPrompt, /没有连接付费媒体服务/u);
    assert.match(options.systemPrompt, /video_preview/u);
    assert.equal(typeof options.toolGuard, "function");
    assert.match(options.writeGuard?.(join(root, "elsewhere.txt")) ?? "", /只能写入视频项目目录/u);
    assert.equal(options.writeGuard?.(join(mediaRoot, "a", "brief.md")), null);
  });

  it("exempts video project files from the code verify gate", () => {
    const h = makeCtx();
    const group = suite().group;
    assert.equal(group.verifyExempt?.(h.ctx, join(mediaRoot, "a", "comp", "index.html")), true);
    assert.equal(group.verifyExempt?.(h.ctx, join(root, "src", "a.ts")), false);
  });

  it("refuses a media root inside a protected root", async () => {
    const settings = settingsFor({ protectedRoots: [root] });
    const h = makeCtx({ settings });
    const agent = subagentExtension({ getSettings: () => settings, groups: { video: suite(settings).group } }).tools!(h.ctx)[0]!;
    const result = await call(agent, "c3", { description: "x", subagent_type: VIDEO_LEAD, task: "做视频" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /受保护目录/u);
  });
});

async function previewProject(h: Harness, slug: string, s = suite()) {
  const { options, byName } = await startDirector(h, s);
  const created = await call(byName.get("video_project")!, "p1", { slug, title: "执衡：每一步都验证", width: 1280, height: 720, duration: 12 });
  assert.equal(created.isError, undefined, textOf(created));
  const dir = join(mediaRoot, slug);
  writeFileSync(join(dir, "preview", "frames", "frame-00-at-1s.png"), "png");
  writeFileSync(join(dir, "preview", "contact_sheet.jpg"), "jpg");
  writeFileSync(join(dir, "preview", "animatic_480p.mp4"), "mp4");
  writeFileSync(join(dir, "preview", "preview.md"), "# 预览\n三个镜头");
  return { options, byName, dir };
}

describe("video_preview tool and card", () => {
  it("creates the project, shows a pending preview card and records it in the store and state.json", async () => {
    const h = makeCtx();
    const { byName, dir } = await previewProject(h, "card-demo");
    assert.ok(existsSync(join(dir, "comp", "index.html")));
    assert.match(readFileSync(join(dir, "comp", "index.html"), "utf8"), /window\.__timelines\["main"\]/u);
    const missing = await call(byName.get("video_preview")!, "v0", { project: "card-demo", style_frames: ["preview/frames/nope.png"], contact_sheet: "preview/contact_sheet.jpg", animatic: "preview/animatic_480p.mp4", cost_estimate: 0, budget_cap: 0 });
    assert.equal(missing.isError, true);
    const over = await call(byName.get("video_preview")!, "v1", { project: "card-demo", style_frames: ["preview/frames/frame-00-at-1s.png"], contact_sheet: "preview/contact_sheet.jpg", animatic: "preview/animatic_480p.mp4", cost_estimate: 5, budget_cap: 2 });
    assert.match(textOf(over), /超过申请的预算上限/u);
    const outside = await call(byName.get("video_preview")!, "v2", { project: "card-demo", style_frames: [join(root, "x.png")], contact_sheet: "preview/contact_sheet.jpg", animatic: "preview/animatic_480p.mp4", cost_estimate: 0, budget_cap: 0 });
    assert.match(textOf(outside), /必须在项目目录/u);
    const shown = await call(byName.get("video_preview")!, "v3", {
      project: "card-demo", style_frames: ["preview/frames/frame-00-at-1s.png"], contact_sheet: "preview/contact_sheet.jpg", animatic: "preview/animatic_480p.mp4",
      cost_estimate: 0, budget_cap: 0, styles: [{ id: "A", label: "科技蓝", frame: "preview/frames/frame-00-at-1s.png" }], recommended_style: "A",
    });
    assert.equal(shown.isError, undefined, textOf(shown));
    assert.match(textOf(shown), /RESULT: BLOCKED/u);
    const card = h.blocks.find((b): b is VideoPreviewBlock => b.kind === "video_preview")!;
    assert.equal(card.stage, "preview");
    assert.equal(card.decision, "pending");
    assert.equal(card.video, join(dir, "preview", "animatic_480p.mp4"));
    assert.deepEqual(card.frames, [join(dir, "preview", "frames", "frame-00-at-1s.png")]);
    assert.equal(card.summary, "# 预览\n三个镜头");
    assert.equal(readProjectRecord(h.store, "card-demo")?.preview?.status, "pending");
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    assert.equal(state.stage, "preview");
    assert.equal(state.approvals.preview.status, "pending");
    const early = await call(byName.get("video_final")!, "f0", { project: "card-demo" });
    assert.match(textOf(early), /还没有被用户确认/u);
  });

  it("resumes the saved frame rate across director runs and accepts an explicit change", async () => {
    const h = makeCtx();
    const slug = "resume-format";
    const initial = await startDirector(h);
    const stateFile = join(mediaRoot, slug, "state.json");
    const fps = () => JSON.parse(readFileSync(stateFile, "utf8")).format.fps;
    const created = await call(initial.byName.get("video_project")!, "create", { slug, fps: 24 });
    assert.equal(created.isError, undefined, textOf(created));
    assert.equal(fps(), 24);
    const resumed = await startDirector(h);
    const project = resumed.byName.get("video_project")!;
    const reopened = await call(project, "resume", { slug });
    assert.equal(reopened.isError, undefined, textOf(reopened));
    assert.equal(fps(), 24);
    const changed = await call(project, "change", { slug, fps: 60 });
    assert.equal(changed.isError, undefined, textOf(changed));
    assert.equal(fps(), 60);
  });

  it("refuses a slug owned by another conversation", async () => {
    const h = makeCtx();
    const { byName } = await startDirector(h);
    await call(byName.get("video_project")!, "p", { slug: "owned" });
    const other = makeCtx({ store: h.store });
    other.ctx.conversation.id = "conv-other";
    const { byName: otherTools } = await startDirector(other);
    const taken = await call(otherTools.get("video_project")!, "p", { slug: "owned" });
    assert.match(textOf(taken), /已属于另一个对话/u);
  });
});

describe("paid generation and final render gate", () => {
  it("classifies paid tools and final renders", () => {
    for (const name of ["generate_video", "minimax__text_to_image", "mcp__flova__creation_quick_generate", "text_to_audio", "image_edit"]) assert.ok(isPaidMediaTool(name), name);
    for (const name of ["query_video_generation", "mcp__flova__creation_quick_status", "list_voices", "read", "powershell", "creation_upload_ticket"]) assert.ok(!isPaidMediaTool(name), name);
    assert.equal(finalRenderReason("& 'node' 'hf.mjs' render F:\\p\\a\\comp -o F:\\p\\a\\preview\\animatic_full.mp4 --quality draft --fps 15"), null);
    assert.match(finalRenderReason("& 'node' 'hf.mjs' render F:\\p\\a\\comp -o F:\\p\\a\\renders\\main.mp4 --quality standard") ?? "", /完整渲染/u);
    assert.match(finalRenderReason("node hf.mjs render comp -o preview/x.mp4") ?? "", /完整渲染/u, "a non-draft render to preview is still a full render");
    assert.match(finalRenderReason("ffmpeg -y -i renders\\main.mp4 -c copy final\\demo.mp4") ?? "", /final/u);
    assert.equal(finalRenderReason("ffprobe -v error final\\demo.mp4"), null);
    assert.equal(finalRenderReason("hyperframes lint comp; hyperframes snapshot comp --at 1"), null);
    assert.match(finalRenderReason('ffmpeg -i input/source.mp4 renders/movie.mp4') ?? '', /正式渲染/);
    assert.equal(finalRenderReason('ffmpeg -i "final/test.mp4" -frames:v 1 qa/frame.jpg'), null);
    assert.match(finalRenderReason('node hf render comp --quality draft -o preview/../final/movie.mp4') ?? '', /完整渲染/);
    assert.match(finalRenderReason('node hf render comp --quality draft -o preview/x.mp4 -o final/movie.mp4') ?? '', /完整渲染/);
    assert.deepEqual(slugsIn(`ffmpeg -i ${join(mediaRoot, "demo-one", "renders", "a.mp4")} x`, mediaRoot), ["demo-one"]);
  });

  it("denies paid tools and final renders before approval, allows them after, and keeps a zero budget code-only", async () => {
    const settings = settingsFor();
    const s = suite(settings);
    const h = makeCtx({ settings });
    const { options, byName, dir } = await previewProject(h, "gate-demo", s);
    const guard = options.toolGuard!;
    const finalCmd = `& 'node' 'hf.mjs' render ${join(dir, "comp")} -o ${join(dir, "renders", "main.mp4")} --quality standard --fps 30`;
    const draftCmd = `& 'node' 'hf.mjs' render ${join(dir, "comp")} -o ${join(dir, "preview", "animatic_full.mp4")} --quality draft --fps 15`;
    const encodeCmd = `ffmpeg -y -i ${join(dir, "renders", "main.mp4")} ${join(dir, "final", "gate-demo.mp4")}`;
    assert.match(guard("generate_video", {}) ?? "", /要等用户确认项目 gate-demo 的预览/u);
    assert.match(guard("powershell", { command: finalCmd }) ?? "", /确认预览之后/u);
    assert.match(guard("powershell", { command: encodeCmd }) ?? "", /确认预览之后/u);
    assert.match(guard("write", { path: join(dir, "final", "x.mp4") }) ?? "", /final/u);
    assert.equal(guard("powershell", { command: draftCmd }), null, "the draft animatic is allowed before approval");
    assert.equal(guard("read", { path: join(dir, "brief.md") }), null);
    assert.equal(s.extension.toolGuard!(h.ctx, "powershell", { command: finalCmd }) !== null, true, "the main session is gated too");
    assert.equal(s.extension.toolGuard!(h.ctx, "powershell", { command: "npm test" }), null);

    await call(byName.get("video_preview")!, "v", { project: "gate-demo", style_frames: ["preview/frames/frame-00-at-1s.png"], contact_sheet: "preview/contact_sheet.jpg", animatic: "preview/animatic_480p.mp4", cost_estimate: 0, budget_cap: 0 });
    // Editing state.json by hand must not open the gate: the store is authoritative.
    const forged = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    forged.approvals.preview.status = "approved";
    writeFileSync(join(dir, "state.json"), JSON.stringify(forged));
    assert.notEqual(guard("powershell", { command: finalCmd }), null);

    const sends: Array<{ id: string; text: string }> = [];
    const engine = { send: async (id: string, input: { text: string }) => { sends.push({ id, text: input.text }); return { turnId: "t2" }; } } as unknown as ChatEngine;
    const service = createVideoService({ store: h.store as unknown as ChatStore, engine, settings: () => settings });
    await assert.rejects(service.decide({ conversationId: "conv-v", slug: "gate-demo", stage: "preview", decision: "revise" }), /修改意见/u);
    await assert.rejects(service.decide({ conversationId: "other", slug: "gate-demo", stage: "preview", decision: "approve" }), /找不到/u);
    const approved = await service.decide({ conversationId: "conv-v", slug: "gate-demo", stage: "preview", decision: "approve", style: "A" });
    assert.equal(approved.decision, "approved");
    assert.match(sends[0]!.text, /确认制作.*gate-demo.*video-director/su);
    await assert.rejects(service.decide({ conversationId: "conv-v", slug: "gate-demo", stage: "preview", decision: "approve" }), /已经处理过/u);
    assert.match(guard("powershell", { command: finalCmd }) ?? "", /motion-coder/);
    for (const agent of ["script-writer", "asset-generator", "qa-reviewer", "motion-coder", "editor"]) {
      await call(byName.get("video_worker")!, agent, { project: "gate-demo", agent, task: "check" });
      const check = h.spawns.at(-1)!.toolGuard!;
      assert.equal(check("powershell", { command: encodeCmd }) === null, ["motion-coder", "editor"].includes(agent));
      assert.equal(check("powershell", { command: draftCmd }), null);
      assert.equal(check("minimax__query_status", {}), null);
      assert.match(check("generate_video", {}) ?? "", /预算为 0/);
    }
    assert.match(guard("generate_video", {}) ?? "", /预算为 0/u, "a zero budget never allows paid calls");
    assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).approvals.preview.status, "approved");
    assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).stage, "production");

    writeFileSync(join(dir, "final", "gate-demo.mp4"), "mp4");
    const delivered = await call(byName.get("video_final")!, "f1", { project: "gate-demo", spent: 0 });
    assert.equal(delivered.isError, true);
    assert.equal(readProjectRecord(h.store, "gate-demo")?.final, null);
  });

  it("repairs and accepts only the reviewed bytes of a local film", async (t) => {
    const media = discoverMediaTools();
    if (!media.ffmpeg || !media.ffprobe) return t.skip("requires local ffmpeg and ffprobe");
    const settings = settingsFor();
    const slug = "real-film";
    const dir = join(mediaRoot, slug);
    const video = join(dir, "final", `${slug}.mp4`);
    const reportPath = join(dir, "qa", "report.md");
    const h = makeCtx({ settings, spawn: async (o) => {
      let text = "预览材料已就绪，请核对项目文件。";
      const identity = o.prompt.match(/^REVIEW: .*\nSHA256: [a-f0-9]{64}\nCRITICAL: 0$/m);
      if (identity) {
        text = `RESULT: PASS\nVERDICT: PASS\n${identity[0]}\nPASS fixture: one second of generated picture and tone`;
        writeFileSync(reportPath, text);
      }
      return { text, status: "completed", usage: null, modelId: "fixture", blocks: [] };
    } });
    const s = videoSuite({ getSettings: () => settings, media: () => ({ ...noMedia, ffprobe: media.ffprobe }) });
    const { byName } = await previewProject(h, slug, s);
    await call(byName.get("video_project")!, "format", { slug, width: 160, height: 96, fps: 25, duration: 1 });
    await call(byName.get("video_preview")!, "preview", { project: slug, style_frames: ["preview/frames/frame-00-at-1s.png"], contact_sheet: "preview/contact_sheet.jpg", animatic: "preview/animatic_480p.mp4", cost_estimate: 0, budget_cap: 0 });
    const service = createVideoService({ store: h.ctx.store, engine: { send: async () => ({ turnId: "t" }) } as unknown as ChatEngine, settings: () => settings });
    const decision = { conversationId: "conv-v", slug, decision: "approve" } as const;
    await service.decide({ ...decision, stage: "preview" });
    const deliver = () => call(byName.get("video_final")!, "deliver", { project: slug, spent: 100 });
    const review = () => call(byName.get("video_worker")!, "qa", { project: slug, agent: "qa-reviewer", task: "检查成片", inputs: [video] });
    const render = (color: string) => execFileSync(media.ffmpeg!.path, ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=${color}:s=160x96:r=25`, "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", "-c:v", "libx264", "-c:a", "aac", video]);
    render("blue");
    writeFileSync(reportPath, "RESULT: PASS\nVERDICT: PASS\nold report");
    assert.match(textOf(await deliver()), /第 1\/2 轮返修/u);
    const submitted = await review();
    assert.equal(submitted.isError, undefined);
    assert.equal((submitted.details as { verdict?: string } | undefined)?.verdict, undefined);
    assert.equal(readProjectRecord(h.store, slug)?.final, null);
    render("red");
    assert.match(textOf(await deliver()), /第 2\/2 轮返修/u);
    assert.equal(readProjectRecord(h.store, slug)?.final, null);
    assert.equal((await review()).isError, undefined);
    const result = await deliver();
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(readProjectRecord(h.store, slug)?.cards.final?.block.durationSec, 1);
    assert.equal(readProjectRecord(h.store, slug)?.cards.final?.block.spent, 0, "agent-reported spending cannot override the ledger");
    render("green");
    await assert.rejects(service.decide({ ...decision, stage: "final" }), /重新送验/u);
    assert.equal((await review()).isError, undefined);
    assert.equal((await deliver()).isError, undefined);
    await assert.rejects(service.decide({ ...decision, stage: "final", decision: "cancel" }), /验收/u);
    assert.equal((await service.decide({ ...decision, stage: "final" })).decision, "approved");
  });

  it("allows paid tools only with an approved non-zero budget", async () => {
    const settings = settingsFor();
    const h = makeCtx({ settings });
    const { options, byName } = await previewProject(h, "paid-demo", suite(settings));
    await call(byName.get("video_preview")!, "v", { project: "paid-demo", style_frames: ["preview/frames/frame-00-at-1s.png"], contact_sheet: "preview/contact_sheet.jpg", animatic: "preview/animatic_480p.mp4", cost_estimate: 3, budget_cap: 10 });
    assert.notEqual(options.toolGuard!("minimax__generate_video", {}), null);
    const service = createVideoService({ store: h.store as unknown as ChatStore, engine: { send: async () => ({ turnId: "t" }) } as unknown as ChatEngine, settings: () => settings });
    await service.decide({ conversationId: "conv-v", slug: "paid-demo", stage: "preview", decision: "approve" });
    assert.match(options.toolGuard!("minimax__generate_video", {}) ?? "", /asset-generator/);
    await call(byName.get("video_worker")!, "asset", { project: "paid-demo", agent: "asset-generator", task: "check" });
    assert.match(h.spawns.at(-1)!.toolGuard!("minimax__generate_video", { upperBound: 1 }) ?? "", /可核对/);
    // Two independent connections to the same on-disk project, with a trusted offline quote.
    const runtimeDir = join(root, "budget-test");
    mkdirSync(join(runtimeDir, "chat"), { recursive: true });
    const first = openChatStore(runtimeDir);
    let second = openChatStore(runtimeDir);
    try {
      first.setState("video:project:paid-demo", readProjectRecord(h.store, "paid-demo"));
      const tool = "generate_video";
      const request = (store: ChatStore, id: string) => videoGate({ store, conversationId: "conv-v", root: mediaRoot, bound: "paid-demo", videoChild: true, active: true, role: "asset-generator",
        pricing: () => ({ operationId: id, currency: "CNY", upperBound: 6 }) }, tool, {});
      const requests = await Promise.all([first, second].map((store, index) => Promise.resolve().then(() => request(store, String(index)))));
      assert.equal(requests[0], null);
      assert.match(requests[1] ?? "", /剩余批准预算不足/);
      assert.match(request(second, "0") ?? "", /不能重复派发/);
      assert.equal(settledSpend(second, "paid-demo"), null);
      first.db.close();
      second.db.close();
      second = openChatStore(runtimeDir);
      assert.match(request(second, "0") ?? "", /不能重复派发/);
      assert.throws(() => settleMedia(second, "paid-demo", tool, "0", 7), /不符/);
      settleMedia(second, "paid-demo", tool, "0", 4);
      settleMedia(second, "paid-demo", tool, "0", 4);
      assert.equal(request(second, "1"), null);
      settleMedia(second, "paid-demo", tool, "1", 6);
      assert.equal(settledSpend(second, "paid-demo"), 10);
      assert.match(request(second, "2") ?? "", /剩余批准预算不足/);
    } finally { if (first.db.isOpen) first.db.close(); second.db.close(); }
    assert.equal(videoGate({ store: h.store, conversationId: "conv-v", root: mediaRoot, bound: null, videoChild: false, active: false }, "generate_video", {}), null, "unrelated chats are not gated");
  });

  it("bounds storyboard, asset, motion, edit and QA failures across director restarts", async () => {
    const h = makeCtx({ spawn: async o => ({ text: o.customTools?.length ? "已准备分镜草案。" : "RESULT: ISSUES\n素材未就绪", status: "completed", usage: null, modelId: "fixture", blocks: [] }) });
    const slug = "bounded-stages";
    const { byName } = await previewProject(h, slug);
    for (const agent of ["script-writer", "asset-generator", "motion-coder", "editor", "qa-reviewer"]) {
      const work = (tools: typeof byName) => call(tools.get("video_worker")!, agent, { project: slug, agent, task: "bounded failure" });
      assert.match(textOf(await work(byName)), /第 1\/2/);
      assert.match(textOf(await work(byName)), /第 2\/2/);
      assert.match(textOf(await work(byName)), /两轮自动返修已用完/);
      const resumed = await startDirector(h);
      const count = h.spawns.length;
      assert.match(textOf(await work(resumed.byName)), /两轮自动返修已用完/);
      assert.equal(h.spawns.length, count);
    }
    await call(byName.get("video_preview")!, "preview", { project: slug, style_frames: ["preview/frames/frame-00-at-1s.png"], contact_sheet: "preview/contact_sheet.jpg", animatic: "preview/animatic_480p.mp4", cost_estimate: 0, budget_cap: 0 });
    const service = createVideoService({ store: h.ctx.store, engine: { send: async () => ({ turnId: "t" }) } as unknown as ChatEngine, settings: settingsFor });
    await service.decide({ conversationId: "conv-v", slug, stage: "preview", decision: "revise", note: "重新分镜" });
    const resumed = await call(byName.get("video_worker")!, "resume", { project: slug, agent: "script-writer", task: "retry" });
    assert.match(textOf(resumed), /第 1\/2/);
  });

  it("passes the gate to workers and confines them to the project folder", async () => {
    const h = makeCtx();
    const { byName, dir } = await previewProject(h, "worker-demo");
    const result = await call(byName.get("video_worker")!, "w1", { agent: "qa-reviewer", project: "worker-demo", description: "质检", task: "检查动画小样", inputs: ["preview/animatic_480p.mp4"] });
    assert.equal(result.isError, undefined, textOf(result));
    const child = h.spawns.at(-1)!;
    assert.equal(child.cwd, dir);
    assert.match(child.prompt, /preview[\\/]animatic_480p\.mp4/u);
    assert.match(child.writeGuard?.(join(dir, "comp", "index.html")) ?? "", /qa-reviewer 只能写入/u);
    assert.equal(child.writeGuard?.(join(dir, "qa", "report.md")), null);
    assert.notEqual(child.toolGuard?.("generate_video", {}), null);
    const unknown = await call(byName.get("video_worker")!, "w2", { agent: "video-director", project: "worker-demo", description: "x", task: "x" });
    assert.match(textOf(unknown), /未知的视频子代理/u);
    const card = h.blocks.find((b) => b.kind === "subagent" && b.id === "video-agent:w1");
    assert.equal(card?.kind === "subagent" && card.status, "completed");
  });
});

describe("/video command and HTTP routes", () => {
  const helpers = (body: Record<string, unknown>, sink: { sent?: unknown }): ChatHttpHelpers => ({
    readJson: async () => body,
    send: async (result) => { sink.sent = result; },
    call: async (operation) => operation(),
    fail: (status, message) => { throw Object.assign(new Error(message), { status }); },
    securityHeaders: () => undefined,
  });

  it("lists /video with a kickoff template, validates media settings and routes decisions", async () => {
    let settings = settingsFor();
    const decisions: unknown[] = [];
    const ctx = {
      bus: { emit() {}, subscribe: () => () => {}, since: () => [] },
      settings: { get: () => settings, update: (patch: Partial<ChatSettings>) => { settings = { ...settings, ...patch }; return settings; } },
      models: { list: () => [] }, engine: { listConversations: () => [] }, skills: { list: () => [] },
      memory: { read: () => ({ memory: "", user: "" }), write: () => undefined },
      video: { decide: async (input: unknown) => { decisions.push(input); return { ok: true }; }, file: () => ({ path: "", mime: "image/png", size: 0 }) },
      version: "1",
    } as unknown as ChatHttpContext;
    const http = createChatHttp(ctx, { pingMs: 60_000 });
    const sink: { sent?: unknown } = {};
    const req = (url: string, method = "POST") => ({ method, url, headers: {} }) as IncomingMessage;
    await http.handle("/api/chat/bootstrap", req("/api/chat/bootstrap", "GET"), {} as ServerResponse, helpers({}, sink));
    const video = (sink.sent as { commands: Array<{ name: string; template?: string; action: string }> }).commands.find((c) => c.name === "/video");
    assert.equal(video?.action, "client");
    for (const part of [/【视频任务】/u, /video-director/u, /给我做这个视频的动画/u, /时长：/u, /画幅：/u, /风格偏好：/u, /预算：/u, /预览卡/u]) assert.match(video?.template ?? "", part);
    assert.ok(isVideoRequest(video!.template!));

    await http.handle("/api/chat/video/decision", req("/api/chat/video/decision"), {} as ServerResponse,
      helpers({ conversationId: "c", slug: "s", stage: "preview", decision: "approve", style: "B" }, sink));
    assert.deepEqual(decisions[0], { conversationId: "c", slug: "s", stage: "preview", decision: "approve", style: "B" });
    await assert.rejects(http.handle("/api/chat/video/decision", req("/api/chat/video/decision"), {} as ServerResponse, helpers({ conversationId: "c", slug: "s", stage: "preview", decision: "yes" }, sink)));
    await assert.rejects(http.handle("/api/chat/video/decision", req("/api/chat/video/decision"), {} as ServerResponse, helpers({ conversationId: "c", slug: "s", stage: "preview", decision: "approve", extra: 1 }, sink)));

    await http.handle("/api/chat/settings", req("/api/chat/settings"), {} as ServerResponse, helpers({ media: { projectsRoot: join(root, "media-b") } }, sink));
    assert.equal(settings.media?.projectsRoot, join(root, "media-b"));
    settings = { ...settings, protectedRoots: [root] };
    await assert.rejects(http.handle("/api/chat/settings", req("/api/chat/settings"), {} as ServerResponse, helpers({ media: { projectsRoot: join(root, "inside") } }, sink)), /outside the protected roots/u);
    http.close();
  });

  it("stores the media root setting only outside protected roots and defaults it next to the data root", () => {
    assert.equal(applySettingsPatch(defaultSettings(), { media: { projectsRoot: join(root, "m") } }).media?.projectsRoot, join(root, "m"));
    const blocked = applySettingsPatch({ ...defaultSettings(), protectedRoots: [root] }, { media: { projectsRoot: join(root, "m") } });
    assert.notEqual(blocked.media?.projectsRoot, join(root, "m"));
    assert.match(mediaProjectsRoot({ media: { projectsRoot: null } }, { HARNESS_DATA_ROOT: join(root, "data") }), /projects[\\/]video$/u);
  });

  it("serves only media files under the projects root", () => {
    const settings = settingsFor();
    const service = createVideoService({ store: memoryStore() as unknown as ChatStore, engine: {} as ChatEngine, settings: () => settings });
    mkdirSync(join(mediaRoot, "files-demo", "preview"), { recursive: true });
    writeFileSync(join(mediaRoot, "files-demo", "preview", "a.png"), "png");
    writeFileSync(join(mediaRoot, "files-demo", "secret.json"), "{}");
    writeFileSync(join(root, "outside.png"), "png");
    assert.equal(service.file(join(mediaRoot, "files-demo", "preview", "a.png")).mime, "image/png");
    assert.throws(() => service.file(join(root, "outside.png")), /只能读取视频项目目录/u);
    assert.throws(() => service.file(join(mediaRoot, "files-demo", "secret.json")), /不支持的文件类型/u);
    assert.throws(() => service.file(`${mediaRoot}/files-demo/../../outside.png`), /绝对路径/u);
    assert.throws(() => service.file("preview/a.png"), /绝对路径/u);
  });
});
