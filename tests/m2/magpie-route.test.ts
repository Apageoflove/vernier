import assert from "node:assert/strict";
import { test } from "node:test";

import { pickRoute, type MagpieModel } from "../../src/provider/magpie.ts";

function model(id: string, overrides: Partial<MagpieModel> = {}): MagpieModel {
  return {
    id,
    nativeEndpoints: [id],
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    toolCall: true,
    reasoning: true,
    pricing: null,
    ...overrides,
  };
}

test("pickRoute matches the exact model id", () => {
  const catalog = [
    model("kiro/claude-opus-5.5"),
    model("factory/claude-opus-5-5"),
  ];

  assert.equal(pickRoute(catalog, { modelId: "factory/claude-opus-5-5" }), "factory/claude-opus-5-5");
});

test("pickRoute uses only approved fallbacks in fixed order", () => {
  const catalog = [
    model("kiro/claude-opus-5.5"),
    model("factory/claude-opus-5-5"),
    model("zcode/glm-5.3"),
  ];
  const allowedFallbacks = ["factory/claude-opus-5-5", "zcode/glm-5.3"];

  assert.equal(
    pickRoute(catalog, { modelId: "kiro/claude-opus-5.5", allowedFallbacks }, ["kiro/claude-opus-5.5"]),
    "factory/claude-opus-5-5",
  );
  assert.equal(
    pickRoute(
      catalog,
      { modelId: "kiro/claude-opus-5.5", allowedFallbacks },
      ["kiro/claude-opus-5.5", "factory/claude-opus-5-5"],
    ),
    "zcode/glm-5.3",
  );
});

test("pickRoute respects tool requirements and rejects unknown fallbacks", () => {
  const catalog = [
    model("kiro/claude-opus-5.5"),
    model("factory/claude-opus-5-5", { toolCall: false }),
  ];

  assert.equal(
    pickRoute(
      catalog,
      { modelId: "kiro/claude-opus-5.5", allowedFallbacks: ["factory/claude-opus-5-5"], requireTools: true },
      ["kiro/claude-opus-5.5"],
    ),
    null,
  );
  assert.throws(
    () => pickRoute(catalog, { modelId: "missing", allowedFallbacks: ["missing"] }),
    /allowed fallback missing is not in catalog/,
  );
});

test("pickRoute never treats model-id wildcards as matches or fallbacks", () => {
  const catalog = [
    model("auto/claude-opus-5-5"),
    model("kiro/claude-opus-5.5"),
  ];

  assert.equal(pickRoute(catalog, { modelId: "auto/*" }), null);
  assert.throws(
    () => pickRoute(catalog, { modelId: "kiro/claude-opus-5.5", allowedFallbacks: ["auto/*"] }),
    /allowed fallback auto\/\* is not in catalog/,
  );
});

test("pickRoute rejects virtual auto routes even as an approved fallback", () => {
  const catalog = [model("kiro/claude-opus-5.5")];

  assert.throws(
    () => pickRoute(catalog, { modelId: "kiro/claude-opus-5.5", allowedFallbacks: ["auto/claude-opus-5-5"] }),
    /allowed fallback auto\/claude-opus-5-5 is not in catalog/,
  );
});
