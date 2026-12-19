/** Tests for the subagent policy: file ownership, parallel writer rejection, briefs, delegation records, the verify gate and the kickoff commands. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { tmpRoot } from "../helpers/platform.ts";
import { createChatHttp, type ChatHttpContext, type ChatHttpHelpers } from "../../src/chat/http.ts";
import { findOwnershipOverlap, ownsPath, parseOwnedPatterns, sharedHotPatterns } from "../../src/chat/ownership.ts";
import { applySettingsPatch, defaultSettings } from "../../src/chat/store.ts";
import { buildChildPrompt, subagentExtension } from "../../src/chat/subagents.ts";
import { assessVerifyGate, parseVerdict, VERIFY_GATE_NOTICE_ID } from "../../src/chat/verify-gate.ts";
import type {
  ChatSettings, ChatStore, ChildResult, ChildSessionOptions, Conversation, ConversationContext, EventBus, ModelCatalog, ToolDefinition, Turn, TurnBlock,
} from "../../src/chat/types.ts";

let root = "";
let project = "";
let runtime = "";

before(() => {
  mkdirSync(tmpRoot, { recursive: true });
  root = mkdtempSync(join(tmpRoot, "harness-chat-policy-"));
  project = join(root, "project");
  runtime = join(root, "runtime");
  mkdirSync(project, { recursive: true });
});
after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

function settingsWith(patch: Partial<ChatSettings["subagents"]> = {}): ChatSettings {
  const settings = defaultSettings();
  settings.subagents = { ...settings.subagents, maxParallel: 8, ...patch };
  return settings;
}

type Card = Extract<TurnBlock, { kind: "subagent" }>;

function harness(input: { settings?: ChatSettings; access?: "read" | "edit"; spawn?: (options: ChildSessionOptions) => Promise<ChildResult> } = {}) {
  const blocks = new Map<string, TurnBlock>();
  const spawns: ChildSessionOptions[] = [];
  const conversation: Conversation = {
    id: "conv-policy", title: "t", project, modelId: "parent-model", mode: "chat", permission: "auto-edit", thinking: "off",
    pinned: false, archived: false, origin: "user", createdAt: "", updatedAt: "", lastStatus: "idle", unread: false,
  };
  const ctx: ConversationContext = {
    conversation, runtime, settings: input.settings ?? settingsWith(), store: {} as ChatStore, bus: {} as EventBus, models: {} as ModelCatalog,
    turnId: () => "turn-1", access: () => input.access ?? "edit",
    upsertBlock: (block) => { blocks.set(block.id, structuredClone(block)); },
    spawnChild: async (options) => {
      spawns.push(options);
      return input.spawn ? input.spawn(options) : { text: "RESULT: PASS\ndone", status: "completed", usage: null, modelId: "m", blocks: [] };
    },
  };
  const extension = subagentExtension();
  const tool = (extension.tools?.(ctx) ?? []).find((t) => t.name === "Agent") as ToolDefinition;
  const call = async (id: string, params: Record<string, unknown>) =>
    (await tool.execute(id, params as never, undefined, undefined, undefined as never)) as unknown as { content: Array<{ text?: string }>; isError?: boolean; details: Record<string, unknown> };
  const card = (id: string) => blocks.get(`agent:${id}`) as Card | undefined;
  return { ctx, extension, tool, call, card, blocks, spawns };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const writerBrief = (files: string[] | undefined, extra: Record<string, unknown> = {}) => ({
  description: "实现切片", subagent_type: "implement", task: "do the slice", done_means: "node --test exits 0", ...(files ? { files } : {}), ...extra,
});

describe("ownership patterns", () => {
  it("matches owned files, directories and globs, and nothing else", () => {
    const owned = parseOwnedPatterns(["src/a.ts", "lib", "tests/**/*.test.ts"], project);
    assert.equal(ownsPath(owned, join(project, "src", "a.ts")), true);
    assert.equal(ownsPath(owned, join(project, "src", "b.ts")), false);
    assert.equal(ownsPath(owned, join(project, "lib", "deep", "x.js")), true);
    assert.equal(ownsPath(owned, join(project, "tests", "chat", "x.test.ts")), true);
    assert.equal(ownsPath(owned, join(project, "tests", "x.ts")), false);
    assert.equal(ownsPath(owned, join(project, "src", "a.ts.bak")), false);
  });

  it("finds overlaps between exact paths, directories and globs", () => {
    const a = parseOwnedPatterns(["src/a.ts", "src/util/**"], project);
    assert.deepEqual(findOwnershipOverlap(a, parseOwnedPatterns(["src/b.ts"], project)), []);
    assert.deepEqual(findOwnershipOverlap(a, parseOwnedPatterns(["./src/a.ts"], project)), [["src/a.ts", "./src/a.ts"]]);
    assert.equal(findOwnershipOverlap(a, parseOwnedPatterns(["src/util/x.ts"], project)).length, 1);
    assert.equal(findOwnershipOverlap(parseOwnedPatterns(["src"], project), parseOwnedPatterns(["src/z/q.ts"], project)).length, 1);
    assert.equal(findOwnershipOverlap(parseOwnedPatterns(["src/*.ts"], project), parseOwnedPatterns(["src/**/*.js"], project)).length, 1, "globs with nested prefixes overlap conservatively");
    assert.deepEqual(findOwnershipOverlap(parseOwnedPatterns(["src/a/*.ts"], project), parseOwnedPatterns(["src/b/*.ts"], project)), []);
  });

  it("flags manifests, lockfiles and migrations as shared hot files", () => {
    assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(["package.json", "src/a.ts", "pnpm-lock.yaml", "db/migrations/001.sql", "*.json"], project)),
      ["package.json", "pnpm-lock.yaml", "db/migrations/001.sql", "*.json"]);
    assert.deepEqual(sharedHotPatterns(parseOwnedPatterns(["src/**", "docs/guide.md"], project)), []);
  });
});

describe("parallel writers", () => {
  it("rejects a second writer whose files overlap the running one, and logs the decision on the card", async () => {
    const release = deferred();
    const owned = ["src/a.ts", "src/shared.ts"];
    const values = () => owned.map(name => readFileSync(join(project, name), "utf8"));
    const h = harness({ spawn: async () => {
      await release.promise;
      mkdirSync(join(project, "src"), { recursive: true });
      for (const name of owned) writeFileSync(join(project, name), name);
      return { text: "提交两份文件供验收。", status: "completed", usage: null, modelId: "m", blocks: [] };
    } });
    h.ctx.hostCheck = () => ({
      scope: project, revision: 1, runner: "check-owned-files", required: owned,
      snapshot: () => JSON.stringify(values()),
      run: async () => ({ exit: 0, skipped: 0, checks: values().map((v, i) => ({ id: owned[i]!, ok: v === owned[i] })) }),
    });
    const first = h.call("w1", writerBrief(["src/a.ts", "src/shared.ts"], { reason: "主上下文已经很长" }));
    await new Promise((resolve) => setImmediate(resolve));
    const second = await h.call("w2", writerBrief(["src/shared.ts", "src/b.ts"]));
    assert.equal(second.isError, true);
    assert.match(second.content[0]?.text ?? "", /重叠：src\/shared\.ts/u);
    assert.equal(h.card("w2")?.status, "failed");
    assert.match(h.card("w2")?.delegation?.rejected ?? "", /重叠/u);
    assert.equal(h.spawns.length, 1);
    release.resolve();
    await first;
    assert.deepEqual(h.card("w1")?.delegation, { reason: "主上下文已经很长", parallel: 1, writer: true, files: ["src/a.ts", "src/shared.ts"] });
    assert.equal(h.card("w1")?.verdict, "PASS");
    assert.ok(h.card("w1")?.hostReceipt);
  });

  it("rejects a bare self-reported PASS without a deliverable", async () => {
    const h = harness({ spawn: async () => ({ text: "RESULT: PASS", status: "completed", usage: null, modelId: "m", blocks: [] }) });
    assert.equal((await h.call("empty", writerBrief(["src/a.ts"]))).isError, true);
    assert.equal(h.card("empty")?.verdict, undefined);
  });

  it("runs disjoint writers in parallel with a parallel note and records the parallel count", async () => {
    const release = deferred();
    const h = harness({ spawn: async () => { await release.promise; return { text: "候选已提交，请核对归属。", status: "completed", usage: null, modelId: "m", blocks: [] }; } });
    const calls = [h.call("a", writerBrief(["src/a.ts"])), h.call("b", writerBrief(["src/b.ts"])), h.call("c", writerBrief(["src/c/**"]))];
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.spawns.length, 3);
    assert.doesNotMatch(h.spawns[0]!.prompt, /PARALLEL NOTE/u);
    assert.match(h.spawns[1]!.prompt, /PARALLEL NOTE/u);
    assert.deepEqual([h.card("a"), h.card("b"), h.card("c")].map((card) => card?.delegation?.parallel), [1, 2, 3]);
    const fourth = await h.call("d", writerBrief(["src/d.ts"]));
    assert.equal(fourth.isError, true);
    assert.match(fourth.content[0]?.text ?? "", /最多 3 个/u);
    release.resolve();
    const results = await Promise.all(calls);
    assert.ok(results.every((result) => !result.isError));
    for (const id of ["a", "b", "c"]) assert.equal(h.card(id)?.verdict, undefined);
  });

  it("requires declared files when writers run in parallel and rejects shared hot files", async () => {
    const release = deferred();
    const h = harness({ spawn: async () => { await release.promise; return { text: "候选已提交，请核对归属。", status: "completed", usage: null, modelId: "m", blocks: [] }; } });
    const first = h.call("x1", writerBrief(undefined));
    await new Promise((resolve) => setImmediate(resolve));
    const undeclared = await h.call("x2", writerBrief(["src/b.ts"]));
    assert.match(undeclared.content[0]?.text ?? "", /没有声明 files/u);
    release.resolve();
    await first;

    const again = deferred();
    const h2 = harness({ spawn: async () => { await again.promise; return { text: "候选已提交，请核对归属。", status: "completed", usage: null, modelId: "m", blocks: [] }; } });
    const solo = h2.call("y1", writerBrief(["package.json", "src/a.ts"]));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h2.spawns.length, 1, "a single writer may own package.json");
    const missing = await h2.call("y2", writerBrief(undefined));
    assert.match(missing.content[0]?.text ?? "", /必须用 files 声明/u);
    const hot = await h2.call("y3", writerBrief(["src/b.ts"]));
    assert.match(hot.content[0]?.text ?? "", /共享文件.*package\.json/u);
    again.resolve();
    await solo;
    const readers = await Promise.all([h2.call("r1", { description: "找", subagent_type: "explore", task: "where is x" }), h2.call("r2", { description: "找", subagent_type: "explore", task: "where is y" })]);
    assert.ok(readers.every((result) => !result.isError), "read-only subagents never need files");
  });

  it("passes a write guard that allows owned paths and denies everything else", async () => {
    const h = harness();
    await h.call("g1", writerBrief(["src/owned.ts", "src/gen/**"]));
    const guard = h.spawns[0]?.writeGuard;
    assert.ok(guard);
    assert.equal(guard(join(project, "src", "owned.ts")), null);
    assert.equal(guard(join(project, "src", "gen", "deep", "file.ts")), null);
    assert.match(guard(join(project, "src", "other.ts")) ?? "", /只能写入自己负责的文件/u);
    await h.call("g2", writerBrief(undefined));
    assert.equal(h.spawns[1]?.writeGuard, undefined, "a lone writer without files is not restricted");
  });
});

describe("brief", () => {
  it("requires done_means for implement, verify and review", async () => {
    const h = harness();
    for (const type of ["implement", "verify", "review"]) {
      const result = await h.call(`dm-${type}`, { description: "d", subagent_type: type, task: "t" });
      assert.equal(result.isError, true, type);
      assert.match(result.content[0]?.text ?? "", /done_means/u);
    }
    assert.equal((await h.call("dm-explore", { description: "d", subagent_type: "explore", task: "t" })).isError, undefined);
    assert.equal((await h.call("dm-empty", { description: "d", subagent_type: "explore" })).isError, true, "task or prompt is required");
    assert.equal(h.spawns.length, 1);
  });

  it("assembles goal, task, done means, inputs, owned files and the report line", () => {
    const prompt = buildChildPrompt({ goal: "G", task: "T", done_means: "D", inputs: ["E:/p/a.ts"], files: ["src/a.ts"] }, { parallelWriters: true });
    assert.equal(prompt.split("\n\n").map((part) => part.split(/[:\n]/u)[0]).join("|"), "GOAL|TASK|DONE MEANS|INPUTS (read these yourself)|OWNS (create or modify only these; writes anywhere else are denied, so stop and report if you need another file)|PARALLEL NOTE|REPORT");
    assert.match(prompt, /RESULT: PASS, RESULT: ISSUES, or RESULT: BLOCKED/u);
    assert.equal(buildChildPrompt({ prompt: "free text", inputs: [], files: [] }).split("\n\n")[0], "free text");
  });

  it("rejects profiles switched off in settings", async () => {
    const h = harness({ settings: settingsWith({ agents: { debug: true, verify: false } }) });
    assert.match(h.tool.description, /- debug: /u);
    assert.doesNotMatch(h.tool.description, /- verify: /u);
    const off = await h.call("v", { description: "d", subagent_type: "verify", task: "t", done_means: "x" });
    assert.match(off.content[0]?.text ?? "", /已在设置中关闭/u);
  });
});

function change(path: string, lines = 5): TurnBlock {
  const patch = "@@ -1,1 +1,1 @@\n" + Array.from({ length: lines }, (_, i) => `+line ${i}`).join("\n");
  return { kind: "change", id: `change:${path}`, change: { path, line: 1, before: "", after: "x", truncated: false, patch } };
}
function verifyCard(verdict: "PASS" | "FAIL" | undefined, agentType = "verify"): TurnBlock {
  return { kind: "subagent", id: `agent:${agentType}`, agentId: "a", agentType, description: "v", status: "completed", summary: "", modelId: null, childTurns: [], ...(verdict ? { verdict } : {}) };
}
function turnWith(blocks: TurnBlock[]): Turn {
  return { id: "turn-1", conversationId: "conv-policy", userText: "", attachments: [], modelId: null, status: "running", blocks, usage: null, startedAt: "", endedAt: null, undone: false };
}

describe("verify gate", () => {
  it('requires fresh passing review and verification for risky test edits', () => {
    const edited: TurnBlock = {kind:'change', id:'change', change:{path:'tests/check.py', line:8, before:'assert ok', after:'', truncated:false}};
    const review = verifyCard('PASS', 'review');
    const verify = verifyCard('PASS');
    assert.equal(assessVerifyGate([review, edited, verify]).open, true);
    assert.equal(assessVerifyGate([edited, verify, verifyCard('FAIL','review')]).open, true);
    assert.equal(assessVerifyGate([edited, verify, review]).open, false);
    for (const change of [
      {...edited.change, reverted:true},
      {...edited.change, path:'notes.md'},
      {...edited.change, path:'src/app.py'},
      {...edited.change, before:'', after:'// test.skip()'},
      {...edited.change, before:'', after:'const example = "test.skip()";'},
      {...edited.change, before:'assert ok', after:'  assert ok'},
      {...edited.change, before:'pytest.skip()', after:'assert ok'},
    ]) assert.equal(assessVerifyGate([{...edited, change}]).required, false, JSON.stringify(change));
  });
  it("assesses file count, sensitive paths, review size and verdicts", () => {
    assert.equal(assessVerifyGate([change("E:/p/a.ts"), change("E:/p/b.ts")]).required, false);
    const three = assessVerifyGate([change("E:/p/a.ts"), change("E:/p/b.ts"), change("E:/p/c.ts")]);
    assert.equal(three.required, true);
    assert.equal(three.open, true);
    assert.equal(three.reviewRequired, false);
    assert.equal(assessVerifyGate([change("E:/p/src/chat/permissions.ts")]).required, true, "security logic");
    assert.equal(assessVerifyGate([change("E:/p/src/types.ts")]).sensitive[0]?.kind, "interface");
    assert.equal(assessVerifyGate([change("E:/p/db/migrations/002.sql")]).sensitive[0]?.kind, "persisted");
    const big = assessVerifyGate([change("E:/p/a.ts", 60), change("E:/p/b.ts", 30), change("E:/p/c.ts", 20)]);
    assert.equal(big.changedLines, 110);
    assert.equal(big.reviewRequired, true);
    assert.equal(assessVerifyGate([change("E:/p/a.ts", 60), change("E:/p/b.ts", 30), change("E:/p/c.ts", 20), verifyCard("PASS")]).open, true, "review still missing");
    assert.equal(assessVerifyGate([change("E:/p/a.ts", 60), change("E:/p/b.ts", 30), change("E:/p/c.ts", 20), verifyCard("PASS"), verifyCard(undefined, "review")]).open, false);
    assert.equal(assessVerifyGate([change("E:/p/a.ts"), change("E:/p/b.ts"), change("E:/p/c.ts"), verifyCard("FAIL")]).open, true);
    const reverted = { ...change("E:/p/c.ts"), change: { ...(change("E:/p/c.ts") as Extract<TurnBlock, { kind: "change" }>).change, reverted: true } } as TurnBlock;
    assert.equal(assessVerifyGate([change("E:/p/a.ts"), change("E:/p/b.ts"), reverted]).required, false);
  });

  it("parses RESULT and VERDICT lines", () => {
    assert.equal(parseVerdict("RESULT: PASS\nVERDICT: PASS"), "PASS");
    assert.equal(parseVerdict("**VERDICT:** FAIL\n1. x"), "FAIL");
    assert.equal(parseVerdict("intro\nRESULT：ISSUES"), "ISSUES");
    assert.equal(parseVerdict("all good"), undefined);
  });

  it("fires once per turn with an instruction, then records the final unverified status", () => {
    const h = harness();
    const turn = turnWith([change(join(project, "a.ts")), change(join(project, "b.ts")), change(join(project, "c.ts"))]);
    const instruction = h.extension.beforeTurnEnd!(h.ctx, turn, 0);
    assert.match(instruction ?? "", /subagent_type: "verify"/u);
    assert.match(instruction ?? "", /done_means/u);
    assert.match((h.blocks.get(VERIFY_GATE_NOTICE_ID) as { text: string }).text, /^未验证：.*已要求模型运行 verify，等待独立验收/u);
    assert.equal(h.extension.beforeTurnEnd!(h.ctx, turn, 1), null, "round 1 never asks again");
    assert.match((h.blocks.get(VERIFY_GATE_NOTICE_ID) as { text: string }).text, /^未验证：.*verify 没有返回 PASS/u);
    turn.blocks.push(verifyCard("PASS"));
    h.extension.beforeTurnEnd!(h.ctx, turn, 1);
    assert.match((h.blocks.get(VERIFY_GATE_NOTICE_ID) as { text: string }).text, /^已验证/u);
  });

  it("does not fire when verify passed, under the threshold, when switched off, or in read turns", () => {
    const three = [change(join(project, "a.ts")), change(join(project, "b.ts")), change(join(project, "c.ts"))];
    const h = harness();
    assert.equal(h.extension.beforeTurnEnd!(h.ctx, turnWith([...three, verifyCard("PASS")]), 0), null);
    assert.equal(h.extension.beforeTurnEnd!(h.ctx, turnWith(three.slice(0, 2)), 0), null);
    assert.equal(h.blocks.has(VERIFY_GATE_NOTICE_ID), false);
    const off = harness({ settings: settingsWith({ verifyGate: false }) });
    assert.equal(off.extension.beforeTurnEnd!(off.ctx, turnWith(three), 0), null);
    const noVerify = harness({ settings: settingsWith({ agents: { verify: false } }) });
    assert.equal(noVerify.extension.beforeTurnEnd!(noVerify.ctx, turnWith(three), 0), null);
    const read = harness({ access: "read" });
    assert.equal(read.extension.beforeTurnEnd!(read.ctx, turnWith(three), 0), null);
  });

  it("reports direct work and failed dispatch from real calls with distinct Chinese notices", async () => {
    const direct = harness();
    direct.extension.beforeTurnEnd!(direct.ctx, turnWith([{ kind: "text", id: "t", text: "完成" }]), 0);
    assert.equal((direct.blocks.get("delegation:direct") as { text: string }).text, "直做 · 本轮由主会话处理，未调用专项角色");
    const blocked = harness();
    const response = await blocked.call("invalid", { ...writerBrief(["src/a.ts"]), background: true });
    assert.equal(response.isError, true);
    assert.match((blocked.blocks.get("delegation:invalid") as { text: string }).text, /^委派受阻.*background/u);
    assert.equal(blocked.spawns.length, 0);
    blocked.extension.beforeTurnEnd!(blocked.ctx, turnWith([...blocked.blocks.values()]), 0);
    assert.equal(blocked.blocks.has("delegation:direct"), false);
  });

  it("adds the delegation flows and gate rule to the system prompt", async () => {
    const h = harness();
    const sections = await h.extension.promptSections!(h.ctx);
    assert.match(sections.join("\n"), /0→1.*spec.*plan.*scaffold.*tests.*verify/su);
    assert.match(sections.join("\n"), /1→n.*explore.*plan.*implement.*regression.*review/su);
    assert.match(sections.join("\n"), /验证门槛/u);
    const off = harness({ settings: settingsWith({ verifyGate: false }) });
    assert.doesNotMatch((await off.extension.promptSections!(off.ctx)).join("\n"), /验证门槛/u);
  });
});

describe("settings and kickoff commands", () => {
  it("defaults the verify gate on and validates agent switches", () => {
    assert.equal(defaultSettings().subagents.verifyGate, true);
    assert.deepEqual(defaultSettings().subagents.agents, {});
    const next = applySettingsPatch(defaultSettings(), { subagents: { agents: { debug: true, verify: false, "bad name!": true, docs: "yes" }, verifyGate: false } });
    assert.deepEqual(next.subagents.agents, { debug: true, verify: false });
    assert.equal(next.subagents.verifyGate, false);
  });

  it("lists /build and /change with structured kickoff templates, and the HTTP layer accepts the new settings", async () => {
    let settings = settingsWith();
    const ctx = {
      bus: { emit() {}, subscribe: () => () => {}, since: () => [] },
      settings: { get: () => settings, update: (patch: Partial<ChatSettings>) => { settings = { ...settings, ...patch }; return settings; } },
      models: { list: () => [] },
      engine: { listConversations: () => [] },
      skills: { list: () => [] },
      memory: { read: () => ({ memory: "", user: "" }), write: () => undefined },
      agents: () => [{ name: "verify", description: "v", source: "built-in", enabledByDefault: true, enabled: true, modelHint: "inherit", model: "inherit" }],
      version: "1",
    } as unknown as ChatHttpContext;
    const http = createChatHttp(ctx, { pingMs: 60_000 });
    let sent: unknown;
    const helpers = (body: Record<string, unknown> = {}): ChatHttpHelpers => ({
      readJson: async () => body,
      send: async (result) => { sent = result; },
      call: async (operation) => operation(),
      fail: (status, message) => { throw Object.assign(new Error(message), { status }); },
      securityHeaders: () => undefined,
    });
    await http.handle("/api/chat/bootstrap", { method: "GET", url: "/api/chat/bootstrap", headers: {} } as IncomingMessage, {} as ServerResponse, helpers());
    const boot = sent as { commands: Array<{ name: string; template?: string; action: string }>; agents: Array<{ name: string }> };
    const build = boot.commands.find((c) => c.name === "/build");
    const changeCmd = boot.commands.find((c) => c.name === "/change");
    assert.equal(build?.action, "client");
    assert.match(build?.template ?? "", /spec → plan → scaffold → slices → tests → verify/u);
    assert.match(build?.template ?? "", /完成标准：/u);
    assert.match(changeCmd?.template ?? "", /explore → plan → implement → regression → review/u);
    assert.match(changeCmd?.template ?? "", /基线/u);
    assert.deepEqual(boot.agents.map((a) => a.name), ["verify"]);
    await http.handle("/api/chat/settings", { method: "POST", url: "/api/chat/settings", headers: {} } as IncomingMessage, {} as ServerResponse,
      helpers({ subagents: { agents: { debug: true }, verifyGate: false } }));
    assert.deepEqual(settings.subagents.agents, { debug: true });
    assert.equal(settings.subagents.verifyGate, false);
    await assert.rejects(http.handle("/api/chat/settings", { method: "POST", url: "/api/chat/settings", headers: {} } as IncomingMessage, {} as ServerResponse,
      helpers({ subagents: { agents: { debug: "on" } } })));
    http.close();
  });
});
