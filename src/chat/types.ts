/**
 * Shared contract for the chat-first engine (v2). Every chat module imports its
 * cross-module types from here; changing a shape here is a contract change.
 */
import type { ToolDefinition } from "../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import type { FileChange } from "../pi/progress.ts";

export type { ToolDefinition, FileChange };

/** Model access mode for one conversation. */
export type PermissionMode = "ask" | "auto-edit" | "full" | "all";
/**
 * Every thinking level a conversation can carry: the gateway's reported ladder (`supported_reasoning_levels`:
 * minimal, low, medium, high, xhigh, max, ultra) plus `off`. Phase B rules kept: `none` folds into `off`,
 * `default` is a fallback and not a level. This is the list settings, the conversation patch and HTTP all
 * validate against; a model that reports nothing is still only ever asked for the four rungs (UNREPORTED_LADDER).
 */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type ConversationMode = "chat" | "strict";

export type CompactionRecord = {
  status: 'running' | 'success' | 'failed' | 'cancelled' | 'timeout' | 'interrupted';
  reason: 'manual' | 'threshold' | 'overflow';
  attempts: number; successes: number; at: string;
  tokensBefore: number | null; estimatedTokensAfter: number | null;
};

export type MemoryInjection = {
  /** Total bytes of the original prompt, including framing. Scope rows count emitted segments, including their leading newlines. */
  bytes: number; budgetBytes: number;
  scopes: { scope: string; bytes: number; budgetBytes?: number }[];
  entries: { scope: string; text: string; switchKey?: string; sourceRef?: string; sourceSeq?: number; sourceEventId?: string; sourceSessionId?: string }[];
};
export type InjectionView = {
  conversationId: string;
  controls: { key: string; label: string; enabled: boolean }[];
  turn: { id: string; disabled: string[]; rows: { source: string; entry: string; agentId: string; bytes: number | null; tokens: number; seq: number }[] } | null;
};
export type SessionMemory = { retrieval: import('./memory-retrieval.ts').RetrievalStatus; conversationId: string; enabled: boolean; lastInjection: MemoryInjection | null };

/** A decision still owned by the engine, identified within its conversation and turn. */
export type ConversationDecision = { kind: 'approval' | 'question'; requestId: string; turnId: string };

/** Opt-in view of the active run or the last visible result. */
export type ConversationStatusView =
  | { kind: 'idle' | 'running' | 'done' | 'error' }
  | { kind: 'awaiting-approval' | 'awaiting-answer'; decisions: ConversationDecision[] };

export type DeliveryAssessment = {
  delivered: boolean;
  verification: 'verified' | 'unverified' | 'failed';
  blocked: number;
  reasons: string[];
};

export type Conversation = {
  /** Monotonic ordering for independent patch, bootstrap and stream transports. */
  revision?: number;
  permissionRevision?: number;
  assessment?: DeliveryAssessment;
  lastMemoryInjection?: MemoryInjection;
  memoryEnabled?: boolean;
  memoryUsage?: { turnId: string; scopes: string[]; ids: string[]; tokens: number };
  compaction?: CompactionRecord;
  compactionPolicy?: { modelId: string; paused?: boolean; enabled: boolean; percent: number; effectiveWindow?: number; thresholdTokens: number | null };
  id: string;
  title: string;
  /** Derived only for display. Keep the original title for exports and renames. */
  sidebarTitle?: string;
  manualTitle?: boolean;
  /** Absolute project directory; tools run with this cwd. */
  project: string;
  modelId: string | null;
  autoRoute?: import('./auto-route.ts').Strategy;
  mode: ConversationMode;
  permission: PermissionMode;
  thinking: ThinkingLevel;
  pinned: boolean;
  archived: boolean;
  archivedAt?: string;
  /** "user" for normal chats, "cron:<jobId>", "automation:<runId>", or "bot:<channel>:<chatId>" for automated ones. */
  origin: string;
  createdAt: string;
  updatedAt: string;
  /** Last turn status, for sidebar badges. */
  lastStatus: "idle" | "running" | "error" | "awaiting-approval" | "awaiting-answer";
  /** Computed for public views with the conversation-status feature enabled. */
  statusView?: ConversationStatusView;
  unread: boolean;
};

/** Start public views without internal memory receipts or previously computed status. */
export function publicConversation({ lastMemoryInjection, memoryUsage, statusView, assessment, ...view }: Conversation): Conversation {
  return view;
}

/** One rendered block inside a turn, in arrival order. */
export type ApprovalContext = {
  mode: PermissionMode; scope: string; project: string; toolCallId: string;
  permissionRevision: number; isolation: 'required' | 'one-shot' | 'ordinary';
  command?: string;
};
export type TurnBlock =
  | { kind: "thinking"; id: string; text: string; startedAt: string; endedAt: string | null }
  | { kind: "text"; id: string; text: string }
  | { kind: "tool"; dispatchedAt?: string; readyAt?: string; id: string; name: string; args: unknown; status: "running" | "done" | "error" | "denied";
      result: string; memorySources?: {id:string; sourceRef:string}[]; startedAt: string; endedAt: string | null; parentToolCallId?: string }
  | { kind: "subagent"; id: string; agentId: string; agentType: string; description: string;
      status: "running" | "completed" | "failed" | "killed"; summary: string; modelId: string | null;
      /** Which layer chose `modelId`: the role file, a settings override, the parent conversation or the host default. */
      thinking?: ThinkingLevel; workspace?: string; abilities?: {name:string;sha256:string}[];
      modelSource?: "role" | "settings" | "parent" | "host";
      childTurns: TurnBlock[]; startupTokens?: number; totalTokens?: number; responseModel?: string;
      duty?: import('./duty.ts').Duty;
      hostReceipt?:import('./independent-check.ts').HostReceipt;
      /** Acceptance is owned by the host. */
      verdict?: "PASS" | "ISSUES" | "BLOCKED" | "FAIL";
      delegation?: DelegationRecord }
  | { kind: "todo"; id: string; items: TodoItem[]; previous?: TodoItem[] }
  | TurnChangeBlock
  | { kind: "approval"; requestedAt?: string; decidedAt?: string; expiresAt?: string; context?: ApprovalContext; id: string; approvalId: string; toolName: string; summary: string; allowAlwaysPrefix?: string;
      decision: "pending" | "allow" | "allow_always" | "deny" | "interrupted";
      /** Estimated reach of a destructive command: files it deletes or overwrites (null when unknown). */
      impact?: ApprovalImpact }
  | { kind: "question"; id: string; questionId: string; question: string; choices?: string[]; learning?: true;
      /** undefined while open; the operator's text once answered; null when the turn was aborted mid-question. */
      answer?: string | null; cancelled?: true }
  | { kind: "error"; id: string; message: string }
  | { kind: "notice"; id: string; text: string; candidates?: {name:string;score:number;reasons:string[];skip:string}[] }
  | VideoPreviewBlock;

export type TurnChangeBlock = {
  kind: 'change';
  id: string;
  change: FileChange;
  /** Read-only projection of a usable manifest entry. The file operation rechecks safety and conflicts. */
  fileRestoreEligible?: true;
  /** Set by a successful operator file restore or reapply. */
  fileRestore?: 'restored' | 'reapplied';
  /** Shell changes are found by comparing the shadow snapshot. */
  via?: 'shell';
};

export type TurnFileRestoreInput = {
  turnId: string;
  blockId: string;
  direction: 'restore' | 'reapply';
};

export type TurnFileRestoreResult = {
  changed: boolean;
  canReapply: boolean;
  block: TurnChangeBlock;
};

/** Video suite card: the preview before production (stage "preview") or the acceptance of the final video (stage "final"). */
export type VideoPreviewBlock = {
  kind: "video_preview"; id: string; stage: "preview" | "final";
  /** Project slug and absolute folder under the media projects root. */
  slug: string; dir: string; title: string;
  /** Markdown summary (preview.md or the delivery note). */
  summary: string;
  /** Absolute paths: style frames or QA stills, the contact sheet, and the animatic or final video. */
  frames: string[]; contactSheet: string | null; video: string | null; durationSec: number | null;
  styles: Array<{ id: string; label: string; frame: string | null }>; recommendedStyle: string | null;
  /** Estimated cost and the cap asked for (preview) or the money spent (final), in currency units. */
  costEstimate: number; budgetCap: number; spent: number | null; currency: string;
  decision: "pending" | "approved" | "revise" | "cancelled";
  note: string; style: string | null; decidedAt: string | null;
};

/** Why and how one Agent call was delegated, shown on the subagent card. */
export type DelegationRecord = {
  reason: string;
  /** Agent calls active in the conversation (running or queued) when this one started, including itself. */
  parallel: number;
  writer: boolean;
  /** Writers declare owned paths or globs. Read-only cards list checked references, including prospective files, without ownership. */
  files: string[];
  /** Set when the call was refused before it ran. */
  rejected?: string;
};

export type ApprovalImpact = { files: number | null; capped: boolean; targets: string[] };

export type TodoItem = { id?: string; text: string; status: "pending" | "in_progress" | "completed" };

export type TurnUsage = {
  childTokens?: number; reviewTokens?: number;
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number;
  costUSD: number | null; contextTokens: number | null; contextWindow: number | null;
};

/** Where a step's cost came from: the Magpie usage ledger, pi's own cost field, or catalog unit prices (an estimate). */
export type UsageCostSource = "gateway" | "provider" | "catalog";
export type UsageCost = { currency: string; amount: number; estimated: boolean };

/** One model request (assistant message) as recorded by src/chat/usage.ts. Input is the uncached part only. */
export type StepUsage = {
  reasoningTokens?: number; tokensReported?: boolean; cacheReported?: boolean;
  stage?: 'main' | 'child' | 'review';
  id: string; conversationId: string; turnId: string; step: number; modelId: string; at: string;
  input: number; cacheRead: number; cacheWrite: number; output: number;
  /** Model identifier reported by the provider when exposed by Pi. */
  responseModel?: string;
  /** Request start to first streamed output; null when the step streamed nothing. */
  ttftMs: number | null;
  /** First to last streamed output; null when fewer than two chunks arrived. */
  decodeMs: number | null;
  /** Request start to message end. */
  llmMs: number | null;
  /** Tool wall time between the previous step and this one. */
  toolMs: number;
  cost: number | null; currency: string | null; costSource: UsageCostSource | null;
};

export type TurnUsageSummary = {
  turnId: string; steps: number | null; input: number; cacheRead: number; cacheWrite: number; output: number;
  ttftMs: number; ttftSteps: number; decodeMs: number; decodeTokens: number; llmMs: number | null; toolMs: number | null;
  costs: UsageCost[]; unpricedSteps: number; unpricedTurns: number; modelIds: string[]; startedAt: string;
  observedModels?: Array<{ modelId: string; responseModel: string }>;
};

/** Whole-conversation totals from every recorded step; survives reload and compaction because steps are never rewritten. */
export type CacheObservation = {
  stepId: string; responseModel: string | null;
  cacheRead: number; billedInput: number;
};

export type CompactionCacheReceipt = {
  compactionId: string; before: CacheObservation | null; after: CacheObservation | null;
  outcome: 'unknown' | 'observed-drop' | 'no-observed-drop';
};

export type PrefixCacheUsage = {
  /** Token-weighted rate for main requests with explicit provider counters. */
  hitRate: number | null;
  observedSteps: number;
  observedDrops: number;
  unknownCompactions: number;
  compactions: CompactionCacheReceipt[];
};

export type ConversationUsage = {
  prefixCache?: PrefixCacheUsage;
  todayTokens?: number;
  stages?: Array<{ stage: NonNullable<StepUsage['stage']>; tokens: number; costs: UsageCost[]; unpriced: boolean }>;
  conversationId: string; turns: number; steps: number | null;
  input: number; cacheRead: number; cacheWrite: number; output: number;
  llmMs: number | null; toolMs: number | null; ttftMs: number; ttftSteps: number; decodeMs: number; decodeTokens: number;
  costs: UsageCost[]; unpricedSteps: number; unpricedTurns: number;
  /** Latest provider sample; contextWindow is null and windowKnown false when no source reported the window. */
  context: { usedTokens: number | null; contextWindow: number | null; windowKnown: boolean; systemTokens: number | null; toolsTokens: number | null; messageTokens: number | null } | null;
  byTurn: TurnUsageSummary[];
};

/** Persisted link between a reviewed read-only plan and its authorized execution turn. */
export type TurnPlanReview =
  | { kind: 'draft'; project: string; dismissed?: true }
  | { kind: 'execution'; draftTurnId: string };

/** The operator's explicit decision about one addressed draft. */
export type TurnPlanAction = { kind: 'approve' | 'dismiss'; turnId: string };

export const WIRE_PREFIX_CAUSES = ['first_request', 'tools_changed', 'system_changed',
  'prefix_messages_changed', 'model_changed', 'unchanged'] as const;
export type WirePrefixReceipt = {
  stepId: string; cause: typeof WIRE_PREFIX_CAUSES[number];
  toolBytes: number; systemBytes: number; messageBytes: number;
};

export type Turn = {
  timing?: import('./turn-timing.ts').TurnTiming;
  assessment?: DeliveryAssessment;
  routedThinking?: ThinkingLevel;
  resumeRequests?: string[];
  /** Revisions answered by normal assistant messages. This never grants verification. */
  answers?: Record<string,number>;
  /** Elapsed intervals between attempts and explicitly timed host checks. */
  intervals?: Array<{phase:'paused'|'check';start:string;end:string}>;
  manualStart?: true;
  /** Last 32 measured main requests. Prefix digests never leave the live session. */
  wirePrefixes?: WirePrefixReceipt[];
  textPoint?: import('./text-checkpoint.ts').TextPoint;
  /** A human pause waits for the next dispatch boundary, leaving outstanding decisions intact. */
  operatorPause?: 'requested' | 'paused';
  /** Optional section policy captured at turn start. Absent on legacy turns. */
  injectionOptOuts?: string[];
  deferredRequirements?: string[];
  paragraphCoverage?: import('./paragraph-coverage.ts').ParagraphCoverage[];
  access?: 'read' | 'edit';
  /** Operator-imposed restrictions for this turn only, retained on recovery. */
  readonly scope?: 'read' | 'main' | 'read-main';
  planReview?: TurnPlanReview;
  /** Accepted library IDs record a scoped send across restart. An empty list explicitly selects none. */
  knowledgeLibraryIds?: readonly string[];
  budgetApprovedAt?: number;
  legacyMainUsage?: TurnUsage;
  messages?: { id: string; text: string; attachments: Attachment[]; kind: 'initial' | 'steer' | 'followUp' }[];
  piLeafBefore?: string | null;
  /** Host-derived verification at turn end; the model cannot set it. */
  verification?: import('./verify-gate.ts').TurnVerification;
  /** Set on recovery when the process ended during a tool call and its effect is unknown. Never re-run automatically. */
  outcome?: 'unconfirmed';
  piLeafAfter?: string | null;
  hidden?: boolean;
  versionOf?: string;
  parentTurnId?: string | null;
  id: string;
  conversationId: string;
  userText: string;
  attachments: Attachment[];
  modelId: string | null;
  status: "running" | "done" | "error" | "aborted" | "incomplete";
  blocks: TurnBlock[];
  usage: TurnUsage | null;
  startedAt: string;
  endedAt: string | null;
  /** True once its file changes were reverted through undo. */
  undone: boolean;
  /** Most recent full or partial undo of this turn. */
  withdrawnAt?: string;
  checkpointRetired?: boolean;
};

export type Attachment = { textOffset?: number } & (
  | { kind: "file"; path: string }
  | { kind: "image"; name: string; mime: string; dataBase64: string; path?: string; width?: number; height?: number; reference?: string }
  /** Upload bytes are replaced by a private session reference before persistence. */
  | { kind: "video"; name: string; mime: string; path: string; sizeBytes: number; durationSec: number; frames: VideoFrame[]; original?: { scope: string; dataBase64: string }; videoRef?: string; videoScope?: string });

export type VideoFrame = { atSec: number; mime: "image/jpeg"; dataBase64: string };

export type ModelInfo = {
  /** Magpie ids as-is (e.g. "auto/deepseek-v4.1-flash"); custom ones are "custom:<providerId>/<model>". */
  id: string;
  label: string;
  source: "magpie" | "custom";
  providerId: string;
  api: "openai-completions" | "openai-responses" | "anthropic-messages";
  toolCall: boolean;
  reasoning: boolean;
  /**
   * Reasoning efforts the gateway says this model accepts, verbatim and in reported order (Magpie
   * `supported_reasoning_levels[].effort`). Not confined to the UI's four rungs: routes report `xhigh`,
   * `max`, `ultra`, `minimal`, `none` and `default` too. Absent when the record reports none or `reasoning`
   * is false. Consumed by `model-reasoning.ts`; never guess a ladder from this field's absence.
   */
  supportedReasoningLevels?: readonly string[];
  /** User-selected subset and the provider's native way of disabling reasoning. */
  reasoningSubset?: readonly string[];
  reasoningOffMode?: ReasoningOffMode;
  vision: boolean;
  /** Destination identifier for explicitly enabled MP4 chat-completions input. */
  nativeVideoScope?: string;
  video?: boolean;
  contextWindow: number;
  /** False when contextWindow is a conservative estimate because no source reported it. */
  contextWindowKnown?: boolean;
  maxOutputTokens: number;
  pricing: { prompt: number; completion: number; cacheRead?: number; cacheWrite?: number; reasoning?: number } | null;
};

export const REASONING_OFF_MODES = ['off', 'none', 'disabled', 'omit', 'unsupported'] as const;
export type ReasoningOffMode = (typeof REASONING_OFF_MODES)[number];

export type ProviderTemplateId =
  | "openai" | "anthropic" | "deepseek" | "zhipu" | "moonshot" | "dashscope" | "siliconflow"
  | "openrouter" | "volcengine" | "minimax" | "ollama" | "gemini" | "custom";

export type CustomProvider = {
  id: string;
  name: string;
  template: ProviderTemplateId;
  api: ModelInfo["api"];
  nativeVideo?: boolean;
  baseUrl: string;
  /** Stored only in runtime/chat/providers.json; the HTTP layer returns it masked. */
  apiKey: string;
  /** Extra request headers. */
  headers: Record<string, string>;
  /** Manually listed models; when empty the catalog calls {baseUrl}/models. */
  models: Array<{ id: string; label?: string; contextWindow?: number; maxOutputTokens?: number;
    reasoning?: boolean; vision?: boolean; video?: boolean; toolCall?: boolean;
    supportedReasoningLevels?: readonly string[]; reasoningSubset?: readonly string[]; reasoningOffMode?: ReasoningOffMode;
    /** Added by hand (not from /models); kept when the list is refreshed. */
    manual?: boolean;
    /** Explicit consent from saved provider settings. Discovery alone never authorizes Auto. */
    autoBilling?: import('./magpie-auto.ts').BillingTier;
    /** Where each stored value came from; "user" values are never replaced by a refresh. */
    sources?: Partial<Record<"contextWindow" | "maxOutputTokens" | "vision" | "video" | "toolCall" | "reasoning", "auto" | "user">> }>;
  enabled: boolean;
};

export type ChatSettings = {
  defaultModelId: string | null;
  permission: PermissionMode;
  thinking: ThinkingLevel;
  language?: "zh-CN" | "en";
  theme: "system" | "light" | "dark";
  fontSize: number;
  sendKey: "enter" | "ctrl-enter";
  shell: "powershell" | "bash";
  /** Command prefixes that run without approval outside "full" mode. */
  commandAllowlist: string[];
  /** Absolute directories the agent may never write to (file tools and allowlisted command arguments). */
  protectedRoots: string[];
  subagents: {
    enabled: boolean; maxParallel: number; models: Partial<Record<string, string>>;
    /** Per-profile on/off overrides; profiles without an entry use their front matter "enabled". */
    agents: Partial<Record<string, boolean>>;
    /** Require a verify PASS before a turn that changed 3+ files or sensitive code may end. */
    verifyGate: boolean;
  };
  learning: { memory: boolean; skills: boolean; review: boolean; correctionsOnly?: boolean; reviewModelId: string | null; nudgeInterval: number; memoryTokenBudget?: number; requireAudienceApproval?: boolean };
  compaction: { enabled: boolean; thresholdPercent: number };
  /**
   * S2: how a steer that arrives while the model is still streaming is delivered. Absent means the
   * defaults, so an older settings file keeps working without a migration.
   */
  steer?: SteerSettings;
  /** Composer defaults; absent means the released defaults (Enter steers while a turn runs). */
  composer?: ComposerSettings;
  /** Shell, recovery and post-edit check behaviour of the chat engine. */
  engine: EngineSettings;
  cron: { enabled: boolean };
  bot: BotSettings;
  /** Video suite; projectsRoot null means <data root parent>/projects/video. */
  media?: { projectsRoot: string | null };
  /** Assistant mode; missing fields use assistantSettings() defaults. */
  assistant?: AssistantSettings;
  /** Missing entries inherit this host's defaults. Safety guards are never flags. */
  features?: FeatureFlags;
};

/** Independently switchable features. New names are not automatically approved for desktop. */
export const FEATURE_FLAG_NAMES = [
  'promptCacheLayers', 'conversationStatus', 'expertCards', 'turnReview', 'deliverySummary', 'queueBar', 'taskMonitor', 'clarifyButtons', 'planGate',
] as const;
export type FeatureFlagName = typeof FEATURE_FLAG_NAMES[number];
export type FeatureFlags = Record<FeatureFlagName, boolean>;

const desktopDefaults: ReadonlySet<FeatureFlagName> = new Set([
  'promptCacheLayers', 'conversationStatus', 'expertCards', 'turnReview', 'deliverySummary',
  'queueBar', 'taskMonitor', 'clarifyButtons', 'planGate',
]);

/** Keep experimental flags disabled even when more names are added later. */
export function defaultFeatureFlags(): FeatureFlags {
  const desktop = process.env.HARNESS_DESKTOP === '1';
  return Object.fromEntries(FEATURE_FLAG_NAMES.map(name => [name, desktop && desktopDefaults.has(name)])) as FeatureFlags;
}

export type AssistantSettings = {
  /** Default for local Bot conversations only. Never changes Coding or IM routing. */
  mainModelId?: string | null;
  /** What the assistant's read-only coding tools may return: nothing, summaries, or full read-only text. */
  codingAccess: "off" | "summary" | "full";
  /** Project folders (and everything below them) the assistant never sees. */
  excludedProjects: string[];
  /** Daily digest of coding work, posted in-app and optionally broadcast through the bot. */
  digest: { enabled: boolean; time: string; timeZone: string; deliverToBot: boolean };
};

/** Per-conversation session shape used instead of the coding defaults (assistant conversations). */
export type SessionProfile = {
  /** Changes when the tool set changes, so a live session is rebuilt. */
  key: string;
  /** Built-in and custom tool names the session may expose; every other tool is left out. */
  tools: readonly string[];
  /** Extensions whose tools and prompt sections apply. */
  extensions: readonly string[];
  /** Replaces the coding system prompt. */
  systemPrompt(input: { soul: string; sections: string[]; toolNames: string[] }): string;
};

/**
 * S2: how a steer that arrives while the model is still streaming is delivered.
 *
 * `preempt: 'auto'` cancels the uncommitted generation and re-requests immediately; `'boundary'` keeps the
 * conservative behaviour of letting the current generation finish. `preemptTimeoutMs` bounds the
 * cancellation (I5); exceeding it degrades to boundary delivery and emits `steer_fallback`.
 */
export type SteerSettings = {
  preempt: 'auto' | 'boundary';
  /** Consecutive steers inside this window are merged into one preemption. */
  preemptDebounceMs: number;
  /** Upper bound on the cancellation itself; not a bound on the whole turn. */
  preemptTimeoutMs?: number;
  /**
   * What a steer does to an approval that is still waiting for a click. `cancel` (default, the released
   * behaviour) voids it before the steer is handed over, so the action cannot be approved between the steer
   * and its delivery; `keep` leaves it clickable.
   */
  pendingApproval?: 'cancel' | 'keep';
};

/** Composer defaults; per-send choices always override these. */
export type ComposerSettings = {
  /** Default delivery mode of the composer while a turn runs: steer into it, or queue until it ends. */
  whileRunning?: 'steer' | 'queue';
};

export type EngineSettings = {
  /** Default timeout for one shell command when the model gives none; only that command fails when it hits. */
  shellTimeoutSec: number;
  /** Let edit/write modify files that are not UTF-8 (GBK, UTF-16). Off: such edits are refused with an explanation. */
  allowNonUtf8Edits: boolean;
  /** Run tsc/pyright/go vet/cargo check after a turn's edits and feed new errors back once. */
  postEditTypeCheck: boolean;
  /** Model used for the rest of a turn after `fallbackAfter` failed requests (rate limit, overload, network) or one quota error. */
  fallbackModelId: string | null;
  fallbackAfter: number;
  turnBudgetTokens?: number;
};

export type BotSettings = {
  enabled: boolean;
  name: string;
  /** Persona text appended to the bot's system prompt. */
  persona: string;
  modelId: string | null;
  project: string;
  channels: Array<
    | { kind: "feishu"; enabled: boolean; appId: string; appSecret: string; allowUsers: string[]; broadcastGroups?: boolean; id?: string }
    | { kind: "telegram"; enabled: boolean; token: string; proxy: string; allowUsers: string[]; broadcastGroups?: boolean; id?: string }
  >;
  /** Bot-originated turns may only read and draft unless explicitly raised. */
  access: "read" | "edit";
};

export type CronSchedule =
  | { type: "once"; at: string }
  | { type: "interval"; everyMinutes: number }
  | { type: "daily"; time: string }
  | { type: "weekly"; time: string; weekdays: number[] }
  | { type: "cron"; expression: string };

export type CronJob = {
  assistantWatch?: true;
  webWatch?: import('./web-watch.ts').WebWatch;
  releaseSourceId?: import('./assistant-release-watch.ts').ReleaseSourceId;
  maus?: { roleId: string; routineId: string; runOn: 'maus'; durationMinutes: number; anchorAt?: number };
  id: string; name: string; prompt: string; schedule: CronSchedule; timeZone: string;
  enabled: boolean; project: string; modelId: string | null;
  access: "read" | "edit"; overlap: "skip" | "queue"; timeoutMinutes: number;
  /** "conversation" keeps results in one thread; "bot" also sends them through the bot. */
  deliver: "conversation" | "bot";
  conversationId: string | null;
  nextRunAt: string | null; lastRunAt: string | null; lastStatus: string | null;
  createdAt: string; updatedAt: string;
};

/** `coding`: only conversations the user started in coding mode (origin "user", or none for rows from older builds). */
export type SearchScope = { excludeConversationId: string; origin?: string; coding?: boolean };
export type SearchHit = { conversationId: string; turnId: string; title: string; snippet: string; at: string };

/** Server-sent event payloads. Every event carries a monotonically increasing seq assigned by the bus. */
interface CompactionEventDetails {
  compactionId?: string;
  beforeTokens: number | null;
  reason?: CompactionRecord['reason'];
  status?: CompactionRecord['status'];
  turnId?: string | null;
}
export type TurnLaunch = { triggerKind: 'manual' | 'bot'; runId?: never } | { triggerKind: 'cron'; runId: string };
export type AutomationTurnLaunch = { triggerKind: 'automation'; runId: string; ruleVersion: number };

/** How many queued steers are handed to the session at one boundary: all of them, or only the oldest. */
export type SteerCoalesce = 'all' | 'one';
/** The plan's own spelling of the delivery mode: steer mid-run, or queue until the agent would stop. */
export type SteerModeAlias = 'steer' | 'queue';
/** Where the turn was when a steer arrived; carried on the queue entry so a receipt can explain the delay. */
export type SteerWhile = 'idle' | 'model_stream' | 'tool_gap' | 'approval' | 'compaction' | 'retry_backoff' | 'turn_end';
export type SteerStatus = 'queued' | 'delivered' | 'acknowledged' | 'requeued' | 'withdrawn' | 'blocked';
/** One durable entry of a conversation's steer queue. */
export type SteerEntry = {
  /** Client message id; the idempotency key for a resend after a lost response. */
  id: string;
  conversationId: string;
  turnId: string;
  text: string;
  attachments: Attachment[];
  mode: 'steer' | 'followUp';
  status: SteerStatus;
  while: SteerWhile;
  submittedAt: string;
  deliveredAt?: string;
  acknowledgedAt?: string;
  withdrawnAt?: string;
  /** Text handed to the session, used to recognise the entry in the session's own queue listing. */
  expanded?: string;
  /** How many pending steers the session may inject at one boundary; absent means the session default. */
  coalesce?: SteerCoalesce;
  /** Why a withdrawal was refused or a hook refused the message. */
  reason?: string;
  /** Tokens the superseded generation had already spent when a steer preempted it. */
  wastedTokensEstimate?: number;
  /** Tool results kept across a preemption. */
  preservedToolResults?: number;
};
export type AutomationTextInput = {
  turnId: string;
  text: string;
  modelId: string;
  systemPrompt: string;
  signal?: AbortSignal;
  tier?: 'T1' | 'T2' | 'T3';
  validateRoute?: () => boolean;
  modelOrigin?: string;
  launch: AutomationTurnLaunch;
};
export type RuleDigest = `sha256:${string}`;

export interface KernelPayloads {
  plugin_job: Pick<import('../plugins/job-coordinator.ts').PublicJob,'id'|'plugin'|'state'|'phase'|'revision'|'completed'|'total'|'cost'|'spent'>;
  compaction_start: CompactionEventDetails & { afterTokens: null };
  compaction_end: CompactionEventDetails & { afterTokens: number | null; cacheBeforeStepId?: string | null; cacheBoundaryStepId?: string | null };
  context_window_changed: { rawWindow: number; effectiveWindow: number; threshold: number; modelId?: string; windowKnown?: boolean; enabled?: boolean };
  tool_registry_changed: { tools: string[]; source?: string; added?: string[]; removed?: string[]; entry?: string; turnId?: string | null };
  turn_launched: (TurnLaunch | AutomationTurnLaunch) & { turnId: string; ruleVersion?: number } & (
    | { triggerKind: 'manual'; runBuild?: string }
    | { triggerKind: 'bot' | 'cron' | 'automation'; runBuild?: never });
  injection: { source: string; tokens: number; entry?: string; bytes?: number; entries?: number; turnId?: string | null; ruleVersion?: RuleDigest };
  hook_fired: { hook: string; toolCallId?: string; toolName?: string; runId?: string; outcome: string; ms?: number; stdoutBytes?: number; exitCode?: number | null; turnId?: string | null };
  model_routed: { tier: string; actualModel: string; selectedModel?: string; reason: string; trigger: string; turnId?: string | null };
  expert_routed: { turnId: string; mode: string; complexity: string; expert: string; fingerprint: string; reason: string; rejected: string; calls: number; dispatched: boolean };
  disk_space: { level: 'warn' | 'error' | null; summary: string };
  /** Startup health check found warnings or errors; conversationId is ''. */
  insights_health: { checkedAt: string; level: 'warn' | 'error'; warnCount: number; errorCount: number; summary: string };
  supervisor_run: { rootRunId: string; parentRunId: string | null; runId: string; requestId: string; sessionId?: string; processId?: number; attemptId?: string; turnId: string; status: string; tier?: string; actualModel?: string; operation: string };
  /** S1: a steer entered Trutina's own queue. `duplicate` is a resend of an entry that already exists. */
  steer_submitted: { steerId: string; turnId: string; mode: "steer" | "followUp"; status: SteerStatus; while: SteerWhile; duplicate?: boolean; text: string };
  /** S1: the session accepted the entry into its own queue; it has not reached the transcript yet. */
  steer_delivered: { steerId: string; turnId: string; mode: "steer" | "followUp"; while: SteerWhile };
  /** S1: the session injected the entry into the transcript. From here it can no longer be withdrawn. */
  steer_acknowledged: { steerId: string; turnId: string; mode: "steer" | "followUp"; while: SteerWhile };
  /** S1: a queued entry was taken back before the model saw it. */
  steer_withdrawn: { steerId: string; turnId: string; reason?: string };
  /** S1: a process restart found entries the session never acknowledged; they are deliverable again. */
  steer_requeued: { steerId: string; turnId: string };
  /** S1: a UserPromptSubmit hook refused the message; it never reached the queue. */
  steer_blocked: { steerId: string; turnId: string; reason: string };
  /** S1: the queue was reordered; carries the new order of the entries that moved. */
  steer_reordered: { turnId: string; orderedIds: string[]; moved: number };
  /**
   * S2: a steer began cancelling the uncommitted generation. `wastedTokensEstimate` is what the superseded
   * generation had already spent; `preservedToolResults` counts completed tool results that are kept.
   */
  steer_preempt_started: { steerId: string; turnId: string; while: SteerWhile; wastedTokensEstimate: number; preservedToolResults: number; at: string };
  /** S2: the cancellation finished. `ok` is false when it could not be completed inside the bound. */
  steer_preempt_ended: { steerId: string; turnId: string; at: string; ok: boolean; wastedTokensEstimate: number; preservedToolResults: number };
  /** S2: preemption was not possible, so the steer was delivered at the next boundary instead (I5). */
  steer_fallback: { steerId: string; turnId: string; reason: string };
  /**
   * S2: an unclosed tool call from a cancelled generation was repaired before the next request (I2). The
   * repair is a synthetic "skipped" result, so the history stays legal without re-running anything.
   */
  steer_history_repaired: { turnId: string; toolCallIds: string[]; skipped: number };
  /**
   * S3: a tool ran past the slow threshold, so the workbench may offer to skip it. `skippable` is false for a
   * tool whose side effects must not be abandoned mid-flight, so the affordance is shown disabled rather than
   * offered and then refused.
   */
  tool_slow: { turnId: string; toolCallId: string; toolName: string; skippable: boolean; at: string };
  /** S3: the operator skipped a running tool. The tool still produced exactly one result, holding what it had. */
  tool_skipped: { turnId: string; toolCallId: string; toolName: string; at: string };
  /** S3: a steer arrived while an approval was still pending, so the approval was voided and the action never ran. */
  steer_approval_voided: { steerId: string; turnId: string; approvalIds: string[]; at: string };
  /** S3: a steer arrived during a retry backoff, so the wait was cancelled and the retry issued at once. */
  steer_retry_cancelled: { steerId: string; turnId: string; attempt: number; at: string };
}
type KernelEvent = { [K in keyof KernelPayloads]: { type: K; conversationId: string; payload: KernelPayloads[K] } }[keyof KernelPayloads];
export type ChatEvent = { seq?: number; parent_id?: string | null; agent_id?: string; mode?: string; visibility?: 'session' | 'private' } & (
  | KernelEvent
  | { type: "conversation"; conversation: Conversation; created?: true }
  | { type: "automation_changed" }
  | { type: "conversation_deleted"; conversationId: string }
  | { type: "turn"; turn: Turn }                              // full snapshot at start/end
  | { type: "block"; conversationId: string; turnId: string; block: TurnBlock } // upsert by block.id
  | { type: "delta"; conversationId: string; turnId: string; blockId: string; field: "text"; delta: string }
  | { type: "usage"; conversationId: string; turnId: string; usage: TurnUsage }
  | { type: "usage_step"; conversationId: string; turnId: string; step: StepUsage; summary: ConversationUsage }
  /** Streaming estimate for the step in flight (output tokens from characters), throttled. */
  | { type: "usage_live"; conversationId: string; turnId: string; outputTokens: number; tokensPerSecond: number | null; ttftMs: number | null }
  | { type: "models"; models: ModelInfo[] }
  | { type: "settings"; settings: ChatSettings }
  | { type: "cron"; job: CronJob }
  | { type: "bot"; status: BotStatus }
  | { type: "notification"; level: "info" | "success" | "warning" | "error"; title: string; body: string; conversationId?: string; source?: "chat-turn" }
  /** F2: a process start found run records left by the previous process and decided what to do with each; nothing was re-run. */
  | { type: "run_recovered"; runs: import('./run-checkpoint.ts').RecoveredRun[] }
);

export type BotStatus = { enabled: boolean; channels: Array<{ kind: string; state: "off" | "connecting" | "online" | "error"; detail: string }> };

export interface EventBus {
  takeCompactionLog?(runtime:string):Map<string,import('./journal.ts').JournalEvent[]>|undefined;
  emit(event: ChatEvent): void;
  subscribe(listener: (event: ChatEvent) => void): () => void;
}

/** Persistence used by every chat module (implemented in store.ts). */
export interface ChatStore {
  listConversations(): Conversation[];
  getConversation(id: string): Conversation | null;
  saveConversation(conversation: Conversation): void;
  deleteConversation(id: string): void;
  /** Latest visible terminal results eligible for a status badge, read without loading full turns. */
  latestVisibleTurnResults(conversationId?: string, assessments?:Map<string,DeliveryAssessment>, topics?:Map<string,{first:string;latest:string}>): ReadonlyMap<string, 'done' | 'error'>;
  listTurns(conversationId: string, includeHidden?: boolean): Turn[];
  getTurn(turnId: string): Turn | null;
  saveTurn(turn: Turn): void;
  /** FTS5 over user text, assistant text and conversation titles. */
  search(query: string, limit?: number, scope?: SearchScope): SearchHit[];
  /** Small key/value table for module state (cron, bot chat mapping, etc.). */
  getState<T>(key: string): T | null;
  setState(key: string, value: unknown): void;
  /** Direct handle for modules that own their own tables (cron). */
  readonly db: import("node:sqlite").DatabaseSync;
}

export interface ModelCatalog {
  /** Desktop Auto only. The manual picker deliberately retains the complete catalog. */
  autoPool?(): import('./magpie-auto.ts').AutoPool;
  holdAuto?(id:string):void;
  /** In-process connection identity, never a permission or a provider secret. */
  registeredGeneration?(runtime:object,id:string): string|undefined;
  directKey?(id:string): import('./direct-route.ts').DirectKey|undefined;
  /** Host policy is read-only. Cached picker rows do not attest current service or spending terms. */
  readonly relayOrder?: readonly string[];
  relayTarget?(id: string): import('./relay-policy.ts').RelayTarget | undefined;
  list(): ModelInfo[];
  get(id: string): ModelInfo | null;
  refresh(): Promise<ModelInfo[]>;
  /** Wait for initial discovery only when the requested model is missing from the cache. */
  waitForInitialModel?(id?: string | null): Promise<void>;
  lastError?(): string | null;
  /** Pick the first available id from preferences, or the first tool-capable model. */
  pick(...preferred: Array<string | null | undefined>): ModelInfo;
  /** Register the provider for this model in a pi ModelRuntime and return the pi Model object. */
  register(runtime: unknown, id: string): Promise<unknown>;
  listProviders(): CustomProvider[];
  saveProvider(provider: CustomProvider): Promise<void>;
  deleteProvider(id: string): Promise<void>;
  testProvider(id: string): Promise<{ ok: boolean; detail: string; models: string[] }>;
  start(): void;
  stop(): void | Promise<void>;
}

/** Everything an extension may use while one conversation's session is built. */
export type ConversationContext = {
  memoryHost?: () => import('./memory-policy.ts').MemoryIdentity | null;
  conversation: Conversation;
  runtime: string;
  settings: ChatSettings;
  store: ChatStore;
  bus: EventBus;
  models: ModelCatalog;
  /** Current turn id while a turn runs. */
  turnId: () => string | null;
  /** Current live blocks, including tool receipts awaiting the next scheduled disk flush. */
  currentBlocks?: () => readonly TurnBlock[];
  hostCheck?:(task:string,role:string)=>import('./independent-check.ts').CheckPlan|undefined;
  benchmarkReceipt?: () => import('./benchmark-iteration.ts').BenchmarkReceipt | undefined;
  /** Model actually bound to the current turn, including an explicit runtime switch. */
  activeModelId?: () => string | null;
  /** Host-only admission. A successful hint is rechecked at execution. */
  jointEligible?: (model:ModelInfo) => boolean;
  /** None of the protected main reservation is available to an expert. */
  jointBudget?: () => number|null;
  /** Access of the current turn; "read" for cron/bot read-only turns. Tools must refuse persistent writes when "read". */
  access: () => "read" | "edit";
  /** Upsert a block into the running turn (used by subagent cards, todo, notices). */
  upsertBlock: (block: TurnBlock) => void;
  updateChildBlock?: (turnId: string, block: Extract<TurnBlock, { kind: 'subagent' }>) => void;
  /** Run an isolated child session (subagents, background review). */
  spawnChild: (options: ChildSessionOptions) => Promise<ChildResult>;
};

export type ChildSessionOptions = {
  agentId?: string;
  /** Supervisor dispatch pins a catalog model and limits subsequent provider requests. */
  execution?: {
    modelId: string;
    tokenLimit: number;
    tier: string;
    reason: string;
    ownerTurnId?: string;
    jointThinking?: ThinkingLevel;
    agentThinking?: ThinkingLevel;
    /** Desktop Auto only. Explicit grants and supervisor reservations keep their own bounds. */
    nativeOutput?: boolean;
    mountMethods?:(blocks:readonly TurnBlock[])=>string|undefined;
    /** Already approved graph tier. Does not grant permission to change model. */
    graphThinking?: ThinkingLevel;
    deadline?: number;
    writerProcess?: (identity: { pid: number; sessionId: string }) => void;
    bindInbox?: (send: (text: string) => Promise<void>) => () => void;
    /** One host-bound reference, independent of the writer's repair round. */
    readAbility?: (name: string) => string | null;
    checkStop?: (result: { text: string; blocks: readonly TurnBlock[]; round: 0 | 1 }) => string | null;
  };
  usageStage?: 'child' | 'review';
  systemPrompt: string;
  prompt: string;
  modelId: string | null;
  /** Built-in pi tool names, e.g. ["read","grep","find","ls"]. */
  tools: string[];
  customTools?: ToolDefinition[];
  /** Child cannot exceed this; engine clamps to the parent's mode. */
  permission: PermissionMode;
  cwd: string;
  signal?: AbortSignal;
  /** Receives the child's blocks as they change, for live cards. */
  onBlock?: (block: TurnBlock) => void;
  /** Host-owned authorization for routing one isolated write to the active parent. */
  routeIsolatedApproval?: (tool: string) => boolean;
  requireApproval?: (tool: string) => string | undefined;
  /** Checked for every edit/write path; a returned reason denies the write (writer file ownership). */
  writeGuard?: (path: string) => string | null;
  /** Checked for every tool call after the permission policy; a returned reason denies the call (video suite gates). */
  toolGuard?: (toolName: string, args: Record<string, unknown>) => string | null;
};

export type ChildResult = {
  budgetPaused?: boolean;
  /** Host tool-loop guard paused execution after repeated results without new evidence. */
  noProgress?: true;
  startupTokens?: number;
  responseModel?: string;
  text: string; status: "completed" | "failed" | "killed"; usage: TurnUsage | null; modelId: string; blocks: TurnBlock[];
  /** Files a writer child changed through shell commands outside its owned paths. */
  violations?: string[];
};

export type TurnSummary = { turn: Turn; assistantText: string; toolCount: number; userTurnIndex: number };

export interface ChatExtension {
  skillLibrary?: {externalRoots?: string[]};
  name: string;
  /** System prompt sections appended in registration order at session start. */
  promptSections?(ctx: ConversationContext): string[] | Promise<string[]>;
  /** Custom pi tools for this conversation. */
  tools?(ctx: ConversationContext): ToolDefinition[];
  /** Runs after each finished turn; must not throw into the engine. */
  afterTurn?(ctx: ConversationContext, summary: TurnSummary): Promise<void>;
  /**
   * Called when the model has stopped in a successful edit turn. Round 0 may return one follow-up
   * instruction, which the engine sends once in the same turn; round 1 runs after that follow-up and its
   * return value is ignored.
   */
  beforeTurnEnd?(ctx: ConversationContext, turn: Turn, round: 0 | 1): string | null | undefined;
  /** Checked for every tool call of the main session after the permission policy; a returned reason denies the call. */
  toolGuard?(ctx: ConversationContext, toolName: string, args: Record<string, unknown>): string | null | undefined;
  /**
   * A non-null profile replaces the conversation's tool set, prompt sections and system prompt, and turns off the
   * coding-only turn machinery (requirement capture, skill routing, end-of-turn checks). The first extension returning one wins.
   */
  sessionProfile?(ctx: ConversationContext): SessionProfile | null;
  /** Return the automatic expert dispatch decision and any result passed back to the parent turn. */
  autoDispatch?(ctx: ConversationContext, input: ExpertAutoDispatchInput): Promise<{
    context: string; dispatched: boolean; reason: string; mode: string; complexity: string;
    expert: string; fingerprint: string; rejected: Array<{ name: string; reason: string }>; calls: number;
  } | null>;
}

export type ExpertAutoDispatchInput = {
  /** Only passed by the host after resolving the interactive Auto session. */
  strategy?: import('./auto-route.ts').Strategy;
  defaultLimit?: boolean;
  allowScout?: (path:string)=>boolean;
  interview?: import('./semantic-duty.ts').Interview;
  text: string;
  files?: string[];
  signal?: AbortSignal;
  /** Host policy for this child, independent of the caller and the session allocation. */
  execution?: Pick<NonNullable<ChildSessionOptions["execution"]>, "tokenLimit"> & { ownerTurnId: string };
};

export interface ChatEngine {
  backgroundJobs?(id:string):{id:string;command:string;status:string;startedAt:string;endedAt?:string;exitCode:number|null}[];
  memorySource?(id: string, ref: string): { seq: number; type: string; ts: string } | null;
  sessionMemory?(id: string, enabled?: boolean): SessionMemory;
  sessionInjections?(id: string, turnId?: string, patch?: { key: string; enabled: boolean }): InjectionView | null;
  isBusy?(id: string): boolean;
  setDesktopUpdatePending?(pending: boolean): boolean;
  projectHistory?(id: string, before: number): ReturnType<typeof import('./project-history.ts').projectHistory>;
  handoff?(id:string):ReturnType<typeof import('./conversation-transfer.ts').handoff>;
  continueInNew?(id:string,stamp:string,brief:string,modelId:string|null):Conversation;
  exportTranscript?(id: string): unknown;
  importTranscript?(bundle: unknown, project: string): Conversation;
  ledger?(id: string, method: string, input: Record<string, unknown>): import('./requirements-ledger.ts').Requirement[];
  previewRewind?(id: string, turnId: string): ReturnType<ReturnType<typeof import('./rewind.ts').createRewind>['preview']>;
  messageAction?(id: string, input: Record<string, unknown>): Promise<unknown>;
  listConversations(): Conversation[];
  createConversation(input: { project: string; title?: string; modelId?: string | null; autoRoute?: import('./auto-route.ts').Strategy; permission?: PermissionMode; origin?: string }, afterCommit?: (notify: () => void) => void): Conversation;
  updateConversation(id: string, patch: Partial<Pick<Conversation, "title" | "pinned" | "archived" | "modelId" | "autoRoute" | "permission" | "thinking" | "unread" | "project" | "memoryEnabled">> & {expectedRevision?: number}): Conversation;
  deleteConversation(id: string): Promise<void>;
  getConversation(id: string): { conversation: Conversation; turns: Turn[]; handoffContext?:string };
  /**
   * Starts a turn and resolves once accepted. While running, delivery chooses steer or follow-up.
   *
   * `mode` and `clientMsgId` are the plan's own spellings of `delivery` and `requestId`; `coalesce` decides
   * whether pending steers reach the model together at one boundary or one at a time.
   */
  send(id: string, input: {
    text: string; excludedSkills?: string[]; attachments?: Attachment[];
    delivery?: "steer" | "followUp"; requestId?: string;
    mode?: SteerModeAlias; clientMsgId?: string; coalesce?: SteerCoalesce;
    planAction?: TurnPlanAction;
    /** Narrow an idle manual Coding turn without modifying the conversation defaults. */
    scope?: Turn['scope'];
    /** A model-use selection for this idle Coding send only. */
    knowledgeLibraryIds?: readonly string[];
    /** Address an answer to one still-open question in this conversation. */
    questionId?: string;
  }): Promise<{ turnId: string; duplicate?: true }>;
  /** Every steer entry this conversation ever queued, oldest first, including withdrawn and delivered ones. */
  usageBudget?(turnId:string):{actual:number;active:number;uncertain:number;remaining:number}|undefined;
  steerQueue?(conversationId: string): SteerEntry[];
  /** Take back a steer the model has not seen yet. Refuses with a readable reason once it has been delivered. */
  withdrawSteer?(conversationId: string, steerId: string): Promise<boolean>;
  /** Change the text or the delivery mode of a steer the model has not seen yet. */
  editSteer?(conversationId: string, steerId: string, patch: { text?: string; mode?: "steer" | "followUp" }): Promise<SteerEntry>;
  /** Reorder the steers the model has not seen yet; returns how many entries actually moved. */
  reorderSteer?(conversationId: string, orderedIds: string[]): Promise<number>;
  /**
   * S3: skip a tool that is still running. The tool is terminated with its process tree and still returns
   * exactly one result, holding the output it had already produced. Returns false when the tool already
   * finished or cannot be abandoned.
   */
  skipTool?(conversationId: string, toolCallId: string): Promise<boolean>;
  pauseTurn?(conversationId: string, expectedTurnId: string): Promise<boolean>;
  resumeTurn?(conversationId: string, expectedTurnId: string): Promise<boolean>;
  /** Submit text to the addressed running edit turn. False when that target is no longer valid. */
  steerTurn?(conversationId: string, expectedTurnId: string, input: { text: string; requestId: string }): Promise<boolean>;
  /** Run a turn to completion (cron, bot); resolves with the final assistant text. */
  runToCompletion(id: string, input: { text: string; access?: "read" | "edit"; signal?: AbortSignal; launch?: TurnLaunch }): Promise<{ turn: Turn; text: string }>;
  /** Trusted automation host only. The persisted conversation must belong to launch.runId and have no turns. */
  runAutomationText(id: string, input: AutomationTextInput): Promise<{ turn: Turn; text: string }>;
  abort(id: string): Promise<void>;
  /** Resume the last errored or interrupted turn from the pi session state, without sending the user message again. */
  continue(id: string, turnId?: string, modelId?: string): Promise<{ turnId: string }>;
  revokeSessionGrants?(conversationId: string): void;
  projectGuidance?(conversationId: string, change?: import('./project-guidance.ts').GuidanceAction): import('./project-guidance.ts').Guidance;
  resolveApproval(approvalId: string, decision: "allow" | "allow_always" | "deny", token?: string): void;
  /** Revert files changed by this turn (and later turns, newest first). */
  undo(conversationId: string, turnId: string, revision?: string): Promise<{ restored: string[]; conflicts: string[] }>;
  /** Restore or reapply the checkpoint for one exact change block. */
  restoreFile?(conversationId: string, input: TurnFileRestoreInput): TurnFileRestoreResult;
  compact(id: string): Promise<void>;
  search(query: string): SearchHit[];
  /** Extension context for a conversation, bound to a finished turn when turnId is given (manual review). */
  extensionContext?(conversationId: string, turnId?: string): ConversationContext;
  runResearchAdvance?<T>(conversationId: string, work: (context: ConversationContext, signal: AbortSignal) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
