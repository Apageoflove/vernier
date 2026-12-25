import { highestRate } from './adaptive-cost.ts';
import type { ModelInfo } from "./types.ts";

export type SupervisorRoutingTier = "T1" | "T2" | "T3";
export type SupervisorRoutingMode = "locked" | "auto";
export type SupervisorRoutingBoundary = "spawn" | "handoff" | "failure" | "tool-continuation";

export type SupervisorRoutingSelection = {
  modelId: string | null;
  tier: SupervisorRoutingTier;
  upgradeUsed: boolean;
};

export type SupervisorRoutingEvidence = {
  acceptance?: "passed" | "failed" | "unknown";
  stopHook?: "clear" | "blocked" | "unknown";
  consecutiveNoProgress?: number | null;
  /** The caller verifies provenance before supplying "signed". */
  correction?: "signed" | "unsigned" | "unknown";
  signal?: "escalate" | "clear" | "unknown";
};

export type SupervisorRoutingCandidate = {
  modelId: string;
  tier: SupervisorRoutingTier;
  available?: boolean | null;
  /** Estimated cost of using this model at the boundary, in the budget's unit. */
  estimatedCost?: number | null;
};

export type SupervisorRoutingInput = {
  /** Start with upgradeUsed false, then pass the last decision's selected state within this run. */
  current: SupervisorRoutingSelection;
  mode?: SupervisorRoutingMode;
  boundary: SupervisorRoutingBoundary;
  evidence?: SupervisorRoutingEvidence;
  /** Already user-authorized models, in the caller's preference order. */
  allowedPool: readonly SupervisorRoutingCandidate[];
  /** Omit or pass null for no cap. An uncapped upgrade still requires a known estimate. */
  remainingBudget?: number | null;
  /** In locked mode, evaluate the same upgrade rules for reporting only. */
  shadow?: boolean;
};

export type SupervisorRoutingTrigger =
  | "failed-acceptance"
  | "stop-hook-feedback"
  | "consecutive-no-progress"
  | "signed-correction"
  | "typed-signal";

export type SupervisorRoutingReason =
  | "locked"
  | "tool-continuation"
  | "upgrade-already-used"
  | "at-highest-tier"
  | "no-trigger"
  | "no-eligible-candidate"
  | "budget-blocked"
  | "upgraded";

type AllowedBudget =
  | { status: "within-budget"; modelId: string; estimatedCost: number; remainingBudget: number }
  | { status: "no-limit"; modelId: string; estimatedCost: number; remainingBudget: null };

type BlockedBudget =
  | { status: "over-budget"; modelId: string; estimatedCost: number; remainingBudget: number }
  | { status: "unknown-price"; modelId: string; remainingBudget: number | null }
  | { status: "invalid-budget"; modelId: string; estimatedCost: number | null };

export type SupervisorRoutingBudgetDecision = AllowedBudget | BlockedBudget | { status: "not-evaluated" };

export type SupervisorRoutingDecision = {
  reason: SupervisorRoutingReason;
  selected: SupervisorRoutingSelection;
  budget: SupervisorRoutingBudgetDecision;
  trigger?: SupervisorRoutingTrigger;
  shadowCandidate?: Pick<SupervisorRoutingCandidate, "modelId" | "tier">;
};

/** 09: how an automatic expert dispatch may be paid for and how many sub-tasks one turn may create. */
export type ExpertDispatchMode = "off" | "shadow" | "auto";

export type ExpertDispatchReason =
  | "dispatched"
  | "mode-off"
  | "mode-shadow"
  | "simple-task"
  | "no-selection"
  | "dispatch-limit"
  | "budget-blocked"
  | "unknown-price"
  | "invalid-budget"
  | "unavailable-model"
  | "missing-token-cap"
  | "invalid-token-cap";

export type ExpertDispatchInput = {
  mode: ExpertDispatchMode;
  /** The request is complex enough to need a specialist at all. */
  complex: boolean;
  /** The local router picked a role. */
  selected: boolean;
  /** Sub-tasks already created in this turn. */
  dispatched: number;
  /** Topology limit: sub-tasks one turn may create. */
  maxDispatches: number;
  /** Exact catalog ID for the child, or null when unavailable. */
  modelId: string | null;
  /** Host policy limit for this child, in tokens. */
  tokenLimit?: number;
  /** Remaining budget in the budget's unit; null means no cap. */
  remainingBudget?: number | null;
  /** Estimated cost of this dispatch; null means the price is unknown. */
  estimatedCost?: number | null;
};

export type ExpertDispatchDecision = {
  allowed: boolean;
  reason: ExpertDispatchReason;
  budget: SupervisorRoutingBudgetDecision;
};

const NEXT_TIER: Record<SupervisorRoutingTier, SupervisorRoutingTier | null> = {
  T1: "T2",
  T2: "T3",
  T3: null,
};

export function resolveSupervisorModel(requestedModelId: string | null | undefined, currentModelId: string | null): string | null {
  return requestedModelId && requestedModelId !== "inherit" ? requestedModelId : currentModelId;
}

/** Quote the whole token allowance at the higher rate, rounded up to USD micro-units. */
export function estimateMicros(model: Pick<ModelInfo, "pricing">, tokens: number): number | undefined {
  if (!model.pricing) return undefined;
  const estimate = Math.ceil(highestRate(model.pricing) * tokens * 1_000_000);
  return Number.isSafeInteger(estimate) && estimate >= 0 ? estimate : undefined;
}

function findTrigger(evidence: SupervisorRoutingEvidence | undefined): SupervisorRoutingTrigger | undefined {
  if (evidence?.acceptance === "failed") return "failed-acceptance";
  if (evidence?.stopHook === "blocked") return "stop-hook-feedback";
  const count = evidence?.consecutiveNoProgress ?? 0;
  if (Number.isSafeInteger(count) && count >= 2) return "consecutive-no-progress";
  if (evidence?.correction === "signed") return "signed-correction";
  if (evidence?.signal === "escalate") return "typed-signal";
  return undefined;
}

function assessBudget(candidate: SupervisorRoutingCandidate, remainingBudget: number | null): AllowedBudget | BlockedBudget {
  const { modelId } = candidate;
  const quote = candidate.estimatedCost;
  const estimatedCost = typeof quote === "number" && Number.isFinite(quote) && quote >= 0 ? quote : null;
  if (remainingBudget !== null && !Number.isFinite(remainingBudget)) {
    return { status: "invalid-budget", modelId, estimatedCost };
  }
  if (estimatedCost === null) return { status: "unknown-price", modelId, remainingBudget };
  if (remainingBudget === null) return { status: "no-limit", modelId, estimatedCost, remainingBudget };
  const status = estimatedCost <= remainingBudget ? "within-budget" : "over-budget";
  return { status, modelId, estimatedCost, remainingBudget };
}

export function decideSupervisorRouting(input: SupervisorRoutingInput): SupervisorRoutingDecision {
  const { current } = input;
  const hold = { selected: current, budget: { status: "not-evaluated" } } as const;
  const isAuto = input.mode === "auto";
  if (input.boundary === "tool-continuation") return { ...hold, reason: "tool-continuation" };
  if (!isAuto && !input.shadow) return { ...hold, reason: "locked" };
  if (current.upgradeUsed) return { ...hold, reason: isAuto ? "upgrade-already-used" : "locked" };
  const tier = NEXT_TIER[current.tier];
  if (tier === null) return { ...hold, reason: isAuto ? "at-highest-tier" : "locked" };
  const trigger = findTrigger(input.evidence);
  if (!trigger) return { ...hold, reason: isAuto ? "no-trigger" : "locked" };

  let firstBlockedBudget: BlockedBudget | undefined;
  for (const candidate of input.allowedPool) {
    const { modelId } = candidate;
    if (candidate.tier !== tier || candidate.available !== true || !modelId || modelId === current.modelId) continue;
    const budget = assessBudget(candidate, input.remainingBudget ?? null);
    if (budget.status === "within-budget" || budget.status === "no-limit") {
      if (!isAuto) return { ...hold, reason: "locked", trigger, budget, shadowCandidate: { modelId, tier } };
      return { reason: "upgraded", selected: { modelId, tier, upgradeUsed: true }, trigger, budget };
    }
    firstBlockedBudget ??= budget;
  }

  // If all eligible candidates are blocked, report the first one's budget assessment in pool order.
  if (firstBlockedBudget) return { ...hold, reason: isAuto ? "budget-blocked" : "locked", trigger, budget: firstBlockedBudget };
  return { ...hold, reason: isAuto ? "no-eligible-candidate" : "locked", trigger };
}

/**
 * Whether one automatic expert dispatch may run now. The budget vocabulary is the one the model
 * routing already uses, so a blocked dispatch reports the same reasons an upgrade would.
 *
 * Shadow mode still evaluates the budget and reports it, but never dispatches: the operator sees
 * what would have happened without the cost being spent.
 */
export function decideExpertDispatch(input: ExpertDispatchInput): ExpertDispatchDecision {
  const hold = { allowed: false, budget: { status: "not-evaluated" } as const };
  if (input.mode === "off") return { ...hold, reason: "mode-off" };
  if (!input.complex) return { ...hold, reason: "simple-task" };
  if (!input.selected) return { ...hold, reason: "no-selection" };
  if (input.dispatched >= input.maxDispatches) return { ...hold, reason: "dispatch-limit" };
  if (input.tokenLimit === undefined) return { ...hold, reason: "missing-token-cap" };
  if (!Number.isSafeInteger(input.tokenLimit) || input.tokenLimit < 1) return { ...hold, reason: "invalid-token-cap" };
  if (!input.modelId) return { ...hold, reason: "unavailable-model" };
  const budget = assessBudget(
    { modelId: input.modelId, tier: "T1", estimatedCost: input.estimatedCost ?? null },
    input.remainingBudget ?? null,
  );
  if (budget.status === "over-budget") return { allowed: false, reason: "budget-blocked", budget };
  if (budget.status === "unknown-price") return { allowed: false, reason: "unknown-price", budget };
  if (budget.status === "invalid-budget") return { allowed: false, reason: "invalid-budget", budget };
  if (input.mode === "shadow") return { allowed: false, reason: "mode-shadow", budget };
  return { allowed: true, reason: "dispatched", budget };
}
