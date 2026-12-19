/**
 * Staged provider diagnosis against a local OpenAI-compatible mock: catalog, first text, tool call and tool-result
 * round trip, the failure stage and the not-run stages after it, an HTTP forward proxy (custom and Windows system
 * mode via an injected registry value) and the billing guard on the HTTP route.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { ModelRuntime } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { InMemoryCredentialStore } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js";
import type { ChatHttpContext } from "../../src/chat/http.ts";
import { createModelCatalog } from "../../src/chat/models.ts";
import type { DiagnoseResult } from "../../src/chat/provider-diagnose.ts";
import { installFetchRouter, parseRegQuery, resetSystemProxyCache, uninstallFetchRouter } from "../../src/chat/proxy.ts";
import { createEventBus, openChatStore } from "../../src/chat/store.ts";
import type { CustomProvider } from "../../src/chat/types.ts";
import { isBlockedHttpPort, startWorkbench, type WorkbenchController } from "../../src/workbench/server.ts";
import { tmpRoot } from "../helpers/platform.ts";

const KEY = "sk-diag-secret-0123456789abcdef";
const MODEL = "auto/deepseek-v4.1-flash";
// .lan passes the plain-http LAN rule but is not loopback, so the proxy decision applies; only the test proxy resolves it.
const FAKE_HOST = "upstream-diag.lan";

const created: string[] = [];
after(() => { for (const d of created) rmSync(d, { recursive: true, force: true }); resetSystemProxyCache(); });
function runtimeDir(): string {
  mkdirSync(tmpRoot, { recursive: true });
  const d = mkdtempSync(join(tmpRoot, "harness-diag-"));
  created.push(d);
  return d;
}

type Mode = "ok" | "models-404" | "text-500" | "no-tool" | "tool-result-400";
type Seen = { method: string; path: string; body: Record<string, unknown> | null; auth: string | undefined };

function sse(res: import("node:http").ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
}
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] });

/** OpenAI-compatible mock upstream; `mode` selects the failure to simulate. */
async function mockUpstream(): Promise<{ server: Server; port: number; seen: Seen[]; mode: { value: Mode }; close(): Promise<void> }> {
  const seen: Seen[] = [];
  const mode = { value: "ok" as Mode };
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    const path = new URL(req.url ?? "/", "http://x").pathname;
    seen.push({ method: req.method ?? "", path, body, auth: req.headers.authorization });
    const reply = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (req.headers.authorization !== `Bearer ${KEY}`) return reply(401, { error: { message: "bad key" } });
    if (path === "/v1/models") return mode.value === "models-404" ? reply(404, { error: "no list" }) : reply(200, { data: [{ id: MODEL }, { id: "other" }] });
    if (path !== "/v1/chat/completions" || req.method !== "POST" || !body) return reply(404, { error: "nope" });
    const messages = body.messages as Array<{ role: string; content?: unknown; tool_call_id?: string }>;
    const tools = body.tools as unknown[] | undefined;
    const toolMsg = messages.find((m) => m.role === "tool");
    if (!tools) {
      if (mode.value === "text-500") return reply(500, { error: { message: `internal error near ${KEY}` } });
      return sse(res, [chunk({ role: "assistant", content: "OK" }), chunk({}, "stop")]);
    }
    if (!toolMsg) {
      if (mode.value === "no-tool") return sse(res, [chunk({ role: "assistant", content: "我不能调用工具" }), chunk({}, "stop")]);
      const user = messages.find((m) => m.role === "user");
      const token = /"([0-9a-f]{6})"/.exec(String(user?.content))?.[1] ?? "none";
      return sse(res, [
        chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "harness_echo", arguments: "" } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ token }) } }] }),
        chunk({}, "tool_calls"),
      ]);
    }
    if (mode.value === "tool-result-400") return reply(400, { error: { message: "Unexpected message role 'tool'" } });
    assert.equal(toolMsg.tool_call_id, "call_1", "the tool result references the call id");
    return sse(res, [chunk({ role: "assistant", content: `结果是 ${String(toolMsg.content)}` }), chunk({}, "stop")]);
  });
  let port: number;
  for (;;) {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
    if (!isBlockedHttpPort(port)) break;
    await new Promise<void>((r) => server.close(() => r()));
  }
  return { server, port, seen, mode, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

/** Forward proxy that resolves FAKE_HOST to the mock, so a request can only succeed by going through it. */
async function forwardProxy(targetPort: number): Promise<{ url: string; hits: string[]; close(): Promise<void> }> {
  const hits: string[] = [];
  const mapHost = (host: string, port: number): [string, number] => (host === FAKE_HOST ? ["127.0.0.1", targetPort] : [host, port]);
  const proxy = createServer((req, res) => {
    const target = new URL(req.url!);
    hits.push(`${req.method} ${target.host}${target.pathname}`);
    const [host, port] = mapHost(target.hostname, Number(target.port || 80));
    const up = request({ host, port, path: target.pathname + target.search, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  proxy.on("connect", (req, socket, head) => {
    hits.push(`CONNECT ${req.url}`);
    const [h, p] = String(req.url).split(":");
    const [host, port] = mapHost(h!, Number(p));
    const up = connect(port, host, () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(socket); socket.pipe(up); });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`, hits, close: () => new Promise<void>((r) => { proxy.closeAllConnections?.(); proxy.close(() => r()); }) };
}

const draft = (baseUrl: string, extra: Partial<CustomProvider> = {}): CustomProvider => ({ id: "diag", name: "Diag", template: "custom", api: "openai-completions", baseUrl, apiKey: KEY, headers: {}, models: [{ id: MODEL }], enabled: true, ...extra });
const statuses = (r: DiagnoseResult) => r.stages.map((s) => `${s.name}:${s.status}`).join(" ");
const chatCalls = (seen: Seen[]) => seen.filter((s) => s.path === "/v1/chat/completions").length;

function catalog(fetcher: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args)) {
  return createModelCatalog({ runtime: runtimeDir(), bus: createEventBus(), magpieBaseUrl: "http://127.0.0.1:9", fetcher });
}

test("all four stages pass through pi's real adapter and each stage records its own HTTP requests", async () => {
  const up = await mockUpstream();
  try {
    const c = catalog();
    await c.tools.setProxy({ mode: "none" });
    const r = await c.tools.diagnose(draft(`http://127.0.0.1:${up.port}/v1`), MODEL);
    assert.equal(r.ok, true, JSON.stringify(r, null, 1));
    assert.equal(statuses(r), "models:pass text:pass tool-call:pass tool-result:pass");
    assert.equal(r.failedStage, null);
    assert.deepEqual(r.stages.map((s) => s.billable), [false, true, true, true]);
    assert.deepEqual(r.stages.map((s) => s.http.map((x) => `${x.method} ${new URL(x.url).pathname} ${x.status} ${x.via}`)), [
      ["GET /v1/models 200 直连"], ["POST /v1/chat/completions 200 直连"], ["POST /v1/chat/completions 200 直连"], ["POST /v1/chat/completions 200 直连"],
    ]);
    assert.match(r.stages[2]!.detail, /harness_echo/);
    assert.match(r.stages[3]!.detail, /包含工具结果/);
    const final = up.seen.at(-1)!.body!;
    const roles = (final.messages as Array<{ role: string }>).map((m) => m.role);
    assert.deepEqual(roles, ["system", "user", "assistant", "tool"], "the round trip sends the assistant tool call and the tool result back");
    assert.equal(up.seen.every((s) => s.auth === `Bearer ${KEY}`), true);
    assert.doesNotMatch(JSON.stringify(r), new RegExp(KEY));
  } finally { await up.close(); }
});

test("catalog loads but the first message returns 500: text fails, the tool stages are marked not run", async () => {
  const up = await mockUpstream();
  try {
    up.mode.value = "text-500";
    const c = catalog();
    await c.tools.setProxy({ mode: "none" });
    const r = await c.tools.diagnose(draft(`http://127.0.0.1:${up.port}/v1`), MODEL);
    assert.equal(r.ok, false);
    assert.equal(statuses(r), "models:pass text:fail tool-call:not-run tool-result:not-run");
    assert.equal(r.failedStage, "text");
    assert.equal(r.stages[1]!.error?.kind, "server");
    assert.equal(r.stages[1]!.error?.status, 500);
    assert.match(r.stages[2]!.reason ?? "", /首条文本消息.*失败，未执行/);
    assert.equal(r.stages[2]!.ms, null);
    assert.equal(r.stages[2]!.http.length, 0);
    assert.equal(chatCalls(up.seen), 1, "nothing after the failed stage is sent (pi retries disabled)");
    assert.doesNotMatch(JSON.stringify(r), new RegExp(KEY), "an upstream error echoing the key is scrubbed");
  } finally { await up.close(); }
});

test("a model that answers in text instead of calling the tool fails at tool-call; a rejected tool result fails at tool-result", async () => {
  const up = await mockUpstream();
  try {
    const c = catalog();
    await c.tools.setProxy({ mode: "none" });
    up.mode.value = "no-tool";
    const noTool = await c.tools.diagnose(draft(`http://127.0.0.1:${up.port}/v1`), MODEL);
    assert.equal(statuses(noTool), "models:pass text:pass tool-call:fail tool-result:not-run");
    assert.equal(noTool.stages[2]!.error?.kind, "no-tool-call");
    assert.match(noTool.stages[2]!.error?.hint ?? "", /工具/);

    up.mode.value = "tool-result-400";
    const rejected = await c.tools.diagnose(draft(`http://127.0.0.1:${up.port}/v1`), MODEL);
    assert.equal(statuses(rejected), "models:pass text:pass tool-call:pass tool-result:fail");
    assert.equal(rejected.failedStage, "tool-result");
    assert.equal(rejected.stages[3]!.error?.status, 400);
    assert.match(rejected.stages[3]!.error?.detail ?? "", /role 'tool'/);
    assert.match(rejected.stages[3]!.error?.hint ?? "", /工具结果消息/);

    up.mode.value = "models-404";
    const noList = await c.tools.diagnose(draft(`http://127.0.0.1:${up.port}/v1`), MODEL);
    assert.equal(statuses(noList), "models:fail text:pass tool-call:pass tool-result:pass", "a missing list does not block the chat checks");
    assert.equal(noList.ok, true);
  } finally { await up.close(); }
});

test("an unreachable upstream fails at the catalog and runs no billable stage", async () => {
  const c = catalog();
  await c.tools.setProxy({ mode: "none" });
  // Fetch blocks port 9 before opening a socket. Close an actual loopback listener to exercise refusal.
  const stopped = await mockUpstream();
  await stopped.close();
  const r = await c.tools.diagnose(draft(`http://127.0.0.1:${stopped.port}/v1`), MODEL);
  assert.equal(statuses(r), "models:fail text:not-run tool-call:not-run tool-result:not-run");
  assert.equal(r.stages[0]!.error?.kind, "refused", JSON.stringify(r.stages[0]));
});

test("custom HTTP proxy: every stage goes through the proxy, and the same draft fails without it", async () => {
  const up = await mockUpstream();
  const px = await forwardProxy(up.port);
  try {
    const directUrls: string[] = [];
    // Only the local proxy resolves the fixture host. Direct calls never reach DNS.
    const c = catalog(async input => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      directUrls.push(url.origin + url.pathname);
      if (url.hostname !== FAKE_HOST) throw new Error("Unexpected direct host");
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${FAKE_HOST}`), { code: "ENOTFOUND" });
    });
    await c.tools.setProxy({ mode: "custom", url: px.url });
    const r = await c.tools.diagnose(draft(`http://${FAKE_HOST}:80/v1`), MODEL);
    assert.equal(statuses(r), "models:pass text:pass tool-call:pass tool-result:pass", JSON.stringify(r.stages.map((s) => s.error ?? s.http), null, 1));
    for (const s of r.stages) for (const x of s.http) assert.equal(x.via, `代理 ${px.url}`);
    assert.ok(px.hits.length >= 1, "the proxy saw the traffic");
    assert.equal(up.seen.filter((s) => s.path === "/v1/models").length, 1);
    assert.equal(chatCalls(up.seen), 3, "text, tool call and tool result all reached the upstream through the proxy");
    assert.deepEqual<string[]>(directUrls, []);

    await c.tools.setProxy({ mode: "none" });
    const direct = await c.tools.diagnose(draft(`http://${FAKE_HOST}:80/v1`), MODEL);
    assert.equal(direct.failedStage, "models", "the fake host only resolves through the proxy");
    assert.equal(direct.stages[0]!.http[0]!.via, "直连");
    assert.ok(directUrls.length > 0);
    for (const url of directUrls) assert.equal(url, `http://${FAKE_HOST}/v1/models`);
  } finally { await px.close(); await up.close(); }
});

test("Windows system proxy from an injected registry value routes diagnosis and saved-provider conversations", async () => {
  const up = await mockUpstream();
  const px = await forwardProxy(up.port);
  const original = globalThis.fetch;
  try {
    const hostPort = px.url.replace("http://", "");
    const reg = `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    ${hostPort}\r\n    ProxyOverride    REG_SZ    <local>\r\n`;
    resetSystemProxyCache(parseRegQuery(reg));
    const c = catalog();
    await c.tools.setProxy({ mode: "system" });
    assert.equal(c.tools.proxy().system.source, "registry");
    const r = await c.tools.diagnose(draft(`http://${FAKE_HOST}:80/v1`), MODEL);
    assert.equal(r.ok, true, JSON.stringify(r.stages.map((s) => s.error), null, 1));
    assert.equal(r.stages[1]!.http[0]!.via, `代理 http://${hostPort}`);

    // A saved provider's real conversation request: pi uses globalThis.fetch, routed by the catalog's proxyFor.
    await c.saveProvider(draft(`http://${FAKE_HOST}:80/v1`));
    installFetchRouter((url) => c.tools.proxyFor(url));
    const before = px.hits.length;
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
    const model = await c.register(runtime, `custom:diag/${MODEL}`);
    const reply = await runtime.completeSimple(model as never, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { maxRetries: 0 });
    assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "Expected a normal stop");
    assert.ok(px.hits.length > before, "the conversation request went through the system proxy");
  } finally {
    uninstallFetchRouter();
    assert.equal(globalThis.fetch, original);
    resetSystemProxyCache();
    await px.close(); await up.close();
  }
});

test("catalog refresh and the connection test never send a chat request; the diagnose route requires confirmBilling", async () => {
  const up = await mockUpstream();
  const runtime = runtimeDir();
  const store = openChatStore(runtime);
  const models = createModelCatalog({ runtime, bus: createEventBus(), magpieBaseUrl: "http://127.0.0.1:9", fetcher: (...args: Parameters<typeof fetch>) => fetch(...args) });
  const controller: WorkbenchController = { list: () => ({ tasks: [] }), inspect: () => null, create: () => ({}), act: () => ({}) };
  const ctx = { bus: createEventBus(), models, providerTools: models.tools, settings: { get: () => ({ bot: { channels: [] } }), update: () => ({}) }, engine: { listConversations: () => [] }, memory: { read: () => ({ memory: "", user: "" }), write: () => undefined }, skills: { list: () => [] } } as unknown as ChatHttpContext;
  const handle = await startWorkbench(controller, { port: 0, chat: ctx });
  try {
    const base = `http://127.0.0.1:${up.port}/v1`;
    await models.saveProvider(draft(base, { models: [] }));
    await models.refresh();
    await models.tools.check(draft(base), MODEL);
    await models.tools.models(draft(base), true);
    assert.equal(chatCalls(up.seen), 0, "refresh, connection test and model list are GET-only");
    assert.ok(up.seen.every((s) => s.method === "GET"));

    const url = new URL(handle.url);
    const key = new URLSearchParams(url.hash.slice(1)).get("key") ?? "";
    const post = (body: unknown) => fetch(`${url.origin}/api/chat/providers/diagnose`, { method: "POST", headers: { authorization: `Bearer ${key}`, origin: url.origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    const refused = await post({ provider: draft(base), modelId: MODEL });
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /confirmBilling/);
    assert.equal((await post({ provider: draft(base), modelId: MODEL, confirmBilling: "yes" })).status, 400);
    assert.equal(chatCalls(up.seen), 0, "a refused request sends nothing upstream");
    const ok = await post({ provider: draft(base), modelId: MODEL, confirmBilling: true });
    const body = await ok.text();
    assert.equal(ok.status, 200, body);
    assert.equal((JSON.parse(body) as DiagnoseResult).ok, true);
    assert.doesNotMatch(body, new RegExp(KEY));
    assert.equal(chatCalls(up.seen), 3);
  } finally {
    await handle.close();
    models.stop();
    store.db.close();
    await up.close();
  }
});
