import assert from "node:assert/strict";
import { test } from "node:test";
import { decideSupervisorRouting, resolveSupervisorModel, type SupervisorRoutingInput } from "../../src/chat/supervisor-routing.ts";

const current = { modelId: "current", tier: "T1", upgradeUsed: false } as const;
const adjacent = { modelId: "adjacent", tier: "T2", available: true, estimatedCost: 4 } as const;
const top = { modelId: "top", tier: "T3", available: true, estimatedCost: 5 } as const;
const input: SupervisorRoutingInput = {
  current,
  mode: "auto",
  boundary: "handoff",
  evidence: { acceptance: "failed" },
  allowedPool: [adjacent, top],
  remainingBudget: 4,
};

test("resolves inherit against the supplied current model and preserves explicit model IDs", () => {
  assert.equal(resolveSupervisorModel("inherit", "current"), "current");
  assert.equal(resolveSupervisorModel("inherit", null), null);
  assert.equal(resolveSupervisorModel(undefined, "current"), "current");
  assert.equal(resolveSupervisorModel("pinned", "current"), "pinned");
  const modelId = resolveSupervisorModel("inherit", "replacement");
  const decision = decideSupervisorRouting({ ...input, mode: undefined, current: { ...current, modelId } });
  assert.equal(decision.selected.modelId, "replacement");
});

test("defaults to locked and optionally reports an eligible shadow candidate", () => {
  const locked = decideSupervisorRouting({ ...input, mode: undefined });
  assert.deepEqual(locked, { reason: "locked", selected: current, budget: { status: "not-evaluated" } });
  const shadow = decideSupervisorRouting({ ...input, mode: "locked", shadow: true });
  assert.equal(shadow.reason, "locked");
  assert.deepEqual(shadow.selected, current);
  assert.deepEqual(shadow.shadowCandidate, { modelId: "adjacent", tier: "T2" });
  assert.deepEqual(shadow.budget, { status: "within-budget", modelId: "adjacent", estimatedCost: 4, remainingBudget: 4 });
});

test("allows exactly one adjacent upgrade at spawn, handoff, or failure", () => {
  for (const boundary of ["spawn", "handoff", "failure"] as const) {
    const decision = decideSupervisorRouting({ ...input, boundary, allowedPool: [top, adjacent] });
    assert.equal(decision.reason, "upgraded");
    assert.deepEqual(decision.selected, { modelId: "adjacent", tier: "T2", upgradeUsed: true });
    const later = decideSupervisorRouting({ ...input, current: decision.selected, remainingBudget: 10 });
    assert.equal(later.reason, "upgrade-already-used");
    assert.deepEqual(later.selected, decision.selected);
  }
  const higherStart = decideSupervisorRouting({ ...input, current: { ...current, tier: "T2" }, remainingBudget: 5 });
  assert.deepEqual(higherStart.selected, { modelId: "top", tier: "T3", upgradeUsed: true });
  const highestStart = decideSupervisorRouting({ ...input, current: { ...current, tier: "T3" } });
  assert.equal(highestStart.reason, "at-highest-tier");
});

test("keeps the actual model on tool continuations even with strong evidence and shadow enabled", () => {
  const boundary = "tool-continuation";
  assert.deepEqual(decideSupervisorRouting({ ...input, boundary }), {
    reason: "tool-continuation", selected: current, budget: { status: "not-evaluated" },
  });
  const shadow = decideSupervisorRouting({ ...input, boundary, mode: "locked", shadow: true });
  assert.equal(shadow.shadowCandidate, undefined);
  assert.deepEqual(shadow.selected, current);
});

test("uses the first recognized trigger in stable precedence order", () => {
  const cases = [
    [{ acceptance: "failed", stopHook: "blocked" }, "failed-acceptance"],
    [{ stopHook: "blocked", consecutiveNoProgress: 2 }, "stop-hook-feedback"],
    [{ consecutiveNoProgress: 2, correction: "signed" }, "consecutive-no-progress"],
    [{ correction: "signed", signal: "escalate" }, "signed-correction"],
    [{ signal: "escalate" }, "typed-signal"],
  ] as const;
  for (const [evidence, trigger] of cases) {
    const decision = decideSupervisorRouting({ ...input, evidence });
    assert.equal(decision.reason, "upgraded");
    assert.equal(decision.trigger, trigger);
  }
});

test("treats a failure boundary, unknown evidence, and unsigned correction as insufficient evidence", () => {
  for (const evidence of [
    undefined,
    { acceptance: "unknown", stopHook: "unknown", correction: "unknown", signal: "unknown" },
    { acceptance: "passed", stopHook: "clear", consecutiveNoProgress: 1, correction: "unsigned", signal: "clear" },
    { consecutiveNoProgress: Number.POSITIVE_INFINITY },
  ] satisfies SupervisorRoutingInput["evidence"][]) {
    const decision = decideSupervisorRouting({ ...input, boundary: "failure", evidence });
    assert.equal(decision.reason, "no-trigger");
    assert.deepEqual(decision.selected, current);
  }
});

test("requires a different, available model in the adjacent tier of the allowed pool", () => {
  const allowedPool = [
    top,
    { ...adjacent, modelId: "unavailable", available: false },
    { ...adjacent, modelId: "unknown", available: null },
    { ...adjacent, modelId: current.modelId },
    { ...adjacent, modelId: "same-tier", tier: "T1" },
  ] as const;
  const decision = decideSupervisorRouting({ ...input, allowedPool });
  assert.equal(decision.reason, "no-eligible-candidate");
  assert.deepEqual(decision.selected, current);
});

test("uses the first affordable eligible candidate in caller order", () => {
  const eligible = { ...adjacent, modelId: "eligible" };
  const allowedPool = [
    { ...adjacent, estimatedCost: null },
    { ...adjacent, modelId: "expensive", estimatedCost: 5 },
    eligible,
    { ...adjacent, modelId: "cheaper", estimatedCost: 0 },
  ];
  const decision = decideSupervisorRouting({ ...input, allowedPool });
  assert.equal(decision.selected.modelId, "eligible");
  assert.deepEqual(decision.budget, { status: "within-budget", modelId: "eligible", estimatedCost: 4, remainingBudget: 4 });
});

test("reports over-budget, unknown price, and invalid budget separately", () => {
  const overBudget = decideSupervisorRouting({ ...input, remainingBudget: 3 });
  assert.equal(overBudget.reason, "budget-blocked");
  assert.deepEqual(overBudget.budget, { status: "over-budget", modelId: "adjacent", estimatedCost: 4, remainingBudget: 3 });
  assert.deepEqual(overBudget.selected, current);
  for (const estimatedCost of [undefined, null, -1, NaN, Infinity]) {
    const unknownPrice = decideSupervisorRouting({ ...input, remainingBudget: null, allowedPool: [{ ...adjacent, estimatedCost }] });
    assert.equal(unknownPrice.reason, "budget-blocked");
    assert.deepEqual(unknownPrice.budget, { status: "unknown-price", modelId: "adjacent", remainingBudget: null });
    assert.deepEqual(unknownPrice.selected, current);
  }
  const invalidBudget = decideSupervisorRouting({ ...input, remainingBudget: NaN });
  assert.equal(invalidBudget.reason, "budget-blocked");
  assert.deepEqual(invalidBudget.budget, { status: "invalid-budget", modelId: "adjacent", estimatedCost: 4 });
  const shadow = decideSupervisorRouting({ ...input, mode: "locked", shadow: true, remainingBudget: 3 });
  assert.equal(shadow.shadowCandidate, undefined);
  assert.deepEqual(shadow.budget, overBudget.budget);
});

test("accepts a known zero cost at a zero budget and reports when no limit is set", () => {
  const free = decideSupervisorRouting({ ...input, remainingBudget: 0, allowedPool: [{ ...adjacent, estimatedCost: 0 }] });
  assert.equal(free.reason, "upgraded");
  assert.deepEqual(free.budget, { status: "within-budget", modelId: "adjacent", estimatedCost: 0, remainingBudget: 0 });
  const uncapped = decideSupervisorRouting({ ...input, remainingBudget: undefined });
  assert.equal(uncapped.reason, "upgraded");
  assert.deepEqual(uncapped.budget, { status: "no-limit", modelId: "adjacent", estimatedCost: 4, remainingBudget: null });
});
