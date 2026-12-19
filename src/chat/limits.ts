/**
 * Single source of truth for the harness's numeric ceilings (方案 v3 C3).
 *
 * Every value here is a code-level default or a hard cap that was previously written inline where it was
 * used. Moving them here changes no behavior: each call site imports the same number it used to spell out.
 * `tests/chat/limits.test.ts` lints the source so the inline spellings do not come back.
 *
 * User-adjustable settings (subagents.maxParallel, compaction.thresholdPercent, engine.shellTimeoutSec, the
 * supervisor policy) keep living in store.ts / supervisor-config.ts; they are listed under "settings" below
 * for the audit that AGENTS.md §6 asks for, but their values are not duplicated here.
 */

export const limits = Object.freeze({
  /** Writer subagents that may hold the project at once (subagents.ts). */
  parallelWriters: 3,
  /** Planning-only rounds before round-progress pauses the run (round-progress.ts). */
  replanRounds: 3,
  /** Stop-hook reruns allowed per turn before the hook's feedback is no longer re-injected (engine-tools.ts). */
  stopHookReruns: 3,
  /** Consecutive failed tool calls before the engine appends a "find the root cause first" reminder. */
  consecutiveToolErrorsPromptAt: 2,
  /** Body cap, in bytes, for the project rule file (AGENTS.md / .harness/rules.md) injected into the system prompt (prompts.ts). */
  rulesBytes: 20 * 1024,
  /** A whole-file read above this is intercepted; the model must page with offset/limit (project-read.ts). */
  readWholeBytes: 25 * 1024,
  /** Attachments inlined into the user message are cut at this size (engine-input.ts). */
  attachmentInlineBytes: 200 * 1024,
  /** Same-error occurrences before the breaker prompts, then refuses (breaker.ts). */
  breakerSameErrorPromptAt: 2,
  breakerSameErrorRefuseAt: 3,
  /** Consecutive shell timeouts before the breaker prompts, then refuses (breaker.ts). */
  breakerTimeoutPromptAt: 2,
  breakerTimeoutRefuseAt: 3,
  /** No new evidence for this long means the run is stuck on wall-clock time (breaker.ts). */
  breakerStaleMs: 15 * 60_000,
  /** Rounds of evidence fingerprints round-progress remembers (round-progress.ts). */
  evidenceMemory: 512,
});

/** The settings whose values AGENTS.md §6 lists as "native values" and where each one is defined. */
export const settingsLimits = Object.freeze({
  subagentsMaxParallel: Object.freeze({ default: 8, clampMin: 1, definedIn: 'store.ts defaultSettings()' }),
  supervisorMaxParallel: Object.freeze({ min: 3, max: 5, default: 4, definedIn: 'supervisor-config.ts supervisorPolicyLimits' }),
  compactionThresholdPercent: Object.freeze({ default: 80, clampMin: 50, clampMax: 95, definedIn: 'store.ts defaultSettings()/applySettingsPatch()' }),
  shellTimeoutSec: Object.freeze({ default: 300, definedIn: 'store.ts defaultSettings()' }),
});

export type Limits = typeof limits;
