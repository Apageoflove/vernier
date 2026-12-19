/** Connection test against a local fake server: classified errors, /v1 retry, chat fallback, no key leaks. */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { after, before, test } from "node:test";
import { checkProvider, classifyFailure, fetchProviderModels } from "../../src/chat/provider-check.ts";
import { fetchViaProxy } from "../../src/chat/proxy.ts";
import type { CustomProvider } from "../../src/chat/types.ts";

const KEY = "sk-test-secret-key-0123456789";
let base = "";
let closedPort = 0;
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const url = req.url ?? "/";
  if (url === "/ok/v1/models") return send(200, { data: [{ id: "m1", context_length: 32000 }, { id: "m2" }] });
  if (url === "/auth/v1/models") return send(401, { error: { message: `Invalid key ${req.headers.authorization}` } });
  if (url === "/gone/v1/models") return send(404, { error: "not found" });
  if (url === "/limit/v1/models") return send(429, { error: "slow down" });
  if (url === "/boom/v1/models") return send(500, { error: "internal" });
  if (url === "/slow/v1/models") { setTimeout(() => send(200, { data: [] }), 1500); return; }
  if (url === "/bare/v1/models") return send(200, { object: "list", data: [{ id: "only" }] });
  if (url === "/nolist/v1/models") return send(404, { error: "no such route" });
  if (url === "/nolist/v1/chat/completions" && req.method === "POST") {
    let body = ""; req.on("data", (c) => { body += c; }); req.on("end", () => send(JSON.parse(body).model === "ep-1" ? 200 : 404, { id: "x", choices: [] }));
    return;
  }
  if (url === "/html/v1/models") { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>hi</html>"); return; }
  send(404, { error: "unknown" });
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  closedPort = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
});
after(() => new Promise<void>((r) => server.close(() => r())));

const draft = (baseUrl: string, overrides: Partial<CustomProvider> = {}): CustomProvider => ({
  id: "t", name: "T", template: "custom", api: "openai-completions", baseUrl, apiKey: KEY, headers: {}, models: [], enabled: true, ...overrides,
});

test("a working endpoint reports latency and the model list", async () => {
  const r = await checkProvider(draft(`${base}/ok/v1`));
  assert.equal(r.ok, true);
  assert.deepEqual(r.models, ["m1", "m2"]);
  assert.equal(typeof r.latencyMs, "number");
  assert.equal(r.steps[0]!.url, `${base}/ok/v1/models`);
  assert.match(r.summary, /2 个模型/);
});

test("HTTP failures are classified and never contain the key", async () => {
  const cases: Array<[string, string, RegExp]> = [
    ["/auth/v1", "auth", /401/], ["/limit/v1", "rate-limit", /429/], ["/boom/v1", "server", /500/],
  ];
  for (const [path, kind, title] of cases) {
    const r = await checkProvider(draft(`${base}${path}`));
    assert.equal(r.ok, false, path);
    assert.equal(r.steps[0]!.error?.kind, kind, path);
    assert.match(r.steps[0]!.error!.title, title);
    assert.doesNotMatch(JSON.stringify(r), new RegExp(KEY), `${path} leaks the key`);
  }
  const auth = await checkProvider(draft(`${base}/auth/v1`));
  assert.match(auth.steps[0]!.error!.detail, /\*\*\*/, "the echoed key is scrubbed");
});

test("404 on a versioned path hints at /v1 and offers the working alternative", async () => {
  const gone = await checkProvider(draft(`${base}/gone/v1`));
  assert.equal(gone.steps[0]!.error?.kind, "not-found");
  assert.match(gone.steps[0]!.error!.hint ?? "", /\/v1/);
  const bare = await checkProvider(draft(`${base}/bare`));
  assert.equal(bare.ok, false);
  assert.deepEqual(bare.suggestion, { baseUrl: `${base}/bare/v1`, reason: "加上 /v1 后可以连通" });
  assert.deepEqual(bare.models, ["only"]);
  const html = await checkProvider(draft(`${base}/html/v1`));
  assert.equal(html.steps[0]!.error?.kind, "bad-response");
});

test("without /models a one-token chat proves the endpoint, otherwise asks for a manual model", async () => {
  const ok = await checkProvider(draft(`${base}/nolist/v1`, { models: [{ id: "ep-1", manual: true }] }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.steps.map((s) => [s.name, s.ok]), [["models", false], ["chat", true]]);
  assert.match(ok.summary, /手动添加/);
  const none = await checkProvider(draft(`${base}/nolist/v1`));
  assert.equal(none.ok, false);
  assert.match(none.summary, /手动添加/);
});

test("timeouts, refused connections, DNS and TLS failures are told apart", async () => {
  const slow = await checkProvider(draft(`${base}/slow/v1`), { timeoutMs: 200 });
  assert.equal(slow.steps[0]!.error?.kind, "timeout");
  const refused = await checkProvider(draft(`http://127.0.0.1:${closedPort}/v1`));
  assert.equal(refused.steps[0]!.error?.kind, "refused");
  const tls = await checkProvider(draft(`${base.replace("http:", "https:")}/ok/v1`));
  assert.equal(tls.steps[0]!.error?.kind, "tls", tls.steps[0]!.error?.detail ?? "Expected a TLS failure");
  const dns = classifyFailure({ url: "https://no-such-host.invalid/v1/models", error: Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND no-such-host.invalid"), { code: "ENOTFOUND" }) }) });
  assert.equal(dns.kind, "dns");
  assert.match(dns.title, /no-such-host\.invalid/);
});

test("a dead proxy is reported as a proxy error", async () => {
  let error: unknown;
  try { await fetchViaProxy(`http://127.0.0.1:${closedPort}`, `${base}/ok/v1/models`, { signal: AbortSignal.timeout(3000) }); } catch (e) { error = e; }
  assert.ok(error, "the request through a closed proxy port fails");
  const classified = classifyFailure({ url: `${base}/ok/v1/models`, error });
  assert.equal(classified.kind, "proxy", classified.detail);
  assert.match(classified.title, /代理/);
});

test("fetchProviderModels merges the fetched list with manual models", async () => {
  const r = await fetchProviderModels(draft(`${base}/ok/v1`, { models: [{ id: "m2", contextWindow: 9000, sources: { contextWindow: "user" } }, { id: "mine", manual: true }] }));
  assert.equal(r.error, null);
  assert.equal(r.fetched, 2);
  assert.deepEqual(r.models.map((m) => [m.id, m.selected]), [["m1", false], ["m2", true], ["mine", true]]);
  assert.equal(r.models[0]!.contextWindow, 32000);
  assert.equal(r.models[0]!.sources.contextWindow, "auto");
  assert.equal(r.models[1]!.contextWindow, 9000);
  const failed = await fetchProviderModels(draft(`${base}/auth/v1`, { models: [{ id: "keep" }] }));
  assert.equal(failed.error?.kind, "auth");
  assert.deepEqual(failed.models.map((m) => m.id), ["keep"], "a failed refresh keeps the saved selection");
});
