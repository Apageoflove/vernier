/**
 * Phase B / 动态思考强度: describe what a model can actually be asked for, instead of guessing.
 *
 * Before this module existed the whole feature was one line (src/chat/engine.ts:721-723):
 *
 *     function thinkingFor(level: ThinkingLevel, model: ModelInfo): PiThinking {
 *       return model.reasoning ? level : 'off';
 *     }
 *
 * with `ModelInfo.reasoning` a bare boolean and `ThinkingLevel` a fixed `"off"|"low"|"medium"|"high"`.
 * That passes any level straight through, so a model that only supports `low` was silently asked for
 * `high`, `supported_reasoning_levels` was never read at all (ABSENT across src/), and there was no
 * statement of what `off` means on the wire.
 *
 * Two rules this module exists to enforce:
 *   - an unsupported level is NEVER mapped to the nearest supported one. A silent `medium -> low` is
 *     indistinguishable from the operator having chosen `low`, so the change is always reported.
 *   - `off` and `none` are not levels on the ladder. `offWireValue` must never be a real reasoning level,
 *     and `none` must never resolve to `low`.
 */
import { REASONING_OFF_MODES, THINKING_LEVELS, type ModelInfo, type ReasoningOffMode } from './types.ts';

/** How the level is written on the wire for a given API. */
export type ReasoningWireFormat = 'reasoning_effort' | 'thinking_budget' | 'none';

/** Where the supported set came from, so the UI can explain a narrow ladder. */
export type ReasoningSource = 'magpie' | 'custom' | 'absent';

export type ModelReasoningSpec = {
  source: ReasoningSource;
  /** `off` is available unless the provider explicitly requires reasoning. */
  supported: readonly string[];
  /** Whether reasoning can be turned on at all. */
  enabled: boolean;
  /** Used when the conversation has no level, or when its level is unsupported. */
  defaultLevel: string;
  wireFormat: ReasoningWireFormat;
  /** What `off` becomes on the wire; never a real reasoning level. */
  offWireValue: string | null;
};

/** Levels that mean "do not reason". They are never a rung on the ladder. */
const OFF_LEVELS = new Set(['off', 'none']);

/**
 * The ladder assumed when a reasoning model reports NONE. Exactly the UI's four rungs and nothing more:
 * `xhigh`, `max`, `ultra` are never invented for a model that did not advertise them. This matches what
 * pi-agent itself does for such a model (getSupportedThinkingLevels offers every non-extended rung), so
 * a `low|medium|high` request passes through UNCHANGED — no silent upgrade, so nothing to report.
 */
const UNREPORTED_LADDER: readonly string[] = ['off', 'low', 'medium', 'high'];

/** Anthropic expresses reasoning as a token budget, not an effort string. */
function wireFormatFor(api: ModelInfo['api']): ReasoningWireFormat {
  if (api === 'anthropic-messages') return 'thinking_budget';
  if (api === 'openai-completions' || api === 'openai-responses') return 'reasoning_effort';
  return 'none';
}

/**
 * What `off` becomes on the wire.
 *
 * For an effort-based API `off` is a real wire value of its own, so it is sent as `off` — never as the
 * lowest reasoning level. For a budget-based API the budget is zero rather than a level name.
 */
function offWireValueFor(api: ModelInfo['api']): string | null {
  if (api === 'anthropic-messages') return '0';
  if (api === 'openai-completions' || api === 'openai-responses') return 'off';
  return null;
}

/** Keep known active levels in reported order. The provider's off policy is applied separately. */
function normalizeLadder(levels: readonly string[]): string[] {
  const rungs = levels.filter((level) => typeof level === 'string').map((level) => level.trim().toLowerCase());
  return [...new Set(rungs.filter((level) => level !== 'off' && (THINKING_LEVELS as readonly string[]).includes(level)))];
}

/** Share the same active-level intersection between provider validation, the UI and the transport. */
export function supportedReasoningRungs(reported: readonly string[] | undefined, customLevels?: readonly string[]): string[] {
  // A preference can restrict the common fallback, but cannot establish provider capabilities.
  const available = normalizeLadder(reported?.length ? reported : UNREPORTED_LADDER);
  if (!customLevels) return available;
  const selected = new Set(normalizeLadder(customLevels));
  return available.filter(level => selected.has(level));
}

/**
 * Describe a model's reasoning capability.
 *
 * `customLevels` narrows the set for a custom provider. It can only ever remove levels: a subset may not
 * gain a level the operator removed, and `off` survives unless the provider requires reasoning.
 */
export function describeModelReasoning(model: ModelInfo, customLevels = model.reasoningSubset): ModelReasoningSpec {
  const wireFormat = wireFormatFor(model.api);
  const offMode = model.reasoningOffMode;
  const offWireValue = offMode === 'unsupported' || offMode === 'omit' ? null : offMode
    ?? (model.supportedReasoningLevels?.some(level => level.trim().toLowerCase() === 'none') ? 'none' : offWireValueFor(model.api));
  const reported = model.supportedReasoningLevels;

  // A model that cannot reason supports exactly `off`; nothing else may be offered.
  if (!model.reasoning) {
    return { source: 'absent', supported: ['off'], enabled: false, defaultLevel: 'off', wireFormat, offWireValue };
  }

  const source = !reported?.length ? 'absent' : customLevels ? 'custom' : 'magpie';
  const rungs = supportedReasoningRungs(reported, customLevels);
  const supported = offMode === 'unsupported' ? rungs : ['off', ...rungs];
  if (!supported.length) throw new Error('模型要求开启思考，但所选档位与模型能力没有交集');
  const defaultLevel = source === 'absent' && rungs.includes('medium') ? 'medium' : rungs[0] ?? 'off';
  return { source, supported, enabled: rungs.length > 0, defaultLevel, wireFormat, offWireValue };
}

export type ResolvedThinkingLevel = {
  /** The level that will actually be sent. */
  level: string;
  /** Whether the requested level had to be replaced. Never silently false when the level changed. */
  changed: boolean;
  /** Explainable in the UI; names what was requested. */
  reason: string;
};

/** Accept only a wire strategy the registry and transport both implement. */
export function isReasoningOffMode(value: unknown): value is ReasoningOffMode {
  return REASONING_OFF_MODES.some(mode => mode === value);
}

/** Pi excludes extended levels unless the provider registers them explicitly. */
export function piThinkingLevels(model: ModelInfo): Record<string, string | null> | undefined {
  if (!model.reasoning || !(model.reasoningSubset || model.supportedReasoningLevels || model.reasoningOffMode)) return;
  const { supported } = describeModelReasoning(model);
  return Object.fromEntries(THINKING_LEVELS.filter(level => level !== 'ultra')
    .map(level => [level, supported.includes(level) ? level : null]));
}

/** Preserve a declared effort outside Pi's ladder without inferring a numeric thinking budget. */
export function extendedEffort(model: ModelInfo, requested: string): string | undefined {
  const spec = describeModelReasoning(model);
  if (!spec.supported.includes('ultra') || resolveThinkingLevel(requested, spec).level !== 'ultra') return;
  if (spec.wireFormat !== 'reasoning_effort') throw new Error('该协议无法核实扩展思考档位，已暂停');
  return 'ultra';
}

/** Apply declared wire semantics after serialization, keeping unrelated provider options intact. */
export function nativeReasoningPayload(model: ModelInfo, requested: string | undefined, payload: unknown): unknown {
  if (!model.reasoning || !payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const advertisedOff = model.supportedReasoningLevels?.find(level => OFF_LEVELS.has(level));
  const mode = model.reasoningOffMode ?? advertisedOff;
  const spec = describeModelReasoning(model);
  const { level, changed } = resolveThinkingLevel(requested ?? 'off', spec);
  // A refresh can withdraw all reported levels while Pi still holds the old registration.
  if (!changed && !model.reasoningSubset && !model.supportedReasoningLevels && !mode) return payload;
  const next: Record<string, unknown> = { ...payload };
  const config = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  if (level === 'off') {
    // An off-only intersection must not retain an old serialized effort, even without a native off value.
    if (!mode && spec.enabled) return payload;
    delete next.reasoning_effort;
    delete next.thinking;
    const reasoning = config(next.reasoning);
    delete reasoning.effort;
    if (Object.keys(reasoning).length) next.reasoning = reasoning;
    else delete next.reasoning;
    if (!mode || mode === 'omit') return next;
    if (mode === 'disabled' || model.api === 'anthropic-messages') next.thinking = { type: 'disabled' };
    else if (model.api === 'openai-responses') next.reasoning = { ...reasoning, effort: mode };
    else next.reasoning_effort = mode;
    return next;
  }
  if (model.api === 'openai-responses') next.reasoning = { ...config(next.reasoning), effort: level };
  else if (model.api === 'openai-completions') {
    next.reasoning_effort = level;
    if (mode === 'disabled') next.thinking = { type: 'enabled' };
  }
  return next;
}

/**
 * Resolve a requested level against what the model supports.
 *
 * A supported level passes through untouched.
 *
 * `off` and `none` mean "do not reason". When the model supports `off`, either one resolves to `off` —
 * that is the same instruction, not a nearest-neighbour substitution. When the model has NO way to turn
 * reasoning off, there is no honest answer, so the level is reported as unsupported rather than quietly
 * upgrading the request to a reasoning level the operator explicitly did not want.
 *
 * Any other unsupported level falls back to the spec's declared default — never to a neighbouring rung —
 * and the change is always reported with the requested level named.
 */
export function resolveThinkingLevel(requested: string, spec: ModelReasoningSpec): ResolvedThinkingLevel {
  if (spec.supported.includes(requested)) {
    return { level: requested, changed: false, reason: '' };
  }
  // `none` and `off` are not rungs on the ladder. Resolving them to a reasoning level would turn an
  // explicit "do not reason" into "reason at low", which is the forbidden nearest-mapping.
  if (OFF_LEVELS.has(requested)) {
    if (spec.supported.includes('off')) {
      return { level: 'off', changed: requested !== 'off', reason: `请求的 ${requested} 等同于关闭思考，已按 off 处理。` };
    }
    return {
      level: spec.defaultLevel,
      changed: true,
      reason: `请求的 ${requested} 无法满足：该模型没有关闭思考的档位（支持 ${spec.supported.join(' / ')}）。`
        + `不会就近映射成思考档位；请改选一个支持的档位，或更换模型。`,
    };
  }
  return {
    level: spec.defaultLevel,
    changed: true,
    reason: `请求的 ${requested} 不在该模型支持的档位内（${spec.supported.join(' / ')}）。已改用默认档位 ${spec.defaultLevel}。`,
  };
}
