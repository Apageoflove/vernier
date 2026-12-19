/** Metadata matching against the bundled models.dev snapshot, provenance and model-list merging. */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { lookupModelMeta, metaFromRecord, normalizeModelId, setMetaSnapshot } from "../../src/chat/model-meta.ts";
import { mergeModelList, resolveModel } from "../../src/chat/provider-check.ts";

after(() => setMetaSnapshot(null));

const snapshot = {
  source: "test", fetchedAt: "2026-12-01",
  providers: {
    deepseek: { "deepseek-v4-flash": [1_000_000, 384_000, 13] as [number, number, number] },
    "siliconflow-cn": { "deepseek-ai/deepseek-v4.1-flash": [163_840, 32_768, 12] as [number, number, number] },
  },
  models: { "qwen3-80b": [131_072, 32_768, 4] as [number, number, number], "glm-5.3": [200_000, 128_000, 12] as [number, number, number] },
};

test("normalizeModelId strips org prefixes, routing tags and date suffixes", () => {
  assert.equal(normalizeModelId("deepseek-ai/DeepSeek-V4.1-Flash"), "deepseek-v4.1-flash");
  assert.equal(normalizeModelId("openai/gpt-x:free"), "gpt-x");
  assert.equal(normalizeModelId("claude-haiku-4-5-20251001"), "claude-haiku-4-5");
  assert.equal(normalizeModelId("model@20250101"), "model");
  assert.equal(normalizeModelId("qwen-max-latest"), "qwen-max");
});

test("lookupModelMeta prefers the template's provider, falls back to the global table and never fuzzy-matches", () => {
  setMetaSnapshot(snapshot);
  assert.deepEqual(lookupModelMeta("deepseek-v4-flash", { template: "deepseek" }), { contextWindow: 1_000_000, maxOutputTokens: 384_000, vision: true, video: false, toolCall: true, reasoning: true });
  assert.equal(lookupModelMeta("deepseek-ai/DeepSeek-V4.1-Flash", { template: "siliconflow" })?.contextWindow, 163_840, "raw id with org prefix in the provider table");
  assert.equal(lookupModelMeta("DeepSeek-V4.1-Flash", { baseUrl: "https://api.siliconflow.cn/v1" })?.contextWindow, 163_840, "host identifies the provider for the generic template");
  assert.equal(lookupModelMeta("zai-org/GLM-5.3", { template: "custom" })?.contextWindow, 200_000, "global table by normalized id");
  assert.equal(lookupModelMeta("qwen3-8b", {}), null, "qwen3-8b must not borrow qwen3-80b");
  assert.equal(lookupModelMeta("", {}), null);
  setMetaSnapshot(null);
  const bundled = lookupModelMeta("deepseek-v4-pro", { template: "deepseek" });
  assert.ok(bundled && (bundled.contextWindow ?? 0) >= 100_000, "the bundled snapshot loads");
});

test("metaFromRecord reads OpenRouter, vLLM and gateway fields", () => {
  assert.deepEqual(metaFromRecord({ id: "x", context_length: 64000, architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["tools", "reasoning"], top_provider: { max_completion_tokens: 8000 } }),
    { contextWindow: 64000, maxOutputTokens: 8000, vision: true, video: false, toolCall: true, reasoning: true });
  assert.deepEqual(metaFromRecord({ id: "y", max_model_len: 32768 }), { contextWindow: 32768 });
  assert.deepEqual(metaFromRecord("z"), {});
});

test("resolveModel provenance: user values win and stay, auto values refresh, missing values are unknown", () => {
  setMetaSnapshot(snapshot);
  const hint = { template: "deepseek" };
  const auto = resolveModel(undefined, "deepseek-v4-flash", undefined, hint);
  assert.equal(auto.contextWindow, 1_000_000);
  assert.equal(auto.sources.contextWindow, "auto");
  const user = resolveModel({ id: "deepseek-v4-flash", contextWindow: 64_000, sources: { contextWindow: "user" } }, "deepseek-v4-flash", { contextWindow: 999 }, hint);
  assert.equal(user.contextWindow, 64_000);
  assert.equal(user.sources.contextWindow, "user");
  assert.equal(user.sources.maxOutputTokens, "auto");
  const stale = resolveModel({ id: "deepseek-v4-flash", contextWindow: 5, sources: { contextWindow: "auto" } }, "deepseek-v4-flash", undefined, hint);
  assert.equal(stale.contextWindow, 1_000_000, "an auto value is replaced by fresher metadata");
  const legacy = resolveModel({ id: "deepseek-v4-flash", contextWindow: 70_000 }, "deepseek-v4-flash", undefined, hint);
  assert.equal(legacy.sources.contextWindow, "user", "values saved before provenance existed count as the user's");
  const unknown = resolveModel(undefined, "my-endpoint-123", undefined, { template: "volcengine" });
  assert.equal(unknown.contextWindow, undefined);
  assert.equal(unknown.sources.contextWindow, "unknown");
  setMetaSnapshot(null);
});

test("mergeModelList keeps saved and manual models, marks missing ones and selects saved ids", () => {
  setMetaSnapshot(snapshot);
  const saved = [{ id: "a", label: "A 模型" }, { id: "gone" }, { id: "ep-123", manual: true, label: "接入点" }];
  const merged = mergeModelList(saved, [{ id: "a", meta: {} }, { id: "b", label: "B", meta: { contextWindow: 8000 } }], {});
  assert.deepEqual(merged.map((m) => [m.id, m.selected, m.missing, m.manual]), [["a", true, false, false], ["b", false, false, false], ["gone", true, true, false], ["ep-123", true, false, true]]);
  assert.equal(merged[0]!.label, "A 模型");
  assert.equal(merged[1]!.label, "B");
  assert.equal(merged[1]!.contextWindow, 8000);
  assert.equal(merged[1]!.sources.contextWindow, "auto");
  const offline = mergeModelList(saved, null, {});
  assert.ok(offline.every((m) => m.selected && !m.missing), "without a fetched list nothing is marked missing");
  setMetaSnapshot(null);
});
