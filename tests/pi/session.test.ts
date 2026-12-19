import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isWindows, tmpRoot } from '../helpers/platform.ts';
import { inWorkZone } from '../../src/platform.ts';
import { listenLoopback } from "../../src/workbench/server.ts";

import { describePiTools, runPiTurn, type PiToolCallbacks } from "../../src/pi/session.ts";

const runtimeRoot = `${tmpRoot}/harness-pi-tests`;

function assertEPaths(...paths: string[]): void {
  for (const path of paths) {
    assert.ok(inWorkZone(path), `runtime paths must stay outside the protected roots: ${path}`);
  }
}

function callbacks(overrides: Partial<PiToolCallbacks> = {}): PiToolCallbacks {
  return {
    readFile: async ({ path }) => ({ path, text: `content of ${path}` }),
    applyEdit: async ({ path, text, expectedHash }) => ({ path, text, expectedHash }),
    ...overrides,
  };
}

test("describePiTools is available before a model session starts", () => {
  assert.deepEqual(describePiTools(callbacks()), [
    { name: "read_file", input: { path: "string" }, annotations: { readOnlyHint: true } },
    { name: "apply_edit", input: { path: "string", text: "string", expectedHash: "string" }, annotations: { idempotentHint: true } },
  ]);
  assert.deepEqual(describePiTools(), []);
  assert.deepEqual(describePiTools(callbacks({ applyEdit: undefined, listDir: async () => ({ path: ".", entries: [], truncated: false }), grep: async () => ({ matches: [], truncated: false }) })).map((tool) => tool.name), ["read_file", "list_dir", "grep"]);
  assert.deepEqual(describePiTools(callbacks({ applyEdit: undefined, listDir: async () => ({ path: ".", entries: [], truncated: false }), grep: async () => ({ matches: [], truncated: false }) }))[2], {
    name: "grep", input: { pattern: "string", path: "string", glob: "string" }, annotations: { readOnlyHint: true },
  });
});

test("list_dir and grep run through host callbacks and are recorded as tool events", async () => {
  const seen: string[] = [];
  const result = await runPiTurn({
    cwd: join(runtimeRoot, "browse-cwd"), runtimeDir: join(runtimeRoot, "browse-runtime"),
    prompt: "浏览项目。", systemPrompt: "你是受控测试助手。",
    model: { kind: "faux", responses: [
      { name: "list_dir", arguments: { path: "src" } },
      { name: "grep", arguments: { pattern: "needle", glob: "*.ts" } },
    ] },
    tools: {
      readFile: async ({ path }) => ({ path, text: "" }),
      listDir: async ({ path }) => { seen.push("list:" + path); return { path, entries: ["a.ts"], truncated: false }; },
      grep: async ({ pattern, glob }) => { seen.push("grep:" + pattern + ":" + glob); return { matches: [{ path: "a.ts", line: 1, text: "needle" }], truncated: false }; },
    },
  });
  assert.deepEqual(seen, ["list:src", "grep:needle:*.ts"]);
  assert.deepEqual(result.session.toolNames, ["read_file", "list_dir", "grep"]);
  assert.deepEqual(result.toolEvents.map((event) => [event.name, event.ok]), [["list_dir", true], ["grep", true]]);
  assert.match(result.toolEvents[1].text, /a\.ts:1: needle/);
});

test("the idle watchdog aborts a silent turn with reason idle", async () => {
  const result = await runPiTurn({
    cwd: join(runtimeRoot, "idle-cwd"), runtimeDir: join(runtimeRoot, "idle-runtime"),
    prompt: "读取。", systemPrompt: "你是受控测试助手。",
    model: { kind: "faux", responses: [{ name: "read_file", arguments: { path: "slow.txt" } }] },
    tools: callbacks({ readFile: async ({ path }) => { await new Promise((resolve) => setTimeout(resolve, 600)); return { path, text: "late" }; } }),
    idleTimeoutMs: 150,
  });
  assert.equal(result.aborted, true);
  assert.equal(result.abortReason, "idle");
});

test("streamed deltas keep resetting the idle watchdog past its window", async () => {
  const started = Date.now();
  const result = await runPiTurn({
    cwd: join(runtimeRoot, "stream-cwd"), runtimeDir: join(runtimeRoot, "stream-runtime"),
    prompt: "慢慢说。", systemPrompt: "你是受控测试助手。",
    model: { kind: "faux", responses: ["这是一段需要一点时间才能输出完毕的中文回答，用来确认看门狗会被持续的增量重置。".repeat(2)] },
    idleTimeoutMs: 400,
  });
  assert.equal(result.aborted, false, String(result.abortReason));
  assert.ok(Date.now() - started > 400, "fixture must outlast one idle window");
});

test("the safety cap stops an overlong turn with reason safety-cap", async () => {
  const result = await runPiTurn({
    cwd: join(runtimeRoot, "cap-cwd"), runtimeDir: join(runtimeRoot, "cap-runtime"),
    prompt: "慢慢说。", systemPrompt: "你是受控测试助手。",
    model: { kind: "faux", responses: ["这段输出应当因为上限被停止。".repeat(10)] },
    maxDurationMs: 60,
  });
  assert.equal(result.aborted, true);
  assert.equal(result.abortReason, "safety-cap");
});

test("HARNESS_MAGPIE_URL redirects the Magpie provider to another loopback gateway", async () => {
  const paths: string[] = [];
  const server = createServer((request, response) => { paths.push(String(request.url)); response.writeHead(500, { "content-type": "application/json" }); response.end('{"error":{"message":"fixture refusal"}}'); });
  // Windows may assign a port that Fetch blocks before the fixture receives any request.
  await listenLoopback(server);
  const previous = { url: process.env.HARNESS_MAGPIE_URL, key: process.env.MAGPIE_API_KEY };
  process.env.HARNESS_MAGPIE_URL = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  process.env.MAGPIE_API_KEY = "fixture-key";
  try {
    await assert.rejects(() => runPiTurn({
      cwd: join(runtimeRoot, "url-cwd"), runtimeDir: join(runtimeRoot, "url-runtime"),
      prompt: "你好", systemPrompt: "测试",
      model: { kind: "magpie", id: "fixture/model", endpoint: "openai-completions", contextWindow: 8000, maxTokens: 1000, reasoning: false },
    }));
    assert.deepEqual(paths, ["/v1/chat/completions"]);
  } finally {
    for (const [name, value] of [["HARNESS_MAGPIE_URL", previous.url], ["MAGPIE_API_KEY", previous.key]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    server.close();
  }
});

test("runPiTurn uses faux through createAgentSession and returns Chinese text", async () => {
  const cwd = join(runtimeRoot, "faux-cwd");
  const runtimeDir = join(runtimeRoot, "faux-runtime");
  assertEPaths(cwd, runtimeDir);

  const result = await runPiTurn({
    cwd,
    runtimeDir,
    prompt: "请用中文回答。",
    systemPrompt: "你是受控测试助手。",
    model: { kind: "faux", responses: ["中文回复完成。"] },
  });

  assert.equal(result.text, "中文回复完成。");
  assert.deepEqual(result.toolEvents, []);
  assert.equal((result.usage?.totalTokens ?? 0) > 0, true);
  assert.equal(result.session.provider, "faux");
  assert.equal(result.session.usedFauxCreateAgentSession, true);
});

test("runPiTurn registers only controlled callbacks and exposes no built-in tools", async () => {
  const cwd = join(runtimeRoot, "tools-cwd");
  const runtimeDir = join(runtimeRoot, "tools-runtime");
  const seen: string[] = [];

  const result = await runPiTurn({
    cwd,
    runtimeDir,
    prompt: "请调用工具。",
    systemPrompt: "你是受控测试助手。",
    model: {
      kind: "faux",
      responses: [
        {
          name: "read_file",
          arguments: { path: `${tmpRoot}/harness-pi-tests/read.txt` },
        },
      ],
    },
    tools: callbacks({
      readFile: async ({ path }) => {
        seen.push(`read:${path}`);
        return { path, text: "中文工具结果。" };
      },
    }),
  });

  assert.deepEqual(seen, [`read:${tmpRoot}/harness-pi-tests/read.txt`]);
  assert.deepEqual(result.session.toolNames, ["read_file", "apply_edit"]);
  assert.equal(result.session.builtinToolsRegistered, false);
  assert.equal(result.toolEvents.length, 1);
  assert.equal(result.toolEvents[0].name, "read_file");
  assert.equal(result.toolEvents[0].ok, true);
  assert.match(result.toolEvents[0].text, /中文工具结果。/);
});

test('a rejected file read is recorded as failed by both the public stream and the turn ledger',async()=>{
  const states:string[]=[];
  const result=await runPiTurn({
    cwd:join(runtimeRoot,'declined-cwd'),runtimeDir:join(runtimeRoot,'declined-runtime'),
    prompt:'尝试读取',systemPrompt:'此次测试会拒绝读取。',
    model:{kind:'faux',responses:[{name:'read_file',arguments:{path:'E:/example.txt'}}]},
    tools:callbacks({readFile:async()=>{throw new Error('outside task scope');}}),
    onProgress:item=>{if(item.kind==='tool')states.push(item.status);},
  });
  assert.equal(result.toolEvents[0].ok,false);
  assert.equal(result.toolEvents[0].path,'E:/example.txt');
  assert.equal(states.at(-1),'error');
});

test("runPiTurn passes abort through to the SDK and reports interruption", async () => {
  const cwd = join(runtimeRoot, "abort-cwd");
  const runtimeDir = join(runtimeRoot, "abort-runtime");
  const controller = new AbortController();

  const pending = runPiTurn({
    cwd,
    runtimeDir,
    prompt: "请慢慢输出。",
    systemPrompt: "你是受控测试助手。",
    model: { kind: "faux", responses: ["这段输出应当被中断。"] },
    signal: controller.signal,
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  const result = await pending;

  assert.equal(result.aborted, true);
  assert.equal(result.abortReason, "caller");
  assert.equal(result.session.aborted, true);
});

test("runPiTurn rejects runtime directories inside a protected root before creating them", async () => {
  await assert.rejects(
    () =>
      runPiTurn({
        cwd: `${tmpRoot}/harness-pi-tests/cwd`,
        runtimeDir: isWindows ? "C:/agent/codex/tmp/harness-pi-tests/runtime" : "/etc/harness-pi-tests/runtime",
        prompt: "不应启动。",
        systemPrompt: "你是受控测试助手。",
        model: { kind: "faux", responses: ["不应返回。"] },
      }),
    /runtime directory must stay outside the protected roots/i,
  );
});

test("runPiTurn preserves pre-existing files in the caller runtime directory", async () => {
  const cwd = join(runtimeRoot, "preserve-cwd");
  const runtimeDir = join(runtimeRoot, "preserve-runtime");
  mkdirSync(runtimeDir, { recursive: true });
  const sentinel = join(runtimeDir, "sentinel.txt");
  writeFileSync(sentinel, "keep me", "utf8");

  await runPiTurn({
    cwd,
    runtimeDir,
    prompt: "请用中文回答。",
    systemPrompt: "你是受控测试助手。",
    model: { kind: "faux", responses: ["sentinel 保留。"] },
  });

  assert.equal(existsSync(sentinel), true);
});

test("runPiTurn validates Magpie endpoint metadata without network calls", async () => {
  const cwd = join(runtimeRoot, "model-cwd");
  const runtimeDir = join(runtimeRoot, "model-runtime");

  await assert.rejects(
    () =>
      runPiTurn({
        cwd,
        runtimeDir,
        prompt: "不应启动。",
        systemPrompt: "你是受控测试助手。",
        model: { kind: "magpie", id: "codex/gpt-6.2-sol", endpoint: "openai-responses", contextWindow: 200000, maxTokens: 32768, reasoning: true },
      }),
    /Magpie API key is not configured/,
  );

  await assert.rejects(
    () =>
      runPiTurn({
        cwd,
        runtimeDir,
        prompt: "不应启动。",
        systemPrompt: "你是受控测试助手。",
        model: { kind: "magpie", id: "codex/gpt-6.2-sol", endpoint: "openai-unknown" as never, contextWindow: 200000, maxTokens: 32768, reasoning: true },
      }),
    /unsupported Magpie endpoint/i,
  );
});

assert.notEqual(tmpdir(), "");
