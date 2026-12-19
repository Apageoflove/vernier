import assert from "node:assert/strict";
import { test } from "node:test";

import { MagpieCatalogError, loadCatalog, type MagpieModel } from "../../src/provider/magpie.ts";

type FetchCall = { input: Parameters<typeof fetch>[0]; init?: Parameters<typeof fetch>[1] };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function modelRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "kiro/claude-opus-5.5",
    owned_by: "kiro",
    context_window: 1000000,
    max_output_tokens: 128000,
    tool_call: true,
    reasoning: true,
    pricing: {
      prompt: "0.000004",
      completion: "0.00002",
      input_cache_read: "0.0000002",
      input_cache_write: "0.000005",
    },
    ...overrides,
  };
}

test("loadCatalog reads the fixed local gateway and preserves nullable metadata", async () => {
  const calls: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ input, init });
    return jsonResponse(200, { object: "list", data: [modelRecord()] });
  };

  const catalog = await loadCatalog({ fetcher });

  assert.equal(calls.length, 1);
  assert.equal(String(calls[0].input), "http://127.0.0.1:3425/v1/models");
  assert.equal((calls[0].init?.headers as Record<string, string>).accept, "application/json");
  assert.equal((calls[0].init as RequestInit & { signal?: AbortSignal }).signal, undefined);
  assert.deepEqual(catalog, [
    {
      id: "kiro/claude-opus-5.5",
      nativeEndpoints: [],
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      toolCall: true,
      reasoning: true,
      pricing: {
        prompt: 0.000004,
        completion: 0.00002,
        inputCacheRead: 0.0000002,
        inputCacheWrite: 0.000005,
      },
    },
  ] satisfies MagpieModel[]);
});

test("loadCatalog keeps missing metadata as null and exposes no credentials", async () => {
  const fetcher: typeof fetch = async () =>
    jsonResponse(200, {
      object: "list",
      data: [
        modelRecord({
          id: "factory/claude-opus-5-5",
          native_endpoints: ["kiro/claude-opus-5.5", "factory/claude-opus-5-5"],
          context_window: undefined,
          max_output_tokens: undefined,
          tool_call: undefined,
          reasoning: undefined,
          pricing: {
            prompt: "0.000004",
            input_cache_read: "0.0000002",
          },
        }),
      ],
    });

  const catalog = await loadCatalog({ fetcher });

  assert.deepEqual(catalog, [
    {
      id: "factory/claude-opus-5-5",
      nativeEndpoints: ["kiro/claude-opus-5.5", "factory/claude-opus-5-5"],
      contextWindow: null,
      maxOutputTokens: null,
      toolCall: null,
      reasoning: null,
      pricing: null,
    },
  ] satisfies MagpieModel[]);
});

test("loadCatalog returns no invented native endpoints and rejects redirects", async () => {
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(String(input), "http://127.0.0.1:3425/v1/models");
    assert.equal(init?.redirect, "error");
    return jsonResponse(200, { data: [modelRecord({ native_endpoints: undefined })] });
  };

  const catalog = await loadCatalog({ fetcher });

  assert.deepEqual(catalog[0].nativeEndpoints, []);
});

test("loadCatalog rejects malformed catalog responses", async () => {
  const cases: Array<{ name: string; body: unknown; status?: number }> = [
    { name: "non-object", body: [] },
    { name: "missing data", body: { object: "list" } },
    { name: "data not array", body: { data: {} } },
    { name: "empty data", body: { data: [] } },
    { name: "record not object", body: { data: ["model"] } },
    { name: "missing id", body: { data: [{ owned_by: "kiro" }] } },
    { name: "empty id", body: { data: [{ id: "" }] } },
    { name: "non-string id", body: { data: [{ id: 5 }] } },
    { name: "wrong native_endpoints", body: { data: [{ id: "m", native_endpoints: "kiro" }] } },
    { name: "wrong endpoint id", body: { data: [{ id: "m", native_endpoints: [5] }] } },
    { name: "wrong tool_call", body: { data: [{ id: "m", tool_call: "yes" }] } },
    { name: "wrong reasoning", body: { data: [{ id: "m", reasoning: 1 }] } },
    { name: "wrong context window", body: { data: [{ id: "m", context_window: "1000000" }] } },
    { name: "negative output", body: { data: [{ id: "m", max_output_tokens: -1 }] } },
    { name: "wrong pricing", body: { data: [{ id: "m", pricing: [] }] } },
    { name: "wrong pricing amount", body: { data: [{ id: "m", pricing: { prompt: "free" } }] } },
    { name: "negative pricing", body: { data: [{ id: "m", pricing: { prompt: -1 } }] } },
    { name: "non-json content", body: "not-json", status: 200 },
    { name: "http error", body: { error: "gone" }, status: 429 },
  ];

  for (const item of cases) {
    const fetcher: typeof fetch = async () => {
      if (typeof item.body === "string") return new Response(item.body, { status: 200 });
      return jsonResponse(item.status ?? 200, item.body);
    };
    await assert.rejects(() => loadCatalog({ fetcher }), MagpieCatalogError, item.name);
  }
});
