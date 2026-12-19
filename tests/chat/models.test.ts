import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { tmpRoot } from '../helpers/platform.ts';

import { ModelRuntime } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { InMemoryCredentialStore } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js";
import { createModelCatalog, isMaskedKey, maskKey, parseMagpieCatalog, validateProvider } from "../../src/chat/models.ts";
import { getProviderTemplate, PROVIDER_TEMPLATES } from "../../src/chat/provider-templates.ts";
import { envProxy, parseWindowsProxyServer, resetSystemProxyCache } from "../../src/chat/proxy.ts";
import type { ChatEvent, CustomProvider, EventBus } from "../../src/chat/types.ts";

const created: string[] = [];
after(() => { for (const dir of created) rmSync(dir, { recursive: true, force: true }); });

function runtimeDir(): string {
  mkdirSync(tmpRoot, { recursive: true });
  const dir = mkdtempSync(join(tmpRoot, "harness-chat-models-"));
  created.push(dir);
  return dir;
}

function bus(): EventBus & { events: ChatEvent[] } {
  const events: ChatEvent[] = [];
  return { events, emit: (event) => { events.push(event); }, subscribe: () => () => undefined };
}

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;
function fetcher(routes: Record<string, Route>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    if (!route) throw new TypeError(`unexpected fetch ${url}`);
    return route(url, init);
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const MAGPIE = "http://gw.test:3425/v1/models";

const records = [
  { id: "auto/deepseek-v4.1-flash", context_window: 1048576, max_output_tokens: 393216, tool_call: true, reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] } },
  { id: "codex/gpt-6.2-sol", native_endpoints: ["/v1/chat/completions", "/v1/responses", "/v1/messages"], tool_call: true,
    reasoning: true, pricing: { prompt: "0.000004", completion: "0.00002" } },
  { id: "kiro/claude", native_endpoints: ["/v1/messages", "/v1/chat/completions"], context_window: null, max_output_tokens: null, tool_call: null },
  { id: "loomy/chat", native_endpoints: ["/v1/chat/completions"], tool_call: false, modalities: { input: ["text"] } },
  { id: "bad/endpoint", native_endpoints: ["kiro/claude"] },
  { id: "image/only", native_endpoints: ["/v1/chat/completions"], modalities: { input: ["text"], output: ["image"] } },
  { id: "" },
  "garbage",
  { id: "broken/endpoints", native_endpoints: "nope" },
];

test("Magpie records map to ModelInfo and malformed records are skipped", () => {
  const { models, skipped } = parseMagpieCatalog({ data: records });
  assert.equal(skipped, 5);
  assert.deepEqual(models.map((model) => model.id), ["auto/deepseek-v4.1-flash", "codex/gpt-6.2-sol", "kiro/claude", "loomy/chat"]);
  const [auto, codex, kiro, loomy] = models;
  assert.deepEqual(auto, {
    id: "auto/deepseek-v4.1-flash", label: "auto/deepseek-v4.1-flash", source: "magpie", providerId: "magpie",
    api: "openai-completions", toolCall: true, reasoning: true, vision: true, video: false, contextWindow: 1048576, maxOutputTokens: 393216, pricing: null,
  });
  assert.equal(codex!.api, "openai-responses");
  assert.deepEqual(codex!.pricing, { prompt: 0.000004, completion: 0.00002 });
  assert.equal(kiro!.api, "anthropic-messages");
  assert.equal(kiro!.contextWindow, 128000);
  assert.equal(kiro!.maxOutputTokens, 16384);
  assert.equal(kiro!.toolCall, true);
  assert.equal(kiro!.reasoning, false);
  assert.equal(loomy!.toolCall, false);
  assert.equal(loomy!.vision, false);
  assert.equal(codex!.video, false, "no modality info means no video");
  assert.throws(() => parseMagpieCatalog({ nope: [] }), /data/);
});

test("video input is read from Magpie modalities and never guessed from the id", () => {
  const { models } = parseMagpieCatalog({ data: [
    { id: "kimi/k3-video", modalities: { input: ["text", "image", "video"], output: ["text"] } },
    { id: "qwen/qwen-vl-video", native_endpoints: ["/v1/chat/completions"] },
    { id: "glm/glm-5v", architecture: { input_modalities: ["text", "video"] } },
  ] });
  const [kimi, qwen, glm] = models;
  assert.equal(kimi!.video, true);
  assert.equal(kimi!.vision, true);
  assert.equal(qwen!.video, false);
  assert.equal(glm!.video, true);
  assert.equal(glm!.vision, false);
});

// Phase B / 动态思考强度. Live Magpie shape (2026-12-08, /v1/models, 103 records): every record carries
// `supported_reasoning_levels` as an array of `{ effort: string }` objects, and the values are NOT confined to
// our four ThinkingLevel rungs — the gateway reports ten distinct efforts: none, off, minimal, low, medium,
// high, xhigh, max, ultra, default. Two concrete routes the user has:
//   group/flagship   = [medium, high, max]   — no `low`; a `low` conversation is silently upgraded today
//   auto/qwen3.8-27b = [none, low, medium]   — no `high`; a `high` conversation is sent a level it never advertised
// The field is kept verbatim (lower-cased, trimmed, de-duplicated, order preserved) so model-reasoning.ts can decide.
test("Magpie supported_reasoning_levels is kept verbatim as supportedReasoningLevels", () => {
  const { models } = parseMagpieCatalog({ data: [
    { id: "group/flagship", reasoning: true, supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }, { effort: "max" }] },
    { id: "auto/qwen3.8-27b", reasoning: true, supported_reasoning_levels: [{ effort: "none" }, { effort: "low" }, { effort: "medium" }] },
    { id: "auto/deepseek-v4.1-flash", reasoning: true },
    { id: "weird/dupes", reasoning: true, supported_reasoning_levels: [{ effort: "High" }, { effort: "high" }, { effort: "" }, { effort: 7 }, "low", null, { effort: " low " }] },
    { id: "weird/plain", reasoning: true, supported_reasoning_levels: ["low", "high"] },
  ] });
  const [flagship, qwen, deepseek, dupes, plain] = models;
  assert.deepEqual(flagship!.supportedReasoningLevels, ["medium", "high", "max"], "kept verbatim and in order — `max` is not a rung we offer, but it is a fact about the model");
  assert.deepEqual(qwen!.supportedReasoningLevels, ["none", "low", "medium"]);
  assert.equal(deepseek!.supportedReasoningLevels, undefined, "a record that reports nothing gets no field, so existing deepEqual fixtures stay honest");
  assert.deepEqual(dupes!.supportedReasoningLevels, ["high", "low"], "lower-cased, trimmed, de-duplicated; non-string and blank entries are dropped");
  assert.deepEqual(plain!.supportedReasoningLevels, ["low", "high"], "a plain string array is accepted too, in case the gateway simplifies its shape");
  // `reasoning: false` with levels is a contradiction; the levels must not survive it.
  const [lying] = parseMagpieCatalog({ data: [{ id: "x/lying", reasoning: false, supported_reasoning_levels: [{ effort: "high" }] }] }).models;
  assert.equal(lying!.supportedReasoningLevels, undefined, "a model that does not reason has no levels, whatever the record says");
  // An EMPTY array (29 of the 103 live records carry `supported_reasoning_levels: []`) means "nothing
  // usable" and must be absent, not `[]`: `[]` is not a ladder and must not be mistaken for one.
  const [empty] = parseMagpieCatalog({ data: [{ id: "x/empty", reasoning: true, supported_reasoning_levels: [] }] }).models;
  assert.equal(empty!.supportedReasoningLevels, undefined, "an empty ladder is absent, not an empty array");
  assert.ok(!('supportedReasoningLevels' in empty!), "the key itself must be absent so deepEqual fixtures stay honest");
  const [garbage] = parseMagpieCatalog({ data: [{ id: "x/garbage", reasoning: true, supported_reasoning_levels: [{ effort: "" }, { effort: 7 }, null, "  "] }] }).models;
  assert.equal(garbage!.supportedReasoningLevels, undefined, "entries with no usable string are dropped; if nothing is left, the field is absent");
});

test("refresh emits one models event per change, keeps the last list on failure, and caches to disk", async () => {
  const runtime = runtimeDir();
  const events = bus();
  let mode: "a" | "b" | "down" = "a";
  const fetch = fetcher({
    [MAGPIE]: () => {
      if (mode === "down") throw new TypeError("fetch failed");
      return json({ data: mode === "a" ? records.slice(0, 2) : records.slice(0, 3) });
    },
  });
  const catalog = createModelCatalog({ runtime, bus: events, fetcher: fetch, magpieBaseUrl: "http://gw.test:3425/" });
  assert.deepEqual(catalog.list(), []);
  await catalog.refresh();
  await catalog.refresh();
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0]!.type, "models");
  mode = "b";
  await catalog.refresh();
  assert.equal(events.events.length, 2);
  assert.equal(catalog.list().length, 3);
  mode = "down";
  const kept = await catalog.refresh();
  assert.equal(kept.length, 3);
  assert.equal(events.events.length, 2);
  assert.match(catalog.lastError() ?? "", /Magpie/);
  const cacheFile = join(runtime, "chat", "models-cache.json");
  assert.ok(existsSync(cacheFile));
  assert.deepEqual(readdirSync(join(runtime, "chat")).filter((name) => name.endsWith(".tmp")), []);

  const restarted = createModelCatalog({ runtime, bus: bus(), fetcher: fetcher({ [MAGPIE]: () => { throw new TypeError("down"); } }), magpieBaseUrl: "http://gw.test:3425" });
  assert.deepEqual(restarted.list().map((model) => model.id), ["auto/deepseek-v4.1-flash", "codex/gpt-6.2-sol", "kiro/claude"]);
  assert.equal(restarted.pick().id, "auto/deepseek-v4.1-flash");
});

test("start() refreshes on a timer that never throws, and stop() clears it", async () => {
  const runtime = runtimeDir();
  const events = bus();
  const calls: string[] = [];
  const catalog = createModelCatalog({ runtime, bus: events, magpieBaseUrl: "http://gw.test:3425", refreshMs: 1000,
    fetcher: fetcher({ [MAGPIE]: () => { if (calls.length > 1) throw new TypeError("down"); return json({ data: records.slice(0, 1) }); } }, calls) });
  catalog.start();
  catalog.start();
  await new Promise((resolve) => setTimeout(resolve, 1150));
  catalog.stop();
  assert.ok(calls.length >= 2, `expected a timer refresh, got ${calls.length}`);
  assert.equal(events.events.length, 1);
  assert.equal(catalog.list().length, 1);
});

test("pick prefers given ids, then the default, then the first tool-capable model", async () => {
  const runtime = runtimeDir();
  const catalog = createModelCatalog({ runtime, bus: bus(), magpieBaseUrl: "http://gw.test:3425", fetcher: fetcher({ [MAGPIE]: () => json({ data: records }) }) });
  await catalog.refresh();
  assert.equal(catalog.pick(null, undefined, "missing", "kiro/claude", "codex/gpt-6.2-sol").id, "kiro/claude");
  assert.equal(catalog.pick("missing").id, "auto/deepseek-v4.1-flash");

  const noDefault = createModelCatalog({ runtime: runtimeDir(), bus: bus(), magpieBaseUrl: "http://gw.test:3425",
    fetcher: fetcher({ [MAGPIE]: () => json({ data: [records[3], records[2]] }) }) });
  await noDefault.refresh();
  assert.equal(noDefault.pick().id, "kiro/claude");

  const empty = createModelCatalog({ runtime: runtimeDir(), bus: bus(), magpieBaseUrl: "http://gw.test:3425",
    fetcher: fetcher({ [MAGPIE]: () => json({ data: [records[3]] }) }) });
  await empty.refresh();
  assert.throws(() => empty.pick(), /没有可用的模型/);
});

const provider = (overrides: Partial<CustomProvider> = {}): CustomProvider => ({
  id: "ds", name: "DeepSeek", template: "deepseek", api: "openai-completions", baseUrl: "https://api.deepseek.test/v1/",
  apiKey: "sk-secret-0123456789abcd", headers: { "X-Org": "team" }, models: [{ id: "deepseek-v4-flash", reasoning: true }], enabled: true, ...overrides,
});

test("custom provider CRUD persists atomically and keeps masked keys", async () => {
  const runtime = runtimeDir();
  const events = bus();
  const catalog = createModelCatalog({ runtime, bus: events, magpieBaseUrl: "http://gw.test:3425", fetcher: fetcher({}) });
  await catalog.saveProvider(provider());
  const file = join(runtime, "chat", "providers.json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(stored.providers[0].apiKey, "sk-secret-0123456789abcd");
  assert.equal(stored.providers[0].baseUrl, "https://api.deepseek.test/v1");
  assert.deepEqual(readdirSync(join(runtime, "chat")).filter((name) => name.endsWith(".tmp")), []);
  const model = catalog.get("custom:ds/deepseek-v4-flash");
  assert.equal(model?.source, "custom");
  assert.equal(model?.providerId, "ds");
  assert.equal(model?.reasoning, true);
  assert.equal(model?.contextWindow, 1048576, "filled from the bundled models.dev snapshot");
  assert.equal(model?.contextWindowKnown, true);
  assert.equal(events.events.length, 1);

  await catalog.saveProvider({ ...provider({ name: "Renamed" }), apiKey: maskKey("sk-secret-0123456789abcd") });
  assert.equal(catalog.listProviders()[0]!.apiKey, "sk-secret-0123456789abcd");
  assert.equal(catalog.listProviders()[0]!.name, "Renamed");
  await assert.rejects(catalog.saveProvider({ ...provider(), apiKey: "sk-…zzzz" }), /打码/);

  await catalog.saveProvider(provider({ enabled: false }));
  assert.equal(catalog.get("custom:ds/deepseek-v4-flash"), null);

  const reopened = createModelCatalog({ runtime, bus: bus(), magpieBaseUrl: "http://gw.test:3425", fetcher: fetcher({}) });
  assert.equal(reopened.listProviders().length, 1);
  await reopened.deleteProvider("ds");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).providers, []);
  assert.deepEqual(reopened.listProviders(), []);
});

test("providers.json skips damaged entries", () => {
  const runtime = runtimeDir();
  mkdirSync(join(runtime, "chat"), { recursive: true });
  writeFileSync(join(runtime, "chat", "providers.json"), JSON.stringify({ providers: [provider(), { id: "BAD ID" }] }));
  const catalog = createModelCatalog({ runtime, bus: bus(), magpieBaseUrl: "http://gw.test:3425", fetcher: fetcher({}) });
  assert.deepEqual(catalog.listProviders().map((entry) => entry.id), ["ds"]);
});

test("validation rejects bad ids, public http, credentials in URLs and bad headers without echoing values", () => {
  assert.throws(() => validateProvider(provider({ id: "Bad_ID" })), /供应商 ID/);
  assert.throws(() => validateProvider(provider({ baseUrl: "ftp://x.test" })), /http 或 https/);
  assert.throws(() => validateProvider(provider({ baseUrl: "http://api.example.com/v1" })), /局域网/);
  assert.throws(() => validateProvider(provider({ baseUrl: "https://u:p@api.example.com" })), /用户名/);
  assert.doesNotThrow(() => validateProvider(provider({ baseUrl: "http://192.168.1.5:8000/v1" })));
  assert.doesNotThrow(() => validateProvider(provider({ template: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "" })));
  assert.throws(() => validateProvider(provider({ apiKey: "" })), /API Key/);
  try {
    validateProvider(provider({ headers: { Authorization: "Bearer sk-leak\r\nX: y" } }));
    assert.fail("expected header validation error");
  } catch (error) {
    assert.match(String(error), /Authorization/);
    assert.doesNotMatch(String(error), /sk-leak/);
  }
});

test("empty model lists are discovered from /models (OpenAI and Anthropic styles) and testProvider reports", async () => {
  const runtime = runtimeDir();
  const seenHeaders: Record<string, Headers> = {};
  const routes: Record<string, Route> = {
    "https://oa.test/v1/models": (url, init) => { seenHeaders[url] = new Headers(init?.headers); return json({ object: "list", data: [{ id: "m1" }, { id: "m2" }] }); },
    "https://an.test/v1/models": (url, init) => { seenHeaders[url] = new Headers(init?.headers); return json({ data: [{ id: "claude-x", display_name: "X" }], has_more: false }); },
    "https://down.test/v1/models": () => json({ error: "nope" }, 401),
  };
  const events = bus();
  const catalog = createModelCatalog({ runtime, bus: events, magpieBaseUrl: "http://gw.test:3425", fetcher: fetcher(routes) });
  await catalog.saveProvider(provider({ id: "oa", template: "openai", baseUrl: "https://oa.test/v1", models: [] }));
  await catalog.saveProvider(provider({ id: "an", template: "anthropic", api: "anthropic-messages", baseUrl: "https://an.test", models: [] }));
  assert.deepEqual(catalog.list().map((model) => model.id), ["custom:oa/m1", "custom:oa/m2", "custom:an/claude-x"]);
  assert.equal(seenHeaders["https://oa.test/v1/models"]!.get("authorization"), "Bearer sk-secret-0123456789abcd");
  assert.equal(seenHeaders["https://an.test/v1/models"]!.get("x-api-key"), "sk-secret-0123456789abcd");
  assert.equal(seenHeaders["https://an.test/v1/models"]!.get("x-org"), "team");

  const ok = await catalog.testProvider("oa");
  assert.deepEqual(ok, { ok: true, detail: "连接成功，/models 返回 2 个模型", models: ["m1", "m2"] });
  await catalog.saveProvider(provider({ id: "down", template: "openai", baseUrl: "https://down.test/v1", models: [] }));
  const failed = await catalog.testProvider("down");
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /HTTP 401/);
  assert.doesNotMatch(failed.detail, /sk-secret/);
  assert.equal((await catalog.testProvider("missing")).ok, false);

  const restarted = createModelCatalog({ runtime, bus: bus(), magpieBaseUrl: "http://gw.test:3425", fetcher: fetcher({}) });
  assert.ok(restarted.get("custom:oa/m1"), "discovered models are cached for startup");
});

test("register puts the needed provider into a real pi ModelRuntime and is idempotent", async () => {
  const runtime = runtimeDir();
  const catalog = createModelCatalog({ runtime, bus: bus(), magpieBaseUrl: "http://gw.test:3425", fetcher: fetcher({ [MAGPIE]: () => json({ data: [...records, { id: "kimi/k3-video", modalities: { input: ["text", "image", "video"], output: ["text"] } }] }) }) });
  await catalog.refresh();
  await catalog.saveProvider(provider({ apiKey: "!echo-pwned$HOME", headers: {} }));
  const pi = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });

  const auto = await catalog.register(pi, "auto/deepseek-v4.1-flash") as { id: string; provider: string; api: string; input: string[]; contextWindow: number; maxTokens: number; reasoning: boolean; baseUrl: string };
  assert.equal(auto.id, "auto/deepseek-v4.1-flash");
  assert.equal(auto.provider, "magpie");
  assert.equal(auto.api, "openai-completions");
  assert.deepEqual(auto.input, ["text", "image"]);
  assert.equal(auto.contextWindow, 1048576);
  assert.equal(auto.maxTokens, 393216);
  assert.equal(auto.reasoning, true);
  assert.equal(auto.baseUrl, "http://gw.test:3425/v1");
  const kiro = await catalog.register(pi, "kiro/claude") as { api: string; baseUrl: string; input: string[] };
  assert.equal(kiro.api, "anthropic-messages");
  assert.equal(kiro.baseUrl, "http://gw.test:3425");
  assert.deepEqual(kiro.input, ["text"]);
  const video = await catalog.register(pi, "kimi/k3-video") as { input: string[] };
  assert.deepEqual(video.input, ["text", "image"], "pi has no video modality, so it is never passed on");

  let registrations = 0;
  const original = pi.registerProvider.bind(pi);
  pi.registerProvider = (id, config) => { registrations += 1; original(id, config); };
  await catalog.register(pi, "codex/gpt-6.2-sol");
  assert.equal(registrations, 0);

  const custom = await catalog.register(pi, "custom:ds/deepseek-v4-flash") as { id: string; provider: string };
  assert.equal(custom.id, "deepseek-v4-flash");
  assert.equal(custom.provider, "custom-ds");
  assert.equal(registrations, 1);
  assert.deepEqual(pi.getRegisteredProviderIds().filter((id) => id === "magpie" || id.startsWith("custom-")).sort(), ["custom-ds", "magpie"]);
  const auth = await pi.getAuth("custom-ds");
  assert.match(JSON.stringify(auth), /!echo-pwned\$HOME/);

  await assert.rejects(catalog.register(pi, "nope/model"), /不在当前目录/);
});

test("maskKey hides all but the last four characters", () => {
  assert.equal(maskKey("sk-abcdefghijklmnabcd"), "sk-…abcd");
  assert.equal(maskKey("plainkey12345678wxyz"), "…wxyz");
  assert.equal(maskKey("sk-short"), "sk-…");
  assert.equal(maskKey(""), "");
  assert.ok(isMaskedKey(maskKey("sk-abcdefghijklmnabcd")));
});

test("templates cover every ProviderTemplateId with http(s) defaults", () => {
  const ids = ["openai", "anthropic", "deepseek", "zhipu", "moonshot", "dashscope", "siliconflow", "openrouter", "volcengine", "minimax", "ollama", "gemini", "custom"];
  assert.deepEqual(PROVIDER_TEMPLATES.map((template) => template.id), ids);
  for (const template of PROVIDER_TEMPLATES) {
    if (template.id === "custom") continue;
    assert.doesNotThrow(() => validateProvider({ id: "t", name: template.name, template: template.id, api: template.api,
      baseUrl: template.baseUrl, apiKey: template.requiresKey ? "sk-test-000000000000" : "", headers: {}, models: [], enabled: true }), template.id);
  }
  assert.equal(getProviderTemplate("ollama")?.requiresKey, false);
});

test("custom models with no known context window use a conservative 32k marked unknown", async () => {
  const catalog = createModelCatalog({ runtime: runtimeDir(), bus: bus(), magpieBaseUrl: "http://gw.test:3425", fetcher: fetcher({}) });
  await catalog.saveProvider(provider({ id: "ark", template: "volcengine", baseUrl: "https://ark.test/api/v3", models: [{ id: "ep-2026-unknown" }, { id: "ep-known", contextWindow: 64000 }] }));
  const unknown = catalog.get("custom:ark/ep-2026-unknown");
  assert.equal(unknown?.contextWindow, 32000);
  assert.equal(unknown?.contextWindowKnown, false);
  assert.equal(catalog.get("custom:ark/ep-known")?.contextWindow, 64000);
  assert.equal(catalog.get("custom:ark/ep-known")?.contextWindowKnown, true);
});

test("overlapping settings writes use the latest committed provider, key and proxy", async (t) => {
  resetSystemProxyCache(envProxy({}));
  t.after(() => resetSystemProxyCache());
  const runtime = runtimeDir();
  const open = () => createModelCatalog({ runtime, bus: bus(), fetcher: fetcher({}) });
  const catalog = open();
  const url = "http://fixture:fixture-pass@proxy.invalid:80";
  const key = "fixture-key-12345678";
  const results = await Promise.allSettled([
    catalog.saveProvider(provider({ apiKey: key })),
    catalog.saveProvider(provider({ id: "keep" })),
    catalog.saveProvider(provider({ apiKey: maskKey(key), name: "Updated" })),
    catalog.tools.setProxy({ mode: "custom", url }),
    catalog.deleteProvider("keep"),
    catalog.saveProvider(provider({ id: "INVALID" })),
    catalog.saveProvider(provider({ id: "after" })),
    catalog.tools.setProxy({ mode: "custom", url: "http://fixture:***@proxy.invalid", magpie: true }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled", "rejected", "fulfilled", "fulfilled"]);
  for (const instance of [catalog, open()]) {
    assert.deepEqual(instance.listProviders().map((p) => p.id), ["ds", "after"]);
    assert.equal(instance.listProviders()[0]!.apiKey, key);
    assert.equal(instance.listProviders()[0]!.name, "Updated");
    assert.equal(instance.tools.proxy().setting.magpie, true);
    assert.equal(instance.tools.proxyFor("https://api.deepseek.test"), "http://fixture:fixture-pass@proxy.invalid");
  }
});

test("failed settings file writes leave committed memory intact and allow later saves", async (t) => {
  resetSystemProxyCache(envProxy({}));
  t.after(() => resetSystemProxyCache());
  const runtime = runtimeDir();
  const catalog = createModelCatalog({ runtime, bus: bus(), fetcher: fetcher({}) });
  const file = join(runtime, "chat", "providers.json");
  mkdirSync(file, { recursive: true }); // Atomic rename cannot replace a directory with a file.
  await assert.rejects(catalog.tools.setProxy({ mode: "none" }));
  await assert.rejects(catalog.saveProvider(provider()));
  assert.equal(catalog.tools.proxy().setting.mode, "system");
  assert.deepEqual(catalog.listProviders(), []);
  rmSync(file, { recursive: true });
  await catalog.saveProvider(provider({ id: "recovered" }));
  const stored = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(stored.providers.map((p: CustomProvider) => p.id), ["recovered"]);
  assert.equal(stored.proxy.mode, "system");
});

test("settings hide credentials in every system proxy field while routing keeps the original URL", async () => {
  const catalog = createModelCatalog({ runtime: runtimeDir(), bus: bus(), fetcher: fetcher({}) });
  await catalog.saveProvider(provider());
  const http = "http://fixture-user:fixture-http@proxy.invalid:81";
  const https = "https://fixture-user:fixture-https@proxy.invalid:82";
  const socks = "socks5://fixture-user:fixture-socks@proxy.invalid:83";
  const bypass = "localhost,fixture-user:fixture-bypass@other.invalid";
  try {
    for (const raw of [envProxy({ HTTP_PROXY: http, HTTPS_PROXY: https, ALL_PROXY: socks, NO_PROXY: bypass }),
      parseWindowsProxyServer(`http=${http};https=${https};socks=${socks}`, bypass)]) {
      resetSystemProxyCache(raw);
      for (const view of [catalog.tools.proxy(), await catalog.tools.setProxy({ mode: "system" })]) {
        assert.doesNotMatch(JSON.stringify(view), /fixture-/);
        assert.equal(view.system.https, "https://proxy.invalid:82");
        assert.ok(view.system.bypass.includes("localhost"));
      }
      assert.equal(catalog.tools.proxyFor("https://api.deepseek.test"), https);
    }
  } finally { resetSystemProxyCache(); }
});

test('custom discovery persists mandatory and optional provider-specific effort ladders',async()=>{
 const runtime=runtimeDir();
 const options={ runtime,bus:bus(),magpieBaseUrl:'http://gw.test:3425',fetcher:fetcher({
   'https://example.test/v1/models':()=>json({data:[
     {id:'strict',reasoning:true,can_disable_reasoning:false,supported_reasoning_levels:[{effort:'high'},'max']},
     {id:'optional',supported_reasoning_levels:['none',{level:'low'},'high']},
     {id:'text',reasoning:false,supported_reasoning_levels:['high']}
   ]})
 })};
 const catalog=createModelCatalog(options);
 await catalog.saveProvider(provider({id:'fixture',baseUrl:'https://example.test/v1',models:[]}));
 for(const current of [catalog,createModelCatalog(options)]){
   assert.deepEqual(current.get('custom:fixture/strict')?.reasoningSpec?.supported,['high','max']);
   assert.deepEqual(current.get('custom:fixture/optional')?.reasoningSpec?.supported,['off','low','high']);
   assert.deepEqual(current.get('custom:fixture/text')?.reasoningSpec?.supported,['off']);
 }
});
