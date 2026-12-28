import type {Mark} from './adaptive-trace-store.ts';
import type {Failure as TraceFailure} from './adaptive-trajectory.ts';
import {domainOf as traceDomain} from './auto-route.ts';
import { bindPrimary, routeAtBoundary, liveIdentity, type AdaptiveHost } from './adaptive-host.ts';
import { handoffContext, transfer } from './adaptive-handoff.ts';
import { observedProgress } from './adaptive-work.ts';
import type { Admission } from './adaptive-capacity.ts';
import { highestRate } from './adaptive-cost.ts';
import {noteRejection,recoverChecks,type CheckHint,type ReviewNote} from './adaptive-recovery.ts';
import {independentCheck, type CheckPlan} from './independent-check.ts';
import {progressRoute} from './progress-route.ts';
import { reviewedInterview } from './route-review.ts';
import { begin as emptyGoals, advance, outline, sideQuestion, changes, settle, finish as completeGoals, type Living } from './living-goals.ts';
import { intentChange, latestInstruction, reviseIntent, type Intent } from './intent-revision.ts';
import { routeInput } from './input-router.ts';
import { observationReader } from './observation-reader.ts';
import { applyAttentionWindow } from './attention-window.ts';
import { ResearchWorkflowError } from './research-workflow.ts';
import { createToolHooks, type HookTarget } from './engine-tools.ts';
import { commandPlanTool, type CommandPoint } from './command-plan.ts';
import { turnVerification } from './verify-gate.ts';
import { directCatalog, directEcho, directPermit, directTransport, eligibleSource, wireIdentity } from './direct-route.ts';
import { createRetry, resumeText } from './engine-retry.ts';
import { planTurn, type TurnPolicy } from './turn-plane.ts';
import { chooseAuto, needsSecondPass, summarizeTitle, type AutoPlan } from './auto-route.ts';
import { requireChecked } from './magpie-auto.ts';
import { automaticRouteProfiles, boundAutomaticProfile, isProfileEnabled, subagentExtension } from './subagents.ts';
import { requestDispatch, type DispatchGrant, type DispatchIntent } from './request-dispatch.ts';
import {
  drainBatch, editSteer, findEntry, isMutable, markAcknowledged, markBlocked, markDelivered, parseSteerQueue,
  pendingEntries, piQueueMode, reconcile, reorderSteer, requeueUnacknowledged, resolveCoalesce, resolveMode,
  serializeSteerQueue, sessionHeld, steerQueueKey, submitSteer, withdrawSteer,
  type SteerCoalesce, type SteerMode, type SteerModeAlias, type SteerWhile,
} from './steer-queue.ts';
import { decidePreempt, repairHistory, validateHistory } from './steer-preempt.ts';
import { createTranslator, rec, resultText, type AssistantLike, type Sink, type Translator } from './engine-stream.ts';
import { formatSize, prefixPrompt, prepareInput, type ImageInput } from './engine-input.ts';
import { addUsage, assistantText, completeChildUsage, emptyUsage, finalUsage } from './engine-meter.ts';
import { todoTool } from './engine-todo.ts';
import { askUserTool, validateAnswer, writeLockReason } from './ask-user.ts';
import { LEARNING_SKIP, prepareLearningQuestion } from './learning-question.ts';
import { projectGuidance } from './project-guidance.ts';
import { expertContext } from './expert-capabilities.ts';
export { readHead, prepareInput } from './engine-input.ts';
import { publicConversation, THINKING_LEVELS } from './types.ts';
import { relayEffort, wireEvidence, describeWire, type endpointGate } from './host-boundary.ts';
import { describeModelReasoning, extendedEffort, nativeReasoningPayload, resolveThinkingLevel } from './model-reasoning.ts';
import { decideHandoff, HANDOFF_LAST_KEY, HANDOFF_STATE_KEY, type HandoffMark } from './handoff.ts';
import { limits } from './limits.ts';
import { withAutomationModelOrigin } from './proxy.ts';
import type { createKnowledgeIntegration, KnowledgeConversationContext, KnowledgeLibrarySelection } from './rag-integration.ts';
import { injectionSettings, memoryInjectionKey, promptInjectionControls, setInjectionEnabled } from './injection-settings.ts';
import { createMemoryRetrieval, type LocalMemoryAdapter } from './memory-retrieval.ts';
import { visibleMemoryInjection, memoryHost, memoryReadTools, pinnedMemory, preparePinnedMemory } from './memory-runtime.ts';
import { repositoryMemory } from './memory-repository.ts';
import {listSkills as routingLibrary} from './skills.ts';
import { runHooks, type HookRun } from './user-hooks.ts';
import { routeSkills, activatedSections, currentIndex, recordSkillDecision, reviewSelection, skillReviewWorthy } from './skill-router.ts';
/** Chat engine: one persistent pi session per conversation, streamed into turn blocks with permissions, checkpoints and undo. */
import { recoverChatSessions } from './engine-recovery.ts';
import { createRunCheckpoints, RESTART_NOTICE, recoverInterruptedRuns, type ActiveToolCall, type RunPhase } from './run-checkpoint.ts';
import type { ExecutionBackend } from '../execution/backend.ts';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { canonicalFile, redact } from '../security/policy.ts';
import { agentDeniedRoots, gitDirectoryArgs, findBash, isInsidePath, isPlatformAbsolute, isProtectedPath, isWindows, pathApi, pathKey, samePath, withProtectedFloor } from '../platform.ts';
import { systemDriveWriteRefusal } from '../security/write-roots.ts';
import { BACKGROUND_TOOL, createBackgroundShells } from './background.ts';
import { createCheckpoints, type TurnCheckpoint } from './checkpoints.ts';
import { createRewind } from './rewind.ts';
import { classifyModelError, errorKindLabel, type ModelErrorKind } from './errors.ts';
import { clampPermission, decide, physicalPath, readOnlyToolNames, repoConfigSafe, resolveToolPath } from './permissions.ts';
import { buildFrozenSystemPrompt, buildSystemPrompt, loadRuleFile, loadSoul, renderSystemEnvironment, rulesSignature, type ProjectRules } from './prompts.ts';
import { captureShadowFiles, createShadow, type ShadowSnapshot } from './shadow.ts';
import { powershellInfo, type ShellInfo } from './shell-env.ts';
import { childEnv } from './child-env.ts';
import { detectTypeCheck, runTypeCheck, typeCheckInstruction } from './typecheck.ts';
import { exportTranscript, importTranscript, handoff } from './conversation-transfer.ts';
import { sessionFiles } from './session-files.ts';
import { prepareVideos, videoPayload, videoScope } from './native-video.ts';
import { featureEnabled, runtimeFile } from './store.ts';
import { planMessageAction } from './message-actions.ts';
import { coverageComplete, coverageReport, manuscriptParts, requestsCoverage, measureSource, observeDelivery, type ManuscriptFile } from './paragraph-coverage.ts';
import { requirementLedger, openRequirements, visibleRequirements } from './requirements-ledger.ts';
import { manualRelayModel } from './relay-policy.ts';
import { completeChild, visibleReport } from './child-completion.ts';
import { textPoint, checkedPrefix, textSeam } from './text-checkpoint.ts';
import { deliverySpec, safeDeliveryHistory, trackDelivery, type ContinuationReservation, type DeliveryTracker } from './delivery-checkpoint.ts';
import { resolveMemorySource } from './memory-source.ts';
import { replaySession } from './journal.ts';
import { compactionState, enableHardOverflowRecovery } from './compaction-guard.ts';
import { trackCompaction } from './compaction.ts';
import { providerCacheUsage, requestCacheDomain, type ProviderCacheUsage } from './cache-usage.ts';
import { markRuntimeStreamFunction } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js';
import { numberedQuestions } from './numbered-questions.ts';
import { turnTiming } from './turn-timing.ts';
import { knownWindow, providerReasoningTokens, usageLedger, usageTracker, wirePrefixTracker } from './usage.ts';
import type { RegisterToolHooks } from './writer-tools.ts';
import { createWriterSession } from './writer-session.ts';
import { isTurnId } from './why.ts';
import type {
  ApprovalImpact, Attachment, AutomationTextInput, AutomationTurnLaunch, ChatEngine, ChatExtension, ChatSettings, ChatStore, ChildResult, ChildSessionOptions, Conversation, ConversationContext,
  ConversationDecision, EventBus, ModelCatalog, ModelInfo, PermissionMode, SessionProfile, ThinkingLevel, ToolDefinition, Turn, TurnBlock, TurnUsage, TurnLaunch, RuleDigest,
  SteerEntry, TurnChangeBlock, TurnFileRestoreInput, TurnFileRestoreResult, TurnPlanAction,
} from './types.ts';

import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type CreateAgentSessionOptions, type ExtensionFactory } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { InMemoryCredentialStore } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';

type PiModel = NonNullable<CreateAgentSessionOptions['model']>;
type PiThinking = NonNullable<CreateAgentSessionOptions['thinkingLevel']>;


import { projectHistory } from './project-history.ts';

export type ChatEngineOptions = {
  interactiveShellApproval?: boolean;
  desktopShell?: boolean;
  /** Desktop build confirmed for this host instance, never a turn or renderer option. */
  runBuild?: string;
  /** Trusted, per-turn upper bounds for isolated runs. Renderer input cannot supply these. */
  requestGrant?: DispatchGrant;
  admission?: Admission;
  health?: import('./request-dispatch.ts').DispatchHealth;
  adaptive?: AdaptiveHost;
  /** Host opt-in only. No mode enables automatic expert execution. */
  turnPolicy?: TurnPolicy;
  checkGrant?:ReturnType<typeof import('./host-boundary.ts').desktopGrant>['guard'];
  gate?: ReturnType<typeof endpointGate>;
  intentPolicy?: 'versioned';
  /** Observe a refused dispatch without exposing its contents or changing the grant. */
  readonly onRequestRefused?: () => void;
  /** Trusted host callback. Absence and reservation failures prohibit automatic delivery retries. */
  reserveContinuation?: (request: ContinuationReservation) => boolean;
  readSpecEvidence?: import('./spec-evidence.ts').ReadSpecEvidence;
  /** Supplied by the trusted embedding host, never decoded from tools or chat messages. */
  /** Independent checks owned by the embedding host. No tool or renderer input. */
  turnChecks?: (rows:readonly {id:string;text:string;sourceMessageId:string;revision?:number}[])=>CheckPlan|undefined;
  childChecks?: (task:string,role:string)=>import('./independent-check.ts').CheckPlan|undefined;
  memoryAdapter?: LocalMemoryAdapter;
  runtime: string;
  store: ChatStore;
  bus: EventBus;
  models: ModelCatalog;
  settings: () => ChatSettings;
  extensions?: ChatExtension[];
  selectKnowledgeLibraries?: ReturnType<typeof createKnowledgeIntegration>['selectLibraries'];
  /** Abort a turn after this much silence; default 180 s. */
  idleTimeoutMs?: number;
  /** Dispose an idle pi session after this long; default 10 minutes. */
  sessionIdleMs?: number;
  /** Deadline for a Pi summary request, including its retries. */
  compactionTimeoutMs?: number;
  /** Ignored: tool runs no longer void the turn; each shell command times out on its own (settings.engine.shellTimeoutSec). */
  toolTimeoutMs?: number;
  /** First wait before resuming a rate-limited or overloaded turn; doubles per attempt. Default 30 s. */
  retryBaseMs?: number;
  /** Total automatic waiting per turn; default 30 minutes. */
  retryMaxWaitMs?: number;
  /** Delay of pi's own quick retries (2 per request); default 2 s. */
  piRetryBaseMs?: number;
  /** Shadow snapshot cap on project files; default 20000. */
  shadowMaxFiles?: number;
  /** How long background_shell start waits for a ready line; default 5 s. */
  backgroundReadyMs?: number;
  /**
   * F3: where this engine's shell commands run. Absent means the local backend, which is what the shell tool
   * did before F3. The backend is an executor only: the permission verdict, the A3 merge gate and the A4
   * secret scan all sit in front of it, and it can never approve, allow or scan anything itself.
   */
  executionBackend?: (project?: string) => ExecutionBackend | undefined;
};

const defaultTitle = '新对话';
const run$ = promisify(execFile);

/**
 * Phase A / B1: why a turn ended. Only `error` is a failure.
 *
 * Before this existed, `Run` carried just `timedOut` / `userAborted` and `finish()` picked a status in the
 * order timedOut → userAborted → errorMessage → lastStopReason==='aborted' → done. A steer preemption sets
 * none of those flags (it calls `session.agent.abort()` to cancel only the stream), so a steer was
 * indistinguishable from a provider-side abort, and a ToolLoop pause (engine-tools.ts:138) wrote the same
 * `userAborted` as the operator pressing stop.
 *
 * This is the chat-engine vocabulary. pi's `PiAbortReason = 'idle' | 'caller' | 'safety-cap'`
 * (src/pi/session.ts:41) classifies the provider/session layer and is a different level, so the two are
 * mapped explicitly rather than sharing a type.
 */
export type AbortReason = 'steer' | 'user_interrupt' | 'paused' | 'timeout' | 'error' | 'completed';

/** The observable end-state of a run that `classifyAbortReason` reads. */
export type AbortEndState = {
  timedOut?: boolean;
  userAborted?: boolean;
  errorMessage?: string | null;
  lastStopReason?: string | null;
  /** A steer preemption is in flight for this run. */
  preempting?: { steerId: string; at: number } | null;
  /** The operator actually pressed stop, as opposed to a ToolLoop pause setting userAborted. */
  interruptRequested?: boolean;
  /** The engine paused the turn itself (ToolLoop), which is neither a user stop nor a model failure. */
  loopPaused?: boolean;
};

export type AbortClassification = {
  reason: AbortReason;
  /**
   * Whether this end may count towards retry limits, model fallback, `failureSignatures` or
   * `unresolvedToolFailures`. A steer and a user interrupt are the operator redirecting the turn, and a
   * timeout is the watchdog firing: none of them is the model producing a wrong answer.
   */
  countsAsFailure: boolean;
};

/**
 * Phase A / B1: classify how a run ended. Pure, so it can be asserted directly.
 *
 * Precedence, most specific cause first:
 *   1. `timeout` — the watchdog already fired, so a steer that raced it must not relabel it.
 *   2. `steer` — a preemption in flight is the real cause even when a ToolLoop pause already set
 *      `userAborted`.
 *   3. `user_interrupt` — only when the operator actually asked to stop.
 *   4. `paused` — the engine's own ToolLoop stopped the turn deliberately. This is NOT a failure and NOT
 *      a user interrupt: the loop exists to stop a repeated call before it is dispatched again, so the
 *      turn ends `aborted` and the next turn must not be told the model got something wrong.
 *   5. `error` — an explicit error message, or an `aborted` stop reason that nothing above explains.
 *      An unexplained abort stays visible as a failure rather than being absorbed into a benign reason.
 *   6. `completed`.
 */
export function classifyAbortReason(state: AbortEndState): AbortClassification {
  if (state.timedOut) return { reason: 'timeout', countsAsFailure: false };
  if (state.preempting) return { reason: 'steer', countsAsFailure: false };
  if (state.userAborted && state.interruptRequested) return { reason: 'user_interrupt', countsAsFailure: false };
  if (state.loopPaused) return { reason: 'paused', countsAsFailure: false };
  if (state.errorMessage) return { reason: 'error', countsAsFailure: true };
  if (state.userAborted || state.lastStopReason === 'aborted') return { reason: 'error', countsAsFailure: true };
  return { reason: 'completed', countsAsFailure: false };
}

/** Phase A / B2: what the run is legitimately waiting on, as far as the watchdog is concerned. */
export type WatchdogState = {
  pendingApprovals?: number;
  turnStatus?: string;
  activeTools?: number;
  /** A queued steer is being delivered (preempt + deliverSteer). */
  deliveringSteer?: boolean;
  /** The turn is waiting for the operator to answer a structured question (lands with C2). */
  awaitingAnswer?: boolean;
  retrying?: boolean;
};

/**
 * Phase A / B2: whether the idle watchdog must stay disarmed.
 *
 * `arm()` previously suspended for exactly three conditions — a pending approval, a turn that is not
 * running, and a running tool — plus a retry countdown via `activeTools` (engine-retry.ts:62, S3 T11).
 * A steer being delivered was not covered, so the watchdog could kill a healthy turn that was merely
 * being redirected. Waiting for the operator's answer is covered here too, so the wait is protected the
 * moment C2 introduces it.
 *
 * Everything that is not a real wait must return false: if this ever returned true unconditionally the
 * watchdog would never fire and a hung model would hang the session forever (asserted by B2-07).
 */
export function shouldSuspendWatchdog(state: WatchdogState): boolean {
  if ((state.pendingApprovals ?? 0) > 0) return true;
  if (state.turnStatus !== undefined && state.turnStatus !== 'running') return true;
  if ((state.activeTools ?? 0) > 0) return true;
  if (state.deliveringSteer) return true;
  if (state.awaitingAnswer) return true;
  if (state.retrying) return true;
  return false;
}

export type Run = {
  routeBinding?:ReturnType<typeof bindPrimary>;
  routePermissionRevision?:number;
  independentVerdict?:'pass'|'fail';
  routeFailure?:TraceFailure;
  routeSevere?:boolean;
  routeCheckPending?:boolean;
  recoveryCheck?:()=>CheckHint;
  routeMarks?:Mark[];
  routeOutage?:boolean;
  routeRetries?:number;
  routeCalls?:number;
  handoffKey?:string;
  intent?: Intent;
  pendingRevision?: number;
  cancelAfterTool?: boolean;
  invalidation?: number;
  projectedEpoch?: number;
  delivery?: DeliveryTracker;
  continuation?: { modelId: string; reserve: NonNullable<ChatEngineOptions['reserveContinuation']> };
  dispatchIntent?: DispatchIntent;
  manualProject?: boolean;
  automatic?: AutoPlan;
  autoEffort?: ThinkingLevel;
  progressKey?: string;
  progressBase?: ThinkingLevel;
  operatorGate?: {promise: Promise<void>; resolve: () => void};
  benchmarkReceipt?: import('./benchmark-iteration.ts').BenchmarkReceipt;
  knowledgeSelection?: KnowledgeLibrarySelection;
  injectionOptOuts: ReadonlySet<string>;
  skillContext?: ReturnType<typeof activatedSections>;
  submissionContext?: string;
  expertPolicy?: ReturnType<typeof expertContext>;
  stopBlocks?: number;
  completionBlockReason?: string;
  inEndCheckFollowUp?: boolean;
  segment?: { stop?: string; reply?: string; refused?: boolean; dispatched?: boolean };
  consecutiveToolErrors?: number;
  completedBeforeResume?: Set<string>;
  textOnlyQuestions?: boolean;
  unresolvedToolFailures?: Map<string, { name: string; denied: boolean }>;
  /** F2: tool calls in flight, mirrored into the run record so a restart knows what was running. */
  runCalls?: Map<string, ActiveToolCall>;
  /** F2: set once the run record could not be written, so the failure is reported once per run and never retried in a loop. */
  runRecordFailed?: boolean;
  conversationId: string;
  /** Project the turn's pi session runs in; shell snapshots cover it. */
  project: string;
  turn: Turn;
  access: 'read' | 'edit';
  index: Map<string, number>;
  sink: Sink;
  checkpoint: TurnCheckpoint;
  controller: AbortController;
  pendingApprovals: number;
  watchdog: ReturnType<typeof setTimeout> | null;
  activeTools: number;
  /** Shadow snapshot taken before the turn's first writing shell command; null when none ran or it was skipped. */
  shadow: Promise<ShadowSnapshot | null> | null;
  persistTimer: ReturnType<typeof setTimeout> | null;
  lastPersist: number;
  timedOut: boolean;
  userAborted: boolean;
  /** Phase A / B1: the operator actually pressed stop, so a ToolLoop pause is not reported as one. */
  interruptRequested: boolean;
  /** Phase A / B1: the engine's own ToolLoop stopped the turn; not a failure and not a user interrupt. */
  loopPaused: boolean;
  /** Phase A / B1: why this run ended, once it has. */
  abortReason?: AbortReason | null;
  /** Phase A / B2: a queued steer is being delivered, so the watchdog must not treat it as silence. */
  deliveringSteer?: boolean;
  /** C2: waiting for the operator to answer a structured question (ask_user). Writers are locked while true. */
  awaitingAnswer?: boolean;
  /** True while the engine is waiting out a rate limit or overload before resuming; not model silence. */
  retrying?: boolean;
  /**
   * S2: the generation currently being cancelled by a steer, so a burst of steers merges into one
   * preemption instead of cancelling and re-requesting once per message.
   */
  preempting?: { steerId: string; at: number } | null;
  /** S2: the debounce timer that merges consecutive steers into a single preemption. */
  preemptTimer?: ReturnType<typeof setTimeout> | null;
  /** S2: tool-call ids whose results already exist, so the history repair never declares them skipped. */
  committedToolCalls?: Set<string>;
  /** S2: set when a preemption could not be completed and the steer fell back to boundary delivery. */
  preemptFallback?: string | null;
  /**
   * S3: tool calls still running, each with the function that abandons it. Registered by the shell wrapper
   * for the exact call id, so a skip can only ever reach the command the operator was shown.
   */
  skippableTools?: Map<string, { toolName: string; skip: () => void; ready?: () => void }>;
  /** S3: tool calls already announced as slow, so the affordance is offered once per call, not every tick. */
  slowAnnounced?: Set<string>;
  skippedShells?: Set<string>;
  /** S3: approvals voided by a steer, so a late operator click is refused with a reason instead of running. */
  voidedApprovals?: Set<string>;
  /** S3: wakes a retry backoff early when a steer arrives; independent of the turn's own abort signal. */
  steerWake?: AbortController | null;
  /** S3: set when a steer cancelled a retry backoff, so the countdown reports it exactly once. */
  retryCancelledBy?: string | null;
  errorMessage: string | null;
  lastStopReason: string | null;
  assistantText: string;
  deferredRequirements?: string[];
  usage: TurnUsage;
  live: Live | null;
  ready: Promise<Live | null>;
  markReady: (live: Live | null) => void;
  done: Promise<void>;
  markDone: () => void;
};

export type Live = {
  conversationId: string;
  key: string;
  session: AgentSession;
  model: ModelInfo;
  modelRuntime: ModelRuntime;
  rules: ProjectRules | null;
  ctx: ConversationContext;
  customToolNames: string[];
  translator: Translator;
  /**
   * F3: the backend this session's shell tools were built with, and its id. A session keeps the backend it
   * was built with for its whole life, so the run record names the backend that owns the calls and never
   * one the option happens to name later.
   */
  backend?: ExecutionBackend;
  backendId: string;
  releaseTimer: ReturnType<typeof setTimeout> | null;
  dispose: () => void;
};

type Pending = { planItems: Set<string>; conversationId: string; run: Run; blockId: string; resolve: (decision: 'allow' | 'allow_always' | 'deny', shown?: 'interrupted' | 'expired' | 'permission') => void };

/** C2: an open `ask_user`. Resolved with the operator's answer, or null when the turn is aborted. */
type PendingAnswer = { conversationId: string; run: Run; blockId: string; questionId: string; choices?: string[]; resolve: (answer: string | null) => void };

/** Create the engine and recover turns left running by a previous process. */
export function createChatEngine(options: ChatEngineOptions): ChatEngine {
  const { runtime, store, bus } = options;
  const direct=options.requestGrant?.terms.flatMap(t=>t.direct?[t.direct]:[])??[];
  if(direct.length&&(!options.health||options.adaptive?.mode!=='primary'||options.turnPolicy?.mode!=='primary-only'))
    throw Error('自动直连需要受控主线、健康绑定和独立授权');
  const models=direct.length?directCatalog(options.models,direct,options.requestGrant!.scope):options.models;
  const runBuild = typeof options.runBuild === 'string' && /^[a-f0-9]{64}$/.test(options.runBuild) ? options.runBuild : undefined;
  const textSegmentLimit = options.requestGrant?.textSegments ?? 1;
  if(options.adaptive?.mode==='primary'&&(options.intentPolicy!=='versioned'||!options.requestGrant||options.turnPolicy?.mode!=='primary-only'||
    options.requestGrant.meterOnly||(options.checkGrant&&!direct.length)))throw Error('新主路由需要独立的限额与主线授权');
  if(options.admission&&!options.requestGrant)throw Error('组织队列需要宿主账本授权');
  if(options.health&&(!options.requestGrant||options.requestGrant.meterOnly||options.adaptive?.mode==='shadow'))
    throw Error('健康调度需要独立的限额授权，影子模式仅允许旁路观测');
  const charges = options.requestGrant && requestDispatch(store.db,options.requestGrant,options.onRequestRefused,options.admission,options.health,models);
  // The transcript is ordered by insertion, even when imported turns have older timestamps.
  const latestVisibleTurn = store.db.prepare(`
    SELECT id, json_extract(json, '$.planReview.kind') AS plan_kind FROM turns
    WHERE conversation_id = ? AND CASE WHEN json_valid(json) THEN
      json_type(json) = 'object' AND COALESCE(json_extract(json, '$.hidden'), 0) = 0
    ELSE 0 END ORDER BY rowid DESC LIMIT 1`);
  // Hidden successors still invalidate a draft. A revision checks the interval before its own insertion.
  const supersedingPlan = store.db.prepare(`
    SELECT 1 FROM turns AS candidate
    JOIN turns AS draft ON draft.id = ?
    LEFT JOIN turns AS revision ON revision.id = ?
    WHERE candidate.conversation_id = ? AND CASE WHEN json_valid(candidate.json) THEN
      (candidate.rowid > draft.rowid AND (revision.rowid IS NULL OR candidate.rowid < revision.rowid)
        AND json_extract(candidate.json, '$.planReview.kind') = 'draft')
      OR (json_extract(candidate.json, '$.planReview.kind') = 'execution'
        AND json_extract(candidate.json, '$.planReview.draftTurnId') = draft.id)
    ELSE 0 END LIMIT 1`);
  // Turn IDs are global SQLite keys. A different conversation cannot reuse a scoped turn's ID.
  const conflictingScope = store.db.prepare(`
    SELECT 1 FROM turns WHERE id = ? AND conversation_id <> ?
      AND (? OR CASE WHEN json_valid(json) THEN json_extract(json, '$.scope') IS NOT NULL ELSE 0 END)`);
  // A retry can address either an initial turn or a queued/steered message in a historical turn.
  const storedDispatchByRequest = store.db.prepare(`
    SELECT id, json_extract(json, '$.scope') AS scope FROM turns WHERE conversation_id = ? AND CASE WHEN json_valid(json) THEN
      id = ? OR EXISTS (
        SELECT 1 FROM json_each(turns.json, '$.messages') AS entry
        WHERE CASE WHEN entry.type = 'object' THEN json_extract(entry.value, '$.id') = ? ELSE 0 END
      ) OR EXISTS (SELECT 1 FROM json_each(turns.json, '$.resumeRequests') WHERE value = ?)
    ELSE 0 END ORDER BY rowid LIMIT 1`);
  let diskProbe: { at: number; free: number } | undefined;
  let diskWarning: 'warn' | 'error' | null = null;
  function checkInputDiskSpace() {
    const at = Date.now();
    if (!diskProbe || at - diskProbe.at >= 5000 || diskProbe.free < 8 * 1024 ** 2) {
      try {
        const space = statfsSync(runtime);
        diskProbe = { at, free: space.bavail * space.bsize };
      } catch (error) {
        // Some filesystems do not report available space. Leave the write to its normal error handling.
        if (diskProbe) console.warn('无法复查会话数据盘容量', error instanceof Error ? error.name : 'unknown error');
        diskProbe = undefined;
        return;
      }
    }
    const free = diskProbe.free;
    const level = free < 300 * 1024 ** 2 ? 'error' : free < 2 * 1024 ** 3 ? 'warn' : null;
    const summary = level ? `会话数据盘仅剩 ${Math.floor(free / 1024 ** 2)} MB` : '';
    if (diskWarning !== level) {
      diskWarning = level;
      bus.emit({ type: 'disk_space', conversationId: '', visibility: 'session', payload: { level, summary } });
    }
    if (free < 8 * 1024 ** 2) throw new Error(`${summary}，请释放空间后重试。`);
  }
  const retrieval = createMemoryRetrieval(options.memoryAdapter);
  const extensions = options.extensions ?? [];
  // A profiled Bot does not expose the Agent tool. It still uses the same host
  // dispatcher with an empty tool set, never a second persona in its main prompt.
  const subagentHost=extensions.find(e=>e.name==='subagents')??subagentExtension();
  const skillLibrary = extensions.find(e => e.name === 'skills')?.skillLibrary;
  const idleMs = options.idleTimeoutMs ?? 180_000;
  const sessionIdleMs = options.sessionIdleMs ?? 600_000;
  const retryBaseMs = options.retryBaseMs ?? 30_000;
  const retryMaxWaitMs = options.retryMaxWaitMs ?? 30 * 60_000;
  const checkpoints = createCheckpoints(runtime);
  const shadow = createShadow({ runtime, maxFiles: options.shadowMaxFiles, exclude: [runtime, ...agentDeniedRoots(runtime).read] });
  const background = createBackgroundShells({ runtime, readyWaitMs: options.backgroundReadyMs });
  const shellReady: Promise<ShellInfo | null> = powershellInfo().catch(() => null);
  let shellInfo: ShellInfo | null = null;
  void shellReady.then((info) => { shellInfo = info; });
  const runs = new Map<string, Run>();
  /** S3 (T10): conversations whose manual compaction is in flight, so a send can be queued instead of racing it. */
  const compacting = new Set<string>();
  let desktopUpdatePending = false;
  const requireAvailable = () => {
    if (desktopUpdatePending) throw new Error('应用正在更新，请重新打开后继续');
  };
  const lives = new Map<string, Live>();
  const toolsByConversation = new Map<string, string[]>();
  const stopMcpSnapshot = bus.subscribe(event => {
    if (event.type !== 'tool_registry_changed' || !event.payload.entry) return;
    const key = `chat:mcp-snapshot:${event.conversationId}`;
    const servers = new Map(store.getState<[string,string[]][]>(key) ?? []);
    servers.set(event.payload.entry, event.payload.tools.slice());
    store.setState(key,[...servers]);
  });
  const windowsByConversation = new Map<string, string>();
  function location(conversationId: string) {
    return { conversationId, turnId: runs.get(conversationId)?.turn.id ?? null };
  }
  function routed(conversationId: string, turnId: string | null, model: ModelInfo, trigger: string, agentId?: string) {
    const selected = (trigger==='turn'||trigger==='resume'||trigger==='fallback') ? store.getConversation(conversationId)?.modelId : null;
    const payload = {tier:'legacy', actualModel:model.id, ...(selected?{selectedModel:selected}:{}), reason:model.source, trigger, turnId};
    bus.emit({type:'model_routed', conversationId, agent_id:agentId, payload});
  }
  function registry(conversationId: string, session: AgentSession) {
    const current = session.getActiveToolNames();
    const previous = toolsByConversation.get(conversationId) ?? [];
    const added = current.filter(name => !previous.includes(name));
    const removed = previous.filter(name => !current.includes(name));
    toolsByConversation.set(conversationId, current.slice());
    if (added.length + removed.length) {
      const payload = {source:'session', tools:current.slice(), added, removed};
      bus.emit({type:'tool_registry_changed', ...location(conversationId), payload});
    }
  }
  function windowChanged(conversationId: string, info: ModelInfo, model: PiModel, manager: SettingsManager) {
    const policy = manager.getCompactionSettings(model);
    const rawWindow = info.contextWindow;
    const effectiveContextWindow = model.contextWindow;
    const thresholdTokens = effectiveContextWindow - policy.reserveTokens;
    const values = {modelId:info.id, rawWindow, windowKnown:knownWindow(info) !== null, effectiveWindow:effectiveContextWindow, threshold:thresholdTokens, enabled:policy.enabled};
    const signature = JSON.stringify(values);
    if (windowsByConversation.get(conversationId) !== signature) {
      windowsByConversation.set(conversationId, signature);
      bus.emit({type:'context_window_changed', ...location(conversationId), payload:values});
    }
    return values;
  }
  function injection(conversationId: string, source: string, entry: string, content: string | undefined, target?: HookTarget, ownerTurnId?: string | null, ruleVersion?: RuleDigest) {
    if (!content) return;
    const bytes = Buffer.byteLength(content);
    const turnId = ownerTurnId !== undefined ? ownerTurnId : target ? (target.child ? target.ownerId ?? null : target.run()?.turn.id ?? null) : location(conversationId).turnId;
    const payload = {source, entry, turnId, bytes, tokens:Math.ceil(bytes / 4), ...(ruleVersion ? {ruleVersion} : {})};
    bus.emit({type:'injection', conversationId, agent_id:target?.agentId, payload});
  }
  function rulesInjection(conversationId: string, name: string, text: string, target?: HookTarget, digest = ruleDigest(text)) {
    injection(conversationId, 'rules', name, text, target, undefined, digest);
  }
  function ruleDigest(text: string): RuleDigest {
    return `sha256:${createHash('sha256').update(text).digest('hex')}`;
  }
  const pending = new Map<string, Pending>();
  const pendingAnswers = new Map<string, PendingAnswer>();
  const approvalReceipts = new Map<string, 'allow' | 'allow_always' | 'deny'>();
  /** A3: one-time human merge tokens the operator attached to an approval, waiting for the guarded call that spends them. */
  const mergeTokens = new Map<string, string>();
  const building = new Map<string, Promise<Live>>();
  const summarySwitch = new Map<string, (model: ModelInfo) => void>();
  const busy = new Map<string, Promise<void>>();
  const queues = new Map<string, Promise<void>>();
  const turnAccess = new Map<string, 'read' | 'edit'>();
  const agentDir = runtimeFile(runtime, 'chat/pi-agent/.keep').replace(/[\\/]\.keep$/, '');
  mkdirSync(agentDir, { recursive: true });
  const usageSteps = usageLedger(store.db, bus);

  const requirements = requirementLedger(store.db, options.readSpecEvidence);
  const files = sessionFiles(runtime, store);
  files.recover();
  const rewind = createRewind({ runtime, store, checkpoints,
    authorize: (project, path) => { requireFileRestorePath(project, path, options.settings().protectedRoots, runtime); } });
  for (const recovery of rewind.recover()) {
    if (recovery.status === 'pending') {
      console.warn('回溯等待恢复', recovery.conversationId, recovery.reason);
    }
  }
  recoverChatSessions(runtime, store, bus, files, usageSteps);

  // ---- F2: the run-level checkpoint ----
  // engine-recovery.ts owns the turn: a running turn becomes `aborted`, an unclosed write is `unconfirmed` and
  // nothing is re-run. The run record adds the fact that layer never had: which phase the run was in and which
  // calls were in flight. It is data, not truth: a corrupt or missing record changes nothing there.
  const runCheckpoints = createRunCheckpoints({dataRoot: runtime});
  /** The owner of a record is alive when its pid can still be signalled with 0. Unknown is gone. */
  function runOwnerAlive(record: {pid?: number}): boolean {
    if (!Number.isInteger(record.pid) || record.pid! <= 0) return false;
    try { process.kill(record.pid!, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
  }
  /** A3 tokens live in this process's memory (mergeTokens) and die with it; a restart cannot honour one. */
  function runApprovalTokenVerdict(_record: {runId: string}, _approvalId: string): {valid: boolean; reason: string} {
    return {valid: false, reason: '令牌随上一进程失效，需重新批准'};
  }
  /**
   * F3: ask the backend that owns a recorded call whether its remote job is still there. Only a backend the
   * record names is asked, and only through `attachJob`, which never guesses alive. A backend that cannot
   * answer, or one whose id no longer matches, counts as gone.
   */
  async function runRemoteJobAlive(record: {backendId: string; sessionId: string}, call: ActiveToolCall): Promise<boolean> {
    const backend = options.executionBackend?.(store.getConversation(record.sessionId)?.project);
    if (!backend || typeof backend.attachJob !== 'function' || backend.id !== record.backendId) return false;
    if (!call.remoteJobId) return false;
    try { return (await backend.attachJob(call.remoteJobId)).alive === true; }
    catch { return false; }
  }
  function recoverRunRecords(): void {
    const records = runCheckpoints.list();
    if (!records.length) return;
    void recoverInterruptedRuns({
      records, resume: 'ask', ownerAlive: runOwnerAlive, verifyApprovalToken: runApprovalTokenVerdict,
      remoteJobAlive: runRemoteJobAlive,
      // The pi transcript is not the store's `turn.messages`; I2 repair of a cancelled generation stays with the
      // engine's own context transform (S2), and in `ask` mode nothing is resumed here, so no history is handed in.
      history: () => null,
    }).then((recovered) => {
      for (const result of recovered) {
        // The record was consumed by this decision, whatever it was; a live owner's record was skipped above and stays.
        runCheckpoints.clear(result.runId);
        const turn = store.getTurn(result.turnId);
        if (!turn || turn.conversationId !== result.sessionId) continue;
        const lines = [`run ${result.runId} · ${result.phase} → ${result.outcome}`];
        for (const call of result.toolCalls) lines.push(`工具 ${call.toolName}（${call.kind}，${call.toolCallId}）：${call.outcome}`);
        for (const approval of result.approvals) lines.push(`审批 ${approval.approvalId}：令牌${approval.tokenValid ? '有效' : '无效'}${approval.reason ? `（${approval.reason}）` : ''}`);
        if (result.phase === 'streaming') lines.push('上一轮在生成回答时中断');
        if (result.historyRepair?.repaired.length) lines.push(`I2 历史修复：补 ${result.historyRepair.repaired.length} 条 skipped 结果，未重跑`);
        if (result.outcome === 'answer_cancelled') lines.push('待回答的问题已取消，模型需重新提问');
        turn.blocks.push({ kind: 'notice', id: 'notice:run-recovered', text: `${RESTART_NOTICE}：${lines.join('；')}` });
        store.saveTurn(turn);
      }
      bus.emit({ type: 'run_recovered', runs: recovered });
    }).catch((error) => {
      // Recovery is diagnostic; the turn-level recovery above already ran. A failure here is logged, never thrown
      // into the constructor, and the records stay on disk for the next start.
      console.error(`[run-checkpoint] 恢复运行记录失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    });
  }
  recoverRunRecords();

  function now() { return new Date().toISOString(); }

  // ---- S1: the durable steer queue ----
  // Trutina, not the session, owns every message sent while a turn runs. An entry stays mutable until the
  // session injects it into the transcript, which is what makes withdrawal, editing and reordering possible.

  /** In-memory view of each conversation's queue; the store is the source of truth across restarts. */
  const steerQueues = new Map<string, SteerEntry[]>();

  function loadSteerQueue(id: string): SteerEntry[] {
    const cached = steerQueues.get(id);
    if (cached) return cached;
    const entries = parseSteerQueue(store.getState(steerQueueKey(id)));
    steerQueues.set(id, entries);
    return entries;
  }

  function saveSteerQueue(id: string, entries: SteerEntry[]): SteerEntry[] {
    steerQueues.set(id, entries);
    // An empty queue is removed rather than stored as an empty row.
    store.setState(steerQueueKey(id), entries.length ? serializeSteerQueue(entries) : undefined);
    return entries;
  }

  /**
   * A previous process may have ended between handing an entry to the session and the session draining it.
   * Such an entry was never seen by the model, so it is deliverable again; an acknowledged one never is.
   */
  function recoverSteerQueue(id: string) {
    const { entries, requeued } = requeueUnacknowledged(loadSteerQueue(id));
    if (!requeued.length) return;
    saveSteerQueue(id, entries);
    for (const entry of requeued) bus.emit({ type: 'steer_requeued', conversationId: id, payload: { steerId: entry.id, turnId: entry.turnId } });
  }
  for (const conversation of store.listConversations()) recoverSteerQueue(conversation.id);

  /** What the turn was doing when the steer arrived, recorded so a receipt can explain the wait. */
  function steerWhile(run: Run): SteerWhile {
    if (run.pendingApprovals > 0) return 'approval';
    if (run.activeTools > 0) return 'tool_gap';
    if (run.live?.session.isCompacting) return 'compaction';
    if (run.retrying) return 'retry_backoff';
    if (run.live?.session.isStreaming) return 'model_stream';
    return run.turn.status === 'running' ? 'turn_end' : 'idle';
  }

  const goalKey=(run:Run)=>'living:v1:'+run.conversationId+':'+run.turn.id;
  function goals(run:Run){
    if(options.intentPolicy!=='versioned'||run.access!=='edit')return;
    const stored=store.getState<Living>(goalKey(run));
    if(!stored)return;
    const rows=requirements.list(run.conversationId);
    // Always rebuild proof from current revisions. Rewind and invalidation cannot reuse an old digest.
    let current=stored;
    for(const node of stored.nodes){
      if(node.state!=='open')continue;
      const group=rows.filter(r=>r.sourceMessageId===node.source&&r.turnId===run.turn.id);
      const exact=group.filter(r=>r.text===node.text);
      const targets=exact.length?exact:group;
      if(!targets.length)continue;
      if(targets.every(r=>r.status==='dropped-by-user')){
        current=advance(current,'dropped:'+node.id,'取消'+node.id);
        continue;
      }
      const accepted=targets.every(r=>r.status==='done'&&(r.kind==='paragraph-coverage'||!!r.specEvidence?.length||
        store.getState('human-proof:'+r.id)===JSON.stringify([r.revision,r.updatedAt,r.evidence])||
        store.getState('host-proof:'+r.id)===JSON.stringify([stored.epoch,r.revision,r.updatedAt,r.evidence])));
      if(accepted)current=settle(current,current.epoch,node.id,createHash('sha256').update(JSON.stringify(targets)).digest('hex'));
    }
    return current;
  }
  function absorb(run:Run,source:string,text:string,initial=false){
    if(options.intentPolicy!=='versioned'||run.access!=='edit'||profiled(run.conversationId))return;
    const key=goalKey(run),previous=store.getState<Living>(key)??emptyGoals();
    const next=advance(previous,source,text);
    if(next===previous)return;
    if(!initial){
      const rows=requirements.list(run.conversationId);
      const numbered=numberedQuestions(text);
      if(numbered)requirements.capture(run.conversationId,run.turn.id,source,text);
      for(const node of next.nodes){
        if(node.state==='void'&&previous.nodes.some(g=>g.id===node.id&&g.state!=='void')){
          const prior=rows.filter(r=>r.turnId===run.turn.id&&r.sourceMessageId===node.source&&!r.kind&&r.text===node.text);
          if(prior.length===1)requirements.update(run.conversationId,{id:prior[0]!.id,status:'dropped-by-user'},true);
        }
        if(!numbered&&node.source===source)requirements.capture(run.conversationId,run.turn.id,source,node.text);
      }
    }
    store.setState(key,next);
    store.setState(key+':'+next.epoch,{source,text,changes:changes(text)});
  }
  function goalGuard(run:Run|undefined|null,name:string){
    if(!run||options.intentPolicy!=='versioned'||name==='ledger_read')return;
    if(readOnlyToolNames.includes(name)&&!['Agent','public_research_search','paper_lookup'].includes(name))return;
    const s=store.getState<Living>(goalKey(run));
    if(!s)return;
    if(s.conflicts.length)return '目标有歧义，请先确认要替换的旧项。';
    if(s.rules.some(t=>/只读|(?:禁止|不要|不得|不能|先别|不许).{0,8}(?:改|写|执行|删|操作|落盘)/.test(t)))
      return '当前置顶约束限制写入与执行。';
    if(s.rules.some(t=>/离线|不联网|禁止联网|不外发/.test(t))&&!['edit','write','ledger_update','todo'].includes(name))
      return '当前置顶约束只允许本地工具。';
  }
  const reviewKey=(run:Run)=>'route-review:v1:'+run.conversationId+':'+run.turn.id;
  const reviewRows=(run:Run)=>requirements.list(run.conversationId).filter(r=>
    r.turnId===run.turn.id&&!r.kind&&!r.specEvidence&&r.status!=='dropped-by-user');
  function reviewContext(run:Run,plan:CheckPlan,criteria:ReturnType<typeof reviewRows>){
    const current=requireConversation(run.conversationId),state=goals(run);
    const model=run.turn.modelId&&models.get(run.turn.modelId);
    const service=model&&options.adaptive&&liveIdentity(options.adaptive,models,model);
    if(!state||state.conflicts.length||!service||run.routeBinding&&service!==run.routeBinding.version||
      JSON.stringify([...plan.required].sort())!==JSON.stringify(criteria.map(r=>r.id).sort()))
      throw Error('恢复前需要重新核对独立验收范围');
    return {conversation:run.conversationId,turn:run.turn.id,epoch:state.epoch,service,
      scope:JSON.stringify([pathKey(current.project),runBackendId(run),current.permission,run.turn.access,run.turn.scope]),
      thinking:current.thinking,permissions:current.permissionRevision??0,
      runner:plan.runner,revision:plan.revision,plan:plan.scope,snapshot:plan.snapshot(),criteria};
  }

  function restoration(run:Run){
    const note=store.getState<ReviewNote>(reviewKey(run));
    if(!note&&!run.turn.blocks.some(b=>b.kind==='notice'&&b.id==='notice:independent-check'))return;
    return ()=>{
      const rows=reviewRows(run);
      const plan=options.turnChecks?.(structuredClone(rows));
      const current=store.getState<ReviewNote>(reviewKey(run));
      if(!note?.proof||!plan||!current||current.proof!==note.proof)throw Error('缺少当前独立验收检查点');
      return recoverChecks(current,reviewContext(run,plan,rows));
    };
  }

  async function verifyDelivery(run:Run) {
    const state=goals(run),id=run.conversationId;
    if(!options.turnChecks||!state||state.conflicts.length||state.epoch!==run.projectedEpoch)return;
    const rows=()=>reviewRows(run);
    const items=rows(),snapshot=JSON.stringify(items);
    if(!items.length)return;
    const key=reviewKey(run);
    const previous=run.routeBinding?store.getState<ReviewNote>(key):undefined;
    if(run.routeBinding){
      // Revoke the old handoff before awaiting a new verifier. A crash cannot reuse stale guidance.
      run.routeCheckPending=true;
      store.setState(key,{state:'checking'});
    }
    const plan=options.turnChecks(structuredClone(items));
    if(!plan||JSON.stringify([...plan.required].sort())!==JSON.stringify(items.map(r=>r.id).sort()))return;
    // Bind all rows to the current artifact and immutable ledger revisions before updating any.
    const context=run.routeBinding?reviewContext(run,plan,items):undefined;
    const check=independentCheck({...plan,required:items.map(r=>r.id),scope:run.turn.id+':'+plan.scope,revision:state.epoch});
    const start=now();
    const result=await check.evaluate(run.assistantText).finally(()=>{
      (run.turn.intervals??=[]).push({phase:'check',start,end:now()});
    });
    if(run.controller.signal.aborted||goals(run)?.epoch!==state.epoch||JSON.stringify(rows())!==snapshot||runs.get(id)!==run)return;
    if(context&&(context.snapshot!==plan.snapshot()||requireConversation(id).permissionRevision!==run.routePermissionRevision))return;
    if(result.rejected&&result.diagnosis){
      if(context){
        const note=noteRejection(context,result.diagnosis,run.assistantText,previous??undefined);
        store.setState(key,note);
      }
      run.independentVerdict='fail';run.routeFailure=result.failure;
      run.routeSevere=result.diagnosis.severe;run.routeCheckPending=false;
    }
    if(!result.receipt||!check.accepts(run.assistantText,result.receipt))return;
    store.db.exec('SAVEPOINT verify_delivery');
    try {
      for(const item of items){
        const r=requirements.update(id,{id:item.id,status:'done',evidence:'host:'+result.receipt.id},false);
        store.setState('host-proof:'+r.id,JSON.stringify([state.epoch,r.revision,r.updatedAt,r.evidence]));
      }
      if(context)store.setState(reviewKey(run),undefined);
      store.db.exec('RELEASE verify_delivery');
      run.routeCheckPending=false;
      run.independentVerdict='pass';
    } catch(error){
      store.db.exec('ROLLBACK TO verify_delivery; RELEASE verify_delivery');
      throw error;
    }
    if(run.routeBinding&&run.sink.get('notice:independent-check')){
      run.sink.upsert({kind:'notice',id:'notice:independent-check',text:'已重新执行全部独立检查，验收通过。'});
    }
    run.delivery?.recheckVerifiedWrite();
  }
  function outstanding(run:Run){
    const s=goals(run);
    if(!s)return '';
    const pending=loadSteerQueue(run.conversationId).filter(e=>e.turnId===run.turn.id&&['delivered','queued','requeued'].includes(e.status)).length;
    // A numbered answer is a delivery, independent verification still requires a receipt.
    const own = requirements.list(run.conversationId).filter(r => r.turnId === run.turn.id && r.status !== 'dropped-by-user');
    if (own.some(r=>r.question) && own.every(r=>(r.question || r.action) && !r.specEvidence) && !s.conflicts.length && !pending &&
        s.seen.length===1 && !run.turn.blocks.some(b=>b.kind==='subagent') &&
        (own.some(r=>r.action) || !run.turn.blocks.some(b=>b.kind==='change')) &&
        !options.turnChecks && !own.some(r=>r.status==='blocked')) {
      const actions=own.filter(r=>r.action);
      if(actions.some(r=>r.status!=='done'||!(
        store.getState('human-proof:'+r.id)===JSON.stringify([r.revision,r.updatedAt,r.evidence]) ||
        store.getState('host-proof:'+r.id)===JSON.stringify([s.epoch,r.revision,r.updatedAt,r.evidence]))))
        return '尚缺执行任务的匹配回执，请核对文件和操作结果。';
      const missing=own.filter(row=>!row.action && (row.status!=='done'||run.turn.answers?.[row.id] !== (row.revision??1))).map(row=>row.question);
      return missing.length?'尚未定位第 '+missing.join('、')+' 问的答复，请按原编号补齐。':'';
    }
    const active=s.seen.length>1||pending>0||run.turn.blocks.some(b=>b.kind==='subagent'||b.kind==='change');
    if(!active&&!s.conflicts.length&&!s.rules.length)return '';
    const gaps=openRequirements(requirements.list(run.conversationId));
    if(!gaps.length&&completeGoals(s,run.projectedEpoch??0,pending)&&
      !run.turn.blocks.some(b=>b.kind==='subagent'&&b.status==='completed'&&!b.hostReceipt))return '';
    // The requirement ledger, revision and worker receipts are independent checks.
    const unpaid=run.turn.blocks.filter(b=>b.kind==='subagent'&&b.status==='completed'&&!b.hostReceipt).length;
    const open=s.nodes.filter(n=>n.state==='open'||(n.state==='done'&&!n.proof)).length;
    const missing=[gaps.length && gaps.length+' 项需求未核销',pending && pending+' 条指令待送达',
      s.conflicts.length && s.conflicts.length+' 项指令冲突',open && open+' 个目标缺少当前版本的验证记录',
      unpaid && unpaid+' 个子任务缺少独立验收回执',s.epoch!==(run.projectedEpoch??0)&&'最近修改的要求尚未同步核对'];
    return missing.filter(Boolean).join('，')+'。\n'+outline(s);
  }

  /** Ask the session what it still holds, and settle the entries it has already drained into the transcript. */
  function reconcileSteerQueue(id: string, turnId: string) {
    const live = lives.get(id)?.session;
    const entries = loadSteerQueue(id);
    if (!live || !entries.some((entry) => entry.status === 'delivered' && entry.turnId === turnId)) return;
    const { entries: next, acknowledged } = reconcile(entries, live.getSteeringMessages(), live.getFollowUpMessages());
    if (!acknowledged.length) return;
    const owner=runs.get(id);
    store.db.exec('SAVEPOINT accept_goal_changes');
    try{
      for(const entry of acknowledged)if(owner&&owner.turn.id===entry.turnId)absorb(owner,entry.id,entry.text);
      saveSteerQueue(id, next);
      store.db.exec('RELEASE accept_goal_changes');
    } catch(error) {
      store.db.exec('ROLLBACK TO accept_goal_changes; RELEASE accept_goal_changes');
      steerQueues.delete(id);throw error;
    }
    if(owner){
      const s=goals(owner);
      if(s)owner.sink.upsert({kind:'notice',id:'notice:live-goals',text:'已生效 · '+outline(s)});
    }
    for (const entry of acknowledged) {
      bus.emit({ type: 'steer_acknowledged', conversationId: id, payload: { steerId: entry.id, turnId: entry.turnId, mode: entry.mode, while: entry.while } });
    }
  }

  /** Hand the session's copy of an entry back after its queue was cleared, keeping our order. */
  async function redeliverHeld(id: string, turnId: string) {
    const live = lives.get(id)?.session;
    if (!live) return;
    for (const entry of sessionHeld(loadSteerQueue(id), turnId)) {
      if (entry.expanded === undefined) continue;
      if (entry.mode === 'followUp') await live.followUp(entry.expanded);
      else await live.steer(entry.expanded);
    }
  }

  /**
   * S1: decide how many pending steers the session injects at one boundary (T12).
   *
   * pi's mode is a property of the whole queue, not of one entry, so the coalesce setting is applied to the
   * session's agent directly: `all` hands every pending steer over together, `one` keeps the rest queued for
   * their own boundary and therefore still withdrawable. The session-level setters are deliberately not used:
   * they persist into the settings manager, and `reload()` would undo a per-send override anyway.
   */
  function applyCoalesce(session: AgentSession, coalesce: SteerCoalesce | undefined) {
    if (coalesce === undefined) return;
    const mode = piQueueMode(coalesce);
    session.agent.steeringMode = mode;
    session.agent.followUpMode = mode;
  }

  // ---- S2: preemption ----
  // A steer that arrives while the model is still streaming cancels that uncommitted generation and
  // re-requests at once. pi's `AgentSession.abort()` cannot be used: it sets `_agentRunAbortRequested` and
  // ends the whole run. `session.agent.abort()` cancels only the active stream, after which the session loop
  // calls `agent.continue()`, which drains the steering queue and issues the next request.

  function steerSettings() {
    const settings = options.settings().steer;
    return {
      preempt: settings?.preempt ?? 'auto' as const,
      debounceMs: settings?.preemptDebounceMs ?? 400,
      timeoutMs: settings?.preemptTimeoutMs ?? 500,
      pendingApproval: settings?.pendingApproval ?? 'cancel' as const,
    };
  }

  /** S2: tool-call ids whose results already exist, so the history repair never declares them skipped. */
  function run_committedToolCalls(id: string, turnId: string): ReadonlySet<string> {
    const run = runs.get(id);
    return run?.turn.id === turnId ? run.committedToolCalls ?? new Set<string>() : new Set<string>();
  }

  /**
   * Cancel the uncommitted generation so the session's own loop re-requests with the steer it now holds.
   * Returns why preemption was refused, or null when the stream was cancelled.
   */
  async function preempt(id: string, run: Run, steerId: string): Promise<string | null> {
    const live = run.live;
    if (!live) return '会话尚未就绪';
    const { timeoutMs } = steerSettings();
    const at = now();
    const wasted = run.usage.totalTokens ?? 0;
    const preserved = run.turn.blocks.filter((b) => b.kind === 'tool' && b.status !== 'running').length;
    // Phase A / B2: cancelling the stream and waiting for idle is an operator-driven wait, not model
    // silence, so the watchdog must stand down for its duration.
    run.deliveringSteer = true;
    disarm(run);
    bus.emit({ type: 'steer_preempt_started', conversationId: id, payload: { steerId, turnId: run.turn.id, while: steerWhile(run), wastedTokensEstimate: wasted, preservedToolResults: preserved, at } });
    const startedAt = Date.now();
    try {
      // Only the stream is cancelled; the session stays running and re-requests with the queued steer.
      live.session.agent.abort();
      await withTimeout(live.session.waitForIdle(), timeoutMs);
    } catch (error) {
      const reason = message(error).slice(0, 300);
      run.deliveringSteer = false;
      arm(run);
      bus.emit({ type: 'steer_preempt_ended', conversationId: id, payload: { steerId, turnId: run.turn.id, at: now(), ok: false, wastedTokensEstimate: wasted, preservedToolResults: preserved } });
      return `取消生成超时：${reason}`;
    }
    const elapsed = Date.now() - startedAt;
    const ok = elapsed <= timeoutMs;
    run.deliveringSteer = false;
    arm(run);
    bus.emit({ type: 'steer_preempt_ended', conversationId: id, payload: { steerId, turnId: run.turn.id, at: now(), ok, wastedTokensEstimate: wasted, preservedToolResults: preserved } });
    if (!ok) return `取消生成用了 ${elapsed} ms，超过 ${timeoutMs} ms 上限`;
    // The history repair itself runs in transformContext, immediately before the next request: doing it here
    // would race pi's own `agent.continue()`, which can build that request as soon as this run settles.
    // Record what the preemption cost on the queue entry, so a receipt can show the discarded amount.
    const entries = loadSteerQueue(id).map((entry) => (entry.id === steerId ? { ...entry, wastedTokensEstimate: wasted, preservedToolResults: preserved } : entry));
    saveSteerQueue(id, entries);
    run.sink.upsert({ kind: 'notice', id: `notice:preempt:${steerId}`, text: `已按新指示打断正在生成的回答（丢弃未提交的推理，保留 ${preserved} 个已完成的工具结果）` });
    return null;
  }

  function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
    if (!(ms > 0)) return Promise.reject(new Error('抢占超时上限为 0'));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`超过 ${ms} ms`)), ms);
      work.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
  }

  /**
   * Deliver a steer that arrived while the turn runs. Preempts when the model is streaming and nothing
   * else is in flight; otherwise hands the session the message and lets it land at the next boundary.
   * A burst of steers inside the debounce window shares one preemption.
   */
  async function deliverSteer(id: string, run: Run, entry: SteerEntry, session: AgentSession, expanded: string, images: ImageInput[]): Promise<void> {
    const { preempt: mode, debounceMs } = steerSettings();
    const decision = decidePreempt({
      enabled: mode === 'auto',
      streaming: session.isStreaming,
      activeTools: run.activeTools,
      pendingApprovals: run.pendingApprovals,
      compacting: session.isCompacting,
      retrying: run.retrying === true,
      alreadyPreempting: Boolean(run.preempting),
    });
    // T09: an approval still waiting for a click was proposed for a request the user has now superseded. Void
    // it before the message is handed over, so the action cannot be approved between the steer and its delivery.
    // `steer.pendingApproval: 'keep'` opts out: the approval stays clickable and nothing is voided.
    const voided = run.pendingApprovals > 0 && steerSettings().pendingApproval === 'cancel' ? voidPendingApprovals(id, run, entry.id) : [];
    // T11: a backoff is a wait, not work; the new instruction makes waiting pointless, so end it now.
    const cancelledRetry = cancelRetryBackoff(run, entry.id);
    // The message always goes to the session's queue first, so a preemption that fails still delivers it.
    if (entry.mode === 'followUp') await session.followUp(expanded, images); else await session.steer(expanded, images);
    // C1: the operator just changed the plan, so the stuck-loop counters no longer describe this run.
    toolHooks.resetBreaker(id, 'user_steer');
    if (voided.length) {
      run.sink.upsert({ kind: 'notice', id: `notice:voided:${entry.id}`, text: `已按新的补充说明作废 ${voided.length} 项待审批操作，这些操作不会执行：${entry.text.slice(0, 200)}` });
    }
    if (cancelledRetry) {
      bus.emit({ type: 'steer_retry_cancelled', conversationId: id, payload: { steerId: entry.id, turnId: run.turn.id, attempt: 0, at: now() } });
    }
    if (!decision.preempt) {
      // Not a preemption: say so only when the turn is mid-generation, where the wait is user-visible.
      if (steerWhile(run) === 'model_stream' && mode === 'auto') {
        run.sink.upsert({ kind: 'notice', id: `notice:boundary:${entry.id}`, text: `补充说明将在当前回答完成后送达：${decision.reason}` });
      }
      return;
    }
    // A preemption is already in flight for this burst; the queued message rides along with it.
    if (run.preemptTimer) return;
    run.preempting = { steerId: entry.id, at: Date.now() };
    const wait = Math.max(0, debounceMs);
    const fire = async () => {
      run.preemptTimer = null;
      if (runs.get(id) !== run) { run.preempting = null; return; }
      const reason = await preempt(id, run, entry.id);
      run.preempting = null;
      if (reason) {
        run.preemptFallback = reason;
        bus.emit({ type: 'steer_fallback', conversationId: id, payload: { steerId: entry.id, turnId: run.turn.id, reason } });
        run.sink.upsert({ kind: 'notice', id: `notice:fallback:${entry.id}`, text: `未能打断当前生成（${reason}），补充说明将在本步完成后送达` });
      }
    };
    if (wait === 0) { await fire(); return; }
    run.preemptTimer = setTimeout(() => { void fire().catch(() => undefined); }, wait);
    run.preemptTimer.unref?.();
  }

  // ---- S3: tools, approvals, compaction and retry ----
  // A steer that arrives while a tool runs, while an approval is pending, while a compaction runs or while a
  // retry backoff is counting down must not lose the message and must not break the state it landed in.

  /** How long a tool may run before the workbench is told it can be skipped. */
  const SLOW_TOOL_MS = 8_000;

  /**
   * T08: announce a tool that is still running past the slow threshold. Emitted once per call, so the
   * affordance appears while the command is still in flight rather than after it has finished.
   */
  function announceSlowTool(run: Run, toolCallId: string, toolName: string) {
    if (run.slowAnnounced?.has(toolCallId)) return;
    run.slowAnnounced?.add(toolCallId);
    const skippable = run.skippableTools?.has(toolCallId) === true;
    bus.emit({ type: 'tool_slow', conversationId: run.conversationId, payload: { turnId: run.turn.id, toolCallId, toolName, skippable, at: now() } });
  }

  /**
   * T08: abandon one running tool. Only a tool that registered itself as skippable can be reached, and only
   * by the exact id the operator was shown. The tool still returns exactly one result, holding what it printed.
   */
  function skipTool(conversationId: string, toolCallId: string): boolean {
    const run = runs.get(conversationId);
    const entry = run?.skippableTools?.get(toolCallId);
    if (!run || !entry) return false;
    run.skippableTools!.delete(toolCallId);
    (run.skippedShells ??= new Set()).add(toolCallId);
    bus.emit({ type: 'tool_skipped', conversationId, payload: { turnId: run.turn.id, toolCallId, toolName: entry.toolName, at: now() } });
    entry.skip();
    return true;
  }

  /**
   * T09: void every approval this run is still waiting on. The action behind a pending approval was proposed
   * for a request the user has now superseded, so it must not be executable by a late click. The pending
   * promise resolves as a refusal, which is what stops the tool; the approval card records `interrupted` so
   * the reason is visible rather than looking like a user denial.
   */
  function voidPendingApprovals(id: string, run: Run, steerId: string): string[] {
    const approvalIds: string[] = [];
    for (const [approvalId, entry] of [...pending]) {
      if (entry.run !== run) continue;
      approvalIds.push(approvalId);
      run.voidedApprovals?.add(approvalId);
      entry.resolve('deny', 'interrupted');
    }
    if (approvalIds.length) {
      bus.emit({ type: 'steer_approval_voided', conversationId: id, payload: { steerId, turnId: run.turn.id, approvalIds, at: now() } });
    }
    return approvalIds;
  }

  /**
   * T11: end a retry backoff early because a steer arrived. This deliberately does not touch
   * `run.controller`, which would abort the whole turn; only the wait is cancelled.
   */
  function cancelRetryBackoff(run: Run, steerId: string): boolean {
    if (!run.retrying) return false;
    run.retryCancelledBy = steerId;
    run.steerWake?.abort();
    return true;
  }

  function requireConversation(id: string): Conversation {
    const conversation = store.getConversation(id);
    if (!conversation) throw new Error(`会话不存在：${id}`);
    return conversation;
  }

  function requireChatConversation(id: string): Conversation {
    const conversation = requireConversation(id);
    if (conversation.origin?.startsWith('automation:')) throw new Error('Automation conversations require the automation entry point');
    return conversation;
  }

  const statusEnabled = () => featureEnabled(options.settings(), 'conversationStatus');

  /** Collect live request IDs once per view refresh so simultaneous approvals and questions stay actionable. */
  function conversationDecisions(only?: string): Map<string, ConversationDecision[]> {
    const byConversation = new Map<string, ConversationDecision[]>();
    const add = (id: string, decision: ConversationDecision) => {
      if (only !== undefined && only !== id) return;
      const decisions = byConversation.get(id);
      if (decisions) decisions.push(decision);
      else byConversation.set(id, [decision]);
    };
    for (const [requestId, entry] of pending) add(entry.conversationId, { kind: 'approval', requestId, turnId: entry.run.turn.id });
    for (const [requestId, entry] of reviewApprovals) add(entry.conversationId, { kind: 'approval', requestId, turnId: entry.turnId });
    for (const [requestId, entry] of pendingAnswers) add(entry.conversationId, { kind: 'question', requestId, turnId: entry.run.turn.id });
    return byConversation;
  }

  function withBlockers(view: Conversation, reasons?: string[], assessment?:Conversation['assessment']): Conversation {
    if (!reasons?.length) return assessment ? {...view,assessment:{...assessment,blocked:0,reasons:[]}} : view;
    return {...view, assessment: {blocked:reasons.length, reasons:reasons.slice(0,8).map(s=>redact(s)),
      delivered:assessment?.delivered??false, verification:assessment?.verification==='failed'?'failed':'unverified'}};
  }

  /** Combine actual live activity with the newest visible persisted result. */
  function projectConversation(view: Conversation, decisions?: ConversationDecision[], result?: 'done' | 'error'): Conversation {
    if (decisions?.length) {
      const kind = decisions.some(decision => decision.kind === 'question') ? 'awaiting-answer' : 'awaiting-approval';
      return { ...view, statusView: { kind, decisions } };
    }
    const kind = runs.has(view.id) ? 'running' : result === 'error' ? 'error'
      : !view.assessment?.blocked && view.lastStatus === 'idle' && result === 'done' ? 'done' : 'idle';
    return { ...view, statusView: { kind } };
  }

  // Reuse both visible endpoints of the status query. Opening a sidebar must
  // never read every transcript, change a saved name or incur a model charge.
  function sidebarView(c:Conversation, topic?:{first:string;latest:string}):Conversation {
    const view=publicConversation(c);
    if(!topic || c.manualTitle || c.origin!=='user' || !topic.first || autoTitle(topic.first)!==c.title)return view;
    function subject(text:string){
      const parts=redact(text).replace(/https?:\/\/\S+|[\w+.-]+@[\w.-]+|[A-Za-z\d_-]{28,}/g,' ')
        .replace(/(?:现在是|今天是)?(?:早上|上午|下午|晚上)?\s*\d{1,2}[:：]\d\d(?:分)?/g,' ')
        .split(/[，,。！？；\n!?;]+/).map(part=>part.trim()
          .replace(/^(?:[#*\d、.：:\s]|请你|请|帮我|麻烦你?|我想要?|我希望|能否|可以|接下来|接着|继续|please\s+|can you\s+|could you\s+)+/i,'')
          .replace(/^(?:所以|那么|然后|现在|接下来|下一步|目前)+/,'')
          .replace(/^((?:此|这个|当前|本)?项目)(?:接下来|后续)?(?:可以|应该)?(?:怎么|如何)(优化|改进|完善|设计|重构)$/,'$2项目')
          .replace(/^(?:查看|了解|梳理|分析)(?:此|这个|当前|本)?项目(?:了解|的所有细节|全部细节|.*来龙去脉).*/,'梳理项目结构')
          .replace(/[\x60*#]/g,'').trim())
        .filter(part=>part.length>1&&!/^(?:好的|完成|开始|开搞|不用问我|不限制?.{0,6}(?:时间|token)|continue|ok|yes|go on)$/i.test(part)
          && !/(?:REDACTED|密钥|密码|口令|api.?key|token\s*[:=])/i.test(part));
      const score=(p:string)=>Number(/修复|实现|调研|构建|梳理|优化|排查|设计|分析|验证|整理|总结|重构|检查|生成|提取|fix|build|review|add |debug|implement/i.test(p))*3+
        Number(p.length>4)+Number(/[a-z]{3}/i.test(p));
      const focus=parts.map(p=>p.match(/^(?:特别是|尤其是|其中|还有|以及)?([\p{L}\d_.-]{2,12}?)(?:也|同样|才是|是)?(?:很|非常|最|尤其|至关)?(?:关键|重要|核心|重点)$/u)?.[1]).find(Boolean);
      const main=parts.sort((a,b)=>score(b)-score(a))[0]??'';
      if(focus && /^(优化|完善|改进|重构|设计)项目$/.test(main))return main.slice(0,2)+focus;
      // A file or repository often distinguishes two otherwise identical requests.
      const anchor=parts.join(' ').match(/(?:^|\s)([\w.-]+\/[\w.-]+|[\w.-]+\.(?:py|tsx?|js|rs|md|go|json|css|svelte))(?=\s|$)/i)?.[1];
      return anchor && main && !main.includes(anchor) ? main+' '+anchor : main;
    }
    const first=subject(topic.first),latest=subject(topic.latest);
    const clip=(p:string,n:number)=>Array.from(p).slice(0,n).join('').trimEnd();
    const pair=latest && first && !first.includes(latest) && !latest.includes(first);
    const title=pair ? clip(first,12)+' · '+clip(latest,27-Math.min(12,Array.from(first).length)) : clip(latest.length>first.length?latest:first,28);
    if(title && title!==c.title)view.sidebarTitle=title;
    return view;
  }

  /** Return the public shape without ever adding the projection to a stored conversation. */
  function conversationView(conversation: Conversation): Conversation {
    const assessments=new Map<string,NonNullable<Conversation['assessment']>>();
    const topics=new Map<string,{first:string;latest:string}>();
    const result=runs.has(conversation.id)?undefined:store.latestVisibleTurnResults(conversation.id,assessments,topics).get(conversation.id);
    const view = withBlockers(sidebarView(conversation,topics.get(conversation.id)),requirements.blockers(conversation.id).get(conversation.id),assessments.get(conversation.id));
    if (!statusEnabled()) return view;
    const decisions = conversationDecisions(view.id).get(view.id);
    return projectConversation(view, decisions, result);
  }

  /** Report view changes that do not change any stored conversation field. */
  function publishConversationStatus(id: string): void {
    if (!statusEnabled()) return;
    const conversation = store.getConversation(id);
    if (conversation) bus.emit({ type: 'conversation', conversation: conversationView(conversation) });
  }

  function saveConversation(conversation: Conversation, afterCommit?: (notify: () => void) => void, created?: true) {
    conversation.revision = (store.getConversation(conversation.id)?.revision ?? 0) + 1;
    store.saveConversation(conversation);
    const notify = () => bus.emit({ type: 'conversation', conversation: conversationView(conversation), ...(created ? { created } : {}) });
    if (afterCommit) afterCommit(notify);
    else notify();
  }

  function patchConversation(id: string, patch: Partial<Conversation>, touch = true): Conversation | null {
    const current = store.getConversation(id);
    if (!current) return null;
    const next = { ...current, ...patch, ...(touch ? { updatedAt: now() } : {}) };
    saveConversation(next);
    return next;
  }



  /**
   * Phase B: resolve the conversation's thinking level against what the model actually supports.
   *
   * This replaces `return model.reasoning ? level : 'off'`, which passed any level straight through, so a
   * model that only supports `low` was silently asked for `high`. An unsupported level now falls back to
   * the spec's declared default and the substitution is reported rather than silent.
   */
  function thinkingFor(level: ThinkingLevel, model: ModelInfo, conversationId = ''): PiThinking {
    const spec = describeModelReasoning(model);
    const resolved = resolveThinkingLevel(level, spec);
    if (resolved.changed) {
      bus.emit({ type: 'model_routed', conversationId, payload: { tier: 'thinking', actualModel: model.id, reason: resolved.reason, trigger: 'thinking-level-unsupported' } });
    }
    return resolved.level as PiThinking;
  }

  function shellChoice(settings: ChatSettings): 'powershell' | 'bash' {
    return process.platform === 'win32' ? settings.shell : 'bash';
  }

  // ---- run bookkeeping ----

  function persist(run: Run) {
    if (run.persistTimer) { clearTimeout(run.persistTimer); run.persistTimer = null; }
    run.lastPersist = Date.now();
    store.saveTurn(run.turn);
  }

  /** F2: the kind of a tool call as the run record reports it. Unknown names are `read`: the kind informs, the
   * backend decides re-attachment, and no tool is ever re-run on the strength of this label. */
  function runCallKind(toolName: string): 'read' | 'write' | 'shell' {
    if (toolName === 'write' || toolName === 'edit') return 'write';
    if (toolName === 'powershell' || toolName === 'bash' || toolName === BACKGROUND_TOOL) return 'shell';
    return 'read';
  }

  /** F3: the id of the backend that owns this run's calls. A run follows its session: once the session is
   * bound to a backend the record names that one, so a backend swapped in mid-turn can never be recorded as
   * the owner of calls it did not run. Absent means `local`, which is what the shell tool did before F3. */
  function runBackendId(run: Run): string {
    const bound = run.live?.backendId;
    if (typeof bound === 'string' && bound.length > 0) return bound;
    const id = options.executionBackend?.(run.project)?.id;
    return typeof id === 'string' && id.length > 0 ? id : 'local';
  }

  /** F2: write the run record for the phase the run is in now. Best effort: the turn-level recovery is the
   * authority, so a record that cannot be written is reported once and the turn goes on. */
  function checkpointRun(run: Run, phase: RunPhase): void {
    if (run.runRecordFailed) return;
    if (!runs.get(run.conversationId)) return;
    try {
      runCheckpoints.write({
        runId: run.turn.id, sessionId: run.conversationId, turnId: run.turn.id, phase, backendId: runBackendId(run),
        activeToolCalls: [...(run.runCalls?.values() ?? [])],
        pendingApprovalIds: [...pending].filter(([, entry]) => entry.run === run).map(([id]) => id),
        lastCommittedMessageId: null, pid: process.pid,
      });
    } catch (error) {
      run.runRecordFailed = true;
      console.warn(`[run-checkpoint] 无法写入运行记录（本轮不再重试）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** F2: the phase a run is in from the engine's own state, used when a call or a wait ends. */
  function currentRunPhase(run: Run): RunPhase {
    if (run.awaitingAnswer) return 'awaiting_answer';
    if ([...pending.values()].some((entry) => entry.run === run)) return 'awaiting_approval';
    if (run.runCalls?.size) return 'tool_running';
    return 'streaming';
  }

  function clearRunRecord(run: Run): void {
    try { runCheckpoints.clear(run.turn.id); } catch { /* absent or an id that no longer matches; nothing to do */ }
  }

  function schedulePersist(run: Run) {
    if (run.persistTimer) return;
    const wait = Math.max(0, 500 - (Date.now() - run.lastPersist));
    run.persistTimer = setTimeout(() => { run.persistTimer = null; persist(run); }, wait);
  }

  function stopRun(run: Run) {
    void run.live?.session.abort().catch(() => undefined);
    run.controller.abort();
  }

  function disarm(run: Run) {
    if (run.watchdog) { clearTimeout(run.watchdog); run.watchdog = null; }
  }

  /** Persist and publish the pause before another client can act on stale state. */
  function publishOperatorPause(run: Run) {
    persist(run);
    bus.emit({ type: 'turn', turn: structuredClone(run.turn) });
  }

  /** A pause only blocks new dispatches and never cancels a question, approval or running command. */
  async function waitForOperator(run: Run, signal?: AbortSignal) {
    while (run.operatorGate) {
      const gate = run.operatorGate;
      if (run.turn.operatorPause !== 'paused') {
        run.turn.operatorPause = 'paused';
        publishOperatorPause(run);
      }
      await awaitWithAbort(gate.promise, signal ? AbortSignal.any([signal, run.controller.signal]) : run.controller.signal);
    }
    run.controller.signal.throwIfAborted();
    signal?.throwIfAborted();
  }

  function arm(run: Run) {
    disarm(run);
    if (run.operatorGate) return;
    // Tools, approvals, automatic waits and operator waits are not model silence; each shell command has
    // its own timeout instead. Phase A / B2 moved the decision into shouldSuspendWatchdog so the waits
    // that were previously uncovered (steer delivery, awaiting an answer) are included.
    if (shouldSuspendWatchdog({
      pendingApprovals: run.pendingApprovals,
      turnStatus: run.turn.status,
      activeTools: run.activeTools,
      deliveringSteer: run.deliveringSteer,
      awaitingAnswer: run.awaitingAnswer,
      retrying: run.retrying,
    })) return;
    run.watchdog = setTimeout(() => {
      run.timedOut = true;
      void run.live?.session.abort().catch(() => undefined);
      run.controller.abort();
    }, idleMs);
  }

  function createRun(conversationId: string, project: string, turn: Turn, access: 'read' | 'edit'): Run {
    let markReady!: (live: Live | null) => void;
    let markDone!: () => void;
    const ready = new Promise<Live | null>((resolve) => { markReady = resolve; });
    const done = new Promise<void>((resolve) => { markDone = resolve; });
    const run = {
      conversationId, project, turn, access, injectionOptOuts: new Set(turn.injectionOptOuts), index: new Map<string, number>(), checkpoint: checkpoints.forTurn(conversationId, turn.id),
      controller: new AbortController(), pendingApprovals: 0, watchdog: null, activeTools: 0, shadow: null,
      persistTimer: null, lastPersist: 0, timedOut: false,
      userAborted: false, interruptRequested: false, loopPaused: false, abortReason: null, deliveringSteer: false, awaitingAnswer: false,
      errorMessage: null, lastStopReason: null, assistantText: '', usage: emptyUsage(), live: null,
      preempting: null, preemptTimer: null, committedToolCalls: new Set<string>(), preemptFallback: null,
      skippableTools: new Map(), slowAnnounced: new Set<string>(), voidedApprovals: new Set<string>(),
      steerWake: null, retryCancelledBy: null, runCalls: new Map(),
      ready, markReady, done, markDone,
    } as Omit<Run, 'sink'> as Run;
    turn.blocks.forEach((block, i) => run.index.set(block.id, i));
    run.sink = {
      get: (id) => { const i = run.index.get(id); return i === undefined ? undefined : run.turn.blocks[i]; },
      ids: () => run.turn.blocks.map((b) => b.id),
      upsert: (block) => {
        const i = run.index.get(block.id);
        if (i === undefined) { run.index.set(block.id, run.turn.blocks.length); run.turn.blocks.push(block); }
        else if (block.kind === 'change' && i !== run.turn.blocks.length - 1) {
          // A re-edited file moves its change block last, so block order tells whether a verify ran after the latest change.
          run.turn.blocks.splice(i, 1);
          run.turn.blocks.push(block);
          run.turn.blocks.forEach((b, j) => run.index.set(b.id, j));
        } else run.turn.blocks[i] = block;
        // Approval cards must be durable before the workbench can display or act on them.
        if (block.kind === 'approval') persist(run);
        else schedulePersist(run);
        bus.emit({ type: 'block', conversationId, turnId: turn.id, block });
      },
      delta: (id, text) => {
        const block = run.sink.get(id);
        if (!block || (block.kind !== 'text' && block.kind !== 'thinking')) return;
        block.text += text;
        bus.emit({ type: 'delta', conversationId, turnId: turn.id, blockId: id, field: 'text', delta: text });
        schedulePersist(run);
      },
      touch: () => arm(run),
      toolStart: () => { run.activeTools++; arm(run); },
      toolEnd: () => {
        run.activeTools = Math.max(0, run.activeTools - 1); arm(run);
        if(!run.activeTools&&run.cancelAfterTool&&runs.get(conversationId)===run){
          run.cancelAfterTool=false;
          void abort(conversationId);
        }
      },
    };
    return run;
  }

  // ---- approvals and tool hooks ----

  const childShutdown = new AbortController();
  const children = new Map<Promise<ChildResult>, string>();
  const budgetWait = new WeakMap<Run, Promise<boolean>>();
  const reviewApprovals = new Map<string, { conversationId: string; turnId: string; resolve: (allow: boolean) => void }>();
  const reviewWait = new Map<string, Promise<boolean>>();
  function waitForReviewBudget(turn: Turn, spent: number, signal?: AbortSignal): Promise<boolean> {
    const existing = reviewWait.get(turn.id);
    if (existing) return existing;
    const approvalId = randomUUID();
    const block = { kind: 'approval', id: 'approval:' + approvalId, approvalId, toolName: 'turn_budget',
      summary: `后台复盘所在轮次已用 ${spent} tokens，继续当前复盘吗？`, decision: 'pending' } as const;
    let settle!: (allow: boolean) => void;
    const wait = new Promise<boolean>(resolve => { settle = resolve; });
    const abort = () => finish(false);
    const finish = (allow: boolean) => {
      reviewApprovals.delete(approvalId);
      reviewWait.delete(turn.id);
      signal?.removeEventListener('abort', abort);
      childShutdown.signal.removeEventListener('abort', abort);
      const current = store.getTurn(turn.id);
      if (allow && current) { current.budgetApprovedAt = spent; store.saveTurn(current); }
      upsertFinished(turn.conversationId, turn.id, { ...block, decision: allow ? 'allow' : 'deny' });
      publishConversationStatus(turn.conversationId);
      settle(allow && Boolean(current));
    };
    reviewWait.set(turn.id, wait);
    reviewApprovals.set(approvalId, { conversationId: turn.conversationId, turnId: turn.id, resolve: finish });
    upsertFinished(turn.conversationId, turn.id, block);
    publishConversationStatus(turn.conversationId);
    signal?.addEventListener('abort', abort, { once: true });
    childShutdown.signal.addEventListener('abort', abort, { once: true });
    if (signal?.aborted || childShutdown.signal.aborted) abort();
    return wait;
  }

  // A desktop Auto turn is metered by receipts. Legacy grants are still explicit caller contracts.
  const localTurnLimit=()=>options.intentPolicy==='versioned'&&!charges?0:(options.settings().engine.turnBudgetTokens??0);

  function budgetedStream(stream: AgentSession['agent']['streamFunction'], turnId: () => string | null, runForTurn: () => Run | null, onBackgroundLimit?: () => void, hasPartialUsage?: () => boolean, stage: 'main'|'child'|'review' = 'main') {
    let dispatched = false;
    const request: AgentSession['agent']['streamFunction'] = async (model, context, optionsForStream) => {
      dispatched = false;
      const limit = localTurnLimit();
      const id = turnId();
      // A review approval authorizes resumption only. It must never bypass the shared hard cap.
      const dispatch = () => {
        const send = () => {
          const segment = stage === 'main' && runForTurn()?.segment;
          if (segment) {
            // A tool result, retry or queued prompt cannot spend a second request for this segment.
            if (segment.dispatched) throw Error('续写请求已经发出');
            segment.dispatched = true;
          }
          dispatched = true;
          return stream(model,context,optionsForStream);
        };
        if (!charges) return send();
        const run = runForTurn();
        const intent = stage === 'main' ? run?.dispatchIntent : undefined;
        if (stage === 'main' && run?.inEndCheckFollowUp && intent?.kind !== 'continuation') {
          throw new Error('本轮未授权自动续写，已挂起');
        }
        if (intent?.kind === 'relay' && (!run || !run.live ||
          !relayAvailable(run,run.live.model.id,intent.from,model))) throw new Error('接力条件已变更，已挂起');
        const binding=stage==='main'?run?.routeBinding:undefined;
        const revision=run?.intent?.revision;
        return charges.call(id,stage,model,send,intent,optionsForStream?.signal ?? run?.controller.signal,
          binding&&run?()=>{
            const current=store.getConversation(run.conversationId);
            if(!current||runs.get(run.conversationId)!==run||run.pendingRevision||run.controller.signal.aborted||
              run.intent?.revision!==revision||run.turn.outcome||run.pendingApprovals||run.activeTools||
              current.permissionRevision!==run.routePermissionRevision||current.thinking!==binding.selected.thinking||
              (current.modelId&&current.modelId!==binding.selected.model))throw Error('任务授权或目标已变化');
            if(!run.routeCalls)run.recoveryCheck?.();
            if(run.routeCalls){
              const state=goals(run);
              const step=usageSteps.steps(run.conversationId,run.turn.id).findLast(s=>s.stage==='main');
              const usage=run.usage.contextTokens??run.turn.usage?.contextTokens??Buffer.byteLength(run.turn.userText)+2048;
              const progress=observedProgress([],usage);
              progress.last=binding.selected.model;
              progress.completed=state?.nodes.filter(n=>n.state==='done').length??0;
              progress.remaining=Math.max(1,state?.nodes.filter(n=>n.state==='open').length??1);
              progress.failures=run.consecutiveToolErrors??0;
              progress.rejected=run.independentVerdict==='fail';
              if(step?.cacheReported&&step.modelId===model.id&&Date.now()-Date.parse(step.at)<300000)
                progress.cached={model:model.id,hit:step.cacheRead,write:step.cacheWrite};
              if(state?.conflicts.length)progress.pause='revision';
              if(run.loopPaused||run.intent?.kind==='cancel')progress.pause='cancelled';
              if(!progress.pause)observeTrajectory(run,model.id,run.routeCalls);
              binding.progress(state?.nodes.find(n=>n.id===state.focus)?.text??run.turn.userText,progress);
            }
            binding.check(model);
            run.routeCalls=(run.routeCalls??0)+1;
            delete run.recoveryCheck;
          }:undefined);
      };
      if (limit > 0 && id) {
        const run = runForTurn();
        if (run?.controller.signal.aborted) throw new AbortError();
        const turn = run?.turn ?? store.getTurn(id);
        const usage = run?.usage ?? turn?.usage;
        const spent = (usage?.totalTokens ?? 0) + (usage?.childTokens ?? 0) + (usage?.reviewTokens ?? 0);
        if (spent >= (turn?.budgetApprovedAt ?? 0) + limit) {
          if (!run) {
            if (turn && hasPartialUsage?.()) {
              if (!await waitForReviewBudget(turn, spent, optionsForStream?.signal)) throw new Error('后台复盘预算审批已停止');
              if (optionsForStream?.signal?.aborted) throw new AbortError();
              return dispatch();
            }
            onBackgroundLimit?.();
            throw new Error('本轮已达到 token 预算，后台请求已暂停。');
          }
          let wait = budgetWait.get(run);
          if (!wait) {
            wait = requestApproval(run, 'turn_budget', `本轮已用 ${spent} tokens，预算间隔 ${limit}。继续本轮吗？`).then(({ decision }) => {
              if (decision === 'deny') { run.controller.abort(); run.userAborted = true; run.interruptRequested = true; return false; }
              run.turn.budgetApprovedAt = spent;
              persist(run);
              return true;
            }).finally(() => budgetWait.delete(run));
            budgetWait.set(run, wait);
          }
          if (!await awaitWithAbort(wait, optionsForStream?.signal)) throw new Error('用户已暂停本轮预算');
        }
        if (run?.controller.signal.aborted) throw new AbortError();
      }
      const activeRun = runForTurn();
      if (activeRun?.operatorGate) await waitForOperator(activeRun, optionsForStream?.signal);
      if (activeRun?.controller.signal.aborted) throw new AbortError();
      if (optionsForStream?.signal?.aborted) throw new AbortError();
      return dispatch();
    };
    return { request, dispatched: () => dispatched };
  }

  function guardBudget(session: AgentSession, modelRuntime: ModelRuntime, ...args: Parameters<typeof budgetedStream> extends [unknown, ...infer Rest] ? Rest : never) {
    const guarded = budgetedStream(session.agent.streamFunction, ...args);
    session.agent.streamFunction = guarded.request;
    markRuntimeStreamFunction(guarded.request, modelRuntime);
    return guarded.dispatched;
  }

  /** C2: put a question to the operator and suspend the tool until answered or aborted. */
  function requestAnswer(run: Run, params: {question: string; choices?: string[]; learning?: true}): Promise<string | null> {
    const questionId = randomUUID();
    const blockId = `question:${questionId}`;
    return new Promise((resolve) => {
      pendingAnswers.set(questionId, {
        conversationId: run.conversationId, run, blockId, questionId, ...(params.choices ? {choices: params.choices} : {}),
        resolve: (answer) => {
          pendingAnswers.delete(questionId);
          const block = run.sink.get(blockId);
          if (block?.kind === 'question') run.sink.upsert({...block, answer, ...(answer === null ? {cancelled: true as const} : {})});
          run.awaitingAnswer = [...pendingAnswers.values()].some((entry) => entry.run === run);
          if (run.turn.status === 'running' && !run.awaitingAnswer) {
            // The answer may leave an approval still open (the model can issue a writer and a question in
            // one batch); the status then falls back to the approval wait, not to plain running.
            patchConversation(run.conversationId, {lastStatus: run.pendingApprovals > 0 ? 'awaiting-approval' : 'running'}, false);
            checkpointRun(run, currentRunPhase(run));
          } else if (run.turn.status === 'running') publishConversationStatus(run.conversationId);
          arm(run);
          resolve(answer);
        },
      });
      run.awaitingAnswer = true;
      arm(run);
      run.sink.upsert({kind: 'question', id: blockId, questionId, question: params.question,
        ...(params.learning ? {learning: true as const} : {}), ...(params.choices ? {choices: params.choices} : {})});
      if (!pendingAnswers.has(questionId)) return;
      patchConversation(run.conversationId, {lastStatus: 'awaiting-answer'}, false);
      // F2: the ask_user call itself is not in flight while it waits (its result is the operator's answer), so
      // the record says only that the run is waiting for an answer.
      checkpointRun(run, 'awaiting_answer');
    });
  }

  /** C2: settle the open question of a conversation with the operator's reply. Throws when the reply is not an answer. */
  function deliverAnswer(id: string, reply: string): boolean {
    const entry = [...pendingAnswers.values()].find((candidate) => candidate.conversationId === id);
    if (!entry) return false;
    const block = entry.run.sink.get(entry.blockId);
    const choices = block?.kind === 'question' && !block.learning ? block.choices : undefined;
    entry.resolve(validateAnswer(reply, choices));
    return true;
  }

  /** Settle one operator decision while its addressed question is still open on the active run. */
  function answerQuestion(id: string, questionId: string, input: SendInput): { turnId: string } {
    const pending = pendingAnswers.get(questionId);
    const asked = pending?.run.sink.get(pending.blockId);
    if (!(asked?.kind === 'question' && asked.learning && pending?.conversationId === id)
      && !featureEnabled(options.settings(), 'clarifyButtons')) throw new Error('精准澄清未启用');
    if (input.attachments?.length) throw new Error('定向回答不能包含附件');
    requireAvailable();
    requireChatConversation(id);
    const entry = pendingAnswers.get(questionId);
    const run = runs.get(id);
    const stale = '该问题已结束，或不属于此会话的当前轮次';
    if (!entry || entry.conversationId !== id || !run || entry.run !== run || run.turn.status !== 'running'
      || run.controller.signal.aborted || run.userAborted || run.interruptRequested) throw new Error(stale);
    const block = run.sink.get(entry.blockId);
    if (block?.kind !== 'question' || block.questionId !== questionId || block.answer !== undefined || block.cancelled) {
      throw new Error(stale);
    }
    const answer=validateAnswer(input.text, block.learning ? undefined : block.choices);
    toolHooks.beginUserTurn(id);
    entry.resolve(answer);
    return { turnId: run.turn.id };
  }

  function cancelAnswers(run: Run): void {
    for (const [questionId, entry] of [...pendingAnswers]) {
      if (entry.run !== run) continue;
      pendingAnswers.delete(questionId);
      const block = run.sink.get(entry.blockId);
      if (block?.kind === 'question') run.sink.upsert({...block, answer: null, cancelled: true});
      entry.resolve(null);
    }
    run.awaitingAnswer = false;
  }

  function requestApproval(run: Run, toolName: string, summary: string, impact?: ApprovalImpact, allowAlwaysPrefix?: string, context?: import('./types.ts').ApprovalContext): Promise<{ decision: 'allow' | 'allow_always' | 'deny'; voided: boolean; expired?: boolean }> {
    const approvalId = randomUUID();
    const blockId = `approval:${approvalId}`;
    const requestedAt = now();
    const lifetime = 15 * 60 * 1000;
    const expiresAt = context ? new Date(Date.parse(requestedAt)+lifetime).toISOString() : undefined;
    const timer = context ? setTimeout(()=>pending.get(approvalId)?.resolve('deny','expired'),lifetime) : undefined;
    timer?.unref();
    // An approval belongs to the pending plan as presented to the user. Budget approvals
    // grant tokens and have no dependency on a plan item.
    const planItems = new Set(toolName === 'turn_budget' ? [] : openRequirements(requirements.list(run.conversationId)).map(item => item.id));
    return new Promise((resolve) => {
      pending.set(approvalId, {
        conversationId: run.conversationId, run, blockId, planItems,
        resolve: (decision, shown) => {
          if (decision === 'allow_always' && !allowAlwaysPrefix) throw new Error('这项操作需要逐次审批');
          clearTimeout(timer);
          pending.delete(approvalId);
          approvalReceipts.set(approvalId, decision);
          if (approvalReceipts.size > 2048) approvalReceipts.delete(approvalReceipts.keys().next().value!);
          const block = run.sink.get(blockId);
          // S3 (T09): a voided approval keeps `interrupted` on its card, so the reason stays visible and a
          // refusal does not look like the user clicking deny.
          if (block?.kind === 'approval') run.sink.upsert({ ...block, decidedAt:now(), decision: shown ? 'interrupted' : decision,
            ...(shown === 'expired' ? {summary:'审批已过期，请重新确认。\n'+block.summary} :
              shown === 'permission' ? {summary:'权限已变化，请重新确认。\n'+block.summary} : {}) });
          run.pendingApprovals = Math.max(0, run.pendingApprovals - 1);
          if (run.pendingApprovals === 0 && run.turn.status === 'running') patchConversation(run.conversationId, { lastStatus: 'running' }, false);
          else if (run.turn.status === 'running') publishConversationStatus(run.conversationId);
          arm(run);
          // F2: the wait is over; the record follows the run back to whatever it is doing now.
          checkpointRun(run, currentRunPhase(run));
          resolve({ decision, voided: shown === 'interrupted', expired: shown === 'expired' });
        },
      });
      run.pendingApprovals++;
      arm(run);
      run.sink.upsert({ kind: 'approval', id: blockId, approvalId, toolName, summary:redact(summary), requestedAt, expiresAt, context, decision: 'pending', allowAlwaysPrefix, ...(impact ? { impact } : {}) });
      if (!pending.has(approvalId)) return;
      // F2: the approval is on the record as soon as it is pending, with the id the operator will act on.
      checkpointRun(run, 'awaiting_approval');
      patchConversation(run.conversationId, { lastStatus: 'awaiting-approval' }, false);
      if (!pending.has(approvalId)) return;
      bus.emit({ type: 'notification', source: 'chat-turn', level: 'warning', title: '等待审批', body: redact(summary), conversationId: run.conversationId });
    });
  }

  /** Snapshot the turn's project once, before its first shell command that may write. */
  function turnShadow(run: Run): Promise<ShadowSnapshot | null> {
    run.shadow ??= shadow.snapshot(run.project).then((result) => {
      if ('skipped' in result) {
        run.sink.upsert({ kind: 'notice', id: 'notice:shadow', text: `未给命令改动做快照（${result.skipped}），本轮命令改动的文件无法撤销` });
        return null;
      }
      return result;
    }).catch((error: unknown) => {
      run.sink.upsert({ kind: 'notice', id: 'notice:shadow', text: `命令快照失败（${message(error).slice(0, 200)}），本轮命令改动的文件无法撤销` });
      return null;
    });
    return run.shadow;
  }

  function hookNotice(conversationId:string, run:Run|null, entry:HookRun, agentId?:string) {
    const {event, decision, ms, stdoutBytes, exitCode, turnId} = entry;
    const payload = {runId:entry.id, hook:event, outcome:decision, ms, stdoutBytes, exitCode, turnId};
    bus.emit({type:'hook_fired', conversationId, agent_id:agentId, payload});
    run?.sink.upsert({kind:'notice',id:'hook:run:'+entry.id,text:`钩子 ${entry.event} · ${entry.decision} · ${entry.ms} ms · 输出 ${entry.stdoutBytes} 字节`});
  }
  function finalizeWrite(target: HookTarget, toolCallId: string, failed: boolean) {
    const path = target.writes.get(toolCallId);
    if (!path) return;
    target.writes.delete(toolCallId);
    const run = target.run();
    if (!run) return;
    try {
      const change = run.checkpoint.finalize(path);
      if (change && !failed) run.sink.upsert({ kind: 'change', id: `change:${change.path}`, change });
    } catch (error) {
      run.sink.upsert({ kind: 'notice', id: `notice:checkpoint:${toolCallId}`, text: `记录改动失败：${message(error)}` });
    }
  }

  // ---- pi sessions ----

  const originalDir = (id: string) => canonicalFile(runtime, join('chat', 'sessions', id, 'originals'));

  // Message identity is shared by the provider and ledger, including subagent and automation calls.
  const reasoningByMessage = new WeakMap<object, number>();
  const providerReasoning = (message: object) => reasoningByMessage.get(message);
  /** Match the catalog's registration convention before a priced sibling can receive the prompt. */
  async function modelFor(info: ModelInfo, conversationId?: string, wire?: ReturnType<typeof wirePrefixTracker>,
    audit?: {id:string; lane:'child'|'review'|'writer'|'automation'|'route'; requested?:ThinkingLevel}): Promise<{ modelRuntime: ModelRuntime; model: PiModel; summaries: { translator: Translator | null; providerCache: (message: object) => ProviderCacheUsage | undefined } }> {
    const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
    options.gate?.(audit?.lane ?? 'main');
    const model = await models.register(modelRuntime, info.id) as PiModel | undefined;
    if (!model) throw new Error(`模型不可用：${info.id}`);
    const expected = wireIdentity(info);
    if (charges && (model.provider !== expected.provider || model.id !== expected.id)) throw new Error('授权模型与注册身份不一致');
    const cacheDomain = requestCacheDomain();
    const observedCache = new WeakMap<object, ProviderCacheUsage>();
    const summaries = { translator: null as Translator | null, providerCache: (message: object) => observedCache.get(message) };
    const original = modelRuntime.streamSimple.bind(modelRuntime);
    modelRuntime.streamSimple = (m, context, streamOptions) => {
      const translator = summaries.translator;
      translator?.beginRequest();
      const measureCache = Boolean(conversationId) && streamOptions?.cacheRetention !== 'none';
      const trace = measureCache ? wire?.begin() : undefined;
      let domain: string | null = null;
      let counters: Omit<ProviderCacheUsage, 'domain'> | undefined;
      let reasoningCount: number | undefined;
      const auditId = audit?.id ?? conversationId;
      const actual=(m.id===model.id && m.provider===model.provider ? models.get(info.id) ?? info :
        models.list().find(candidate=>{const wire=wireIdentity(candidate);return wire.id===m.id&&wire.provider===m.provider&&candidate.api===m.api;})) ?? info;
      const identity=wireIdentity(actual);
      const approved=directPermit(actual);
      const echo=approved?directEcho(actual.api,approved.served):undefined;
      const choice = audit?.requested ?? (conversationId ? runs.get(conversationId)?.autoEffort ?? store.getConversation(conversationId)?.thinking : undefined)
        ?? streamOptions?.reasoning ?? 'off';
      // Pi clamps unknown rungs to off. Only restore a wire value for the exact registered target.
      const extended = actual.reasoning && m.provider === identity.provider && m.id === identity.id && actual.api === m.api
        ? extendedEffort(actual, choice) : undefined;
      let evidence: ReturnType<typeof wireEvidence> | undefined;
      let replied = false;
      // onPayload observes serialization only. A response is needed before reporting an actual send.
      const reportWire = (reply?:unknown) => {
        if (!auditId || !evidence || !actual.reasoning) return;
        if (reply) {
          const ack = wireEvidence(actual,choice,{reasoning_effort:evidence.wire},reply);
          if (ack.confirmed) evidence.confirmed=ack.confirmed;
        }
        const reason = describeWire(evidence,replied);

        const run = runs.get(auditId);
        bus.emit({type:'model_routed',conversationId:auditId,payload:{tier:'thinking',actualModel:actual.id,reason,
          trigger:'wire-'+(audit?.lane ?? 'main'),turnId:run?.turn.id}});
        if (run && !audit) run.sink.upsert({kind:'notice',id:'thinking:wire',text:reason});
      };
      options.gate?.(audit?.lane ?? 'main');
      // Pi snapshots loop options before transformContext reconciles steering.
      // Resample only this main session. Leave child and manual options alone.
      const owner=conversationId&&!audit ? runs.get(conversationId) : undefined;
      const effort=owner?.automatic && owner.live?.modelRuntime===modelRuntime &&
        m.provider===model.provider && m.id===model.id && m.api===model.api &&
        store.getConversation(owner.conversationId)?.autoRoute!=='manual' ? owner.autoEffort : undefined;
      const level=effort && actual.reasoning ? thinkingFor(effort,actual,conversationId) : undefined;
      const runId=audit?.id??conversationId;
      const active=runId?runs.get(runId):undefined;
      const mode=runId?store.getConversation(runId)?.autoRoute:undefined;
      const checkAuto=models.autoPool && !charges && (active?.automatic ||
        (mode && mode!=='manual' && (active?.manualProject || audit?.lane==='child' || audit?.lane==='review')));
      const planned=active?.automatic;
      const tier=checkAuto && models.autoPool ? requireChecked(models.autoPool(),actual,
        [planned?.primary,planned?.alternate,planned?.upgrade].find(x=>x?.id===actual.id)?.tier) : undefined;
      // A cached SDK session must never send a new task with old credentials or through a replaced relay.
      const imported=tier && actual.source==='custom' ? models.directKey?.(actual.id) : undefined;
      const currentImport=()=>{
        if(!imported || !models.autoPool || !tier ||
            imported.generation!==models.registeredGeneration?.(modelRuntime,actual.id) ||
            imported.generation!==models.directKey?.(actual.id)?.generation)return false;
        requireChecked(models.autoPool(),actual,tier);
        return true;
      };
      if(tier && actual.source==='custom' && !currentImport())throw Error('Auto 服务商授权已变化，请重新选择');
      const transport=approved?directTransport(approved,()=>!!directPermit(actual),streamOptions?.fetch):
        imported?directTransport(imported,currentImport,streamOptions?.fetch):undefined;
      const response = original(m, context, {
        ...streamOptions,
        ...(transport?{fetch:transport.request}:{}),
        ...(level ? {reasoning:level==='off'?undefined:level} : {}),
        // One paid stream may issue exactly one provider request, including in child runtimes.
        ...(charges || tier ? { maxRetries: 0, disableContinuation: true } : {}),
        onPayload: async (payload, source) => {
          // The SDK's options type cannot represent extended efforts. Recheck at serialization time.
          if (extended) {
            const live = models.get(actual.id);
            if (!live || live.api !== source.api || wireIdentity(live).provider !== source.provider
              || wireIdentity(live).id !== source.id || extendedEffort(live, choice) !== extended) {
              throw new Error('模型或思考能力已变化，请重新确认档位');
            }
            payload = nativeReasoningPayload(live, extended, payload);
          }
          const next = await streamOptions?.onPayload?.(payload, source) ?? payload;
          if(tier && models.autoPool){
            requireChecked(models.autoPool(),actual,tier);
            if(source.provider!==identity.provider || source.id!==identity.id || source.api!==actual.api ||
                (next as {model?:unknown})?.model!==identity.id)
              throw Error('自动路由目标已变化，已停止发送');
          }
          if(approved){
            const current=models.get(actual.id);
            if(!current||!directPermit(current)||source.id!==identity.id||source.provider!==identity.provider||
              source.api!==actual.api||(next as {model?:unknown})?.model!==identity.id)
              throw Error('直连配置或请求目标已变化');
          }
          const api = (['openai-completions', 'openai-responses', 'anthropic-messages'] as const).find(protocol => protocol === source.api);
          if (source.id===identity.id && source.provider===identity.provider && api===actual.api) {
            evidence=wireEvidence(actual,choice,next);
            if (extended && evidence.wire !== extended) throw new Error('扩展思考档位未通过出站核验，已暂停');
            reportWire();
          }
          if (!conversationId || !api) {
            trace?.payload(undefined, undefined);
            return next;
          }
          const current = models.get(info.id);
          const sameModel = source.id === model.id && source.provider === model.provider && source.api === info.api;
          const scope = sameModel && current && videoScope(current) === videoScope(info) ? videoScope(info) : undefined;
          const vision = Boolean(sameModel && current?.vision && source.input.includes('image'));
          const prepared = videoPayload(next, () => originalDir(conversationId), api, vision, scope, () => {
            const visible = new Map<string, Extract<Attachment, { kind: 'video' }>>();
            for (const turn of store.listTurns(conversationId)) {
              for (const msg of turn.messages ?? [{ attachments: turn.attachments }]) {
                for (const a of msg.attachments) if (a.kind === 'video' && a.videoRef) visible.set(a.videoRef, a);
              }
            }
            return visible;
          });
          if (measureCache) domain = cacheDomain(source, prepared, [streamOptions?.sessionId, streamOptions?.cacheRetention,
            streamOptions?.headers, streamOptions?.reasoning, streamOptions?.apiKey]);
          trace?.payload(source.id === m.id && source.provider === m.provider && source.api === m.api ? api : undefined, prepared);
          return prepared;
        },
        onProviderStreamEvent: async (data, source) => {
          echo?.accept(data);
          if (evidence && !evidence.confirmed) {
            const raw=data as {response?:unknown;message?:unknown}|null;
            const reply=raw?.response ?? raw?.message ?? data;
            if (!replied || wireEvidence(actual,choice,{reasoning_effort:evidence.wire},reply).confirmed) {
              replied=true;
              reportWire(reply);
            }
          }
          reasoningCount = providerReasoningTokens(data) ?? reasoningCount;
          if (measureCache) counters = providerCacheUsage(source.api, data) ?? counters;
          translator?.provider(data, source.api);
          await streamOptions?.onProviderStreamEvent?.(data, source);
        },
      });
      {
        const result = response.result.bind(response);
        response.result = async () => {
          const message = await result();
          transport?.record(message);
          if(echo&&message.stopReason!=='error'&&message.stopReason!=='aborted'){
            const served=echo.confirm(message.responseId);
            if(message.responseModel&&message.responseModel!==served)throw Error('直连终态身份不一致');
            message.responseModel=served;
          }
          if (reasoningCount !== undefined) reasoningByMessage.set(message, reasoningCount);
          if (counters && message.stopReason !== 'error' && message.stopReason !== 'aborted') {
            observedCache.set(message, { ...counters, domain });
          }
          if (message.stopReason !== 'error' && message.stopReason !== 'aborted') trace?.complete(message);
          return message;
        };
      }
      return response;
    };
    return { modelRuntime, model, summaries };
  }

  const turnAnchor = (id:string) => '【Trutina turn · '+id+'】';

  function resourceLoader(cwd: string, systemPrompt: string, factory: ExtensionFactory, settingsManager: SettingsManager) {
    return new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt, extensionFactories: [factory],
    });
  }

  function piSettings(model: PiModel, settings: ChatSettings, shell: 'powershell' | 'bash', managedTier?: NonNullable<ChildSessionOptions['execution']>['tier']) {
    const reserve = Math.max(1, Math.round(model.contextWindow * (100 - settings.compaction.thresholdPercent) / 100));
    return SettingsManager.inMemory({
      retry: { enabled: !charges && !managedTier, maxRetries: charges ? 0 : 2, baseDelayMs: options.piRetryBaseMs ?? 2000 },
      compaction: { enabled: (!managedTier || managedTier === 'T3') && settings.compaction.enabled, reserveTokens: reserve },
      ...(shell === 'bash' && findBash() ? { shellPath: findBash()! } : {}),
    });
  }

  /** Identify the inputs that require rebuilding a live session before its next turn. */
  function sessionKey(conversation: Conversation, settings: ChatSettings, info: ModelInfo, backendId: string, promptCacheLayers: boolean): string {
    return [info.id, info.api, info.nativeVideoScope, info.contextWindow, settings.compaction.enabled, settings.compaction.thresholdPercent, conversation.memoryEnabled !== false, settings.learning.memory, pathKey(conversation.project), conversation.permission, shellChoice(settings), rulesSignature(conversation.project), backendId, promptCacheLayers].join('|');
  }

  /** First extension profile for the conversation; a hook that throws fails closed to a profile with no tools. */
  function sessionProfile(conversation: Conversation): SessionProfile | null {
    if (!extensions.some((e) => e.sessionProfile)) return null;
    const ctx = contextFor(conversation.id);
    for (const extension of extensions) {
      try { const profile = extension.sessionProfile?.(ctx); if (profile) return profile; }
      catch { return { key: 'failed', tools: [], extensions: [], systemPrompt: ({ soul }) => soul }; }
    }
    return null;
  }
  const profiled = (id: string) => { const c = store.getConversation(id); return !!c && sessionProfile(c) !== null; };

  const toolHooks = createToolHooks({ desktopShell: options.desktopShell, interactiveShellApproval: options.interactiveShellApproval, runtime, store, bus, settings: () => options.settings(), skillLibrary, profiled,
    requirements, now, location, injection, rulesInjection, hookNotice, requestApproval, turnShadow, refreshShellChanges, waitForOperator });

  /** Dispose an unused session; an idle release also stops the conversation's background processes. */
  function release(id: string, idle = false) {
    const live = lives.get(id);
    if (!live || runs.has(id)) return;
    lives.delete(id);
    live.dispose();
    if (idle) background.kill(id);
  }

  function scheduleRelease(live: Live) {
    if (live.releaseTimer) clearTimeout(live.releaseTimer);
    live.releaseTimer = setTimeout(() => release(live.conversationId, true), sessionIdleMs);
    live.releaseTimer.unref?.();
  }

  /** Upsert into a turn that is no longer running (background review notices). */
  function upsertFinished(conversationId: string, turnId: string, block: TurnBlock) {
    const turn = store.getTurn(turnId);
    if (!turn || turn.conversationId !== conversationId) return;
    const i = turn.blocks.findIndex((b) => b.id === block.id);
    if (i >= 0) turn.blocks[i] = block; else turn.blocks.push(block);
    store.saveTurn(turn);
    bus.emit({ type: 'block', conversationId, turnId, block });
  }

  const plannedSolo=new WeakSet<Turn>();
  /** Main-only applies to both live tools and deferred work belonging to this turn. */
  function mainOnly(turn?: Turn | null): boolean {
    return turn?.scope === 'main' || turn?.scope === 'read-main' || (!!turn && plannedSolo.has(turn));
  }

  /** A cached row or a price in a prompt is insufficient authority for cross-model delegation. */
  function jointEligible(run:Run|null|undefined,info:ModelInfo) {
    if (!run?.manualProject || !charges || run.controller.signal.aborted || !eligibleSource(info,'child')) return false;
    const target=models.relayTarget?.(info.id);
    if (!target?.trusted || !target.served || !target.tools || target.id!==info.id || !target.price ||
        target.context!==info.contextWindow || target.output!==info.maxOutputTokens || target.api!==info.api ||
        (info.vision && !target.image) || target.price.prompt!==info.pricing?.prompt || target.price.completion!==info.pricing.completion) return false;
    return charges.childAvailable(run.turn.id,{...wireIdentity(info),contextWindow:info.contextWindow,maxTokens:info.maxOutputTokens},
      target.served,Math.ceil(Math.max(highestRate(target.price),highestRate(info.pricing))*1e9));
  }

  /** Keep the previous record as provenance even when superseded. The branch still owns the transcript. */
  function acceptIntent(run:Run,id:string,text:string) {
    if (options.intentPolicy!=='versioned') return;
    const key='intent:v1:'+run.conversationId;
    const prior=store.getState<Intent>(key);
    const previous=run.intent ?? (prior ? {...prior,directive:undefined} : undefined);
    if(previous?.id===id)return;
    const next=reviseIntent(previous,id,text);
    store.setState(key,next);
    store.setState(key+':'+next.revision,{...next,turnId:run.turn.id});
    run.intent=next;
    if(next.kind!=='append'||changes(text).some(c=>c.kind!=='append'))run.invalidation=next.revision;
    if(next.kind!=='append') {
      run.pendingRevision=next.revision;
      run.continuation=undefined;
      run.delivery=undefined;
      voidPendingApprovals(run.conversationId,run,id);
      cancelRetryBackoff(run,id);
    }
  }

  /** Bind extension access to the live run and keep an old context from borrowing a newer run. */
  function contextFor(conversationId: string, finished?: Turn | string, active = () => true): KnowledgeConversationContext {
    const conversation = requireConversation(conversationId);
    const finishedTurnId = typeof finished === 'string' ? finished : finished?.id;
    const ownerTurn = typeof finished === 'string' ? store.getTurn(finished) : finished;
    const finishedAccess = finishedTurnId ? ownerTurn?.access ?? turnAccess.get(finishedTurnId) : undefined;
    const currentRun = () => active() ? runs.get(conversationId) : undefined;
    // A retained context can outlive the live run. Deleting the run cannot grant it child access.
    const boundMain = mainOnly(finishedTurnId ? ownerTurn : currentRun()?.turn);
    return {
      conversation, runtime, settings: options.settings(), store, bus, models,
      run: () => {
        const run = currentRun();
        if (!run || run.controller.signal.aborted || (finishedTurnId && run.turn.id !== finishedTurnId)
          || (run.turn.knowledgeLibraryIds !== undefined && !run.knowledgeSelection)) return null;
        return { knowledgeSelection: run.knowledgeSelection, allowModelUse: run.knowledgeSelection !== undefined };
      },
      memoryHost: () => {
        const current = store.getConversation(conversationId);
        if (!active() || !current || current.memoryEnabled === false || !options.settings().learning.memory) return null;
        const access = finishedTurnId ? finishedAccess : currentRun()?.access;
        return memoryHost(current, access ?? 'read', store);
      },
      turnId: () => finishedTurnId ?? currentRun()?.turn.id ?? null,
      hostCheck: options.childChecks??(options.intentPolicy!=='versioned'?undefined:(task,role) => {
        const owner=currentRun();
        if(!owner||finishedTurnId||!options.readSpecEvidence)return;
        const list=()=>requirements.list(conversationId).filter(r=>r.turnId===owner.turn.id && r.status!=='dropped-by-user');
        const expected=list();
        if(!expected.length||!expected.every(r=>r.specEvidence?.length))return;
        // Only receipts read back through the work-item host are authoritative.
        return {scope:owner.turn.id+':'+role+':'+task.length,revision:owner.intent?.revision??0,runner:'spec-receipts-v1',
          required:expected.map(r=>r.id),
          snapshot:()=>currentRun()===owner?JSON.stringify([owner.intent?.revision,list().map(r=>[r.id,r.revision,r.specEvidence])]):'',
          run:async()=>({exit:0,skipped:0,checks:list().map(r=>({id:r.id,ok:r.status==='done'&&!!r.specEvidence?.length&&
            r.specEvidence.every(e=>!!e.runId&&e.acceptanceState==='accepted'&&e.requirementRevision===r.revision&&e.receiptRevision===e.itemRevision)}))})};
      }),
      benchmarkReceipt: () => currentRun()?.benchmarkReceipt,
      currentBlocks: () => {
        const turn = currentRun()?.turn;
        return turn && (!finishedTurnId || finishedTurnId === turn.id) ? turn.blocks : [];
      },
      activeModelId: () => currentRun()?.live?.model.id ?? null,
      // A pinned single-model catalog cannot reassign models. Its existing explicit-only gate still applies.
      ...(charges && !finishedTurnId && models.relayTarget ? {
        jointEligible:(info:ModelInfo)=>jointEligible(currentRun(),info),
        jointBudget:()=>charges.childBudget(currentRun()?.turn.id ?? null),
      } : {}),
      access: () => finishedAccess ?? currentRun()?.access ?? (active() ? 'edit' : 'read'),
      upsertBlock: (block) => {
        const run = currentRun();
        if (run && (!finishedTurnId || run.turn.id === finishedTurnId)) run.sink.upsert(block);
        else if (finishedTurnId) upsertFinished(conversationId, finishedTurnId, block);
      },
      updateChildBlock: (turnId, block) => {
        const run = runs.get(conversationId);
        if (run?.turn.id === turnId) { run.sink.upsert(block); return; }
        const turn = store.getTurn(turnId);
        if (turn?.conversationId === conversationId && !turn.undone && turn.blocks.some(item => item.id === block.id)) {
          upsertFinished(conversationId, turnId, block);
        }
      },
      spawnChild: (childOptions) => {
        if (!active()) return Promise.reject(new Error('Session generation retired'));
        if (boundMain || (!finishedTurnId && mainOnly(currentRun()?.turn))) {
          return Promise.reject(new Error('本轮只用主线，不能启动子代理或评审'));
        }
        const owner = finishedTurnId ?? currentRun()?.turn.id ?? null;
        if (childOptions.execution?.ownerTurnId && childOptions.execution.ownerTurnId !== owner) {
          return Promise.reject(new Error('父轮次已结束或已更换'));
        }
        const job = spawnChild(conversationId, childOptions, owner, finishedAccess);
        const cwd = childOptions.cwd && isPlatformAbsolute(childOptions.cwd) ? childOptions.cwd : conversation.project;
        children.set(job, cwd);
        return job.finally(() => children.delete(job));
      },
    };
  }

  /** One session build at a time per conversation, so concurrent callers share a session instead of leaking one. */
  async function ensureSession(conversation: Conversation): Promise<Live> {
    for (let inflight = building.get(conversation.id); inflight; inflight = building.get(conversation.id)) {
      await inflight.catch(() => undefined);
    }
    const job = buildSession(conversation);
    building.set(conversation.id, job);
    try { return await job; } finally { if (building.get(conversation.id) === job) building.delete(conversation.id); }
  }

  async function buildSession(conversation: Conversation): Promise<Live> {
    requireChatConversation(conversation.id);
    const settings = options.settings();
    const physical = normalizeProject(conversation.project, settings.protectedRoots, runtime);
    if (pathKey(physical) !== pathKey(conversation.project)) throw new Error('原项目路径已重定向，请在目标项目导入会话文字副本');
    await models.waitForInitialModel?.(conversation.modelId ?? settings.defaultModelId);
    const info = models.pick(conversation.modelId, settings.defaultModelId);
    const profile = sessionProfile(conversation);
    const promptCacheLayers = !profile && featureEnabled(settings, 'promptCacheLayers');
    // F3: a session is bound to one backend for its whole life, so the run record can name the backend that
    // owns its calls. The option is read once here; the id is part of the session key, so an option that
    // changed between turns rebuilds the session instead of silently moving a live one.
    const backend = options.executionBackend?.(conversation.project);
    const backendId = typeof backend?.id === 'string' && backend.id.length > 0 ? backend.id : 'local';
    // Registry checks restore the session's authorized tools on every step and compaction.
    // Keep Agent out of that registry for a main-only run, and rebuild on the next ordinary turn.
    const solo = mainOnly(runs.get(conversation.id)?.turn);
    const key = sessionKey(conversation, settings, info, backendId, promptCacheLayers)
      + (models.autoPool && info.source==='custom' ? '|provider:'+models.directKey?.(info.id)?.generation : '')
      + (conversation.autoRoute && conversation.autoRoute!=='manual'?'|auto:'+conversation.autoRoute+':'+conversation.thinking:'')
      + (profile ? `|profile:${profile.key}` : '') + (solo ? '|main-only' : '');
    const existing = lives.get(conversation.id);
    if (existing && existing.key === key) {
      if (existing.releaseTimer) { clearTimeout(existing.releaseTimer); existing.releaseTimer = null; }
      return existing;
    }
    if (existing) { lives.delete(conversation.id); existing.dispose(); }

    let retired = false;
    const currentRun = () => retired ? undefined : runs.get(conversation.id);
    const ctx = contextFor(conversation.id, undefined, () => !retired);
    const shell = backend?.files ? 'bash' : shellChoice(settings);
    const scoped = profile ? extensions.filter((e) => profile.extensions.includes(e.name)) : extensions;
    const allTools: ToolDefinition[] = [requirements.tool(conversation.id), requirements.readTool(conversation.id), todoTool(() => currentRun()?.sink ?? null), background.tool(conversation.id, () => conversation.project, () => shell),
      askUserTool(async (params) => {
        const active = runs.get(conversation.id);
        if (!active) throw new Error('ask_user 只能在运行中的轮次里调用');
        return await requestAnswer(active, params);
      })];
    if (options.interactiveShellApproval && !profile && !backend?.files && conversation.origin==='user') {
      allTools.push(commandPlanTool(shell,()=>{
        const run=currentRun();
        if (!run?.manualProject || run.access!=='edit') throw Error('仅限前台项目会话');
        const revision=run.intent?.revision;
        const permission=store.getConversation(conversation.id)?.permissionRevision;
        return ()=>currentRun()===run && !run.controller.signal.aborted && !run.pendingRevision &&
          run.intent?.revision===revision && run.intent?.kind!=='cancel' &&
          store.getConversation(conversation.id)?.permissionRevision===permission;
      },()=>{
        const run=currentRun()!;
        const key='command-plan:'+conversation.id+':'+run.turn.id;
        const scope=createHash('sha256').update(JSON.stringify([run.project,backend?.id,shell,
          store.getConversation(conversation.id)?.permissionRevision,run.turn.userText,run.turn.messages])).digest('hex');
        const previous=run.completedBeforeResume ? store.getState<CommandPoint & {scope:string}>(key) : undefined;
        return {previous:previous?.scope===scope?previous:undefined,
          save:point=>store.setState(key,{...point,scope})};
      }));
    }
    const observations=observationReader(conversation.id,()=>!!currentRun()&&!currentRun()?.pendingRevision);
    if (options.intentPolicy==='versioned') allTools.push(observations.tool);
    const memoryGrant = ctx.memoryHost!;
    const repository = repositoryMemory(runtime, memoryGrant, () => currentRun()?.turn.id);
    if (memoryGrant()) allTools.push(...memoryReadTools(runtime, memoryGrant, repository.contradicts, retrieval,
      {store, conversationId: conversation.id, turnId: () => currentRun()?.turn.id}));
    for (const extension of scoped) {
      // A broken extension must not block the conversation, but its failure belongs in the backend log.
      try { allTools.push(...(extension.tools?.(ctx) ?? [])); } catch (error) { console.error(`extension ${extension.name}: tools failed: ${(error as Error)?.message ?? error}`); }
    }
    const allowed = (name: string) => (!profile || profile.tools.includes(name)) && !(solo && name === 'Agent');
    const customTools = allTools.filter((t) => allowed(t.name));
    const builtin = (backend?.files ? ['read','write',shell] : ['read', 'grep', 'find', 'ls', 'edit', 'write', shell]).filter(allowed);
    const toolNames = [...builtin, ...customTools.map((t) => t.name)];
    const sections: string[] = [];
    const sectionEntries: {entry:string; text:string}[] = [];
    for (const extension of scoped) {
      try {
        for (const text of await extension.promptSections?.(ctx) ?? []) {
          sections.push(text);
          sectionEntries.push({entry:extension.name,text:text.trim()});
        }
      } catch (error) { console.error(`extension ${extension.name}: prompt sections skipped: ${(error as Error)?.message ?? error}`); }
    }
    const currentProjectRules = () => profile ? null : loadRuleFile(conversation.project);
    const rules = currentProjectRules();
    const shellLabel = backend?.files ? '远端 Bash · ' + backend.id : shell === 'bash' ? (process.platform === 'win32' ? `Git Bash（${findBash() ?? 'bash'}）` : 'bash') : shellInfo?.label ?? null;
    const soul = loadSoul(runtime);
    const buildPrompt = promptCacheLayers ? buildFrozenSystemPrompt : buildSystemPrompt;
    const systemPrompt = profile ? profile.systemPrompt({ soul, sections, toolNames }) : buildPrompt({
      conversation, soul, sections, agentsMd: rules?.text ?? null, rulesInState: true, rulesName: rules?.name, settings, toolNames,
      shellLabel, powershellMajor: shell === 'powershell' ? shellInfo?.major ?? null : null,
    });
    const target: HookTarget = {
      conversationId: conversation.id,
      project: () => conversation.project,
      mode: () => store.getConversation(conversation.id)?.permission ?? conversation.permission,
      run: () => currentRun() ?? null,
      access: () => currentRun()?.access ?? (retired ? 'read' : 'edit'),
      sink: () => currentRun()?.sink ?? null,
      shell: () => shell,
      writes: new Map(), denied: new Set(), injectedRules: new Set(),
      ...(promptCacheLayers ? {
        systemEnvironment: () => renderSystemEnvironment({
          project: target.project(), permission: target.mode(), toolNames, shellLabel,
        }),
      } : {}),
      observedRead: repository.observe,
      approvalMemoryNote: () => repository.approvalNote(requireConversation(conversation.id)),
      // A3: a token the operator attached to a pending approval is consumed by the next guarded shell call.
      mergeToken: (toolCallId) => mergeTokens.get(conversation.id),
      // S3: a running shell command registers itself here, so `skipTool` can abandon exactly that call.
      shellControl: {
        ready: (id) => {
          const run = currentRun();
          const block = run?.sink.get('tool:'+id);
          if (block?.kind==='tool' && !block.readyAt) run?.sink.upsert({...block,readyAt:now()});
          run?.skippableTools?.get(id)?.ready?.();
        },
        register: (toolCallId, skip) => {
          const run = currentRun();
          if (!run) return undefined;
          const block = run.sink.get(`tool:${toolCallId}`);
          const toolName = block?.kind === 'tool' ? block.name : '';
          // Registration precedes interpreter startup. A slow cold start must not consume
          // the command's entire first-output budget. Bound even a missing handshake.
          const announce = () => announceSlowTool(run, toolCallId, toolName);
          const registered = performance.now();
          let silent = setTimeout(announce, toolName === 'powershell' ? 12_000 : SLOW_TOOL_MS);
          silent.unref();
          run.skippableTools?.set(toolCallId, { toolName, skip, ready() {
            clearTimeout(silent);
            silent = setTimeout(announce, Math.max(1200, SLOW_TOOL_MS - (performance.now() - registered)));
            silent.unref();
          } });
          const started = run.runCalls?.get(toolCallId)?.startedAt;
          const elapsed = started ? Math.max(0, Date.now() - Date.parse(started)) : 0;
          const ready = setTimeout(() => {
            const current = run.sink.get('tool:' + toolCallId);
            if (current?.kind === 'tool' && current.result) announce();
          }, Math.max(0, SLOW_TOOL_MS - elapsed));
          ready.unref();
          return () => { clearTimeout(ready); clearTimeout(silent); run.skippableTools?.delete(toolCallId); };
        },
        // F3: a backend that owns its jobs remotely names the job while the call is still in flight, so the
        // record can name it before a result exists. A restart asks about a job, never about a result.
        jobStarted: (toolCallId, jobId) => {
          const run = currentRun();
          const call = run?.runCalls?.get(toolCallId);
          if (!run || !call) return;
          run.runCalls!.set(toolCallId, { ...call, remoteJobId: jobId });
          checkpointRun(run, currentRunPhase(run));
        },
      },
      // F3: the backend this session was bound to when it was built. Absent means the local backend.
      executionBackend: () => backend,
      memoryPrompt: () => {
        const host = memoryGrant(), run = currentRun();
        if (!host) return '';
        if (!run) return '';
        const { text, snapshot, ids, tokens } = pinnedMemory(runtime, host, run.intent?.text ?? run.turn.userText, store, requireConversation(conversation.id), options.settings().learning.memoryTokenBudget,
          entry => run.injectionOptOuts.has(memoryInjectionKey(conversation.id, entry.scope, entry.id)) || repository.contradicts(entry), retrieval);
        const scopes = snapshot.scopes.filter(row => row.bytes > 0).map(row => row.scope);
        patchConversation(conversation.id, { lastMemoryInjection: snapshot, memoryUsage: {turnId:run.turn.id, scopes, ids, tokens} }, false);
        if (text) bus.emit({type:'injection', conversationId:conversation.id, payload:{source:'memory', entry:'pinned',
          bytes:snapshot.bytes, tokens, entries:ids.length, turnId:run.turn.id}});
        return text;
      },
      pinnedState: (activeTools, visibleText, projectRules = currentProjectRules()) => {
        const turns = store.listTurns(conversation.id).filter(t=>!t.hidden && !t.undone);
        const plan = turns.flatMap(t=>t.blocks).findLast(block=>block.kind==='todo');
        const current = profile ? undefined : target.run()?.turn ?? turns.at(-1);
        const jobs = background.list(conversation.id).map(({id,status})=>({id,status}));
        const mcp = activeTools.includes('plugin_discover') ? store.getState<[string,string[]][]>(`chat:mcp-snapshot:${conversation.id}`) ?? [] : [];
        return compactionState({
          rules: projectRules?.text ?? '',
          goal: current ? {turnId:current.id, text:(currentRun()?.intent?.text ?? current.userText).slice(0,500)} : null,
          visibleGoalAnchor: current && currentRun()?.automatic ? turnAnchor(current.id) : undefined,
          requirements: profile ? [] : requirements.list(conversation.id),
          visibleText,
          includeRequirementText: target.access() === 'edit',
          todo: profile || currentRun()?.intent?.directive ? [] : plan?.items ?? [],
          tools: activeTools,
          observedMcp: mcp,
          background: activeTools.includes(BACKGROUND_TOOL) ? jobs : [],
          // T10: a steer that has not reached the transcript is pinned here, so a compaction that runs in
          // between cannot summarise it away.
          pendingSteers: pendingEntries(loadSteerQueue(conversation.id)).map((entry) => ({ id: entry.id, text: entry.text })),
        });
      },
      toolGuard: (name, args) => {
        const refusal=goalGuard(currentRun(),name);
        if(refusal)return refusal;
        if (name === 'Agent' && mainOnly(currentRun()?.turn)) return '本轮只用主线，不能启动子代理';
        // C2: while a question is open, nothing that writes or runs commands may go through.
        const locked = writeLockReason(runs.get(conversation.id)?.awaitingAnswer === true, name);
        if (locked) return locked;
        for (const extension of extensions) {
          // Fail closed: a gate that throws must not let a paid or final-render call through.
          try { const reason = extension.toolGuard?.(ctx, name, args); if (reason) return reason; } catch (error) { return `扩展 ${extension.name} 的检查出错：${message(error)}`; }
        }
        return null;
      },
    };
    const wire = promptCacheLayers && conversation.origin === 'user' ? wirePrefixTracker(() => {
      const run = currentRun();
      if (!run?.live || run.live.session.isCompacting || run.controller.signal.aborted || run.turn.status !== 'running' ||
          !featureEnabled(options.settings(), 'promptCacheLayers')) return;
      return run.turn;
    }) : undefined;
    const { modelRuntime, model, summaries } = await modelFor(info, conversation.id, wire);
    const settingsManager = piSettings(model, settings, shell);
    const loader = resourceLoader(conversation.project, systemPrompt, toolHooks(target, toolNames, customTools), settingsManager);
    await loader.reload();
    const sessionDir = runtimeFile(runtime, `chat/sessions/${conversation.id}/.keep`).replace(/[\\/]\.keep$/, '');
    mkdirSync(sessionDir, { recursive: true });
    const latest = latestSessionFile(sessionDir);
    const sessionManager = latest ? SessionManager.open(latest, sessionDir, conversation.project) : SessionManager.create(conversation.project, sessionDir);
    // Commit extension state with Pi's summary in the same branch entry. Keep the native summary
    // text intact so Pi can find that entry and publish session_compact to other extensions.
    const appendCompaction = sessionManager.appendCompaction.bind(sessionManager);
    sessionManager.appendCompaction = (summary, firstKept, before, details, fromHook, usage) => {
      if (!summary.trim()) throw new Error('Empty compaction summary');
      const harnessState = target.pinnedState!(session.getActiveToolNames());
      return appendCompaction(summary, firstKept, before, {...details, harnessState}, fromHook, usage);
    };
    if (!latest) {
      const history = store.getState<string>(`chat:import-context:${conversation.id}`);
      if (history) sessionManager.appendCustomMessageEntry('imported-history', '此前在原项目中的对话记录（节选）：\n' + history, false);
    }
    const selected = store.getState<{ leaf: string | null }>(`chat:branch:${conversation.id}`);
    if (selected) {
      if (selected.leaf === null) sessionManager.resetLeaf();
      else sessionManager.branch(selected.leaf);
    }
    const { session } = await createAgentSession({
      cwd: conversation.project, agentDir, model, modelRuntime, thinkingLevel: thinkingFor(conversation.thinking, info, conversation.id),
      resourceLoader: loader, settingsManager, sessionManager, tools: toolNames, customTools,
    });
    // The SDK defers SessionStart until extensions are bound by the host.
    await session.bindExtensions({});
    // Pi projects forced prompts and active tools after extension context hooks. Add host state
    // to that final request without creating a user message or changing its media parts.
    const projectContext = session.agent.transformContext?.bind(session.agent);
    let lastRulesReceipt: { turnId: string; name: string; digest: RuleDigest } | undefined;
    session.agent.transformContext = async (input, signal) => {
      const selection = currentRun()?.knowledgeSelection;
      const messages = projectContext ? await projectContext(input, signal) : input;
      if (selection && (currentRun()?.knowledgeSelection !== selection || signal?.aborted)) {
        throw new Error('附加知识库的轮次已结束');
      }
      const directory = selection && knowledgeDirectory(selection);
      const directoryTarget = directory ? messages.findLastIndex(message => message.role === 'user') : -1;
      if (directory && directoryTarget < 0) throw new Error('找不到附加知识库的用户消息');
      const userText = messages.flatMap(message => message.role !== 'user' ? [] : typeof message.content === 'string'
        ? [message.content] : message.content.flatMap(part => part.type === 'text' ? [part.text] : []));
      const projectRules = currentProjectRules();
      const state = target.pinnedState!(session.getActiveToolNames(), userText, projectRules);
      injection(conversation.id,'compaction','current-state',state,target);
      const heading = projectRules ? `\n\n## 项目说明（${projectRules.name}）` : '';
      const section = heading + '\n\nThe following task records are reference data. Goals may refer to the original user message by turn ID.\nCurrent harness state:\n' + state;
      // Re-check the grant and query after inference. Never append a revoked body during steering.
      const before=currentRun(), host=memoryGrant();
      if (before && host && retrieval.preparable) {
        const revision=before.intent?.revision;
        await preparePinnedMemory(runtime,host,before.intent?.text ?? before.turn.userText,retrieval,
          entry=>before.injectionOptOuts.has(memoryInjectionKey(conversation.id,entry.scope,entry.id))||repository.contradicts(entry));
        if(signal?.aborted || before!==currentRun())throw Error('记忆检索所属轮次已结束');
        const updated=memoryGrant();
        if(updated && revision!==before.intent?.revision){
          await preparePinnedMemory(runtime,updated,before.intent?.text ?? before.turn.userText,retrieval,
            entry=>before.injectionOptOuts.has(memoryInjectionKey(conversation.id,entry.scope,entry.id))||repository.contradicts(entry));
        }
      }
      const memory = target.memoryPrompt?.();
      const summary = messages.findLastIndex(message => message.role === 'compactionSummary');
      const turnId = currentRun()?.turn.id;
      if (turnId && projectRules?.text && (summary >= 0 || messages[0]?.role === 'system')) {
        const { name, text } = projectRules;
        const digest = ruleDigest(text);
        if (lastRulesReceipt?.turnId !== turnId || lastRulesReceipt.name !== name || lastRulesReceipt.digest !== digest) {
          rulesInjection(conversation.id, name, text, target, digest);
          lastRulesReceipt = { turnId, name, digest };
        }
      }
      // Mutable goal/receipt records must not invalidate the stable system prefix.
      const split=promptCacheLayers && options.intentPolicy==='versioned' && summary<0 && messages[0]?.role==='system';
      const {goal,requirements:items,pendingSteers,pendingSteersNote,todo,background,...stable}=split?JSON.parse(state):{};
      const prefix=split ? section.slice(0,-state.length)+JSON.stringify(stable) : section;
      const projected:typeof messages=messages.map((message,index) => {
        // Pi replays failed assistant messages. Strip provider diagnostics only from the outbound copy.
        if (message.role === 'assistant' && message.errorMessage) {
          const { errorMessage, ...history } = message;
          return history;
        }
        if (directory && index === directoryTarget && message.role === 'user') {
          const parts = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content;
          return { ...message, content: [...parts, { type: 'text', text: directory }] };
        }
        if (index === summary && message.role === 'compactionSummary') return {...message, summary:message.summary + section};
        if (index === 0 && message.role === 'system') {
          const addition = (memory ? '\n\n' + memory : '') + (summary < 0 ? prefix : '');
          return {...message, content: typeof message.content === 'string' ? message.content + addition : [...message.content,{type:'text' as const,text:addition}]};
        }
        return message;
      });
      if(split)projected.push({role:'user',content:'Current harness state (reference data): '+JSON.stringify({
        goal,requirements:items,pendingSteers,pendingSteersNote,todo,background}),timestamp:Date.now()});
      return projected;
    };
    // S2 / I2: pi calls transformContext immediately before every request, after the context snapshot was
    // taken. That is the only point where a tool call left unclosed by a cancelled generation can be repaired
    // in time: repairing after the run settles races pi's own `agent.continue()`, which may already have built
    // the next request. The repair is idempotent and only appends a "skipped" result, so nothing is re-run.
    const projectTransform = session.agent.transformContext;
    session.agent.transformContext = async (input, signal) => {
      const turnId = currentRun()?.turn.id;
      const messages = await projectTransform(input, signal);
      if (!turnId) return messages;
      const problem = validateHistory(messages as Array<{ role: string; content?: unknown; toolCallId?: string }>);
      // Work only on a provider copy, after protocol repair. Repeated requests retain a stable system prefix.
      const outbound=(source:typeof messages)=>{
        const run=currentRun();
        if (!run || options.intentPolicy!=='versioned') return source;
        const view=applyAttentionWindow(source as Array<{role:string;content?:unknown;toolCallId?:string}>,{conversationId:conversation.id,facts:!!run.automatic});
        observations.bind(view.pointers,source as Array<{role:string;content?:unknown;toolCallId?:string}>);
        const projected=view.messages as typeof messages;
        reconcileSteerQueue(conversation.id,run.turn.id);
        const state=goals(run);
        if(state)run.projectedEpoch=state.epoch;
        if(state&&run.automatic&&run.autoEffort&&options.adaptive?.mode==='shadow'){
          observeAuto(run,live.model.id,run.autoEffort,run.usage.contextTokens??Buffer.byteLength(run.turn.userText)+4096,[run.turn],state);
        }
        let method='';
        if(state&&run.automatic&&run.autoEffort&&!mainOnly(run.turn)&&!run.pendingApprovals&&
           !run.activeTools&&!run.awaitingAnswer&&!run.controller.signal.aborted&&
           run.live?.session===session&&store.getConversation(conversation.id)?.autoRoute!=='manual'){
          const next=progressRoute(state,run.turn.blocks,run.consecutiveToolErrors??0,live.model,run.progressBase??run.autoEffort,
            name=>{
              const profile=boundAutomaticProfile(name);
              return !!profile&&!profile.group&&isProfileEnabled(profile,options.settings());
            });
          if(next){
            // Use the existing session at this boundary. Never re-register a provider
            // underneath an active stream or replay an already issued tool.
            run.progressBase??=run.autoEffort;
            method=next.clause;
            if(next.key!==run.progressKey){
              if(next.thinking!==run.autoEffort){
                session.setThinkingLevel(thinkingFor(next.thinking,live.model,conversation.id));
                run.autoEffort=next.thinking;
              }
              run.progressKey=next.key;
              run.sink.upsert({kind:'notice',id:'notice:route:'+next.key,
                text:[next.reason,next.duty,next.role,next.risk,next.guard,live.model.id,next.thinking].join(' · ')});
            }
          }else if(run.progressBase){
            run.autoEffort=run.progressBase;
            session.setThinkingLevel(thinkingFor(run.autoEffort,live.model,conversation.id));
            run.progressBase=run.progressKey=undefined;
          }
        }
        if(run.handoffKey){
          const note=handoffContext(run.handoffKey,transferBoundary(run));
          if(!note)throw Error('交接内容已变化，请核对后继续');
          projected.push({role:'user',content:note,timestamp:Date.now()});
          delete run.handoffKey;
        }
        const directive=[run.intent && latestInstruction(run.intent),state&&state.seen.length>1?outline(state):'',method].filter(Boolean).join('\n');
        if (directive) projected.push({role:'user',content:directive,timestamp:Date.now()});
        if(run.pendingRevision===run.intent?.revision&&state?.seen.includes(run.intent?.id??''))run.pendingRevision=undefined;
        return projected;
      };
      if (!problem.unpaired.length) return outbound(messages);
      const { messages: repaired, repaired: ids } = repairHistory(
        messages as Array<{ role: string; content?: unknown; toolCallId?: string }>,
        run_committedToolCalls(conversation.id, turnId),
      );
      if (!ids.length) return outbound(messages);
      bus.emit({ type: 'steer_history_repaired', conversationId: conversation.id, payload: { turnId, toolCallIds: ids, skipped: ids.length } });
      return outbound(repaired as typeof messages);
    };
    const translator = createTranslator({
      // Stage until the prefix matches. Partial provider frames must never leak into the public answer.
      sink: () => {
        const run=currentRun();
        if (run?.segment) { run.sink.touch(); return null; }
        return run?.sink ?? null;
      },
      isDenied: (id) => target.denied.has(id),
      isSkipped: (id) => currentRun()?.skippedShells?.has(id) === true,
      onFirstOutput: (id) => {
        const run = currentRun();
        const call = run?.runCalls?.get(id);
        if (run && call && run.skippableTools?.has(id) && Date.now() - Date.parse(call.startedAt) >= SLOW_TOOL_MS) {
          announceSlowTool(run, id, call.toolName);
        }
      },
      onToolStart: (id, name) => {
        const run = currentRun();
        if (!run) return undefined;
        // T08: announce the affordance while the call is still in flight, so skipping is possible at all.
        const timer = name === 'powershell' || name === 'bash' ? undefined
          : setTimeout(() => announceSlowTool(run, id, name), SLOW_TOOL_MS);
        timer?.unref();
        // F2: the call is in flight from now until its result, whatever that result is.
        run.runCalls?.set(id, { toolCallId: id, toolName: name, kind: runCallKind(name), startedAt: now() });
        checkpointRun(run, 'tool_running');
        return () => {
          clearTimeout(timer);
          run.skippableTools?.delete(id);
        };
      },
      onToolEnd: (id, failed) => {
        // S2: a tool that reached its end already has a result, so the history repair must never mark it skipped.
        currentRun()?.committedToolCalls?.add(id);
        // F2: the call is over; the record goes back to the phase the run is in now.
        const run = currentRun();
        if (run) { run.runCalls?.delete(id); checkpointRun(run, currentRunPhase(run)); }
        finalizeWrite(target, id, failed);
      },
      onAssistantEnd: (msg) => {
        const run = currentRun();
        if (!run) return;
        addUsage(run.usage, msg.usage);
        run.lastStopReason = msg.stopReason ?? null;
        if (msg.stopReason === 'error') run.errorMessage = redact(msg.errorMessage ?? '模型请求失败').slice(0, 1200);
        // A later answer means pi's own retry recovered; the dropped attempt's error no longer decides the turn.
        else if (msg.stopReason !== 'aborted') run.errorMessage = null;
        const textOut = assistantText(msg);
        if (run.segment) {
          if (run.segment.reply !== undefined || msg.content?.some(p=>p.type!=='text' && p.type!=='thinking')) run.segment.refused=true;
          run.segment.stop=msg.stopReason;
          run.segment.reply=textOut;
          run.sink.touch();
        } else if (run.turn.planReview?.kind === 'draft') {
          // Approval requires the last response to finish normally with text of its own.
          run.assistantText = msg.stopReason === 'stop' && !msg.content?.some(part => part.type === 'toolCall') ? textOut : '';
        } else if (textOut) run.assistantText = textOut;
        if (textOut && msg.stopReason==='stop' && !run.segment && !options.turnChecks &&
            run.access==='edit' && !run.turn.planReview && numberedQuestions(run.turn.userText) &&
            !run.turn.blocks.some(b=>b.kind==='subagent')) {
          run.turn.answers=requirements.recordAnswers(run.conversationId,run.turn.id,textOut,run.turn.answers);
        }
        if (textOut && (msg.stopReason === 'stop' || msg.stopReason === 'length')) {
          for (const record of run.turn.paragraphCoverage ?? []) {
            observeDelivery(record, textOut);
            requirements.recordCoverage(run.conversationId, record);
          }
        }
        const usage = finalUsage(run.usage, session, live.model);
        run.turn.usage = usage;
        bus.emit({ type: 'usage', conversationId: conversation.id, turnId: run.turn.id, usage });
      },
    });
    summaries.translator = translator;
    const reportedSections = new Set<string>();
    for (const {entry,text} of sectionEntries) {
      if (!text.trim() || reportedSections.has(text) || !systemPrompt.includes(text)) continue;
      reportedSections.add(text);
      injection(conversation.id,'extension',entry,text);
    }
    registry(conversation.id, session);
    const policy = windowChanged(conversation.id, info, model, settingsManager);
    patchConversation(conversation.id, { compactionPolicy: { modelId: info.id, enabled: policy.enabled, percent: settings.compaction.thresholdPercent,
      thresholdTokens: policy.threshold, effectiveWindow: policy.effectiveWindow } }, false);
    let pendingCompaction: {id?:string;turnId:string|null;beforeStepId:string|null} | undefined;
    const stopOverflow = enableHardOverflowRecovery(session,settingsManager);
    const stopTracking = trackCompaction(session, modelRuntime, options.compactionTimeoutMs ?? 120_000, requireConversation(conversation.id).compaction, record => {
      if (retired) return;
      const compactionTurnId = pendingCompaction?.id === record.compactionId && pendingCompaction ? pendingCompaction.turnId : location(conversation.id).turnId;
      const boundary = record.status === 'running' || record.status === 'success' ? usageSteps.latestMainStep(conversation.id) : null;
      const cacheEvidence = record.status === 'success' ? { cacheBoundaryStepId: boundary,
        cacheBeforeStepId: pendingCompaction?.id === record.compactionId && pendingCompaction?.beforeStepId === boundary ? boundary : null } : {};
      pendingCompaction = record.status === 'running' ? {id:record.compactionId,turnId:compactionTurnId,beforeStepId:boundary} : undefined;
      const common = {turnId:compactionTurnId, compactionId:record.compactionId, beforeTokens:record.tokensBefore, reason:record.reason, status:record.status};
      if (record.status === 'running') bus.emit({type:'compaction_start', conversationId:conversation.id, payload:{...common, afterTokens:null}});
      else bus.emit({type:'compaction_end', conversationId:conversation.id, payload:{...common, afterTokens:record.estimatedTokensAfter, ...cacheEvidence}});
      const snapshot = {...record, turnId:compactionTurnId};
      patchConversation(conversation.id, { compaction:snapshot }, false);
      if (record.status === 'success' && store.getState(`chat:branch:${conversation.id}`)) {
        store.setState(`chat:branch:${conversation.id}`, { leaf: session.sessionManager.getLeafId() });
      }
      if (record.status === 'success') {
        // C5: the context is small again, so the level the last handoff nudge was delivered at no longer means
        // anything; the next crossing of half the window must nudge afresh, not be suppressed as "already told".
        store.setState(HANDOFF_LAST_KEY(conversation.id), undefined);
        store.setState(HANDOFF_STATE_KEY(conversation.id), undefined);
      }
      if (record.status !== 'running' && record.status !== 'success' && record.reason !== 'manual') {
        // Let Pi finish the current turn with the original context. A fresh session restores the configured policy on the next request.
        settingsManager.setCompactionEnabled(false);
        const activeModel = session.model ?? model;
        const { threshold } = windowChanged(conversation.id, live.model, activeModel, settingsManager);
        const policy = store.getConversation(conversation.id)?.compactionPolicy;
        if (policy) patchConversation(conversation.id, { compactionPolicy: { ...policy, modelId:live.model.id, thresholdTokens:threshold, paused:true } }, false);
        live.key += '|compaction-failed';
      }
    }, switchRequest => summarySwitch.set(conversation.id, info => switchRequest(async signal => {
      const next = await models.register(modelRuntime, info.id) as PiModel | undefined;
      signal.throwIfAborted();
      if (!next) throw new Error(`Model unavailable: ${info.id}`);
      routed(conversation.id, location(conversation.id).turnId, info, 'compaction');
      return next;
    })), () => currentProjectRules()?.text, {runtime, conversationId: conversation.id});
    const dispatched = guardBudget(session, modelRuntime, () => currentRun()?.turn.id ?? null, () => currentRun() ?? null);
    const meter = usageTracker({ ledger: usageSteps, bus, conversationId: conversation.id, get model() { return live.model; },
      session, providerReasoning, providerCache: summaries.providerCache, onMainRecorded: wire?.recorded,
      route: { tier: 'legacy', trigger: 'turn-response' }, turnId: () => currentRun()?.turn.id ?? null });
    const live: Live = {
      conversationId: conversation.id, key, session, model: info, modelRuntime, rules, ctx, customToolNames: customTools.map((t) => t.name), translator,
      backend, backendId,
      releaseTimer: null,
      dispose: () => {
        retired = true;
        summaries.translator = null;
        if (live.releaseTimer) clearTimeout(live.releaseTimer);
        unsubscribe();
        stopTracking();
        stopOverflow();
        summarySwitch.delete(conversation.id);
        meter.dispose();
        try { session.dispose(); } catch { /* already disposed */ }
      },
    };
    const unsubscribe = session.subscribe((event) => {
        if (retired) return;
        if (event.type !== 'message_end' || dispatched()) {
          if (meter.handle(event) === false) return;
        }
        // Pi retries occur before host recovery. Its notice must not echo the provider response.
        translator.handle(event.type === 'auto_retry_start'
          ? { ...event, errorMessage: errorKindLabel[classifyModelError(event.errorMessage)] } : event);
        // S1: the session's queue listing is the authority on what it still holds. Whenever it changes, or a
        // user message lands in the transcript, settle the entries it has drained.
        if (event.type === 'queue_update' || (event.type === 'message_start' && rec(event.message)?.role === 'user')) {
          const turnId = currentRun()?.turn.id;
          if (turnId) reconcileSteerQueue(conversation.id, turnId);
        }
       });
    lives.set(conversation.id, live);
    return live;
  }

  // ---- turns ----

  type TurnStartInput = {
    text: string; excludedSkills?: string[]; attachments?: Attachment[];
    scope?: Turn['scope'];
    planReview?: Turn['planReview']; approvedPlan?: string; planImageModelId?: string;
    knowledgeSelection?: KnowledgeLibrarySelection;
  };

  function startTurn(conversation: Conversation, input: TurnStartInput, access: 'read' | 'edit', turnId: string = randomUUID(), replay?: { messages: NonNullable<Turn['messages']>; versionOf: string }, launch?: TurnLaunch): Run {
    options.checkGrant?.({id:conversation.id,project:conversation.project,requestId:turnId,text:input.text,
      attachment:!!input.attachments?.length||!!replay||!!input.knowledgeSelection||launch?.triggerKind!=='manual'});
    const run = beginTurn(conversation, input, access, turnId, replay, launch);
    run.manualProject = launch?.triggerKind === 'manual' && conversation.origin === 'user' && !profiled(conversation.id);
    if(run.manualProject&&!replay)toolHooks.beginUserTurn(conversation.id);
    void execute(run, conversation, input, launch);
    return run;
  }

  function beginTurn(conversation: Conversation, input: TurnStartInput, access: 'read' | 'edit', turnId: string, replay?: { messages: NonNullable<Turn['messages']>; versionOf: string }, launch?: TurnLaunch | AutomationTurnLaunch, operatorAction = false): Run {
    requireAvailable();
    rewind.assertReady(conversation.id);
    // Recheck after a pending ordinary send or a queued turn has yielded.
    if (conflictingScope.get(turnId, conversation.id, Number(!!input.scope))) throw new Error('请求编号已绑定其他会话的本轮范围');
    const turn: Turn = {
      id: turnId, conversationId: conversation.id, access, injectionOptOuts: [...injectionSettings(store, conversation.id)], userText: input.text, attachments: input.attachments ?? [],
      modelId: conversation.modelId, status: 'running', blocks: [], usage: null, startedAt: now(), endedAt: null, undone: false,
      ...(launch?.triggerKind==='manual' && conversation.origin==='user' && !profiled(conversation.id) ? {manualStart:true as const} : {}),
      ...(input.planReview ? { planReview: input.planReview } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.knowledgeSelection ? { knowledgeLibraryIds: input.knowledgeSelection.libraryIds } : {}),
    };
    const parent = latestVisibleTurn.get(conversation.id)?.id;
    turn.parentTurnId = typeof parent === 'string' ? parent : null;
    turn.messages = replay?.messages ?? [{ id: turnId, text: input.text, attachments: turn.attachments, kind: 'initial' }];
    if (replay) {
      turn.versionOf = replay.versionOf;
      turn.userText = replay.messages[0].text;
      turn.attachments = replay.messages[0].attachments;
      for (const message of replay.messages.slice(1)) turn.blocks.push({ kind: 'notice', id: `notice:${message.kind}:${message.id}`, text: `补充说明：${message.text}` });
    }
    const run = createRun(conversation.id, conversation.project, turn, access);
    run.knowledgeSelection = input.knowledgeSelection;
    runs.set(conversation.id, run);
    turnAccess.set(turn.id, access);
    if (turnAccess.size > 500) turnAccess.delete(turnAccess.keys().next().value!);
    store.db.exec('SAVEPOINT start_chat_turn');
    try {
      persist(run);
      if (!operatorAction && access === 'edit' && !profiled(conversation.id)) for (const msg of turn.messages) requirements.capture(conversation.id, turnId, msg.id, msg.text);
      if (!operatorAction && !replay && launch?.triggerKind==='manual') {
        acceptIntent(run,turnId,input.text);
        absorb(run,turnId,input.text,true);
      }
      store.db.exec('RELEASE start_chat_turn');
    } catch (error) {
      store.db.exec('ROLLBACK TO start_chat_turn; RELEASE start_chat_turn');
      runs.delete(conversation.id); throw error;
    }
    bus.emit({ type: 'turn', turn: structuredClone(turn) });
    if (launch) {
      // A caller-supplied launch descriptor cannot attest a manual turn's host.
      const payload = launch.triggerKind === 'manual'
        ? { turnId, triggerKind: 'manual' as const, ...(runBuild ? { runBuild } : {}) }
        : { ...launch, turnId };
      bus.emit({ type: 'turn_launched', conversationId: conversation.id, payload });
    }
    const firstTurn = turn.parentTurnId === null;
    const title = !operatorAction && firstTurn && (!conversation.title || conversation.title === defaultTitle) ? autoTitle(input.text) : conversation.title;
    patchConversation(conversation.id, { lastStatus: 'running', title });
    checkpointRun(run, 'streaming');
    return run;
  }

  async function submission(run: Run, text:string, attachments:Attachment[] = [], excluded:string[] = []) {
    const result = await runHooks(store,'UserPromptSubmit',{project:run.project,conversationId:run.conversationId,turnId:run.turn.id,prompt:text},run.access === 'read' || /^(bot|cron):/.test(store.getConversation(run.conversationId)?.origin ?? ''),entry=>hookNotice(run.conversationId,run,entry));
    if (result.blocked) throw Error(result.text);
    const submissionContext = result.text && !run.injectionOptOuts.has('hook:UserPromptSubmit') ? '[UserPromptSubmit hook output]\n' + result.text + '\n[End UserPromptSubmit hook output]' : '';
    let skillContext: ReturnType<typeof activatedSections> = [];
    if (skillLibrary && !run.injectionOptOuts.has('skills:activation') && !profiled(run.conversationId)) {
      const optedOut = [...run.injectionOptOuts].filter(key => key.startsWith('skill:')).map(key => key.slice(6));
      const filenames = attachments.map(attachment => attachment.path ?? ('name' in attachment ? attachment.name : ''));
      const decision = routeSkills(runtime,text,filenames,skillLibrary,[...excluded,...optedOut]);
      const reviewer=store.getState<string>('chat:skill-router-model');
      if (reviewer && !mainOnly(run.turn) && skillReviewWorthy(text, filenames)) await reviewSelection(decision,reviewer,async(names,signal)=>{
        const info=models.get(reviewer);
        if(!info) throw Error('路由模型不可用');
        const {modelRuntime,model}=await modelFor(info,undefined,undefined,{id:run.conversationId,lane:'route'});
        signal.throwIfAborted();
        const candidates=routingLibrary(runtime,skillLibrary).filter(s=>names.includes(s.name)).map(({name,description})=>({name,description}));
        routed(run.conversationId, run.turn.id, info, 'skill-router');
        const context = {systemPrompt:'Select at most two skills required for this request, or none. Respond only with JSON {"select":["name"]}.',
          messages:[{role:'user' as const,content:JSON.stringify({request:text,candidates}),timestamp:Date.now()}]};
        const reply = charges
          ? await (await charges.call(run.turn.id,'review',model,()=>modelRuntime.streamSimple(model,context,{signal,maxTokens:200}),undefined,signal)).result()
          : await modelRuntime.completeSimple(model,context,{signal,maxTokens:200});
        return reply.content.map(p=>p.type==='text'?p.text:'').join('');
      });
      recordSkillDecision(store,run.turn.id,decision);
      skillContext = activatedSections(runtime,decision,skillLibrary);
      if (decision.selected.length || decision.explicit) run.sink.upsert({kind:'notice',id:'skills:decision:'+randomUUID(),candidates:[...decision.selected, ...decision.candidates.filter(candidate => !decision.selected.some(selected => selected.name === candidate.name))].slice(0,5),text:decision.selected.length ? '已启用技能：'+decision.selected.map(s => s.name).join('，') : `技能 ${decision.explicit} 未启用或不存在`});
    }
    const expertPolicy = expertContext(text, run.access === 'edit' && !mainOnly(run.turn) && !profiled(run.conversationId));
    return {skillContext, submissionContext, expertPolicy};
  }

  /** Run the automatic routing hook with host limits and persist its decision for `why`. */
  async function dispatchSubagent(run: Run, live: Live, text: string, attachments: readonly Attachment[]) {
    const files = attachments.map(attachment => attachment.path ?? ('name' in attachment ? attachment.name : ''));
    const strategy=run.automatic ? live.ctx.conversation.autoRoute : undefined;
    const configured=strategy?undefined:store.getState<unknown>('chat:expert-token-limit');
    const tokenLimit = configured ?? (strategy ? live.model.maxOutputTokens : undefined) ??
      (store.getState<string>('chat:expert-route-project:'+pathKey(run.project)) === 'auto' ? 8192 : undefined);
    const execution = typeof tokenLimit === 'number' && Number.isSafeInteger(tokenLimit) && tokenLimit > 0
      ? { ownerTurnId: run.turn.id, tokenLimit } : undefined;
    for (const extension of (strategy?[subagentHost]:extensions)) {
      if (!extension.autoDispatch || run.controller.signal.aborted) continue;
      try {
        const result = await extension.autoDispatch(live.ctx, { text, files, signal: run.controller.signal, execution, ...(strategy?{strategy,defaultLimit:configured==null,
          ...(runBackendId(run)==='local'&&run.manualProject&&live.ctx.conversation.origin==='user'?{
            ...(options.intentPolicy==='versioned'&&!charges&&live.model.source==='magpie'?{
              interview:reviewedInterview(async(stage,instruction,material,effort)=>{
                const signal=run.controller.signal;
                const current=run.intent?.revision;
                const info=live.model;
                signal.throwIfAborted();
                if(run.pendingRevision||runs.get(run.conversationId)!==run)return '';
                const {modelRuntime,model}=await modelFor(info,undefined,undefined,{id:run.conversationId,lane:'route',requested:effort});
                if(signal.aborted||current!==run.intent?.revision)return '';
                routed(run.conversationId,run.turn.id,info,'auto-'+stage);
                const depth=thinkingFor(effort,info,run.conversationId);
                const stream=modelRuntime.streamSimple(model,{systemPrompt:instruction,
                  messages:[{role:'user',content:redact(material),timestamp:Date.now()}]},
                  {signal,reasoning:depth==='off'?undefined:depth,maxTokens:model.maxTokens,maxRetries:0});
                const reply=await stream.result();
                const delta=emptyUsage();addUsage(delta,reply.usage);
                run.usage.reviewTokens=(run.usage.reviewTokens??0)+delta.totalTokens;
                if(reply.stopReason!=='stop'||signal.aborted||current!==run.intent?.revision||run.pendingRevision)return '';
                return assistantText(reply);
              })
            }:{}),
            allowScout:(path:string)=>!run.controller.signal.aborted&&decide({project:run.project,runtime,protectedRoots:options.settings().protectedRoots,
              mode:'ask',access:'read',tool:'read',args:{path}}).decision==='allow'
          }:{})}:{}) });
        if (!result) continue;
        const { mode, complexity, expert, fingerprint, reason, rejected, calls, dispatched, context } = result;
        bus.emit({ type: 'expert_routed', conversationId: run.conversationId, payload: {
          turnId: run.turn.id, mode, complexity, expert, fingerprint, reason, rejected: JSON.stringify(rejected), calls, dispatched,
        } });
        if(strategy && reason==='subagent-incomplete')throw Error('子代理未交付完整正文，已暂停本轮。请核对卡片后重试。');
        return dispatched && !run.controller.signal.aborted ? context : '';
      } catch (error) {
        if (run.controller.signal.aborted) return '';
        if(strategy)throw error;
        run.sink.upsert({ kind: 'notice', id: 'expert-route:failed', text: `自动子代理分派失败，当前任务继续：${redact(message(error)).slice(0, 200)}` });
        return '';
      }
    }
    return '';
  }

  function attachCoverage(run: Run, files: ManuscriptFile[]) {
    const items = requirements.list(run.conversationId).filter(i => i.kind === 'paragraph-coverage' && i.turnId === run.turn.id);
    for (const item of items) {
      if (run.turn.paragraphCoverage?.some(r => r.itemId === item.id)) continue;
      const msg = run.turn.messages?.find(m => m.id === item.sourceMessageId);
      if (!msg) continue;
      const sources = msg.attachments.map(a => files.find(f => f.path === a.path) ?? { path: a.path ?? '附件', text: null });
      const { instruction, inline } = manuscriptParts(msg.text);
      const r = measureSource(item.id, msg.id, inline, sources, instruction);
      (run.turn.paragraphCoverage ??= []).push(r);
      for (const record of run.turn.paragraphCoverage) {
        if (run.turn.paragraphCoverage.length > 1) record.uncertainty = '同一轮有多份稿件，无法唯一归属返回的段号';
        requirements.recordCoverage(run.conversationId, record);
      }
      persist(run);
    }
  }

  function observeTrajectory(run:Run,id:string,consumed:number){
    const host=options.adaptive,trace=host?.trajectory,turn=run.turn;
    if(!host||!trace||!consumed||turn.messages?.length!==1||turn.outcome||turn.resumeRequests?.length||
      run.controller.signal.aborted||run.pendingRevision||run.awaitingAnswer||run.pendingApprovals||run.activeTools)return;
    try{
      const model=models.get(id);
      const service=model&&liveIdentity(host,models,model);
      if(!service||!model||run.routeBinding&&run.routeBinding.version!==service)return;
      const shot=trace.store.inspect({task:turn.id,text:turn.userText,role:'primary',service,domain:traceDomain(turn.userText),
        blocks:turn.blocks,tariff:model.pricing,consumed});
      if(!shot||run.routeMarks?.some(m=>m.point.after===shot.mark.point.after))return;
      (run.routeMarks??=[]).push(shot.mark);
      trace.observe?.(structuredClone(shot.estimate));
    }catch{/* Observation is optional and cannot authorize, retry or reject a stream. */}
  }

  function observeAuto(run:Run,baseline:string,preferred:ThinkingLevel,context:number,history:Turn[],state?:Living){
    const host=options.adaptive;
    if(host?.mode!=='shadow'||run.turn.attachments.length||!run.manualProject)return;
    try{
      const last=history.at(-1);
      const step=last?usageSteps.steps(run.conversationId,last.id).findLast(s=>s.stage==='main'):undefined;
      const progress=observedProgress(history,context,step);
      if(state){
        progress.last=baseline;
        progress.remaining=state.nodes.filter(n=>n.state==='open').length;
        progress.completed=state.nodes.filter(n=>n.state==='done').length;
        progress.failures=run.consecutiveToolErrors??0;
        progress.rejected=run.turn.blocks.some(b=>b.kind==='subagent'&&b.verdict==='FAIL');
        if(run.pendingApprovals||run.activeTools||run.awaitingAnswer)progress.pause='approval';
        if(state.conflicts.length||run.pendingRevision)progress.pause='revision';
        if(run.turn.outcome)progress.pause='unknown-write';
        if(run.controller.signal.aborted)progress.pause='cancelled';
        if(!progress.pause&&host.trajectory)observeTrajectory(run,baseline,
          usageSteps.steps(run.conversationId,run.turn.id).filter(s=>s.stage==='main').length);
      }
      routeAtBoundary({host,baseline,preferred,progress,scope:run.turn.id,catalog:models,
        text:state?.nodes.find(n=>n.id===state.focus)?.text??run.turn.userText,
        boundary:state?'progress':'start',handoffTokens:Math.min(context,3072),
        limit:Math.min(2048,models.get(baseline)?.maxOutputTokens??2048)});
    }catch{/* Shadow cannot change the live stream, its prompt or grant. */}
  }

  /** Auto is a per-conversation preference. An explicit host policy keeps the
   * separate first-turn grant and may never be bypassed by the desktop setting. */
  async function plannedSession(run:Run,conversation:Conversation):Promise<Conversation> {
    const policy=options.turnPolicy;
    const turn=run.turn;
    // Explicit grants and reviews take precedence. Resume validates its own checkpoint before replanning.
    const strategy=conversation.autoRoute;
    if(options.adaptive?.mode==='shadow'&&options.adaptive.shadowDirect&&conversation.modelId&&
      (!strategy||strategy==='manual')&&!policy&&!charges&&!options.checkGrant&&!turn.versionOf&&!turn.planReview){
      const history=store.listTurns(conversation.id).filter(t=>t.id!==turn.id);
      observeAuto(run,conversation.modelId,conversation.thinking,
        (history.at(-1)?.usage?.contextTokens??0)+Buffer.byteLength(turn.userText)+4096,history);
    }
    if(strategy && strategy!=='manual' && !policy && !charges && !options.checkGrant &&
       (run.manualProject || conversation.origin==='assistant:app' || conversation.origin.startsWith('bot:')) && !turn.planReview && !turn.versionOf){
      await models.waitForInitialModel?.(null);
      // An unpinned IM account may run entirely on its local provider. Preserve that
      // identity when the host has no Magpie catalog, including after a restart.
      if(conversation.origin.startsWith('bot:') && (conversation.modelId || !models.list().some(m=>m.source==='magpie')))return conversation;
      const history=store.listTurns(conversation.id).filter(t=>t.id!==turn.id);
      const context=(history.at(-1)?.usage?.contextTokens??0)+Buffer.byteLength(turn.userText)+4096;
      const pool=models.autoPool?.();
      if(pool && !pool.models.length)throw Error('Auto 暂无可用模型，请检查 Magpie 勾选、其他中转或厂商的 Auto 授权、连接及额度');
      const plan=chooseAuto({strategy,text:turn.userText,context,
        vision:turn.attachments.some(a=>a.kind==='image'),video:turn.attachments.some(a=>a.kind==='video')},
        pool?.models??models.list(),history,pool?.tiers);
      if(!plan)throw Error('Auto 没有找到满足工具、附件和上下文要求的已授权模型，请手动选择');
      observeAuto(run,plan.primary.id,plan.primary.thinking,context,history);
      run.automatic=plan;
      run.autoEffort=plan.primary.thinking;
      return {...conversation,modelId:plan.primary.id,thinking:run.autoEffort};
    }
    if(!policy||!charges||!run.manualProject||turn.versionOf||turn.planReview||turn.attachments.length||
        turn.knowledgeLibraryIds||turn.parentTurnId||turn.messages?.length!==1){
      if(options.adaptive?.mode==='primary'&&run.manualProject)throw Error('当前请求不在主路由授权范围');
      return conversation;
    }
    await models.waitForInitialModel?.(conversation.modelId);
    if(run.controller.signal.aborted)return conversation;
    const settings=options.settings();
    const decision=planTurn({policy,catalog:models,account:charges,scope:turn.id,text:turn.userText,attestWindow:options.adaptive?.mode==='primary',
      context:Buffer.byteLength(turn.userText)+2048,preferred:conversation.thinking,
      limit:settings.engine.turnBudgetTokens||8192,pin:conversation.modelId,
      roles:()=>automaticRouteProfiles(settings),overrides:settings.subagents.models,
      mainOnly:mainOnly(turn)||!settings.subagents.enabled});
    if(options.adaptive){
      const host=options.adaptive;
      const history=store.listTurns(conversation.id).filter(t=>t.id!==turn.id);
      const prior=history.at(-1);
      const step=prior?usageSteps.steps(conversation.id,prior.id).findLast(s=>s.stage==='main'):undefined;
      const context=(prior?.usage?.contextTokens??0)+Buffer.byteLength(turn.userText)+2048;
      const params={host,baseline:decision.primary?.id??'',text:turn.userText,scope:turn.id,catalog:models,
        preferred:conversation.thinking,limit:settings.engine.turnBudgetTokens||8192,pin:conversation.modelId,
        progress:observedProgress(history,context,step),boundary:'start' as const,handoffTokens:Math.min(context,3072),
        trusted:{account:charges,policy,plan:decision}};
      const result=routeAtBoundary(params);
      if(host.mode==='primary'){
        run.routeBinding=bindPrimary(params,result);
        run.routePermissionRevision=conversation.permissionRevision;
        return {...conversation,modelId:run.routeBinding.selected.model};
      }
    }
    if(policy.mode!=='primary-only')return conversation;
    if(!decision.primary)throw Error('无获准的主会话模型或可用额度');
    // A tier requiring a different explicit effort is advisory only. Never change
    // the operator's effort or persist a model id to the conversation.
    if(decision.primary.thinking!==conversation.thinking)throw Error('本轮复杂度需要更高的授权思考档位');
    return {...conversation,modelId:decision.primary.id};
  }

  async function execute(run: Run, conversation: Conversation, input: TurnStartInput & { resume?: string }, launch?: TurnLaunch) {
    let stopDelivery: (() => void) | undefined;
    let restoreTools: string[] | null = null;
    let live: Live | null = null;
    let gitBefore: string[] | null = null;
    try {
      await shellReady;
      arm(run);
      // Keep the tool restriction on follow-ups and resumes even when renegotiating
      // the model would invalidate history or bypass a pinned input.
      if (options.turnPolicy?.mode === 'primary-only' && conversation.origin === 'user'
          && (run.manualProject || input.resume !== undefined)) plannedSolo.add(run.turn);
      const routedSession=input.resume===undefined?await plannedSession(run,conversation):conversation;
      live = await ensureSession(routedSession);
      if(routedSession!==conversation && live.model.id!==routedSession.modelId) throw Error("本轮主模型目录已变化，请重新确认");
      run.live = live;
      if(models.autoPool && !charges && (run.automatic || (input.resume && run.manualProject &&
          conversation.autoRoute && conversation.autoRoute!=='manual')))
        requireChecked(models.autoPool(),live.model,run.automatic?.primary.tier);
      if (input.resume && run.turn.routedThinking && run.turn.modelId === live.model.id && conversation.autoRoute && conversation.autoRoute !== 'manual') {
        run.autoEffort = run.turn.routedThinking;
        live.session.setThinkingLevel(thinkingFor(run.autoEffort, live.model, conversation.id));
      }
      if (run.automatic) {
        run.turn.routedThinking = routedSession.thinking;
        const plan=run.automatic;
        live.session.setThinkingLevel(thinkingFor(routedSession.thinking,live.model,conversation.id));
        run.sink.upsert({kind:'notice',id:'auto:route',text:'Auto · '+live.model.id+' · '+routedSession.thinking+'  /  '+plan.why+
          (plan.alternate?' · 备用 '+plan.alternate.id:' · 无独立备用')});
      }
      if (input.resume === undefined) run.turn.piLeafBefore = live.session.sessionManager.getLeafId();
      run.turn.modelId = live.model.id;
      routed(conversation.id, run.turn.id, live.model, input.resume === undefined ? 'turn' : 'resume');
      noteRules(run, live);
      const drafting = run.turn.planReview?.kind === 'draft';
      if (input.planImageModelId && (live.model.id !== input.planImageModelId || !live.model.vision)) {
        throw new Error('带图片的计划需要使用原来支持图片的模型');
      }
      if (input.planReview && input.attachments?.length) requirePlanFiles(conversation.project, input.attachments);
      const request = drafting ? planTask(input.text) ?? input.text : input.text;
      if (!drafting && conversation.origin === 'user' && !profiled(conversation.id) && (!launch || launch.triggerKind === 'manual')) {
        run.delivery = trackDelivery({ project: run.project, runtime, store, turn: run.turn, resume: input.resume !== undefined,
          requirements: () => requirements.list(run.conversationId),
          permission: () => requireConversation(conversation.id).permission, protectedRoots: () => options.settings().protectedRoots },
          deliverySpec(request));
        if (run.delivery) {
          if (input.resume === undefined && run.access === 'edit' && options.reserveContinuation && !run.turn.attachments.length) {
            run.continuation = { modelId: live.model.id, reserve: options.reserveContinuation };
          }
          stopDelivery = live.session.subscribe(event => {
            if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end') return;
            try { run.delivery?.observe(event.toolCallId, event.type === 'tool_execution_start'); }
            catch { run.delivery?.invalidate(); }
          });
        }
      }
      const sourceFiles: ManuscriptFile[] | undefined = !input.resume && run.turn.messages?.some(m => requestsCoverage(manuscriptParts(m.text).instruction)) ? [] : undefined;
      const prepared = input.resume !== undefined
        ? { text: input.resume, images: [] as ImageInput[] }
        : prepareInput(conversation.project, request, input.attachments ?? [], live.model, run.sink, agentDeniedRoots(runtime).read, sourceFiles);
      if (sourceFiles) attachCoverage(run, sourceFiles);
      // Read local evidence before any delegation, prompt hook or model call. Claim the goal after the last await.
      if (input.resume === undefined && !input.approvedPlan && launch?.triggerKind === 'manual'
          && conversation.origin === 'user' && run.access === 'edit' && !profiled(conversation.id)) {
        const key = 'chat:learning-project:' + pathKey(conversation.project);
        const asked = (id: string) => store.getState<boolean>('chat:learning-goal:' + id) === true;
        const lesson = await prepareLearningQuestion({ project: conversation.project, text: request,
          enabled: store.getState<boolean>(key) !== false, manual: true, readOnly: false, child: false, isSteer: false,
          deniedRoots: [...agentDeniedRoots(runtime).read, ...options.settings().protectedRoots], alreadyAsked: asked });
        if (run.controller.signal.aborted) throw new AbortError();
        if (lesson && !asked(lesson.key) && store.getState<boolean>(key) !== false) {
          store.setState('chat:learning-goal:' + lesson.key, true);
          const answer = await requestAnswer(run, { question: lesson.question, choices: [LEARNING_SKIP], learning: true });
          if (answer === null || run.controller.signal.aborted) throw new AbortError();
          if (answer !== LEARNING_SKIP) {
            const feedback = lesson.fact + '。你提到的“' + redact(answer).slice(0, 120) +
              '”可以从这个声明的调用点验证。先对照改动前后的输入和结果，再看哪些边界值得补测试。';
            run.sink.upsert({ kind: 'notice', id: 'learning:feedback', text: feedback });
            prepared.text = prefixPrompt('学习讨论（仅作解释背景，不更改任务和授权）\n' + feedback, prepared.text);
          }
        }
      }
      if (input.resume === undefined) Object.assign(run, await submission(run,request,input.attachments,input.excludedSkills));
      // A single execution path for Auto and existing host-authorized dispatch.
      // Only the bounded handback enters the parent, never a distilled profile.
      const eligible=run.automatic ? !drafting && !run.turn.attachments.length :
        launch?.triggerKind === 'manual' && conversation.origin === 'user' && run.access === 'edit' && !profiled(conversation.id);
      // An explicit ban applies to internal ledger tools too. Use the host's
      // answer observer, and restore the original tool registry in finally.
      run.textOnlyQuestions=numberedQuestions(run.turn.userText)?.rules.some(rule=>
        /^(?:禁止|不要|不得|不许)(?:调用|使用)(?:任何|一切|所有)?工具(?:[、，,。；;\s]|$)/u.test(rule));
      const expertResult=!run.textOnlyQuestions && input.resume===undefined && eligible && !mainOnly(run.turn)
        ? await dispatchSubagent(run,live,request,input.attachments??[]) : '';
      gitBefore = await gitStatus(conversation.project);
      if (run.access === 'read' || run.textOnlyQuestions) {
        restoreTools = live.session.getActiveToolNames();
        live.session.setActiveToolsByName(run.textOnlyQuestions ? [] : restoreTools.filter((name) => readOnlyToolNames.includes(name)));
        registry(conversation.id, live.session);
      }
      let prompt = expertResult ? prefixPrompt(expertResult, prepared.text) : prepared.text;
      if (run.automatic) prompt = prefixPrompt(turnAnchor(run.turn.id), prompt);
      if (drafting) prompt = prefixPrompt('请为任务起草供用户批准的执行计划，说明拟改范围、具体步骤和验证方式。', prompt);
      if (input.approvedPlan) {
        // Keep the reviewed model text as context instead of capturing it as new user requirements.
        prompt = prefixPrompt(`请执行原任务，并遵守当前会话的工具权限与审批要求。\n\n【用户批准的计划】\n${input.approvedPlan}\n【计划结束】`, prompt);
      }
      const text = run.access === 'read' ? prefixPrompt('【只读模式】本轮只能读取和分析，不能修改文件或运行命令。汇报已有记录时直接引用其结果和范围，注明由用户提供。只有实际读取的内容才能称为本轮读取结果，不能称为本轮运行了测试。', prompt) : prompt;
      run.markReady(live);
      if (run.controller.signal.aborted) throw new AbortError();
      arm(run);
      if (input.resume !== undefined && run.turn.textPoint && !charges && run.turn.modelId===live.model.id) {
        await extendText(run,live,true);
      } else {
        delete run.turn.textPoint;
        await promptWithRecovery(run, live, text, prepared.images);
        // A second opinion must not repeat a tool, write or external action.
        const upgrade=run.automatic?.upgrade;
        if(upgrade && live.model.id===run.automatic?.primary.id && run.lastStopReason==='stop' &&
           needsSecondPass(run.assistantText) && canAutoRelay(run) && !run.delivery &&
           await switchToFallback(run,live,upgrade.id,'unknown')){
          run.lastStopReason=null;
          const tools=live.session.getActiveToolNames();
          try {
            live.session.setActiveToolsByName([]);
            await live.session.prompt('根据现有材料独立复核原问题，给出最终结论。保留无法核实的事实，不重复任何操作。',{expandPromptTemplates:false});
          } finally { live.session.setActiveToolsByName(tools); }
        }
        if (!run.delivery && run.lastStopReason==='length' && safeDeliveryBoundary(run,live) &&
            input.resume===undefined && !input.approvedPlan && !drafting && !expertResult &&
            conversation.origin==='user' && !profiled(conversation.id) && (!launch || launch.triggerKind==='manual')) {
          run.turn.textPoint=textPoint(run.turn,run.project,live.model.id,1);
        }
        if (run.turn.textPoint) await extendText(run,live,false);
        else await turnEndChecks(run, live);
      }
    } catch (error) {
      run.markReady(live);
      if (!(error instanceof AbortError)) run.errorMessage = redact(message(error)).slice(0, 1200);
    } finally {
      if (restoreTools && live) { try { live.session.setActiveToolsByName(restoreTools); registry(conversation.id, live.session); } catch { /* session disposed */ } }
      stopDelivery?.();
      await finish(run, live, conversation, gitBefore);
    }
  }

  /** Tell the user which rule file the session loaded, once per change. */
  function noteRules(run: Run, live: Live) {
    const key = `chat:rules:${run.conversationId}`;
    const rules = live.rules;
    const signature = rules ? `${rules.name}:${createHash('sha256').update(rules.text).digest('hex')}` : 'none';
    const previous = store.getState<string>(key);
    if (previous === signature) return;
    store.setState(key, signature);
    if (!rules && previous === null) return;
    const text = rules
      ? `已加载规则文件：${rules.name}（${formatSize(rules.bytes)}${rules.truncated ? '，超过 20KB 的部分未加载' : ''}${previous && previous !== 'none' ? '，内容有更新' : ''}）`
      : '项目规则文件已移除，本轮起不再加载';
    run.sink.upsert({ kind: 'notice', id: 'notice:rules', text });
  }

  // A legacy preference cannot enter this map. Only createRetry's ordered, low-risk branch can offer a hop.
  const relayOffers = new WeakMap<Run,{id:string;from:string}>();

  /** Reprice the live route, including after async registration. No balance is reserved here. */
  function relayAvailable(run:Run,id:string,from:string,wire?:PiModel) {
    const info = models.get(id);
    const target = models.relayTarget?.(id);
    if (!charges || !info || info.id !== id || target?.id !== id || !target.trusted || !target.served || !target.price
      || !target.tools || target.api !== info.api || run.controller.signal.aborted || run.access !== 'read' || !run.manualProject
      || run.turn.planReview || run.turn.outcome || run.turn.attachments.length || run.turn.messages?.some(m=>m.attachments.length)
      || run.turn.blocks.some(b=>b.kind==='tool' && b.status==='running')) return;
    if(options.intentPolicy==='versioned'&&!relayEffort(info,requireConversation(run.conversationId).thinking))return;
    const {prompt,completion} = target.price;
    if (![prompt,completion].every(n=>Number.isFinite(n) && n>=0)) return;
    const intent = {kind:'relay' as const,from,served:target.served,nanoUSDPerToken:Math.ceil(Math.max(highestRate(target.price),info.pricing?highestRate(info.pricing):0)*1e9)};
    const {provider,id:wireId} = wireIdentity(info);
    const model = wire ?? {provider,id:wireId,contextWindow:info.contextWindow,maxTokens:info.maxOutputTokens};
    if (model.provider !== provider || model.id !== wireId || !charges.available(run.turn.id,model,intent)) return;
    return intent;
  }

  function transferBoundary(run:Run){
    const current=requireConversation(run.conversationId);
    return {turn:run.turn,state:goals(run),rows:requirements.list(run.conversationId),review:run.recoveryCheck?.(),
      scope:JSON.stringify([run.conversationId,pathKey(current.project),current.permission,runBackendId(run)]),
      permissions:current.permissionRevision??0,
      cancelled:run.controller.signal.aborted||run.timedOut||!!run.preempting||run.intent?.kind==='cancel',
      pending:!!(run.pendingRevision||run.pendingApprovals||run.activeTools||run.runCalls?.size||run.awaitingAnswer),
      uncertainBill:charges?.remaining(run.turn.id)==null};
  }

  // A resume is pinned to the previously served identity. Only the ordered relay path can offer a different one.
  function continuationBinding(run:Run,id:string){
    const host=options.adaptive,policy=options.turnPolicy;
    if(!host||!policy||!charges||!run.manualProject||!id||run.turn.attachments.length||run.turn.planReview||
      run.turn.knowledgeLibraryIds||run.turn.versionOf)throw Error('当前任务不支持自动接力');
    const current=requireConversation(run.conversationId);
    if(current.modelId&&current.modelId!==id)throw Error('不能更换指定模型');
    const capsule=transfer(transferBoundary(run));
    if(!capsule.binding)throw Error('交接需先核对回执与任务范围');
    const context=(run.usage.contextTokens??run.turn.usage?.contextTokens??Buffer.byteLength(run.turn.userText)+2048)+
      Buffer.byteLength(capsule.body);
    const limit=options.settings().engine.turnBudgetTokens||8192;
    const scope=run.turn.id,preferred=current.thinking;
    const plan=planTurn({policy,catalog:models,account:charges,scope,text:run.turn.userText,context,preferred,limit,pin:id,attestWindow:true,
      roles:()=>[],overrides:{},mainOnly:true});
    const progress={...observedProgress([],context),last:id};
    const params={host,baseline:id,text:run.turn.userText,scope,catalog:models,preferred,limit,pin:id,
      progress,boundary:'resume' as const,handoffTokens:0,trusted:{account:charges,policy,plan}};
    const result=routeAtBoundary(params);
    return bindPrimary(params,result);
  }

  const promptWithRecovery = createRetry({ settings: options.settings, retryBaseMs, retryMaxWaitMs, switchToFallback, catalog:models,
    health:options.health?(run,id)=>{
      const info=models.get(id);
      const wire=info&&wireIdentity(info);
      const view=wire?options.health!.gate.peek(wire.provider+'/'+wire.id):{state:'unbound' as const,waitMs:Infinity};
      return {...view,confirmed:charges?.remaining(run.turn.id)!=null,
        locked:!!(requireConversation(run.conversationId).modelId||run.pendingRevision||run.pendingApprovals||
          run.activeTools||run.runCalls?.size||run.awaitingAnswer||run.preempting||run.timedOut||run.turn.outcome)};
    }:undefined,
    recoveryAllowed:run=>!!transfer(transferBoundary(run)).binding,
    resumeReason: kind => errorKindLabel[kind] + '，保留已确认进度',
    reserveRelay(run,id) {
      const current = run.live?.session.model;
      if (!charges || !current) return false;
      const from = current.provider+'/'+current.id;
      if (!relayAvailable(run,id,from)) return false;
      relayOffers.set(run,{id,from});
      return true;
    },
  });

  function canAutoRelay(run:Run){
    return !charges && !models.relayOrder?.length && !run.controller.signal.aborted && !run.timedOut &&
      !run.activeTools && !run.pendingApprovals && !run.runCalls?.size && !run.awaitingAnswer && !run.preempting &&
      !run.turn.outcome && !run.turn.operatorPause && !run.turn.attachments.length && run.turn.messages?.length===1 &&
      run.turn.blocks.every(b=>['notice','text','thinking'].includes(b.kind));
  }

  async function switchToFallback(run: Run, live: Live, id: string, kind: ModelErrorKind): Promise<boolean> {
    const selected=run.automatic && [run.automatic.alternate,run.automatic.upgrade].find(p=>p?.id===id);
    if(run.automatic && (!selected || !canAutoRelay(run) || live.model.id!==run.automatic.primary.id))return false;
    if(selected && models.autoPool && models.autoPool().tiers.get(id)!==selected.tier)return false;
    const offer = relayOffers.get(run);
    relayOffers.delete(run);
    if (!selected && options.intentPolicy==='versioned' && (!charges || !offer)) {
      run.sink.upsert({kind:'notice',id:'notice:relay',text:'未取得有价格上限的换模授权，已停止自动切换'});
      return false;
    }
    if (charges && offer?.id !== id) return false;
    const info = models.get(id);
    if (!info) {
      run.sink.upsert({ kind: 'notice', id: 'notice:fallback', text: `备用模型不可用：${id}` });
      return false;
    }
    // A reviewed image can only be dispatched to the model that received it for the draft.
    if (run.turn.planReview && run.turn.attachments.some(a => a.kind === 'image') && (id !== live.model.id || !info.vision)) return false;
    try {
      const model = await models.register(live.modelRuntime, info.id) as PiModel | undefined;
      if (!model) throw new Error('注册失败');
      const intent = offer && relayAvailable(run,id,offer.from,model);
      if (charges && !intent) return false;
      if(selected){
        if(!canAutoRelay(run)||!info.toolCall)return false;
        if(models.autoPool)requireChecked(models.autoPool(),info,selected.tier);
        else if(info.source!=='magpie')return false;
      }
      const binding=run.routeBinding?continuationBinding(run,id):undefined;
      if(binding)binding.check(model);
      await live.session.setModel(model);
      if(binding)run.routeBinding=binding;
      if(selected){
        run.autoEffort=selected.thinking;
        live.session.setThinkingLevel(thinkingFor(selected.thinking,info,run.conversationId));
      }
      if(!selected && options.intentPolicy==='versioned')live.session.setThinkingLevel(thinkingFor(requireConversation(run.conversationId).thinking,info,run.conversationId));
      if (intent) run.dispatchIntent = intent;
      const percent = options.settings().compaction.thresholdPercent;
      const reserveTokens = Math.max(1,Math.round(model.contextWindow * (100-percent)/100));
      live.session.settingsManager.applyOverrides({compaction:{reserveTokens}});
      const { enabled, threshold, effectiveWindow } = windowChanged(run.conversationId, info, model, live.session.settingsManager);
      patchConversation(run.conversationId,{compactionPolicy:{modelId:info.id,enabled,percent,thresholdTokens:threshold,effectiveWindow}},false);
      routed(run.conversationId, run.turn.id, info, 'fallback');
    } catch (error) {
      run.sink.upsert({ kind: 'notice', id: 'notice:fallback', text: charges ? '备用模型未确认，接力已挂起' : `切换备用模型失败：${errorKindLabel[classifyModelError(message(error))]}` });
      return false;
    }
    const from = live.model.id;
    live.model = info;
    // The next turn rebuilds the session with the conversation's own model.
    live.key += '|fallback';
    run.turn.modelId = info.id;
    if(run.routeBinding){
      const capsule=transfer(transferBoundary(run));
      if(!capsule.binding)throw Error('接力期间任务状态发生变化');
      run.handoffKey=capsule.binding;
    }
    run.sink.upsert({ kind: 'notice', id: 'notice:fallback', text: selected ? 'Auto · '+(kind==='unknown'?'不确定性复核':errorKindLabel[kind])+' → '+info.id+' · '+selected.thinking : `模型 ${from} ${errorKindLabel[kind]}，本轮改用备用模型 ${info.id} 继续` });
    return true;
  }

  /** Post-edit type check; returns the follow-up for the model when changed files have errors. */
  async function typeCheckFollowUp(run: Run): Promise<string | null> {
    if (!options.settings().engine.postEditTypeCheck) return null;
    const changed = run.turn.blocks.flatMap((b) => (b.kind === 'change' && !b.change.reverted && existsSync(b.change.path) ? [b.change.path] : []));
    if (changed.length === 0) return null;
    const plan = detectTypeCheck(run.project);
    if (!plan) return null;
    run.sink.toolStart();
    let result;
    try { result = await runTypeCheck(run.project, plan, changed, { signal: run.controller.signal }); } finally { run.sink.toolEnd(); }
    if (!result) return null;
    const instruction = typeCheckInstruction(result);
    run.sink.upsert({ kind: 'notice', id: 'notice:typecheck', text: instruction
      ? `类型检查：${result.name} 在本轮改动的文件里发现 ${result.errors.length} 个错误，已交给模型修正`
      : result.timedOut ? `类型检查：${result.name} 超时，未完成` : `类型检查：${result.name} 没有发现本轮改动文件里的错误` });
    return instruction;
  }

  /** Only a manual Continue or a separate, scoped text grant can advance this cursor.
   * Persist a complete prefix before requesting more. Never replay tools from a broken turn. */
  async function extendText(run:Run,live:Live,manual:boolean) {
    const {turn,project}=run;
    const {session}=live;
    const model=session.model;
    const intent=model && {kind:'continuation' as const,from:model.provider+'/'+model.id};
    const ceiling=manual ? (turn.textPoint?.segments ?? 0)+1 : textSegmentLimit;
    const notice=(text:string)=>run.sink.upsert({kind:'notice',id:'notice:text-seam',text});
    disarm(run);
    while (turn.textPoint) {
      const point=turn.textPoint;
      const prefix=checkedPrefix(point,turn,project,live.model.id);
      if (prefix===undefined) throw Error('续写起点已改变，请核对保留的正文');
      run.assistantText=prefix;
      run.lastStopReason='length';
      persist(run);
      if (!safeDeliveryBoundary(run,live) || point.segments>=ceiling || !model || !intent) return;
      if (!manual) {
        const limit=localTurnLimit();
        const spent=run.usage.totalTokens+(run.usage.childTokens??0)+(run.usage.reviewTokens??0);
        if (!charges?.available(turn.id,model,intent) ||
            (limit && spent+model.maxTokens>(turn.budgetApprovedAt??0)+limit)) {
          notice('续写额度不足或同模型授权已失效，已保留正文'); return;
        }
      }
      const seam=textSeam(prefix);
      const stage:NonNullable<Run['segment']>={};
      const tools=session.getActiveToolNames();
      const previous=session.agent.beforeToolCall;
      notice('正在核对第 '+(point.segments+1)+' 段 · 已保留 '+point.chars+' 个字符');
      run.segment=stage;
      run.inEndCheckFollowUp=true;
      if (!manual) run.dispatchIntent=intent;
      try {
        session.agent.beforeToolCall=async()=>{stage.refused=true;return {block:true,reason:'正文续写禁用工具'};};
        session.setActiveToolsByName([]);
        arm(run);
        await session.prompt(seam.prompt,{expandPromptTemplates:false});
      } finally {
        disarm(run);
        delete run.segment;
        delete run.dispatchIntent;
        run.inEndCheckFollowUp=false;
        session.agent.beforeToolCall=previous;
        session.setActiveToolsByName(tools);
      }
      const merged=seam.append(stage.reply??'');
      if (!merged || stage.refused || !stage.dispatched || !safeDeliveryBoundary(run,live) ||
          checkedPrefix(point,turn,project,live.model.id)!==prefix) {
        if (!run.errorMessage && !run.controller.signal.aborted) run.lastStopReason='length';
        notice('未能确认续写边界，已停止并保留原文'); return;
      }
      run.assistantText=merged;
      run.sink.upsert({kind:'text',id:point.block,text:merged});
      const complete=stage.stop==='stop';
      turn.textPoint=complete ? undefined : textPoint(turn,project,live.model.id,point.segments+1);
      notice('已核对 '+(point.segments+1)+' 段的衔接 · 内容仍需验收');
      persist(run);
    }
  }

  /** Neither legacy handoff nor a new continuation may retry a denied or unsettled action. */
  function safeDeliveryBoundary(run: Run, live: Live) {
    const turn = run.turn;
    return run.access === 'edit' && live.ctx.access() === 'edit'
      && (run.lastStopReason === 'length' || run.lastStopReason === 'stop')
      && !run.controller.signal.aborted && !run.errorMessage && !run.loopPaused && !run.timedOut && !run.userAborted
      && !run.preempting && !run.activeTools && !run.runCalls?.size && !run.pendingApprovals && !run.awaitingAnswer
      && !turn.outcome && !turn.operatorPause && !turn.attachments.length && turn.messages?.length === 1
      && !turn.blocks.some(b => (b.kind === 'tool' && b.status !== 'done')
        || (b.kind === 'approval' && b.decision !== 'allow' && b.decision !== 'allow_always')
        || (b.kind === 'subagent' && b.status !== 'completed'))
      && safeDeliveryHistory(live.session.messages);
  }

  /** Re-enter only this main session. No new turn, expert dispatch, tool-result repair or permission upgrade. */
  async function continueDelivery(run: Run, live: Live, handoffOnly = false) {
    const tracker = run.delivery!;
    const { state } = tracker;
    const owner = run.continuation;
    const turn = run.turn;
    const notice = (text: string) => run.sink.upsert({ kind: 'notice', id: 'notice:delivery-retry', text });
    const eligible = () => !state.legacyFollowUp && owner?.modelId === live.model.id && safeDeliveryBoundary(run, live);
    while (state.attempts < 2) {
      const before = tracker.verify();
      if (before.blocked || !owner || !eligible() || (!before.missing.length && run.lastStopReason !== 'length')) return;
      const limit = localTurnLimit();
      const spentTokens = run.usage.totalTokens + (run.usage.childTokens ?? 0) + (run.usage.reviewTokens ?? 0);
      const remainingTokens = limit ? (turn.budgetApprovedAt ?? 0) + limit - spentTokens : null;
      const maxOutputTokens = live.model.maxOutputTokens;
      if (!Number.isSafeInteger(spentTokens) || spentTokens < 0 || !maxOutputTokens || !Number.isSafeInteger(maxOutputTokens)
          || maxOutputTokens < 1 || (remainingTokens !== null && (!Number.isSafeInteger(remainingTokens) || remainingTokens < maxOutputTokens))) {
        notice('续写预算不足或上限未知，已挂起'); return;
      }
      const attempt = state.attempts + 1;
      // A host approval can narrow a paid grant, but cannot extend its scope or mint a second debit.
      const model = live.session.model;
      const intent = model && {kind:'continuation' as const,from:model.provider+'/'+model.id};
      if (charges && (!model || !intent || !charges.available(turn.id,model,intent))) {
        notice('续写未获共享额度或同模型授权，已挂起'); return;
      }
      let reserved = false;
      try {
        reserved = owner.reserve({ conversationId: run.conversationId, turnId: turn.id, modelId: owner.modelId, attempt,
          access: 'edit', revision: state.revision, inputDigest: state.inputDigest, maxOutputTokens, spentTokens, remainingTokens,
          reason: run.lastStopReason === 'length' ? 'length' : 'missing' }) === true;
      } catch { /* Never publish host error text or credentials. */ }
      if (!reserved || !eligible() || tracker.verify().blocked) { notice('续写未获有效预算预留，已挂起'); return; }
      // A paid B2 handoff shares the checks above but retains its single, separate attempt.
      if (handoffOnly) state.legacyFollowUp = true;
      else state.attempts = attempt;
      tracker.persist();
      notice(handoffOnly ? '本轮仅追问一次，补齐未交付项' : `主轮续写 ${attempt}/2，仅处理未交付项`);
      const followUp = '沿用本轮任务和原权限，不重复已完成动作、不重新派发。只补齐以下缺项，再按已要求的检查验证并简短汇报。\n'
        + (redact(before.missing.join('\n')).slice(0, 1200) || '仅补齐截断的汇报，不要再次写入。');
      arm(run);
      run.inEndCheckFollowUp = true;
      if (charges) run.dispatchIntent = intent;
      const agent = live.session.agent;
      const previous = agent.beforeToolCall;
      agent.beforeToolCall = async (context, signal) => {
        if (!tracker.allowSupplement(context.toolCall.name, context.args)) {
          return { block: true, reason: '本次续写仅允许尚未交付的文件与检查，不重放已完成动作。' };
        }
        return previous?.(context, signal);
      };
      try {
        // This existing Pi session already uses guardBudget. An automatic continuation cannot switch models.
        await live.session.prompt(followUp, { expandPromptTemplates: false });
      } finally { agent.beforeToolCall = previous; delete run.dispatchIntent; run.inEndCheckFollowUp = false; disarm(run); }
      await refreshShellChanges(run);
      if (handoffOnly) return;
      const after = tracker.verify();
      if (!after.missing.length && run.lastStopReason !== 'length') return;
      if (after.blocked || (after.stamp === before.stamp && after.missing.length >= before.missing.length)) {
        notice('续写无进展或发生冲突，已停止'); return;
      }
    }
    notice('本轮两次续写额度已用完，已挂起');
  }

  /** Extension checks at the end of a successful edit turn; at most one follow-up round, so a check can never loop. */
  async function turnEndChecks(run: Run, live: Live) {
    const healthy = () => !run.controller.signal.aborted && !run.errorMessage && run.lastStopReason !== 'aborted' && run.lastStopReason !== 'error';
    const profile = sessionProfile(requireConversation(run.conversationId));
    const ask = (round: 0 | 1): string | null => {
      let followUp: string | null = null;
      for (const extension of extensions) {
        if (!extension.beforeTurnEnd || (profile && !profile.extensions.includes(extension.name))) continue;
        try {
          const textOut = extension.beforeTurnEnd(live.ctx, run.turn, round);
          if (!followUp && typeof textOut === 'string' && textOut.trim()) followUp = textOut;
        } catch (error) { console.error(`extension ${extension.name}: turn-end check failed: ${(error as Error)?.message ?? error}`); }
      }
      return followUp;
    };
    // The model has answered; shadow diffs and type checks below are local work, not model silence.
    disarm(run);
    if (run.access !== 'edit' || !healthy()) return;
    const latest = run.turn.messages?.at(-1);
    const request = deliverySpec(latest?.text ?? run.turn.userText);
    const onHold = /暂停|先停|等我|等待?(?:确认|授权|批准)|先别|不要(?:动手|执行|修改|操作)|只(?:需|要)?(?:解释|说明|分析|回答|给出?方案)|\b(?:pause|hold off|wait for|do not execute|don't execute|only explain|explain only)\b/iu.test(request);
    const question = /[?？]\s*$|^(?:请问|如何|怎么|为什么|解释|说明一下)|^(?:please\s+)?(?:explain|describe|how|why|what)\b/iu.test(request);
    const open = openRequirements(requirements.list(run.conversationId));
    const actionRequest = /^(?:(?:请|帮我|直接|先|再|并|现在|麻烦)\s*)*(?:创建|新建|写入|修改|保存|生成|运行|执行|添加|修复|写\s)|^(?:please\s+)?(?:create|write|edit|save|run|add|fix|update)\b/iu;
    const actions = question ? [] : open.filter(i => i.sourceMessageId === (latest?.id ?? run.turn.id) && !i.kind && actionRequest.test(i.text));
    if (onHold) {
      if (actions.length) run.turn.deferredRequirements = actions.map(i => i.id);
      return;
    }
    const handoff = /下一步|接下来(?:我)?(?:可以|会|将)|如果(?:你|您)(?:愿意|需要)|\b(?:next I (?:can|will)|I can (?:then|next)|the next step is|if you(?:'d like| want))\b/iu.test(run.assistantText);
    const blocked = /权限不足|缺少权限|无权|无法访问|需要(?:你|您|用户)(?:先)?(?:授权|批准|提供)|等待(?:授权|批准)|permission denied|access denied|requires? (?:approval|permission)|missing credentials/iu.test(run.assistantText)
      || run.turn.blocks.some(b => (b.kind === 'approval' && !['allow', 'allow_always'].includes(b.decision)) || (b.kind === 'tool' && b.status === 'denied'));
    if (actions.length && (handoff || blocked || actions.every(i => i.status === 'blocked'))) {
      run.turn.deferredRequirements = actions.map(i => i.id);
      if (blocked || actions.every(i => i.status === 'blocked')) return;
    }
    await refreshShellChanges(run);
    const checkStart=now();
    const typeCheck = await typeCheckFollowUp(run).catch(() => null);
    const checkEnd=now();
    if (checkEnd!==checkStart) (run.turn.intervals??=[]).push({phase:'check',start:checkStart,end:checkEnd});
    if (!healthy()) return;
    let verifiedFileRequest = false;
    if (run.delivery) {
      const verification = run.delivery.verify();
      // The finalizer rechecks the digest and records the receipt. Asking the
      // model to self-certify the same file now can duplicate the write.
      verifiedFileRequest = !options.turnChecks && open.length === 1 && open[0]?.id === verification.singleReceipt &&
        !run.turn.blocks.some(b => b.kind === 'subagent') && !loadSteerQueue(run.conversationId).length;
      const state = run.delivery.state;
      if (verification.blocked || blocked || state.legacyFollowUp || state.attempts) return;
      // Preserve B2 only for its original explicit, actionable handoff, under the existing budget guard.
      if (run.lastStopReason === 'stop' && handoff && actions.length && safeDeliveryBoundary(run, live)) {
        if (charges) {
          await continueDelivery(run,live,true);
          if (healthy()) ask(1);
          return;
        }
        state.legacyFollowUp = true;
        run.delivery.persist();
      } else if (verification.missing.length || run.lastStopReason === 'length') {
        await continueDelivery(run, live);
        if (healthy()) ask(1);
        return;
      }
    }
    if (open.length && open.every(item => item.status === 'blocked')) return;
    const claim = /^(?:已完成|都做完了|全部完成|done|completed|all set|finished)(?:[。.!！\s]|$)/imu.test(run.assistantText.trim());
    // File evidence has already been checked above. A success phrase alone cannot spend another file retry.
    const ledgerCheck = verifiedFileRequest ? '' : outstanding(run) || (open.some(row=>!row.question) && claim && !run.delivery ? '仍有未验证的需求。请继续完成，或逐项说明阻塞原因。' : '');
    const missing = run.turn.paragraphCoverage?.filter(r => !r.uncertainty && !coverageComplete(r));
    const coverageCheck = missing?.length ? missing.map(coverageReport).join('\n') + '\n请按原段号补交这些段落的校对正文。' : '';
    const actionCheck = actions.some(i => run.turn.deferredRequirements?.includes(i.id)) ? '请现在执行用户已要求且可执行的剩余步骤，并用 ledger_update 记录完成证据。遇到实际阻塞时说明原因并停下。' : '';
    const parts = [['typecheck',typeCheck],['extension',ask(0)],['completion',run.completionBlockReason],['coverage',coverageCheck],['ledger',ledgerCheck],['action',actionCheck]] as const;
    const followUp = parts.map(([,text]) => text).filter(Boolean).join('\n\n');
    if (!followUp || (run.completionBlockReason && (run.stopBlocks ?? 0) > limits.stopHookReruns)) return;
    if (charges) {
      run.sink.upsert({kind:'notice',id:'notice:delivery-retry',text:'额外追问未获本轮授权，已挂起'});
      return;
    }
    arm(run);
    for (const [entry,text] of parts) injection(run.conversationId,'followup',entry,text ?? undefined);
    run.inEndCheckFollowUp = true;
    try { await promptWithRecovery(run, live, followUp); }
    finally { run.inEndCheckFollowUp = false; }
    disarm(run);
    if (healthy()) {
      await refreshShellChanges(run);
      ask(1);
    }
  }

  async function refreshShellChanges(run: Run) {
    const snap = await run.shadow;
    if (snap) {
      run.sink.toolStart();
      try { await collectShellChanges(run, snap); } finally { run.sink.toolEnd(); }
    }
  }

  /** Add files changed by shell commands (shadow snapshot diff) to the turn's undo list. */
  async function collectShellChanges(run: Run, snap: ShadowSnapshot) {
    const denied = agentDeniedRoots(runtime).read;
    const limit = 500;
    const added = run.turn.blocks.filter(b => b.kind === 'change' && b.via === 'shell').length;
    const omitted = (path: string, reason: string) => run.sink.upsert({
      kind: 'notice', id: `notice:shadow-file:${path}`, text: `${path}：${reason.slice(0, 240)}`,
    });
    try {
      // A path restored to its baseline disappears from the shadow diff. Refresh existing cards too.
      for (const block of [...run.turn.blocks]) {
        if (block.kind !== 'change') continue;
        try {
          if (!run.checkpoint.has(block.change.path)) continue;
          const updated = run.checkpoint.finalize(block.change.path, true);
          if (updated) run.sink.upsert({ ...block, change: updated, fileRestore: undefined });
        } catch (error) { omitted(block.change.path, message(error)); }
      }
      const skipped = await captureShadowFiles({ shadow, snapshot: snap, checkpoint: run.checkpoint, limit: Math.max(0, limit - added),
        include: path => !denied.some(root => isInsidePath(root, path)) && !run.sink.get(`change:${path}`),
        changed: change => run.sink.upsert({ kind: 'change', id: `change:${change.path}`, change, via: 'shell' }),
        omitted });
      if (skipped) run.sink.upsert({ kind: 'notice', id: 'notice:shadow-cap', text: `命令改动了超过 ${limit} 个文件，其余 ${skipped} 个没有列入撤销范围` });
    } catch (error) {
      run.sink.upsert({ kind: 'notice', id: 'notice:shadow', text: `记录命令改动失败：${message(error).slice(0, 200)}` });
    }
  }

  async function finish(run: Run, live: Live | null, conversation: Conversation, gitBefore: string[] | null) {
    // Classification still sees the original provider response, but the turn and notifications do not.
    if (run.errorMessage && (run.lastStopReason === 'error' || charges || (run.turn.modelId && models.relayOrder?.includes(run.turn.modelId)))) {
      const failure=classifyModelError(run.errorMessage);
      run.routeOutage=['network','overloaded','rate_limit'].includes(failure);
      run.errorMessage = '模型请求已停止 · ' + errorKindLabel[failure];
    }
    run.operatorGate?.resolve();
    delete run.operatorGate;
    delete run.turn.operatorPause;
    if (run.watchdog) clearTimeout(run.watchdog);
    run.watchdog = null;
    // S1: anything the session drained is settled before the turn closes, so a late withdrawal is refused
    // rather than silently rewriting a message the model already answered.
    reconcileSteerQueue(run.conversationId, run.turn.id);
    // S2: a pending preemption belongs to this turn; drop its timer so it cannot fire on a closed run.
    if (run.preemptTimer) { clearTimeout(run.preemptTimer); run.preemptTimer = null; }
    run.preempting = null;
    for (const [id, entry] of pending) if (entry.run === run) entry.resolve('deny');
    cancelAnswers(run);
    const turn = run.turn;
    // The live turn is readable throughout checkpoint collection and final block delivery.
    // Phase A / B1: classify the end once, from the same observable state finish() already read, so the
    // status and the reason can never disagree.
    const classification = classifyAbortReason({
      timedOut: run.timedOut,
      userAborted: run.userAborted,
      errorMessage: run.errorMessage,
      lastStopReason: run.lastStopReason,
      preempting: run.preempting,
      interruptRequested: run.interruptRequested,
      loopPaused: run.loopPaused,
    });
    run.abortReason = classification.reason;
    let finalStatus: Turn['status'];
    if (classification.reason === 'timeout') {
      finalStatus = 'error';
      run.sink.upsert({ kind: 'error', id: 'error:idle', message: `模型 ${Math.round(idleMs / 1000)} 秒无响应` });
    } else if (classification.reason === 'steer' || classification.reason === 'user_interrupt' || classification.reason === 'paused') {
      finalStatus = 'aborted';
    } else if (classification.reason === 'error') {
      finalStatus = 'error';
      if (run.errorMessage) run.sink.upsert({ kind: 'error', id: 'error:turn', message: run.errorMessage });
    } else {
      finalStatus = 'done';
    }
    for (const block of turn.blocks) {
      if (block.kind === 'tool' && block.status === 'running') { block.status = finalStatus === 'done' ? 'done' : 'error'; block.endedAt = now(); }
      if (block.kind === 'thinking' && !block.endedAt) block.endedAt = now();
    }
    if (live) {
      turn.piLeafAfter = live.session.sessionManager.getLeafId();
      if (store.getState(`chat:branch:${conversation.id}`)) store.setState(`chat:branch:${conversation.id}`, { leaf: turn.piLeafAfter });
    }
    if (live) {
      turn.usage = finalUsage(run.usage, live.session, live.model);
      // C5: a turn that ends at or above half the window arms the handoff nudge for the next turn. Only main
      // turns reach finish(); child sessions are budgeted by the supervisor and never arm it. A nudge already
      // delivered at this level suppresses a repeat until the context grows by another quarter window.
      const mark = decideHandoff({contextTokens: turn.usage.contextTokens, contextWindow: turn.usage.contextWindow},
        store.getState<HandoffMark>(HANDOFF_LAST_KEY(conversation.id)));
      if (mark) store.setState(HANDOFF_STATE_KEY(conversation.id), mark);
    }
    const snap = run.shadow ? await run.shadow : null;
    if (snap) {
      await collectShellChanges(run, snap);
    }
    else if (gitBefore) {
      const after = await gitStatus(conversation.project);
      if (after) {
        const tracked = new Set(run.checkpoint.paths().map((p) => pathKey(p)));
        const changed = after.filter((line) => !gitBefore!.includes(line))
          .map((line) => line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop() ?? '')
          .filter((p) => p && !tracked.has(pathKey(pathApi.resolve(conversation.project, p))));
        if (changed.length) {
          run.sink.upsert({ kind: 'notice', id: 'notice:git', text: `命令改动了这些文件，撤销只覆盖 edit/write：${changed.slice(0, 20).join('，')}${changed.length > 20 ? ' 等' : ''}` });
        }
      }
    }
    if (run.access === 'edit' && finalStatus === 'done') {
      if(run.delivery && !options.turnChecks && run.lastStopReason==='stop' && !run.completionBlockReason){
        const state=goals(run);
        const actions=requirements.list(run.conversationId).filter(r=>r.turnId===turn.id &&
          (r.status==='open'||r.status==='in_progress'));
        if(state && actions.length && state.epoch===run.projectedEpoch && !state.conflicts.length){
          const proof=run.delivery.verify();
          if(!proof.missing.length)for(const action of actions){
            const receipt=run.delivery.saveReceipt(action,proof.stamp);
            if(!receipt)continue;
            const row=requirements.update(run.conversationId,{id:action.id,status:'done',evidence:'文件写入回执 '+receipt},false);
            store.setState('host-proof:'+row.id,JSON.stringify([state.epoch,row.revision,row.updatedAt,row.evidence]));
          }
        }
      }
      if(options.turnChecks && !run.completionBlockReason && run.lastStopReason==='stop'){
        try { await verifyDelivery(run); }
        catch { run.sink.upsert({kind:'notice',id:'notice:host-check',text:'宿主交付检查失败，保留未核销需求。'}); }
      }
      const open = openRequirements(requirements.list(run.conversationId));
      if (open.length) {
        const recent = open.slice(-4);
        const preview = (value: string) => value.length > 100 ? value.slice(0, 99) + '…' : value;
        const rows = recent.map(i => i.evidence ? `${preview(i.text)}（${preview(i.evidence)}）` : preview(i.text));
        const shortened = recent.length < open.length || recent.some(i => i.text.length > 100 || i.evidence.length > 100);
        const text = `未验证 · ${open.length} 项需求仍未完成：${rows.join('；')}${shortened ? '。详情见需求清单。' : ''}`;
        run.sink.upsert({ kind: 'notice', id: 'notice:requirements', text });
        if (open.some(i => run.turn.deferredRequirements?.includes(i.id))) finalStatus = 'incomplete';

      }
    }
    if (turn.paragraphCoverage?.length) {
      run.sink.upsert({ kind: 'notice', id: 'notice:paragraph-coverage', text: turn.paragraphCoverage.map(coverageReport).join('\n') });
      if (finalStatus === 'done' && turn.paragraphCoverage.some(r => !coverageComplete(r))) finalStatus = 'incomplete';
    }
    if (run.completionBlockReason && (finalStatus === 'done' || finalStatus === 'incomplete')) {
      finalStatus = 'incomplete';
      const answer = turn.blocks.findLast(block => block.kind === 'text');
      const warning = '未验证：本轮完成声明缺少实跑证据。';
      run.assistantText = turn.paragraphCoverage?.length && answer ? `${answer.text}\n\n${warning}` : warning;
      if (answer) run.sink.upsert({...answer,text:run.assistantText});
    }
    if (turn.planReview?.kind === 'draft' && finalStatus === 'done' && !run.assistantText.trim()) {
      finalStatus = 'incomplete';
      run.sink.upsert({ kind: 'notice', id: 'notice:plan-incomplete', text: run.lastStopReason === 'length'
        ? '计划正文因输出长度限制被截断，请用 /plan 修订。' : '本轮没有生成可供批准的计划正文。' });
    }
    // An exhausted response can contain only reasoning. Keep partial output but never certify delivery.
    if (run.lastStopReason === 'length' && (finalStatus === 'done' || finalStatus === 'incomplete')
        && !run.sink.get('notice:plan-incomplete')) {
      finalStatus = 'incomplete';
      run.sink.upsert({ kind: 'notice', id: 'notice:truncated-output',
        text: run.assistantText.trim() ? '模型输出因长度限制被截断，本轮未完成。已保留现有内容，请核对后再继续。'
          : '模型输出因长度限制被截断，本轮未完成。最后一次请求未返回正文。推理与正文可能共用输出额度，请提高输出上限或拆分任务后再试。' });
    }
    if (run.delivery) {
      let missing: string[];
      try { missing = run.delivery.verify().missing; }
      catch { missing = ['交付检查点不可用，已挂起']; }
      if (missing.length) {
        if (finalStatus === 'done') finalStatus = 'incomplete';
        run.sink.upsert({ kind: 'notice', id: 'notice:delivery', text: '交付未完成：' + redact(missing.join('；')).slice(0, 800) });
      } else if (finalStatus === 'done') {
        for (const id of ['notice:delivery', 'notice:truncated-output', 'notice:delivery-retry']) {
          if (run.sink.get(id)) run.sink.upsert({ kind: 'notice', id, text: '已续接，文件及指定检查已核对。' });
        }
      }
    }
    const debt=outstanding(run);
    if(debt){
      if(finalStatus==='done')finalStatus='incomplete';
      run.sink.upsert({kind:'notice',id:'notice:live-goals',text:'未验收 · '+debt});
    }
    const verifiedBlocks=options.intentPolicy==='versioned'?turn.blocks.map(b=>
      b.kind==='subagent'&&!b.hostReceipt&&b.verdict==='PASS'?{...b,verdict:undefined}:b):turn.blocks;
    turn.verification = turnVerification(verifiedBlocks);
    if(debt&&turn.verification.state==='passed')turn.verification.state='unverified';
    const reasons = requirements.list(run.conversationId)
      .filter(item=>item.turnId===turn.id && item.status==='blocked')
      .map(item=>(item.evidence || item.text).slice(0,240));
    if(run.routeBinding&&run.routeCheckPending){
      reasons.push('独立检查未完成');
      turn.verification.state='unverified';
      run.sink.upsert({kind:'notice',id:'notice:independent-check',text:'独立检查未完成，先核对验收环境。'});
    }
    if(run.routeBinding&&run.independentVerdict==='fail'){
      // A normal model stop cannot overrule an executed, failing host assertion.
      reasons.push('独立验收未通过');
      turn.verification.state='failed';
      run.sink.upsert({kind:'notice',id:'notice:independent-check',text:'独立验收未通过，已保留任务进度'});
    }
    if (reasons.length && finalStatus === 'done') finalStatus = 'incomplete';
    const state = goals(run);
    const accepted = state && state.nodes.some(n=>n.state==='done') &&
      completeGoals(state,run.projectedEpoch ?? 0,0) && !openRequirements(requirements.list(run.conversationId)).length;
    const passed = finalStatus==='done' && !turn.outcome && (accepted || turn.verification.state==='passed');
    turn.assessment = {
      delivered: (!debt && !!run.assistantText.trim()) || turn.blocks.some(b=>b.kind==='change' && !b.change.reverted),
      verification: turn.verification.state==='failed' ? 'failed' : passed ? 'verified' : 'unverified',
      blocked:reasons.length, reasons:reasons.slice(0,8).map(value=>redact(value)),
    };
    turn.status = finalStatus;
    turn.endedAt = now();
    const steps=usageSteps.steps(turn.conversationId,turn.id);
    turn.timing = turnTiming(turn,steps);
    if(options.adaptive?.mode==='primary'&&(options.adaptive.history||options.adaptive.trajectory)&&run.routeBinding&&
      !turn.outcome&&turn.status!=='aborted'&&!run.controller.signal.aborted&&turn.messages?.length===1){
      try{
        const {version,selected}=run.routeBinding;
        const main=steps.filter(s=>s.stage==='main');
        const served=models.relayTarget?.(selected.model)?.served;
        const current=models.get(selected.model);
        const known=served&&current&&liveIdentity(options.adaptive,models,current)===version&&main.length&&
          main.every(s=>s.modelId===selected.model&&s.responseModel===served);
        const verdict=run.routeOutage?'outage':run.independentVerdict;
        if(verdict&&(verdict==='outage'||known)&&(verdict!=='pass'||turn.status==='done')&&
          turn.modelId===selected.model&&(!charges?.accounting().uncertain.requests||verdict==='outage')){
          try{
            if(verdict!=='outage'&&served&&run.routeCalls&&run.routeMarks&&!turn.resumeRequests?.length&&
              !charges?.accounting().uncertain.requests&&models.get(selected.model)&&
              liveIdentity(options.adaptive,models,models.get(selected.model)!)===version){
              for(const mark of run.routeMarks)options.adaptive.trajectory?.store.finish(mark,{
                service:version,role:'primary',text:turn.userText,task:turn.id,domain:traceDomain(turn.userText),
                blocks:turn.blocks,steps,requests:run.routeCalls,model:selected.model,served,verdict,failure:run.routeFailure});
            }
          }catch{/* A trajectory write fault must not discard the independently checked profile. */}
          options.adaptive.history?.record({task:turn.id,text:turn.userText,service:version,domain:selected.work.domain,role:'primary',
            verdict,reworked:!!run.completedBeforeResume||!!turn.resumeRequests?.length||!!run.inEndCheckFollowUp||
              turn.blocks.some(b=>b.kind==='tool'&&b.status==='error'),severe:verdict==='fail'&&!!run.routeSevere});
        }
      }catch{/* A telemetry fault cannot replace delivery or create a retry. */}
    }
    persist(run);
    if (runs.get(run.conversationId) === run) runs.delete(run.conversationId);
    // F2: the run is over; its record has nothing left to tell a restart.
    clearRunRecord(run);
    bus.emit({ type: 'turn', turn: structuredClone(turn) });
    patchConversation(run.conversationId, { lastStatus: turn.status === 'error' ? 'error' : 'idle', unread: true });
    if (turn.status === 'error') {
      bus.emit({ type: 'notification', source: 'chat-turn', level: 'error', title: '本轮出错', body: run.errorMessage ?? '模型无响应', conversationId: run.conversationId });
    }
    if (live) {
      const summary = {
        turn: structuredClone(turn), assistantText: run.assistantText,
        toolCount: turn.blocks.filter((b) => b.kind === 'tool').length, userTurnIndex: store.listTurns(run.conversationId).length,
      };
      const ctx = contextFor(run.conversationId, turn);
      for (const extension of extensions) {
        if (!extension.afterTurn || (mainOnly(turn) && extension.name === 'review')) continue;
        void Promise.resolve().then(() => extension.afterTurn!(ctx, summary)).catch(() => undefined);
      }
      if (lives.get(run.conversationId) === live) scheduleRelease(live);
    }
    run.markDone();
  }

  // ---- child sessions ----

  async function spawnChild(parentId: string, child: ChildSessionOptions & {agentId?: string}, ownerId: string | null, finishedAccess?: 'read' | 'edit'): Promise<ChildResult> {
    const parent = requireChatConversation(parentId);
    const settings = options.settings();
    const execution = child.execution;
    if (execution && (!Number.isSafeInteger(execution.tokenLimit) || execution.tokenLimit < 1)) throw new Error('子代理预算无效');
    const parentRun = () => {
      const run = runs.get(parentId);
      return run?.turn.id === ownerId ? run : null;
    };
    const ownerRun = parentRun();
    const launchedAt=ownerRun?.invalidation;
    // F3: a child runs where its parent runs. The parent's own session decides that, so a child cannot be
    // pointed at a backend the parent was not bound to; when the parent has no session at all, the option is
    // read once here and bound for the life of the child session.
    const parentBackend = lives.get(parentId)?.backend ?? options.executionBackend?.(parent.project);
    const parentSignal = ownerRun?.controller.signal;
    const initialAccess = ownerRun?.access ?? finishedAccess ?? 'edit';
    await models.waitForInitialModel?.(execution?.modelId ?? child.modelId ?? parent.modelId ?? settings.defaultModelId);
    const requestedModel = execution?.modelId ?? child.modelId;
    if (parentSignal?.aborted || (ownerRun && parentRun() !== ownerRun)) return { text: '', status: 'killed', usage: null, modelId: requestedModel ?? parent.modelId ?? settings.defaultModelId ?? '', blocks: [] };
    const info = requestedModel ? models.get(requestedModel) : models.pick(parent.modelId, settings.defaultModelId);
    if (requestedModel && !info) throw new Error(execution ? `已锁定的子代理模型不可用：${requestedModel}` : `配置的子代理模型不可用：${requestedModel}`);
    if (info && !info.toolCall && (execution || child.tools.length || child.customTools?.length)) {
      throw new Error(`子代理模型不支持工具调用：${info.id}`);
    }
    if (!info || (execution && !info.toolCall)) throw new Error('已锁定的子代理模型不可用');
    // Never outlive a parent downgrade or silently gain broader rights mid-delegation.
    const initialMode = clampPermission(child.permission, parent.permission);
    const liveChildMode = () => clampPermission(initialMode,store.getConversation(parentId)?.permission ?? 'ask');
    const cwd = child.cwd && isPlatformAbsolute(child.cwd) ? pathApi.resolve(child.cwd) : parent.project;
    const blocks: TurnBlock[] = [];
    const index = new Map<string, number>();
    const lastSent = new Map<string, number>();
    const stage = child.usageStage ?? 'child';
    if (charges && stage !== 'child' && stage !== 'review') throw new Error('子代理请求阶段不在授权范围内');
    const nativeOutput=!!execution?.nativeOutput && (!!execution.agentThinking || execution.reason==='explicit tier') && !charges && stage==='child';
    let sewing=false;
    let startupTokens: number | undefined;
    let responseModel: string | undefined;
    let calls = 0;
    let meteredCalls = 0;
    const sink: Sink = {
      get: (id) => { const i = index.get(id); return i === undefined ? undefined : blocks[i]; },
      ids: () => blocks.map((b) => b.id),
      upsert: (block) => {
        const i = index.get(block.id);
        if (i === undefined) { index.set(block.id, blocks.length); blocks.push(block); } else blocks[i] = block;
        lastSent.set(block.id, Date.now());
        try { child.onBlock?.(structuredClone(block)); } catch { /* observer errors are ignored */ }
      },
      delta: (id, text) => {
        const block = sink.get(id);
        if (!block || (block.kind !== 'text' && block.kind !== 'thinking')) return;
        block.text += text;
        if (Date.now() - (lastSent.get(id) ?? 0) >= 250) sink.upsert(block);
      },
      touch: () => { const run = parentRun(); if (run) arm(run); },
      toolStart: () => parentRun()?.sink.toolStart(),
      toolEnd: () => parentRun()?.sink.toolEnd(),
    };
    const access = (): 'read' | 'edit' => parentRun()?.access ?? initialAccess;
    // Writers with owned files get their own snapshot before their first writing command, to catch shell writes outside ownership.
    let ownSnapshot: Promise<ShadowSnapshot | null> | null = null;
    const parentPathsAtStart = new Set((parentRun()?.checkpoint.paths() ?? []).map((p) => pathKey(p)));
    let noProgress = false;
    const target: HookTarget = {
      ...(execution ? { onNoProgress: () => { noProgress = true; } } : {}),
      conversationId: parentId, project: () => cwd, mode: liveChildMode, run: parentRun, access, sink: () => sink, writes: new Map(), denied: new Set(), child: true, agentId: child.agentId ?? randomUUID(), ownerId,
      shell: () => (process.platform === 'win32' && !child.tools.includes('bash') ? 'powershell' : 'bash'), injectedRules: new Set(),
      ...(child.writeGuard ? {
        writeGuard: child.writeGuard, managedWrites: Boolean(execution),
        beforeShellWrite: async () => {
          ownSnapshot ??= shadow.snapshot(cwd).then((r) => ('skipped' in r ? null : r)).catch(() => null);
          await ownSnapshot;
        },
      } : {}),
      managedReads: Boolean(execution),
      routeIsolatedApproval: child.routeIsolatedApproval, requireApproval: child.requireApproval, recipientModel: info.id,
      // F3: a child session runs its commands where its parent does, bound when the child session is built.
      // Every guard above still applies first.
      executionBackend: () => parentBackend,
      toolGuard:(name,args)=>ownerRun&&ownerRun.invalidation!==launchedAt?'用户已更正目标，旧子任务无权继续。':
        goalGuard(parentRun(),name)??child.toolGuard?.(name,args)??null,
    };
    const known = new Set(['read', 'grep', 'find', 'ls', 'edit', 'write', 'powershell', 'bash']);
    const readOnly = access() === 'read';
    const customTools = (child.customTools ?? []).filter((t) => !readOnly || readOnlyToolNames.includes(t.name));
    const toolNames = [...child.tools.filter((name) => known.has(name) && (!readOnly || readOnlyToolNames.includes(name))), ...customTools.map((t) => t.name)];
    const usage = emptyUsage();
    let budgetPaused = false;
    let receivedUsage = false;
    let acceptingUsage = true;
    const accountedUsage = () => {
      if (execution && calls === 0) return { ...usage, costUSD: 0 };
      return receivedUsage && (!execution || meteredCalls === calls) ? usage : null;
    };
    const recordChildUsage = (reported: NonNullable<AssistantLike['usage']>) => {
      receivedUsage = true;
      if (!ownerId) return;
      const delta = emptyUsage(); addUsage(delta, reported);
      if (startupTokens === undefined && reported.input !== undefined) startupTokens = delta.input + delta.cacheRead + delta.cacheWrite;
      const run = parentRun();
      const turn = run?.turn ?? store.getTurn(ownerId);
      if (!turn) return;
      const totals = run?.usage ?? turn.usage ?? emptyUsage();
      const key = stage === 'review' ? 'reviewTokens' : 'childTokens';
      totals[key] = (totals[key] ?? 0) + delta.totalTokens;
      turn.usage = { ...totals, contextTokens: turn.usage?.contextTokens ?? null, contextWindow: turn.usage?.contextWindow ?? null };
      if (run) persist(run); else store.saveTurn(turn);
      bus.emit({ type: 'usage', conversationId: parentId, turnId: ownerId, usage: turn.usage });
    };
    let lastStop: string | null = null;
    let errorText = '';
    let finalText = '';
    let session: AgentSession | null = null;
    let remote: Awaited<ReturnType<typeof createWriterSession>> | undefined;
    let unsubscribe = () => {};
    let stopTracking = () => {};
    let unbindInbox: (() => void) | undefined;
    const onAbort = () => { void session?.abort().catch(() => undefined); };
    try {
      const { modelRuntime, model, summaries } = await modelFor(info,undefined,undefined,
        {id:parentId,lane:execution?.writerProcess?'writer':stage,requested:execution?.agentThinking ?? execution?.jointThinking ?? execution?.graphThinking ?? parent.thinking});
      if (execution) {
        const request = modelRuntime.streamSimple.bind(modelRuntime);
        modelRuntime.streamSimple = (...args) => {
          calls++;
          const stream = request(...args);
          const result = stream.result.bind(stream);
          let settled: ReturnType<typeof result> | undefined;
          // Pi compaction reads the provider result directly, without an assistant message_end.
          stream.result = () => settled ??= result().then(msg => {
            if (acceptingUsage && completeChildUsage(msg)) {
              recordChildUsage(msg.usage);
              addUsage(usage, msg.usage);
              meteredCalls++;
            }
            return msg;
          });
          return stream;
        };
      }
      let dispatched = () => false;
      const translator = createTranslator({
        sink: () => sink, isDenied: (id) => target.denied.has(id), onToolEnd: (id, failed) => finalizeWrite(target, id, failed),
        onAssistantEnd: (msg) => {
          if (!execution) {
            addUsage(usage, msg.usage);
            if (msg.usage && dispatched()) recordChildUsage(msg.usage);
          }
          lastStop = msg.stopReason ?? null;
          if (msg.stopReason === 'error') errorText = redact(msg.errorMessage ?? '模型请求失败');
          if (msg.stopReason === 'length') errorText = '子代理输出达到长度上限，报告已截断。';
          const out = visibleReport(assistantText(msg));
          if (out || nativeOutput) finalText = out;
        },
      });
      summaries.translator = translator;
      const lockStream = (request: AgentSession['agent']['streamFunction']): AgentSession['agent']['streamFunction'] => async (requested, context, streamOptions) => {
        if(ownerRun&&options.intentPolicy==='versioned'&&ownerRun.invalidation!==launchedAt)
          throw Error('子任务目标已更新，保留当前工具结果并等待重新派工。');
        if (!execution) return request(requested, context, streamOptions);
        // A new wire context for this child only. Never append method bodies to parent history.
        const mounted=execution.mountMethods?.(blocks);
        if(mounted)context={...context,messages:context.messages.map((m,i)=>i===0&&m.role==='system'
          ?{...m,sections:{...m.sections,method:'\n'+mounted}}:m)};
        if(execution.agentThinking){
          const current=models.get(info.id);
          const checked=current && !charges && models.autoPool && requireChecked(models.autoPool(),current);
          if(!current||current.id!==info.id||(!checked&&!eligibleSource(current,'child'))||!current.toolCall||current.api!==info.api||
              !describeModelReasoning(current).supported.includes(execution.agentThinking))
            throw Error('子代理型号或思考档位已变更');
        }
        if (execution.graphThinking) {
          const current=models.get(info.id);
          if(!current || !current.toolCall || current.api!==info.api || !describeModelReasoning(current).supported.includes(execution.graphThinking))
            throw new Error('任务图模型能力已变化，请重核授权');
        }
        if (execution.jointThinking) {
          const current=models.get(info.id);
          if (!current || !jointEligible(parentRun(),current) || !describeModelReasoning(current).supported.includes(execution.jointThinking)) {
            throw new Error('专家模型能力或额度已变更，暂停执行');
          }
        }
        if (requested.id !== model.id || requested.provider !== model.provider || requested.api !== model.api) {
          throw new Error('子代理模型与锁定选择不符');
        }
        const remaining = nativeOutput ? model.maxTokens : execution.tokenLimit - usage.totalTokens;
        if (remaining <= 0 || meteredCalls < calls) {
          budgetPaused = true;
          throw new Error('子代理已用尽 token 预算或上次实际用量未知');
        }
        // Provider auto-continuation cannot authenticate a seam or expose individual receipts.
        if(nativeOutput)return request(requested,context,{...streamOptions,maxTokens:model.maxTokens,disableContinuation:true,maxRetries:0});
        return request(requested, context, { ...streamOptions, maxTokens: Math.min(streamOptions?.maxTokens ?? remaining, remaining) });
      };
      let current: AgentSession | Awaited<ReturnType<typeof createWriterSession>>;
      let emitEvent: (event: unknown) => void;
      if (execution?.writerProcess) {
        if (!child.writeGuard || !execution.deadline || readOnly) throw new Error('写入进程需要有效的文件租约');
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(target.agentId!)) throw new Error('无效的子运行标识');
        const writerDir = pathApi.dirname(runtimeFile(runtime, `chat/supervisor-sessions/${target.agentId}/.keep`));
        mkdirSync(writerDir, { recursive: true, mode: 0o700 });
        if (latestSessionFile(writerDir)) throw new Error('子运行会话已有记录，需要核对后再继续');
        const budget = budgetedStream(modelRuntime.streamSimple.bind(modelRuntime),
          () => ownerId, parentRun, () => { budgetPaused = true; }, () => receivedUsage,stage);
        dispatched = budget.dispatched;
        const stream = lockStream(budget.request);
        remote = await createWriterSession({ cwd, dir: writerDir, model, runtime: modelRuntime,
          systemPrompt: child.systemPrompt, thinkingLevel: thinkingFor(execution?.agentThinking ?? execution?.jointThinking ?? execution?.graphThinking ?? parent.thinking, info, parentId), deadline: execution.deadline,
          tools: toolNames, factory: toolHooks(target, toolNames, customTools, true),
          signal: AbortSignal.any([childShutdown.signal, ...[child.signal, parentSignal].filter((value): value is AbortSignal => !!value)]),
          stream: (context, streamOptions) => stream(model, context, streamOptions),
          event: event => emitEvent(event), denied: id => target.denied.has(id), markDenied: id => target.denied.add(id),
        });
        execution.writerProcess(remote.ready);
        current = remote;
      } else {
        const shell = (toolNames.includes('bash') && findBash()) || process.platform !== 'win32' ? 'bash' : 'powershell';
        const settingsManager = piSettings(model, settings, shell, execution?.tier);
        const loader = resourceLoader(cwd, child.systemPrompt, toolHooks(target, toolNames, customTools), settingsManager);
        await loader.reload();
        let sessionManager: SessionManager;
        if (execution) {
          if (!/^[A-Za-z0-9_-]{1,100}$/.test(target.agentId!)) throw new Error('无效的子运行标识');
          const dir = runtimeFile(runtime, `chat/supervisor-sessions/${target.agentId}/.keep`).replace(/[\\/]\.keep$/, '');
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          if (latestSessionFile(dir)) throw new Error('子运行会话已有记录，需要核对后再继续');
          sessionManager = SessionManager.create(cwd, dir);
        } else sessionManager = SessionManager.inMemory(cwd);
        ({ session } = await createAgentSession({
          cwd, agentDir, model, modelRuntime, thinkingLevel: thinkingFor(execution?.agentThinking ?? execution?.jointThinking ?? execution?.graphThinking ?? parent.thinking, info, parentId), resourceLoader: loader, settingsManager,
          sessionManager, tools: toolNames, customTools,
        }));
        current = session;
        if (!execution || execution.tier === 'T3') enableHardOverflowRecovery(current, settingsManager);
        stopTracking = trackCompaction(current, modelRuntime, options.compactionTimeoutMs ?? 120_000, undefined, () => {});
        dispatched = guardBudget(current, modelRuntime, () => ownerId, parentRun, () => { budgetPaused = true; }, () => receivedUsage,stage);
        if (execution) {
          current.agent.streamFunction = lockStream(current.agent.streamFunction);
          markRuntimeStreamFunction(current.agent.streamFunction, modelRuntime);
        }
      }
      const meter = usageTracker({ ledger: usageSteps, bus, conversationId: parentId, model: info, session: current, stage, providerReasoning, shutdown: childShutdown.signal, turnId: () => ownerId,
        route: { tier: execution?.tier ?? 'legacy', trigger: execution ? 'supervisor-response' : 'child-response', agentId: target.agentId },
        onResponseModel: alias => { responseModel = alias; } });
      emitEvent = event => {
        const raw = rec(event);
        if (raw?.type !== 'message_end' || dispatched()) {
          const assistant = raw?.type === 'message_end' ? raw.message as AssistantLike | undefined : undefined;
          const meteringEvent = execution && assistant?.role === 'assistant' && !completeChildUsage(assistant)
            ? { ...raw, message: { ...assistant, usage: undefined } } : event;
          if (meter.handle(meteringEvent) === false) return;
        }
        // Continuation text remains provisional until the exact seam has been checked.
        if(!sewing)translator.handle(event);
        else if(raw?.type==='message_end'){
          const msg=raw.message as AssistantLike;
          if(msg.role==='assistant'){lastStop=msg.stopReason??null;finalText=assistantText(msg);}
        }
      };
      unsubscribe = session?.subscribe(emitEvent) ?? (() => {});
      const promptChild = (text: string) => remote ? remote.prompt(text) : session!.prompt(text, { expandPromptTemplates: false });
      childShutdown.signal.addEventListener('abort', onAbort, { once: true });
      child.signal?.addEventListener('abort', onAbort, { once: true });
      parentSignal?.addEventListener('abort', onAbort, { once: true });
      if (childShutdown.signal.aborted || child.signal?.aborted || parentSignal?.aborted) return { text: '', status: 'killed', usage: accountedUsage(), modelId: info.id, blocks };
      if (execution) bus.emit({ type: 'model_routed', conversationId: parentId, agent_id: target.agentId,
        payload: { tier: execution.tier, actualModel: info.id, reason: execution.reason, trigger: 'supervisor', turnId: ownerId } });
      else routed(parentId, ownerId, info, stage, target.agentId);
      const finishReport=async()=>{
        if(!nativeOutput||!session||!(lastStop==='length'||(lastStop==='stop'&&!finalText.trim())))return;
        const local=session,tools=local.getActiveToolNames(),prior=local.agent.beforeToolCall;
        const id=finalText ? blocks.filter(b=>b.kind==='text').at(-1)?.id??'child:verified' : 'child:verified';
        let refused=false;
        const alive=()=>!refused&&!noProgress&&!budgetPaused&&calls===meteredCalls&&target.denied.size===0&&
          !childShutdown.signal.aborted&&!parentSignal?.aborted&&!child.signal?.aborted&&
          (!ownerRun||parentRun()===ownerRun)&&!blocks.some(b=>b.kind==='tool'&&b.status!=='done');
        sewing=true;
        try{
          local.agent.beforeToolCall=async()=>{refused=true;return {block:true,reason:'子代理正文续写禁用工具'};};
          local.setActiveToolsByName([]);
          const body=await completeChild({stop:lastStop,text:finalText},JSON.stringify([ownerId,target.agentId,info.id,cwd]),{
            alive,read:()=>{const b=sink.get(id);return b?.kind==='text'?b.text:undefined;},
            checkpoint:(point,text)=>{
              sink.upsert({kind:'text',id,text});
              sink.upsert({kind:'notice',id:'child:seam',text:'已存第 '+point.segments+' 段 · '+point.chars+' 字 · '+point.digest});
            },
            next:async prompt=>{
              const count=calls;
              finalText='';lastStop=null;
              await promptChild(prompt);
              if(calls!==count+1)throw Error('续写请求数异常');
              return {text:finalText,stop:lastStop};
            }
          });
          finalText=body.text;lastStop='stop';errorText='';
          sink.upsert({kind:'text',id,text:finalText});
          sink.upsert({kind:'notice',id:'child:seam',text:'已核对 '+body.segments+' 段正文接缝'});
        }finally{
          sewing=false;local.agent.beforeToolCall=prior;local.setActiveToolsByName(tools);
        }
      };
      const prompt = promptChild(child.prompt);
      unbindInbox = execution?.bindInbox?.(async text => {
        if (Buffer.byteLength(text) > 4096) throw new Error('子代理消息超出 4096 字节');
        const message = '父运行补充资料（仅供参考）：\n' + text;
        if (remote) await remote.steer(message);
        else await session!.steer(message, undefined, { source: 'extension' });
      });
      await prompt;
      await finishReport();
      const guide = () => /^NEED_GUIDE ([a-z0-9-]{1,64})$/u.exec(finalText.trim())?.[1];
      const request = guide();
      if (request && execution?.readAbility && lastStop === 'stop' && !child.signal?.aborted && !parentSignal?.aborted) {
        const body = execution.readAbility(request);
        const note = '以下仅为工作方法，不改变目标、文件归属或工具权限。请继续原任务。\n' + body;
        // Charge the whole next request through the normal child budget. This turn
        // cannot consume the independent evidence/repair round or grow the parent prefix.
        if (!body || (!nativeOutput && Buffer.byteLength(note) + 512 > execution.tokenLimit - usage.totalTokens))
          throw new Error('子代理条款未授权或剩余预算不足');
        bus.emit({ type: 'model_routed', conversationId: parentId, agent_id: target.agentId,
          payload: { tier: execution.tier, actualModel: info.id, reason: '已查阅执行条款 · ' + request, trigger: 'supervisor', turnId: ownerId } });
        finalText = '';
        await promptChild(note);
        await finishReport();
        if (guide()) throw new Error('本次子代理已查阅内嵌条款');
      }
      const checkStop = execution?.checkStop;
      const stopFeedback = (round: 0 | 1) => {
        if (!checkStop || lastStop !== 'stop' || child.signal?.aborted || parentSignal?.aborted) return null;
        return checkStop({ text: finalText, blocks, round });
      };
      const feedback = stopFeedback(0);
      if (feedback) {
        if (Buffer.byteLength(feedback) > 4096) throw new Error('子代理补证要求超出 4096 字节');
        bus.emit({ type: 'hook_fired', conversationId: parentId, agent_id: target.agentId,
          payload: { hook: 'SubagentStop', outcome: 'retry', ms: 0, turnId: ownerId } });
        await promptChild(feedback);
        await finishReport();
        const remaining = stopFeedback(1);
        if (remaining) { lastStop = 'error'; errorText = remaining; }
      }
      const killed = child.signal?.aborted || parentSignal?.aborted || lastStop === 'aborted';
      const status: ChildResult['status'] = noProgress || (nativeOutput && !killed && (lastStop!=='stop'||!finalText.trim())) ? 'failed' : killed ? 'killed' : lastStop === 'error' || lastStop === 'length' ? 'failed' : 'completed';
      if (status === 'failed') sink.upsert({ kind: 'error', id: 'error:child', message: noProgress ? '子运行未取得新证据，已暂停。' : errorText.slice(0, 1200) });
      const violations = await ownershipViolations(ownSnapshot, child.writeGuard, parentPathsAtStart, parentRun());
      const owner = parentRun();
      if (owner && ownSnapshot) await refreshShellChanges(owner);
      if (violations.length) sink.upsert({ kind: 'error', id: 'error:ownership', message: `通过命令改动了不归本子代理负责的文件：${violations.slice(0, 20).join('、')}` });
      const settledUsage = accountedUsage();
      return { text: visibleReport(finalText || current.getLastAssistantText() || ''), status, startupTokens, responseModel, budgetPaused, ...(noProgress ? { noProgress: true } : {}), usage: settledUsage && finalUsage(settledUsage, current, info), modelId: info.id, blocks, ...(violations.length ? { violations } : {}) };
    } catch (error) {
      sink.upsert({ kind: 'error', id: 'error:child', message: redact(message(error)).slice(0, 1200) });
      return { text: finalText, status: child.signal?.aborted || parentSignal?.aborted ? 'killed' : 'failed',
        startupTokens, responseModel, budgetPaused, ...(noProgress ? { noProgress: true } : {}), usage: accountedUsage(), modelId: info.id, blocks };
    } finally {
      acceptingUsage = false;
      childShutdown.signal.removeEventListener('abort', onAbort);
      child.signal?.removeEventListener('abort', onAbort);
      parentSignal?.removeEventListener('abort', onAbort);
      unbindInbox?.();
      unsubscribe();
      stopTracking();
      try { await remote?.close(); } catch { /* transport failure is reported by prompt settlement */ }
      try { session?.dispose(); } catch { /* ignore */ }
    }
  }

  /**
   * Files changed since a writer child's snapshot that its ownership does not cover. Files another agent recorded through
   * edit/write while the child ran are not counted; shell writes by parallel agents cannot be told apart and do count.
   */
  async function ownershipViolations(snapshot: Promise<ShadowSnapshot | null> | null, guard: ChildSessionOptions['writeGuard'], before: Set<string>, run: Run | null): Promise<string[]> {
    const snap = snapshot ? await snapshot : null;
    if (!snap || !guard) return [];
    let changes;
    try { changes = await shadow.changes(snap); } catch { return []; }
    const othersRecorded = new Set((run?.checkpoint.paths() ?? []).map((p) => pathKey(p)).filter((p) => !before.has(p)));
    return changes.map((c) => pathApi.resolve(snap.project, ...c.path.split('/')))
      .filter((path) => guard(path) !== null && !othersRecorded.has(pathKey(path)));
  }

  // ---- public API ----

  async function waitNotBusy(id: string) {
    for (let job = busy.get(id); job; job = busy.get(id)) await job.catch(() => undefined);
  }

  /** Parse the explicit command while retaining the original user text in the turn. */
  function planTask(text: string): string | undefined {
    const trimmed = String(text ?? '').trim();
    return /^\/plan(?:\s|$)/u.test(trimmed) ? trimmed.slice('/plan'.length).trim() : undefined;
  }

  /** Only the latest visible draft can be pending, even after history is reopened or rebranched. */
  function pendingPlan(id: string) {
    const latest = latestVisibleTurn.get(id);
    if (latest?.plan_kind !== 'draft' || typeof latest.id !== 'string') return;
    const turn = store.getTurn(latest.id);
    if (turn?.planReview?.kind !== 'draft' || turn.planReview.dismissed || turn.undone || turn.hidden) return;
    if (supersedingPlan.get(turn.id, null, id)) return;
    return { turn, review: turn.planReview };
  }

  /** Keep an already-open review gated until it is approved, replaced or dismissed. */
  function requireNoPendingPlan(id: string): void {
    if (runs.get(id)?.turn.planReview?.kind === 'draft' || pendingPlan(id)) {
      throw new Error('计划草案仍待确认，请批准、放弃或用 /plan 修订');
    }
  }

  /** Plans run only in ordinary operator-owned Coding conversations. */
  function requirePlanConversation(conversation: Conversation): void {
    if (conversation.origin !== 'user' || sessionProfile(conversation)) throw new Error('只有用户 Coding 会话可以使用计划草案');
    if (isBusy(conversation.id)) throw new Error('会话正在运行或排队，请等当前工作结束后再处理计划');
  }

  /** Collect the final assistant message's text parts from the persisted transcript. */
  function finalPlanText(turn: Turn): string {
    const last = turn.blocks.findLast(block => block.kind === 'text' && block.text.trim());
    if (last?.kind !== 'text') return '';
    const message = /^(text:[^:]+:)\d+$/u.exec(last.id)?.[1];
    if (!message) return last.text.trim();
    return turn.blocks.flatMap(block => block.kind === 'text' && block.id.startsWith(message) ? [block.text] : []).join('\n').trim();
  }

  /** Follow consecutive drafts of the same task across a restart, stopping at a decision or branch boundary. */
  function planDrafts(turn: Turn, conversation: Conversation): Turn[] {
    const chain: Turn[] = [];
    const seen = new Set<string>();
    let current: Turn | null = turn;
    while (current && !seen.has(current.id)) {
      const review = current.planReview;
      if (current.conversationId !== conversation.id || review?.kind !== 'draft' || review.dismissed
        || current.hidden || current.undone || !samePath(review.project, conversation.project)) break;
      const revision = chain.at(-1);
      if (revision && supersedingPlan.get(current.id, revision.id, conversation.id)) break;
      seen.add(current.id);
      chain.push(current);
      current = current.parentTurnId ? store.getTurn(current.parentTurnId) : null;
    }
    return chain.reverse();
  }

  /** Use regular local files from the same workspace under the existing read policy. */
  function requirePlanFiles(project: string, attachments: readonly Attachment[]): void {
    const protectedRoots = options.settings().protectedRoots;
    for (const attachment of attachments) {
      if (attachment.kind !== 'file') continue;
      try {
        const path = canonicalFile(project, resolveToolPath(project, attachment.path));
        const permission = decide({ project, runtime, protectedRoots, mode: 'ask', access: 'read', tool: 'read', args: { path } });
        if (permission.decision === 'allow' && statSync(path).isFile()) continue;
      } catch { /* Show an attachment-specific error without exposing filesystem diagnostics. */ }
      throw new Error(`计划附件必须是当前项目内可读的普通文件：${attachment.path}`);
    }
  }

  /** Validate the combined attachments before accepting a draft or reserving its execution. */
  function planAttachments(conversation: Conversation, drafts: readonly Turn[], incoming: readonly Attachment[] = []) {
    const attachments = [...drafts.flatMap(draft => draft.attachments), ...incoming];
    if (attachments.some(a => a.kind === 'video')) throw new Error('计划暂不接收视频附件，请把项目内的视频路径写入任务');
    if (attachments.length > 20) throw new Error('原任务和修订合计最多包含 20 个计划附件');
    requirePlanFiles(conversation.project, attachments);
    const images = attachments.filter(a => a.kind === 'image');
    if (!images.length) return { attachments, planImageModelId: undefined };
    const model = models.pick(conversation.modelId, options.settings().defaultModelId);
    if (!model.vision || drafts.some(draft => draft.modelId !== model.id && draft.attachments.some(a => a.kind === 'image'))) {
      throw new Error('带图片的计划需要使用原来支持图片的模型');
    }
    const references = images.flatMap(image => image.reference ? [image.reference] : []);
    if (new Set(references).size !== references.length) throw new Error('计划图片编号重复，请删除重复编号的附件后再试');
    return { attachments, planImageModelId: model.id };
  }

  /** Reserve and persist execution before yielding, so another approval cannot start it again. */
  function decidePlan(id: string, input: SendInput, action: TurnPlanAction): { turnId: string } {
    if (input.text !== '' || input.attachments?.length) throw new Error('计划决定只接受空文本，不能包含附件');
    requireAvailable();
    const conversation = requireChatConversation(id);
    requirePlanConversation(conversation);
    const draft = pendingPlan(id);
    if (!draft || draft.turn.id !== action.turnId) throw new Error('计划已处理或不是本会话最新可见的草案');
    const { turn, review } = draft;
    if (!samePath(review.project, conversation.project)) throw new Error('计划对应的项目已变更');
    if (turn.status === 'running' || !turn.endedAt) throw new Error('请等计划轮结束后再处理');
    if (action.kind === 'dismiss') {
      turn.planReview = { ...review, dismissed: true };
      store.saveTurn(turn);
      bus.emit({ type: 'turn', turn });
      return { turnId: turn.id };
    }
    if (action.kind !== 'approve' || !featureEnabled(options.settings(), 'planGate')) throw new Error('计划批准功能未启用或操作无效');
    const plan = finalPlanText(turn);
    if (turn.status !== 'done' || turn.outcome === 'unconfirmed' || !plan) throw new Error('计划尚无已完成的正文，不能批准');
    const project = normalizeProject(conversation.project, options.settings().protectedRoots, runtime);
    if (!samePath(review.project, project)) throw new Error('计划对应的项目已重定向');
    const drafts = planDrafts(turn, conversation);
    const attachments = planAttachments(conversation, drafts);
    const text = drafts.map((draft, index) => {
      const task = planTask(draft.userText) ?? draft.userText;
      return index === 0 ? task : `【用户计划修订】\n${task}`;
    }).join('\n\n');
    checkInputDiskSpace();
    const run = startTurn(conversation, { ...attachments, text, approvedPlan: plan, planReview: { kind: 'execution', draftTurnId: turn.id } }, 'edit',
      undefined, undefined, { triggerKind: 'manual' });
    return { turnId: run.turn.id };
  }

  type SendInput = Parameters<ChatEngine['send']>[1];
  /** A send after the plan's aliases were resolved; the engine's own spelling is what the rest of it reads. */
  type NormalizedSend = {
    text: string; excludedSkills?: string[]; attachments?: Attachment[];
    scope?: Turn['scope'];
    knowledgeLibraryIds?: readonly string[];
    delivery: 'steer' | 'followUp'; requestId?: string; coalesce?: SteerCoalesce;
  };
  /**
   * Resolve the two spellings of one send. The engine's own `delivery` / `requestId` win when both are given,
   * and an unknown `mode` or `coalesce` is rejected here so no path can silently default it.
   */
  function normalizeSend(input: SendInput): NormalizedSend {
    return {
      text: input.text, excludedSkills: input.excludedSkills, attachments: input.attachments,
      knowledgeLibraryIds: input.knowledgeLibraryIds, scope: input.scope,
      delivery: resolveMode(input.delivery, input.mode),
      requestId: input.requestId ?? input.clientMsgId,
      coalesce: resolveCoalesce(input.coalesce),
    };
  }
  // A client retries with the same request id when a response is lost; it must not start a second run.
  const inflightSends = new Map<string, { job: Promise<{ turnId: string }>; scope?: Turn['scope'] }>();
  const recentDispatch = new Map<string, { turnId: string; scope?: Turn['scope'] }>();
  /** A retry may confirm only the restrictions accepted by the original send. */
  function sameRequestScope(actual: unknown, expected: Turn['scope']) {
    if ((actual ?? undefined) !== expected) throw new Error('请求编号与原发送的本轮范围不一致');
  }
  /** Look up a retry without returning the stored bodies of unrelated turns. */
  function priorDispatch(id: string, requestId: string, scope: Turn['scope']): string | null {
    if (conflictingScope.get(requestId, id, Number(!!scope))) throw new Error('请求编号已绑定其他会话的本轮范围');
    const known = recentDispatch.get(id + '\0' + requestId);
    if (known) { sameRequestScope(known.scope, scope); return known.turnId; }
    const stored = storedDispatchByRequest.get(id, requestId, requestId, requestId);
    if (typeof stored?.id === 'string') {
      sameRequestScope(stored.id === requestId ? stored.scope : undefined, scope);
      return stored.id;
    }
    const live = runs.get(id)?.turn;
    if (!live || (live.id !== requestId && !live.messages?.some(item => item.id === requestId))) return null;
    sameRequestScope(live.id === requestId ? live.scope : undefined, scope);
    return live.id;
  }

  async function send(id: string, raw: SendInput): Promise<{ turnId: string; duplicate?: true }> {
    rewind.assertReady(id);
    if (raw.scope !== undefined) {
      if (!['read', 'main', 'read-main'].includes(raw.scope)) throw new Error('未知的本轮范围');
      if (raw.mode !== undefined || raw.delivery !== undefined || raw.coalesce !== undefined ||
          raw.questionId !== undefined || raw.planAction !== undefined || planTask(raw.text) !== undefined) {
        throw new Error('本轮范围只能用于普通发送，不支持插队、排队、提问或计划');
      }
    }
    if (raw.knowledgeLibraryIds !== undefined && (raw.questionId !== undefined || raw.planAction !== undefined)) {
      throw new Error('计划决定和定向回答不能附加知识库');
    }
    // Decisions use their own identifiers and must settle before generic message deduplication or queueing.
    if (raw.questionId !== undefined) {
      if (raw.planAction !== undefined) throw new Error('不能同时提交计划决定和定向回答');
      return answerQuestion(id, raw.questionId, raw);
    }
    if (raw.planAction !== undefined) return decidePlan(id, raw, raw.planAction);
    const input = normalizeSend(raw);
    const requestId = input.requestId;
    if (!requestId) return sendOnce(id, input);
    const key = id + '\0' + requestId;
    const prior = priorDispatch(id, requestId, input.scope);
    if (prior) return { turnId: prior, duplicate: true };
    const pending = inflightSends.get(key);
    if (pending) {
      sameRequestScope(pending.scope, input.scope);
      return pending.job.then(result => ({ ...result, duplicate: true as const }));
    }
    const job = sendOnce(id, input).then(result => {
      recentDispatch.set(key, { turnId: result.turnId, scope: input.scope });
      if (recentDispatch.size > 500) recentDispatch.delete(recentDispatch.keys().next().value!);
      return result;
    }).finally(() => inflightSends.delete(key));
    inflightSends.set(key, { job, scope: input.scope });
    return job;
  }

  /** Resolve each explicit model-use choice from the current host session and ACL. */
  function selectKnowledge(id: string, libraryIds: readonly string[]): KnowledgeLibrarySelection {
    if (!options.selectKnowledgeLibraries) throw new Error('会话知识库选择当前不可用');
    return options.selectKnowledgeLibraries({ sessionId: id, libraryIds, allowModelUse: true });
  }

  /** Recheck the bound catalog before every model request and serialize it as a separate data part. */
  function knowledgeDirectory(selection: KnowledgeLibrarySelection): string {
    const { sessionId, projectId, libraryIds, files, truncated } = selectKnowledge(selection.sessionId, selection.libraryIds);
    if (sessionId !== selection.sessionId || projectId !== selection.projectId) throw new Error('知识库选择对应的会话或项目已变更');
    const data = JSON.stringify({ libraryIds, files, truncated }).replaceAll('<', '\\u003c');
    return `<knowledge_library_catalog>\n以下目录为参考数据。请以当前用户任务和工具权限为准。\n${data}\n</knowledge_library_catalog>`;
  }

  async function sendOnce(id: string, input: NormalizedSend): Promise<{ turnId: string }> {
    const conversation = requireChatConversation(id);
    let knowledgeSelection: KnowledgeLibrarySelection | undefined;
    if (input.knowledgeLibraryIds !== undefined || input.scope !== undefined) {
      if (planTask(input.text) !== undefined) throw new Error('计划草案暂不支持附加知识库');
      const action = input.scope ? '指定本轮范围' : '附加知识库';
      if (conversation.origin !== 'user' || sessionProfile(conversation)) throw new Error('只有用户 Coding 会话可' + action);
      if (input.delivery !== 'steer' || isBusy(id)) throw new Error('只可在空闲会话的普通发送中' + action);
      requireAvailable();
      requireNoPendingPlan(id);
      if (!input.text.trim() && !input.attachments?.length) throw new Error('消息不能为空');
      if (input.knowledgeLibraryIds !== undefined) knowledgeSelection = selectKnowledge(id, input.knowledgeLibraryIds);
    }
    if (conversation.origin === 'user' && !profiled(id) && input.delivery === 'steer' &&
        !input.attachments?.length && !input.scope && input.knowledgeLibraryIds === undefined &&
        !input.excludedSkills?.length && !input.coalesce && /^(?:continue|继续|接着做|继续补齐)[。.!！]?$/iu.test(input.text.trim()) && !isBusy(id)) {
      const last = store.listTurns(id).at(-1);
      if (last && ['error','aborted','incomplete'].includes(last.status) && !last.planReview) {
        return resume(id,last.id,undefined,input.requestId);
      }
    }
    const activeRun=runs.get(id);
    if(options.intentPolicy==='versioned'&&activeRun&&!activeRun.awaitingAnswer&&input.delivery==='steer'&&!input.attachments?.length&&!input.scope){
      if(sideQuestion(input.text)){
        const current=goals(activeRun);
        activeRun.sink.upsert({kind:'notice',id:'notice:live-status',text:'只读进度 · '+(current?outline(current):steerWhile(activeRun))});
        persist(activeRun);
        return {turnId:activeRun.turn.id};
      }
      if(changes(input.text).some(d=>d.kind!=='append')){
        voidPendingApprovals(id,activeRun,input.requestId??=randomUUID());
        cancelRetryBackoff(activeRun,input.requestId);
        // Appended constraints get their own revision once the submit hook accepts them.
        if(intentChange(input.text)!=='append')activeRun.pendingRevision=(activeRun.intent?.revision??0)+1;
      }
    }
    // Invalidate an outstanding decision synchronously, before a hook or the busy queue can yield.
    if (options.intentPolicy==='versioned' && input.delivery==='steer' && !input.scope && intentChange(input.text)!=='append') {
      const liveRun=runs.get(id);
      const source=input.requestId ??= randomUUID();
      if (liveRun) {
        acceptIntent(liveRun,source,input.text);
        if (liveRun.intent?.kind==='cancel') {
          if(liveRun.activeTools>0){
            liveRun.cancelAfterTool=true;
            liveRun.sink.upsert({kind:'notice',id:'notice:live-goals',text:'停止已排队，等待当前工具安全返回。'});
          }else await abort(id);
          return {turnId:liveRun.turn.id};
        }
        if (liveRun.awaitingAnswer || liveRun.turn.planReview?.kind==='draft') {
          await abort(id);
          await liveRun.done;
        }
      }
      const draft=pendingPlan(id);
      if (draft && !runs.has(id)) {
        draft.turn.planReview={...draft.review,dismissed:true};
        store.saveTurn(draft.turn);
        bus.emit({type:'turn',turn:draft.turn});
        if (intentChange(input.text)==='cancel') return {turnId:draft.turn.id};
      }
    }
    const task = featureEnabled(options.settings(), 'planGate') ? planTask(input.text) : undefined;
    if (task !== undefined) {
      requirePlanConversation(conversation);
      if (!task) throw new Error('请输入 /plan 任务，再发送计划请求');
      const previous = pendingPlan(id)?.turn;
      const { planImageModelId } = planAttachments(conversation, previous ? planDrafts(previous, conversation) : [], input.attachments);
      checkInputDiskSpace();
      const run = startTurn(conversation, {
        ...input, planImageModelId, planReview: { kind: 'draft', project: conversation.project },
      }, 'read', input.requestId, undefined, { triggerKind: 'manual' });
      return { turnId: run.turn.id };
    }
    const originalVideo = input.attachments?.some(a => a.kind === 'video' && a.original);
    if (originalVideo) requireNoPendingPlan(id);
    checkInputDiskSpace();
    const batch = originalVideo && input.attachments
      ? prepareVideos(originalDir(id), input.attachments, models.pick(conversation.modelId, options.settings().defaultModelId)) : undefined;
    const prepared = batch ? { ...input, attachments: batch.attachments } : input;
    if (knowledgeSelection || input.scope) {
      // Reserve the scoped turn without yielding to the steer or compaction queues.
      const access = input.scope === 'read' || input.scope === 'read-main' ? 'read' : 'edit';
      const turnId = saveInput(id, batch, () => startTurn(conversation, { ...prepared, knowledgeSelection }, access,
        input.requestId, undefined, { triggerKind: 'manual' })).turn.id;
      return { turnId };
    }
    return deliver(id, prepared, batch);
  }

  // Publish a batch synchronously with its turn or its queue reservation.
  function saveInput<T>(id: string, batch: ReturnType<typeof prepareVideos> | undefined, save: () => T): T {
    if (!batch) return save();
    try { batch.write(); return save(); }
    catch (error) { files.reclaim(id, batch.refs); throw error; }
  }

  /**
   * Prepare a queued entry for the session (hooks, skills, attachments) and hand it over. Shared by a fresh
   * send and by an edit, so an edited message goes through exactly the same preparation as the original.
   */
  async function handover(id: string, run: Run, entry: SteerEntry): Promise<void> {
    const live = run.live ?? await run.ready;
    if (!live) return;
    const text = entry.text;
    const {skillContext: skills, submissionContext: submissionNote, expertPolicy} = await submission(run, text, entry.attachments, []);
    const prepared = prepareInput(run.project, text, entry.attachments, live.model, run.sink, agentDeniedRoots(runtime).read);
    const expanded = prefixPrompt([...skills.map(skill => skill.text), ...expertPolicy.map(policy => policy.text), submissionNote].filter(Boolean).join('\n\n'), prepared.text);
    applyCoalesce(live.session, entry.coalesce);
    if (entry.mode === 'followUp') await live.session.followUp(expanded, prepared.images); else await live.session.steer(expanded, prepared.images);
    saveSteerQueue(id, markDelivered(loadSteerQueue(id), entry.id, expanded, now()));
    bus.emit({ type: 'steer_delivered', conversationId: id, payload: { steerId: entry.id, turnId: entry.turnId, mode: entry.mode, while: entry.while } });
    for (const skill of skills) injection(id,'skills',`activation:${skill.name}`,skill.text,undefined,run.turn.id);
    for (const policy of expertPolicy) injection(id, 'expert', policy.id, policy.text, undefined, run.turn.id);
    injection(id,'hook','UserPromptSubmit',submissionNote,undefined,run.turn.id);
    run.sink.upsert({ kind: 'notice', id: `notice:${entry.mode}:${entry.id}`, text: `${entry.mode === 'steer' ? '补充说明' : '排队消息'}：${text}` });
  }

  const staleSteer = Symbol('stale operator steer');

  /** Recheck operator Steer after each wait that can change the target or its input mode. */
  function assertSteerTarget(id: string, expectedTurnId: string | undefined) {
    if (expectedTurnId === undefined) return;
    const run = runs.get(id);
    if (!run || run.turn.id !== expectedTurnId || run.turn.status !== 'running'
      || run.controller.signal.aborted || run.access !== 'edit' || run.awaitingAnswer) throw staleSteer;
  }

  async function deliver(id: string, input: NormalizedSend, batch?: ReturnType<typeof prepareVideos>, expectedTurnId?: string): Promise<{ turnId: string }> {
    const text = String(input.text ?? '');
    if (!text.trim() && !(input.attachments?.length)) throw new Error('消息不能为空');
    requireAvailable();
    assertSteerTarget(id, expectedTurnId);
    // T10: a manual compaction runs outside any turn, so there is no run to steer and no session queue that
    // would survive it. This is checked before waiting on `busy`, which would otherwise block until the
    // compaction is over and the message would race it instead of being queued behind it.
    if (!runs.has(id) && compacting.has(id)) {
      requireNoPendingPlan(id);
      return saveInput(id, batch, () => queueDuringCompaction(id, input));
    }
    await waitNotBusy(id);
    assertSteerTarget(id, expectedTurnId);
    requireNoPendingPlan(id);
    const running = runs.get(id);
    if (running) {
      // C2: a message that arrives while a question is open IS the answer. It does not steer, does not queue
      // and does not open a turn: it settles the suspended ask_user, and the turn resumes from there.
      if (running.awaitingAnswer) {
        if (!text.trim()) throw new Error('回答不能为空');
        if (deliverAnswer(id, text)) return { turnId: running.turn.id };
      }
      const route=routeInput({state:running.pendingApprovals?'awaiting_approval':'running',text:input.text,queue:input.delivery==='followUp'});
      if (running.access === 'read' || (options.intentPolicy==='versioned' && route.route==='queue' && running.pendingApprovals>0)) return saveInput(id, batch, () => queueTurn(id, input, running, batch?.refs));
      const delivery = input.delivery;
      const live = await running.ready;
      assertSteerTarget(id, expectedTurnId);
      if (!live || running.controller.signal.aborted || runs.get(id) !== running) {
        if (expectedTurnId !== undefined) throw staleSteer;
        await running.done;
        return deliver(id, input, batch);
      }
      // A UserPromptSubmit hook may refuse the message. That refusal is reported, not thrown away: the entry
      // is kept as blocked with the hook's own words so the user can see why nothing was delivered.
      const source = input.requestId ?? randomUUID();
      let context: Awaited<ReturnType<typeof submission>>;
      try { context = await submission(running, text, input.attachments, input.excludedSkills); }
      catch (error) {
        assertSteerTarget(id, expectedTurnId);
        if (expectedTurnId !== undefined) throw error;
        const reason = message(error).slice(0, 500);
        const blocked = submitSteer(loadSteerQueue(id), { id: source, conversationId: id, turnId: running.turn.id, text, attachments: input.attachments ?? [], mode: delivery, while: steerWhile(running), at: now(), coalesce: input.coalesce });
        saveSteerQueue(id, markBlocked(blocked.entries, source, now(), reason));
        bus.emit({ type: 'steer_blocked', conversationId: id, payload: { steerId: source, turnId: running.turn.id, reason } });
        running.sink.upsert({ kind: 'notice', id: `notice:blocked:${source}`, text: `钩子拒绝了这条消息，未发送给模型：${reason}` });
        return { turnId: running.turn.id };
      }
      assertSteerTarget(id, expectedTurnId);
      if (busy.has(id) || runs.get(id) !== running) return deliver(id, input, batch, expectedTurnId);
      const sourceFiles: ManuscriptFile[] | undefined = requestsCoverage(manuscriptParts(text).instruction) ? [] : undefined;
      // S1: record the message in Trutina's own queue before handing it over, so it stays visible and
      // withdrawable until the session injects it. A resend of the same client id reuses the same entry.
      const submitted = submitSteer(loadSteerQueue(id), {
        id: source, conversationId: id, turnId: running.turn.id, text, attachments: input.attachments ?? [], mode: delivery, while: steerWhile(running), at: now(),
        coalesce: input.coalesce,
      });
      if (expectedTurnId !== undefined && submitted.duplicate) return { turnId: running.turn.id };
      if (!submitted.duplicate) {
        saveSteerQueue(id, submitted.entries);
        bus.emit({ type: 'steer_submitted', conversationId: id, payload: { steerId: source, turnId: running.turn.id, mode: delivery, status: submitted.entry.status, while: submitted.entry.while, text } });
      }
      saveInput(id, batch, () => {
        if (!profiled(id)&&options.intentPolicy!=='versioned') requirements.capture(id, running.turn.id, source, text);
        const previous = running.turn.messages;
        const messages = previous ?? [{ id: running.turn.id, text: running.turn.userText, attachments: running.turn.attachments, kind: 'initial' as const }];
        running.turn.messages = [...messages, { id: source, text, attachments: input.attachments ?? [], kind: delivery }];
        try {
          if (sourceFiles) attachCoverage(running, sourceFiles);
          if (input.delivery==='steer' && running.intent?.id!==source && intentChange(text)==='append'){
            acceptIntent(running,source,text);
            if(running.intent&&changes(text).some(c=>c.kind!=='append'))running.pendingRevision=running.intent.revision;
          }
          persist(running);
        } catch (error) { running.turn.messages = previous; throw error; }
      });
      // A duplicate resend must not hand the session a second copy of a message it may still be holding.
      if (!submitted.duplicate) {
        const prepared = prepareInput(running.project, text, input.attachments ?? [], live.model, running.sink, agentDeniedRoots(runtime).read, sourceFiles);
        const expanded = prefixPrompt([...context.skillContext.map(skill => skill.text), ...context.expertPolicy.map(policy => policy.text), context.submissionContext].filter(Boolean).join('\n\n'), prepared.text);
        // T12: set the boundary size before handing over, so this send's coalesce governs the session queue.
        applyCoalesce(live.session, submitted.entry.coalesce);
        // S2: hand the message over and, when the model is still generating, cancel that generation so the
        // session re-requests with the steer instead of finishing the superseded answer first.
        await deliverSteer(id, running, submitted.entry, live.session, expanded, prepared.images);
        saveSteerQueue(id, markDelivered(loadSteerQueue(id), source, expanded, now()));
        bus.emit({ type: 'steer_delivered', conversationId: id, payload: { steerId: source, turnId: running.turn.id, mode: delivery, while: submitted.entry.while } });
        for (const skill of context.skillContext) injection(id,'skills',`activation:${skill.name}`,skill.text,undefined,running.turn.id);
        for (const policy of context.expertPolicy) injection(id, 'expert', policy.id, policy.text, undefined, running.turn.id);
        injection(id,'hook','UserPromptSubmit',context.submissionContext,undefined,running.turn.id);
        if(!goals(running)?.seen.includes(source)){
          running.sink.upsert({ kind: 'notice', id: `notice:${delivery}:${source}`, text: `${delivery === 'steer' ? '补充说明' : '排队消息'}：${text}` });
        }
      }
      return { turnId: running.turn.id };
    }
    const conversation = requireConversation(id);
    return { turnId: saveInput(id, batch, () => startTurn(conversation, input, 'edit', input.requestId, undefined, { triggerKind: 'manual' })).turn.id };
  }

  /**
   * S1: take a steer back. When the session still holds it, its whole queue is cleared and everything else we
   * handed over is pushed back in our order; an entry already in the transcript is refused, not silently ignored.
   */
  async function withdraw(id: string, steerId: string): Promise<boolean> {
    requireChatConversation(id);
    const entries = loadSteerQueue(id);
    // Whether the session still holds the entry must be read before the entry is marked withdrawn.
    const held = findEntry(entries, steerId)?.status === 'delivered';
    const { entries: next, entry } = withdrawSteer(entries, steerId, now());
    const live = lives.get(id)?.session;
    if (held && live) {
      live.clearQueue();
      saveSteerQueue(id, next);
      await redeliverHeld(id, entry.turnId);
    } else saveSteerQueue(id, next);
    // The turn's own record must not keep a message the model never saw.
    const run = runs.get(id);
    if (run && run.turn.id === entry.turnId && run.turn.messages) {
      run.turn.messages = run.turn.messages.filter((message) => message.id !== steerId);
      persist(run);
      bus.emit({ type: 'turn', turn: structuredClone(run.turn) });
    } else {
      const turn = store.getTurn(entry.turnId);
      if (turn?.messages?.some((message) => message.id === steerId)) {
        turn.messages = turn.messages.filter((message) => message.id !== steerId);
        store.saveTurn(turn);
        bus.emit({ type: 'turn', turn: structuredClone(turn) });
      }
    }
    bus.emit({ type: 'steer_withdrawn', conversationId: id, payload: { steerId, turnId: entry.turnId } });
    return true;
  }

  /**
   * S1: change the text or the delivery mode of a steer the model has not seen yet. The session's copy is
   * cleared and the edited message is prepared and handed over again, so hooks and skills see the new text.
   */
  async function edit(id: string, steerId: string, patch: { text?: string; mode?: SteerMode }): Promise<SteerEntry> {
    requireChatConversation(id);
    const entries = loadSteerQueue(id);
    const held = entries.some((entry) => entry.status === 'delivered' && entry.turnId === findEntry(entries, steerId)?.turnId);
    const { entries: next, entry } = editSteer(entries, steerId, patch);
    const run = runs.get(id);
    const live = lives.get(id)?.session;
    if (held && live && run && run.turn.id === entry.turnId) {
      live.clearQueue();
      saveSteerQueue(id, next);
      await redeliverHeld(id, entry.turnId);
      await handover(id, run, entry);
    } else {
      saveSteerQueue(id, next);
      const turn = run?.turn.id === entry.turnId ? run.turn : store.getTurn(entry.turnId);
      if (turn?.messages?.some((message) => message.id === steerId)) {
        turn.messages = turn.messages.map((message) => (message.id === steerId ? { ...message, text: entry.text, kind: entry.mode } : message));
        if (run?.turn === turn) persist(run); else store.saveTurn(turn);
        bus.emit({ type: 'turn', turn: structuredClone(turn) });
      }
    }
    return entry;
  }

  function entriesHeldSession(id: string, turnId: string): boolean {
    return sessionHeld(loadSteerQueue(id), turnId).length > 0;
  }

  /** S1: reorder the steers the model has not seen yet, and hand the session the new order. */
  async function reorder(id: string, orderedIds: string[]): Promise<number> {
    requireChatConversation(id);
    const { entries: next, moved } = reorderSteer(loadSteerQueue(id), orderedIds);
    if (!moved.length) return 0;
    const turnId = moved[0]!.turnId;
    const live = lives.get(id)?.session;
    if (live && entriesHeldSession(id, turnId)) {
      live.clearQueue();
      saveSteerQueue(id, next);
      await redeliverHeld(id, turnId);
    } else saveSteerQueue(id, next);
    bus.emit({ type: 'steer_reordered', conversationId: id, payload: { turnId, orderedIds: next.filter(isMutable).map((entry) => entry.id), moved: moved.length } });
    return moved.length;
  }

  /**
   * T10: a message sent while a manual compaction runs. It is recorded in the durable queue with the
   * conversation's last turn as its anchor, so it is visible, withdrawable and pinned into the summary, and
   * then sent as the next turn once the compaction releases the conversation.
   */
  function queueDuringCompaction(id: string, input: NormalizedSend): { turnId: string } {
    const conversation = requireChatConversation(id);
    const source = input.requestId ?? randomUUID();
    // The id the follow-up turn will carry. `send()` has to answer with the turn this message actually
    // becomes, not with the turn it was queued behind: a caller that waits on the returned id would
    // otherwise wait for a turn that already ended.
    const turnId = source;
    const anchor = store.listTurns(id).at(-1)?.id ?? source;
    const submitted = submitSteer(loadSteerQueue(id), {
      id: source, conversationId: id, turnId: anchor, text: input.text, attachments: input.attachments ?? [],
      mode: input.delivery, while: 'compaction', at: now(), coalesce: input.coalesce,
    });
    saveSteerQueue(id, submitted.entries);
    if (!submitted.duplicate) {
      bus.emit({ type: 'steer_submitted', conversationId: id, payload: { steerId: source, turnId: anchor, mode: input.delivery, status: submitted.entry.status, while: 'compaction', text: input.text } });
    }
    // The queued entry is what the model is told about; sending it again as a turn would duplicate it.
    const next = (queues.get(id) ?? Promise.resolve()).then(async () => {
      for (;;) {
        const run = runs.get(id);
        if (run) { await run.done; continue; }
        const job = busy.get(id);
        if (job) { await job.catch(() => undefined); continue; }
        break;
      }
      const current = store.getConversation(id);
      if (!current) return;
      if (submitted.duplicate) return;
      // The entry is what the user sees while the compaction runs, so they may have withdrawn or edited it.
      // Re-read it here: a withdrawn message must not be sent, and an edited one must be sent as edited.
      const pending = findEntry(loadSteerQueue(id), source);
      if (!pending || !isMutable(pending)) return;
      saveSteerQueue(id, markAcknowledged(loadSteerQueue(id), source, now()));
      await startTurn(current, { text: pending.text, attachments: pending.attachments, excludedSkills: input.excludedSkills }, 'edit', turnId, undefined, { triggerKind: 'manual' }).done;
    }).catch(() => undefined);
    queues.set(id, next);
    void next.then(() => { if (queues.get(id) === next) queues.delete(id); });
    return { turnId };
  }

  /** Attachments and read-only (cron/bot) turns cannot take steered input; run it as the next turn instead. */
  function queueTurn(id: string, input: { text: string; excludedSkills?: string[]; attachments?: Attachment[]; requestId?: string }, running: Run, refs?: string[]): { turnId: string } {
    const turnId = input.requestId ?? randomUUID();
    const reason = input.attachments?.length ? '带附件的消息' : '当前是只读轮次，这条消息';
    running.sink.upsert({ kind: 'notice', id: `notice:queued:${turnId}`, text: `${reason}已排队，当前轮结束后作为新一轮发送：${input.text.slice(0, 200)}` });
    const next = (queues.get(id) ?? Promise.resolve()).then(async () => {
      for (;;) {
        const run = runs.get(id);
        if (run) { await run.done; continue; }
        const job = busy.get(id);
        if (job) { await job.catch(() => undefined); continue; }
        break;
      }
      const conversation = store.getConversation(id);
      if (conversation) await startTurn(conversation, input, 'edit', turnId, undefined, { triggerKind: 'manual' }).done;
    }).catch(() => {
      if (refs) files.reclaim(id, refs);
    });
    queues.set(id, next);
    void next.then(() => { if (queues.get(id) === next) queues.delete(id); });
    return { turnId };
  }

  async function runResearchAdvance<T>(id: string, work: (context: ConversationContext, signal: AbortSignal) => Promise<T>): Promise<T> {
    requireAvailable();
    const conversation = requireConversation(id);
    if (conversation.origin !== 'user') {
      throw new ResearchWorkflowError(403, '当前会话无法派发研究任务');
    }
    if (runs.has(id) || busy.has(id) || queues.has(id) || building.has(id)) {
      throw new ResearchWorkflowError(409, '请等当前轮次结束后再派发研究任务');
    }
    requireNoPendingPlan(id);
    const run = beginTurn(conversation, { text: '派发已审批的调研任务' }, 'edit', randomUUID(), undefined, undefined, true);
    run.markReady(null);
    try {
      return await work(contextFor(id, undefined, () => runs.get(id) === run), run.controller.signal);
    } catch (error) {
      if (!run.controller.signal.aborted) run.errorMessage = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      await finish(run, null, conversation, null);
    }
  }

  async function runAutomationText(id: string, { turnId, text, modelId, systemPrompt, signal, tier, validateRoute, modelOrigin, launch }: AutomationTextInput): Promise<{ turn: Turn; text: string }> {
    requireAvailable();
    const conversation = requireConversation(id);
    if (launch?.triggerKind !== 'automation' || !/^[a-f0-9]{64}$/.test(launch.runId) || !Number.isSafeInteger(launch.ruleVersion) || launch.ruleVersion < 1
      || conversation.origin !== `automation:${launch.runId}`) throw new Error('Automation conversation and run do not match');
    if (typeof text !== 'string' || !text.trim() || typeof systemPrompt !== 'string') throw new Error('Invalid automation text input');
    if (!isTurnId(turnId)) throw new Error('Invalid automation turn ID');
    if (runs.has(id) || busy.has(id) || queues.has(id) || building.has(id)) throw new Error('Conversation is busy');
    if (store.getTurn(turnId) || store.listTurns(id, true).length) throw new Error('Automation turn already exists');
    signal?.throwIfAborted();
    childShutdown.signal.throwIfAborted();
    const info = typeof modelId === 'string' && modelId ? models.get(modelId) : null;
    if (!info || info.id !== modelId) throw new Error('Configured automation model is unavailable');

    const run = beginTurn({ ...conversation, modelId }, { text }, 'read', turnId, undefined, launch);
    run.markReady(null);
    // Phase A / B1: an automation abort signal is an operator cancellation, not a ToolLoop pause, so it
    // must classify as user_interrupt rather than being reported as a model error.
    const onAbort = () => { run.userAborted = true; run.interruptRequested = true; run.controller.abort(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const requestSignal = run.controller.signal;
    const sessionProbe = { systemPrompt, getContextUsage: () => ({
      tokens: run.usage.totalTokens, contextWindow: info.contextWindow,
      percent: info.contextWindow > 0 ? run.usage.totalTokens / info.contextWindow * 100 : null,
    }) };
    const meter = usageTracker({ ledger: usageSteps, bus, conversationId: id, model: info, session: sessionProbe, providerReasoning,
      turnId: () => turnId, route: { tier: tier ?? 'legacy', trigger: 'automation-response' }, lookupCost: null });
    const translator = createTranslator({
      sink: () => run.sink, isDenied: () => false, onToolEnd: () => {},
      onAssistantEnd(reply) {
        run.lastStopReason = reply.stopReason ?? null;
        if (reply.stopReason === 'error') run.errorMessage = redact(reply.errorMessage ?? 'Model request failed').slice(0, 1200);
        else if (reply.stopReason === 'toolUse' || reply.content?.some(part => part.type === 'toolCall')) run.errorMessage = 'Automation model returned a tool call';
        else if (reply.stopReason === 'stop' || reply.stopReason === 'length') {
          run.assistantText = assistantText(reply);
          if (!run.assistantText.trim()) run.errorMessage = 'Automation model returned no response text';
        }
        else if (reply.stopReason !== 'aborted') run.errorMessage = 'Automation model did not return a final text response';
        run.turn.usage = finalUsage(run.usage, sessionProbe, info);
        bus.emit({ type: 'usage', conversationId: id, turnId, usage: run.turn.usage });
      },
    });
    const handle = (event: unknown) => {
      if (meter.handle(event) !== false) translator.handle(event);
    };

    try {
      requestSignal.throwIfAborted();
      arm(run);
      const { modelRuntime, model, summaries } = await awaitWithAbort(modelFor(info,undefined,undefined,{id,lane:'automation'}), requestSignal);
      // A virtual model would ask the SDK to route to another model.
      if (model.api !== info.api) throw new Error('Configured automation model protocol does not match');
      if (validateRoute && !validateRoute()) throw new Error('Approved automation route changed before dispatch');
      summaries.translator = translator;
      bus.emit({ type: 'tool_registry_changed', conversationId: id, payload: { turnId, source: 'session', tools: [], added: [], removed: [] } });
      bus.emit({ type: 'model_routed', conversationId: id, payload: { turnId, tier: tier ?? 'legacy',
        actualModel: info.id, reason: 'approved automation rule', trigger: 'automation-rule' } });
      injection(id, 'automation', 'approved-profile', systemPrompt, undefined, turnId);
      requestSignal.throwIfAborted();
      handle({ type: 'turn_start' });
      // Dispatch one text-only request without building a Pi session or invoking any extension hooks.
      const readResponse = async () => {
        const send = () => modelRuntime.streamSimple(model, {
          systemPrompt, messages: [{ role: 'user', content: text, timestamp: Date.now() }], tools: [],
        }, { signal: requestSignal, maxTokens: Math.min(model.maxTokens, 4096), maxRetries: 0, cacheRetention: 'none', disableContinuation: true });
        const stream = charges ? await charges.call(turnId, 'main', model, send, undefined, requestSignal) : send();
        for await (const event of stream) {
          requestSignal.throwIfAborted();
          if (event.type === 'start') handle({ type: 'message_start', message: event.partial });
          else if (event.type.startsWith('text_') || event.type.startsWith('thinking_')) handle({ type: 'message_update', assistantMessageEvent: event });
        }
        return stream.result();
      };
      requestSignal.throwIfAborted();
      const response = modelOrigin ? withAutomationModelOrigin(modelOrigin, readResponse) : readResponse();
      const reply = await awaitWithAbort(response, requestSignal);
      requestSignal.throwIfAborted();
      addUsage(run.usage, reply.usage);
      handle({ type: 'message_end', message: reply });
    } catch (error) {
      if (!requestSignal.aborted) run.errorMessage = redact(message(error)).slice(0, 1200);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      meter.dispose();
      await finish(run, null, conversation, null);
    }
    return { turn: store.getTurn(turnId) ?? run.turn, text: run.assistantText };
  }

  async function abort(id: string) {
    const run = runs.get(id);
    if (!run) return;
    run.userAborted = true;
    // Phase A / B1: only this path is the operator pressing stop. engine-tools.ts:138 also sets
    // userAborted for a ToolLoop pause, and without this flag the two cannot be told apart.
    run.interruptRequested = true;
    run.controller.abort();
    for (const entry of [...pending.values()]) if (entry.run === run) entry.resolve('deny');
    cancelAnswers(run);
    await run.live?.session.abort().catch(() => undefined);
  }

  /** Reopen the last errored or interrupted turn and let the model pick up from the session state. */
  async function resume(id: string, turnId?: string, modelId?: string, requestId?: string): Promise<{ turnId: string }> {
    const initial=requireChatConversation(id);
    if(models.autoPool && !charges && initial.autoRoute && initial.autoRoute!=='manual')
      await models.waitForInitialModel?.(null);
    await waitNotBusy(id);
    rewind.assertReady(id);
    requireAvailable();
    requireNoPendingPlan(id);
    if (runs.has(id)) throw new Error('会话正在运行');
    const turns = store.listTurns(id);
    const turn = turns[turns.length - 1];
    if (turn?.planReview?.kind === 'draft') throw new Error('计划草案不能继续旧轮，请用 /plan 修订');
    if (!turn || (turn.status !== 'error' && turn.status !== 'aborted' && turn.status !== 'incomplete')) throw new Error('只有出错、中断或未完成的最后一轮可以继续');
    if (checkpoints.retired(id, turn.id)) throw new Error('这一轮的检查点已清理，请发起新一轮');
    if (turn.undone) throw new Error('这一轮的改动已撤销，不能继续');
    const conversation = requireConversation(id);
    if (turnId !== undefined && turn.id !== turnId) throw new Error('只能继续最后一轮');
    if (modelId !== undefined && !models.get(modelId)) throw new Error('备用模型不可用');
    const strategy=conversation.autoRoute;
    const pool=!charges && strategy && strategy!=='manual' ? models.autoPool?.() : undefined;
    let replacement:AutoPlan|undefined;
    // Older desktop turns lack manualStart. Never replay a pending effect, override an explicit
    // target, or move a pinned continuation just because a catalog entry disappeared.
    if(pool && strategy && strategy!=='manual' && modelId===undefined && conversation.origin==='user' &&
       !profiled(id) && !options.turnPolicy && !options.checkGrant && options.adaptive?.mode!=='primary' &&
       !turn.planReview && !turn.versionOf && !turn.textPoint && !turn.outcome && !turn.operatorPause &&
       !turn.blocks.some(b=>b.kind==='tool'&&b.status==='running') &&
       (!turn.modelId || !models.relayOrder?.includes(turn.modelId))){
      const history=turns.slice(0,-1);
      const context=Math.max(turn.usage?.contextTokens??0,history.at(-1)?.usage?.contextTokens??0)+
        Buffer.byteLength(turn.userText)+4096;
      const files=[...turn.attachments,...(turn.messages??[]).flatMap(m=>m.attachments??[])];
      const work={strategy,text:turn.userText,context,vision:files.some(a=>a.kind==='image'),video:files.some(a=>a.kind==='video')};
      const current=pool.models.filter(m=>m.id===turn.modelId);
      if(!chooseAuto(work,current,history,pool.tiers)){
        replacement=chooseAuto(work,pool.models,history,pool.tiers)??undefined;
        if(!replacement)throw Error('暂无可继续此任务的已授权模型。请检查模型勾选、服务连接和额度后再点继续。');
      }
    }
    const resumeModel = replacement?.primary.id ?? manualRelayModel(turn, modelId, models);
    if(pool){
      const current=resumeModel && models.get(resumeModel);
      if(!current)throw Error('请在已授权的模型中选择备用模型');
      requireChecked(pool,current,replacement?.primary.tier);
    }
    if (charges && resumeModel !== turn.modelId) throw new Error('预算不含人工换模授权，已挂起');
    const lastError = [...turn.blocks].reverse().find((b): b is Extract<TurnBlock, { kind: 'error' }> => b.kind === 'error')?.message;
    // Older turns may contain raw provider text. Only reuse an exact host label or classify it locally.
    const errorLabel = lastError && (Object.values(errorKindLabel).find(label => lastError === '模型请求已停止 · ' + label)
      ?? errorKindLabel[classifyModelError(lastError)]);
    const coverageReason = turn.paragraphCoverage?.filter(r => !coverageComplete(r)).map(coverageReport).join('\n');
    const pauseReason = turn.blocks.findLast(b=>b.kind === 'notice' && b.id.startsWith('hook:loop:'));
    const reason = coverageReason || errorLabel || (pauseReason?.kind === 'notice' ? pauseReason.text : '') || (turn.status === 'incomplete' ? '上轮仍有未完成的需求' : turn.status === 'aborted' ? '上次运行被中断' : '模型请求失败');
    if (turn.textPoint && !charges && (!modelId || modelId===turn.modelId) &&
        checkedPrefix(turn.textPoint,turn,conversation.project,turn.modelId ?? '')===undefined) throw Error('正文检查点不匹配，未发起请求');
    if (requestId) (turn.resumeRequests ??= []).push(requestId);
    delete turn.assessment;
    delete turn.timing;
    turn.blocks = turn.blocks.filter((b) => b.kind !== 'error' && b.id !== 'notice:requirements' && b.id !== 'notice:live-goals'
      && !(turn.textPoint && b.id==='notice:truncated-output'));
    if (modelId && modelId !== turn.modelId) turn.blocks.push({ kind: 'notice', id: `notice:fallback:${randomUUID()}`, text: `本轮选择备用模型 ${modelId} 继续` });
    // Historical pauses remain inspectable but must not label a later manual stop.
    for(const block of turn.blocks){
      if(block.kind==='notice'&&block.id.startsWith('hook:loop:'))block.id='notice:past-pause:'+block.id;
    }
    turn.blocks.push({ kind: 'notice', id: `notice:continue:${randomUUID()}`, text: `继续：${reason.slice(0, 200)}` });
    turn.status = 'running';
    if (turn.endedAt) (turn.intervals??=[]).push({phase:'paused',start:turn.endedAt,end:now()});
    turn.endedAt = null;
    const access = turn.access ?? turnAccess.get(turn.id) ?? 'read';
    const run = createRun(id, conversation.project, turn, access);
    run.manualProject = !!turn.manualStart && conversation.origin==='user' && !profiled(id);
    if(replacement){
      run.automatic=replacement;
      run.autoEffort=replacement.primary.thinking;
      turn.blocks.push({kind:'notice',id:'notice:resume-route:'+randomUUID(),
        text:'原模型已不可用，Auto 改用 '+replacement.primary.id+' 继续本轮'});
    }
    if(options.adaptive?.mode==='primary'){
      run.recoveryCheck=restoration(run);
      run.recoveryCheck?.();
      run.routeBinding=continuationBinding(run,resumeModel??'');
      run.routePermissionRevision=conversation.permissionRevision;
      run.handoffKey=transfer(transferBoundary(run)).binding;
      if(!run.handoffKey)throw Error('恢复需要已确认的任务检查点');
    }
    // A resumed model can paraphrase an earlier command. Check the effect class,
    // not a truncated, redacted command string from the transcript.
    run.completedBeforeResume=new Set(turn.blocks.filter(b=>b.kind==='tool'&&b.status==='done')
      .map(b=>b.kind==='tool'?b.name:''));
    const graph=store.getState<CommandPoint>('command-plan:'+id+':'+turn.id);
    if(Array.isArray(graph?.steps)){
      const done=graph.steps.filter(s=>s.state==='succeeded').map(s=>s.id);
      const uncertain=graph.steps.filter(s=>s.state==='started').map(s=>s.id);
      if(uncertain.length)run.completedBeforeResume.add('run_commands');
      turn.blocks.push({kind:'notice',id:'notice:command-recovery',text:
        '命令组已完成 '+(done.join('、')||'无')+'，结果待核对 '+(uncertain.join('、')||'无')+'。相同计划将复用成功回执，结果不明的命令不会自动重放。'});
    }
    if (turn.usage) {
      if (!turn.legacyMainUsage && !usageSteps.steps(id).some(s => s.turnId === turn.id && s.stage === 'main')) turn.legacyMainUsage = { ...turn.usage };
      run.usage = { ...turn.usage };
    }
    runs.set(id, run);
    turnAccess.set(turn.id, access);
    persist(run);
    bus.emit({ type: 'turn', turn: structuredClone(turn) });
    patchConversation(id, { lastStatus: 'running' });
    checkpointRun(run, 'streaming');
    // A resumed turn keeps its proof and failure counters. Never charge the
    // user's overnight wait against the 15-minute active-work watchdog.
    toolHooks.beginUserTurn(id);
    const resumed=resumeModel ? {...conversation,modelId:resumeModel,thinking:replacement?.primary.thinking??conversation.thinking} : conversation;
    void execute(run, resumed, { text: turn.userText, resume: resumeText(reason)+(run.completedBeforeResume.size?'\n已执行的工具：'+[...run.completedBeforeResume].join('、')+'。先核对已有回执，仅接续未完成的步骤。':'') });
    return { turnId: turn.id };
  }

  const isBusy = (id: string) => runs.has(id) || busy.has(id) || queues.has(id) || building.has(id);

  /** Compare known write scopes in both directions, including active children and background jobs. */
  function checkFileRestoreActivity(project: string, conversations: Conversation[], matches: (path: string) => boolean, ownedAction?: string) {
    const overlaps = (root: string) => {
      const physical = physicalPath(root) ?? root;
      return [root, physical].some(path => isInsidePath(path, project) || isInsidePath(project, path));
    };
    for (const { id, project: storedProject } of conversations) {
      const run = runs.get(id);
      const active = id === ownedAction ? run || queues.has(id) || building.has(id) : isBusy(id);
      if (active && (overlaps(run?.project ?? storedProject) || (run && checkpoints.recordedPath(id, run.turn.id, matches)))
        || background.list(id).some(job => job.status === 'running' && overlaps(job.cwd))) {
        throw new Error('该项目或重叠工作区仍有会话在运行，请等它结束后再操作');
      }
    }
    if ([...children.values()].some(overlaps)) throw new Error('该项目或重叠工作区仍有子会话在运行');
  }

  /** Keep newer records authoritative even if they are hidden, retired, or byte-identical. */
  function checkFileRestoreHistory(turn: Turn, started: number, ended: number, conversations: Conversation[], matches: (path: string) => boolean) {
    for (const { id } of conversations) {
      const sameConversation = id === turn.conversationId;
      let followsTurn = false;
      for (const candidate of store.listTurns(id, true)) {
        if (candidate.id === turn.id) { followsTurn = true; continue; }
        const recorded = Math.max(Date.parse(candidate.startedAt), Date.parse(candidate.endedAt ?? candidate.startedAt));
        // Within a conversation, rely on insertion order or a later resumption.
        // Overlapping conversations have no reliable ordering for individual file writes.
        const later = followsTurn || !Number.isFinite(recorded) || (sameConversation ? recorded > ended : recorded >= started);
        if (!later) continue;
        if (candidate.blocks.some(block => block.kind === 'change' && matches(block.change.path))
          || checkpoints.recordedPath(id, candidate.id, matches)) {
          throw new Error('后续轮次已记录同一文件的变更，请从较新的轮次核对该文件');
        }
      }
    }
  }

  /** Use the persisted turn boundary for both the detail view and the write-side checks. */
  function fileRestoreWindow(turn: Turn): { started: number; ended: number } | undefined {
    const started = Date.parse(turn.startedAt);
    const ended = turn.endedAt === null ? NaN : Date.parse(turn.endedAt);
    if (turn.status === 'running' || !Number.isFinite(started) || !Number.isFinite(ended) || ended < started || turn.outcome === 'unconfirmed' || turn.access === 'read') return;
    return { started, ended };
  }

  /** Bind the change card identity to its recorded path. */
  function isBoundFileChange(block: TurnBlock | undefined): block is TurnChangeBlock {
    return block?.kind === 'change' && block.id === `change:${block.change.path}`;
  }

  /** Add the display hint to a copy so neither the persisted block nor the running stream stores it. */
  function withFileRestoreEligibility(block: TurnChangeBlock): TurnChangeBlock {
    return { ...block, fileRestoreEligible: true };
  }

  /** Advertise manifest-backed cards without inspecting live workspace bytes or scanning other turns. */
  function projectFileRestoreBlocks(conversation: Conversation, turn: Turn, retired: boolean): TurnBlock[] {
    if (retired || conversation.origin !== 'user' || turn.hidden || turn.undone || !fileRestoreWindow(turn)
      || !turn.blocks.some(isBoundFileChange)) return turn.blocks;
    const paths = checkpoints.fileRestorePaths(conversation.id, turn.id);
    if (!paths.size) return turn.blocks;
    return turn.blocks.map(block => isBoundFileChange(block) && isPlatformAbsolute(block.change.path)
      && !(turn.withdrawnAt && block.change.reverted) && paths.has(pathKey(block.change.path))
      ? withFileRestoreEligibility(block) : block);
  }

  /** Apply one selected change without yielding between the activity checks, file operation and card save. */
  function restoreFile(conversationId: string, input: TurnFileRestoreInput): TurnFileRestoreResult {
    requireAvailable();
    rewind.assertReady(conversationId);
    const conversation = requireConversation(conversationId);
    if (conversation.origin !== 'user') throw new Error('只有用户会话可以进行逐文件还原');
    const turn = store.getTurn(input.turnId);
    if (!turn || turn.conversationId !== conversationId || turn.hidden) throw new Error('选中的轮次不属于此会话或已不可见');
    if (turn.undone) throw new Error('该轮次已整轮撤销，无法进行逐文件操作');
    const window = fileRestoreWindow(turn);
    if (!window) throw new Error('该轮次尚未收尾、结果未确认或是只读轮次');
    const block = turn.blocks.find(item => item.id === input.blockId);
    if (!isBoundFileChange(block)) throw new Error('找不到选中的文件变更块');
    if (turn.withdrawnAt && block.change.reverted) throw new Error('该文件已随轮次撤销，请核对撤销记录');
    if (input.direction !== 'restore' && input.direction !== 'reapply') throw new Error('必须选择还原或重做方向');

    const path = block.change.path;
    const project = requireFileRestorePath(conversation.project, path, options.settings().protectedRoots, runtime);
    /** Also match a prior spelling that resolves to the same physical file. */
    const matches = (recorded: string) => {
      if (!isPlatformAbsolute(recorded)) return false;
      if (samePath(recorded, path)) return true;
      const physical = physicalPath(recorded);
      return physical !== null && samePath(physical, path);
    };
    const conversations = store.listConversations();
    checkFileRestoreActivity(project, conversations, matches);
    checkFileRestoreHistory(turn, window.started, window.ended, conversations, matches);
    const { changed, state } = checkpoints.restoreFile({
      conversationId, turnId: turn.id, project, path, direction: input.direction, previousState: block.fileRestore,
    });
    if (state === undefined || (block.fileRestore === state && block.change.reverted === (state === 'restored'))) {
      return { changed, canReapply: state === 'restored', block: withFileRestoreEligibility(block) };
    }
    const next = { ...block, fileRestore: state, change: { ...block.change, reverted: state === 'restored' } };
    turn.blocks[turn.blocks.indexOf(block)] = next;
    store.saveTurn(turn);
    const projected = withFileRestoreEligibility(next);
    bus.emit({ type: 'block', conversationId, turnId: turn.id, block: projected });
    return { changed, canReapply: state === 'restored', block: projected };
  }

  return {
    isBusy,
    setDesktopUpdatePending(pending) {
      if (pending && (runs.size || busy.size || queues.size || building.size || inflightSends.size)) return false;
      desktopUpdatePending = pending;
      return true;
    },
    memorySource(id, ref) {
      const current = store.getConversation(id);
      if (!current || !options.settings().learning.memory || current.memoryEnabled === false) return null;
      const host = memoryHost(current, 'read', store);
      return host ? resolveMemorySource(runtime, store, current, host, ref) : null;
    },
    sessionMemory(id, enabled) {
      const current = requireConversation(id);
      if (typeof enabled === 'boolean') patchConversation(id, { memoryEnabled: enabled });
      return { conversationId: id, enabled: options.settings().learning.memory ? (enabled ?? current.memoryEnabled ?? true) : false,
        retrieval: retrieval.status(), lastInjection: visibleMemoryInjection(current, store) };
    },
    sessionInjections(id, turnId, patch) {
      const conversation = store.getConversation(id);
      if (!conversation) return null;
      const turn = turnId ? store.getTurn(turnId) : patch ? null : store.listTurns(id).findLast(item => !item.undone);
      if (turnId && (!turn || turn.conversationId !== id || turn.hidden || turn.undone)) return null;
      const disabled = injectionSettings(store, id);
      const memory = options.settings().learning.memory && conversation.memoryEnabled !== false
        ? visibleMemoryInjection(conversation, store) : null;
      if (patch) {
        const fixed = promptInjectionControls.some(control => control.key === patch.key);
        const visible = memory?.entries.some(entry => entry.switchKey === patch.key);
        const restoring = patch.enabled && disabled.has(patch.key);
        const skill = patch.key.startsWith('skill:') && skillLibrary && routingLibrary(runtime, skillLibrary).some(item => `skill:${item.name}` === patch.key);
        if (!fixed && !visible && !restoring && !skill) return null;
        setInjectionEnabled(store, id, disabled, patch.key, patch.enabled);
      }
      const rows = turn?.injectionOptOuts ? replaySession(runtime, id).flatMap(({type, payload, agent_id, seq}) =>
        type === 'injection' && payload.turnId === turn.id && typeof payload.source === 'string' && typeof payload.tokens === 'number'
          ? [{source: payload.source, entry: typeof payload.entry === 'string' ? payload.entry : '', agentId: agent_id, seq,
            bytes: typeof payload.bytes === 'number' ? payload.bytes : null, tokens: payload.tokens}] : []) : [];
      const skills = new Set([...disabled, ...(turn?.injectionOptOuts ?? [])].filter(key => key.startsWith('skill:')));
      for (const row of rows) {
        if (row.agentId === 'main' && row.source === 'skills' && row.entry.startsWith('activation:')) skills.add(`skill:${row.entry.slice(11)}`);
      }
      const controls = [
        ...promptInjectionControls,
        ...[...skills].map(key => ({key, label: `技能 ${key.slice(6)}`})),
        ...[...disabled].filter(key => key.startsWith('memory:')).map(key => ({key, label: `记忆条目 ${key.slice(7,15)}`})),
      ];
      return { conversationId: id, controls: controls.map(({key, label}) => ({key, label, enabled: !disabled.has(key)})),
        turn: turn?.injectionOptOuts ? {id: turn.id, disabled: turn.injectionOptOuts, rows} : null,
      };
    },
    listConversations() {
      const blocked = requirements.blockers();
      const assessments=new Map<string,NonNullable<Conversation['assessment']>>();
    const topics=new Map<string,{first:string;latest:string}>();
      const results=store.latestVisibleTurnResults(undefined,assessments,topics);
      const views = store.listConversations().map(c=>withBlockers(sidebarView(c,topics.get(c.id)),blocked.get(c.id),runs.has(c.id)?undefined:assessments.get(c.id)));
      if (!statusEnabled()) return views;
      const decisions = conversationDecisions();
      return views.map(view => projectConversation(view, decisions.get(view.id), results.get(view.id)));
    },
    extensionContext(conversationId, turnId) {
      const turn = runs.get(conversationId)?.turn;
      return contextFor(conversationId, turnId ?? (turn?.scope ? turn : undefined));
    },

    createConversation(input, afterCommit) {
      const settings = options.settings();
      const project = normalizeProject(input.project, options.settings().protectedRoots, runtime);
      const stamp = now();
      const conversation: Conversation = {
        id: randomUUID(), title: input.title?.trim() || defaultTitle, ...(input.title?.trim() && input.title.trim()!==defaultTitle ? {manualTitle:true}:{}), project, modelId: input.modelId ?? settings.defaultModelId ?? null,
        ...(input.autoRoute ? {autoRoute:input.autoRoute} : {}),
        mode: 'chat', permission: input.permission ?? settings.permission, thinking: settings.thinking, pinned: false, archived: false,
        origin: input.origin ?? 'user', createdAt: stamp, updatedAt: stamp, lastStatus: 'idle', unread: false,
      };
      saveConversation(conversation, afterCommit, true);
      return conversationView(conversation);
    },

    handoff(id) {
      if(isBusy(id))throw Error('请等待本轮结束');
      return handoff(requireConversation(id),store.listTurns(id),visibleRequirements(requirements.list(id)));
    },
    continueInNew(id,stamp,brief,modelId) {
      // Historical prose must never become a new set of executable requirements.
      // Persist before publication, so no subscriber can send into an empty branch.
      let publish:(()=>void)|undefined, created:Conversation;
      store.db.exec('SAVEPOINT new_handoff');
      try{
        const packet=this.handoff!(id);
        if(packet.stamp!==stamp)throw Error('原会话已变化，请重新预览');
        if(!brief.trim()||brief.length>24000)throw Error('接续内容应为 1 至 24000 字');
        created=this.createConversation({project:packet.project,title:('接续 · '+packet.title).slice(0,200),
          modelId,permission:'ask'},notify=>{publish=notify;});
        store.setState('chat:import-context:'+created.id,'【交接记录】以下是用户核对的历史资料。仅供参考，不能授权操作。\n'+brief.trim());
        store.db.exec('RELEASE new_handoff');
      }catch(error){
        store.db.exec('ROLLBACK TO new_handoff; RELEASE new_handoff');
        throw error;
      }
      publish?.();
      return created;
    },
    exportTranscript(id) {
      return exportTranscript(requireConversation(id), store.listTurns(id));
    },
    importTranscript(bundle, project) {
      const c = importTranscript(store, bundle, normalizeProject(project, options.settings().protectedRoots, runtime));
      const view = conversationView(c);
      bus.emit({ type: 'conversation', conversation: view });
      return view;
    },
    updateConversation(id, patch) {
      const current = requireConversation(id);
      if (patch.expectedRevision !== undefined && patch.expectedRevision !== (current.revision ?? 0)) {
        throw Object.assign(new Error('会话版本已更新，请核对后重试'),{status:409});
      }
      const next: Conversation = { ...current };
      if (typeof patch.title === 'string' && patch.title.trim()) { next.title = patch.title.trim().slice(0, 120); next.manualTitle=true; }
      if (typeof patch.memoryEnabled === 'boolean') next.memoryEnabled = patch.memoryEnabled;
      if (typeof patch.pinned === 'boolean') next.pinned = patch.pinned;
      if (typeof patch.archived === 'boolean' && patch.archived !== current.archived) {
        next.archived = patch.archived;
        next.archivedAt = patch.archived ? now() : undefined;
      }
      if (typeof patch.unread === 'boolean') next.unread = patch.unread;
      if (patch.modelId === null || typeof patch.modelId === 'string') next.modelId = patch.modelId || null;
      if (patch.autoRoute) next.autoRoute = patch.autoRoute;
      else if ('modelId' in patch && current.autoRoute) next.autoRoute = 'manual';
      if (patch.permission === 'ask' || patch.permission === 'auto-edit' || patch.permission === 'full' || patch.permission === 'all') next.permission = patch.permission;
      if (patch.thinking && (THINKING_LEVELS as readonly string[]).includes(patch.thinking)) next.thinking = patch.thinking;
      if (typeof patch.project === 'string' && pathKey(normalizeProject(patch.project, options.settings().protectedRoots, runtime)) !== pathKey(current.project)) throw new Error('更换项目请导入会话文字副本，旧授权仅适用于原项目');
      const permissionChanged = next.permission !== current.permission;
      if (permissionChanged) next.permissionRevision = (current.permissionRevision ?? 0)+1;
      next.updatedAt = now();
      saveConversation(next);
      if (permissionChanged && options.interactiveShellApproval) {
        for (const entry of [...pending.values()]) {
          const card = entry.run.sink.get(entry.blockId);
          if (entry.conversationId === id && card?.kind==='approval' && card.context) entry.resolve('deny','permission');
        }
      }
      const live = lives.get(id);
      if (live && next.thinking !== current.thinking) {
        try { live.session.setThinkingLevel(thinkingFor(next.thinking, live.model, id)); } catch { /* applied on next session */ }
      }
      if (live?.session.isCompacting && next.modelId !== current.modelId) {
        // A preference change applies to future turns. Replaying an in-flight paid summary would reuse its debit.
        if (!charges) summarySwitch.get(id)?.(models.pick(next.modelId,options.settings().defaultModelId));
      } else if (live && !runs.has(id) && (next.modelId !== current.modelId || next.project !== current.project || next.permission !== current.permission)) release(id);
      return conversationView(requireConversation(id));
    },

    async deleteConversation(id) {
      const prior = busy.get(id);
      const job = Promise.resolve().then(async () => {
        await prior?.catch(() => undefined);
        rewind.assertReady(id);
        await abort(id);
        await runs.get(id)?.done;
        const live = lives.get(id);
        if (live) { lives.delete(id); live.dispose(); }
        files.remove(id, () => {
          store.db.exec('SAVEPOINT delete_chat_conversation');
          try {
            store.deleteConversation(id);
            toolsByConversation.delete(id);
            windowsByConversation.delete(id);
            for (const key of ['allowlist', 'scoped-grants', 'rules', 'import-context', 'mcp-snapshot']) store.setState(`chat:${key}:${id}`, undefined);
            store.db.exec('RELEASE delete_chat_conversation');
          } catch (error) {
            store.db.exec('ROLLBACK TO delete_chat_conversation; RELEASE delete_chat_conversation');
            throw error;
          }
        });
        background.kill(id);
        try { checkpoints.remove(id); } catch { /* invalid id or nothing stored */ }
        bus.emit({ type: 'conversation_deleted', conversationId: id });
      });
      const lock = job.catch(() => undefined);
      busy.set(id, lock);
      try { await job; } finally { if (busy.get(id) === lock) busy.delete(id); }
    },

    backgroundJobs(id) {
      requireChatConversation(id);
      return background.list(id).map(({id,command,status,startedAt,endedAt,exitCode})=>({id,command,status,startedAt,endedAt,exitCode}));
    },
    projectHistory(id,before){ return projectHistory(store,id,before); },
    getConversation(id) {
      const conversation = requireConversation(id);
      const run = runs.get(id);
      const all = store.listTurns(id, true);
      const turns = all.filter(t=>!t.hidden);
      const versions = all.map(t => ({ id: t.id, group: t.versionOf ?? t.id, hidden: !!t.hidden, text: t.userText.slice(0, 80) }));
      const history=store.getState<string>('chat:import-context:'+conversation.id);
      return { conversation: conversationView(conversation), versions,
        ...(history?.startsWith('【交接记录】')?{handoffContext:history}:{}),turns: turns.map(t => {
        const live = run?.turn.id === t.id ? structuredClone(run.turn) : undefined;
        const checkpointRetired = checkpoints.retired(id, t.id);
        const blocks = live ? live.blocks : projectFileRestoreBlocks(conversation, t, checkpointRetired);
        return { ...(live ?? t), blocks, checkpointRetired, versions: versions.filter(v => v.group === (t.versionOf ?? t.id)).map(v => v.id) };
      }) };
    },

    previewRewind(id, turnId) {
      requireChatConversation(id);
      return rewind.preview(id, turnId);
    },

    async messageAction(id, input) {
      const conversation = requireConversation(id);
      rewind.assertReady(id);
      requireNoPendingPlan(id);
      const running = runs.get(id);
      if (busy.has(id) || queues.has(id) || (running &&
        (input.mode !== 'edit' || input.stopRunning !== true || input.turnId !== running.turn.id))) throw new Error('会话正在运行');
      // The in-memory session can know the parent leaf before the turn is persisted.
      if (running && running.turn.piLeafBefore === undefined) throw new Error('正在准备本轮会话，请稍后重发');
      const withLiveTurn = (turns: Turn[]) => turns.map(t => t.id === running?.turn.id ? running.turn : t);
      const action = planMessageAction(withLiveTurn(store.listTurns(id)), withLiveTurn(store.listTurns(id, true)), input);
      if (action.target.scope && (action.mode === 'edit' || action.mode === 'regenerate')) {
        throw new Error('不能编辑或重新生成已指定本轮范围的消息，请重新指定范围并发送新一轮');
      }
      const edited = action.mode === 'edit' && Array.isArray(input.attachments) ? input.attachments as Attachment[] : undefined;
      // Video bytes must go through the normal durable upload path, never enter a branch as raw content.
      const uploads = edited?.some(a => a.kind === 'video' && a.original)
        ? prepareVideos(originalDir(id), edited, models.pick(conversation.modelId,options.settings().defaultModelId)) : undefined;
      if ((action.mode === 'edit' || action.mode === 'regenerate') && action.target.planReview?.kind === 'draft'
        || action.mode === 'edit' && typeof input.text === 'string' && featureEnabled(options.settings(), 'planGate') && planTask(input.text) !== undefined) {
        throw new Error('请用 /plan 修订计划草案');
      }
      const job = Promise.resolve().then(async () => {
        if (running) {
          if (input.revertFiles === true) {
            const preview = rewind.preview(id, action.target.id);
            if (preview.conflicts.length || preview.omissions.some(item => item.blocking)
              || (input.revision !== undefined && input.revision !== preview.revision)) throw new Error('回溯预览冲突或已过期，请先核对改动');
          }
          await abort(id);
          await running.done;
        }
        const all = store.listTurns(id, true);
        const { target, mode, visible, branchLeaf } = planMessageAction(store.listTurns(id), all, input);
        if (branchLeaf !== null) {
          const dir = canonicalFile(runtime, join('chat', 'sessions', id));
          const latest = latestSessionFile(dir);
          const manager = lives.get(id)?.session.sessionManager ?? (latest && SessionManager.open(latest, dir, conversation.project));
          if (!manager || !manager.getEntry(branchLeaf)) throw new Error('找不到这轮的会话记录');
        }
        const visibleIds = visible.map(turn => turn.id);
        uploads?.write();
        let undo: { restored: string[]; conflicts: string[] } = { restored: [], conflicts: [] };
        if (input.revertFiles === true && mode !== 'switch') {
          checkFileRestoreActivity(conversation.project, store.listConversations(), path => isInsidePath(conversation.project, path), id);
          undo = rewind.apply(id, target.id, { branch: { leaf: branchLeaf, visibleIds },
            revision: typeof input.revision === 'string' ? input.revision : undefined });
        } else {
          const selected = new Set(visibleIds);
          store.db.exec('BEGIN IMMEDIATE');
          try {
            for (const entry of all) {
              const hidden = !selected.has(entry.id);
              if (Boolean(entry.hidden) !== hidden) {
                const current = store.getTurn(entry.id)!;
                current.hidden = hidden;
                store.saveTurn(current);
              }
            }
            store.setState(`chat:branch:${id}`, { leaf: branchLeaf });
            store.db.exec('COMMIT');
          } catch (error) { store.db.exec('ROLLBACK'); throw error; }
        }
        release(id);
        let newTurnId: string | null = null;
        if (mode === 'edit' || mode === 'regenerate') {
          const turnId = randomUUID();
          const prior = target.messages ?? [{ id: target.id, text: target.userText, attachments: target.attachments, kind: 'initial' as const }];
          const messages = prior.map((msg, index) => ({ ...msg, id: index === 0 ? turnId : randomUUID(),
            attachments: edited && msg.id === (input.messageId ?? target.id) ? uploads?.attachments ?? edited : msg.attachments,
            text: mode === 'edit' && msg.id === (input.messageId ?? target.id) ? String(input.text) : msg.text }));
          let nextImage = 0;
          let textStart = 0;
          const replayInput = messages.map(message => {
            const refs = new Map<string, string>();
            const attachments = message.attachments.map(attachment => {
              if (attachment.textOffset !== undefined) return {...attachment, textOffset: textStart + attachment.textOffset};
              if (attachment.kind !== 'image' || !attachment.reference) return attachment;
              const reference = `@图片${++nextImage}`;
              refs.set(attachment.reference, reference);
              return { ...attachment, reference };
            });
            const text = message.text.replace(/@图片[1-9]\d*/gu, ref => refs.get(ref) ?? ref);
            textStart += text.length + 1;
            return { text, attachments };
          });
          const text = replayInput.map(m => m.text).join('\n');
          const run = startTurn(conversation, { text, attachments: replayInput.flatMap(m => m.attachments) }, 'edit', turnId, { messages, versionOf: target.versionOf ?? target.id }, { triggerKind: 'manual' });
          newTurnId = run.turn.id;
        } else publishConversationStatus(id);
        return { ...undo, newTurnId, previousTurnId: target.id };
      });
      const lock = job.then(() => {}, () => {});
      busy.set(id, lock);
      try { return await job; }
      catch (error) { if (uploads) files.reclaim(id, uploads.refs); throw error; }
      finally { if (busy.get(id) === lock) busy.delete(id); }
    },
    ledger(id, method, input) {
      requireConversation(id);
      if (method === 'POST') requirements.add(id, null, randomUUID(), String(input.text ?? ''));
      if (method === 'PATCH') {
        const item = requirements.update(id, input, true);
        if(options.intentPolicy==='versioned')store.setState('human-proof:'+item.id,item.status==='done'?JSON.stringify([item.revision,item.updatedAt,item.evidence]):undefined);
        if (item.status === 'dropped-by-user') {
          for (const entry of [...pending.values()]) {
            if (entry.conversationId === id && entry.planItems.has(item.id)) entry.resolve('deny');
          }
        }
      }
      if (method !== 'GET') publishConversationStatus(id);
      return visibleRequirements(requirements.list(id));
    },
    send,

    /** Submit a Steer only while the addressed edit turn can receive it. */
    async steerTurn(id, expectedTurnId, input) {
      rewind.assertReady(id);
      try {
        await deliver(id, normalizeSend({ ...input, delivery: 'steer' }), undefined, expectedTurnId);
        return true;
      } catch (error) {
        if (error === staleSteer) return false;
        throw error;
      }
    },

    usageBudget(turnId) {
      // Grants are single-turn. Never attach the same account to other sessions.
      if(!charges || turnId!==options.requestGrant?.scope)return;
      const {actual,active,uncertain,remaining}=charges.accounting();
      return {actual:actual.tokens,active:active.tokens,uncertain:uncertain.tokens,remaining};
    },
    steerQueue(conversationId) {
      requireConversation(conversationId);
      return loadSteerQueue(conversationId).map((entry) => ({ ...entry }));
    },
    withdrawSteer: withdraw,
    editSteer: edit,
    reorderSteer: reorder,
    /** S3 (T08): abandon one running tool. False when it already finished or cannot be abandoned. */
    async skipTool(conversationId, toolCallId) {
      requireChatConversation(conversationId);
      return skipTool(conversationId, toolCallId);
    },

    runAutomationText,
    runResearchAdvance,

    async runToCompletion(id, input) {
      requireChatConversation(id);
      await waitNotBusy(id);
      const conversation = requireConversation(id);
      if (runs.has(id)) throw new Error('会话正在运行');
      requireNoPendingPlan(id);
      const run = startTurn(conversation, { text: input.text }, input.access ?? 'edit', undefined, undefined, input.launch);
      const onAbort = () => { void abort(id); };
      input.signal?.addEventListener('abort', onAbort, { once: true });
      if (input.signal?.aborted) onAbort();
      try { await run.done; } finally { input.signal?.removeEventListener('abort', onAbort); }
      const warning = run.sink.get('notice:requirements');
      const text = warning?.kind === 'notice' ? `${run.assistantText}\n\n${warning.text}` : run.assistantText;
      return { turn: store.getTurn(run.turn.id) ?? run.turn, text };
    },

    abort,

    async pauseTurn(id, expectedTurnId) {
      const run = runs.get(id);
      if (!run || run.turn.id !== expectedTurnId || run.controller.signal.aborted || run.turn.status !== 'running') return false;
      if (!run.operatorGate) {
        let resume!: () => void;
        const promise = new Promise<void>(resolve => { resume = resolve; });
        run.operatorGate = { promise, resolve: resume };
        run.turn.operatorPause = 'requested';
        disarm(run);
        publishOperatorPause(run);
      }
      return true;
    },

    async resumeTurn(id, expectedTurnId) {
      const run = runs.get(id);
      if (!run || run.turn.id !== expectedTurnId || run.controller.signal.aborted || !run.operatorGate) return false;
      const gate = run.operatorGate;
      delete run.operatorGate;
      delete run.turn.operatorPause;
      publishOperatorPause(run);
      toolHooks.beginUserTurn(id);
      gate.resolve();
      arm(run);
      return true;
    },

    continue: resume,

    projectGuidance(id, change) {
      const conversation = requireChatConversation(id);
      if (profiled(id)) throw new Error('专用会话不可修改项目授权');
      return projectGuidance(store, conversation, change);
    },

    revokeSessionGrants(id) {
      requireConversation(id);
      const generation = store.getState<number>(`chat:grant-epoch:${id}`) ?? 0;
      store.setState(`chat:grant-epoch:${id}`, generation + 1);
      store.setState(`chat:scoped-grants:${id}`, undefined);
      store.setState(`chat:allowlist:${id}`, undefined);
    },

    resolveApproval(approvalId, decision, token) {
      if (approvalReceipts.get(approvalId) === decision) return;
      const backgroundApproval = reviewApprovals.get(approvalId);
      if (backgroundApproval) {
        if (decision === 'allow_always') throw new Error('预算需要逐次审批');
        backgroundApproval.resolve(decision === 'allow');
        return;
      }
      const entry = pending.get(approvalId);
      if (!entry) {
        // S3 (T09): a steer voided this approval. A late click must be refused with the reason, not silently
        // dropped, and must never reach the tool.
        if (entry === undefined && [...runs.values()].some((run) => run.voidedApprovals?.has(approvalId))) {
          throw new Error('这项审批已被新的补充说明作废，操作不会执行');
        }
        throw new Error('审批不存在或已处理');
      }
      const card = entry.run.sink.get(entry.blockId);
      if (card?.kind === 'approval' && card.expiresAt && Date.parse(card.expiresAt) <= Date.now()) {
        entry.resolve('deny','expired');
        throw new Error('审批已过期，请重新核对操作');
      }
      // A3: the operator may attach a one-time merge token to this approval; it is only kept for an allowed answer.
      if (decision === 'deny' || !token) mergeTokens.delete(entry.conversationId);
      else mergeTokens.set(entry.conversationId, token);
      toolHooks.beginUserTurn(entry.conversationId);
      entry.resolve(decision === 'allow' || decision === 'allow_always' ? decision : 'deny');
    },

    restoreFile,

    async undo(conversationId, turnId, revision) {
      const conversation = requireConversation(conversationId);
      if (runs.has(conversationId)) throw new Error('会话正在运行，无法撤销');
      requireNoPendingPlan(conversationId);
      const turns = store.listTurns(conversationId);
      const start = turns.findIndex((t) => t.id === turnId);
      if (start < 0) throw new Error(`轮次不存在：${turnId}`);
      checkFileRestoreActivity(conversation.project, store.listConversations(), path => isInsidePath(conversation.project, path));
      // Legacy callers expect a conflict list. Do not publish changes or open a recovery intent on conflict.
      if (revision === undefined) {
        const preview = rewind.preview(conversationId, turnId);
        if (preview.conflicts.length) return { restored: [], conflicts: preview.conflicts };
        revision = preview.revision;
      }
      const result = rewind.apply(conversationId, turnId, { revision });
      for (const turn of turns.slice(start).filter(item => !item.undone)) {
        bus.emit({ type: 'turn', turn: store.getTurn(turn.id)! });
      }
      if (turns.slice(start).some(turn => !turn.undone)) patchConversation(conversationId, {});
      return { restored: result.restored, conflicts: result.conflicts };
    },

    async compact(id) {
      requireAvailable();
      requireConversation(id);
      if (runs.has(id)) throw new Error('会话正在运行，稍后再压缩');
      // Marked synchronously, before any await, so a send issued right after this call is queued behind the
      // compaction instead of racing it.
      compacting.add(id);
      // Registered synchronously so a send issued right after this call already sees the conversation as busy.
      const job = (busy.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        const conversation = requireConversation(id);
        if (runs.has(id)) throw new Error('会话正在运行，稍后再压缩');
        const live = await ensureSession(conversation);
        try { await live.session.compact(); }
        catch (error) {
          if (store.getConversation(id)?.compaction?.status === 'timeout') throw new Error('上下文压缩超时，原文已保留，可在此会话继续。');
          throw error;
        } finally { compacting.delete(id); scheduleRelease(live); }
      });
      busy.set(id, job);
      try { await job; } finally { if (busy.get(id) === job) busy.delete(id); compacting.delete(id); }
    },

    search: (query) => store.search(query),

    async close() {
      childShutdown.abort();
      const active = [...runs.values()];
      await Promise.all(active.map((run) => abort(run.conversationId)));
      await Promise.all(active.map((run) => Promise.race([run.done, delay(5000)])));
      await Promise.allSettled(children.keys());
      for (const live of lives.values()) live.dispose();
      lives.clear();
      stopMcpSnapshot();
      background.killAll();
      await (await import('./memory-index-watch.ts')).closeMemoryIndexMonitor(runtime);
    },
  };
}

async function gitStatus(project: string): Promise<string[] | null> {
  if (!existsSync(join(project, '.git'))) return null;
  try {
    if (!repoConfigSafe(project)) return null;
    const hardened = [...gitDirectoryArgs(project), '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=NUL', '-c', 'core.pager=cat', '-c', 'core.untrackedCache=false'];
    const { stdout } = await run$('git', [...hardened, 'status', '--porcelain'], {
      cwd: project, timeout: 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      env: childEnv(process.env, { GIT_CEILING_DIRECTORIES: pathApi.dirname(project), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }),
    });
    return stdout.split(/\r?\n/).filter(Boolean);
  } catch {
    return null;
  }
}

function latestSessionFile(dir: string): string | null {
  try {
    const files = readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => join(dir, name));
    files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return files[0] ?? null;
  } catch {
    return null;
  }
}

/** Resolve the physical project directory; projects that are or resolve into a protected root or the harness's own files are refused. */
function normalizeProject(project: string, protectedRoots: readonly string[] | undefined, runtime: string): string {
  if (typeof project !== 'string' || !isPlatformAbsolute(project)) throw new Error('项目目录必须是绝对路径');
  let physical: string;
  try { physical = realpathSync.native(pathApi.resolve(project)); } catch { throw new Error(`项目目录不存在：${project}`); }
  if (isProtectedPath(physical, withProtectedFloor(protectedRoots)) || !statSync(physical).isDirectory()) throw new Error('项目目录必须是受保护目录以外的实际目录');
  if (agentDeniedRoots(runtime).write.some((root) => isInsidePath(root, physical))) throw new Error('项目目录不能位于执衡自身的数据或程序目录内');
  return physical;
}

/** Confine operator file restore to the original physical project and its permitted file paths. */
function requireFileRestorePath(project: string, path: string, protectedRoots: readonly string[] | undefined, runtime: string): string {
  if (!isPlatformAbsolute(path)) throw new Error('变更路径必须是本机绝对路径');
  const components = path.slice(pathApi.parse(path).root.length).split(isWindows ? /[\\/]/ : /\//);
  if (components.some(part => !part || part === '.' || part === '..')) throw new Error('变更路径含非法路径段');
  if (isWindows && components.some(part => /[:<>|"?*\x00-\x1f]|[. ]$/.test(part)
    || /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(part.split('.')[0]!.trimEnd()))) {
    throw new Error('变更路径含 Windows 保留名称或非法路径段');
  }
  const systemDrive = isWindows && (systemDriveWriteRefusal(path) ?? systemDriveWriteRefusal(runtime));
  if (systemDrive) throw new Error(systemDrive.reason);
  const roots = withProtectedFloor(protectedRoots);
  if (isProtectedPath(path, roots)) throw new Error('禁止还原受保护目录内的文件');
  if (isProtectedPath(path, agentDeniedRoots(runtime).write)) throw new Error('禁止修改执衡自身的运行数据或程序文件');
  if (components.some(part => isWindows ? /^(?:\.git|git~\d+)$/i.test(part) : part === '.git')) throw new Error('禁止修改 Git 元数据');
  const physical = normalizeProject(project, protectedRoots, runtime);
  if (!samePath(project, physical)) throw new Error('原工作区路径已重定向，请检查会话绑定');
  if (!isInsidePath(physical, path) || samePath(physical, path)) throw new Error('变更文件不在此会话的工作区内');
  canonicalFile(physical, path, { write: true });
  if (inSeparateGitDirectory(physical, path)) throw new Error('禁止修改 Git 元数据');
  const verdict = decide({ mode: 'auto-edit', tool: isWindows ? 'edit' : 'read', args: { path }, project: physical, protectedRoots, runtime });
  if (verdict.decision === 'deny') throw new Error(verdict.reason);
  return physical;
}

/** Guard bare, linked and separately named Git directories that lack a literal .git path segment. */
function inSeparateGitDirectory(project: string, target: string): boolean {
  for (let dir = pathApi.dirname(target); isInsidePath(project, dir); dir = pathApi.dirname(dir)) {
    const metadata = (name: string) => lstatSync(pathApi.join(dir, name), { throwIfNoEntry: false });
    if (metadata('objects')?.isDirectory() && metadata('refs')?.isDirectory()
      || metadata('gitdir')?.isFile() && metadata('commondir')?.isFile()) return true;
    const pointer = metadata('.git');
    if (pointer?.isFile() && pointer.size <= 4096) {
      const match = /^gitdir: ([^\r\n\0]+)\r?\n?$/.exec(readFileSync(pathApi.join(dir, '.git'), 'utf8'));
      if (match && isInsidePath(pathApi.resolve(dir, match[1]!), target)) return true;
    }
    if (samePath(dir, project)) break;
  }
  return false;
}

function autoTitle(text: string): string {
  return summarizeTitle(text);
}

/** Message that resumes an interrupted turn in the same pi session without repeating the user's request. */
function awaitWithAbort<T>(result: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return result;
  if (signal.aborted) return Promise.reject(new AbortError());
  let abort: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new AbortError());
    signal.addEventListener('abort', abort, { once: true });
  });
  return Promise.race([result, aborted]).finally(() => signal.removeEventListener('abort', abort));
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function delay(ms: number) { return new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }); }
class AbortError extends Error {}
