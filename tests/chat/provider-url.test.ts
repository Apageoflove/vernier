/** Base URL normalization and request URL preview for custom providers. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeBaseUrl } from "../../src/chat/provider-url.ts";

type Case = [input: string, api: "openai-completions" | "openai-responses" | "anthropic-messages", base: string, chat: string, models: string, note: RegExp | null];

test("normalizeBaseUrl table: trailing slashes, pasted endpoints, versions and API types", () => {
  const cases: Case[] = [
    ["https://api.deepseek.com", "openai-completions", "https://api.deepseek.com", "https://api.deepseek.com/chat/completions", "https://api.deepseek.com/models", null],
    ["https://api.deepseek.com/v1/chat/completions/", "openai-completions", "https://api.deepseek.com/v1", "https://api.deepseek.com/v1/chat/completions", "https://api.deepseek.com/v1/models", /chat\/completions/],
    ["http://127.0.0.1:3425/v1/chat/completions", "openai-completions", "http://127.0.0.1:3425/v1", "http://127.0.0.1:3425/v1/chat/completions", "http://127.0.0.1:3425/v1/models", /chat\/completions/],
    ["https://api.openai.com/v1///", "openai-responses", "https://api.openai.com/v1", "https://api.openai.com/v1/responses", "https://api.openai.com/v1/models", null],
    ["https://api.openai.com/v1/responses", "openai-responses", "https://api.openai.com/v1", "https://api.openai.com/v1/responses", "https://api.openai.com/v1/models", /responses/],
    ["https://api.anthropic.com/v1", "anthropic-messages", "https://api.anthropic.com", "https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/models", /\/v1/],
    ["https://api.anthropic.com/v1/messages", "anthropic-messages", "https://api.anthropic.com", "https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/models", /messages/],
    ["https://api.deepseek.com/anthropic", "anthropic-messages", "https://api.deepseek.com/anthropic", "https://api.deepseek.com/anthropic/v1/messages", "https://api.deepseek.com/anthropic/v1/models", null],
    ["https://open.bigmodel.cn/api/paas/v4/", "openai-completions", "https://open.bigmodel.cn/api/paas/v4", "https://open.bigmodel.cn/api/paas/v4/chat/completions", "https://open.bigmodel.cn/api/paas/v4/models", null],
    ["https://ark.cn-beijing.volces.com/api/v3/chat/completions", "openai-completions", "https://ark.cn-beijing.volces.com/api/v3", "https://ark.cn-beijing.volces.com/api/v3/chat/completions", "https://ark.cn-beijing.volces.com/api/v3/models", /chat\/completions/],
    ["https://generativelanguage.googleapis.com/v1beta/openai/", "openai-completions", "https://generativelanguage.googleapis.com/v1beta/openai", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "https://generativelanguage.googleapis.com/v1beta/openai/models", null],
    ["http://localhost:11434/v1/models", "openai-completions", "http://localhost:11434/v1", "http://localhost:11434/v1/chat/completions", "http://localhost:11434/v1/models", /models/],
    ["  https://x.test/v1?key=1#frag ", "openai-completions", "https://x.test/v1", "https://x.test/v1/chat/completions", "https://x.test/v1/models", /查询参数/],
  ];
  for (const [input, api, base, chat, models, note] of cases) {
    const n = normalizeBaseUrl(input, api);
    assert.equal(n.error, null, input);
    assert.equal(n.base, base, `base for ${input}`);
    assert.equal(n.chatUrl, chat, `chat for ${input}`);
    assert.equal(n.modelsUrl, models, `models for ${input}`);
    if (note) assert.ok(n.notes.some((x) => note.test(x)), `note ${note} for ${input}: ${n.notes.join(" | ")}`);
    else assert.deepEqual(n.notes, [], `no notes for ${input}`);
  }
});

test("normalizeBaseUrl flags missing versions, flavors and wire-format hints", () => {
  assert.equal(normalizeBaseUrl("https://api.example.com", "openai-completions").hasVersion, false);
  assert.equal(normalizeBaseUrl("https://api.example.com/v1", "openai-completions").hasVersion, true);
  assert.equal(normalizeBaseUrl("https://openrouter.ai/api/v1", "openai-completions").hasVersion, true);
  assert.equal(normalizeBaseUrl("https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions").hasVersion, true);
  assert.equal(normalizeBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai", "openai-completions").flavor, "gemini");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:11434/v1", "openai-completions").flavor, "ollama");
  assert.equal(normalizeBaseUrl("https://api.anthropic.com", "anthropic-messages").flavor, "anthropic");
  assert.equal(normalizeBaseUrl("https://x.test/v1/messages", "openai-completions").suggestedApi, "anthropic-messages");
  assert.equal(normalizeBaseUrl("https://api.minimax.cn/anthropic", "openai-completions").suggestedApi, "anthropic-messages");
  assert.equal(normalizeBaseUrl("https://x.test/v1/chat/completions", "openai-completions").suggestedApi, null);
  assert.match(normalizeBaseUrl("", "openai-completions").error ?? "", /请填写/);
  assert.match(normalizeBaseUrl("api.deepseek.com", "openai-completions").error ?? "", /http/);
  assert.match(normalizeBaseUrl("ftp://x.test", "openai-completions").error ?? "", /http/);
});
