import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tmpRoot } from '../helpers/platform.ts';

import { resolveMagpieModel, runTurn } from "../../src/host/turn.ts";
import { Harness } from "../../src/host/workflow.ts";
import type { MagpieModel } from "../../src/provider/magpie.ts";

function invoke(runtime: string, command: string, input?: string) {
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", "--runtime", runtime, command, ...(input === undefined ? [] : [input])], {
    input,
    encoding: "utf8",
    timeout: 15_000,
  });
}

function runCommand(runtime: string, command: string, args: Record<string, unknown>): unknown {
  const result = invoke(runtime, command, JSON.stringify(args));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

/** Check the two access fields consumed from the CLI's JSON turn response. */
function assertTurnAccess(value: unknown): asserts value is { session: { toolNames: string[] }; tools: { write: boolean } } {
  assert.ok(value && typeof value === "object" && "session" in value && "tools" in value);
  const { session, tools } = value;
  assert.ok(session && typeof session === "object" && "toolNames" in session);
  assert.ok(Array.isArray(session.toolNames) && session.toolNames.every(name => typeof name === "string"));
  assert.ok(tools && typeof tools === "object" && "write" in tools && typeof tools.write === "boolean");
}

function fixture() {
  const root = mkdtempSync(`${tmpRoot}/harness-turn-`);
  const project = join(root, "project");
  const runtime = join(root, "runtime");
  mkdirSync(project);
  mkdirSync(runtime);
  writeFileSync(join(project, "feature.mjs"), "export const value = 0;");
  return { project, runtime };
}

function model(overrides: Partial<MagpieModel> = {}): MagpieModel {
  return {
    id: "codex/gpt-6.2-sol",
    nativeEndpoints: ["/v1/responses"],
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    toolCall: true,
    reasoning: true,
    pricing: null,
    ...overrides,
  };
}

test("CLI runs a complete faux turn and records the controlled pi session", () => {
  const { project, runtime } = fixture();
  const created = invoke(runtime, "new", JSON.stringify({
    id: "task",
    kind: "small",
    prompt: "请读取 feature.mjs 并汇报。",
    project,
    files: ["feature.mjs"],
    cases: [],
  }));
  assert.equal(created.status, 0, created.stderr);
  assert.equal(invoke(runtime, "start", JSON.stringify({ id: "task" })).status, 0);

  const turned = invoke(runtime, "turn", JSON.stringify({
    id: "task",
    role: "lead",
    fixtureText: "faux lead 回复。",
  }));
  assert.equal(turned.status, 0, turned.stderr);
  const result = JSON.parse(turned.stdout);
  assert.equal(result.fixture, true);
  assert.match(result.turnId, /^[0-9a-f-]{36}$/);
  assert.match(result.occurredAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(result.pricing, null);
  assert.equal(result.evidenceEligible, false);
  assert.equal(result.tools.write, false);
  assert.equal(result.session.usedFauxCreateAgentSession, true);
  assert.deepEqual(result.session.toolNames, ["read_file", "list_dir", "grep"]);
  assert.equal(result.session.builtinToolsRegistered, false);
  assert.match(result.text, /faux lead 回复。/);

  const log = readFileSync(join(runtime, "turns.jsonl"), "utf8");
  assert.match(log, /"usedFauxCreateAgentSession":true/);
  assert.match(log, /"fixture":true/);
  assert.match(log, /"write":false/);
  assert.equal(readFileSync(join(project, "feature.mjs"), "utf8"), "export const value = 0;");
});

test("RPC rejects executor turns and fixture injection before touching a task", () => {
  const root = mkdtempSync(`${tmpRoot}/harness-turn-`);
  const result = invoke(root, "rpc", [
    JSON.stringify({ id: 1, action: "turn", args: { id: "missing", role: "executor" } }),
    JSON.stringify({ id: 2, action: "turn", args: { id: "missing", role: "lead", fixtureText: "不应使用" } }),
    JSON.stringify({ id: 3, action: "doctor", args: {} }),
  ].join("\n") + "\n");
  assert.equal(result.status, 0, result.stderr);
  const [executor, fixture, doctor] = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(executor.id, 1);
  assert.match(executor.error, /executor|read-only/i);
  assert.equal(fixture.id, 2);
  assert.match(fixture.error, /fixture|faux/i);
  assert.equal(doctor.id, 3);
  assert.equal(doctor.ok, true);
});

test("CLI keeps lead read-only, permits the executor role, and rejects real turns without a catalog", () => {
  const { project, runtime } = fixture();
  const run = (command: string, args: Record<string, unknown>) => runCommand(runtime, command, args);
  run("new", { id: "task", kind: "small", prompt: "修改 feature.mjs", project, files: ["feature.mjs"], cases: [] });
  run("start", { id: "task" });

  const lead = run("turn", { id: "task", role: "lead", fixtureText: "只读结论。" });
  assertTurnAccess(lead);
  assert.deepEqual(lead.session.toolNames, ["read_file", "list_dir", "grep"]);
  assert.equal(lead.tools.write, false);

  const executor = run("turn", { id: "task", role: "executor", fixtureText: "执行者结论。" });
  assertTurnAccess(executor);
  assert.deepEqual(executor.session.toolNames, ["read_file", "apply_edit"]);
  assert.equal(executor.tools.write, true);
});

test("non-fixture turns load the catalog and reject before a model request without credentials", async () => {
  const { project, runtime } = fixture();
  const host = new Harness(runtime);
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.MAGPIE_API_KEY;
  let catalogCalls = 0;
  try {
    delete process.env.MAGPIE_API_KEY;
    globalThis.fetch = (async () => {
      catalogCalls += 1;
      return new Response(JSON.stringify({ data: [{
        id: "codex/gpt-6.2-sol", context_window: 1_000_000, max_output_tokens: 128_000,
        tool_call: true, reasoning: true, native_endpoints: ["/v1/responses"],
      }] }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    host.create({ id: "task", kind: "small", prompt: "修改 feature.mjs", project, files: ["feature.mjs"], cases: [] });
    host.start("task");

    await assert.rejects(
      () => runTurn(host, { id: "task", role: "lead", client: "cli" }),
      /未指定模型.*HARNESS_LEAD_MODEL/,
    );
    assert.equal(catalogCalls, 0, "no model is chosen on the operator's behalf");
    await assert.rejects(
      () => runTurn(host, { id: "task", role: "lead", modelId: "codex/gpt-6.2-sol", client: "cli" }),
      /Magpie API key is not configured/,
    );
    assert.equal(catalogCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.MAGPIE_API_KEY;
    else process.env.MAGPIE_API_KEY = originalApiKey;
    host.close();
  }
});

test("a lead may plan an approved large task before start, but executor writes stay closed", async () => {
  const { project, runtime } = fixture();
  const host = new Harness(runtime);
  try {
    host.create({ id: "large", kind: "large", prompt: "修改 feature.mjs", project, files: ["feature.mjs"], cases: [] });
    const specHash = host.kickoff("large", "目标：修改\n范围：feature.mjs\n验证：人工审阅\n风险：低\n回滚：还原");
    host.approve("large", specHash);

    const lead = await runTurn(host, {
      id: "large",
      role: "lead",
      fixtureText: "先给出只读计划。",
      client: "cli",
    });
    assert.equal(lead.aborted, false);
    assert.deepEqual(lead.session.toolNames, ["read_file", "list_dir", "grep"]);

    await assert.rejects(
      () => runTurn(host, { id: "large", role: "executor", fixtureText: "不应执行。", client: "cli" }),
      /task has not started/i,
    );
  } finally {
    host.close();
  }
});

test("magpie route resolution rejects unknown metadata instead of falling back", () => {
  const catalog = [model()];
  assert.deepEqual(resolveMagpieModel(catalog, "codex/gpt-6.2-sol"), {
    kind: "magpie",
    id: "codex/gpt-6.2-sol",
    endpoint: "openai-responses",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    reasoning: true,
  });

  assert.throws(
    () => resolveMagpieModel([model({ nativeEndpoints: ["/v1/responses", "/v1/unknown"] })], "codex/gpt-6.2-sol"),
    /unsupported native endpoint/i,
  );
  assert.throws(
    () => resolveMagpieModel([model({ contextWindow: null })], "codex/gpt-6.2-sol"),
    /context window/i,
  );
  assert.throws(
    () => resolveMagpieModel([model({ maxOutputTokens: null })], "codex/gpt-6.2-sol"),
    /max output tokens/i,
  );
  assert.equal(resolveMagpieModel([model({ toolCall: false })], "codex/gpt-6.2-sol"), null);
  assert.equal(resolveMagpieModel(catalog, "missing/model"), null);
});

test("a stopped turn records why it stopped", async () => {
  const { project, runtime } = fixture();
  const host = new Harness(runtime);
  try {
    host.create({ id: "stop", kind: "read", prompt: "看看", project, files: [], cases: [] });
    host.start("stop");
    const turn = await runTurn(host, { id: "stop", role: "lead", fixtureText: "不会输出。", client: "cli", interaction: { signal: AbortSignal.abort() } });
    assert.equal(turn.aborted, true);
    assert.equal(turn.abortReason, "caller");
  } finally { host.close(); }
});
